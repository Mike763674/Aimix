'use strict';

// Moved out of src/app.js unchanged. Active only when the page is opened as a
// local file; on the served workbench it returns at once.
// Offline prototype. No transport, credential access, filesystem access or persistence.
(() => {
  if (location.protocol !== 'file:') return;
  const profiles = Object.freeze({
    'demo-claude': Object.freeze({ id: 'demo-claude', mode: 'demo', name: 'Claude 演示', title: '让长回复也好读', overline: 'CLAUDE / DEMO SESSION' }),
    'demo-codex': Object.freeze({ id: 'demo-codex', mode: 'demo', name: 'Codex 演示', title: '每一步，都看得见', overline: 'CODEX / DEMO SESSION' })
  });
  const $ = (id) => document.getElementById(id);
  const make = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  };
  const initial = (id) => id === 'demo-claude' ? [
    { role: 'user', text: '演示一下：在手机上查看一段回复和代码。' },
    { role: 'assistant', text: '这是一段虚构的演示回复。文字会随手机宽度换行，代码也可以清楚地阅读。', bullets: ['工具入口始终可见，知道自己正在看谁。', '长回复按段落显示，不需要缩放整个桌面。', '遇到复杂弹窗，可以切换到「窗口示意」。'], code: 'const example = {\n  account: "演示账号",\n  connected: false\n};', note: '这里的内容来自内置样例，没有读取真实会话。' }
  ] : [
    { role: 'user', text: '演示一下：如何在手机上查看任务进度？' },
    { role: 'assistant', text: '每个步骤单独显示。你可以播放下方的进度演示，也可以随时停止。', steps: ['展示示例任务', '模拟处理过程', '展示虚构结果'], step: 3, note: '这些步骤只改变页面显示，不运行命令或修改文件。' }
  ];
  const sessions = {};
  for (const id of Object.keys(profiles)) sessions[id] = { messages: initial(id), draft: '' };
  let current = 'demo-claude';
  let run = null;
  let serial = 0;
  let largeFont = false;
  let view = 'text';
  let toastTimer = null;
  const demoMessageNodes = new WeakMap();
  let copyViewVersion = 0;
  function reconcileDemoMessages(parent, nodes) {
    if (typeof parent.insertBefore !== 'function') { parent.replaceChildren(...nodes); return; }
    const wanted = new Set(nodes); for (const item of Array.from(parent.children)) if (!wanted.has(item)) item.remove();
    let cursor = parent.firstChild; for (const item of nodes) { if (cursor === item) cursor = cursor.nextSibling; else parent.insertBefore(item, cursor); }
  }
  function demoCopyText(message) {
    return [message.text || '', message.bullets?.map(value => '- ' + value).join('\n'), message.code ? '```javascript\n' + message.code + '\n```' : '',
      message.steps?.map((value, index) => (index + 1) + '. ' + value).join('\n'), message.note || ''].filter(Boolean).join('\n\n');
  }

  function notify(message) {
    $('toast').textContent = message;
    $('toast').hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { $('toast').hidden = true; }, 2300);
  }
  function permit(action) {
    const decision = globalThis.AImixPolicy?.evaluateAction(profiles[current], action);
    if (!decision?.allowed) { notify(decision?.reason || '模拟规则未加载，操作已停止。'); return false; }
    return true;
  }
  function render() {
    const profile = profiles[current];
    const codex = current === 'demo-codex';
    const previewButton = Array.from(document.querySelectorAll('[data-view]')).find(button => button.dataset.view === 'window');
    if (previewButton) { previewButton.hidden = codex; previewButton.disabled = codex; }
    if (codex) changeView('text');
    $('session-title').textContent = profile.title;
    $('session-overline').textContent = profile.overline;
    $('target-label').textContent = '发送目标：' + profile.name;
    document.querySelectorAll('[data-profile]').forEach((button) => {
      const selected = button.dataset.profile === current;
      button.classList.toggle('selected', selected);
      button.setAttribute('aria-pressed', String(selected));
    });
    const rows = [], copyProfile = current, copyVersion = copyViewVersion;
    for (const message of sessions[current].messages) {
      let article = make('article', 'message ' + message.role);
      const label = make('div', 'message-label');
      label.append(make('span', 'author', message.role === 'user' ? '你 · 模拟输入' : profile.name), make('span', '', '·'), make('span', '', '本地样例'));
      article.append(label);
      if (message.role === 'user') {
        article.append(make('div', 'user-bubble', message.text));
      } else {
        const content = make('div', 'message-content');
        if (message.text) content.append(make('p', '', message.text));
        if (message.bullets) {
          const list = make('ul');
          message.bullets.forEach((text) => list.append(make('li', '', text)));
          content.append(list);
        }
        if (message.code) {
          const block = make('div', 'code-block');
          const caption = make('div', 'code-caption');
          caption.append(make('span', '', 'JAVASCRIPT'), make('span', '', '虚构代码 · 不执行'));
          const pre = make('pre');
          pre.append(make('code', '', message.code));
          block.append(caption, pre);
          content.append(block);
        }
        if (message.steps) {
          const card = make('div', 'progress-card');
          message.steps.forEach((text, index) => {
            const done = index < message.step;
            const active = index === message.step && !message.stopped;
            const row = make('div', 'progress-step' + (done ? ' done' : active ? ' current' : ''));
            row.append(make('span', 'step-mark', done ? '✓' : String(index + 1)), make('span', '', text), make('span', 'step-detail', done ? '已演示' : active ? '模拟中' : '待演示'));
            card.append(row);
          });
          content.append(card);
        }
        if (message.note) content.append(make('div', 'result-note', message.note));
        article.append(content);
      }
      const previous = demoMessageNodes.get(message);
      if (previous) { const copy = previous.querySelector?.('.message-copy-control'), nodes = Array.from(article.children); if (copy) nodes.push(copy); reconcileDemoMessages(previous, nodes); article = previous; }
      else demoMessageNodes.set(message, article);
      globalThis.AImixMessageRenderer?.attachCopyControl?.(article, { document, window, text: demoCopyText(message), getText: () => demoCopyText(message), scopeKey: copyProfile + ':' + copyVersion,
        isCurrent: () => current === copyProfile && copyViewVersion === copyVersion && sessions[copyProfile].messages.includes(message), onFeedback: notify });
      rows.push(article);
    }
    reconcileDemoMessages($('conversation'), rows);
    const running = run !== null;
    $('send').hidden = running;
    $('stop').hidden = !running;
    $('replay').disabled = running;
    $('task-state').textContent = running ? '演示播放中' : '可体验模拟输入';
  }
  function changeView(next) {
    view = current === 'demo-codex' && next === 'window' ? 'text' : next;
    $('conversation').hidden = view !== 'text';
    $('window-preview').hidden = view !== 'window';
    document.querySelectorAll('[data-view]').forEach((button) => {
      button.classList.toggle('active', button.dataset.view === view);
      button.setAttribute('aria-pressed', String(button.dataset.view === view));
    });
  }
  function cancelRun(showNotice) {
    if (!run) return;
    run.timers.forEach(clearTimeout);
    run.message.stopped = true;
    run.message.note = '演示已停止。没有影响任何真实任务。';
    run = null;
    serial++;
    if (showNotice) notify('已停止页面内的演示');
  }
  function simulate(text, action) {
    if (run || !permit(action)) return;
    changeView('text');
    const origin = current;
    const token = ++serial;
    const message = { role: 'assistant', text: '正在播放一个本地模拟流程。', steps: ['接收页面里的输入', '播放模拟进度', '展示演示结果'], step: 0, note: '没有向 Claude、Codex 或任何服务器发送内容。' };
    sessions[origin].messages.push({ role: 'user', text }, message);
    const timers = [];
    run = { token, origin, message, timers };
    [850, 1700, 2550].forEach((delay, index) => timers.push(setTimeout(() => {
      if (!run || run.token !== token || current !== origin) return;
      message.step = index + 1;
      if (index === 2) {
        message.text = '模拟完成。手机上的文字输入、进度查看和结果阅读，可以在同一个界面完成。';
        message.note = '这是一条预先编写的样例回复，不是 AI 生成结果。';
        run = null;
      }
      render();
    }, delay)));
    render();
    $('conversation').lastElementChild?.scrollIntoView({ block: 'nearest', behavior: 'auto' });
  }

  $('composer').addEventListener('submit', (event) => {
    event.preventDefault();
    const text = $('prompt').value.trim();
    if (!text) { $('prompt').focus(); return; }
    if (run) return;
    if (!permit('simulate-send')) return;
    sessions[current].draft = '';
    $('prompt').value = '';
    simulate(text, 'simulate-send');
  });
  $('prompt').addEventListener('input', () => { sessions[current].draft = $('prompt').value; });
  $('stop').addEventListener('click', () => { if (permit('simulate-stop')) { cancelRun(true); render(); } });
  $('replay').addEventListener('click', () => simulate('播放一个模拟任务，看看手机上的进度效果。', 'simulate-replay'));
  $('clear-demo').addEventListener('click', () => {
    cancelRun(false);
    copyViewVersion++;
    sessions[current] = { messages: initial(current), draft: '' };
    $('prompt').value = '';
    render();
    notify('已重置当前虚构会话');
  });
  document.querySelectorAll('[data-profile]').forEach((button) => button.addEventListener('click', () => {
    if (button.dataset.profile === current) return;
    cancelRun(false);
    copyViewVersion++;
    current = button.dataset.profile;
    $('prompt').value = sessions[current].draft;
    render();
  }));
  document.querySelectorAll('[data-view]').forEach((button) => button.addEventListener('click', () => changeView(button.dataset.view)));
  $('font-toggle').addEventListener('click', () => {
    largeFont = !largeFont;
    document.documentElement.style.setProperty('--chat-size', largeFont ? '20px' : '16px');
    $('font-toggle').setAttribute('aria-label', largeFont ? '切换为标准字体' : '切换为大号字体');
    $('font-toggle').setAttribute('aria-pressed', String(largeFont));
    notify(largeFont ? '已切换为大号字体' : '已切换为标准字体');
  });
  render();
})();
