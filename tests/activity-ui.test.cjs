'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const renderer = require('../src/message-renderer.js');
const timelineWindow = require('../src/timeline-window.js');
const source = require('./support/app-source.cjs');
const flush = () => new Promise((resolve) => setImmediate(resolve));

function documentFixture() {
  const all = [];
  class Element {
    constructor(tag = 'div', text = '') {
      this.tagName = tag; this.text = text; this.children = []; this.listeners = {}; this.dataset = {}; this.attributes = {};
      this.className = ''; this.value = ''; this.open = false; this.hidden = false; this.disabled = false;
      this.position = 0; this.clientHeight = 300; this.style = { setProperty() {} }; this.ownerDocument = document; all.push(this);
    }
    set textContent(value) { this.text = String(value); for (const child of this.children) child.parent = null; this.children = []; }
    get textContent() { return this.text + this.children.map((node) => node.textContent).join(''); }
    set innerHTML(value) { throw new Error('Unsafe HTML: ' + value); }
    get scrollHeight() { return this.children.length * 100; }
    get scrollTop() { return this.position; }
    set scrollTop(value) { this.position = Math.max(0, Math.min(value, Math.max(0, this.scrollHeight - this.clientHeight))); }
    get parentNode() { return this.parent || null; }
    get childNodes() { return this.children; }
    get firstChild() { return this.children[0] || null; }
    get nextSibling() { return this.parent?.children[this.parent.children.indexOf(this) + 1] || null; }
    get lastElementChild() { return this.children.at(-1); }
    get classList() { return { toggle: (name, enabled) => { const names = new Set(this.className.split(' ').filter(Boolean)); enabled ? names.add(name) : names.delete(name); this.className = [...names].join(' '); } }; }
    append(...nodes) { for (const node of nodes) { if (node.tagName === '#fragment') this.append(...node.children); else { node.remove(); node.parent = this; this.children.push(node); } } }
    replaceChildren(...nodes) { this.text = ''; for (const child of this.children) child.parent = null; this.children = []; this.append(...nodes); }
    insertBefore(node, reference) {
      if (node === reference) return;
      node.remove();
      const index = reference === null ? this.children.length : this.children.indexOf(reference);
      if (index < 0) throw new Error('Reference node is not a child');
      node.parent = this; this.children.splice(index, 0, node);
    }
    before(node) { if (this.parent) { node.parent = this.parent; this.parent.children.splice(this.parent.children.indexOf(this), 0, node); } }
    remove() { if (this.parent) this.parent.children = this.parent.children.filter((node) => node !== this); this.parent = null; }
    setAttribute(key, value) { this.attributes[key] = String(value); }
    addEventListener(type, handler) { (this.listeners[type] ||= []).push(handler); }
    emit(type) { for (const handler of this.listeners[type] || []) handler({ preventDefault() {} }); }
    querySelector(selector) { return this.children.find((node) => node.className.split(' ').includes(selector.slice(1))) || null; }
    focus() {}
    scrollIntoView() {}
    getBoundingClientRect() {
      if (this.id === 'conversation') return { top: 100, bottom: 100 + this.clientHeight };
      const top = this.parent?.id === 'conversation' ? 100 + this.parent.children.indexOf(this) * 100 - this.parent.scrollTop : 0;
      return { top, bottom: top + 100 };
    }
  }
  const document = {
    createElement: (tag) => new Element(tag), createTextNode: (text) => new Element('#text', text), createDocumentFragment: () => new Element('#fragment')
  };
  const ids = {};
  for (const id of ['toast', 'task-state', 'composer', 'prompt', 'send', 'stop', 'replay', 'clear-demo', 'conversation', 'session-title', 'session-overline', 'target-label', 'window-preview', 'font-toggle']) {
    const element = new Element(); element.id = id; ids[id] = element;
  }
  const selectors = {};
  for (const selector of ['.demo-pill', '.count', '.sidebar-intro', '.sidebar-foot', '.sample-label', '.profiles', '.session', 'label[for="prompt"]', '.composer-footnote', '.protected-profile small', '.window-note', '.reserved-profile', '.reserved-profile strong', '.protected-profile strong']) selectors[selector] = new Element();
  new Element().append(ids.replay, ids['clear-demo'], ids['task-state']);
  new Element().append(ids.composer);
  document.documentElement = new Element();
  document.getElementById = (id) => ids[id] || all.find((node) => node.id === id);
  document.querySelector = (selector) => selectors[selector];
  document.querySelectorAll = (selector) => selector === '[data-profile]' ? selectors['.profiles'].children : [];
  function find(tag, root = ids.conversation) { return root.children.flatMap((node) => [ ...(node.tagName === tag ? [node] : []), ...find(tag, node) ]); }
  return { document, ids, selectors, find, created: (tag) => all.filter((node) => node.tagName === tag).length };
}

