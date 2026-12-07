'use strict';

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
    $('session-title').textContent = profile.title;
    $('session-overline').textContent = profile.overline;
    $('target-label').textContent = '发送目标：' + profile.name;
    document.querySelectorAll('[data-profile]').forEach((button) => {
      const selected = button.dataset.profile === current;
      button.classList.toggle('selected', selected);
      button.setAttribute('aria-pressed', String(selected));
    });
    const fragment = document.createDocumentFragment();
    for (const message of sessions[current].messages) {
      const article = make('article', 'message ' + message.role);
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
      fragment.append(article);
    }
    $('conversation').replaceChildren(fragment);
    const running = run !== null;
    $('send').hidden = running;
    $('stop').hidden = !running;
    $('replay').disabled = running;
    $('task-state').textContent = running ? '演示播放中' : '可体验模拟输入';
  }
  function changeView(next) {
    view = next;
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
    sessions[current] = { messages: initial(current), draft: '' };
    $('prompt').value = '';
    render();
    notify('已重置当前虚构会话');
  });
  document.querySelectorAll('[data-profile]').forEach((button) => button.addEventListener('click', () => {
    if (button.dataset.profile === current) return;
    cancelRun(false);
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

// The HTTP lab reads fixture output and explicitly bound Pal/Codex transcripts.
// Fixtures are not AI models. Explicitly bound Pal and selected desktop Codex
// sessions operate through their original processes. Claude controls require an
// explicit server binding; no profile name alone enables a real connection.
(() => {
  if (location.protocol === 'file:') return;

  const $ = (id) => document.getElementById(id);
  const make = (tag, className, text) => {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (text !== undefined) element.textContent = text;
    return element;
  };
  const sessions = new Map();
  let profiles = [];
  let current = null;
  let bridge = null;
  let stream = null;
  let retryTimer = null;
  let generation = 0;
  let syncAttempt = 0;
  let retryDelay = 1000;
  let toastTimer = null;
  let largeFont = false;
  let booting = false;
  let controlConfirmProfile = null;
  let selectedCodexProfileId = null;
  let codexCatalog = null;
  let codexCatalogVersion = 0;
  let codexDialogBusy = false;
  let codexCreateUnknown = false;
  let gatewayExitState = 'idle';
  let windowRevision = 0;
  const originalWindowNodes = Array.from($('window-preview').childNodes || $('window-preview').children || []);
  const windowButton = Array.from(document.querySelectorAll('[data-view]')).find((button) => button.dataset.view === 'window');
  const originalWindowButtonNodes = Array.from(windowButton?.childNodes || windowButton?.children || []);
  let screenIdentity = '';
  let screenNodes = null;
  let screenVersion = 0;
  let screenController = null;
  let screenPending = false;
  let claudeUsageTarget = null;
  let claudeUsageBusy = false;
  let claudeUsageVersion = 0;
  let claudeProjectsTarget = null;
  let claudeProjectsCatalog = null;
  let claudeProjectsBusy = false;
  let claudeProjectsVersion = 0;
  let claudeProjectsController = null;

  const retrySend = make('button', '', '重试上条发送（同一请求）');
  retrySend.type = 'button';
  retrySend.id = 'retry-send';
  retrySend.hidden = true;
  $('task-state').before(retrySend);
  const existingCodexAcknowledge = $('codex-acknowledge');
  const acknowledgeCodex = existingCodexAcknowledge || make('button', '', '我已核对记录，继续操作');
  acknowledgeCodex.type = 'button';
  acknowledgeCodex.id = 'codex-acknowledge';
  acknowledgeCodex.hidden = true;
  if (!existingCodexAcknowledge) $('task-state').before(acknowledgeCodex);
  const notice = make('div', 'lab-notice');
  notice.id = 'connection-notice';
  notice.setAttribute('role', 'status');
  notice.hidden = true;
  $('composer').before(notice);

  function notify(text) {
    $('toast').textContent = text;
    $('toast').hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { $('toast').hidden = true; }, 3500);
  }

  function renderGatewayInfo() {
    const gateway = bridge?.gateway;
    const connected = gateway?.authenticated === true && !bridge.deviceAuthRequired && gatewayExitState !== 'done';
    if ($('gateway-device')) $('gateway-device').hidden = !connected;
    document.querySelector('.topbar')?.classList.toggle('gateway-mode', connected);
    if (connected && $('gateway-device-label')) {
      const label = gateway.device.label.trim() || '当前设备';
      $('gateway-device-label').textContent = label;
      $('gateway-device-label').setAttribute('title', '已配对设备：' + label);
    }
    if ($('gateway-logout')) $('gateway-logout').disabled = !connected || gatewayExitState !== 'idle';
    if ($('gateway-exit-note')) $('gateway-exit-note').hidden = !connected;
    if ($('gateway-check')) $('gateway-check').hidden = gatewayExitState !== 'unknown';
    const text = {
      pending: '正在退出此设备。电脑上的 AI 任务会继续运行。',
      unknown: '无法确认退出结果，没有重试。当前页面已暂停操作，请刷新检查设备连接。',
      'auth-required': '设备授权已失效，正在转到配对页。操作不会自动重发。',
      done: '此设备已退出，正在返回配对页。'
    }[gatewayExitState] || '';
    if ($('gateway-auth-status')) { $('gateway-auth-status').textContent = text; $('gateway-auth-status').hidden = !text; }
  }

  function freezeGatewayPage(state) {
    gatewayExitState = state;
    codexCatalogVersion++;
    codexDialogBusy = false;
    closeConnection();
    generation++;
    closeControlConfirm();
    clearScreen('设备连接已结束，旧快照已清除。');
    claudeUsageVersion++;
    claudeUsageBusy = false;
    claudeProjectsVersion++;
    claudeProjectsController?.abort();
    claudeProjectsBusy = false;
    if ($('claude-usage-status')) $('claude-usage-status').textContent = '设备连接已结束。重新连接后核对原额度面板。';
    renderCodexDirectory();
    for (const session of sessions.values()) {
      session.palVersion++;
      session.sendVersion++;
      session.actionVersion++;
      session.controlConnectionUnknown = true;
    }
  }

  function handleDeviceAuth(error) {
    if (error?.code !== 'DEVICE_AUTH_REQUIRED') return false;
    freezeGatewayPage('auth-required');
    for (const session of sessions.values()) forgetControl(session);
    renderControls();
    return true;
  }

  function isActive(id, token) {
    return current === id && generation === token;
  }

  function closeConnection() {
    syncAttempt++;
    if (stream) stream.close();
    stream = null;
    clearTimeout(retryTimer);
    retryTimer = null;
  }

  function profileFor(id) { return profiles.find((profile) => profile.id === id); }

  function writable(profile) {
    return profile && profile.kind === 'fixture' && ['lab-claude', 'lab-codex'].includes(profile.id);
  }

  function readOnlyReal(profile) {
    if (codexDesktop(profile)) return true;
    if (claudeDirect(profile)) return true;
    return ['pal-cli-lab', 'codex-local'].includes(profile?.id) && profile.kind === 'real' && profile.protected !== true && profile.status === 'read-only' &&
      profile.capabilities?.read === true && (profile.capabilities?.write === false || (profile.id === 'pal-cli-lab' && profile.control?.available === true));
  }

  function claudeDirect(profile) { return globalThis.AImixBridge.isClaudeConsoleProfile?.(profile) === true; }

  function palAvailable(profile) {
    return claudeDirect(profile) || (profile?.id === 'pal-cli-lab' && readOnlyReal(profile) && profile.control?.available === true);
  }

  function codexDesktop(profile) {
    return globalThis.AImixBridge.isCodexDesktopProfile?.(profile) === true;
  }

  function codexAvailable(profile) {
    return codexDesktop(profile) && profile.protected !== true && profile.control?.available === true && profile.control?.kind === 'codex-desktop' && profile.control?.mode === 'direct';
  }

  function controlAvailable(profile) { return palAvailable(profile) || codexAvailable(profile); }
  function directAvailable(profile) { return claudeDirect(profile) || codexAvailable(profile); }

  function controlConfirmed(profile) {
    return palAvailable(profile) && $('pal-input-ready')?.checked === true && $('pal-exclusive-ready')?.checked === true;
  }

  function screenAvailable(profile) {
    return (profile?.id === 'pal-cli-lab' || claudeDirect(profile)) && readOnlyReal(profile) && profile.capabilities?.screen === true;
  }

  function clearScreen(message = '') {
    screenVersion++;
    screenController?.abort();
    screenController = null;
    screenPending = false;
    if (screenNodes) {
      screenNodes.text.textContent = '';
      screenNodes.meta.textContent = '';
      screenNodes.status.textContent = message;
      screenNodes.cancel.hidden = true;
      screenNodes.read.textContent = '读取文字快照';
    }
  }

  function updateScreenPane() {
    const profile = profileFor(current);
    const session = sessions.get(current);
    const available = screenAvailable(profile);
    const identity = available ? current + ':' + session.instanceId : '';
    if (identity !== screenIdentity) {
      clearScreen();
      screenIdentity = identity;
      $('window-preview').classList.toggle('screen-mode', available);
      if (available) {
        if (!screenNodes) {
          const panel = make('div', 'screen-panel');
          const heading = make('h3', '', '终端文字快照');
          const note = make('p', 'screen-note', '读取当前绑定 Claude 终端的可见文字。这不是图片，也不是实时画面；仅在你点击时读取。');
          const actions = make('div', 'screen-actions');
          const read = make('button', '', '读取文字快照'); read.id = 'screen-read'; read.type = 'button';
          const cancel = make('button', '', '取消读取'); cancel.id = 'screen-cancel'; cancel.type = 'button'; cancel.hidden = true;
          const meta = make('p', 'screen-meta'); meta.id = 'screen-meta';
          const status = make('p', 'screen-status', '尚未读取快照。'); status.id = 'screen-status'; status.setAttribute('role', 'status');
          const text = make('pre', 'screen-text'); text.id = 'screen-text'; text.setAttribute('tabindex', '0'); text.setAttribute('aria-label', 'Claude 终端文字快照，非实时');
          actions.append(read, cancel); panel.append(heading, note, actions, meta, status, text);
          read.addEventListener('click', readScreen);
          cancel.addEventListener('click', () => { clearScreen('已取消本页读取，晚到的结果不会显示。'); updateScreenPane(); });
          screenNodes = { panel, read, cancel, meta, status, text };
        }
        $('window-preview').replaceChildren(screenNodes.panel);
        $('window-preview').setAttribute('aria-label', profile.label + ' 终端文字快照');
        if (windowButton) windowButton.textContent = '终端快照';
      } else {
        $('window-preview').replaceChildren(...originalWindowNodes);
        $('window-preview').setAttribute('aria-label', '未开放窗口捕捉');
        if (windowButton) {
          if (originalWindowButtonNodes.length) windowButton.replaceChildren(...originalWindowButtonNodes);
          else windowButton.textContent = '窗口示意';
        }
      }
    }
    if (available && screenNodes) {
      screenNodes.read.disabled = screenPending || gatewayExitState !== 'idle' || session.transport !== 'live' || session.syncing || session.instanceId !== bridge.instanceId;
      screenNodes.cancel.hidden = !screenPending;
    }
  }

  async function readScreen() {
    const id = current;
    const session = sessions.get(id);
    if (screenPending || gatewayExitState !== 'idle' || !screenAvailable(profileFor(id)) || session?.transport !== 'live' || session.syncing) return;
    clearScreen();
    const version = screenVersion;
    const instanceId = session.instanceId;
    screenPending = true;
    screenController = new AbortController();
    const signal = screenController.signal;
    const valid = () => version === screenVersion && current === id && session.instanceId === instanceId && bridge.instanceId === instanceId &&
      gatewayExitState === 'idle' && screenAvailable(profileFor(id)) && !signal.aborted;
    screenNodes.status.textContent = '正在读取指定 Pal 的可见文字…';
    updateScreenPane();
    try {
      const result = await bridge.screen(id, { signal });
      if (!valid()) return;
      screenNodes.text.textContent = result.screen.text;
      screenNodes.meta.textContent = '采集于 ' + new Date(result.capturedAt).toLocaleString('zh-CN', { hour12: false }) + ' · ' +
        result.screen.columns + ' 列 × ' + result.screen.rows + ' 行 · ' + (result.screen.clipped ? '内容已裁剪' : '未裁剪');
      screenNodes.status.textContent = '这是上述时间点的文字快照，不会自动更新。';
      screenNodes.read.textContent = '刷新文字快照';
    } catch (error) {
      if (handleDeviceAuth(error)) return;
      if (!valid()) return;
      screenNodes.text.textContent = '';
      screenNodes.meta.textContent = '';
      screenNodes.status.textContent = '未获得当前快照：' + error.message + ' 请同步后手动重试。';
    } finally {
      if (version === screenVersion) { screenPending = false; screenController = null; updateScreenPane(); }
    }
  }

  function cleanupLegacyCodexControl() {
    for (const name of ['localStorage', 'sessionStorage']) {
      try {
        const storage = globalThis[name];
        if (!storage) continue;
        for (let index = storage.length - 1; index >= 0; index--) {
          const key = storage.key(index);
          if (key?.startsWith('aimix:codex-control:')) storage.removeItem(key);
        }
      } catch { /* Removing obsolete Codex-only credentials is best-effort. */ }
    }
  }

  function leaseValid(session) {
    return Boolean(session?.profileId === 'pal-cli-lab' && session.controlToken && Number.isFinite(session.control?.expiresAt) && session.control.expiresAt > Date.now());
  }
  const leasePrefix = 'aimix:pal-control:';
  function leaseKey(session) { return leasePrefix + encodeURIComponent(session.instanceId) + ':pal-cli-lab'; }
  function leaseStorage() { try { return globalThis.sessionStorage || null; } catch { return null; } }
  function clearStaleLeases(instanceId) {
    try {
      const storage = leaseStorage();
      if (!storage) return;
      const keep = leasePrefix + encodeURIComponent(instanceId) + ':pal-cli-lab';
      for (let index = storage.length - 1; index >= 0; index--) {
        const key = storage.key(index);
        if (key?.startsWith(leasePrefix) && key !== keep) storage.removeItem(key);
      }
    } catch { /* Storage is optional for the original Pal flow. */ }
  }
  function saveLease(session) {
    if (session.profileId !== 'pal-cli-lab' || !session.controlToken || !Number.isFinite(session.control?.expiresAt)) return;
    try { leaseStorage()?.setItem(leaseKey(session), JSON.stringify({ controlToken: session.controlToken, expiresAt: session.control.expiresAt })); } catch { /* Never fall back to localStorage for Pal. */ }
  }
  function restoreLease(session) {
    const recoverableError = session.control?.state === 'error' && session.capabilities?.read === true && session.capabilities?.disconnect === true;
    if (session.profileId !== 'pal-cli-lab' || session.controlToken || session.control?.available !== true ||
        (!['active', 'pending', 'unknown', 'expired'].includes(session.control?.state) && !recoverableError)) return;
    try {
      const storage = leaseStorage();
      const saved = JSON.parse(storage?.getItem(leaseKey(session)) || 'null');
      if (saved && typeof saved.controlToken === 'string' && saved.controlToken.length > 0 && saved.controlToken.length <= 1024 &&
          Number.isFinite(saved.expiresAt) && saved.expiresAt === session.control.expiresAt) {
        session.controlToken = saved.controlToken;
        scheduleLease(session.profileId, session);
      } else if (saved) storage?.removeItem(leaseKey(session));
    } catch { /* Malformed or unavailable storage grants no Pal control. */ }
  }
  function forgetControl(session) {
    clearTimeout(session.leaseTimer);
    session.leaseTimer = null;
    session.controlToken = null;
    if (session.profileId === 'pal-cli-lab') { try { leaseStorage()?.removeItem(leaseKey(session)); } catch { /* No storage fallback. */ } }
  }
  function scheduleLease(id, session) {
    clearTimeout(session.leaseTimer);
    session.leaseTimer = null;
    if (!leaseValid(session)) return;
    const token = session.controlToken;
    const instance = session.instanceId;
    session.leaseTimer = setTimeout(() => {
      if (session.controlToken !== token || session.instanceId !== instance) return;
      session.leaseTimer = null;
      session.controlNotice = '控制租约已到期；可由原控制页面显式延长，续租前不能发送或中断。';
      if (current === id) { closeConnection(); syncAndStream(id, ++generation); renderControls(); }
    }, Math.max(1, Math.min(2147483647, session.control.expiresAt - Date.now())));
  }

  function applyProfileState(id, state, { fromHistory = false } = {}) {
    const session = sessions.get(id);
    if (!session || !state || typeof state !== 'object') return;
    bridge.updateProfile?.(id, state);
    profiles = profiles.map((profile) => profile.id !== id ? profile : {
      ...profile,
      ...(state.capabilities ? { capabilities: { ...state.capabilities } } : {}),
      ...(state.control ? { control: { ...state.control } } : {})
    });
    const codex = profileFor(id)?.source === 'codex-desktop-ipc';
    const direct = codex || claudeDirect(profileFor(id));
    if (id !== 'pal-cli-lab' && !direct) return;
    if (state.control) {
      if (!direct) {
        const changedLease = session.controlToken && Number.isFinite(session.control?.expiresAt) && state.control.expiresAt !== session.control.expiresAt;
        const ownRenewal = session.palRequest?.action === 'renew' && ['submitting', 'unknown'].includes(session.palRequest.state);
        const ownConnect = session.palRequest?.action === 'connect' && session.palRequest.state === 'submitting';
        if (changedLease && !ownRenewal && !ownConnect) forgetControl(session);
      }
      session.control = { ...state.control };
    }
    if (state.capabilities) session.capabilities = { ...state.capabilities };
    session.controlConnectionUnknown = false;
    if (!direct) {
      const recoverableError = session.control?.state === 'error' && session.capabilities?.read === true && session.capabilities?.disconnect === true;
      if (session.control?.available !== true || session.control?.state === 'disconnected' ||
          (session.control?.state === 'error' && !recoverableError)) forgetControl(session);
      restoreLease(session);
    }
    const request = session.palRequest;
    if (!direct && request?.state === 'unknown' && ['connect', 'disconnect'].includes(request.action) && ['disconnected', 'expired'].includes(session.control?.state) && !session.controlToken) {
      session.palRequest = null;
      session.error = '';
      session.controlNotice = request.action === 'disconnect' ? '已确认手机控制解除；原会话任务不会因此终止。' : '已确认当前没有启用控制，可重新核对后启用。';
    }
    const receipt = session.control?.lastAction;
    if (request && receipt && typeof request.requestId === 'string' && receipt.requestId === request.requestId && receipt.action === request.action && request.state !== 'confirmed') {
      if (receipt.state === 'confirmed' && ((codex && ['send', 'stop'].includes(request.action)) ||
          (request.action === 'send' && receipt.code === 'TRANSCRIPT_CONFIRMED') || (request.action === 'stop' && receipt.code === 'CLI_IDLE_OBSERVED') ||
          (request.action === 'command' && session.control?.panel?.state === 'open') || (request.action === 'close-panel' && !session.control?.panel && session.control?.state === 'ready') ||
          (request.action === 'select-project' && session.control?.state === 'ready'))) {
        request.state = 'confirmed';
        session.error = '';
        if (['send', 'command'].includes(request.action) && typeof request.text === 'string' && session.draft === request.text) {
          session.draft = '';
          if (current === id && $('prompt').value === request.text) $('prompt').value = '';
        }
      } else if (receipt.state === 'unknown') request.state = 'unknown';
      else if (receipt.state === 'queued' && session.control?.state !== 'unknown') request.state = 'queued';
    }
    if (direct) {
      if (fromHistory) {
        session.codexRecovery = null;
        if (session.control?.mode === 'direct' && session.control.state === 'unknown' && receipt?.state === 'unknown' && typeof receipt.requestId === 'string') {
          session.codexRecovery = { requestId: receipt.requestId, instanceId: session.instanceId, observedAt: Date.now(), source: 'server' };
        } else if (claudeDirect(profileFor(id)) && session.control.state === 'unknown' && session.control.panel?.state === 'unknown' && typeof session.control.panel.requestId === 'string') {
          session.codexRecovery = { requestId: session.control.panel.requestId, instanceId: session.instanceId, observedAt: Date.now(), source: 'panel' };
        } else if (session.control?.mode === 'direct' && session.control.state === 'ready' && request?.state === 'unknown' && ['send', 'stop', 'acknowledge', 'command', 'close-panel', 'select-project'].includes(request.action)) {
          session.codexRecovery = { requestId: request.requestId, instanceId: session.instanceId, observedAt: Date.now(), source: 'local' };
        }
        if (['ready', 'panel'].includes(session.control.state) && request?.action === 'acknowledge' && (request.state === 'queued' ||
            (receipt?.requestId === request.requestId && receipt?.action === 'acknowledge' && receipt?.state === 'confirmed'))) {
          session.palRequest = null;
          session.codexRecovery = null;
          session.error = '';
          session.controlNotice = '已核对并恢复操作；没有重新发送原消息。';
        }
      } else if (session.codexRecovery && (session.control.state === 'pending' ||
          (session.control.state === 'unknown' && receipt?.requestId !== session.codexRecovery.requestId))) session.codexRecovery = null;
    }
    if (!direct && session.controlToken) { saveLease(session); scheduleLease(id, session); }
  }

  function closeControlConfirm() {
    controlConfirmProfile = null;
    if ($('pal-control-confirm')) $('pal-control-confirm').hidden = true;
    if ($('pal-input-ready')) $('pal-input-ready').checked = false;
    if ($('pal-exclusive-ready')) $('pal-exclusive-ready').checked = false;
  }

  function readable(profile) { return writable(profile) || readOnlyReal(profile); }

  function preferredProfile(available) {
    try {
      const saved = leaseStorage()?.getItem('aimix:last-profile');
      if (available.some(profile => profile.id === saved)) return saved;
    } catch { /* An unavailable tab store never blocks the initial view. */ }
    return available.find((profile) => profile.id === 'codex-local')?.id ||
      available.find((profile) => profile.id === 'lab-claude')?.id || available[0].id;
  }

  function emptyText(id) {
    if (codexAvailable(profileFor(id))) return '等待原 Codex 对话记录。已连接电脑，操作所选对话。';
    if (claudeDirect(profileFor(id))) return '等待原 Claude 会话记录。已连接电脑，可操作当前绑定的对话。';
    if (palAvailable(profileFor(id))) return '等待原 Pal 会话记录。启用控制后可以发送，收到的原会话记录会显示在这里。';
    return readOnlyReal(profileFor(id)) ? '仅核对会话，不会发送指令。正在等待已绑定会话的记录。' :
      '尚无测试记录。输入一段文字，可验证本地进程、历史记录与停止操作；不会调用 AI。';
  }

  function setStatus(session, status) {
    if (typeof status !== 'string') return;
    session.status = status;
    session.stateRevision++;
  }
  function setSourceStatus(session, status) {
    if (['busy', 'idle', 'unknown'].includes(status)) session.executionStatus = status;
  }

  function reconcileInstance(instanceId) {
    if (!instanceId || instanceId !== bridge.instanceId) return false;
    if (![...sessions.values()].some((session) => session.instanceId !== instanceId)) return false;
    clearScreen('服务实例已变化，旧快照已清除。');
    claudeUsageVersion++; claudeUsageBusy = false;
    claudeProjectsVersion++; claudeProjectsBusy = false; claudeProjectsController?.abort(); claudeProjectsController = null;
    codexCatalog = null;
    clearStaleLeases(instanceId);
    const available = installProfiles(bridge.profiles, instanceId);
    let changed = false;
    for (const [id, session] of sessions) {
      if (session.instanceId === instanceId) continue;
      changed = true;
      const unresolved = session.pending || session.inFlightRequest || (session.palRequest?.state !== 'confirmed' ? session.palRequest : null);
      if (unresolved?.text && session.draft.trim() !== unresolved.text.trim()) {
        session.draft = session.draft ? session.draft + '\n\n' + unresolved.text : unresolved.text;
      }
      session.restartNotice = '本地服务重启，本轮实验已更新。' + (unresolved ?
        '旧请求结果未知，旧编号已禁用重试；文字已保留为草稿，请核对后自行决定是否作为新请求发送。' : '');
      session.instanceId = instanceId;
      session.events.clear();
      resetTimeline(session);
      session.activities.clear();
      session.activityOpen.clear();
      session.cursor = 0;
      session.pending = null;
      session.inFlightRequest = null;
      forgetControl(session);
      session.palRequest = null;
      session.palVersion++;
      session.control = { ...profileFor(id)?.control };
      session.capabilities = { ...profileFor(id)?.capabilities };
      session.sendVersion++;
      session.actionVersion++;
      session.sending = false;
      session.actionBusy = false;
      session.transport = 'connecting';
      session.error = '';
      session.stateRevision++;
      if (id === current) $('prompt').value = session.draft;
    }
    if (!changed) return false;
    closeConnection();
    notify('本地服务重启，本轮实验已更新');
    if (current && readable(profileFor(current))) {
      renderHistory(current);
      syncAndStream(current, ++generation, true);
    } else {
      current = null;
      selectProfile(preferredProfile(available));
    }
    return true;
  }

  function renderControls() {
    renderApplications();
    const session = sessions.get(current);
    const profile = profileFor(current);
    const enabled = writable(profile);
    const real = readOnlyReal(profile);
    const controlled = controlAvailable(profile);
    const readOnly = real && !controlled;
    document.querySelector('.session')?.classList.toggle('read-only', readOnly);
    document.querySelector('.session')?.classList.toggle('pal-control', controlled);
    const sending = Boolean(session?.sending);
    const running = ['running', 'stopping'].includes(session?.status);
    const usable = enabled && session?.instanceId === bridge?.instanceId && session?.transport === 'live' && !session?.syncing &&
      ['ready', 'stopped'].includes(session.status);

    $('prompt').disabled = !enabled;
    $('send').textContent = readOnly ? '只读，未开放输入' : '发送到测试程序 ↑';
    $('send').hidden = running;
    $('send').disabled = !usable || sending || Boolean(session?.pending) || Boolean(session?.actionBusy);
    $('stop').textContent = session?.status === 'stopping' ? '正在停止…' : '停止测试程序 ■';
    $('stop').hidden = readOnly || !running;
    $('stop').disabled = !enabled || session?.status === 'stopping' || Boolean(session?.actionBusy);
    $('replay').disabled = booting || Boolean(session?.syncing);
    $('clear-demo').textContent = readOnly ? '只读连接' : session?.status === 'offline' ? '重新连接' : '断开连接';
    $('clear-demo').disabled = !enabled || Boolean(session?.actionBusy) || sending;
    retrySend.hidden = !session?.pending || sending;
    retrySend.disabled = !enabled || session?.pending?.instanceId !== session?.instanceId || session?.instanceId !== bridge?.instanceId || session?.transport !== 'live' || session?.status === 'offline' || Boolean(session?.actionBusy);

    const statusNames = { ready: '就绪', running: '测试程序运行中', stopping: '正在停止', stopped: '已停止', offline: '已断开', 'read-only': '只读显示，未开放输入', unbound: '未绑定', protected: '受保护', error: '程序出错' };
    $('task-state').textContent = !session ? (booting ? '正在连接本地服务' : '本地服务未连接') :
      session.syncing ? '正在补齐记录' : sending ? '正在提交' :
      session.transport === 'retrying' ? '连接中断，正在重连' :
      session.transport === 'connecting' ? '正在连接事件流' :
      (readOnly && profile.id === 'pal-cli-lab' && session.status === 'read-only' ?
        (session.executionStatus === 'busy' ? 'Pal 正在工作 · 只读' : session.executionStatus === 'idle' ? 'Pal 空闲 · 只读' : '来源状态待确认 · 只读') :
        (statusNames[session.status] || session.status));
    notice.hidden = !session?.error && !session?.pending && !session?.restartNotice;
    notice.textContent = session?.pending ?
      '上条发送结果尚未确认。请先检查记录；需要重试时点击「重试上条发送」，将沿用同一请求编号，不会自动重复发送。' :
      (session?.error || session?.restartNotice || (readOnly ? '仅核对会话，不会发送指令。只读显示，未开放输入。' : ''));
    renderPalControls(profile, session);
    renderClaudeShortcuts(profile, session);
    renderGatewayInfo();
    updateScreenPane();
    if (gatewayExitState !== 'idle') {
      for (const id of ['prompt', 'send', 'stop', 'replay', 'clear-demo', 'retry-send', 'pal-control-toggle', 'pal-control-enable', 'pal-control-renew', 'pal-control-release', 'codex-acknowledge', 'codex-conversations-open', 'codex-new-open', 'codex-create-submit', 'codex-catalog-refresh', 'claude-usage-open', 'claude-usage-close', 'claude-usage-return', 'claude-usage-refresh', 'claude-usage-recover', 'claude-projects-open', 'claude-projects-refresh', 'claude-project-preview-submit', 'claude-project-path']) {
        if ($(id)) $(id).disabled = true;
      }
    }
  }

  function renderPalControls(profile, session) {
    const direct = directAvailable(profile);
    const pal = palAvailable(profile) && !direct;
    const enable = $('pal-control-toggle');
    const release = $('pal-control-release');
    const renew = $('pal-control-renew');
    const state = $('pal-control-state');
    if (enable) enable.hidden = !pal;
    if (release) release.hidden = !pal || !session?.controlToken;
    if (renew) renew.hidden = !pal || !session?.controlToken;
    if (state) state.hidden = !pal && !direct;
    acknowledgeCodex.hidden = true;
    if (!pal) {
      closeControlConfirm();
      if (direct) renderDirectControls(profile, session);
      return;
    }
    if (session.controlToken && !leaseValid(session)) session.controlNotice = '控制租约已到期；可显式延长，续租前不能发送或中断。';
    const caps = session.capabilities || profile.capabilities || {};
    const validLease = leaseValid(session);
    const ready = session.transport === 'live' && !session.syncing && session.instanceId === bridge.instanceId && !applicationAffects(profile.id);
    const pending = ['submitting', 'queued', 'unknown'].includes(session.palRequest?.state);
    const active = validLease && session.control?.state === 'active' && !session.controlConnectionUnknown;
    const ownsLease = validLease && ['active', 'pending'].includes(session.control?.state) && !session.controlConnectionUnknown;
    const busy = session.executionStatus === 'busy';
    $('prompt').disabled = false;
    $('prompt').maxLength = 4000;
    $('send').textContent = '发送到真实 Pal ↑';
    $('send').hidden = false;
    $('send').disabled = !ready || !active || caps.write !== true || session.executionStatus !== 'idle' || pending || session.sending || session.actionBusy;
    $('stop').textContent = '请求中断 Pal ■';
    $('stop').hidden = !busy;
    $('stop').disabled = !ready || !active || caps.stop !== true || !busy || session.actionBusy || session.sending || pending;
    retrySend.hidden = true;
    $('clear-demo').disabled = true;
    if (enable) {
      enable.textContent = session.control?.state === 'expired' ? '重新启用 Pal 控制' : '启用 Pal 控制';
      enable.hidden = validLease;
      enable.disabled = !ready || caps.connect !== true || session.executionStatus !== 'idle' || session.actionBusy || session.sending;
    }
    if (release) { release.textContent = '解除 Pal 控制'; release.disabled = !ready || !session.controlToken || caps.disconnect !== true || session.actionBusy || session.sending; }
    if (renew) renew.disabled = !ready || !session.controlToken || caps.renew !== true || !['active', 'expired'].includes(session.control?.state) || session.actionBusy || session.sending || session.palRequest?.state === 'unknown';
    if ($('pal-control-enable')) $('pal-control-enable').disabled = controlConfirmProfile !== current || !ready || caps.connect !== true || !controlConfirmed(profile) || session.actionBusy;
    if ($('pal-control-title')) $('pal-control-title').textContent = '启用当前 Pal 的手机独占输入';
    if ($('pal-control-description')) $('pal-control-description').textContent = '仅控制已绑定的原 Pal CLI，租期 15 分钟。请先核对：';
    if ($('pal-input-ready-row')) $('pal-input-ready-row').hidden = false;
    if ($('pal-exclusive-ready-row')) $('pal-exclusive-ready-row').hidden = false;
    let description = session.controlNotice || '当前只读。确认原 CLI 输入框为空后，可启用 15 分钟手机独占输入。';
    const request = session.palRequest || (['queued', 'unknown'].includes(session.control?.lastAction?.state) ? session.control.lastAction : null);
    if (request?.state === 'submitting') description = request.action === 'connect' ? '正在启用手机独占输入…' : request.action === 'disconnect' ? '正在解除手机控制…' : request.action === 'renew' ? '正在延长控制租约，不发送输入…' : request.action === 'stop' ? '正在提交中断请求…' : '正在提交输入；草稿暂时保留。';
    else if (request?.state === 'queued') description = request.action === 'stop' ? '已请求中断，等待 CLI 状态。只发送一次 Escape，不代表工具或子任务已取消。' : '已入队，等待原 CLI 日志确认；草稿暂时保留。';
    else if (request?.state === 'unknown' || session.control?.state === 'unknown') description = '操作结果未知，没有自动重发。请核对原会话记录，解除控制后重新确认；草稿已保留。';
    else if (request?.state === 'confirmed') description = request.action === 'stop' ? '已观察到 CLI 空闲；不代表所有工具或子任务已终止。' : '原 CLI 日志已确认收到该输入。';
    else if (active) description = '手机独占输入已启用，仅发送单行普通文本。';
    else if (!session.controlToken && ['active', 'pending'].includes(session.control?.state)) description = '控制租约已被占用，本页没有控制凭证，保持只读。';
    if (session.controlToken && !validLease) description = '控制租约已到期；点击「延长控制」重新取得 15 分钟权限，续租前不能发送或中断。';
    if (session.control?.state === 'error') description = '控制校验未通过，输入与中断已暂停。请先解除控制，再重新核对原会话。';
    if (request?.action === 'connect' && request.state === 'unknown' && !session.controlToken) description = '启用结果未知，本页未取得控制凭证，不会发送输入。请等待租约到期，或由持有凭证的页面解除控制。';
    if (session.controlConnectionUnknown) description = '连接状态未知，已暂停发送和中断；正在重读本地状态。';
    if (validLease) description += ' 租约至 ' + new Date(session.control.expiresAt).toLocaleTimeString('zh-CN', { hour12: false }) + '。';
    if (state) state.textContent = description;
    $('task-state').textContent = session.sending || session.actionBusy ? '正在提交操作' : session.controlConnectionUnknown ? '控制状态待确认' : busy ? 'Pal 正在工作' : session.executionStatus === 'idle' ? 'Pal 空闲' : '来源状态待确认';
    const controlLabel = session.controlConnectionUnknown || session.control?.state === 'unknown' ? '控制待确认' : session.control?.state === 'error' ? '控制校验失败' : session.control?.state === 'expired' || (session.controlToken && !validLease) ? '控制已到期' : ['active', 'pending'].includes(session.control?.state) ? '控制已启用' : session.control?.state === 'disconnected' ? '控制未启用' : '控制状态待确认';
    document.querySelector('.demo-pill').textContent = '真实 Pal · ' + controlLabel;
    document.querySelector('.sample-label').textContent = ownsLease ? '原 Pal CLI · 手机独占输入' : '原 Pal CLI · 只读';
    $('prompt').placeholder = '单行普通文本，最多 4000 字符；启用控制后发送…';
    $('target-label').textContent = '发送目标：已绑定的真实 Pal CLI';
    document.querySelector('label[for="prompt"]').textContent = '发送到已绑定的真实 Pal CLI，仅支持单行普通文本';
    document.querySelector('.composer-footnote').textContent = '只控制绑定的原 Pal CLI；解除控制不会终止任务。Codex 选择对话后直接操作，Moss 禁止访问。';
  }

  function codexRecoveryId(session) {
    const recovery = session?.codexRecovery;
    if (!recovery || recovery.instanceId !== session.instanceId || recovery.instanceId !== bridge.instanceId ||
        Date.now() - recovery.observedAt > 60000 || Date.now() < recovery.observedAt) return null;
    const control = session.control;
    if (control?.mode !== 'direct') return null;
    if (recovery.source === 'server' && control.state === 'unknown' && control.lastAction?.state === 'unknown' && control.lastAction.requestId === recovery.requestId) return recovery.requestId;
    if (recovery.source === 'panel' && control.kind === 'claude-console' && control.state === 'unknown' && control.panel?.state === 'unknown' && control.panel.requestId === recovery.requestId) return recovery.requestId;
    if (recovery.source === 'local' && control.state === 'ready' && session.palRequest?.state === 'unknown' && session.palRequest.requestId === recovery.requestId) return recovery.requestId;
    return null;
  }

  function renderDirectControls(profile, session) {
    const claude = claudeDirect(profile);
    const name = claude ? (profile.id === 'claude-moss' ? 'Claude Moss' : 'Claude Pal') : 'Codex';
    const caps = session.capabilities || {};
    const ready = session.transport === 'live' && !session.syncing && session.instanceId === bridge.instanceId && !applicationAffects(profile.id);
    const blocked = ['submitting', 'queued', 'unknown'].includes(session.palRequest?.state);
    const healthy = session.control?.mode === 'direct' && session.control.state === 'ready' && !session.controlConnectionUnknown;
    const busy = session.executionStatus === 'busy';
    $('prompt').disabled = false;
    $('prompt').maxLength = 4000;
    $('prompt').placeholder = claude ? '发给当前 ' + name + '，单行普通文本，最多 4000 字符…' : '发给所选 Codex 对话，支持多行，最多 4000 字符…';
    $('send').textContent = '发送到 ' + name + ' ↑';
    $('send').hidden = false;
    $('send').disabled = !ready || !healthy || caps.write !== true || session.executionStatus !== 'idle' || blocked || session.sending || session.actionBusy;
    $('stop').textContent = claude ? '请求中断 ' + name + ' ■' : '中断当前轮次 ■';
    $('stop').hidden = !busy;
    $('stop').disabled = !ready || !healthy || caps.stop !== true || !busy || blocked || session.sending || session.actionBusy;
    retrySend.hidden = true;
    $('clear-demo').disabled = true;
    const request = session.palRequest || session.control?.lastAction;
    let description = claude ? '已连接原 Claude 终端，可直接发送单行文本；请勿与电脑同时输入。' : '已连接电脑，操作所选对话。';
    if (claude && session.control?.firstTranscriptPending) description = '新 Claude 会话已连接，可先选择项目、查看额度或直接发送首条任务。';
    if (request?.state === 'submitting') description = request.action === 'acknowledge' ? '正在核对并恢复操作；不会重新发送原消息。' : request.action === 'stop' ? '正在提交指定轮次的中断请求…' : '正在发送；原草稿暂时保留。';
    else if (request?.state === 'queued') description = request.action === 'acknowledge' ? '核对已受理，正在读取恢复结果。' : request.action === 'stop' ? (claude ? '已请求中断，等待 CLI 状态。只发送一次 Escape，不代表工具或子任务已取消。' : '已请求中断所选对话的当前轮次，等待桌面确认。') : (claude ? '已入队，等待原 CLI 日志确认；草稿暂时保留。' : '桌面已受理，等待原 Codex 对话记录确认；草稿暂时保留。');
    else if (request?.state === 'confirmed') description = request.action === 'acknowledge' ? '已核对记录，可继续操作；原请求不会重发。' : request.action === 'stop' ? (claude ? '已观察到 CLI 空闲；不代表所有工具或子任务已终止。' : '原桌面已确认中断指定轮次；其他对话不受影响。') : (claude ? '原 CLI 日志已确认收到该输入。' : '原 Codex 对话记录已确认收到该输入。');
    else if (request?.state === 'unknown' || session.control?.state === 'unknown') description = '操作结果未知，草稿已保留，没有自动重发。请核对记录，再继续操作。';
    if (claude && request?.state === 'confirmed' && request.action === 'close-panel') description = '已关闭原额度面板，可继续输入。';
    if (claude && request?.state === 'confirmed' && request.action === 'command') description = '已在原终端执行 /usage，可查看额度面板。';
    if (claude && session.control?.panel?.state === 'open') description = '额度面板已打开，关闭面板后可继续输入。';
    if (claude && session.control?.firstInputAwaitingLog && !session.control?.panel) description = '首条输入已尝试，正在等待原 Claude 生成会话记录，不会重复发送。';
    if (session.control?.state === 'error') description = '原进程状态校验失败，暂时不能发送或中断；请重新同步。';
    if (session.controlConnectionUnknown || !ready) description = '正在核对电脑连接，暂时不能发送或中断。';
    const recoverable = Boolean(codexRecoveryId(session));
    acknowledgeCodex.hidden = !recoverable;
    acknowledgeCodex.disabled = !ready || session.actionBusy || session.sending;
    if (!recoverable && ready && (request?.state === 'unknown' || session.control?.state === 'unknown')) description += ' 请先重新同步，取得当前异常记录。';
    if ($('pal-control-state')) $('pal-control-state').textContent = description;
    $('task-state').textContent = session.actionBusy || session.sending ? '正在提交操作' : busy ? name + ' 正在工作' : session.executionStatus === 'idle' ? name + ' 空闲' : '来源状态待确认';
    document.querySelector('.demo-pill').textContent = name + ' · ' + (!ready ? '连接待确认' : session.control.state === 'unknown' ? '结果待核对' : '已连接');
    document.querySelector('.sample-label').textContent = claude ? '原 Claude CLI · 直接操作' : '原桌面对话 · 直接操作';
    $('target-label').textContent = '发送目标：' + profile.label;
    document.querySelector('label[for="prompt"]').textContent = claude ? '发送到当前绑定的 ' + name + '，仅支持单行普通文本' : '发送到所选真实 Codex 对话，支持多行文本';
    document.querySelector('.composer-footnote').textContent = claude ? '仅控制当前绑定的原 Claude 进程；发现终端已有草稿会暂停发送。' : '操作所选原桌面对话；不会修改原窗口的未发送草稿。当前开发对话只读。';
  }

  function showClaudeDialog(id) {
    const dialog = $(id);
    if (!dialog) return false;
    globalThis.AImixUIShell?.mount(document, window)?.closeNavigation(false);
    if (!dialog.open) {
      if (typeof dialog.showModal === 'function') dialog.showModal();
      else { dialog.hidden = false; dialog.setAttribute('open', ''); }
    }
    return true;
  }

  function hideClaudeDialog(id) {
    const dialog = $(id);
    if (typeof dialog?.close === 'function') dialog.close();
    else { dialog?.removeAttribute?.('open'); if (dialog) dialog.hidden = true; }
  }

  function usagePanel(session) { return globalThis.AImixBridge.claudeUsagePanel?.(session?.control?.panel) || null; }

  function renderClaudeShortcuts(profile, session) {
    const available = claudeDirect(profile);
    const ready = available && session?.transport === 'live' && !session.syncing && session.instanceId === bridge?.instanceId && gatewayExitState === 'idle';
    const panel = usagePanel(session);
    if ($('claude-usage-open')) {
      $('claude-usage-open').hidden = !available;
      $('claude-usage-open').textContent = panel ? '返回额度面板' : '查看额度';
      $('claude-usage-open').disabled = !ready || session.actionBusy || session.sending ||
        (!panel && session.capabilities?.command !== true && !['command', 'close-panel'].includes(session.palRequest?.action));
    }
    if ($('claude-projects-open')) {
      $('claude-projects-open').hidden = !available;
      $('claude-projects-open').disabled = !ready || session.actionBusy || session.sending || !bridge?.claudeProjects;
    }
    renderClaudeUsage();
    renderClaudeProjects();
  }

  function renderClaudeUsage() {
    if (!claudeUsageTarget || !$('claude-usage-dialog')) return;
    const target = claudeUsageTarget, session = sessions.get(target.profileId), profile = profileFor(target.profileId);
    if (!session || target.instanceId !== session.instanceId || target.instanceId !== bridge?.instanceId) {
      $('claude-usage-status').textContent = '连接实例已变化，请返回并重新同步当前账号。';
      $('claude-usage-windows').replaceChildren(); $('claude-usage-text').textContent = ''; $('claude-usage-captured').textContent = '';
      $('claude-usage-refresh').disabled = true; $('claude-usage-return').disabled = claudeUsageBusy; $('claude-usage-close').disabled = claudeUsageBusy;
      if ($('claude-usage-recover')) $('claude-usage-recover').hidden = true;
      return;
    }
    const panel = usagePanel(session), ready = gatewayExitState === 'idle' && session.transport === 'live' && !session.syncing;
    $('claude-usage-account').textContent = profile?.label || 'Claude';
    $('claude-usage-status').textContent = target.error || (claudeUsageBusy ? target.activity || '正在读取额度面板…' : panel?.state === 'open' ? '以下为当前账号的剩余额度。' :
      panel ? '额度面板状态待核对。刷新读取当前状态，不会重新执行 /usage。' : '尚未确认原终端打开了额度面板。返回后可重新同步并核对。');
    const cards = [];
    for (const [key, label] of [['session', '本次会话'], ['week', '本周 · 所有模型']]) {
      const quota = panel?.usage?.[key]; if (!quota) continue;
      const card = make('section', 'claude-usage-window');
      card.append(make('h3', '', label));
      const value = make('div', 'claude-usage-value');
      value.append(make('strong', '', String(quota.remainingPercent) + '%'), make('span', '', '剩余'));
      const meter = make('div', 'claude-usage-meter');
      meter.setAttribute('role', 'progressbar'); meter.setAttribute('aria-label', label + '剩余额度');
      meter.setAttribute('aria-valuemin', '0'); meter.setAttribute('aria-valuemax', '100'); meter.setAttribute('aria-valuenow', String(quota.remainingPercent));
      const fill = make('span'); fill.style.width = quota.remainingPercent + '%'; meter.append(fill);
      card.append(value, meter, make('p', '', '已用 ' + quota.usedPercent + '%' + (quota.resetText ? ' · 重置：' + quota.resetText : '')));
      cards.push(card);
    }
    $('claude-usage-windows').replaceChildren(...cards);
    if (panel?.state === 'open' && !cards.length && !target.error && !claudeUsageBusy) $('claude-usage-status').textContent = '未读到额度百分比，可查看原始文字或刷新面板。';
    if (panel?.usageError && !target.error && !claudeUsageBusy) $('claude-usage-status').textContent = 'Claude 暂时未能刷新额度，旧数值已隐藏。可关闭面板后重新查询。';
    $('claude-usage-text').textContent = panel?.screen?.text || '';
    $('claude-usage-details').hidden = !panel?.screen?.text;
    $('claude-usage-captured').textContent = panel?.capturedAt ? '采集于 ' + new Date(panel.capturedAt).toLocaleString('zh-CN', { hour12: false }) + (panel.screen?.clipped ? ' · 原始文字可能未完整显示' : '') : '';
    $('claude-usage-refresh').disabled = !ready || claudeUsageBusy || session.actionBusy;
    if ($('claude-usage-recover')) {
      $('claude-usage-recover').hidden = !codexRecoveryId(session);
      $('claude-usage-recover').disabled = !ready || claudeUsageBusy || session.actionBusy || target.profileId !== current;
    }
    const closingAllowed = !panel || (panel.state === 'open' && session.capabilities?.closePanel === true);
    $('claude-usage-return').textContent = panel ? '关闭面板并返回输入' : '返回对话';
    $('claude-usage-return').disabled = claudeUsageBusy || (panel && (!ready || !closingAllowed || session.actionBusy));
    $('claude-usage-close').disabled = $('claude-usage-return').disabled;
  }

  async function refreshClaudeUsage() {
    const target = claudeUsageTarget, session = sessions.get(target?.profileId);
    if (!target || !session || claudeUsageBusy || gatewayExitState !== 'idle' || target.instanceId !== bridge.instanceId) return;
    const version = ++claudeUsageVersion;
    const valid = () => claudeUsageTarget === target && version === claudeUsageVersion && target.instanceId === session.instanceId && target.instanceId === bridge.instanceId;
    claudeUsageBusy = true; target.error = ''; target.activity = '正在重新读取原终端额度面板…'; renderClaudeUsage();
    try {
      const state = await bridge.history(target.profileId, session.cursor);
      if (!valid()) return;
      applyProfileState(target.profileId, state, { fromHistory: true });
      setSourceStatus(session, state.executionStatus || state.sourceStatus); setStatus(session, state.status);
      if (usagePanel(session)) {
        const revision = session.stateRevision;
        const snapshot = await bridge.screen(target.profileId);
        if (!valid()) return;
        if (session.stateRevision === revision && snapshot.control) {
          applyProfileState(target.profileId, snapshot);
          setSourceStatus(session, snapshot.executionStatus);
        }
      }
    } catch (error) {
      if (handleDeviceAuth(error)) return;
      if (valid()) { target.error = error.message; if (session.control?.panel) session.control.panel = { ...session.control.panel, screen: null, usage: null, capturedAt: null }; }
    } finally {
      if (valid()) { claudeUsageBusy = false; renderControls(); }
    }
  }

  async function openClaudeUsage({ fromComposer = false } = {}) {
    const id = current, profile = profileFor(id), session = sessions.get(id);
    if (!claudeDirect(profile) || !session || gatewayExitState !== 'idle' || session.actionBusy || session.sending || session.syncing || session.transport !== 'live') return;
    claudeUsageTarget = { profileId: id, instanceId: session.instanceId, error: '', activity: '' };
    if (!showClaudeDialog('claude-usage-dialog')) return;
    renderClaudeUsage();
    if (usagePanel(session) || session.palRequest?.state === 'unknown') { await refreshClaudeUsage(); return; }
    if (session.capabilities?.command !== true || session.control.state !== 'ready' || session.executionStatus !== 'idle') return;
    await performClaudePanelAction('command', fromComposer ? $('prompt').value : undefined);
  }

  async function closeClaudeUsage() {
    const target = claudeUsageTarget, session = sessions.get(target?.profileId);
    if (claudeUsageBusy || session?.actionBusy) return;
    if (!target || !session || target.instanceId !== bridge.instanceId || !usagePanel(session)) {
      hideClaudeDialog('claude-usage-dialog'); claudeUsageTarget = null; claudeUsageVersion++; $('prompt')?.focus(); return;
    }
    if (session.capabilities?.closePanel !== true || usagePanel(session).state !== 'open') return;
    await performClaudePanelAction('close-panel');
  }

  async function performClaudePanelAction(action, commandText) {
    const target = claudeUsageTarget, id = target?.profileId, session = sessions.get(id);
    if (!target || !session || session.actionBusy || session.sending || claudeUsageBusy || gatewayExitState !== 'idle' || target.instanceId !== bridge.instanceId) return;
    const instanceId = session.instanceId, version = ++session.palVersion, requestId = crypto.randomUUID();
    const panelRequestId = usagePanel(session)?.requestId;
    const request = { action, requestId, state: 'submitting', ...(typeof commandText === 'string' ? { text: commandText } : {}) };
    const body = action === 'command' ? { command: 'usage', requestId } : { requestId, panelRequestId };
    const valid = () => instanceId === bridge.instanceId && instanceId === session.instanceId && version === session.palVersion;
    session.palRequest = request; session.actionBusy = true; session.error = ''; session.codexRecovery = null;
    claudeUsageBusy = true; target.error = ''; target.activity = action === 'command' ? '正在原 Claude 终端打开 /usage…' : '正在关闭原额度面板…'; renderControls();
    let reread = false;
    try {
      const result = await bridge.action(id, action, body, instanceId);
      if (!valid()) { reconcileInstance(bridge.instanceId); return; }
      applyProfileState(id, result); setSourceStatus(session, result.executionStatus || result.sourceStatus); setStatus(session, result.status);
      const panel = usagePanel(session);
      const confirmed = action === 'command' ? panel?.requestId === requestId && panel.state === 'open' : !panel && session.control.state === 'ready';
      if (!confirmed) throw new globalThis.AImixBridge.BridgeError('原终端面板状态尚未确认，没有自动重试。', { uncertain: true });
      request.state = 'confirmed'; session.error = '';
      if (action === 'command' && typeof commandText === 'string' && session.draft === commandText) {
        session.draft = ''; if (current === id && $('prompt').value === commandText) $('prompt').value = '';
      }
      if (action === 'close-panel') { session.palRequest = null; hideClaudeDialog('claude-usage-dialog'); claudeUsageTarget = null; $('prompt')?.focus(); }
    } catch (error) {
      if (handleDeviceAuth(error)) return;
      if (!valid() || error.instanceChanged) { reconcileInstance(bridge.instanceId); return; }
      const uncertain = error.uncertain || /UNKNOWN|TIMEOUT|INDETERMINATE|PARTIAL/.test(error.code || '');
      request.state = uncertain ? 'unknown' : 'rejected'; session.error = error.message; target.error = error.message;
      if (uncertain) session.controlConnectionUnknown = true;
      reread = true;
    } finally {
      if (valid()) { session.actionBusy = false; claudeUsageBusy = false; }
      if (current === id && valid()) {
        if (reread) { closeConnection(); syncAndStream(id, ++generation); }
        renderControls();
      }
    }
  }

  function renderClaudeProjects() {
    if (!claudeProjectsTarget || !$('claude-projects-dialog')) return;
    const target = claudeProjectsTarget, session = sessions.get(target.profileId), profile = profileFor(target.profileId);
    $('claude-projects-account').textContent = profile?.label || 'Claude';
    $('claude-projects-note').textContent = '显示当前账号使用过的项目。切换会在原 Claude 对话中更改工作目录，保留当前对话。';
    const valid = session && target.instanceId === session.instanceId && target.instanceId === bridge?.instanceId;
    const ready = valid && gatewayExitState === 'idle' && session.transport === 'live' && !session.syncing;
    $('claude-projects-refresh').disabled = !ready || claudeProjectsBusy || session.actionBusy;
    $('claude-projects-close').disabled = claudeProjectsBusy && session?.actionBusy === true;
    if ($('claude-project-preview-submit')) $('claude-project-preview-submit').disabled = !ready || claudeProjectsBusy || session.actionBusy || session.capabilities?.previewProject !== true || session.capabilities?.selectProject !== true || session.palRequest?.state === 'unknown';
    if ($('claude-project-path')) $('claude-project-path').disabled = claudeProjectsBusy;
    const catalog = valid && claudeProjectsCatalog?.profileId === target.profileId && claudeProjectsCatalog.instanceId === target.instanceId ? claudeProjectsCatalog : null;
    $('claude-projects-status').textContent = target.error || (claudeProjectsBusy ? target.activity || '正在读取项目…' : !valid ? '连接实例已变化，请关闭并重新打开项目列表。' :
      catalog ? (catalog.truncated ? '显示有界读取到的最近项目，当前列表可能不完整。' : '当前目录：' + catalog.currentPath) : '尚未读取项目。');
    const list = $('claude-project-list'); list.replaceChildren();
    if (!catalog) return;
    const query = ($('claude-project-search')?.value || '').trim().toLocaleLowerCase();
    const items = catalog.projects.filter((project) => !query || (project.name + '\n' + project.path).toLocaleLowerCase().includes(query));
    if (!items.length) { list.append(make('p', 'claude-project-empty', query ? '没有匹配的项目。' : '当前账号尚无可显示的项目。')); return; }
    for (const project of items) {
      const card = make('section', 'claude-project');
      const heading = make('div', 'claude-project-heading');
      heading.append(make('strong', '', project.name));
      if (project.current) heading.append(make('span', 'claude-project-current', '当前项目'));
      card.append(heading, make('span', 'claude-project-path', project.path));
      if (!project.current) {
        const actions = make('div', 'claude-project-conversations');
        const button = make('button', 'claude-project-conversation', '切换到此项目'); button.type = 'button'; button.dataset.projectId = project.id;
        button.disabled = !project.selectable || !ready || claudeProjectsBusy || session.actionBusy || session.sending || session.capabilities?.selectProject !== true || session.control?.state !== 'ready' || session.palRequest?.state === 'unknown';
        button.addEventListener('click', () => selectClaudeProject(project.id));
        actions.append(button); card.append(actions);
      }
      if (!project.selectable && project.blockedReason) card.append(make('p', 'claude-project-empty', project.blockedReason));
      list.append(card);
    }
  }

  async function refreshClaudeProjects() {
    const target = claudeProjectsTarget;
    if (!target || !bridge || claudeProjectsBusy || gatewayExitState !== 'idle') return;
    const version = ++claudeProjectsVersion;
    claudeProjectsController?.abort(); claudeProjectsController = new AbortController();
    const controller = claudeProjectsController;
    const valid = () => claudeProjectsTarget === target && version === claudeProjectsVersion && target.instanceId === bridge.instanceId;
    claudeProjectsBusy = true; target.error = ''; target.activity = '正在读取当前账号项目…'; renderClaudeProjects();
    try {
      const result = await bridge.claudeProjects(target.profileId, { signal: controller.signal });
      if (!valid()) return;
      claudeProjectsCatalog = result;
      const pathInput = $('claude-project-path');
      if (pathInput && !target.pathEdited && !pathInput.value && result.defaultPath) {
        pathInput.value = result.defaultPath;
        sessions.get(target.profileId).projectPathDraft = result.defaultPath;
        pathInput.focus(); pathInput.setSelectionRange?.(pathInput.value.length, pathInput.value.length);
      }
    } catch (error) {
      if (handleDeviceAuth(error)) return;
      if (valid()) { target.error = error.message; claudeProjectsCatalog = null; }
    } finally { if (valid()) { claudeProjectsBusy = false; claudeProjectsController = null; renderClaudeProjects(); } }
  }

  async function openClaudeProjects() {
    const profile = profileFor(current), session = sessions.get(current);
    if (!claudeDirect(profile) || !session || gatewayExitState !== 'idle' || session.transport !== 'live' || session.syncing || session.actionBusy) return;
    claudeProjectsTarget = { profileId: current, instanceId: session.instanceId, error: '', activity: '', pathEdited: Boolean(session.projectPathDraft) };
    claudeProjectsCatalog = null;
    if ($('claude-project-search')) $('claude-project-search').value = '';
    if ($('claude-project-path')) $('claude-project-path').value = session.projectPathDraft || '';
    if (!showClaudeDialog('claude-projects-dialog')) return;
    await refreshClaudeProjects();
  }

  function closeClaudeProjects() {
    if (claudeProjectsBusy && sessions.get(claudeProjectsTarget?.profileId)?.actionBusy) return;
    claudeProjectsVersion++; claudeProjectsController?.abort(); claudeProjectsController = null;
    claudeProjectsTarget = null; claudeProjectsCatalog = null; claudeProjectsBusy = false;
    hideClaudeDialog('claude-projects-dialog');
  }

  async function previewAndSelectClaudeProject() {
    const target = claudeProjectsTarget, session = sessions.get(target?.profileId);
    if (!target || !session || claudeProjectsBusy || session.actionBusy || gatewayExitState !== 'idle' || session.capabilities?.previewProject !== true || session.capabilities?.selectProject !== true) return;
    const path = $('claude-project-path')?.value || '';
    if (!path.trim()) { target.error = '请输入电脑上的完整项目路径。'; renderClaudeProjects(); return; }
    const version = ++claudeProjectsVersion;
    const valid = () => claudeProjectsTarget === target && version === claudeProjectsVersion && target.instanceId === bridge.instanceId;
    claudeProjectsBusy = true; target.error = ''; target.activity = '正在检查目标项目…'; renderClaudeProjects();
    let selected;
    try {
      selected = await bridge.previewClaudeProject(target.profileId, path);
      if (!valid()) return;
      const catalog = claudeProjectsCatalog || { profileId: target.profileId, instanceId: target.instanceId, currentPath: '', projects: [], truncated: false };
      claudeProjectsCatalog = { ...catalog, projects: [...catalog.projects.filter((entry) => entry.id !== selected.id), selected] };
      if ($('claude-project-search')) $('claude-project-search').value = '';
      if (selected.current) target.error = '当前已在此项目，无需切换。';
    } catch (error) {
      if (handleDeviceAuth(error)) return;
      if (valid()) target.error = error.message;
    } finally { if (valid()) { claudeProjectsBusy = false; renderClaudeProjects(); } }
    if (valid() && selected && !selected.current) await selectClaudeProject(selected.id);
  }

  async function selectClaudeProject(projectId) {
    const target = claudeProjectsTarget, id = target?.profileId, session = sessions.get(id);
    const selected = claudeProjectsCatalog?.projects.find((project) => project.id === projectId);
    if (!target || !session || !selected?.selectable || selected.current || session.actionBusy || session.sending || claudeProjectsBusy || gatewayExitState !== 'idle' || target.instanceId !== bridge.instanceId) return;
    if (session.capabilities?.selectProject !== true || session.control.state !== 'ready' || session.executionStatus !== 'idle' || session.palRequest?.state === 'unknown') return;
    const instanceId = session.instanceId, version = ++session.palVersion, requestId = crypto.randomUUID();
    const request = { action: 'select-project', requestId, state: 'submitting' };
    const valid = () => instanceId === bridge.instanceId && instanceId === session.instanceId && version === session.palVersion;
    session.palRequest = request; session.actionBusy = true; session.error = ''; session.codexRecovery = null;
    claudeProjectsBusy = true; target.error = ''; target.activity = '正在切换到 ' + selected.name + '…'; renderControls();
    let reread = false;
    try {
      const result = await bridge.action(id, 'select-project', { requestId, projectId }, instanceId);
      if (!valid()) { reconcileInstance(bridge.instanceId); return; }
      applyProfileState(id, result); setSourceStatus(session, result.executionStatus || result.sourceStatus); setStatus(session, result.status);
      if (session.control?.state !== 'ready') throw new globalThis.AImixBridge.BridgeError('原终端项目切换结果尚未确认。', { uncertain: true });
      request.state = 'confirmed'; session.palRequest = null; session.error = '';
      session.controlNotice = '已切换到 ' + selected.name + '，保留原对话。';
      if (claudeProjectsTarget === target) { claudeProjectsBusy = false; closeClaudeProjects(); }
      reread = true;
    } catch (error) {
      if (handleDeviceAuth(error)) return;
      if (!valid() || error.instanceChanged) { reconcileInstance(bridge.instanceId); return; }
      const uncertain = error.uncertain || /UNKNOWN|TIMEOUT|INDETERMINATE|PARTIAL/.test(error.code || '');
      request.state = uncertain ? 'unknown' : 'rejected'; session.error = error.message; target.error = error.message;
      if (uncertain) session.controlConnectionUnknown = true;
      reread = true;
    } finally {
      if (valid()) { session.actionBusy = false; claudeProjectsBusy = false; }
      if (current === id && valid()) { if (reread) { closeConnection(); renderHistory(id); syncAndStream(id, ++generation); } renderControls(); }
    }
  }

  function emptyMessage(text) {
    $('conversation').replaceChildren(make('p', 'lab-empty', text));
  }

  function appendEvent(id, event, { scroll = true, render = true } = {}) {
    const session = sessions.get(id);
    if (id !== current || !session || !event || event.sourceId !== id || !Number.isSafeInteger(event.seq) || event.seq < 0 || typeof event.text !== 'string') return;
    if (session.events.has(event.seq)) return;
    session.events.set(event.seq, event);
    session.cursor = Math.max(session.cursor, event.seq);
    const timeline = globalThis.AImixTimelineWindow;
    const key = timeline.rowKey(event);
    const previous = session.timelineRows.get(key);
    const row = timeline.mergeRow(previous, event, id);
    session.timelineRows.set(key, row);
    if (!previous || row.firstSeq !== previous.firstSeq) {
      if (previous) session.timelineOrder.splice(session.timelineOrder.indexOf(key), 1);
      let lower = 0, upper = session.timelineOrder.length;
      while (lower < upper) {
        const middle = (lower + upper) >> 1;
        if (session.timelineRows.get(session.timelineOrder[middle]).firstSeq <= row.firstSeq) lower = middle + 1;
        else upper = middle;
      }
      session.timelineOrder.splice(lower, 0, key);
    }
    if (!render) return;
    const follow = scroll && nearConversationBottom();
    if (!follow && !session.windowPinned && session.visibleKeys.length) {
      session.windowPinned = true;
      session.windowStartKey = session.visibleKeys[0];
    }
    renderTimeline(id, { follow });
  }

  function resetTimeline(session) {
    session.timelineRows.clear();
    session.timelineOrder = [];
    session.renderedRows.clear();
    session.visibleKeys = [];
    session.windowPinned = false;
    session.windowStartKey = null;
    session.loadMore = null;
    session.emptyNode = null;
  }

  function readingAnchor(container) {
    const fallback = { scrollTop: container.scrollTop, scrollHeight: container.scrollHeight };
    if (typeof container.getBoundingClientRect !== 'function') return fallback;
    const rows = Array.from(container.children || []).filter((node) => node.dataset?.rowKey && typeof node.getBoundingClientRect === 'function');
    const viewport = container.getBoundingClientRect();
    let lower = 0, upper = rows.length;
    while (lower < upper) {
      const middle = (lower + upper) >> 1;
      if (rows[middle].getBoundingClientRect().bottom <= viewport.top) lower = middle + 1;
      else upper = middle;
    }
    const node = rows[lower];
    return node ? { ...fallback, node, offset: node.getBoundingClientRect().top - viewport.top } : fallback;
  }

  function restoreReading(container, anchor, prepend = false) {
    if (anchor?.node?.parentNode === container) {
      container.scrollTop += anchor.node.getBoundingClientRect().top - container.getBoundingClientRect().top - anchor.offset;
    } else if (anchor) container.scrollTop = anchor.scrollTop + (prepend ? container.scrollHeight - anchor.scrollHeight : 0);
  }

  function reconcileTimelineNodes(container, nodes) {
    if (typeof container.insertBefore !== 'function') { container.replaceChildren(...nodes); return; }
    const desired = new Set(nodes);
    for (const node of Array.from(container.childNodes || container.children)) if (!desired.has(node)) node.remove();
    let cursor = container.firstChild;
    for (const node of nodes) {
      if (cursor === node) cursor = cursor.nextSibling;
      else container.insertBefore(node, cursor);
    }
    while (cursor) { const next = cursor.nextSibling; cursor.remove(); cursor = next; }
  }

  function renderTimeline(id, { follow = false, preserve = false, reason = '', anchorBefore } = {}) {
    if (current !== id) return;
    const session = sessions.get(id);
    const container = $('conversation');
    const filter = ['messages', 'activities'].includes(container.dataset.filter) ? container.dataset.filter : 'all';
    if (session.windowFilter !== filter) { session.windowFilter = filter; session.windowPinned = false; session.windowStartKey = null; }
    const anchor = preserve ? (anchorBefore || readingAnchor(container)) : null;
    const anchorRow = anchor?.node ? session.timelineRows.get(anchor.node.dataset.rowKey) : null;
    const selected = globalThis.AImixTimelineWindow.selectWindow(session.timelineOrder.map((key) => session.timelineRows.get(key)), {
      filter, startKey: session.windowStartKey, pinned: session.windowPinned
    });
    const desiredKeys = new Set(selected.rows.map((row) => row.key));
    for (const [key] of session.renderedRows) {
      if (!desiredKeys.has(key)) { session.renderedRows.delete(key); session.activities.delete(key); }
    }
    const nodes = [];
    if (selected.earlierCount > 0) {
      if (!session.loadMore) {
        const instance = session.instanceId;
        const element = make('div', 'timeline-load-more');
        const button = make('button', '', '显示更早的记录');
        button.type = 'button';
        button.addEventListener('click', () => {
          if (current !== id || session.instanceId !== instance) return;
          const expanded = globalThis.AImixTimelineWindow.selectWindow(session.timelineOrder.map((key) => session.timelineRows.get(key)), {
            filter: session.windowFilter, startKey: session.windowStartKey, pinned: session.windowPinned, expandBy: 200
          });
          session.windowPinned = true;
          session.windowStartKey = expanded.startKey;
          renderTimeline(id, { preserve: true, reason: 'load-more' });
        });
        element.append(button);
        session.loadMore = { element, button };
      }
      const label = '显示更早的记录 · 还有 ' + selected.earlierCount + ' 条';
      if (session.loadMore.button.textContent !== label) session.loadMore.button.textContent = label;
      nodes.push(session.loadMore.element);
    }
    for (const row of selected.rows) {
      let rendered = session.renderedRows.get(row.key);
      if (!rendered || rendered.seq !== row.lastSeq) {
        let node;
        if (row.type === 'activity') {
          appendEventNode(session, profileFor(id), row.event, document.createDocumentFragment());
          node = session.activities.get(row.key).card.element;
        } else node = eventElement(profileFor(id), row.event);
        node.dataset.rowKey = row.key;
        rendered = { node, seq: row.lastSeq };
        session.renderedRows.set(row.key, rendered);
      }
      nodes.push(rendered.node);
    }
    if (!selected.rows.length) {
      if (!session.emptyNode) session.emptyNode = make('p', 'lab-empty');
      session.emptyNode.textContent = session.events.size ? '当前筛选下暂无记录。' : emptyText(id);
      nodes.push(session.emptyNode);
    }
    session.visibleKeys = selected.rows.map((row) => row.key);
    session.windowStartKey = selected.startKey;
    if (reason) {
      container.dataset.windowReason = reason;
      container.dataset.windowRevision = String(++windowRevision);
    }
    reconcileTimelineNodes(container, nodes);
    if (anchorRow && anchor.node?.parentNode !== container && selected.rows.length) {
      const nearest = selected.rows.reduce((best, row) => Math.abs(row.firstSeq - anchorRow.firstSeq) < Math.abs(best.firstSeq - anchorRow.firstSeq) ? row : best);
      anchor.node = session.renderedRows.get(nearest.key)?.node;
      if (anchor.node?.getBoundingClientRect) {
        const rect = anchor.node.getBoundingClientRect();
        anchor.offset = Math.max(anchor.offset, -Math.max(0, rect.bottom - rect.top - 24));
      }
    }
    if (anchor) restoreReading(container, anchor, reason === 'load-more');
    if (follow) followConversation();
  }

  const activityKinds = Object.freeze({ task: '任务', thinking: '思考', tool: '工具调用', 'file-change': '文件变更', subagent: '子代理' });
  const activityStatuses = Object.freeze({ started: '已开始', running: '进行中', completed: '已完成', failed: '失败', interrupted: '已中断', cancelled: '已取消', unknown: '状态未知' });

  function activityDuration(milliseconds) {
    if (!Number.isFinite(milliseconds) || milliseconds < 0) return '';
    if (milliseconds < 1000) return Math.round(milliseconds) + ' 毫秒';
    if (milliseconds < 60000) return (milliseconds / 1000).toFixed(1).replace(/\.0$/, '') + ' 秒';
    return Math.floor(milliseconds / 60000) + ' 分 ' + Math.floor((milliseconds % 60000) / 1000) + ' 秒';
  }

  function updateActivityCard(card, event) {
    const activity = event.activity || {};
    const kind = Object.hasOwn(activityKinds, activity.kind) ? activity.kind : 'unknown';
    const status = Object.hasOwn(activityStatuses, activity.status) ? activity.status : 'unknown';
    const title = kind === 'thinking' ? '思考' : kind === 'unknown' ? '活动' :
      (typeof activity.title === 'string' && activity.title ? activity.title : activityKinds[kind]);
    card.element.dataset.seq = String(event.seq);
    card.element.dataset.kind = kind;
    card.element.dataset.status = status;
    card.title.textContent = title;
    card.status.textContent = activityStatuses[status];
    card.duration.textContent = activityDuration(activity.durationMs ?? event.durationMs);
    card.duration.hidden = !card.duration.textContent;
    card.body.replaceChildren();

    // Thinking events expose lifecycle only, never their free-form payload.
    if (kind === 'thinking' || kind === 'unknown') {
      card.body.append(make('p', 'activity-note', kind === 'thinking' ? '仅显示思考状态，不展示推理内容。' : '没有可显示的活动详情。'));
      return;
    }
    const summary = typeof activity.summary === 'string' ? activity.summary : event.text;
    if (summary) card.body.append(make('p', 'activity-description', summary));
    const details = activity.details && typeof activity.details === 'object' ? activity.details : {};
    if (typeof details.tool === 'string' && details.tool) card.body.append(make('p', 'activity-tool', '工具：' + details.tool));
    if (Array.isArray(details.files)) {
      const list = make('ul', 'activity-files');
      const operations = { add: '新增', update: '修改', delete: '删除', write: '写入' };
      for (const file of details.files) {
        if (!file || typeof file.path !== 'string') continue;
        const item = make('li');
        item.append(make('span', 'activity-operation', Object.hasOwn(operations, file.operation) ? operations[file.operation] : '变更'), make('code', 'activity-path', file.path));
        list.append(item);
      }
      if (list.children.length) {
        card.body.append(make('p', 'activity-detail-label', '文件'), list);
      }
    }
    if (Array.isArray(details.agents)) {
      const list = make('ul', 'activity-agents');
      const statuses = { ...activityStatuses, pending: '等待启动', interacted: '有新交互', closed: '已关闭', idle: '空闲', waiting: '等待中', stopped: '已停止', cancelled: '已取消' };
      for (const agent of details.agents) {
        if (!agent || typeof agent.id !== 'string') continue;
        const item = make('li');
        const pathName = typeof agent.name === 'string' && agent.name ? agent.name : agent.id;
        const friendlyName = pathName === '/root' ? '主代理' : pathName.startsWith('/root/') ? pathName.split('/').filter(Boolean).at(-1) : (agent.name || '子代理');
        item.append(make('strong', 'activity-agent-name', friendlyName));
        item.append(make('code', 'activity-agent-id', agent.id));
        item.append(make('span', 'activity-agent-status', Object.hasOwn(statuses, agent.status) ? statuses[agent.status] : '状态未知'));
        list.append(item);
      }
      if (list.children.length) card.body.append(make('p', 'activity-detail-label', '参与代理'), list);
    }
    if (!card.body.children.length) card.body.append(make('p', 'activity-note', '暂无更多活动详情。'));
  }

  function appendEventNode(session, profile, event, parent) {
    if (event.type !== 'activity') {
      parent.append(eventElement(profile, event));
      return true;
    }
    const activity = event.activity;
    const key = typeof activity?.id === 'string' && activity.id ? 'activity:' + activity.id : 'event:' + event.seq;
    let record = session.activities.get(key);
    if (record && record.seq >= event.seq) return false;
    if (!record) {
      const element = make('details', 'activity-card');
      element.dataset.activityId = typeof activity?.id === 'string' ? activity.id : '';
      element.open = session.activityOpen.get(key) === true;
      const summary = make('summary', 'activity-heading');
      const title = make('span', 'activity-title');
      const status = make('span', 'activity-status');
      status.setAttribute('role', 'status');
      status.setAttribute('aria-live', 'polite');
      const duration = make('span', 'activity-duration');
      summary.append(title, status, duration);
      const body = make('div', 'activity-body');
      element.append(summary, body);
      const instance = session.instanceId;
      element.addEventListener('toggle', () => { if (session.instanceId === instance) session.activityOpen.set(key, element.open); });
      record = { seq: event.seq, card: { element, title, status, duration, body } };
      session.activities.set(key, record);
      parent.append(element);
    }
    record.seq = event.seq;
    // Completion may only supply a new status. Keep previously advertised
    // file/agent metadata unless the new event explicitly replaces it.
    const nextActivity = event.activity || {};
    record.activity = record.activity?.kind === nextActivity.kind ? {
      ...record.activity,
      ...nextActivity,
      details: { ...record.activity.details, ...nextActivity.details }
    } : nextActivity;
    updateActivityCard(record.card, { ...event, activity: record.activity });
    return true;
  }

  function nearConversationBottom() {
    const container = $('conversation');
    if (typeof container.aimixScroll?.isFollowing === 'function') return container.aimixScroll.isFollowing();
    return container.scrollHeight - container.scrollTop - container.clientHeight <= 1;
  }

  function followConversation() {
    const container = $('conversation');
    container.scrollTop = container.scrollHeight;
  }

  function eventElement(profile, event) {
    const role = event.role === 'user' ? 'user' : 'assistant';
    const article = make('article', 'message ' + role);
    article.dataset.seq = String(event.seq);
    const label = make('div', 'message-label');
    const author = readOnlyReal(profile) ? (role === 'user' ? '你' : event.role === 'assistant' ? (profile.provider === 'codex' ? 'Codex' : 'Claude') : '会话记录') :
      (role === 'user' ? '你 · 发往测试程序' : '本地测试程序 · 无 AI');
    label.append(make('span', 'author', author), make('span', '', '·'), make('span', '', '#' + event.seq));
    if (event.timestamp) {
      const time = new Date(event.timestamp);
      if (!Number.isNaN(time.getTime())) label.append(make('time', '', time.toLocaleTimeString('zh-CN', { hour12: false })));
    }
    article.append(label);
    if (role === 'user') article.append(make('div', 'user-bubble', event.text));
    else {
      const content = make('div', 'message-content');
      if (readOnlyReal(profile) && event.role === 'assistant' && globalThis.AImixMessageRenderer) {
        globalThis.AImixMessageRenderer.renderRichText(content, event.text);
      } else content.append(make('p', '', event.text));
      article.append(content);
    }
    return article;
  }

  function renderHistory(id) {
    const session = sessions.get(id);
    session.renderedRows.clear();
    session.activities.clear();
    session.windowPinned = false;
    session.windowStartKey = null;
    renderTimeline(id, { follow: true, reason: 'profile' });
  }

  function queueReconnect(id, token) {
    if (!isActive(id, token) || gatewayExitState !== 'idle') return;
    if (stream) stream.close();
    stream = null;
    clearTimeout(retryTimer);
    const session = sessions.get(id);
    if (screenAvailable(profileFor(id))) clearScreen('连接中断，旧快照已清除。重新同步后请手动读取。');
    if (controlAvailable(profileFor(id))) session.controlConnectionUnknown = true;
    session.transport = 'retrying';
    session.syncing = false;
    renderControls();
    retryTimer = setTimeout(() => {
      if (isActive(id, token)) syncAndStream(id, token);
    }, retryDelay);
    retryDelay = Math.min(retryDelay * 2, 10000);
  }

  async function syncAndStream(id, token, reset = false) {
    if (!isActive(id, token) || gatewayExitState !== 'idle') return;
    const attempt = ++syncAttempt;
    const valid = () => isActive(id, token) && attempt === syncAttempt;
    clearTimeout(retryTimer);
    retryTimer = null;
    if (stream) stream.close();
    stream = null;
    const session = sessions.get(id);
    session.syncing = true;
    renderControls();
    try {
      const history = await bridge.history(id, reset ? 0 : session.cursor);
      if (reconcileInstance(history.instanceId)) return;
      if (!valid()) return;
      if (history.instanceId !== session.instanceId || history.instanceId !== bridge.instanceId) {
        throw new Error('本地服务实例已变化，正在重新同步。');
      }
      if (!Array.isArray(history.events) || !Number.isSafeInteger(history.cursor) || history.cursor < 0) {
        throw new Error('历史记录格式无效。');
      }
      // A request can finish after the reader has already started scrolling.
      // Use current intent before changing the DOM, not intent at request time.
      const followHistory = nearConversationBottom();
      applyProfileState(id, history, { fromHistory: true });
      if (reset || history.cursor < session.cursor) {
        session.events.clear();
        resetTimeline(session);
        session.activities.clear();
        session.activityOpen.clear();
        session.cursor = 0;
        $('conversation').replaceChildren();
        // A restarted backend may have a shorter log. Fetch from the beginning
        // instead of treating a response to an old cursor as a full snapshot.
        if (!reset) return syncAndStream(id, token, true);
      }
      if (!followHistory && session.visibleKeys.length) { session.windowPinned = true; session.windowStartKey = session.visibleKeys[0]; }
      for (const event of [...history.events].sort((a, b) => a.seq - b.seq)) appendEvent(id, event, { scroll: false, render: false });
      renderTimeline(id, { follow: followHistory });
      session.cursor = Math.max(session.cursor, history.cursor);
      setSourceStatus(session, history.executionStatus || history.sourceStatus);
      setStatus(session, history.status);
      session.syncing = false;
      session.error = '';
      session.transport = 'connecting';
      if (stream) stream.close();
      const instanceId = session.instanceId;
      const streamIsCurrent = () => valid() && session.instanceId === instanceId && bridge.instanceId === instanceId && stream === connection;
      const connection = bridge.stream(id, session.cursor, {
        open: () => {
          if (!streamIsCurrent()) return;
          session.transport = 'live';
          retryDelay = 1000;
          renderControls();
        },
        transcript: (event) => {
          if (!streamIsCurrent()) return;
          appendEvent(id, event);
        },
        state: (event) => {
          if (!streamIsCurrent()) return;
          applyProfileState(id, event);
          setSourceStatus(session, event.executionStatus || event.sourceStatus);
          setStatus(session, event.status);
          if (event.code) session.error = '只读读取已停止（' + event.code + '），需要重新核对来源。';
          renderControls();
        },
        error: () => { if (streamIsCurrent()) queueReconnect(id, token); },
        reset: () => {
          if (reconcileInstance(bridge.instanceId)) return;
          if (streamIsCurrent()) syncAndStream(id, token, true);
        }
      });
      stream = connection;
      renderControls();
    } catch (error) {
      if (handleDeviceAuth(error)) return;
      if (reconcileInstance(bridge.instanceId)) return;
      if (!valid()) return;
      session.error = error.message;
      queueReconnect(id, token);
    }
  }

  function selectProfile(id) {
    const profile = profileFor(id);
    if (!readable(profile) || id === current) return;
    clearScreen();
    if (claudeUsageTarget && claudeUsageTarget.profileId !== id) {
      hideClaudeDialog('claude-usage-dialog'); claudeUsageTarget = null; claudeUsageVersion++; claudeUsageBusy = false;
    }
    if (claudeProjectsTarget && claudeProjectsTarget.profileId !== id) closeClaudeProjects();
    if (current) {
      const previous = sessions.get(current);
      previous.draft = $('prompt').value;
      previous.renderedRows.clear();
      previous.activities.clear();
    }
    closeControlConfirm();
    closeConnection();
    const token = ++generation;
    current = id;
    try { leaseStorage()?.setItem('aimix:last-profile', id); } catch { /* Selection remains in memory. */ }
    $('conversation').dataset.profile = id;
    retryDelay = 1000;
    const session = sessions.get(id);
    $('prompt').value = session.draft;
    $('prompt').maxLength = controlAvailable(profile) ? 4000 : 2000;
    $('session-title').textContent = profile.label;
    const readOnly = readOnlyReal(profile);
    document.querySelector('.demo-pill').textContent = readOnly ? '只读会话 · 本机' : '测试程序 · 本机';
    $('session-overline').textContent = String(profile.provider || 'LOCAL').toUpperCase() + (controlAvailable(profile) ? ' / ORIGINAL PROCESS' : readOnly ? ' / READ-ONLY SESSION' : ' / LOCAL PROCESS LAB');
    $('target-label').textContent = (readOnly ? '当前查看：' : '发送目标：') + profile.label + (readOnly ? '（只读）' : '（非 AI）');
    $('prompt').placeholder = readOnly ? '只读验证：仅核对会话，不会发送指令' : '输入文字，发送到本地测试程序（非 AI）…';
    document.querySelector('label[for="prompt"]').textContent = readOnly ? '真实会话只读显示，输入未开放' : '输入文本并发送到本地测试程序，不会发送给 AI';
    $('conversation').setAttribute('aria-label', controlAvailable(profile) ? '当前已绑定的原会话记录' : readOnly ? '已绑定会话的只读记录' : '本地测试程序记录');
    document.querySelector('.sample-label').textContent = readOnly ? '只读连接' : '测试程序 · 非 AI';
    document.querySelector('.composer-footnote').textContent = readOnly ? '仅显示当前明确绑定的只读会话，不发送指令。' :
      '测试文本保存在项目 .aimix-lab 日志；未发送的草稿仅在页面内存。无 AI 调用。';
    document.querySelectorAll('[data-profile]').forEach((button) => {
      const selected = button.dataset.profile === id;
      button.classList.toggle('selected', selected);
      button.setAttribute('aria-pressed', String(selected));
    });
    renderHistory(id);
    if (session.instanceId !== bridge.instanceId) { reconcileInstance(bridge.instanceId); return; }
    syncAndStream(id, token);
  }

  async function sendMessage(retry = false) {
    if (gatewayExitState !== 'idle') return;
    const profile = profileFor(current);
    if (claudeDirect(profile) && $('prompt').value.trim() === '/usage') { if (!retry) await openClaudeUsage({ fromComposer: true }); return; }
    if (directAvailable(profile)) { if (!retry) await performDirectAction('send'); return; }
    if (palAvailable(profile)) { if (!retry) await performPalAction('send'); return; }
    if (!writable(profile)) return;
    const id = current;
    const token = generation;
    const session = sessions.get(id);
    const instanceId = session.instanceId;
    if (instanceId !== bridge.instanceId) { reconcileInstance(bridge.instanceId); return; }
    if (session.sending || session.actionBusy || session.transport !== 'live' || session.status === 'offline') return;
    if (!retry && (session.pending || !['ready', 'stopped'].includes(session.status))) return;
    const text = retry ? session.pending?.text : $('prompt').value.trim();
    if (!text) { $('prompt').focus(); return; }
    const request = retry ? session.pending : { text, requestId: crypto.randomUUID(), instanceId };
    if (!request) return;
    if (request.instanceId !== instanceId) return;
    const sendVersion = ++session.sendVersion;
    const sameRequest = () => session.instanceId === instanceId && bridge.instanceId === instanceId && session.sendVersion === sendVersion;
    session.inFlightRequest = request;
    session.sending = true;
    session.error = '';
    session.restartNotice = '';
    const revision = session.stateRevision;
    renderControls();
    try {
      const result = await bridge.action(id, 'messages', { text: request.text, requestId: request.requestId }, instanceId);
      if (!sameRequest()) { reconcileInstance(bridge.instanceId); return; }
      session.pending = null;
      if (session.draft.trim() === request.text) session.draft = '';
      if (isActive(id, token)) {
        if ($('prompt').value.trim() === request.text) $('prompt').value = '';
        if (session.stateRevision === revision) setStatus(session, result.status);
      }
    } catch (error) {
      if (handleDeviceAuth(error)) return;
      if (!sameRequest() || error.instanceChanged) { reconcileInstance(bridge.instanceId); return; }
      if (error.uncertain) session.pending = request;
      else session.pending = null;
      session.error = error.message;
      if (isActive(id, token)) notify(error.uncertain ? '发送结果未知，没有自动重发。' : error.message);
    } finally {
      if (sameRequest()) {
        session.sending = false;
        session.inFlightRequest = null;
      }
      if (current === id) renderControls();
    }
  }

  async function control(action) {
    if (gatewayExitState !== 'idle') return;
    const profile = profileFor(current);
    if (directAvailable(profile)) { if (action === 'stop') await performDirectAction('stop'); return; }
    if (palAvailable(profile)) { if (action === 'stop') await performPalAction('stop'); return; }
    if (!writable(profile)) return;
    const id = current;
    const token = generation;
    const session = sessions.get(id);
    const instanceId = session.instanceId;
    if (instanceId !== bridge.instanceId) { reconcileInstance(bridge.instanceId); return; }
    if (session.actionBusy) return;
    const actionVersion = ++session.actionVersion;
    const sameAction = () => session.instanceId === instanceId && bridge.instanceId === instanceId && session.actionVersion === actionVersion;
    session.actionBusy = true;
    session.error = '';
    const revision = session.stateRevision;
    renderControls();
    try {
      const result = await bridge.action(id, action, {}, instanceId);
      if (!sameAction()) { reconcileInstance(bridge.instanceId); return; }
      if (isActive(id, token)) {
        if (session.stateRevision === revision) setStatus(session, result.status);
        notify(action === 'stop' ? '已请求停止本地测试程序' : action === 'connect' ? '已重新连接测试入口' : '已断开测试入口');
      }
    } catch (error) {
      if (handleDeviceAuth(error)) return;
      if (!sameAction() || error.instanceChanged) { reconcileInstance(bridge.instanceId); return; }
      session.error = error.message;
      if (isActive(id, token)) notify(error.message);
    } finally {
      if (sameAction()) session.actionBusy = false;
      if (current === id) renderControls();
    }
  }

  async function performPalAction(action) {
    if (gatewayExitState !== 'idle') return;
    const id = current, profile = profileFor(id), session = sessions.get(id);
    if (!palAvailable(profile) || directAvailable(profile) || !session || session.sending || session.actionBusy || session.syncing || session.transport !== 'live') return;
    const instanceId = session.instanceId;
    if (instanceId !== bridge.instanceId) { reconcileInstance(bridge.instanceId); return; }
    const caps = session.capabilities || profile.capabilities || {};
    let body, request;
    if (action === 'connect') {
      if (controlConfirmProfile !== id || !controlConfirmed(profile) || caps.connect !== true || session.executionStatus !== 'idle') return;
      body = { inputReady: true }; request = { action, state: 'submitting' }; closeControlConfirm();
    } else if (action === 'disconnect' || action === 'renew') {
      if (!session.controlToken || caps[action] !== true) return;
      if (action === 'renew' && (!['active', 'expired'].includes(session.control?.state) || session.palRequest?.state === 'unknown')) return;
      body = { controlToken: session.controlToken }; request = { action, state: 'submitting' };
    } else {
      if (!leaseValid(session) || session.control?.state !== 'active' || session.controlConnectionUnknown || ['submitting', 'queued', 'unknown'].includes(session.palRequest?.state)) return;
      if (action === 'send' && (caps.write !== true || session.executionStatus !== 'idle')) return;
      if (action === 'stop' && (caps.stop !== true || session.executionStatus !== 'busy')) return;
      if (!['send', 'stop'].includes(action)) return;
      const text = action === 'send' ? $('prompt').value : undefined;
      const textError = action === 'send' ? globalThis.AImixBridge.validatePalText(text) : null;
      if (textError) { session.error = textError; notify(textError); renderControls(); return; }
      request = { requestId: crypto.randomUUID(), action, state: 'submitting', ...(action === 'send' ? { text } : {}) };
      body = { requestId: request.requestId, controlToken: session.controlToken, ...(action === 'send' ? { text } : {}) };
    }
    const version = ++session.palVersion;
    const stillCurrent = () => session.instanceId === instanceId && bridge.instanceId === instanceId && session.palVersion === version;
    const revision = session.stateRevision;
    session.palRequest = request; session.actionBusy = true; session.sending = action === 'send';
    session.error = ''; session.controlNotice = ''; session.restartNotice = '';
    renderControls(); let reread = false;
    try {
      const result = await bridge.action(id, action === 'send' ? 'messages' : action, body, instanceId);
      if (!stillCurrent()) { reconcileInstance(bridge.instanceId); return; }
      if (session.stateRevision === revision) { applyProfileState(id, result); setSourceStatus(session, result.executionStatus || result.sourceStatus); setStatus(session, result.status); }
      if (action === 'connect') {
        if (typeof result.controlToken !== 'string' || !result.controlToken || !Number.isFinite(result.control?.expiresAt)) throw new globalThis.AImixBridge.BridgeError('启用结果不完整，未取得有效控制凭证。', { uncertain: true });
        session.controlToken = result.controlToken; session.palRequest = null;
        session.controlNotice = '手机独占输入已启用；租期内不要在电脑同时输入。'; saveLease(session); scheduleLease(id, session);
      } else if (action === 'disconnect') {
        forgetControl(session); session.palRequest = null; session.controlNotice = '已解除手机控制，原 Pal CLI 和正在进行的任务不会因此终止。';
      } else if (action === 'renew') {
        session.palRequest = null; session.controlNotice = '控制租约已延长 15 分钟；没有向原会话发送输入。'; saveLease(session); scheduleLease(id, session);
      } else {
        if (result.requestId !== request.requestId || result.action !== action) throw new globalThis.AImixBridge.BridgeError('操作回执不匹配，结果未知。', { uncertain: true });
        if (request.state === 'submitting') request.state = 'queued';
      }
    } catch (error) {
      if (handleDeviceAuth(error)) return;
      if (!stillCurrent() || error.instanceChanged) { reconcileInstance(bridge.instanceId); return; }
      if (request.state === 'confirmed') return;
      const uncertain = error.uncertain || /UNKNOWN|TIMEOUT|INDETERMINATE|PARTIAL/.test(error.code || '');
      if (['CONTROL_TOKEN_INVALID', 'CONTROL_NOT_CONNECTED'].includes(error.code)) forgetControl(session);
      request.state = uncertain ? 'unknown' : 'rejected'; session.error = error.message; session.controlNotice = error.message;
      if (uncertain) session.controlConnectionUnknown = true;
      reread = true;
      if (current === id) notify(uncertain ? '结果未知，没有自动重发；正在重读状态。' : error.message);
    } finally {
      if (stillCurrent()) { session.actionBusy = false; session.sending = false; }
      if (current === id) { if (reread && stillCurrent()) { closeConnection(); syncAndStream(id, ++generation); } renderControls(); }
    }
  }

  async function performDirectAction(action) {
    if (gatewayExitState !== 'idle') return;
    const id = current, profile = profileFor(id), session = sessions.get(id);
    if (!directAvailable(profile) || !session || session.sending || session.actionBusy || session.syncing || session.transport !== 'live') return;
    const instanceId = session.instanceId;
    if (instanceId !== bridge.instanceId) { reconcileInstance(bridge.instanceId); return; }
    let requestId, text;
    if (action === 'acknowledge') {
      requestId = codexRecoveryId(session);
      if (!requestId) { session.error = '请先重新同步当前异常记录，再核对继续操作。'; renderControls(); return; }
    } else {
      if (!['send', 'stop'].includes(action) || session.control.state !== 'ready' || session.controlConnectionUnknown || ['submitting', 'queued', 'unknown'].includes(session.palRequest?.state)) return;
      if (action === 'send' && (session.capabilities?.write !== true || session.executionStatus !== 'idle')) return;
      if (action === 'stop' && (session.capabilities?.stop !== true || session.executionStatus !== 'busy')) return;
      text = action === 'send' ? $('prompt').value : undefined;
      const invalid = action === 'send' ? (claudeDirect(profile) ? globalThis.AImixBridge.validatePalText(text) : globalThis.AImixBridge.validateCodexText(text)) : null;
      if (invalid) { session.error = invalid; notify(invalid); renderControls(); return; }
      requestId = crypto.randomUUID();
    }
    const body = { requestId, ...(action === 'send' ? { text } : {}) };
    const request = { requestId, action, state: 'submitting', ...(action === 'send' ? { text } : {}) };
    const version = ++session.palVersion;
    const stillCurrent = () => session.instanceId === instanceId && bridge.instanceId === instanceId && session.palVersion === version;
    const revision = session.stateRevision;
    session.palRequest = request; session.codexRecovery = null;
    session.actionBusy = true; session.sending = action === 'send'; session.error = ''; session.controlNotice = ''; session.restartNotice = '';
    renderControls(); let reread = action === 'acknowledge';
    try {
      const result = await bridge.action(id, action === 'send' ? 'messages' : action, body, instanceId);
      if (!stillCurrent()) { reconcileInstance(bridge.instanceId); return; }
      if (result.requestId !== requestId || result.action !== action) throw new globalThis.AImixBridge.BridgeError('操作回执不匹配，结果未知。', { uncertain: true });
      if (session.stateRevision === revision) { applyProfileState(id, result); setSourceStatus(session, result.executionStatus || result.sourceStatus); setStatus(session, result.status); }
      if (request.state === 'submitting') request.state = 'queued';
    } catch (error) {
      if (handleDeviceAuth(error)) return;
      if (!stillCurrent() || error.instanceChanged) { reconcileInstance(bridge.instanceId); return; }
      if (request.state === 'confirmed') return;
      const uncertain = error.uncertain || /UNKNOWN|TIMEOUT|INDETERMINATE|PARTIAL/.test(error.code || '');
      request.state = uncertain ? 'unknown' : 'rejected'; session.error = error.message;
      if (uncertain) session.controlConnectionUnknown = true;
      reread = true;
      if (current === id) notify(uncertain ? '结果未知，草稿已保留，没有自动重发。' : error.message);
    } finally {
      if (stillCurrent()) { session.actionBusy = false; session.sending = false; }
      if (current === id) { if (reread && stillCurrent()) { closeConnection(); syncAndStream(id, ++generation); } renderControls(); }
    }
  }

  function configureLabLabels() {
    document.title = 'AImix · AI 工作台';
    document.querySelector('.demo-pill').textContent = '本地实验连接';
    document.querySelector('.count').textContent = '02 本地实验';
    document.querySelector('.sidebar-intro').textContent = '测试程序不调用 AI。真实会话仅在明确绑定后开放只读显示。';
    document.querySelector('.sidebar-foot').textContent = '发送的测试文本保存在项目 .aimix-lab 日志。未发送的草稿仅在当前页面内存。';
    document.querySelector('.sample-label').textContent = '真实本地进程输出 · 非 AI';
    document.querySelector('.profiles').setAttribute('aria-label', '选择本地测试程序');
    $('conversation').setAttribute('aria-label', '本地测试程序记录');
    document.querySelector('label[for="prompt"]').textContent = '输入文本并发送到本地测试程序，不会发送给 AI';
    $('prompt').placeholder = '输入文字，发送到本地测试程序（非 AI）…';
    document.querySelector('.composer-footnote').textContent = '测试文本保存在项目 .aimix-lab 日志；未发送的草稿仅在页面内存。无 AI 调用。';
    document.querySelector('.protected-profile small').textContent = '未明确绑定时不开放连接';
    document.querySelector('.window-note').textContent = '当前实验只验证文本通道，尚未实现真实窗口捕获。';
    $('replay').textContent = '↻ 重新同步记录';
    $('clear-demo').textContent = '断开连接';
    $('session-title').textContent = '正在连接本机实验服务';
    $('session-overline').textContent = 'LOCAL CONNECTION / LOADING';
    $('target-label').textContent = '尚未选择测试程序';
    document.querySelectorAll('[data-profile]').forEach((button) => { button.disabled = true; });
    if ($('codex-directory-actions')) $('codex-directory-actions').hidden = false;
  }

  function installProfiles(nextProfiles, instanceId) {
    profiles = nextProfiles.filter((profile) => profile && typeof profile.id === 'string' && typeof profile.label === 'string');
    const available = profiles.filter(readable);
    if (!available.length) throw new Error('服务没有开放可用的测试或只读入口。');
    if (!available.some((profile) => profile.id === selectedCodexProfileId && codexDesktop(profile))) {
      let saved;
      try { saved = leaseStorage()?.getItem('aimix:last-profile'); } catch { /* Optional tab state. */ }
      selectedCodexProfileId = available.find((profile) => codexDesktop(profile) && (profile.id === current || profile.id === saved))?.id ||
        available.find(codexDesktop)?.id || null;
    }
    const list = document.querySelector('.profiles');
    list.replaceChildren();
    for (const profile of available) {
      if (!sessions.has(profile.id)) {
        sessions.set(profile.id, { profileId: profile.id, instanceId, events: new Map(), timelineRows: new Map(), timelineOrder: [], renderedRows: new Map(), visibleKeys: [], windowPinned: false, windowStartKey: null, windowFilter: 'all', loadMore: null, emptyNode: null, activities: new Map(), activityOpen: new Map(), cursor: 0, status: profile.status, executionStatus: profile.executionStatus || 'unknown', draft: '', pending: null, inFlightRequest: null, sendVersion: 0, actionVersion: 0, palVersion: 0, control: { ...profile.control }, capabilities: { ...profile.capabilities }, controlToken: null, leaseTimer: null, palRequest: null, controlNotice: '', controlConnectionUnknown: false, sending: false, actionBusy: false, stateRevision: 0, transport: 'connecting', syncing: false, error: '', restartNotice: '' });
        restoreLease(sessions.get(profile.id));
      }
      if (claudeDirect(profile)) forgetControl(sessions.get(profile.id));
      if (codexDesktop(profile) && profile.id !== selectedCodexProfileId) continue;
      const button = make('button', 'profile' + (profile.id === current ? ' selected' : ''));
      button.type = 'button';
      button.dataset.profile = profile.id;
      button.setAttribute('aria-pressed', String(profile.id === current));
      const mark = make('span', 'profile-mark ' + (profile.provider === 'claude' ? 'claude-mark' : 'codex-mark'), profile.provider === 'claude' ? '✳' : '⌘');
      mark.setAttribute('aria-hidden', 'true');
      const copy = make('span', 'profile-copy');
      copy.append(make('strong', '', profile.label), make('span', '', codexDesktop(profile) ? (profile.protected ? '开发对话受保护 · 只读' : '原桌面对话 · 直接操作') : claudeDirect(profile) ? '原 Claude CLI · 直接操作' : palAvailable(profile) ? '原 CLI · 控制默认关闭' : readOnlyReal(profile) ? '指定会话 · 仅核对，不发送' : '本地测试程序 · 无 AI'));
      button.append(mark, copy);
      button.addEventListener('click', () => selectProfile(profile.id));
      list.append(button);
    }
    const pal = profileFor('pal-cli-lab');
    const moss = profileFor('claude-moss');
    document.querySelector('.reserved-profile').hidden = Boolean(readOnlyReal(pal));
    if (pal) document.querySelector('.reserved-profile strong').textContent = pal.label;
    const palNote = document.querySelector('.reserved-profile small');
    if (palNote) palNote.textContent = presetNotice(pal) || (pal?.status === 'error' ? '登记信息不可用，读取已停止' : '等待你指定，当前未连接');
    if (document.querySelector('.protected-profile')) document.querySelector('.protected-profile').hidden = Boolean(claudeDirect(moss));
    if (moss) document.querySelector('.protected-profile strong').textContent = moss.label + (moss.preset?.configured ? ' · 已配置' : ' · 未连接');
    document.querySelector('.protected-profile small').textContent = presetNotice(moss) || (moss?.status === 'error' ? '原进程校验失败，连接已暂停' : '未明确绑定时不开放连接');
    const fixtures = available.filter(writable).length;
    const shownProfiles = available.filter((profile) => !codexDesktop(profile) || profile.id === selectedCodexProfileId);
    const realCount = shownProfiles.filter(readOnlyReal).length;
    const controlCount = shownProfiles.filter(controlAvailable).length;
    const hasCodex = available.some((profile) => profile.id === 'codex-local' && readOnlyReal(profile));
    document.querySelector('.demo-pill').textContent = hasCodex ? '本机功能验证 · Codex 只读' : realCount ? '本机功能验证 · 会话只读' : '本地实验连接 · 测试程序';
    document.querySelector('.sidebar-intro').textContent = available.some(directAvailable) ? '选择已绑定的 Claude 或 Codex 对话，即可直接操作原进程；各账号记录和草稿独立。' : palAvailable(pal) ? 'Pal 保持原有控制流程；Codex 可选择原桌面对话。实验入口仍是测试程序。' : hasCodex ? 'Codex 显示原有会话记录；选择原桌面对话后直接操作。实验入口仍是测试程序。' :
      realCount ? '已绑定会话仅用于只读核对；实验入口仍是测试程序。' : '实验入口均为本地测试程序；真实会话仅在明确绑定后开放只读显示。';
    document.querySelector('.sidebar-foot').textContent = controlCount ? '操作当前选择的原对话，草稿与记录分别保留。' : hasCodex ? 'Codex 当前入口只读。测试文本保存在项目 .aimix-lab 日志。' :
      '测试文本保存在项目 .aimix-lab 日志；真实会话仅在明确绑定后只读展示。';
    document.querySelector('.count').textContent = String(fixtures).padStart(2, '0') + ' 实验' + (realCount - controlCount ? ' · ' + (realCount - controlCount) + ' 只读' : '') + (controlCount ? ' · ' + controlCount + ' 控制' : '');
    document.querySelector('.profiles').setAttribute('aria-label', '选择测试或已绑定会话');
    return available;
  }

  function codexFeedback(text) {
    if ($('codex-directory-status')) $('codex-directory-status').textContent = text;
  }

  function renderCodexDirectory() {
    const ready = bridge && gatewayExitState === 'idle' && codexCatalog?.instanceId === bridge.instanceId;
    if ($('codex-catalog-refresh')) $('codex-catalog-refresh').disabled = codexDialogBusy || !bridge || gatewayExitState !== 'idle';
    if ($('codex-create-submit')) $('codex-create-submit').disabled = codexDialogBusy || !ready || !codexCatalog.available || !codexCatalog.canCreate || codexCreateUnknown;
    if ($('codex-create-reset')) $('codex-create-reset').hidden = !codexCreateUnknown;
    if ($('codex-directory-close')) $('codex-directory-close').disabled = codexDialogBusy;
    const list = $('codex-conversation-list');
    if (!list) return;
    list.replaceChildren();
    if (!ready) return;
    if (!codexCatalog.available) { list.append(make('p', 'codex-empty', '原桌面对话目录暂不可用。其他已连接入口仍可继续使用。')); return; }
    if (!codexCatalog.conversations.length) list.append(make('p', 'codex-empty', '没有可选择的原桌面对话。'));
    for (const item of codexCatalog.conversations) {
      const button = make('button', 'codex-conversation');
      button.type = 'button';
      button.dataset.threadId = item.id;
      button.disabled = codexDialogBusy;
      const title = make('strong', '', item.title || '未命名对话');
      const status = ({ busy: '正在工作', running: '正在工作', idle: '空闲', completed: '已完成' })[item.status] || '状态待确认';
      const note = make('span', '', [item.workspaceLabel, status, item.protected ? '开发对话受保护 · 只读' : '选择后直接操作'].filter(Boolean).join(' · '));
      const identity = make('small', '', item.id);
      button.append(title, note, identity);
      button.addEventListener('click', () => chooseCodexConversation(item.id));
      list.append(button);
    }
  }

  async function refreshCodexDirectory() {
    if (!bridge || gatewayExitState !== 'idle' || codexDialogBusy) return;
    const version = ++codexCatalogVersion;
    codexDialogBusy = true;
    codexFeedback('正在读取原桌面的最近对话…');
    renderCodexDirectory();
    try {
      const result = await bridge.conversations();
      if (version !== codexCatalogVersion || result.instanceId !== bridge.instanceId || gatewayExitState !== 'idle') return;
      codexCatalog = result;
      const projects = $('codex-create-project');
      if (projects) {
        const selected = projects.value;
        const blank = make('option', '', '不指定项目'); blank.value = '';
        projects.replaceChildren(blank);
        for (const item of result.projects) { const option = make('option', '', item.name); option.value = item.id; projects.append(option); }
        projects.value = result.projects.some((item) => item.id === selected) ? selected : '';
      }
      codexFeedback(codexCreateUnknown ? '上次新建结果未知。请检查列表；不会自动重发创建请求。' : result.available ? '选择原桌面对话后，可直接发送或中断；开发对话保持只读。' : '原桌面连接暂不可用，可稍后手动刷新。');
    } catch (error) {
      if (handleDeviceAuth(error)) return;
      if (version !== codexCatalogVersion) return;
      codexCatalog = null;
      codexFeedback(error.message + ' 可手动刷新目录。');
    } finally {
      if (version === codexCatalogVersion) { codexDialogBusy = false; renderCodexDirectory(); }
    }
  }

  function openCodexDirectory(create = false) {
    if (!bridge || gatewayExitState !== 'idle') return;
    const dialog = $('codex-directory-dialog');
    if (!dialog) return;
    globalThis.AImixUIShell?.mount(document, window)?.closeNavigation(false);
    if (!dialog.open) {
      if (typeof dialog.showModal === 'function') dialog.showModal();
      else { dialog.hidden = false; dialog.setAttribute('open', ''); }
    }
    if ($('codex-create-section')) $('codex-create-section').open = create;
    if (!codexDialogBusy) refreshCodexDirectory();
    if (create) $('codex-create-prompt')?.focus();
  }

  function closeCodexDirectory() {
    if (codexDialogBusy) return;
    const dialog = $('codex-directory-dialog');
    if (typeof dialog?.close === 'function') dialog.close();
    else { dialog?.removeAttribute?.('open'); if (dialog) dialog.hidden = true; }
  }

  function enterCodexProfile(profile, instanceId, shouldSelect) {
    if (instanceId !== bridge.instanceId || !codexDesktop(profile)) return;
    selectedCodexProfileId = shouldSelect || !codexDesktop(profileFor(current)) ? profile.id : current;
    installProfiles([...profiles.filter((entry) => entry.id !== profile.id), profile], instanceId);
    if (shouldSelect) selectProfile(profile.id);
  }

  async function chooseCodexConversation(threadId) {
    if (!bridge || codexDialogBusy || gatewayExitState !== 'idle') return;
    const version = ++codexCatalogVersion;
    const currentGeneration = generation;
    codexDialogBusy = true;
    codexFeedback('正在打开指定对话的记录…');
    renderCodexDirectory();
    try {
      const result = await bridge.selectConversation(threadId);
      if (version !== codexCatalogVersion || gatewayExitState !== 'idle' || result.instanceId !== bridge.instanceId) return;
      enterCodexProfile(result.profile, result.instanceId, generation === currentGeneration);
      codexFeedback('已连接电脑，操作所选对话。');
      codexDialogBusy = false;
      closeCodexDirectory();
    } catch (error) {
      if (handleDeviceAuth(error)) return;
      if (version === codexCatalogVersion) codexFeedback('未打开指定对话：' + error.message);
    } finally {
      if (version === codexCatalogVersion) { codexDialogBusy = false; renderCodexDirectory(); }
      renderControls();
    }
  }

  async function createCodexConversation() {
    if (!bridge || codexDialogBusy || codexCreateUnknown || gatewayExitState !== 'idle' || !codexCatalog?.canCreate) return;
    const prompt = $('codex-create-prompt')?.value || '';
    const title = $('codex-create-title')?.value || '';
    const projectId = $('codex-create-project')?.value || '';
    const error = globalThis.AImixBridge.validateCodexText(prompt);
    if (error) { codexFeedback(error); return; }
    const version = ++codexCatalogVersion;
    const currentGeneration = generation;
    codexDialogBusy = true;
    codexFeedback('正在新建并发送首条消息；等待结果时请勿重复提交。');
    renderCodexDirectory();
    try {
      const result = await bridge.createConversation({ requestId: crypto.randomUUID(), prompt, ...(title.trim() ? { title: title.trim() } : {}), ...(projectId ? { projectId } : {}) });
      if (version !== codexCatalogVersion || gatewayExitState !== 'idle' || result.instanceId !== bridge.instanceId) return;
      if ($('codex-create-prompt').value === prompt) $('codex-create-prompt').value = '';
      if ($('codex-create-title')?.value === title) $('codex-create-title').value = '';
      enterCodexProfile(result.profile, result.instanceId, generation === currentGeneration);
      codexFeedback('已新建并提交首条消息，可继续操作当前对话。');
      codexDialogBusy = false;
      closeCodexDirectory();
    } catch (error) {
      if (handleDeviceAuth(error)) return;
      if (version !== codexCatalogVersion) return;
      codexCreateUnknown = error.uncertain === true || error.instanceChanged === true;
      codexFeedback(codexCreateUnknown ? '新建结果未知，文字已保留，没有自动重发。请刷新列表，核对是否已创建并收到首条消息。' : '没有完成新建：' + error.message + ' 文字已保留。');
    } finally {
      if (version === codexCatalogVersion) { codexDialogBusy = false; renderCodexDirectory(); }
      renderControls();
    }
  }

  function presetNotice(profile) {
    if (profile?.preset?.configured !== true || profile.preset.cliOnly !== true) return '';
    return { waiting: '尚未运行；打开原 CLI 后刷新即可接入', ambiguous: '发现多个原会话，未自动选择', blocked: '原进程身份或会话未通过核对',
      binding: '正在核对原 CLI 会话', ready: '原 CLI 已接入' }[profile.preset.state] || '已保存 CLI 配置，等待原会话';
  }

  let applicationSnapshot = null;
  let applicationLastEntries = [];
  let applicationBusy = false;
  let applicationTarget = null;
  let applicationTimer = null;
  let applicationPendingUi = null;
  function applicationAffects(id) {
    return applicationBusy && (applicationTarget === id || (applicationTarget === 'codex-desktop' && (id === 'codex-local' || id?.startsWith('codex-'))));
  }
  function renderApplications() {
    if (!$('app-lifecycle-list')) return;
    const entries = applicationSnapshot?.applications || applicationLastEntries;
    $('app-lifecycle').hidden = gatewayExitState !== 'idle' || !entries.length;
    const available = gatewayExitState === 'idle' && bridge && applicationSnapshot?.instanceId === bridge.instanceId && !applicationBusy;
    const names = { stopped: '未运行', running: '运行中', starting: '正在启动', closing: '正在关闭', ambiguous: '多个实例，待核对', unknown: '结果待核对', blocked: '暂不可操作', error: '状态异常' };
    const rows = entries.map(entry => {
      const card = make('div', 'app-lifecycle-card');
      const heading = make('div', 'app-lifecycle-row');
      heading.append(make('strong', '', entry.label), make('span', '', applicationSnapshot ? (names[entry.state] || entry.state) : '状态待核对'));
      const buttons = make('div', 'app-lifecycle-buttons');
      for (const [action, label] of [['start', '启动'], ['show', '显示窗口'], ['close', '彻底关闭']]) {
        const button = make('button', action === 'close' ? 'app-close' : 'app-start', label);
        button.type = 'button'; button.setAttribute('aria-label', label + ' ' + entry.label);
        button.disabled = !available || !(action === 'start' ? entry.canStart : action === 'show' ? entry.canShow : entry.canClose);
        button.addEventListener('click', () => applicationAction(entry.id, action)); buttons.append(button);
      }
      card.append(heading, buttons);
      if (entry.shortcutName) card.append(make('small', '', entry.shortcutName));
      if (entry.errorCode) card.append(make('small', 'app-lifecycle-error', ({
        LIFECYCLE_FILE_CHANGED: '快捷方式或启动脚本已变化，需要重新核对。',
        PROCESS_CLOSE_DENIED: '后台进程未能关闭，请核对状态。',
        LAUNCHER_EXITED: '原启动程序已退出，可以重新启动。'
      })[entry.errorCode] || '状态需要核对，可先刷新。'));
      return card;
    });
    $('app-lifecycle-list').replaceChildren(...rows);
    $('app-lifecycle-refresh').disabled = applicationBusy || gatewayExitState !== 'idle';
  }

  async function refreshApplications({ refreshProfiles = false } = {}) {
    if (!$('app-lifecycle-list') || !bridge || applicationBusy || gatewayExitState !== 'idle') return;
    clearTimeout(applicationTimer); applicationTimer = null;
    try {
      if (refreshProfiles) {
        const data = await bridge.bootstrap();
        const available = installProfiles(data.profiles, data.instanceId);
        if (current && !available.some(profile => profile.id === current)) selectProfile(preferredProfile(available));
      }
      applicationSnapshot = await bridge.applications(); applicationLastEntries = applicationSnapshot.applications; renderApplications();
      if (applicationPendingUi) {
        const pendingApp = applicationSnapshot.applications.find(entry => entry.id === applicationPendingUi);
        if (pendingApp && !['starting', 'closing'].includes(pendingApp.state)) {
          $('app-lifecycle-status').textContent = pendingApp.state === 'running' ? pendingApp.label + ' 已通过原快捷方式启动。' :
            pendingApp.state === 'stopped' ? pendingApp.label + ' 尚未运行，可重新核对后启动。' : pendingApp.label + ' 的启动结果待核对，请刷新状态。';
          applicationPendingUi = null;
        }
      }
      if (applicationSnapshot.applications.some(entry => ['starting', 'closing'].includes(entry.state))) {
        applicationTimer = setTimeout(() => refreshApplications({ refreshProfiles: true }), 3000);
      }
    } catch (error) {
      if (handleDeviceAuth(error)) return;
      applicationSnapshot = null; renderApplications();
      if ($('app-lifecycle-status')) $('app-lifecycle-status').textContent = error.message;
    }
  }

  async function applicationAction(id, action) {
    if (applicationBusy || !bridge || gatewayExitState !== 'idle') return;
    const entry = applicationSnapshot?.applications.find(app => app.id === id);
    if (!entry || !(action === 'start' ? entry.canStart : action === 'show' ? entry.canShow : entry.canClose)) return;
    applicationBusy = true; applicationTarget = id; clearTimeout(applicationTimer); renderApplications(); renderControls();
    $('app-lifecycle-status').textContent = action === 'start' ? '正在通过原快捷方式启动 ' + entry.label + '…' : action === 'show' ? '正在显示 ' + entry.label + ' 的原窗口…' : '正在彻底关闭 ' + entry.label + '…';
    try {
      // A page may remain open for hours. Re-read the original application's
      // current identity/capabilities before the user's one explicit action.
      applicationSnapshot = await bridge.applications();
      const result = await bridge.applicationAction(id, action, crypto.randomUUID());
      applicationPendingUi = result.application?.state === 'starting' ? id : null;
      $('app-lifecycle-status').textContent = action === 'show' ? (result.visible === true ? '原应用窗口已显示。' : '显示请求已记录，请核对原桌面窗口。') : result.application?.state === 'starting' ? '原快捷方式已启动，正在等待程序就绪。' :
        action === 'start' ? '已提交原快捷方式启动，正在核对程序。' : result.application?.state === 'stopped' ? '已彻底关闭该 AI，后台进程已核对。' : '关闭操作已提交，正在核对后台进程。';
    } catch (error) {
      if (handleDeviceAuth(error)) return;
      $('app-lifecycle-status').textContent = error.uncertain ? '操作结果待核对，没有自动重复启动或关闭。请刷新状态。' : error.message;
    } finally {
      applicationBusy = false; applicationTarget = null;
      await refreshApplications({ refreshProfiles: true });
      renderControls();
    }
  }

  async function bootstrap() {
    if (booting || gatewayExitState !== 'idle') return;
    booting = true;
    renderControls();
    try {
      if (!globalThis.AImixTimelineWindow) throw new Error('历史显示组件未加载，请刷新页面。');
      bridge = new globalThis.AImixBridge.BridgeClient();
      const data = await bridge.bootstrap();
      clearStaleLeases(data.instanceId);
      const available = installProfiles(data.profiles, data.instanceId);
      selectProfile(preferredProfile(available));
      void refreshApplications();
    } catch (error) {
      if (handleDeviceAuth(error)) return;
      emptyMessage('本地服务未连接：' + error.message + ' 可点击「重新同步记录」重试。使用 file:// 打开时仍可体验离线样机。');
      notify(error.message);
    } finally {
      booting = false;
      renderControls();
    }
  }

  $('composer').addEventListener('submit', (event) => { event.preventDefault(); sendMessage(); });
  $('conversation').aimixTimeline = Object.freeze({
    prepareFilter(value, { follow = false } = {}) {
      if (!current) return { follow };
      return { profile: current, instanceId: sessions.get(current).instanceId, follow, anchor: follow ? null : readingAnchor($('conversation')) };
    },
    setFilter(value, transition = {}) {
      if (!current) return;
      const session = sessions.get(current);
      if ((transition.profile && transition.profile !== current) || (transition.instanceId && transition.instanceId !== session.instanceId)) return;
      session.windowPinned = false;
      session.windowStartKey = null;
      renderTimeline(current, { follow: transition.follow === true, preserve: transition.follow !== true, anchorBefore: transition.anchor, reason: 'filter' });
    },
    showLatest() {
      if (!current) return;
      const session = sessions.get(current);
      session.windowPinned = false;
      session.windowStartKey = null;
      renderTimeline(current, { follow: true, reason: 'latest' });
    }
  });
  $('prompt').addEventListener('input', () => { if (current) sessions.get(current).draft = $('prompt').value; });
  $('app-lifecycle-refresh')?.addEventListener('click', () => refreshApplications({ refreshProfiles: true }));
  retrySend.addEventListener('click', () => sendMessage(true));
  $('stop').addEventListener('click', () => control('stop'));
  $('clear-demo').addEventListener('click', () => {
    if (current && !controlAvailable(profileFor(current))) control(sessions.get(current).status === 'offline' ? 'connect' : 'disconnect');
  });
  $('pal-control-toggle')?.addEventListener('click', () => {
    if (gatewayExitState !== 'idle' || !palAvailable(profileFor(current)) || directAvailable(profileFor(current))) return;
    closeControlConfirm();
    controlConfirmProfile = current;
    if ($('pal-control-confirm')) $('pal-control-confirm').hidden = false;
    renderControls();
  });
  $('pal-control-cancel')?.addEventListener('click', () => { closeControlConfirm(); renderControls(); });
  $('pal-input-ready')?.addEventListener('change', renderControls);
  $('pal-exclusive-ready')?.addEventListener('change', renderControls);
  $('pal-control-enable')?.addEventListener('click', () => performPalAction('connect'));
  $('pal-control-release')?.addEventListener('click', () => performPalAction('disconnect'));
  $('pal-control-renew')?.addEventListener('click', () => performPalAction('renew'));
  acknowledgeCodex.addEventListener('click', () => performDirectAction('acknowledge'));
  $('claude-usage-open')?.addEventListener('click', () => openClaudeUsage());
  $('claude-usage-refresh')?.addEventListener('click', refreshClaudeUsage);
  $('claude-usage-recover')?.addEventListener('click', () => {
    if (claudeUsageTarget?.profileId !== current) return;
    claudeUsageTarget.error = ''; performDirectAction('acknowledge');
  });
  $('claude-usage-close')?.addEventListener('click', closeClaudeUsage);
  $('claude-usage-return')?.addEventListener('click', closeClaudeUsage);
  $('claude-usage-dialog')?.addEventListener('cancel', (event) => { event.preventDefault(); closeClaudeUsage(); });
  $('claude-projects-open')?.addEventListener('click', openClaudeProjects);
  $('claude-projects-refresh')?.addEventListener('click', refreshClaudeProjects);
  $('claude-projects-close')?.addEventListener('click', closeClaudeProjects);
  $('claude-project-search')?.addEventListener('input', renderClaudeProjects);
  $('claude-projects-dialog')?.addEventListener('cancel', (event) => { event.preventDefault(); closeClaudeProjects(); });
  $('claude-project-preview-form')?.addEventListener('submit', (event) => { event.preventDefault(); previewAndSelectClaudeProject(); });
  $('claude-project-path')?.addEventListener('input', () => {
    if (!claudeProjectsTarget) return;
    claudeProjectsTarget.pathEdited = true;
    const session = sessions.get(claudeProjectsTarget.profileId); if (session) session.projectPathDraft = $('claude-project-path').value;
  });
  $('codex-conversations-open')?.addEventListener('click', () => openCodexDirectory());
  $('codex-new-open')?.addEventListener('click', () => openCodexDirectory(true));
  $('codex-directory-close')?.addEventListener('click', closeCodexDirectory);
  $('codex-directory-dialog')?.addEventListener('cancel', (event) => { if (codexDialogBusy) event.preventDefault(); });
  $('codex-catalog-refresh')?.addEventListener('click', refreshCodexDirectory);
  $('codex-create-form')?.addEventListener('submit', (event) => { event.preventDefault(); createCodexConversation(); });
  $('codex-create-reset')?.addEventListener('click', () => {
    if (codexDialogBusy || gatewayExitState !== 'idle') return;
    codexCreateUnknown = false;
    codexFeedback('已允许下一次明确的新建操作。再次点击「新建并发送」会创建另一个对话，不是重试上次请求。');
    renderCodexDirectory();
  });
  $('gateway-logout')?.addEventListener('click', async () => {
    if (gatewayExitState !== 'idle' || bridge?.gateway?.authenticated !== true) return;
    freezeGatewayPage('pending');
    renderControls();
    try {
      await bridge.logoutDevice();
      for (const session of sessions.values()) forgetControl(session);
      gatewayExitState = 'done';
      renderControls();
      location.replace('/gateway/pair');
    } catch (error) {
      if (handleDeviceAuth(error)) return;
      gatewayExitState = 'unknown';
      renderControls();
    }
  });
  $('gateway-check')?.addEventListener('click', () => { if (gatewayExitState === 'unknown') location.replace('/'); });
  $('replay').addEventListener('click', () => {
    if (!current) { bootstrap(); return; }
    closeConnection();
    retryDelay = 1000;
    syncAndStream(current, ++generation);
  });
  document.querySelectorAll('[data-view]').forEach((button) => button.addEventListener('click', () => {
    const view = button.dataset.view;
    if (view === 'text') { clearScreen(); updateScreenPane(); }
    $('conversation').hidden = view !== 'text';
    $('window-preview').hidden = view !== 'window';
    document.querySelectorAll('[data-view]').forEach((item) => {
      item.classList.toggle('active', item.dataset.view === view);
      item.setAttribute('aria-pressed', String(item.dataset.view === view));
    });
  }));
  $('font-toggle').addEventListener('click', () => {
    largeFont = !largeFont;
    document.documentElement.style.setProperty('--chat-size', largeFont ? '20px' : '16px');
    $('font-toggle').setAttribute('aria-label', largeFont ? '切换为标准字体' : '切换为大号字体');
    $('font-toggle').setAttribute('aria-pressed', String(largeFont));
  });
  window.addEventListener('pagehide', () => { generation++; closeConnection(); clearScreen(); clearTimeout(applicationTimer); });
  window.addEventListener('pageshow', (event) => {
    if (event.persisted && current) syncAndStream(current, ++generation);
  });
  function resumeConnection() {
    if (!current || booting || gatewayExitState !== 'idle') return;
    if (controlAvailable(profileFor(current))) sessions.get(current).controlConnectionUnknown = true;
    closeConnection();
    syncAndStream(current, ++generation);
  }
  document.addEventListener?.('visibilitychange', () => { if (document.visibilityState === 'visible') resumeConnection(); });
  window.addEventListener('online', resumeConnection);
  cleanupLegacyCodexControl();
  configureLabLabels();
  emptyMessage('正在读取本地服务状态…');
  bootstrap();
})();