async function mount(events = [], id = 'codex-local') {
  const dom = documentFixture();
  const streams = [], historyCalls = [], actions = [];
  const profiles = [
    { id: 'lab-claude', label: 'Claude 测试程序', provider: 'claude', kind: 'fixture', status: 'ready' },
    ...(id === 'codex-local' ? [{ id, label: 'Codex · 当前项目只读', provider: 'codex', kind: 'real', status: 'read-only', capabilities: { read: true, write: false } }] : []),
    { id: 'lab-codex', label: 'Codex 测试程序', provider: 'codex', kind: 'fixture', status: 'ready' }
  ];
  const backend = { instanceId: 'A', logs: new Map([[id, [...events]]]) };
  class BridgeClient {
    constructor() { this.instanceId = 'A'; this.profiles = profiles; this.profileRevisions = new Map(); }
    async bootstrap() { return { mode: 'lab', instanceId: this.instanceId, csrfToken: 'csrf', profiles }; }
    async history(profile, after) {
      historyCalls.push({ profile, after });
      this.instanceId = backend.instanceId;
      const log = backend.logs.get(profile) || [];
      return { instanceId: this.instanceId, events: log.filter((event) => event.seq > after), cursor: Math.max(0, ...log.map((event) => event.seq)), status: profile === 'codex-local' ? 'read-only' : 'ready' };
    }
    stream(profile, after, handlers) { const stream = { profile, after, handlers, closed: false, close() { this.closed = true; } }; streams.push(stream); return stream; }
    async action(...args) { actions.push(args); throw new Error('No action expected'); }
  }
  const context = vm.createContext({
    AbortController,
    document: dom.document, window: { addEventListener() {} }, location: { protocol: 'http:' },
    AImixBridge: { BridgeClient }, AImixMessageRenderer: renderer, AImixTimelineWindow: timelineWindow, setTimeout: () => 1, clearTimeout() {}, setInterval: () => 1, clearInterval() {}, crypto: { randomUUID: () => 'request' }
  });
  vm.runInContext(source, context);
  await flush();
  streams.at(-1).handlers.open();
  function emit(event) {
    const stream = streams.at(-1);
    const log = backend.logs.get(stream.profile) || [];
    log.push(event); backend.logs.set(stream.profile, log);
    stream.handlers.transcript(event);
  }
  async function select(profile) {
    dom.selectors['.profiles'].children.find((node) => node.dataset.profile === profile).emit('click');
    await flush(); streams.at(-1).handlers.open();
  }
  return { ...dom, streams, historyCalls, actions, backend, emit, select, cards: () => dom.find('details') };
}

function activity(seq, id, kind, status, extra = {}, sourceId = 'codex-local') {
  return { seq, id: 'event-' + seq, sourceId, role: 'system', type: 'activity', text: '活动摘要', activity: { id, kind, status, title: '活动标题', ...extra } };
}

test('history folds activity lifecycle into one card and preserves normal Markdown replies', async () => {
  const env = await mount([
    activity(1, 'tool-1', 'tool', 'started', { title: '读取项目', details: { tool: 'read_file' } }),
    { seq: 2, sourceId: 'codex-local', role: 'assistant', text: '**普通回复** 和 `代码`' },
    activity(3, 'tool-1', 'tool', 'completed', { title: '读取项目', summary: '完成读取', details: { tool: 'read_file' }, durationMs: 1250 })
  ]);
  assert.equal(env.cards().length, 1);
  const card = env.cards()[0];
  assert.equal(card.open, false);
  assert.equal(card.dataset.seq, '3');
  assert.equal(card.dataset.firstSeq, '1', 'reading position uses a separate first-event anchor');
  assert.equal(card.dataset.status, 'completed');
  assert.match(card.textContent, /已完成/);
  assert.match(card.textContent, /1.3 秒/);
  assert.match(card.textContent, /read_file/);
  assert.equal(env.streams.at(-1).after, 3);
  assert.equal(env.find('strong')[0].textContent, '普通回复');
  assert.equal(env.find('code').some((node) => node.textContent === '代码'), true);
  assert.equal(env.ids.prompt.disabled, true);
  assert.equal(env.ids.send.disabled, true);
  assert.equal(env.ids['clear-demo'].disabled, true);
  assert.equal(env.actions.length, 0);
});

test('file activity updates one expanded card while preserving a draft and historical scroll', async () => {
  const messages = Array.from({ length: 6 }, (_, index) => ({ seq: index + 1, sourceId: 'lab-claude', role: 'assistant', text: '历史 ' + index }));
  const env = await mount(messages, 'lab-claude');
  env.ids.prompt.value = '保留草稿'; env.ids.prompt.emit('input');
  env.ids.conversation.scrollTop = 0;
  const details = { files: [
    { path: 'src/new.js', operation: 'add' },
    { path: 'src/app.js', operation: 'update' },
    { path: '<img src=x onerror=alert(1)>', operation: 'delete' }
  ] };
  env.emit(activity(7, 'files-1', 'file-change', 'started', { title: '修改项目文件', details }, 'lab-claude'));
  const card = env.cards()[0];
  card.open = true; card.emit('toggle');
  env.emit(activity(9, 'files-1', 'file-change', 'completed', { title: '修改项目文件', details, durationMs: 800 }, 'lab-claude'));
  env.emit(activity(8, 'files-1', 'file-change', 'running', { title: '过期状态' }, 'lab-claude'));
  assert.equal(env.cards().length, 1);
  assert.equal(env.cards()[0], card);
  assert.equal(card.open, true);
  assert.equal(card.dataset.seq, '9');
  assert.equal(card.dataset.firstSeq, '7');
  assert.equal(card.dataset.status, 'completed');
  for (const text of ['新增', '修改', '删除', 'src/new.js', 'src/app.js', '<img src=x onerror=alert(1)>']) assert.ok(card.textContent.includes(text));
  assert.equal(env.find('img').length, 0);
  assert.equal(env.ids.prompt.value, '保留草稿');
  assert.equal(env.ids.conversation.scrollTop, 0);
  await env.select('lab-codex');
  await env.select('lab-claude');
  assert.equal(env.cards().length, 1);
  assert.equal(env.cards()[0].dataset.status, 'completed');
  assert.equal(env.cards()[0].open, true);
  assert.equal(env.ids.prompt.value, '保留草稿');
  assert.equal(env.historyCalls.at(-1).after, 9);
});

test('subagent names, IDs and statuses render as text without executable links', async () => {
  const env = await mount([activity(1, 'agents', 'subagent', 'running', { title: '并行子代理', details: { agents: [
    { id: 'agent-123', name: '代码检查', status: 'completed' },
    { id: 'javascript:alert(1)', name: '<script>bad</script>', status: 'failed' }
  ] } })]);
  const card = env.cards()[0];
  assert.equal(card.open, false);
  for (const text of ['代码检查', 'agent-123', '已完成', '失败', '<script>bad</script>', 'javascript:alert(1)']) assert.ok(card.textContent.includes(text));
  assert.equal(env.find('a').length, 0);
  assert.equal(env.find('script').length, 0);
});

test('thinking exposes only lifecycle and elapsed time, never free-form reasoning payloads', async () => {
  const event = activity(1, 'thinking-1', 'thinking', 'started', { title: 'SECRET TITLE', summary: 'SECRET SUMMARY', details: { tool: 'SECRET TOOL', files: [{ path: 'SECRET PATH', operation: 'add' }] } });
  event.text = 'SECRET RAW REASONING';
  const env = await mount([event]);
  assert.match(env.cards()[0].textContent, /思考/);
  assert.match(env.cards()[0].textContent, /已开始/);
  assert.doesNotMatch(env.ids.conversation.textContent, /SECRET/);
  const finish = activity(2, 'thinking-1', 'thinking', 'completed', { title: 'SECRET DONE', summary: 'SECRET RECAP', durationMs: 62000 });
  env.emit(finish);
  assert.equal(env.cards().length, 1);
  assert.match(env.cards()[0].textContent, /已完成/);
  assert.match(env.cards()[0].textContent, /1 分 2 秒/);
  assert.doesNotMatch(env.ids.conversation.textContent, /SECRET/);
});

test('public Claude tool descriptions and output previews are visible without expanding and remain tool records', async () => {
  const env = await mount([
    activity(1, 'public-tool', 'tool', 'completed', { title: 'PowerShell', summary: '公开工具说明', details: {
      tool: 'PowerShell', publicSource: 'claude-cli', description: '检查项目里的测试脚本', command: 'Get-Content package.json', output: '已找到 12 个测试脚本。'
    } }, 'lab-claude'),
    { seq: 2, sourceId: 'lab-claude', role: 'assistant', type: 'message', text: '接下来核对测试入口。' }
  ], 'lab-claude');
  const card = env.cards()[0], heading = card.children[0];
  const preview = heading.querySelector('.activity-preview');
  assert.equal(card.open, false);
  assert.equal(preview.hidden, false);
  assert.match(preview.textContent, /检查项目里的测试脚本/);
  assert.match(preview.textContent, /输出：已找到 12 个测试脚本/);
  assert.doesNotMatch(preview.textContent, /Get-Content/);
  assert.equal(heading.querySelector('.activity-source').hidden, false);
  assert.match(card.textContent, /原 Claude CLI 的工具记录/);
  assert.deepEqual(env.find('code', card).map(node => node.textContent), ['Get-Content package.json', '已找到 12 个测试脚本。']);
  assert.equal(env.find('article').length, 1);
  assert.match(env.find('article')[0].textContent, /接下来核对测试入口/);
  assert.equal(env.actions.length, 0);
});

test('public tool completion updates one expanded card without replacing its draft, reading position or initial command', async () => {
  const events = Array.from({ length: 6 }, (_, index) => ({ seq: index + 1, sourceId: 'lab-claude', role: 'assistant', text: '历史 ' + index }));
  events.push(activity(7, 'public-tool', 'tool', 'started', { title: '执行 PowerShell', details: {
    publicSource: 'claude-cli', description: '核对构建产物', command: 'Get-FileHash result.apk'
  } }, 'lab-claude'));
  const env = await mount(events, 'lab-claude');
  const card = env.cards()[0]; card.open = true; card.emit('toggle');
  env.ids.prompt.value = '继续保留我的草稿'; env.ids.prompt.emit('input'); env.ids.conversation.scrollTop = 0;
  env.emit(activity(8, 'public-tool', 'tool', 'completed', { summary: '构建产物核对完成', details: { publicSource: 'claude-cli', output: 'SHA256 已匹配' } }, 'lab-claude'));
  assert.equal(env.cards().length, 1); assert.equal(env.cards()[0], card); assert.equal(card.open, true);
  assert.equal(card.dataset.status, 'completed');
  assert.match(card.children[0].querySelector('.activity-preview').textContent, /核对构建产物.*SHA256 已匹配/);
  assert.equal(env.find('code', card)[0].textContent, 'Get-FileHash result.apk');
  assert.equal(env.ids.prompt.value, '继续保留我的草稿'); assert.equal(env.ids.conversation.scrollTop, 0);
  env.emit(activity(9, 'public-tool', 'tool', 'failed', { details: { publicSource: 'claude-cli', output: '另一个窗口的结果' } }, 'claude-moss'));
  assert.doesNotMatch(card.textContent, /另一个窗口/);
});

test('public tool text is bounded and rendered literally without interpreting HTML, links, or unapproved payload fields', async () => {
  const env = await mount([activity(1, 'bounded-tool', 'tool', 'failed', { title: '原工具失败', details: {
    publicSource: 'claude-cli', tool: 'PowerShell', description: 'd'.repeat(900), command: '<script>bad()</script>\n' + 'c'.repeat(5000),
    output: '<img src=x onerror=bad()>\nhttps://example.com\n' + 'o'.repeat(7000),
    input: { apiKey: 'SECRET INPUT' }, thinking: 'SECRET THINKING', resultObject: { password: 'SECRET OBJECT' }
  } }, 'lab-claude')], 'lab-claude');
  const card = env.cards()[0], blocks = env.find('pre', card);
  assert.equal(blocks.length, 2);
  assert.equal(blocks[0].textContent.length, 4000); assert.equal(blocks[1].textContent.length, 6000);
  assert.match(blocks[0].textContent, /^<script>bad\(\)<\/script>/);
  assert.match(blocks[1].textContent, /^<img src=x onerror=bad\(\)>/);
  assert.equal(env.find('script').length, 0); assert.equal(env.find('img').length, 0); assert.equal(env.find('a').length, 0);
  assert.equal(env.find('p', card).filter(node => node.className === 'activity-truncated').length, 3);
  assert.doesNotMatch(card.textContent, /SECRET/);
  assert.equal(card.dataset.status, 'failed');
});

test('thinking and unmarked activities cannot expose public tool payloads through the new preview', async () => {
  const details = { publicSource: 'claude-cli', description: 'SECRET DESCRIPTION', command: 'SECRET COMMAND', output: 'SECRET OUTPUT' };
  const env = await mount([activity(1, 'private-thinking', 'thinking', 'completed', { details }, 'lab-claude'),
    activity(2, 'unmarked-tool', 'tool', 'completed', { details: { ...details, publicSource: undefined } }, 'lab-claude')], 'lab-claude');
  assert.doesNotMatch(env.ids.conversation.textContent, /SECRET/);
  for (const card of env.cards()) {
    assert.equal(card.children[0].querySelector('.activity-preview').hidden, true);
    assert.equal(card.children[0].querySelector('.activity-source').hidden, true);
  }
});

test('an original agent message is separately labeled, bounded, and never rendered as tool output or assistant prose', async () => {
  const env = await mount([activity(1, 'agent-message', 'subagent', 'completed', { title: '向子代理发送消息', details: {
    publicSource: 'claude-cli', tool: 'SendMessage', description: '通知测试代理核对构建结果', inputLabel: '代理消息内容',
    inputText: '<script>literal</script>\n请核对构建结果。' + 'x'.repeat(5000), output: '消息已交给目标代理'
  } }, 'lab-claude')], 'lab-claude');
  const card = env.cards()[0], blocks = env.find('pre', card);
  assert.equal(blocks[0].textContent.length, 4000);
  assert.match(blocks[0].textContent, /<script>literal<\/script>/);
  assert.equal(blocks[0].attributes['aria-label'], '代理消息内容，可滚动阅读');
  assert.equal(blocks[1].textContent, '消息已交给目标代理');
  assert.equal(blocks[1].attributes['aria-label'], '工具输出，可滚动阅读');
  assert.equal(env.find('article').length, 0); assert.equal(env.find('script').length, 0);
  assert.doesNotMatch(card.children[0].querySelector('.activity-preview').textContent, /literal|xxxx/);
  const invalid = await mount([activity(1, 'unapproved-prompt', 'subagent', 'started', { details: {
    publicSource: 'claude-cli', inputLabel: '任意工具参数', inputText: 'SECRET PROMPT', prompt: 'SECRET PROMPT'
  } }, 'lab-claude')], 'lab-claude');
  assert.doesNotMatch(invalid.ids.conversation.textContent, /SECRET PROMPT/);
});

test('older activity metadata redraws the existing completed card even when its latest sequence is unchanged', async () => {
  const env = await mount([activity(20, 'late-metadata', 'tool', 'completed', { details: { publicSource: 'claude-cli', output: '检查通过' } }, 'lab-claude')], 'lab-claude');
  const card = env.cards()[0]; card.open = true; card.emit('toggle');
  env.emit(activity(2, 'late-metadata', 'tool', 'started', { details: { publicSource: 'claude-cli', description: '向前翻页才补到的工具说明', command: 'npm test' } }, 'lab-claude'));
  assert.equal(env.cards()[0], card); assert.equal(card.open, true);
  assert.equal(card.dataset.seq, '20'); assert.equal(card.dataset.status, 'completed');
  assert.match(card.children[0].querySelector('.activity-preview').textContent, /向前翻页才补到的工具说明.*检查通过/);
  assert.equal(env.find('code', card)[0].textContent, 'npm test');
});

test('wrong-source activity cannot update the current card and a restart retires its lifecycle', async () => {
  const env = await mount([activity(1, 'same-id', 'tool', 'running', { title: '旧实例活动' })]);
  env.emit(activity(2, 'same-id', 'tool', 'failed', { title: 'CROSS SOURCE' }, 'claude-moss'));
  assert.equal(env.cards()[0].dataset.status, 'running');
  assert.doesNotMatch(env.ids.conversation.textContent, /CROSS SOURCE/);
  env.backend.instanceId = 'B';
  env.backend.logs.set('codex-local', [activity(10, 'same-id', 'file-change', 'completed', { title: '新实例活动' })]);
  env.ids.replay.emit('click');
  await flush(); env.streams.at(-1).handlers.open();
  assert.equal(env.cards().length, 1);
  assert.match(env.cards()[0].textContent, /新实例活动/);
  assert.doesNotMatch(env.ids.conversation.textContent, /旧实例活动|CROSS SOURCE/);
  assert.equal(env.cards()[0].dataset.seq, '10');
});

test('root tasks and interrupted agents keep truthful statuses; partial updates retain details', async () => {
  const env = await mount([activity(1, 'root-task', 'task', 'started', { title: '当前任务' })]);
  assert.equal(env.cards()[0].dataset.kind, 'task');
  assert.match(env.cards()[0].textContent, /已开始/);
  env.emit(activity(2, 'root-task', 'task', 'interrupted', { title: '当前任务' }));
  assert.match(env.cards()[0].textContent, /已中断/);
  assert.doesNotMatch(env.cards()[0].textContent, /失败/);
  env.emit(activity(3, 'child-task', 'subagent', 'started', { title: '子代理任务', details: { agents: [{ id: 'child', name: '检查', status: 'running' }] } }));
  env.emit(activity(4, 'child-task', 'subagent', 'cancelled', { title: '子代理任务' }));
  const child = env.cards().find((card) => card.dataset.activityId === 'child-task');
  assert.match(child.textContent, /已取消/);
  assert.match(child.textContent, /child/);
  assert.doesNotMatch(child.textContent, /已完成|失败/);
});

test('5000-event initialization and history navigation keep fixed 200-row pages with exact boundaries', async () => {
  const events = Array.from({ length: 5000 }, (_, index) => ({ seq: index + 1, sourceId: 'codex-local', role: 'assistant', text: '记录 ' + (index + 1) }));
  const env = await mount(events);
  assert.equal(env.find('article').length, 200);
  assert.equal(env.created('article'), 200, 'initialization must not construct 5000 DOM rows and then trim them');
  const container = env.ids.conversation;
  container.scrollTop = 1500;
  const visible = container.children[15];
  const button = container.children[0].children[0];
  assert.equal(env.find('article')[0].dataset.seq, '4801');
  assert.equal(env.find('article').at(-1).dataset.seq, '5000');
  assert.equal(button.textContent, '显示更早的记录');
  button.emit('click');
  assert.equal(env.find('article').length, 200, 'older pages replace the visible window instead of accumulating DOM');
  assert.equal(env.created('article'), 400);
  assert.equal(visible.parentNode, null, 'rows outside the current page leave the DOM');
  assert.equal(env.find('article')[0].dataset.seq, '4601');
  assert.equal(env.find('article').at(-1).dataset.seq, '4800');
  assert.equal(container.children.at(-1).children[0].textContent, '显示更新的记录');
  const first = env.find('article')[0];
  const oldScroll = container.scrollTop;
  env.emit({ seq: 5001, sourceId: 'codex-local', role: 'assistant', text: '新消息' });
  assert.equal(env.find('article').length, 200, 'incoming output cannot grow a pinned historical page');
  assert.equal(env.find('article')[0], first);
  assert.equal(container.scrollTop, oldScroll);
  container.aimixTimeline.showLatest();
  assert.equal(env.find('article').length, 200);
  assert.equal(env.find('article')[0].dataset.seq, '4802');
});

test('filtered windows select matching rows first and old activity updates never appear at the tail', async () => {
  const events = [activity(1, 'old-job', 'tool', 'started', { details: { tool: 'original-tool' } }),
    ...Array.from({ length: 1000 }, (_, index) => ({ seq: index + 2, sourceId: 'codex-local', role: 'assistant', text: '消息 ' + index })),
    ...Array.from({ length: 4000 }, (_, index) => activity(index + 1002, 'task-' + index, 'tool', 'completed'))];
  const env = await mount(events);
  assert.equal(env.cards().length, 200);
  env.emit(activity(6000, 'old-job', 'tool', 'completed', { summary: '最旧活动已完成' }));
  assert.equal(env.cards().length, 200);
  assert.equal(env.cards().some((card) => card.dataset.activityId === 'old-job'), false);
  const container = env.ids.conversation;
  container.dataset.filter = 'messages'; container.aimixTimeline.setFilter('messages');
  assert.equal(env.find('article').length, 200);
  assert.equal(env.cards().length, 0);
  assert.equal(env.find('article')[0].dataset.seq, '802');
  container.dataset.filter = 'activities'; container.aimixTimeline.setFilter('activities');
  assert.equal(env.cards().length, 200);
  const expanded = env.cards().at(-1); expanded.open = true; expanded.emit('toggle');
  const stableId = expanded.dataset.activityId;
  container.children[0].children[0].emit('click');
  assert.equal(env.cards().length, 200);
  assert.equal(env.cards()[0].dataset.seq, '4602');
  assert.equal(env.cards().at(-1).dataset.seq, '4801');
  assert.equal(expanded.parentNode, null);
  container.children.at(-1).children[0].emit('click');
  assert.equal(env.cards().length, 200);
  const reopened = env.cards().find(card => card.dataset.activityId === stableId);
  assert.ok(reopened && reopened.open, 'explicit expansion state survives leaving and returning to its page');
  assert.notEqual(reopened, expanded, 'off-page DOM nodes are released');
  // Every older page stays bounded and all legacy matching history remains
  // reachable even though this older backend lacks the new pagination API.
  let pages = 0;
  while (container.children[0]?.className === 'timeline-load-more') {
    assert.ok(++pages < 30, 'backward page navigation must make progress');
    container.children[0].children[0].emit('click');
    assert.ok(env.cards().length <= 200);
  }
  const old = env.cards().find((card) => card.dataset.activityId === 'old-job');
  assert.equal(old.dataset.status, 'completed');
  assert.equal(old.dataset.seq, '6000');
  assert.match(old.textContent, /original-tool/);
  assert.equal(env.cards()[0], old);
  assert.equal(env.cards().some(card => card.dataset.activityId === stableId), false);
  container.aimixTimeline.showLatest();
  assert.equal(env.cards().length, 200);
  assert.equal(env.cards().some(card => card.dataset.activityId === 'old-job'), false);
  assert.equal(env.cards().find(card => card.dataset.activityId === stableId).open, true);
});

test('history-window controls and late source events cannot cross a profile or server instance', async () => {
  const env = await mount(Array.from({ length: 500 }, (_, index) => ({ seq: index + 1, sourceId: 'codex-local', role: 'assistant', text: '旧记录' })));
  const oldButton = env.ids.conversation.children[0].children[0];
  await env.select('lab-claude');
  oldButton.emit('click');
  assert.doesNotMatch(env.ids.conversation.textContent, /旧记录/);
  await env.select('codex-local');
  assert.equal(env.find('article').length, 200);
  env.backend.instanceId = 'B';
  env.backend.logs.set('codex-local', [{ seq: 7000, sourceId: 'codex-local', role: 'assistant', text: '新实例记录' }]);
  env.ids.replay.emit('click'); await flush(); env.streams.at(-1).handlers.open();
  oldButton.emit('click');
  env.emit({ seq: 9000, sourceId: 'claude-moss', role: 'assistant', text: '错误身份记录' });
  assert.equal(env.find('article').length, 1);
  assert.match(env.ids.conversation.textContent, /新实例记录/);
  assert.doesNotMatch(env.ids.conversation.textContent, /旧记录|错误身份记录/);
});
