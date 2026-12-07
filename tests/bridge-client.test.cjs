'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const timelineWindow = require('../src/timeline-window.js');
const sessionMemoryApi = require('../src/session-memory.js');
const { readHistoryEvents, parseHistoryQuery, HISTORY_RECOVERY } = require('../bridge/history-pagination.cjs');

const source = fs.readFileSync(path.join(__dirname, '../src/bridge-client.js'), 'utf8');
const appSource = require('./support/app-source.cjs');
const bootstrap = (instanceId) => ({ mode: 'lab', instanceId, csrfToken: 'csrf-' + instanceId, profiles: [] });
const readOnlyProfile = (id) => ({ id, label: id === 'codex-local' ? 'Codex · 当前项目只读' : 'Pal CLI · 只读验证', provider: id === 'codex-local' ? 'codex' : 'claude', kind: 'real', status: 'read-only', capabilities: { read: true, write: false } });
const response = (body, status = 200) => ({ status, ok: status >= 200 && status < 300, json: async () => body });
const deferred = () => { let resolve; const promise = new Promise((done) => { resolve = done; }); return { promise, resolve }; };
const flush = () => new Promise((resolve) => setImmediate(resolve));
const codexIds = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222', '33333333-3333-4333-8333-333333333333'];
const codexProfile = (threadId, extra = {}) => ({ id: 'codex-' + threadId, threadId, label: '对话 ' + threadId[0], provider: 'codex', kind: 'real', source: 'codex-desktop-ipc', protected: false,
  status: 'read-only', executionStatus: 'idle', control: { available: true, kind: 'codex-desktop', mode: 'direct', state: 'ready' },
  capabilities: { read: true, write: true, stop: false, connect: false, disconnect: false, renew: false }, ...extra });
const codexPermissionFixture = (mode = 'default', source = 'codex-turn-context', extra = {}) => ({ available: true, verified: true, mode, source, observedAt: 1793000000000,
  ...(source === 'codex-turn-context' ? { approvalPolicy: mode === 'full-access' ? 'never' : 'on-request', sandboxMode: mode === 'full-access' ? 'danger-full-access' : 'workspace-write', networkAccess: mode === 'full-access', turnId: codexIds[1] } : {}), ...extra });
const withCodexPermission = (profile, permission = codexPermissionFixture()) => ({ ...profile, control: { ...profile.control, ...(permission ? { permission } : {}) } });

function harness(fetcher, extra = {}) {
  const calls = [];
  const streams = [];
  class FakeEventSource {
    constructor(url) { this.url = url; this.handlers = {}; this.closed = false; streams.push(this); }
    addEventListener(type, handler) { this.handlers[type] = handler; }
    close() { this.closed = true; }
    dispatch(type, body) { this.handlers[type]?.({ data: JSON.stringify(body) }); }
  }
  const context = vm.createContext({
    location: { protocol: 'http:', hostname: '127.0.0.1' },
    AbortController, TextEncoder, setTimeout, clearTimeout, setInterval: () => 1, clearInterval() {}, URLSearchParams, EventSource: FakeEventSource,
    AImixTimelineWindow: timelineWindow,
    // The first read asks for the computer's last discovery. Fixtures answer it
    // as the same bootstrap read; `snapshot` records which form was requested.
    fetch: async (requested, options) => {
      const snapshot = requested === '/api/bootstrap?snapshot=1', url = snapshot ? '/api/bootstrap' : requested;
      calls.push({ url, options, ...(snapshot ? { snapshot } : {}) }); return fetcher(url, options, { snapshot });
    },
    ...extra
  });
  vm.runInContext(source, context);
  return { context, calls, streams, Client: context.AImixBridge.BridgeClient };
}

test('bootstrap from an older bridge drops API chat and keeps desktop conversations accessible', async () => {
  const codex = codexProfile(codexIds[0]), claude = readOnlyProfile('pal-cli-lab');
  const retired = { id: 'openai-' + codexIds[0], provider: 'openai', source: 'openai-api', kind: 'real' };
  const env = harness(() => response({ ...bootstrap('pc'), openai: { configured: true }, profiles: [retired, codex, claude] }));
  const client = new env.Client();
  const result = await client.bootstrap();
  assert.deepEqual(Array.from(result.profiles, profile => profile.id), [codex.id, claude.id]);
  assert.equal(client.profilePath(codex.id, 'messages'), '/api/profiles/' + codex.id + '/messages');
  assert.equal(client.profilePath(claude.id, 'events'), '/api/profiles/' + claude.id + '/events');
  assert.throws(() => client.profilePath(retired.id, 'messages'));
});

test('busy Codex switches between stop and send and submits one steer without stopping', async () => {
  const env = await productionWorkspaceHarness({ codexState: { executionStatus: 'busy', capabilities: { read: true, write: true, steer: true, stop: true } } });
  assert.equal(env.ids.stop.hidden, false); assert.equal(env.ids.send.hidden, true);
  env.ids.prompt.value = '请改为先修登录'; env.ids.prompt.emit('input');
  assert.equal(env.ids.stop.hidden, true); assert.equal(env.ids.send.hidden, false); assert.equal(env.ids.send.disabled, false);
  env.ids.prompt.value = ''; env.ids.prompt.emit('input'); assert.equal(env.ids.stop.hidden, false);
  env.ids.prompt.value = '保留工作，修正方向'; env.ids.prompt.emit('input'); env.ids.composer.emit('submit'); env.ids.composer.emit('submit'); await flush();
  const posts = env.calls.filter(call => call.options.method === 'POST'); assert.equal(posts.length, 1);
  assert.ok(posts[0].url.endsWith('/messages')); assert.equal(JSON.parse(posts[0].options.body).text, '保留工作，修正方向');
  await env.emit('pagehide');
});
test('typing and live state refresh never temporarily disable a healthy real composer', async () => {
  const patch = { executionStatus: 'busy', capabilities: { read: true, write: true, steer: true, stop: true } };
  const env = await productionWorkspaceHarness({ codexState: patch });
  const disabled = []; let value = env.ids.prompt.disabled;
  Object.defineProperty(env.ids.prompt, 'disabled', { configurable: true, get: () => value, set: next => { value = next; disabled.push(next); } });
  for (const char of '完整输入并保留焦点') { env.ids.prompt.value += char; env.ids.prompt.emit('input'); }
  env.state(patch); await flush();
  assert.equal(disabled.includes(true), false); assert.equal(env.ids.prompt.value, '完整输入并保留焦点');
  assert.equal(env.calls.some(call => call.options.method === 'POST'), false); await env.emit('pagehide');
});

async function busyCodexReceiptHarness(action = 'messages') {
  const busy = { executionStatus: 'busy', capabilities: { read: true, write: true, steer: true, stop: true } };
  const profile = { ...codexProfile(codexIds[1]), ...busy }, pending = []; let history = null;
  const env = await productionWorkspaceHarness({ codexState: busy, extraRoutes(url, request) {
    if (url.endsWith('/' + action)) { const item = { ...deferred(), body: JSON.parse(request.body) }; pending.push(item); return item.promise; }
    if (history && url.startsWith('/api/profiles/' + profile.id + '/events?')) return history();
  } });
  return { ...env, busy, profile, pending,
    async submit(text) { env.ids.prompt.value = text; env.ids.prompt.emit('input'); env.ids.composer.emit('submit'); await flush(); return pending.at(-1); },
    confirmed(item) { return { ...profile, instanceId: 'P', requestId: item.body.requestId, action: 'send', acknowledged: true, code: 'DESKTOP_MESSAGE_CONFIRMED',
      control: { ...profile.control, lastAction: { requestId: item.body.requestId, action: 'send', state: 'confirmed', code: 'DESKTOP_MESSAGE_CONFIRMED' } } }; },
    setHistory(value) { history = value; }
  };
}

test('a matching busy-send HTTP confirmation survives an unrelated newer SSE state and preserves the next draft', async () => {
  const env = await busyCodexReceiptHarness(), first = await env.submit('第一条补充');
  env.state(env.busy); await flush();
  env.ids.prompt.value = '下一条还没发送'; env.ids.prompt.emit('input');
  first.resolve(response(env.confirmed(first))); await flush();
  assert.equal(env.ids.send.disabled, false); assert.equal(env.ids.prompt.disabled, false); assert.equal(env.ids.prompt.value, '下一条还没发送');
  assert.match(env.ids['pal-control-state'].textContent, /已确认收到/); assert.equal(env.pending.length, 1, 'confirmation never automatically sends the next draft');
  env.ids.composer.emit('submit'); env.ids.composer.emit('submit'); await flush();
  assert.equal(env.pending.length, 2); assert.equal(env.pending[1].body.text, '下一条还没发送'); assert.notEqual(env.pending[1].body.requestId, first.body.requestId);
  assert.equal(env.calls.some(call => call.url.endsWith('/stop')), false); await env.emit('pagehide');
});

test('a confirmed busy-send receipt refreshes its stale pending state by GET before reopening send', async () => {
  const env = await busyCodexReceiptHarness(), first = await env.submit('等待确认的补充'), read = deferred();
  env.state({ ...env.busy, capabilities: { read: true, write: false, steer: false, stop: false },
    control: { ...env.profile.control, state: 'pending', lastAction: { requestId: first.body.requestId, action: 'send', state: 'queued', code: 'DESKTOP_MESSAGE_QUEUED' } } });
  env.setHistory(() => read.promise); const before = env.calls.length;
  first.resolve(response(env.confirmed(first))); await flush();
  assert.equal(env.ids.send.disabled, true); assert.equal(env.ids.prompt.value, '');
  assert.equal(env.calls.slice(before).filter(call => call.url.includes('/events?')).length, 1);
  read.resolve(response({ ...env.confirmed(first), events: [], cursor: 0 })); await flush();
  assert.equal(env.ids.send.disabled, true, 'fresh history still requires its new live stream');
  env.streams.at(-1).onopen(); assert.equal(env.ids.send.disabled, false);
  assert.equal(env.pending.length, 1); assert.equal(env.calls.some(call => /\/(stop|acknowledge)$/.test(call.url)), false); await env.emit('pagehide');
});

test('an old matching send confirmation cannot clear a newer different-request unknown state', async () => {
  const env = await busyCodexReceiptHarness(), first = await env.submit('原补充');
  env.ids.prompt.value = '后来编辑的草稿'; env.ids.prompt.emit('input');
  env.state({ ...env.busy, capabilities: { read: true, write: false, steer: false, stop: false },
    control: { ...env.profile.control, state: 'unknown', lastAction: { requestId: 'other-controller-request', action: 'send', state: 'unknown', code: 'CONTROL_OUTCOME_UNKNOWN' } } });
  first.resolve(response(env.confirmed(first))); await flush();
  assert.equal(env.ids.send.disabled, true); assert.equal(env.ids.prompt.value, '后来编辑的草稿');
  assert.match(env.ids['pal-control-state'].textContent, /未知|核对/);
  assert.equal(env.pending.length, 1); assert.equal(env.calls.some(call => /\/(stop|acknowledge)$/.test(call.url)), false); await env.emit('pagehide');
});

test('a queued busy-send HTTP reply cannot borrow another request confirmation or a different action', async () => {
  for (const patch of [{ requestId: 'other-request' }, { action: 'stop' }]) {
    const env = await busyCodexReceiptHarness(), first = await env.submit('不能借用别人的确认');
    env.state(env.busy);
    const result = env.confirmed(first); result.acknowledged = false; result.code = 'DESKTOP_MESSAGE_QUEUED';
    result.control.lastAction = { ...result.control.lastAction, ...patch };
    first.resolve(response(result)); await flush();
    assert.equal(env.ids.send.disabled, true); assert.equal(env.ids.prompt.value, '不能借用别人的确认');
    assert.equal(env.pending.length, 1); await env.emit('pagehide');
  }
});

test('late exact Codex confirmation settles a timeout unknown while keeping a subsequently edited busy draft', async () => {
  const env = await busyCodexReceiptHarness(), first = await env.submit('长任务中的补充');
  const queued = { ...env.confirmed(first), acknowledged: false, code: 'DESKTOP_MESSAGE_QUEUED', capabilities: { read: true, write: false, steer: false, stop: false },
    control: { ...env.profile.control, state: 'pending', lastAction: { requestId: first.body.requestId, action: 'send', state: 'queued', code: 'DESKTOP_MESSAGE_QUEUED' } } };
  first.resolve(response(queued, 202)); await flush();
  assert.match(env.ids['pal-control-state'].textContent, /已受理.*请勿重复发送/);
  env.ids.prompt.value = '仍在编辑的下一条'; env.ids.prompt.emit('input');
  env.state({ ...queued, control: { ...queued.control, state: 'unknown', lastAction: { ...queued.control.lastAction, state: 'unknown', code: 'CONFIRMATION_TIMEOUT' } } });
  assert.equal(env.ids.send.disabled, true); assert.match(env.ids['pal-control-state'].textContent, /正在核对.*请勿重复发送/);
  env.state(env.confirmed(first)); await flush();
  assert.equal(env.ids.prompt.value, '仍在编辑的下一条'); assert.equal(env.ids.send.disabled, false); assert.equal(env.ids.prompt.disabled, false);
  assert.equal(env.pending.length, 1); assert.equal(env.calls.some(call => /\/(stop|acknowledge)$/.test(call.url)), false);
  await env.emit('pagehide');
});

for (const [error, status] of [
  [{ code: 'CODEX_SEND_NOT_SUBMITTED', uncertain: false }, 409],
  [{ code: 'CODEX_CONTROL_TIMEOUT', submitted: false }, 503],
  [{ code: 'CODEX_STATE_UNKNOWN', submitted: false }, 409]
]) test('a proven Codex pre-dispatch rejection ' + error.code + ' keeps the draft until a new explicit send', async () => {
  const env = await busyCodexReceiptHarness(), first = await env.submit('尚未发出的补充');
  first.resolve(response({ error: { ...error, message: '本条未发送，草稿已保留，请重新发送。' } }, status)); await flush();
  assert.equal(env.ids.prompt.value, '尚未发出的补充'); assert.equal(env.pending.length, 1);
  assert.equal(env.ids.send.disabled, true); env.streams.at(-1).onopen(); assert.equal(env.ids.send.disabled, false);
  assert.equal(env.pending.length, 1, 'read recovery never replays the rejected POST');
  env.ids.composer.emit('submit'); env.ids.composer.emit('submit'); await flush();
  assert.equal(env.pending.length, 2); assert.notEqual(env.pending[1].body.requestId, first.body.requestId);
  assert.equal(env.calls.some(call => /\/(stop|acknowledge)$/.test(call.url)), false); await env.emit('pagehide');
});
test('a desktop stop timeout before the click can be explicitly retried after a fresh mobile state', async () => {
  const env = await busyCodexReceiptHarness('stop');
  env.ids.stop.emit('click'); await flush();
  assert.equal(env.pending.length, 1);
  env.pending[0].resolve(response({ error: { code: 'UI_STOP_TIMEOUT', submitted: false, message: '本次停止尚未执行。' } }, 409));
  await flush(); env.streams.at(-1).onopen();
  assert.equal(env.pending.length, 1);
  assert.equal(env.ids.stop.disabled, false);
  env.ids.stop.emit('click'); env.ids.stop.emit('click'); await flush();
  assert.equal(env.pending.length, 2);
  assert.notEqual(env.pending[1].body.requestId, env.pending[0].body.requestId);
  assert.ok(!env.calls.some(call=>call.url.endsWith('/acknowledge')));
  await env.emit('pagehide');
});
test('Codex account usage is read-only and missing limits remain unavailable', async () => {
  const env = harness(url => response(url === '/api/bootstrap' ? bootstrap('A') : { instanceId: 'A', source: 'codex-account', available: true, checkedAt: 1000,
    windows: [{ id: 'week', groupLabel: 'Codex', label: '每周', usedPercent: 20, remainingPercent: 80, resetsAt: 2000000 }, { id: 'missing', usedPercent: null, remainingPercent: null, resetsAt: null }] }));
  const client = new env.Client(); await client.bootstrap(); const result = await client.codexUsage();
  assert.equal(result.windows[0].remainingPercent, 80); assert.equal(result.windows[0].resetsAt, 2000000);
  assert.equal(result.windows[1].remainingPercent, null); assert.equal(result.windows[1].resetsAt, null); assert.equal(env.calls.some(call => call.options.method === 'POST'), false);
});
test('effort continuation accepts only the exact original pending request without resending the command', async () => {
  const profile = claudeConsoleProfile('pal-cli-lab');
  profile.control = { ...profile.control, state: 'unknown', effort: { requestId: 'original-effort', requestedLevel: 'max', confirmationRequired: true } };
  profile.capabilities = { ...profile.capabilities, command: false, confirmEffort: true };
  const env = harness((url, options) => response(url === '/api/bootstrap' ? { ...bootstrap('A'), profiles: [profile] } : { ...profile, instanceId: 'A', requestId: JSON.parse(options.body).requestId, action: 'confirm-effort', applied: true }));
  const client = new env.Client(); await client.bootstrap();
  assert.throws(() => client.action('pal-cli-lab', 'confirm-effort', { requestId: 'continuation-one', effortRequestId: 'wrong' }));
  await client.action('pal-cli-lab', 'confirm-effort', { requestId: 'continuation-one', effortRequestId: 'original-effort' });
  const posts = env.calls.filter(call => call.options.method === 'POST'); assert.equal(posts.length, 1); assert.ok(posts[0].url.endsWith('/confirm-effort'));
  assert.deepEqual(Object.keys(JSON.parse(posts[0].options.body)).sort(), ['effortRequestId', 'requestId']);
});
test('Claude Enter sends once, IME confirmation does not send, and mobile beforeinput is supported', async () => {
  const env = await claudeDirectUiHarness(); env.draft('中文输入法选字');
  env.ids.prompt.emit('compositionstart'); env.ids.prompt.emit('keydown', { key: 'Enter', isComposing: true }); env.ids.prompt.emit('compositionend'); await flush();
  assert.equal(env.calls.filter(call => call.options.method === 'POST').length, 0);
  env.ids.prompt.emit('keydown', { key: 'Enter' }); env.ids.prompt.emit('beforeinput', { inputType: 'insertLineBreak' }); await flush();
  const posts = env.calls.filter(call => call.options.method === 'POST'); assert.equal(posts.length, 1); assert.equal(JSON.parse(posts[0].options.body).text, '中文输入法选字');
  const mobile = await claudeDirectUiHarness(); mobile.draft('手机键盘发送'); mobile.ids.prompt.emit('beforeinput', { inputType: 'insertParagraph' }); await flush();
  assert.equal(mobile.calls.filter(call => call.options.method === 'POST').length, 1);
});
test('Claude effort max uses the local command and waits for actual confirmation', async () => {
  const env = await claudeDirectUiHarness(); env.ids['claude-effort-open'].emit('click');
  assert.equal(env.ids['claude-effort-dialog'].open, true); assert.equal(env.ids['claude-effort-level'].value, 'max');
  assert.equal(env.calls.filter(call => call.options.method === 'POST').length, 0);
  env.ids['claude-effort-form'].emit('submit'); await flush();
  const posts = env.calls.filter(call => call.options.method === 'POST'); assert.equal(posts.length, 1); assert.ok(posts[0].url.endsWith('/command'));
  assert.equal(JSON.parse(posts[0].options.body).command, 'effort'); assert.equal(JSON.parse(posts[0].options.body).level, 'max');
  assert.match(env.ids['claude-effort-status'].textContent, /已设置为 max/);
});
test('a typed /effort for another level never confirms the pending one, and the dialog closes when the window changes', async () => {
  const states = new Map(['pal-cli-lab', 'pal-cli-lab--ffffffffffffffffffffffff'].map((id) => [id, claudeConsoleProfile(id)]));
  const waiting = states.get('pal-cli-lab');
  states.set('pal-cli-lab', { ...waiting, control: { ...waiting.control, effort: { requestId: 'pending-effort', requestedLevel: 'max', level: null, confirmed: false, confirmationRequired: true } },
    capabilities: { ...waiting.capabilities, command: false, confirmEffort: true } });
  const env = await claudeDirectUiHarness({ states }); await env.select('pal-cli-lab');
  env.draft('/effort high'); env.ids.composer.emit('submit'); await flush();
  assert.equal(env.ids['claude-effort-dialog'].open, true);
  assert.equal(env.postCalls().length, 0, 'nothing confirms max in place of high');
  assert.match(env.ids['claude-effort-status'].textContent, /等待确认 \/effort max.*未改成 high/);
  assert.equal(env.ids.prompt.value, '/effort high', 'the typed command stays');
  await env.select('pal-cli-lab--ffffffffffffffffffffffff');
  assert.equal(env.ids['claude-effort-dialog'].open, false);
  env.ids['claude-effort-form'].emit('submit'); await flush();
  assert.equal(env.postCalls().length, 0);
});
test('closing a confirmed Claude usage window closes the native panel and restores input', async () => {
  const env = await claudeDirectUiHarness(); env.ids['claude-usage-open'].emit('click'); await flush();
  env.ids['claude-usage-close'].emit('click'); await flush();
  assert.equal(env.ids['claude-usage-dialog'].open, false); assert.equal(env.ids.send.disabled, false);
  assert.equal(env.calls.filter(call => call.options.method === 'POST' && call.url.endsWith('/close-panel')).length, 1);
});

test('requires loopback HTTP or verified remote HTTPS and never requests protected real profiles', async () => {
  const env = harness(() => response(bootstrap('A')));
  const client = new env.Client();
  await client.bootstrap();
  for (const id of ['claude-spare', 'pal-cli-lab', '../claude-spare']) {
    assert.throws(() => client.action(id, 'messages', {}));
  }
  assert.equal(env.calls.length, 1);
  env.context.location.protocol = 'file:';
  assert.throws(() => new env.Client());
  env.context.location.protocol = 'https:';
  env.context.location.hostname = 'example.com';
  const remote = new env.Client();
  assert.throws(() => remote.action('lab-claude', 'messages', {}));
  await assert.rejects(remote.history('lab-claude', 0));
  assert.throws(() => remote.stream('lab-claude', 0, {}));
  env.context.location.protocol = 'http:';
  assert.throws(() => new env.Client());
});

test('rotates CSRF before returning a history result from a new server instance', async () => {
  let instance = 'A';
  const env = harness((url) => url === '/api/bootstrap' ? response(bootstrap(instance)) :
    url.includes('/events?') ? response({ instanceId: instance, cursor: 150, events: [], status: 'ready' }) : response({ status: 'running' }, 202));
  const client = new env.Client();
  await client.bootstrap();
  instance = 'B';
  const history = await client.history('lab-claude', 20);
  assert.equal(history.instanceId, 'B');
  assert.equal(client.instanceId, 'B');
  await client.action('lab-claude', 'messages', { text: '中文', requestId: 'new-request' }, 'B');
  const sent = env.calls.at(-1);
  assert.equal(sent.url, '/api/profiles/lab-claude/messages');
  assert.equal(sent.options.headers['X-AImix-CSRF'], 'csrf-B');
  assert.equal(sent.options.credentials, 'same-origin');
  assert.equal(sent.options.redirect, 'error');
  assert.equal(env.calls.filter((call) => call.url === '/api/bootstrap').length, 2);
  const count = env.calls.length;
  assert.throws(() => client.action('lab-claude', 'messages', { requestId: 'old-request' }, 'A'), (error) => error.instanceChanged);
  assert.equal(env.calls.length, count);
});

test('a delayed history response cannot roll CSRF or instance identity back', async () => {
  let historyCount = 0;
  const env = harness((url) => url === '/api/bootstrap' ? response(bootstrap('B')) :
    response({ instanceId: ++historyCount === 1 ? 'A' : 'B', cursor: 2, events: [], status: 'ready' }));
  const client = new env.Client();
  await client.bootstrap();
  const history = await client.history('lab-codex', 1);
  assert.equal(history.instanceId, 'B');
  assert.equal(client.csrfToken, 'csrf-B');
  assert.equal(historyCount, 2);
});

test('403 refreshes restart credentials without replaying a POST', async () => {
  let instance = 'A';
  const env = harness((url) => url === '/api/bootstrap' ? response(bootstrap(instance)) :
    response({ error: { code: 'CSRF', message: 'CSRF 已变化' } }, 403));
  const client = new env.Client();
  await client.bootstrap();
  instance = 'B';
  await assert.rejects(client.action('lab-claude', 'messages', { text: 'one', requestId: 'one' }), (error) => error.instanceChanged);
  assert.equal(client.csrfToken, 'csrf-B');
  assert.equal(env.calls.filter((call) => call.options.method === 'POST').length, 1);
});

test('network and server failures are unknown outcomes; explicit rejection is not', async () => {
  let failure = 'network';
  const env = harness((url) => {
    if (url === '/api/bootstrap') return response(bootstrap('A'));
    if (failure === 'network') throw new Error('connection dropped');
    if (failure === 'invalid-json') return { status: 500, ok: false, json: async () => { throw new Error('invalid JSON'); } };
    return response({ error: { code: 'VALIDATION', message: '文本不能为空' } }, 400);
  });
  const client = new env.Client();
  await client.bootstrap();
  await assert.rejects(client.action('lab-claude', 'messages', {}), (error) => error.uncertain);
  failure = 'invalid-json';
  await assert.rejects(client.action('lab-claude', 'messages', {}), (error) => error.uncertain);
  failure = 'rejected';
  await assert.rejects(client.action('lab-claude', 'messages', {}), (error) => !error.uncertain && error.message === '文本不能为空');
  assert.equal(env.calls.filter((call) => call.options.method === 'POST').length, 3);
});

test('a late POST completion from the old instance cannot confirm a new experiment', async () => {
  let instance = 'A';
  const held = deferred();
  const env = harness((url) => url === '/api/bootstrap' ? response(bootstrap(instance)) : held.promise);
  const client = new env.Client();
  await client.bootstrap();
  const sending = client.action('lab-claude', 'messages', { text: 'old', requestId: 'old' });
  instance = 'B';
  await client.bootstrap();
  held.resolve(response({ status: 'running' }, 202));
  await assert.rejects(sending, (error) => error.instanceChanged && error.uncertain);
});

test('SSE preserves the cursor, closes on errors, and suppresses old-instance events', async () => {
  let instance = 'A';
  const env = harness(() => response(bootstrap(instance)));
  const client = new env.Client();
  await client.bootstrap();
  const seen = [];
  let resets = 0;
  let errors = 0;
  const stream = client.stream('lab-codex', 12, { transcript: (event) => seen.push(event), reset: () => resets++, error: () => errors++ });
  assert.equal(stream.url, '/api/profiles/lab-codex/stream?after=12');
  stream.dispatch('transcript', { seq: 13, sourceId: 'lab-codex', text: 'first' });
  assert.equal(seen.length, 1);
  instance = 'B';
  await client.bootstrap();
  stream.dispatch('transcript', { seq: 14, sourceId: 'lab-codex', text: 'old server' });
  assert.equal(seen.length, 1);
  assert.equal(stream.closed, true);
  assert.equal(resets, 1);
  const next = client.stream('lab-codex', 0, { error: () => errors++ });
  next.onerror();
  assert.equal(next.closed, true);
  assert.equal(errors, 1);
});

function mockDocument() {
  const elements = [];
  class Element {
    constructor() { this.children = []; this.listeners = {}; this.dataset = {}; this.attributes = {}; this.className = ''; this.value = ''; this.hidden = false; this.disabled = false; this.scrollTop = 0; this.clientHeight = 400; this.style = { setProperty() {} }; elements.push(this); }
    set textContent(value) { this.text = String(value); this.children = []; }
    get textContent() { return (this.text || '') + this.children.map((child) => child.textContent).join(''); }
    set innerHTML(value) { throw new Error('Unsafe HTML insertion: ' + value); }
    get scrollHeight() { return this.children.length * 100; }
    get classList() { return { toggle: (name, on) => { const names = new Set(this.className.split(' ').filter(Boolean)); on ? names.add(name) : names.delete(name); this.className = [...names].join(' '); } }; }
    append(...nodes) { for (const node of nodes) { if (node.fragment) this.append(...node.children); else { node.parent = this; this.children.push(node); } } }
    replaceChildren(...nodes) { this.text = ''; this.children = []; this.append(...nodes); }
    before(node) { if (this.parent) { node.parent = this.parent; this.parent.children.splice(this.parent.children.indexOf(this), 0, node); } }
    remove() { if (this.parent) this.parent.children = this.parent.children.filter((node) => node !== this); }
    addEventListener(type, callback) { (this.listeners[type] ||= []).push(callback); }
    emit(type, extra = {}) { for (const callback of this.listeners[type] || []) callback({ preventDefault() {}, ...extra }); }
    dispatchEvent(event) { this.emit(event.type, { target: this }); return true; }
    setAttribute(key, value) { this.attributes[key] = value; }
    removeAttribute(key) { delete this.attributes[key]; }
    showModal() { this.open = true; }
    close() { this.open = false; }
    querySelector(selector) { return this.children.find((node) => node.className.split(' ').includes(selector.slice(1))) || null; }
    querySelectorAll(selector) {
      const matches = node => selector === '[data-profile]' ? typeof node.dataset.profile === 'string' : selector === '[data-sidebar-key]' ? typeof node.dataset.sidebarKey === 'string' : node.className.split(' ').includes(selector.slice(1));
      return this.children.flatMap(node => [...(matches(node) ? [node] : []), ...node.querySelectorAll(selector)]);
    }
    focus() {}
  }
  const ids = {};
  for (const id of ['transfer-open', 'transfer-progress-open', 'transfer-dialog', 'transfer-close', 'transfer-status', 'transfer-form', 'transfer-source', 'transfer-path', 'transfer-detected', 'transfer-targets',
    'transfer-workspace-row', 'transfer-workspace', 'transfer-workspace-note',
    'transfer-effort-row', 'transfer-effort', 'transfer-keep-row', 'transfer-keep', 'transfer-source-note', 'transfer-trust-row', 'transfer-trust', 'transfer-note', 'transfer-blocked-open', 'transfer-preview', 'transfer-submit', 'transfer-preview-text',
    'transfer-progress', 'transfer-route', 'transfer-steps', 'transfer-result-note', 'transfer-summary-path', 'transfer-refresh', 'transfer-target-open', 'transfer-copy', 'transfer-retry', 'transfer-acknowledge', 'transfer-message-details', 'transfer-message']) {
    const element = new Element(); element.id = id; ids[id] = element;
  }
  ids['codex-create-permission'] = new Element(); ids['codex-create-permission'].id = 'codex-create-permission';
  for (const id of ['claude-context-open', 'claude-context-dialog', 'claude-context-close', 'claude-context-account', 'claude-context-status', 'claude-context-values', 'claude-context-captured', 'claude-context-refresh', 'claude-context-compact', 'claude-context-note', 'codex-usage-open', 'codex-usage-dialog', 'codex-usage-close', 'codex-usage-refresh', 'codex-usage-status', 'codex-usage-windows', 'codex-usage-captured', 'question-dismiss', 'question-reopen']) { const element = new Element(); element.id = id; ids[id] = element; }
  for (const id of ['claude-effort-open', 'claude-effort-dialog', 'claude-effort-level', 'claude-effort-status', 'claude-effort-submit', 'claude-effort-form', 'claude-effort-close', 'question-panel', 'question-status', 'question-form', 'question-fields', 'question-submit', 'question-refresh']) { const element = new Element(); element.id = id; ids[id] = element; }
  for (const id of ['toast', 'task-state', 'composer', 'prompt', 'send', 'stop', 'replay', 'clear-demo', 'conversation', 'session-title', 'session-overline', 'target-label', 'window-preview', 'font-toggle', 'pal-control-toggle', 'pal-control-renew', 'pal-control-release', 'pal-control-state', 'pal-control-confirm', 'pal-input-ready', 'pal-exclusive-ready', 'pal-control-enable', 'pal-control-cancel', 'gateway-device', 'gateway-device-label', 'gateway-logout', 'gateway-exit-note', 'gateway-auth-status', 'gateway-check']) { const element = new Element(); element.id = id; ids[id] = element; }
  for (const id of ['pal-control-title', 'pal-control-description', 'pal-input-ready-row', 'pal-exclusive-ready-row', 'codex-directory-actions', 'codex-conversations-open', 'codex-new-open', 'codex-directory-dialog', 'codex-directory-close', 'codex-directory-status', 'codex-catalog-refresh', 'codex-catalog-older', 'codex-conversation-list', 'codex-create-section', 'codex-create-form', 'codex-create-title', 'codex-create-project', 'codex-create-prompt', 'codex-create-submit', 'codex-create-reset']) { const element = new Element(); element.id = id; ids[id] = element; }
  for (const id of ['claude-usage-open', 'claude-usage-dialog', 'claude-usage-title', 'claude-usage-account', 'claude-usage-close', 'claude-usage-status', 'claude-usage-windows', 'claude-usage-captured', 'claude-usage-details', 'claude-usage-text', 'claude-usage-refresh', 'claude-usage-recover', 'claude-usage-return', 'claude-projects-open', 'claude-projects-dialog', 'claude-projects-title', 'claude-projects-account', 'claude-projects-close', 'claude-projects-note', 'claude-project-search', 'claude-projects-refresh', 'claude-projects-status', 'claude-project-list', 'claude-project-preview-form', 'claude-project-path', 'claude-project-preview-submit']) { const element = new Element(); element.id = id; ids[id] = element; }
  for (const id of ['claude-start-dialog', 'claude-start-title', 'claude-start-close', 'claude-start-form', 'claude-start-name', 'claude-start-prefix', 'claude-start-preview', 'claude-start-default', 'claude-start-default-path', 'claude-start-submit', 'claude-start-status']) { const element = new Element(); element.id = id; ids[id] = element; }
  for (const id of ['claude-start-existing-form', 'claude-start-folder', 'claude-start-existing-submit', 'claude-start-manual']) {
    const element = new Element(); element.id = id; ids[id] = element;
  }
  for (const id of ['claude-window-close-open', 'claude-window-close-dialog', 'claude-window-close-title', 'claude-window-close-target', 'claude-window-close-status', 'claude-window-close-submit', 'claude-window-close-cancel', 'claude-window-close-x']) { const element = new Element(); element.id = id; ids[id] = element; }
  for (const id of ['workspace-list-refresh', 'workspace-list-status']) { const element = new Element(); element.id = id; ids[id] = element; }
  for (const id of ['workspace-tools', 'system-status-open', 'quota-overview-open', 'system-status-dialog', 'system-status-summary', 'system-status-list', 'system-status-checked', 'system-status-refresh', 'system-status-close',
    'quota-overview-dialog', 'quota-overview-status', 'quota-overview-list', 'quota-overview-refresh', 'quota-overview-close', 'project-changes-open', 'project-changes-dialog', 'project-changes-project',
    'project-changes-status', 'project-changes-files', 'project-changes-diff-details', 'project-changes-diff', 'project-changes-refresh', 'project-changes-close',
    'attach-file', 'attach-input']) { const element = new Element(); element.id = id; ids[id] = element; }
  for (const id of ['claude-resume-open', 'claude-resume-here', 'claude-resume-dialog', 'claude-resume-account', 'claude-resume-title', 'claude-resume-close', 'claude-resume-status', 'claude-resume-list', 'claude-resume-note', 'claude-resume-refresh']) { const element = new Element(); element.id = id; ids[id] = element; }
  const selectors = {};
  for (const selector of ['.demo-pill', '.count', '.sidebar-intro', '.sidebar-foot', '.sample-label', '.profiles', 'label[for="prompt"]', '.composer-footnote', '.window-note', '.reserved-profile', '.reserved-profile strong']) selectors[selector] = new Element();
  new Element().append(ids.replay, ids['clear-demo'], ids['task-state']);
  new Element().append(ids.composer);
  const views = ['text', 'window'].map((view) => { const element = new Element(); element.dataset.view = view; return element; });
  const document = {
    documentElement: new Element(), getElementById: (id) => ids[id] || elements.find((node) => node.id === id),
    createElement: () => new Element(), createDocumentFragment: () => { const fragment = new Element(); fragment.fragment = true; return fragment; },
    querySelector: (selector) => selectors[selector], querySelectorAll: (selector) => selector === '[data-profile]' ? selectors['.profiles'].querySelectorAll(selector) : selector === '[data-view]' ? views : []
  };
  return { document, ids };
}

async function timelineScrollUiHarness({ withScrollController = false } = {}) {
  const dom = mockDocument();
  const conversation = dom.ids.conversation;
  // Real DOM scrollTop is clamped. Keep this focused fixture realistic without
  // changing the older mock's geometry contract for unrelated control tests.
  let scrollTop = 0;
  Object.defineProperty(conversation, 'scrollTop', {
    get: () => scrollTop,
    set: value => { scrollTop = Math.max(0, Math.min(value, Math.max(0, conversation.scrollHeight - conversation.clientHeight))); }
  });
  const events = Array.from({ length: 12 }, (_, index) => ({ seq: index + 1, sourceId: 'lab-claude', role: 'assistant', text: 'Synthetic history ' + (index + 1) }));
  let heldHistory = null;
  const env = harness(url => {
    if (url === '/api/bootstrap') return response({ ...bootstrap('A'), profiles: [{ id: 'lab-claude', label: '滚动测试程序', provider: 'claude', kind: 'fixture', status: 'ready' }] });
    assert.match(url, /^\/api\/profiles\/lab-claude\/events\?after=\d+$/);
    if (heldHistory) return heldHistory.promise;
    return response({ instanceId: 'A', cursor: events.at(-1).seq, status: 'ready', events });
  }, { document: dom.document, window: { addEventListener() {} }, setTimeout: () => 1, clearTimeout() {} });
  vm.runInContext(appSource, env.context);
  await flush();
  assert.ok(env.streams.at(-1), 'the synthetic history must finish before exercising scrolling');
  env.streams.at(-1).onopen();
  let following = true;
  if (withScrollController) conversation.aimixScroll = { isFollowing: () => following };
  return {
    env, dom, conversation,
    setFollowing(value) { following = value; },
    emit(seq) { env.streams.at(-1).dispatch('transcript', { seq, sourceId: 'lab-claude', role: 'assistant', text: 'Synthetic update ' + seq }); },
    holdNextHistory() { heldHistory = deferred(); return heldHistory; }
  };
}

test('timeline SSE preserves a shallow 12px move away from the bottom without the shell', async () => {
  const { env, conversation, emit } = await timelineScrollUiHarness();
  const readingTop = conversation.scrollTop - 12;
  conversation.scrollTop = readingTop;
  emit(13);
  assert.match(conversation.textContent, /Synthetic update 13/);
  assert.equal(conversation.scrollTop, readingTop);
  assert.equal(env.calls.some(call => call.options.method === 'POST'), false);
});

test('timeline SSE respects explicit paused following even within the old 100px bottom zone', async () => {
  for (const distance of [0, 12]) {
    const { conversation, setFollowing, emit } = await timelineScrollUiHarness({ withScrollController: true });
    conversation.scrollTop -= distance;
    const readingTop = conversation.scrollTop;
    setFollowing(false); // A touch may begin before its first native scroll event.
    emit(13);
    assert.equal(conversation.scrollTop, readingTop, 'incoming records must not override paused reading intent');
  }
});

test('timeline pending history rechecks reading intent after the user leaves the bottom', async () => {
  const { env, dom, conversation, setFollowing, holdNextHistory } = await timelineScrollUiHarness({ withScrollController: true });
  const held = holdNextHistory();
  dom.ids.replay.emit('click');
  await flush();
  assert.match(env.calls.at(-1).url, /events\?after=12$/);
  conversation.scrollTop -= 12;
  const readingTop = conversation.scrollTop;
  setFollowing(false);
  held.resolve(response({ instanceId: 'A', cursor: 13, status: 'ready', events: [{ seq: 13, sourceId: 'lab-claude', role: 'assistant', text: 'Delayed synthetic history' }] }));
  await flush();
  assert.match(conversation.textContent, /Delayed synthetic history/);
  assert.equal(conversation.scrollTop, readingTop);
  assert.equal(env.calls.some(call => call.options.method === 'POST'), false);
});

test('timeline explicit latest selection resumes following subsequent records', async () => {
  const { conversation, setFollowing, emit } = await timelineScrollUiHarness({ withScrollController: true });
  conversation.scrollTop -= 12;
  setFollowing(false);
  emit(13);
  conversation.aimixTimeline.showLatest();
  setFollowing(true); // Mirrors the shell's explicit moveToLatest action.
  assert.equal(conversation.scrollTop, conversation.scrollHeight - conversation.clientHeight);
  emit(14);
  assert.match(conversation.textContent, /Synthetic update 14/);
  assert.equal(conversation.scrollTop, conversation.scrollHeight - conversation.clientHeight);
});

test('UI restart replaces even higher-sequence logs and retires old pending requests', async () => {
  const dom = mockDocument();
  let instance = 'A';
  let requestNumber = 0;
  let rejectPost = true;
  const env = harness((url, options) => {
    if (url === '/api/bootstrap') return response({ ...bootstrap(instance), profiles: [{ id: 'lab-claude', label: '实验', kind: 'fixture', provider: 'claude', status: 'ready' }] });
    if (options.method === 'POST') {
      if (rejectPost) throw new Error('unknown result');
      return response({ status: 'running' }, 202);
    }
    const seq = instance === 'A' ? 1 : 100;
    const after = Number(new URL(url, 'http://127.0.0.1').searchParams.get('after'));
    return response({ instanceId: instance, events: seq > after ? [{ seq, sourceId: 'lab-claude', role: 'assistant', text: instance === 'A' ? 'OLD LOG' : 'NEW LOG' }] : [], cursor: seq, status: 'ready' });
  }, {
    document: dom.document, window: { addEventListener() {} }, crypto: { randomUUID: () => 'request-' + (++requestNumber) },
    setTimeout: () => 1, clearTimeout() {}
  });
  vm.runInContext(appSource, env.context);
  await flush();
  env.streams.at(-1).onopen();
  assert.match(dom.ids.conversation.textContent, /OLD LOG/);
  dom.ids.prompt.value = '保留这段文字';
  dom.ids.prompt.emit('input');
  dom.ids.composer.emit('submit');
  await flush();
  const firstId = JSON.parse(env.calls.find((call) => call.options.method === 'POST').options.body).requestId;
  assert.equal(dom.document.getElementById('retry-send').hidden, false);
  const oldStream = env.streams.at(-1);
  instance = 'B';
  dom.ids.replay.emit('click');
  await flush();
  env.streams.at(-1).onopen();
  assert.doesNotMatch(dom.ids.conversation.textContent, /OLD LOG/);
  assert.match(dom.ids.conversation.textContent, /NEW LOG/);
  assert.equal(dom.ids.prompt.value, '保留这段文字');
  assert.equal(dom.document.getElementById('retry-send').hidden, true);
  assert.match(dom.document.getElementById('connection-notice').textContent, /本地服务重启，本轮实验已更新/);
  assert.match(dom.document.getElementById('connection-notice').textContent, /旧请求结果未知/);
  assert.ok(env.calls.slice(-2).some((call) => call.url.endsWith('/events?after=0')));
  oldStream.dispatch('transcript', { seq: 1000, sourceId: 'lab-claude', role: 'assistant', text: 'STALE EVENT' });
  assert.doesNotMatch(dom.ids.conversation.textContent, /STALE EVENT/);
  dom.document.getElementById('retry-send').emit('click');
  await flush();
  assert.equal(env.calls.filter((call) => call.options.method === 'POST').length, 1);
  rejectPost = false;
  dom.ids.composer.emit('submit');
  await flush();
  const posts = env.calls.filter((call) => call.options.method === 'POST');
  assert.equal(posts.length, 2);
  assert.notEqual(JSON.parse(posts[1].options.body).requestId, firstId);
  assert.equal(posts[1].options.headers['X-AImix-CSRF'], 'csrf-B');
  assert.equal(dom.ids.prompt.value, '');
});

test('explicitly bound Pal and Codex can read history/SSE but cannot perform any POST', async () => {
  const profiles = [readOnlyProfile('pal-cli-lab'), readOnlyProfile('codex-local'),
    { ...readOnlyProfile('claude-spare'), kind: 'fixture', capabilities: { read: true, write: true } }];
  const env = harness((url) => url === '/api/bootstrap' ? response({ ...bootstrap('A'), profiles }) :
    response({ instanceId: 'A', cursor: 0, events: [], status: 'read-only' }));
  const client = new env.Client();
  await client.bootstrap();
  for (const id of ['pal-cli-lab', 'codex-local']) {
    await client.history(id, 0);
    const stream = client.stream(id, 0, {});
    assert.equal(stream.url, '/api/profiles/' + id + '/stream?after=0');
    for (const action of ['messages', 'stop', 'disconnect', 'connect', 'renew']) assert.throws(() => client.action(id, action));
  }
  const calls = env.calls.length;
  await assert.rejects(client.history('claude-spare', 0));
  assert.throws(() => client.stream('claude-spare', 0, {}));
  assert.throws(() => client.action('claude-spare', 'messages'));
  assert.equal(env.calls.length, calls);
  assert.equal(env.calls.some((call) => call.options.method === 'POST'), false);
  await client.action('lab-claude', 'messages', { text: 'fixture', requestId: 'fixture' });
  assert.equal(env.calls.at(-1).options.method, 'POST');
});

test('unbound, absent or incorrectly advertised real capabilities do not enable reads', async () => {
  let profiles = [];
  const env = harness(() => response({ ...bootstrap('A'), profiles }));
  const client = new env.Client();
  for (const entry of [null, { status: 'unbound' }, { capabilities: { read: false, write: false } }, { capabilities: { read: true, write: true } }]) {
    profiles = entry ? [{ ...readOnlyProfile('pal-cli-lab'), ...entry }] : [];
    await client.bootstrap();
    const count = env.calls.length;
    await assert.rejects(client.history('pal-cli-lab', 0));
    assert.throws(() => client.stream('pal-cli-lab', 0, {}));
    assert.equal(env.calls.length, count);
  }
  profiles = [{ ...readOnlyProfile('lab-claude'), capabilities: { read: true, write: true } }];
  await client.bootstrap();
  assert.throws(() => client.action('lab-claude', 'messages'));
});

test('capability revocation closes an existing Pal stream without delivering more text', async () => {
  let profiles = [readOnlyProfile('pal-cli-lab')];
  const env = harness(() => response({ ...bootstrap('A'), profiles }));
  const client = new env.Client();
  await client.bootstrap();
  let received = 0;
  const stream = client.stream('pal-cli-lab', 0, { transcript: () => received++ });
  profiles = [{ ...readOnlyProfile('pal-cli-lab'), status: 'unbound' }];
  await client.bootstrap();
  stream.dispatch('transcript', { seq: 1, sourceId: 'pal-cli-lab', text: 'revoked' });
  assert.equal(received, 0);
  assert.equal(stream.closed, true);
});

test('UI defaults to real Codex, allows read-only Pal, blocks 备用号 and rejects mixed sources', async () => {
  const dom = mockDocument();
  const fixture = { id: 'lab-claude', label: 'Claude 测试程序', provider: 'claude', kind: 'fixture', status: 'ready' };
  const profiles = [fixture, readOnlyProfile('pal-cli-lab'), readOnlyProfile('codex-local'), { ...readOnlyProfile('claude-spare'), capabilities: { read: true, write: true } }];
  const env = harness((url) => {
    if (url === '/api/bootstrap') return response({ ...bootstrap('A'), profiles });
    const id = url.split('/')[3];
    return response({ instanceId: 'A', cursor: 3, status: id === 'lab-claude' ? 'ready' : 'read-only', events: [
      { seq: 1, sourceId: id, role: 'user', text: '本会话输入' },
      { seq: 2, sourceId: 'claude-spare', role: 'assistant', text: 'MIXED HISTORY' },
      { seq: 3, sourceId: id, role: 'assistant', text: '本会话回复 <script>文字</script>' }
    ] });
  }, { document: dom.document, window: { addEventListener() {} }, setTimeout: () => 1, clearTimeout() {} });
  vm.runInContext(appSource, env.context);
  await flush();
  env.streams.at(-1).onopen();
  const buttons = () => dom.document.querySelector('.profiles').children;
  assert.equal(dom.ids['session-title'].textContent, 'Codex · 当前项目只读');
  assert.equal(buttons().some((button) => button.dataset.profile === 'claude-spare'), false);
  assert.match(dom.ids.conversation.textContent, /Codex/);
  assert.doesNotMatch(dom.ids.conversation.textContent, /本地测试程序|MIXED HISTORY/);
  assert.match(dom.ids.conversation.textContent, /<script>文字<\/script>/);
  assert.equal(dom.ids.prompt.disabled, true);
  assert.equal(dom.ids.send.disabled, true);
  assert.equal(dom.ids.stop.disabled, true);
  assert.equal(dom.ids['clear-demo'].disabled, true);
  assert.match(dom.document.getElementById('connection-notice').textContent, /仅核对会话，不会发送指令/);
  for (const control of ['composer', 'stop', 'clear-demo']) dom.ids[control].emit(control === 'composer' ? 'submit' : 'click');
  assert.equal(env.calls.some((call) => call.options.method === 'POST'), false);
  const oldStream = env.streams.at(-1);
  buttons().find((button) => button.dataset.profile === 'pal-cli-lab').emit('click');
  await flush();
  env.streams.at(-1).onopen();
  assert.equal(dom.ids['session-title'].textContent, 'Pal CLI · 只读验证');
  assert.match(dom.ids.conversation.textContent, /Claude/);
  oldStream.dispatch('transcript', { seq: 4, sourceId: 'codex-local', role: 'assistant', text: 'STALE CODEX' });
  const stream = env.streams.at(-1);
  stream.dispatch('transcript', { seq: 4, sourceId: 'lab-claude', role: 'assistant', text: 'MIXED STREAM' });
  stream.dispatch('transcript', { seq: 4, sourceId: 'pal-cli-lab', role: 'assistant', text: '正确的 Pal 记录' });
  stream.dispatch('transcript', { seq: 5, role: 'assistant', text: 'MISSING SOURCE' });
  assert.doesNotMatch(dom.ids.conversation.textContent, /STALE CODEX|MIXED STREAM|MISSING SOURCE/);
  assert.match(dom.ids.conversation.textContent, /正确的 Pal 记录/);
  buttons().find((button) => button.dataset.profile === 'lab-claude').emit('click');
  await flush();
  env.streams.at(-1).onopen();
  assert.equal(dom.ids.prompt.disabled, false);
  assert.equal(dom.ids.send.disabled, false);
  assert.match(dom.ids.conversation.textContent, /本地测试程序/);
});

test('unbound Pal stays in the waiting area and never becomes a selectable UI target', async () => {
  const dom = mockDocument();
  const profiles = [
    { id: 'lab-claude', label: '测试程序', provider: 'claude', kind: 'fixture', status: 'ready' },
    { ...readOnlyProfile('pal-cli-lab'), status: 'unbound' }
  ];
  const env = harness((url) => url === '/api/bootstrap' ? response({ ...bootstrap('A'), profiles }) :
    response({ instanceId: 'A', events: [], cursor: 0, status: 'ready' }),
  { document: dom.document, window: { addEventListener() {} }, setTimeout: () => 1, clearTimeout() {} });
  vm.runInContext(appSource, env.context);
  await flush();
  assert.equal(dom.document.querySelector('.profiles').children.some((button) => button.dataset.profile === 'pal-cli-lab'), false);
  assert.equal(dom.document.querySelector('.reserved-profile').hidden, false);
  assert.equal(env.calls.some((call) => call.url.includes('pal-cli-lab')), false);
});

test('an old-instance error snapshot cannot revoke a newly bootstrapped real profile', async () => {
  let count = 0;
  const profile = readOnlyProfile('pal-cli-lab');
  const env = harness((url) => url === '/api/bootstrap' ? response({ ...bootstrap('B'), profiles: [profile] }) :
    response(++count === 1 ? { instanceId: 'A', status: 'error', capabilities: { read: false }, events: [], cursor: 0 } :
      { instanceId: 'B', status: 'read-only', capabilities: profile.capabilities, events: [], cursor: 0 }));
  const client = new env.Client();
  await client.bootstrap();
  const history = await client.history('pal-cli-lab', 0);
  assert.equal(history.instanceId, 'B');
  assert.equal(client.profiles[0].status, 'read-only');
  await client.history('pal-cli-lab', 0);
});

test('Pal text validation rejects multiline, controls and broken Unicode without flattening text', () => {
  const env = harness(() => response({}));
  const validate = env.context.AImixBridge.validatePalText;
  assert.equal(validate('请检查当前文件 😀'), null);
  assert.equal(validate('中'.repeat(4000)), null);
  for (const text of ['', '  ', '中'.repeat(4001), '第一行\n第二行', 'a\rb', 'a\u2028b', 'a\u001bb', 'a\u0085b', '\ud800', '\udc00']) assert.equal(typeof validate(text), 'string');
});

function memoryStorage() {
  const values = new Map();
  return { get length() { return values.size; }, key: (index) => [...values.keys()][index] ?? null, getItem: (key) => values.get(key) ?? null, setItem: (key, value) => values.set(key, String(value)), removeItem: (key) => values.delete(key), values };
}

test('Codex catalog registers only matching desktop profile identities and protected conversations stay read-only', async () => {
  const profiles = new Map(codexIds.map((id, index) => [id, codexProfile(id, { protected: index === 2 })]));
  let wrong = false;
  const env = harness((url, options) => {
    if (url === '/api/bootstrap') return response(bootstrap('A'));
    if (url === '/api/codex/conversations') return response({ instanceId: 'A', available: true, canCreate: true, projects: [{ id: 'project-one', name: '项目一' }], conversations: [...profiles.values()].map((profile) => ({ id: profile.threadId, title: profile.label, status: 'idle', protected: profile.protected, workspaceLabel: '本机' })) });
    if (url.endsWith('/select')) { const body = JSON.parse(options.body); return response({ instanceId: 'A', profile: wrong ? profiles.get(codexIds[1]) : profiles.get(body.threadId) }); }
    return response({ instanceId: 'A', events: [], cursor: 0, status: 'read-only' });
  });
  const client = new env.Client(); await client.bootstrap();
  await assert.rejects(client.selectConversation(codexIds[0]));
  assert.equal(env.calls.length, 1);
  const catalog = await client.conversations(); assert.equal(catalog.projects[0].id, 'project-one');
  await client.selectConversation(codexIds[0]);
  assert.equal(client.profiles[0].id, 'codex-' + codexIds[0]);
  await client.history('codex-' + codexIds[0], 0);
  const count = env.calls.length;
  assert.throws(() => client.action('codex-' + codexIds[1], 'connect', { inputReady: true }));
  assert.equal(env.calls.length, count);
  wrong = true;
  await assert.rejects(client.selectConversation(codexIds[0]), (error) => error.code === 'CODEX_PROFILE_MISMATCH');
  wrong = false;
  const selected = await client.selectConversation(codexIds[2]);
  client.updateProfile(selected.profile.id, { capabilities: { read: true, write: true, stop: true, connect: true, disconnect: true, renew: true, acknowledge: true }, control: { available: true, kind: 'codex-desktop', mode: 'direct', state: 'ready' } });
  for (const action of ['connect', 'messages', 'stop', 'renew', 'disconnect', 'acknowledge']) assert.throws(() => client.action(selected.profile.id, action, action === 'messages' ? { text: 'x', requestId: 'x' } : { requestId: 'x' }));
  await client.history(selected.profile.id, 0);
  assert.equal(env.calls.some((call) => call.url.includes('claude-spare')), false);
});

test('Codex selection reports the workspace identity code while preserving the current conversation and draft', async () => {
  const privateDetail = 'C:\\Users\\Private\\workspace sk-project-private-canary';
  const env = await productionWorkspaceHarness({ catalogAvailable: true, extraRoutes: url => url === '/api/codex/conversations/select'
    ? response({ error: { code: 'CODEX_THREAD_IDENTITY_CHANGED', message: privateDetail } }, 409) : null });
  env.ids.prompt.value = '只属于原会话的草稿'; env.ids.prompt.emit('input');
  const selected = env.ids.conversation.dataset.profile, stream = env.streams.at(-1), before = env.calls.length;
  env.items('codex')[0].emit('click'); await flush();
  const expected = '未打开指定对话：所选对话的工作目录已变化，暂未通过原会话核对。请刷新对话列表后重试。（CODEX_THREAD_IDENTITY_CHANGED）';
  assert.equal(env.ids.toast.textContent, expected); assert.equal(env.ids['codex-directory-status'].textContent, expected);
  assert.equal(env.ids.conversation.dataset.profile, selected); assert.equal(env.ids.prompt.value, '只属于原会话的草稿');
  assert.equal(stream.closed, false); assert.equal(env.streams.at(-1), stream);
  assert.deepEqual(env.calls.slice(before).filter(call => call.options.method === 'POST').map(call => call.url), ['/api/codex/conversations/select']);
  assert.doesNotMatch(expected, /Private|sk-project/); await env.emit('pagehide');
});

test('successfully reselecting the current broken Codex source restores its stream without losing the draft or reading position', async () => {
  const healthy = codexProfile(codexIds[1]), events = [{ seq: 1, sourceId: healthy.id, type: 'message', role: 'assistant', text: '保留阅读的原记录' }];
  const env = await productionWorkspaceHarness({ catalogAvailable: true, extraRoutes: url => url.startsWith('/api/profiles/' + healthy.id + '/events?')
    ? response({ ...healthy, instanceId: 'P', events, cursor: 1 }) : null });
  env.ids.prompt.value = '原对话待发草稿'; env.ids.prompt.emit('input');
  Object.defineProperties(env.ids.conversation, { scrollHeight: { value: 5000 }, clientHeight: { value: 500 } }); env.ids.conversation.scrollTop = 77;
  const old = env.streams.at(-1), count = env.streams.length;
  env.state({ status: 'error', capabilities: { read: false, write: false, stop: false }, control: { ...healthy.control, available: false, state: 'error' } });
  old.onerror(); env.profiles[env.profiles.findIndex(profile => profile.id === healthy.id)] = healthy;
  const before = env.calls.length;
  env.items('codex').find(button => button.dataset.profile === healthy.id).emit('click'); await flush();
  assert.equal(env.calls.slice(before).filter(call => call.url.startsWith('/api/profiles/' + healthy.id + '/events?')).length, 1);
  assert.equal(env.streams.length, count + 1); assert.equal(old.closed, true); assert.equal(env.ids.send.disabled, true);
  env.streams.at(-1).onopen(); assert.equal(env.ids.send.disabled, false);
  assert.equal(env.ids.conversation.dataset.profile, healthy.id); assert.equal(env.ids.prompt.value, '原对话待发草稿'); assert.equal(env.ids.conversation.scrollTop, 77);
  assert.deepEqual(env.calls.slice(before).filter(call => call.options.method === 'POST').map(call => call.url), ['/api/codex/conversations/select']);
  await env.emit('pagehide');
});

test('reselecting an already healthy current Codex source does not rebuild history or its stream', async () => {
  const env = await productionWorkspaceHarness({ catalogAvailable: true }), id = env.ids.conversation.dataset.profile;
  const before = env.calls.length, stream = env.streams.at(-1), count = env.streams.length;
  env.items('codex').find(button => button.dataset.profile === id).emit('click'); await flush();
  assert.equal(env.streams.length, count); assert.equal(stream.closed, false);
  assert.equal(env.calls.slice(before).some(call => call.url.includes('/events?')), false);
  await env.emit('pagehide');
});

test('a delayed successful reselect cannot restore a broken Codex source after the user selects another window', async () => {
  const healthy = codexProfile(codexIds[1]), held = deferred();
  const env = await productionWorkspaceHarness({ catalogAvailable: true, extraRoutes: url => url === '/api/codex/conversations/select' ? held.promise : null });
  env.state({ status: 'error', capabilities: { read: false, write: false, stop: false }, control: { ...healthy.control, available: false, state: 'error' } });
  env.streams.at(-1).onerror();
  env.items('codex').find(button => button.dataset.profile === healthy.id).emit('click'); await flush();
  env.items('pal-cli-lab')[0].emit('click'); await flush(); env.streams.at(-1).onopen();
  env.ids.prompt.value = '另一个窗口的草稿'; env.ids.prompt.emit('input');
  const selected = env.ids.conversation.dataset.profile, stream = env.streams.at(-1), before = env.calls.length;
  held.resolve(response({ instanceId: 'P', profile: healthy })); await flush();
  assert.equal(env.ids.conversation.dataset.profile, selected); assert.equal(env.ids.prompt.value, '另一个窗口的草稿');
  assert.equal(env.streams.at(-1), stream); assert.equal(stream.closed, false);
  assert.equal(env.calls.slice(before).some(call => call.url.includes('/' + healthy.id + '/events?')), false);
  assert.deepEqual(env.calls.filter(call => call.options.method === 'POST').map(call => call.url), ['/api/codex/conversations/select']);
  await env.emit('pagehide');
});

test('Codex selection hides unknown codes and raw server paths or credentials', async () => {
  for (const code of ['NEW_UNKNOWN_CODE', 'C:\\Private\\token', '<script>secret</script>', 'X'.repeat(200), '__proto__', null]) {
    const env = await productionWorkspaceHarness({ catalogAvailable: true, extraRoutes: url => url === '/api/codex/conversations/select'
      ? response({ error: { code, message: 'C:\\Users\\Private\\credentials sk-project-private-canary' } }, 409) : null });
    const selected = env.ids.conversation.dataset.profile;
    env.items('codex')[0].emit('click'); await flush();
    assert.equal(env.ids.toast.textContent, '未打开指定对话：暂时无法确认所选对话，请刷新对话列表后重试。（CODEX_SELECTION_FAILED）');
    assert.equal(env.ids.conversation.dataset.profile, selected);
    assert.doesNotMatch(env.ids['codex-directory-status'].textContent, /Private|sk-project|NEW_UNKNOWN_CODE|script|__proto__/);
    assert.equal(env.calls.filter(call => call.options.method === 'POST').length, 1); await env.emit('pagehide');
  }
});

test('Codex selection explains workspace migration refusals without exposing diagnostic paths', async () => {
  const reasons = {
    CODEX_WORKSPACE_UNVERIFIED: '所选对话的工作目录仍待核对。请稍后在对话列表中再次点选该对话。',
    CODEX_WORKSPACE_CHANGED: '核对期间工作目录再次变化，请刷新对话列表后重试。',
    CODEX_WORKSPACE_UNAVAILABLE: '当前工作目录暂不可用于输入，历史记录仍可查看。'
  };
  for (const [code, reason] of Object.entries(reasons)) {
    const env = await productionWorkspaceHarness({ catalogAvailable: true, extraRoutes: url => url === '/api/codex/conversations/select'
      ? response({ error: { code, message: 'C:\\Private\\workspace sk-project-private-canary' } }, 409) : null });
    env.items('codex')[0].emit('click'); await flush();
    assert.equal(env.ids.toast.textContent, '未打开指定对话：' + reason + '（' + code + '）');
    assert.doesNotMatch(env.ids.toast.textContent, /Private|sk-project/);
    assert.equal(env.calls.filter(call => call.options.method === 'POST').length, 1); await env.emit('pagehide');
  }
});

test('an unreadable matching Codex selection preserves its safe source error without registering the profile', async () => {
  const original = codexProfile(codexIds[0]), failed = { ...codexProfile(codexIds[1]), conversationId: codexIds[1],
    status: 'error', capabilities: { read: false, write: false }, errorCode: 'SESSION_IDENTITY_MISMATCH', message: 'C:\\Private\\token' };
  const env = harness(url => response(url === '/api/bootstrap' ? { ...bootstrap('A'), profiles: [original] } : url.endsWith('/select') ?
    { instanceId: 'A', profile: failed } : { instanceId: 'A', available: true, canCreate: false, projects: [],
      conversations: [{ id: codexIds[1], title: '待选择对话', protected: false }] }));
  const client = new env.Client(); await client.bootstrap(); await client.conversations();
  await assert.rejects(client.selectConversation(codexIds[1]), error => error.code === 'SESSION_IDENTITY_MISMATCH' &&
    error.message === '记录中的线程编号与所选对话不一致，已停止读取。（SESSION_IDENTITY_MISMATCH）');
  assert.deepEqual(Array.from(client.profiles, profile => profile.id), [original.id]);
  assert.equal(env.calls.filter(call => call.options.method === 'POST').length, 1);
});

test('a readable Codex thread can wait for its workspace and regain input on the same stream', async t => {
  const id = codexIds[1], healthy = codexProfile(id), pending = { ...healthy, errorCode: null,
    capabilities: { read: true, write: false, stop: false },
    control: { ...healthy.control, available: false, state: 'error', errorCode: 'CODEX_WORKSPACE_UNVERIFIED' } };
  const env = await productionWorkspaceHarness({ catalogAvailable: true, codexState: pending, extraRoutes(url) {
    if (url.startsWith('/api/profiles/' + pending.id + '/events?')) return response({ ...pending, instanceId: 'P', cursor: 1,
      events: [{ seq: 1, type: 'message', sourceId: pending.id, role: 'assistant', text: '已核对的历史' }] });
  } });
  t.after(() => env.emit('pagehide'));
  const row = () => env.items('codex').find(button => button.dataset.profile === pending.id);
  row().emit('click'); await flush();
  assert.equal(env.ids.conversation.dataset.profile, pending.id);
  assert.match(env.ids.conversation.textContent, /已核对的历史/);
  assert.match(env.ids['task-state'].textContent, /历史可读.*工作目录待核对/);
  assert.equal(env.ids.send.disabled, true);
  assert.doesNotMatch(env.ids['codex-directory-status'].textContent, /未打开/);
  const stream = env.streams.at(-1);
  stream.onopen();
  env.state({ errorCode: null, status: 'read-only', capabilities: healthy.capabilities, control: healthy.control });
  assert.equal(env.streams.at(-1), stream);
  assert.equal(env.ids.send.disabled, false);
  assert.doesNotMatch(env.ids['task-state'].textContent, /工作目录待核对/);
  assert.deepEqual(env.calls.filter(x => x.options.method === 'POST').map(x => x.url), ['/api/codex/conversations/select']);
});

test('retrying the current workspace reopens its exact history, keeps its draft and sends only explicit selections', async t => {
  const id = codexIds[1], healthy = codexProfile(id);
  let pending = true;
  const env = await productionWorkspaceHarness({ catalogAvailable: true, extraRoutes(url) {
    if (url === '/api/codex/conversations/select' && pending) return response({ error: { code: 'CODEX_WORKSPACE_UNVERIFIED' } }, 409);
  } });
  t.after(() => env.emit('pagehide'));
  const row = () => env.items('codex').find(button => button.dataset.profile === healthy.id);
  env.ids.prompt.value = '保留在原对话'; env.ids.prompt.emit('input');
  const first = env.streams.at(-1);
  row().emit('click'); await flush();
  assert.match(row().textContent, /工作目录待核对.*点按重试/);
  assert.equal(first.closed, true);
  assert.equal(env.ids.send.disabled, true);
  assert.equal(env.ids.prompt.value, '保留在原对话');
  pending = false;
  row().emit('click'); await flush();
  assert.notEqual(env.streams.at(-1), first);
  env.streams.at(-1).onopen();
  assert.equal(env.ids.conversation.dataset.profile, healthy.id);
  assert.equal(env.ids.prompt.value, '保留在原对话');
  assert.equal(env.ids.send.disabled, false);
  assert.doesNotMatch(row().textContent, /点按重试/);
  assert.deepEqual(env.calls.filter(x => x.options.method === 'POST').map(x => JSON.parse(x.options.body)), [{ threadId: id }, { threadId: id }]);
});

test('a readable response for another conversation cannot replace the selected Codex thread', async () => {
  const original = codexProfile(codexIds[0]), target = codexProfile(codexIds[1]);
  const env = harness(url => response(url === '/api/bootstrap' ? { ...bootstrap('A'), profiles: [original] } :
    url.endsWith('/select') ? { instanceId: 'A', profile: { ...target, conversationId: original.threadId } } :
      { instanceId: 'A', available: true, canCreate: false, projects: [], conversations: [{ id: target.threadId, title: '目标对话', protected: false }] }));
  const client = new env.Client(); await client.bootstrap(); await client.conversations();
  await assert.rejects(client.selectConversation(target.threadId), { code: 'CODEX_PROFILE_MISMATCH' });
  assert.deepEqual(Array.from(client.profiles, profile => profile.id), [original.id]);
});

test('a forged unreadable Codex profile cannot turn its supplied error code into a trusted selection result', async () => {
  const original = codexProfile(codexIds[0]), failed = { ...codexProfile(codexIds[1]), conversationId: codexIds[1],
    status: 'error', capabilities: { read: false, write: false }, errorCode: 'SESSION_IDENTITY_MISMATCH' };
  for (const patch of [{ id: original.id }, { threadId: codexIds[0] }, { conversationId: codexIds[0] }, { provider: 'claude' }, { source: 'untrusted-source' }, { kind: 'fixture' }]) {
    const env = harness(url => response(url === '/api/bootstrap' ? { ...bootstrap('A'), profiles: [original] } : url.endsWith('/select') ?
      { instanceId: 'A', profile: { ...failed, ...patch } } : { instanceId: 'A', available: true, canCreate: false, projects: [],
        conversations: [{ id: codexIds[1], title: '待选择对话', protected: false }] }));
    const client = new env.Client(); await client.bootstrap(); await client.conversations();
    await assert.rejects(client.selectConversation(codexIds[1]), { code: 'CODEX_PROFILE_MISMATCH' });
    assert.deepEqual(Array.from(client.profiles, profile => profile.id), [original.id]);
  }
});

test('Codex create sends only requested public fields, accepts multiline, and preserves 409 uncertainty without replay', async () => {
  let uncertain = false;
  const env = harness((url, options) => {
    if (url === '/api/bootstrap') return response(bootstrap('A'));
    if (url === '/api/codex/conversations') return response({ instanceId: 'A', available: true, canCreate: true, creationPermission: codexPermissionFixture('default', 'codex-desktop-selection'), projects: [{ id: 'known', name: '已知项目' }], conversations: [] });
    if (uncertain) return response({ error: { code: 'CREATE_UNCERTAIN', message: '结果未知', uncertain: true } }, 409);
    return response({ instanceId: 'A', threadId: codexIds[0], profile: withCodexPermission(codexProfile(codexIds[0])) }, 201);
  });
  const client = new env.Client(); await client.bootstrap(); await client.conversations();
  const validate = env.context.AImixBridge.validateCodexText;
  assert.equal(validate('第一行\n\t第二行\r\n😀'), null);
  for (const text of ['', 'x'.repeat(4001), '\u0000', '\u001b', '\u0085', '\ud800', '\udc00']) assert.equal(typeof validate(text), 'string');
  await assert.rejects(client.createConversation({ requestId: 'one', prompt: 'test', projectId: 'unknown' }));
  const created = await client.createConversation({ requestId: 'one', prompt: '第一行\n第二行', title: '名称', projectId: 'known', model: 'ignored', path: 'ignored' });
  assert.equal(created.profile.id, 'codex-' + codexIds[0]);
  assert.deepEqual(JSON.parse(env.calls.at(-1).options.body), { requestId: 'one', prompt: '第一行\n第二行', title: '名称', projectId: 'known' });
  uncertain = true;
  await assert.rejects(client.createConversation({ requestId: 'two', prompt: 'another' }), (error) => error.uncertain && error.status === 409);
  assert.equal(env.calls.filter((call) => call.options.method === 'POST').length, 2);
});

test('Codex catalog and create completion from an old instance cannot register a new profile', async () => {
  const held = deferred(); let instance = 'A'; let holdCreate = false;
  const env = harness((url) => url === '/api/bootstrap' ? response(bootstrap(instance)) : url.endsWith('/create') && holdCreate ? held.promise :
    response({ instanceId: instance, available: true, canCreate: true, creationPermission: codexPermissionFixture('default', 'codex-desktop-selection'), conversations: [], projects: [] }));
  const client = new env.Client(); await client.bootstrap(); await client.conversations();
  holdCreate = true;
  const creating = client.createConversation({ requestId: 'one', prompt: 'one' });
  instance = 'B'; await client.bootstrap();
  held.resolve(response({ instanceId: 'A', threadId: codexIds[0], profile: codexProfile(codexIds[0]) }, 201));
  await assert.rejects(creating, (error) => error.uncertain);
  assert.equal(client.profiles.length, 0);
  await assert.rejects(client.createConversation({ requestId: 'two', prompt: 'two' }));
  assert.equal(env.calls.filter((call) => call.options.method === 'POST').length, 1);
});

async function codexUiHarness(options = {}) {
  const dom = mockDocument(); const storage = options.storage || memoryStorage();
  const localStorage = options.localStorage || memoryStorage();
  const states = options.states || new Map(codexIds.map((id, index) => [id, codexProfile(id, { protected: index === 2 })]));
  const registered = new Set(options.registered || []); let instanceId = options.instanceId || 'A';
  let requestNumber = 0, createUnknown = false, sendFailure = null, heldSend = null, heldSelect = null;
  function ready(threadId, executionStatus = 'idle', lastAction) {
    const old = states.get(threadId);
    const next = { ...old, executionStatus, control: { available: true, kind: 'codex-desktop', mode: 'direct', state: 'ready', ...(old.control.permission ? { permission: old.control.permission } : {}), ...(lastAction ? { lastAction } : {}) },
      capabilities: { read: true, write: executionStatus === 'idle', stop: executionStatus === 'busy', connect: false, disconnect: false, renew: false } };
    states.set(threadId, next); return next;
  }
  const env = harness((url, request) => {
    if (url === '/api/bootstrap') return response({ ...bootstrap(instanceId), ...(options.gateway ? { gateway: pairedGateway() } : {}), profiles: [readOnlyProfile('codex-local'), ...[...registered].map((id) => states.get(id))] });
    if (url === '/gateway/logout') return response({ ok: true });
    if (url === '/api/codex/conversations') return response({ instanceId, available: true, canCreate: true,
      creationPermission: Object.hasOwn(options, 'creationPermission') ? options.creationPermission : codexPermissionFixture('default', 'codex-desktop-selection'),
      projects: [{ id: 'project-one', name: '项目一' }], conversations: [...states.values()].map((profile) => ({ id: profile.threadId, title: profile.label, status: profile.executionStatus, protected: profile.protected, workspaceLabel: '本机' })) });
    if (url.endsWith('/conversations/select')) { const { threadId } = JSON.parse(request.body); registered.add(threadId); return heldSelect ? heldSelect.promise : response({ instanceId, profile: states.get(threadId) }); }
    if (url.endsWith('/conversations/create')) {
      if (createUnknown) return response({ error: { code: 'CREATE_UNKNOWN', message: '不确定', uncertain: true } }, 409);
      const threadId = codexIds[1]; registered.add(threadId);
      const profile = withCodexPermission(ready(threadId, 'busy'), Object.hasOwn(options, 'actualPermission') ? options.actualPermission : codexPermissionFixture());
      states.set(threadId, profile); return response({ instanceId, threadId, profile }, 201);
    }
    const id = url.split('/')[3]; const threadId = id?.slice(6);
    const profile = states.get(threadId) || readOnlyProfile('codex-local');
    if (request.method === 'GET') return response({ ...profile, instanceId, events: [{ seq: 1, sourceId: id, role: 'assistant', text: '记录 ' + id }], cursor: 1 });
    const body = JSON.parse(request.body); assert.equal(profile.protected, false);
    const action = url.endsWith('/messages') ? 'send' : url.split('/').at(-1);
    assert.ok(['send', 'stop', 'acknowledge'].includes(action));
    assert.deepEqual(Object.keys(body).sort(), action === 'send' ? ['requestId', 'text'] : ['requestId']);
    if (action === 'acknowledge') {
      const state = ready(threadId, profile.executionStatus, { requestId: body.requestId, action, state: 'confirmed', code: 'ACKNOWLEDGED' });
      return response({ ...state, instanceId, requestId: body.requestId, action });
    }
    if (action === 'send' && heldSend) return heldSend.promise;
    if (action === 'send' && sendFailure === 'before') { sendFailure = null; throw new Error('never reached the desktop'); }
    const lastAction = { requestId: body.requestId, action, state: sendFailure ? 'unknown' : 'queued', code: sendFailure ? 'DESKTOP_MESSAGE_UNKNOWN' : 'DESKTOP_MESSAGE_QUEUED' };
    const state = { ...profile, control: { ...profile.control, state: sendFailure ? 'unknown' : 'pending', lastAction }, capabilities: { ...profile.capabilities, write: false, stop: false } };
    states.set(threadId, state);
    if (sendFailure) { sendFailure = null; throw new Error('response lost after submit'); }
    return response({ ...state, instanceId, requestId: body.requestId, action }, 202);
  }, { document: dom.document, window: { addEventListener() {} }, sessionStorage: storage, localStorage,
    crypto: { randomUUID: () => 'request-' + (++requestNumber) }, ...(options.gateway ? { location: { protocol: 'https:', hostname: 'phone.example', replace() {} } } : {}), setTimeout: () => 1, clearTimeout() {} });
  vm.runInContext(appSource, env.context); await flush(); env.streams.at(-1).onopen();
  const live = () => env.streams.at(-1).onopen();
  async function directory() { dom.ids['codex-conversations-open'].emit('click'); await flush(); }
  async function select(threadId) { await directory(); dom.ids['codex-conversation-list'].children.find((button) => button.dataset.threadId === threadId).emit('click'); await flush(); live(); }
  function draft(text) { dom.ids.prompt.value = text; dom.ids.prompt.emit('input'); }
  function receipt(threadId, action, requestId, executionStatus = 'idle') { const state = ready(threadId, executionStatus, { requestId, action, state: 'confirmed', code: action === 'send' ? 'DESKTOP_MESSAGE_CONFIRMED' : 'TURN_INTERRUPT_CONFIRMED' }); env.streams.at(-1).dispatch('state', { ...state, sourceId: state.id, instanceId }); }
  return { ...env, ...dom, states, storage, localStorage, ready, live, select, directory, draft, receipt, postCalls: () => env.calls.filter((call) => call.options.method === 'POST'),
    failCreate: () => { createUnknown = true; }, failSend: (kind = 'server') => { sendFailure = kind; }, holdSend: () => (heldSend = deferred()), holdSelect: () => (heldSelect = deferred()), restart: (next) => { instanceId = next; } };
}

test('Codex direct selection enables sending immediately and keeps drafts and histories separate without daily confirmation', async () => {
  const env = await codexUiHarness(); await env.select(codexIds[0]);
  assert.equal(env.ids.send.disabled, false);
  for (const id of ['pal-control-toggle', 'pal-control-renew', 'pal-control-release', 'pal-control-confirm']) assert.equal(env.ids[id].hidden, true);
  assert.equal(env.document.getElementById('codex-acknowledge').hidden, true);
  assert.match(env.ids['pal-control-state'].textContent, /已连接电脑，操作所选对话/);
  assert.doesNotMatch(env.ids['pal-control-state'].textContent, /租约|授权|启用|续期|15 分钟/);
  env.draft('对话一草稿'); const old = env.streams.at(-1); await env.select(codexIds[1]);
  assert.equal(env.ids.prompt.value, ''); assert.equal(env.ids.send.disabled, false); env.draft('对话二草稿');
  assert.equal(old.closed, true); old.dispatch('transcript', { seq: 2, sourceId: 'codex-' + codexIds[0], role: 'assistant', text: '不能串源' });
  assert.doesNotMatch(env.ids.conversation.textContent, /不能串源/);
  assert.equal(env.document.querySelector('.profiles').children.filter((button) => button.dataset.profile.startsWith('codex-') && button.dataset.profile !== 'codex-local').length, 1);
  await env.select(codexIds[0]); assert.equal(env.ids.prompt.value, '对话一草稿');
  assert.equal(env.localStorage.length, 0);
  assert.equal(env.postCalls().some((call) => ['connect', 'renew', 'disconnect'].includes(call.url.split('/').at(-1))), false);
  await env.select(codexIds[2]); assert.equal(env.ids.send.disabled, true);
  const count = env.postCalls().length; env.ids.composer.emit('submit'); env.ids.stop.emit('click'); env.ids['pal-control-enable'].emit('click'); await flush(); assert.equal(env.postCalls().length, count);
});

test('Codex direct sends only text/requestId and preserves multiline draft until matching original receipt', async () => {
  const env = await codexUiHarness(); await env.select(codexIds[0]);
  env.draft('第一行\n\t第二行'.replaceAll('\\n', '\n').replaceAll('\\t', '\t')); env.ids.composer.emit('submit'); await flush();
  const sent = JSON.parse(env.postCalls().at(-1).options.body);
  assert.deepEqual(Object.keys(sent).sort(), ['requestId', 'text']); assert.equal(env.ids.prompt.value, sent.text);
  env.receipt(codexIds[0], 'send', 'different-id', 'busy'); assert.equal(env.ids.prompt.value, sent.text);
  env.receipt(codexIds[0], 'send', sent.requestId, 'busy'); assert.equal(env.ids.prompt.value, '');
  assert.equal(env.ids.send.disabled, true); assert.equal(env.ids.stop.disabled, false);
  env.ids.stop.emit('click'); env.ids.stop.emit('click'); await flush();
  const stopped = JSON.parse(env.postCalls().at(-1).options.body); assert.deepEqual(Object.keys(stopped), ['requestId']);
  assert.equal(env.postCalls().filter((call) => call.url.endsWith('/stop')).length, 1);
  env.receipt(codexIds[0], 'stop', stopped.requestId);
  assert.match(env.ids['pal-control-state'].textContent, /确认中断指定轮次/);
});

test('Codex Shift+Enter keeps its line break while plain Enter sends the multiline draft once', async () => {
  const env = await codexUiHarness(); await env.select(codexIds[0]);
  const before = env.postCalls().length; env.draft('第一行');
  // The browser order for Shift+Enter: keydown, beforeinput, the inserted break, input.
  env.ids.prompt.emit('keydown', { key: 'Enter', shiftKey: true });
  env.ids.prompt.emit('beforeinput', { inputType: 'insertLineBreak' });
  env.ids.prompt.value = '第一行\n'; env.ids.prompt.selectionStart = env.ids.prompt.value.length;
  env.ids.prompt.emit('input', { inputType: 'insertLineBreak' }); await flush();
  assert.equal(env.postCalls().length, before, 'Shift+Enter does not send');
  assert.equal(env.ids.prompt.value, '第一行\n', 'the line break stays');
  env.ids.prompt.value = '第一行\n第二行'; env.ids.prompt.emit('input', { inputType: 'insertText' });
  env.ids.prompt.emit('keydown', { key: 'Enter' }); env.ids.prompt.emit('beforeinput', { inputType: 'insertLineBreak' }); await flush();
  assert.equal(env.postCalls().length, before + 1);
  assert.equal(JSON.parse(env.postCalls().at(-1).options.body).text, '第一行\n第二行');
});

test('Codex unknown server operation recovers only with original GET-observed ID and never resends the message', async () => {
  const env = await codexUiHarness(); await env.select(codexIds[0]); env.failSend(); env.draft('未知但保留'); env.ids.composer.emit('submit'); await flush(); env.live();
  const sent = JSON.parse(env.postCalls().at(-1).options.body);
  assert.equal(env.ids.prompt.value, sent.text); assert.equal(env.ids.send.disabled, true);
  const acknowledge = env.document.getElementById('codex-acknowledge'); assert.equal(acknowledge.hidden, false);
  assert.equal(env.postCalls().filter((call) => call.url.endsWith('/messages')).length, 1);
  acknowledge.emit('click'); acknowledge.emit('click'); await flush(); env.live();
  const ack = env.postCalls().filter((call) => call.url.endsWith('/acknowledge'));
  assert.equal(ack.length, 1); assert.deepEqual(JSON.parse(ack[0].options.body), { requestId: sent.requestId });
  assert.equal(env.ids.send.disabled, false); assert.equal(env.ids.prompt.value, sent.text); assert.equal(acknowledge.hidden, true);
  assert.match(env.ids['pal-control-state'].textContent, /已核对记录.*原请求不会重发/);
  assert.doesNotMatch(env.ids['pal-control-state'].textContent, /已确认收到该输入/);
  assert.equal(env.postCalls().filter((call) => call.url.endsWith('/messages')).length, 1);
  const reloaded = await codexUiHarness({ states: env.states, registered: [codexIds[0]] }); await reloaded.select(codexIds[0]);
  assert.match(reloaded.ids['pal-control-state'].textContent, /已核对记录.*原请求不会重发/);
  assert.doesNotMatch(reloaded.ids['pal-control-state'].textContent, /已确认收到该输入/);
});

test('a Codex POST that never reaches the server uses the same original ID for explicit cancellation and recovery', async () => {
  const env = await codexUiHarness(); await env.select(codexIds[0]); env.failSend('before'); env.draft('没有到服务端'); env.ids.composer.emit('submit'); await flush(); env.live();
  const sent = JSON.parse(env.postCalls().at(-1).options.body);
  const acknowledge = env.document.getElementById('codex-acknowledge'); assert.equal(acknowledge.hidden, false);
  assert.equal(env.states.get(codexIds[0]).control.state, 'ready'); assert.equal(env.ids.send.disabled, true);
  acknowledge.emit('click'); await flush(); env.live();
  assert.deepEqual(JSON.parse(env.postCalls().at(-1).options.body), { requestId: sent.requestId });
  assert.equal(env.ids.send.disabled, false); assert.equal(env.ids.prompt.value, sent.text);
  assert.equal(env.postCalls().filter((call) => call.url.endsWith('/messages')).length, 1);
});

test('direct Codex bridge rejects lifecycle/token payloads and arbitrary acknowledgement without fresh GET evidence', async () => {
  let profile = codexProfile(codexIds[0]);
  const env = harness((url, options) => url === '/api/bootstrap' ? response({ ...bootstrap('A'), profiles: [profile] }) :
    options.method === 'GET' ? response({ ...profile, instanceId: 'A', events: [], cursor: 0 }) : response({ ...profile, instanceId: 'A', requestId: 'unknown-one', action: 'acknowledge' }));
  const client = new env.Client(); await client.bootstrap();
  for (const action of ['connect', 'renew', 'disconnect']) assert.throws(() => client.action(profile.id, action, { inputReady: true }));
  assert.throws(() => client.action(profile.id, 'messages', { text: 'x', requestId: 'one', controlToken: 'forbidden' }));
  assert.throws(() => client.action(profile.id, 'acknowledge', { requestId: 'invented' }));
  const stream = client.stream(profile.id, 0, {});
  profile = { ...profile, control: { ...profile.control, state: 'unknown', lastAction: { requestId: 'unknown-one', action: 'send', state: 'unknown' } }, capabilities: { ...profile.capabilities, write: false } };
  stream.dispatch('state', { ...profile, sourceId: profile.id, instanceId: 'A' });
  assert.throws(() => client.action(profile.id, 'acknowledge', { requestId: 'unknown-one' }));
  await client.history(profile.id, 0);
  assert.throws(() => client.action(profile.id, 'acknowledge', { requestId: 'wrong' }));
  await client.action(profile.id, 'acknowledge', { requestId: 'unknown-one' });
  assert.deepEqual(JSON.parse(env.calls.at(-1).options.body), { requestId: 'unknown-one' });
  stream.close();
});

test('new Codex conversation submits its first message once and directly exposes stop while busy', async () => {
  const env = await codexUiHarness(); await env.select(codexIds[0]); env.draft('原对话草稿'); await env.directory();
  env.ids['codex-create-prompt'].value = '首条消息'; env.ids['codex-create-form'].emit('submit'); await flush(); env.live();
  assert.equal(env.ids['codex-create-prompt'].value, ''); assert.equal(env.ids['session-title'].textContent, '对话 2');
  assert.equal(env.ids.stop.disabled, false); assert.equal(env.ids['pal-control-toggle'].hidden, true);
  await env.select(codexIds[0]); assert.equal(env.ids.prompt.value, '原对话草稿');
});

test('unknown new-and-send retains its draft and never creates another conversation automatically', async () => {
  const env = await codexUiHarness(); await env.directory(); env.failCreate(); env.ids['codex-create-prompt'].value = '保留首条';
  env.ids['codex-create-form'].emit('submit'); env.ids['codex-create-form'].emit('submit'); await flush();
  assert.equal(env.ids['codex-create-prompt'].value, '保留首条'); assert.equal(env.ids['codex-create-submit'].disabled, true);
  env.ids['codex-catalog-refresh'].emit('click'); await flush(); env.ids['codex-create-form'].emit('submit'); await flush();
  assert.equal(env.postCalls().filter((call) => call.url.endsWith('/create')).length, 1);
});

test('late direct Codex send and selection responses cannot replace another profile or its draft', async () => {
  const env = await codexUiHarness(); await env.select(codexIds[0]); const held = env.holdSend(); env.draft('旧对话发送'); env.ids.composer.emit('submit'); await flush();
  const body = JSON.parse(env.postCalls().at(-1).options.body);
  env.document.querySelector('.profiles').children.find((button) => button.dataset.profile === 'codex-local').emit('click'); await flush(); env.live();
  held.resolve(response({ ...env.states.get(codexIds[0]), instanceId: 'A', requestId: body.requestId, action: 'send' }, 202)); await flush();
  assert.equal(env.ids['session-title'].textContent, 'Codex · 当前项目只读'); assert.equal(env.ids.prompt.value, '');
  await env.directory(); const selection = env.holdSelect(); env.ids['codex-conversation-list'].children.find((button) => button.dataset.threadId === codexIds[1]).emit('click'); await flush();
  env.document.querySelector('.profiles').children.find((button) => button.dataset.profile === 'codex-' + codexIds[0]).emit('click'); await flush(); env.live();
  selection.resolve(response({ instanceId: 'A', profile: env.states.get(codexIds[1]) })); await flush();
  assert.equal(env.ids['session-title'].textContent, '对话 1'); assert.equal(env.ids.prompt.value, '旧对话发送');
});

test('direct mode removes only obsolete Codex control keys and never requires persistent browser storage', async () => {
  const localStorage = memoryStorage(); const storage = memoryStorage();
  for (const target of [localStorage, storage]) { target.setItem('aimix:codex-control:legacy', 'unused'); target.setItem('keep:user-draft', 'keep'); target.setItem('aimix:other-setting', 'keep'); }
  const env = await codexUiHarness({ localStorage, storage }); await env.select(codexIds[0]);
  for (const target of [localStorage, storage]) { assert.equal(target.getItem('aimix:codex-control:legacy'), null); assert.equal(target.getItem('keep:user-draft'), 'keep'); assert.equal(target.getItem('aimix:other-setting'), 'keep'); }
  assert.equal(env.ids.send.disabled, false);
  const blockedStorage = { get length() { throw new Error('blocked'); }, setItem() { throw new Error('must not write'); } };
  const blocked = await codexUiHarness({ localStorage: blockedStorage }); await blocked.select(codexIds[0]); assert.equal(blocked.ids.send.disabled, false);
});

test('direct Codex remains usable after page refresh and gateway logout never sends an AI lifecycle command', async () => {
  const env = await codexUiHarness({ gateway: true }); await env.select(codexIds[0]);
  const refreshed = await codexUiHarness({ states: env.states, registered: [codexIds[0]] }); await refreshed.select(codexIds[0]);
  assert.equal(refreshed.ids.send.disabled, false); assert.equal(refreshed.localStorage.length, 0);
  env.ids['gateway-logout'].emit('click'); await flush();
  assert.equal(env.postCalls().some((call) => ['connect', 'renew', 'disconnect', 'stop', 'messages'].includes(call.url.split('/').at(-1))), false);
  assert.equal(env.ids.send.disabled, true);
});

test('Codex restart isolates a late old send and restores the original server blocker ID for explicit recovery', async () => {
  const env = await codexUiHarness(); await env.select(codexIds[0]); const held = env.holdSend();
  env.draft('重启前未确认的草稿'); env.ids.composer.emit('submit'); await flush();
  const sent = JSON.parse(env.postCalls().at(-1).options.body);
  const profile = env.states.get(codexIds[0]);
  env.states.set(codexIds[0], { ...profile, control: { ...profile.control, state: 'unknown', lastAction: { requestId: sent.requestId, action: 'send', state: 'unknown' } }, capabilities: { ...profile.capabilities, write: false, stop: false } });
  env.restart('B'); env.ids.replay.emit('click'); await flush(); await flush(); env.live();
  assert.equal(env.ids.prompt.value, sent.text); assert.equal(env.ids.send.disabled, true);
  held.resolve(response({ ...profile, instanceId: 'A', requestId: sent.requestId, action: 'send' }, 202)); await flush();
  assert.equal(env.ids.prompt.value, sent.text);
  const ack = env.document.getElementById('codex-acknowledge'); assert.equal(ack.hidden, false);
  ack.emit('click'); await flush(); env.live();
  assert.deepEqual(JSON.parse(env.postCalls().at(-1).options.body), { requestId: sent.requestId });
  assert.equal(env.ids.send.disabled, false); assert.equal(env.ids.prompt.value, sent.text);
  assert.equal(env.postCalls().filter((call) => call.url.endsWith('/messages')).length, 1);
});

async function palUiHarness(options = {}) {
  const dom = mockDocument();
  let expiresAt = options.state?.control?.expiresAt || Date.now() + 900000;
  const instanceId = options.instanceId || 'A';
  const storage = options.storage || memoryStorage();
  const controlToken = 'fixture-control-token-not-an-account';
  let requestId = 0;
  let failSend = false;
  let nextRejection = null;
  let state = options.state || {
    ...readOnlyProfile('pal-cli-lab'), executionStatus: 'idle',
    control: { available: true, state: 'disconnected', expiresAt: null },
    capabilities: { read: true, write: false, stop: false, connect: true, disconnect: false }
  };
  function active(executionStatus = 'idle', lastAction) {
    state = { ...state, executionStatus,
      control: { available: true, state: 'active', expiresAt, ...(lastAction ? { lastAction } : {}) },
      capabilities: { read: true, write: executionStatus === 'idle', stop: executionStatus === 'busy', connect: false, disconnect: true, renew: true } };
  }
  const env = harness((url, options) => {
    if (url === '/api/bootstrap') return response({ ...bootstrap(instanceId), profiles: [state, readOnlyProfile('codex-local'), { ...readOnlyProfile('claude-spare'), control: { available: true }, capabilities: { read: true, write: true, connect: true } }] });
    if (options.method === 'GET') return response({ ...(url.includes('/pal-cli-lab/') ? state : readOnlyProfile('codex-local')), instanceId, events: [], cursor: 0 });
    assert.ok(url.startsWith('/api/profiles/pal-cli-lab/'));
    const body = JSON.parse(options.body);
    if (url.endsWith('/connect')) { assert.deepEqual(body, { inputReady: true }); active(); return response({ ...state, controlToken }); }
    assert.equal(body.controlToken, controlToken);
    const actionName = url.endsWith('/messages') ? 'send' : url.split('/').at(-1);
    if (nextRejection?.action === actionName) {
      const rejection = nextRejection;
      nextRejection = null;
      state = { ...state, ...rejection.patch,
        control: { ...state.control, ...rejection.patch.control },
        capabilities: { ...state.capabilities, ...rejection.patch.capabilities } };
      return response({ error: { code: rejection.code, message: '操作被安全检查拒绝。' } }, 403);
    }
    if (url.endsWith('/renew')) { expiresAt = Date.now() + 900000; active(state.executionStatus, state.control.lastAction); return response(state); }
    if (url.endsWith('/disconnect')) {
      state = { ...state, control: { available: true, state: 'disconnected', expiresAt: null }, capabilities: { read: true, write: false, stop: false, connect: true, disconnect: false } };
      return response(state);
    }
    const action = url.endsWith('/messages') ? 'send' : 'stop';
    state = { ...state, control: { available: true, state: failSend ? 'unknown' : 'pending', expiresAt, lastAction: { requestId: body.requestId, action, state: failSend ? 'unknown' : 'queued', code: failSend ? 'INPUT_UNKNOWN' : 'QUEUED' } }, capabilities: { read: true, write: false, stop: false, connect: false, disconnect: true } };
    if (failSend) throw new Error('connection lost');
    return response({ ...state, requestId: body.requestId, action, code: 'QUEUED', acknowledged: false }, 202);
  }, { document: dom.document, window: { addEventListener() {} }, sessionStorage: storage, localStorage: { getItem() { throw new Error('localStorage forbidden'); }, setItem() { throw new Error('localStorage forbidden'); } }, crypto: { randomUUID: () => 'pal-request-' + (++requestId) }, setTimeout: () => 1, clearTimeout() {} });
  vm.runInContext(appSource, env.context);
  await flush(); env.streams.at(-1).onopen();
  async function select(id) {
    dom.document.querySelector('.profiles').children.find((button) => button.dataset.profile === id).emit('click');
    await flush(); env.streams.at(-1).onopen();
  }
  await select('pal-cli-lab');
  async function arm() {
    dom.ids['pal-control-toggle'].emit('click');
    assert.equal(dom.ids['pal-control-enable'].disabled, true);
    dom.ids['pal-input-ready'].checked = true; dom.ids['pal-input-ready'].emit('change');
    assert.equal(dom.ids['pal-control-enable'].disabled, true);
    dom.ids['pal-exclusive-ready'].checked = true; dom.ids['pal-exclusive-ready'].emit('change');
    assert.equal(dom.ids['pal-control-enable'].disabled, false);
    dom.ids['pal-control-enable'].emit('click'); await flush();
  }
  function draft(text) { dom.ids.prompt.value = text; dom.ids.prompt.emit('input'); }
  function receipt(action, id, executionStatus = 'idle') {
    active(executionStatus, { requestId: id, action, state: 'confirmed', code: action === 'send' ? 'TRANSCRIPT_CONFIRMED' : 'CLI_IDLE_OBSERVED' });
    env.streams.at(-1).dispatch('state', state);
  }
  return { ...env, ...dom, arm, draft, select, receipt, controlToken, storage, snapshot: () => structuredClone(state), failNextSend: () => { failSend = true; }, rejectNextAction: (action, code, patch = {}) => { nextRejection = { action, code, patch }; }, postCalls: () => env.calls.filter((call) => call.options.method === 'POST') };
}

test('Pal control requires confirmation, separates queue/log receipts, and sends a single stop request', async () => {
  const env = await palUiHarness();
  assert.equal(env.ids.send.disabled, true);
  env.draft('尚未启用'); env.ids.composer.emit('submit'); await flush();
  assert.equal(env.postCalls().length, 0);
  await env.arm();
  assert.equal(env.ids.send.disabled, false);
  env.draft('第一行\n第二行'); env.ids.composer.emit('submit'); await flush();
  assert.equal(env.postCalls().length, 1);
  assert.equal(env.ids.prompt.value, '第一行\n第二行');
  env.draft('请检查这个文件'); env.ids.composer.emit('submit'); await flush();
  const send = JSON.parse(env.postCalls().at(-1).options.body);
  assert.equal(send.text, '请检查这个文件');
  assert.equal(env.ids.prompt.value, '请检查这个文件');
  assert.match(env.ids['pal-control-state'].textContent, /已入队.*日志确认/);
  env.receipt('send', send.requestId, 'busy');
  assert.equal(env.ids.prompt.value, '');
  assert.equal(env.ids.stop.disabled, false);
  env.ids.stop.emit('click'); await flush();
  assert.match(env.ids['pal-control-state'].textContent, /已请求中断，等待 CLI 状态/);
  const stop = JSON.parse(env.postCalls().at(-1).options.body);
  assert.equal(env.postCalls().at(-1).url, '/api/profiles/pal-cli-lab/stop');
  assert.equal(stop.controlToken, env.controlToken);
  env.receipt('stop', stop.requestId);
  assert.match(env.ids['pal-control-state'].textContent, /不代表所有工具或子任务已终止/);
  env.ids['pal-control-release'].emit('click'); await flush();
  assert.match(env.ids['pal-control-state'].textContent, /不会因此终止/);
  assert.equal(env.ids.send.disabled, true);
  assert.equal(env.postCalls().filter((call) => call.url.endsWith('/stop')).length, 1);
  assert.doesNotMatch(env.ids['pal-control-state'].textContent, new RegExp(env.controlToken));
});

test('unknown Pal sends retain drafts, never replay a POST, and expose only explicit release', async () => {
  const env = await palUiHarness();
  await env.arm();
  env.failNextSend(); env.draft('保留未知请求'); env.ids.composer.emit('submit'); await flush();
  env.streams.at(-1).onopen();
  assert.equal(env.ids.prompt.value, '保留未知请求');
  assert.match(env.ids['pal-control-state'].textContent, /结果未知/);
  assert.equal(env.ids.send.disabled, true);
  assert.equal(env.ids.stop.disabled, true);
  assert.equal(env.document.getElementById('retry-send').hidden, true);
  assert.equal(env.postCalls().length, 2);
  env.document.getElementById('retry-send').emit('click'); env.ids.composer.emit('submit'); await flush();
  assert.equal(env.postCalls().length, 2);
  await env.select('codex-local');
  env.ids['pal-control-enable'].emit('click'); env.ids.stop.emit('click'); env.ids.composer.emit('submit'); await flush();
  assert.equal(env.postCalls().length, 2);
  assert.equal(env.ids.send.disabled, true);
  await env.select('pal-cli-lab');
  assert.equal(env.ids.prompt.value, '保留未知请求');
  env.ids['pal-control-release'].emit('click'); await flush();
  assert.equal(env.postCalls().at(-1).url, '/api/profiles/pal-cli-lab/disconnect');
  assert.equal(env.calls.some((call) => call.url.includes('claude-spare')), false);
});

test('same-tab lease recovery stores only its token/expiry and clears on release or server restart', async () => {
  const first = await palUiHarness();
  await first.arm();
  first.draft('这段草稿不能进入租约存储');
  const key = 'aimix:pal-control:A:pal-cli-lab';
  assert.equal(first.storage.getItem('aimix:last-profile'), 'pal-cli-lab');
  assert.deepEqual(Object.keys(JSON.parse(first.storage.getItem(key))).sort(), ['controlToken', 'expiresAt']);
  assert.doesNotMatch(first.storage.getItem(key), /草稿/);
  const reloaded = await palUiHarness({ storage: first.storage, state: first.snapshot() });
  assert.equal(reloaded.ids.send.disabled, false);
  assert.equal(reloaded.postCalls().length, 0);
  reloaded.ids['pal-control-release'].emit('click'); await flush();
  assert.equal(first.storage.getItem(key), null);
  assert.equal(first.storage.length, 1); // Only the harmless selected profile remains.
  const old = await palUiHarness(); await old.arm();
  await palUiHarness({ storage: old.storage, instanceId: 'B' });
  assert.equal(old.storage.getItem(key), null);
  assert.equal(old.storage.length, 1);
});

test('an expired owner lease allows explicit renewal but no message or stop before renewal', async () => {
  const expiresAt = Date.now() - 1000;
  const storage = memoryStorage();
  storage.setItem('aimix:pal-control:A:pal-cli-lab', JSON.stringify({ controlToken: 'fixture-control-token-not-an-account', expiresAt }));
  const state = { ...readOnlyProfile('pal-cli-lab'), executionStatus: 'busy', control: { available: true, state: 'expired', expiresAt }, capabilities: { read: true, write: false, stop: false, connect: false, disconnect: true, renew: true } };
  const env = await palUiHarness({ storage, state });
  assert.equal(env.ids.send.disabled, true);
  assert.equal(env.ids.stop.disabled, true);
  assert.equal(env.ids['pal-control-renew'].disabled, false);
  env.draft('续租不应发送的草稿');
  env.ids.composer.emit('submit'); env.ids.stop.emit('click'); await flush();
  assert.equal(env.postCalls().length, 0);
  env.ids['pal-control-renew'].emit('click'); await flush();
  assert.equal(env.postCalls().length, 1);
  assert.equal(env.postCalls()[0].url, '/api/profiles/pal-cli-lab/renew');
  assert.deepEqual(Object.keys(JSON.parse(env.postCalls()[0].options.body)), ['controlToken']);
  assert.equal(env.ids.prompt.value, '续租不应发送的草稿');
  assert.equal(env.ids.stop.disabled, false);
  assert.ok(JSON.parse(storage.getItem(storage.key(0))).expiresAt > Date.now());
});

test('Pal confirmed receipts do not clear drafts edited after queueing', async () => {
  const env = await palUiHarness(); await env.arm();
  env.draft('原请求'); env.ids.composer.emit('submit'); await flush();
  const sent = JSON.parse(env.postCalls().at(-1).options.body);
  env.draft('后来编辑的新草稿');
  env.receipt('send', sent.requestId, 'busy');
  assert.equal(env.ids.prompt.value, '后来编辑的新草稿');
});

test('foreground heartbeat watchdog closes a black-holed stream without replaying any POST', async () => {
  let now = 1000, timerId = 0, errors = 0;
  const timers = new Map();
  const listeners = new Map();
  const document = { visibilityState: 'visible', addEventListener: (type, callback) => listeners.set(type, callback), removeEventListener: (type) => listeners.delete(type) };
  class Clock extends Date { static now() { return now; } }
  const env = harness(() => response(bootstrap('A')), { Date: Clock, document, setTimeout: (callback, delay) => { const id = ++timerId; timers.set(id, { callback, delay }); return id; }, clearTimeout: (id) => timers.delete(id) });
  const client = new env.Client(); await client.bootstrap();
  const stream = client.stream('lab-claude', 0, { error: () => errors++ });
  stream.onopen();
  now += 30000; stream.dispatch('heartbeat', { instanceId: 'A' });
  assert.equal(errors, 0);
  now += 44999;
  assert.equal(stream.closed, false);
  now += 2; [...timers.values()].at(-1).callback();
  assert.equal(stream.closed, true);
  assert.equal(errors, 1);
  assert.equal(timers.size, 0);
  assert.equal(env.calls.some((call) => call.options.method === 'POST'), false);
});

test('stale epoch heartbeat cannot renew liveness or mutate new profile state', async () => {
  const env = harness(() => response(bootstrap('A')));
  const client = new env.Client(); await client.bootstrap();
  let resets = 0;
  const stream = client.stream('lab-codex', 0, { reset: () => resets++ });
  stream.dispatch('heartbeat', { instanceId: 'another-server' });
  assert.equal(stream.closed, true);
  assert.equal(resets, 1);
  assert.equal(client.instanceId, 'A');
});

test('late HTTP snapshots do not overwrite a newer Pal SSE control state', async () => {
  const held = deferred();
  const profile = { ...readOnlyProfile('pal-cli-lab'), executionStatus: 'idle', control: { available: true, state: 'active', expiresAt: Date.now() + 900000 }, capabilities: { read: true, write: true, stop: false, connect: false, disconnect: true } };
  const env = harness((url) => url === '/api/bootstrap' ? response({ ...bootstrap('A'), profiles: [profile] }) : held.promise);
  const client = new env.Client(); await client.bootstrap();
  const stream = client.stream('pal-cli-lab', 0, {});
  const pending = client.action('pal-cli-lab', 'messages', { text: '测试', requestId: 'one', controlToken: 'fixture-token' });
  stream.dispatch('state', { status: 'read-only', control: { ...profile.control, state: 'unknown' }, capabilities: { read: true, write: false, stop: false, connect: false, disconnect: true } });
  held.resolve(response({ ...profile, requestId: 'one', action: 'send' }, 202));
  await pending;
  assert.equal(client.profiles[0].control.state, 'unknown');
  assert.equal(client.profiles[0].capabilities.write, false);
  stream.close();
});

const pairedGateway = () => ({ authenticated: true, transport: 'pc-tls', csrfToken: 'D'.repeat(43), device: {
  id: 'd0d0d0d0-0000-4000-8000-000000000001', label: '我的手机', createdAt: Date.now() - 1000, expiresAt: Date.now() + 86400000
} });

test('remote HTTPS remains gated until a complete paired gateway bootstrap is verified', async () => {
  const invalid = [undefined, { ...pairedGateway(), authenticated: false }, { ...pairedGateway(), transport: 'other' },
    { ...pairedGateway(), csrfToken: 'short' }, { ...pairedGateway(), device: { ...pairedGateway().device, id: 'not-a-uuid' } },
    { ...pairedGateway(), device: { ...pairedGateway().device, label: '长'.repeat(41) } },
    { ...pairedGateway(), device: { ...pairedGateway().device, expiresAt: 'tomorrow' } },
    { ...pairedGateway(), device: { ...pairedGateway().device, expiresAt: undefined } }];
  for (const gateway of invalid) {
    const env = harness(() => response({ ...bootstrap('A'), ...(gateway === undefined ? {} : { gateway }) }), { location: { protocol: 'https:', hostname: 'phone.example' } });
    const client = new env.Client();
    await assert.rejects(client.history('lab-claude', 0), (error) => error.code === 'GATEWAY_NOT_VERIFIED');
    assert.equal(env.calls.length, 0);
    await assert.rejects(client.bootstrap(), (error) => error.code === 'GATEWAY_NOT_VERIFIED');
    assert.throws(() => client.stream('lab-claude', 0, {}));
    assert.throws(() => client.action('lab-claude', 'messages', {}));
    assert.equal(env.calls.length, 1);
    assert.equal(client.gateway, null);
  }
});

test('remembered gateway devices accept an explicit persistent expiry and retain CSRF protection', async () => {
  const gateway = pairedGateway();
  gateway.device.expiresAt = null;
  const env = harness(url => url === '/api/bootstrap' ? response({ ...bootstrap('A'), gateway }) :
    response({ instanceId: 'A', events: [], cursor: 0, status: 'ready' }),
  { location: { protocol: 'https:', hostname: '203.0.113.40' } });
  const client = new env.Client();
  await client.bootstrap();
  assert.equal(client.gateway.device.expiresAt, null);
  await client.action('lab-claude', 'messages', { text: 'fixture', requestId: 'persistent-device' });
  assert.equal(env.calls.at(-1).options.headers['X-AImix-Device-CSRF'], gateway.csrfToken);
  assert.equal(env.calls.at(-1).options.headers['X-AImix-CSRF'], 'csrf-A');
});

test('gateway POSTs keep backend CSRF and add device CSRF; ordinary loopback remains unchanged', async () => {
  for (const hostname of ['phone.example', '127.0.0.1']) {
    const gateway = pairedGateway();
    const env = harness((url) => url === '/api/bootstrap' ? response({ ...bootstrap('A'), gateway }) :
      response({ instanceId: 'A', events: [], cursor: 0, status: 'ready' }), { location: { protocol: 'https:', hostname } });
    const client = new env.Client(); await client.bootstrap();
    await client.history('lab-codex', 0);
    const stream = client.stream('lab-codex', 0, {}); stream.close();
    await client.action('lab-codex', 'messages', { text: 'fixture', requestId: 'one' });
    const headers = env.calls.at(-1).options.headers;
    assert.equal(headers['X-AImix-CSRF'], 'csrf-A');
    assert.equal(headers['X-AImix-Device-CSRF'], gateway.csrfToken);
    assert.equal(env.calls.at(-1).options.credentials, 'same-origin');
    assert.equal(env.calls.at(-1).options.redirect, 'error');
    assert.equal(client.gateway.device.label, gateway.device.label);
    assert.equal(Object.hasOwn(client.gateway, 'csrfToken'), false);
  }
  const local = harness((url) => url === '/api/bootstrap' ? response(bootstrap('A')) : response({ status: 'ready' }));
  const client = new local.Client(); await client.bootstrap();
  await client.action('lab-claude', 'messages', { text: 'local', requestId: 'one' });
  assert.equal(Object.hasOwn(local.calls.at(-1).options.headers, 'X-AImix-Device-CSRF'), false);
  assert.throws(() => client.logoutDevice());
});

test('device-auth 401 closes streams, navigates once and never refreshes or replays the POST', async () => {
  const navigations = [];
  const env = harness((url) => url === '/api/bootstrap' ? response({ ...bootstrap('A'), gateway: pairedGateway() }) :
    response({ error: { code: 'DEVICE_AUTH_REQUIRED', message: 'device expired' } }, 401),
  { location: { protocol: 'https:', hostname: 'phone.example', replace: (url) => navigations.push(url) } });
  const client = new env.Client(); await client.bootstrap();
  const stream = client.stream('lab-claude', 0, {});
  await assert.rejects(client.action('lab-claude', 'messages', { text: 'one', requestId: 'one' }), (error) => error.code === 'DEVICE_AUTH_REQUIRED' && error.uncertain);
  assert.equal(stream.closed, true);
  assert.deepEqual(navigations, ['/gateway/pair']);
  assert.equal(env.calls.length, 2);
  await assert.rejects(client.history('lab-claude', 0));
  await assert.rejects(client.bootstrap());
  assert.throws(() => client.action('lab-claude', 'messages', { text: 'one', requestId: 'one' }));
  assert.equal(env.calls.length, 2);
  assert.equal(navigations.length, 1);
});

test('logout sends exactly one independent POST with both CSRF values and does not control an AI', async () => {
  const held = deferred();
  const env = harness((url) => url === '/api/bootstrap' ? response({ ...bootstrap('A'), gateway: pairedGateway() }) : held.promise,
    { location: { protocol: 'https:', hostname: 'phone.example' } });
  const client = new env.Client(); await client.bootstrap();
  const first = client.logoutDevice(); const second = client.logoutDevice();
  assert.equal(first, second);
  assert.equal(env.calls.length, 2);
  assert.equal(env.calls.at(-1).url, '/gateway/logout');
  assert.deepEqual(JSON.parse(env.calls.at(-1).options.body), {});
  assert.equal(env.calls.at(-1).options.headers['X-AImix-CSRF'], 'csrf-A');
  assert.equal(env.calls.at(-1).options.headers['X-AImix-Device-CSRF'], 'D'.repeat(43));
  held.resolve(response({ ok: true })); await first;
  assert.equal(client.logoutState, 'done');
  assert.throws(() => client.action('lab-claude', 'stop'));
  const unknown = harness((url) => url === '/api/bootstrap' ? response({ ...bootstrap('A'), gateway: pairedGateway() }) : Promise.reject(new Error('lost response')),
    { location: { protocol: 'https:', hostname: 'phone.example' } });
  const uncertain = new unknown.Client(); await uncertain.bootstrap();
  await assert.rejects(uncertain.logoutDevice());
  await assert.rejects(uncertain.logoutDevice());
  assert.equal(uncertain.logoutState, 'unknown');
  assert.equal(unknown.calls.length, 2);
});

test('gateway UI displays text-only device metadata and preserves records on unknown logout', async () => {
  const dom = mockDocument(); const navigations = []; const storage = memoryStorage();
  Object.defineProperty(dom.document, 'cookie', { get() { throw new Error('cookie access forbidden'); } });
  const gateway = pairedGateway(); gateway.device.label = '<b>Phone</b>';
  const env = harness((url) => {
    if (url === '/api/bootstrap') return response({ ...bootstrap('A'), gateway, profiles: [{ id: 'lab-claude', label: '本地测试', provider: 'claude', kind: 'fixture', status: 'ready' }] });
    if (url === '/gateway/logout') throw new Error('unknown logout');
    return response({ instanceId: 'A', events: [{ seq: 1, sourceId: 'lab-claude', role: 'assistant', text: '保留既有记录' }], cursor: 1, status: 'ready' });
  }, { document: dom.document, window: { addEventListener() {} }, sessionStorage: storage, location: { protocol: 'https:', hostname: 'phone.example', replace: (url) => navigations.push(url) }, setTimeout: () => 1, clearTimeout() {} });
  vm.runInContext(appSource, env.context); await flush(); env.streams.at(-1).onopen();
  assert.equal(dom.ids['gateway-device'].hidden, false);
  assert.equal(dom.ids['gateway-device-label'].textContent, '<b>Phone</b>');
  assert.equal([...storage.values.values()].some((value) => value.includes(gateway.csrfToken)), false);
  dom.ids.prompt.value = '保留草稿'; dom.ids.prompt.emit('input');
  dom.ids['gateway-logout'].emit('click'); dom.ids['gateway-logout'].emit('click'); await flush();
  assert.equal(env.calls.filter((call) => call.options.method === 'POST').length, 1);
  assert.equal(env.calls.filter((call) => call.options.method === 'POST')[0].url, '/gateway/logout');
  assert.equal(dom.ids.prompt.value, '保留草稿');
  assert.match(dom.ids.conversation.textContent, /保留既有记录/);
  assert.equal(dom.ids.send.disabled, true);
  assert.equal(dom.ids['gateway-check'].hidden, false);
  assert.match(dom.ids['gateway-auth-status'].textContent, /没有重试/);
  const count = env.calls.length;
  dom.ids['gateway-logout'].emit('click'); dom.ids.replay.emit('click'); await flush();
  assert.equal(env.calls.length, count);
  dom.ids['gateway-check'].emit('click');
  assert.deepEqual(navigations, ['/']);
});

test('a recoverable Pal control fault keeps the owner token only for explicit disconnect', async () => {
  const first = await palUiHarness(); await first.arm();
  const fault = first.snapshot();
  fault.control.state = 'error';
  fault.capabilities = { read: true, write: false, stop: false, connect: false, disconnect: true, renew: false };
  first.streams.at(-1).dispatch('state', fault);
  assert.equal(first.ids.send.disabled, true);
  assert.equal(first.ids.stop.disabled, true);
  assert.equal(first.ids['pal-control-renew'].disabled, true);
  assert.equal(first.ids['pal-control-release'].disabled, false);
  const restored = await palUiHarness({ state: fault, storage: first.storage });
  assert.equal(restored.ids['pal-control-release'].disabled, false);
  restored.ids['pal-control-release'].emit('click'); await flush();
  assert.equal(restored.postCalls().length, 1);
  assert.equal(restored.postCalls()[0].url, '/api/profiles/pal-cli-lab/disconnect');
  assert.equal(JSON.parse(restored.postCalls()[0].options.body).controlToken, restored.controlToken);
});

test('a lease-expired 403 at the stop boundary preserves ownership for explicit renewal', async () => {
  const env = await palUiHarness(); await env.arm();
  env.receipt('send', 'already-observed-input', 'busy');
  env.rejectNextAction('stop', 'CONTROL_LEASE_EXPIRED', {
    control: { state: 'expired' },
    capabilities: { write: false, stop: false, connect: false, disconnect: true, renew: true }
  });
  env.ids.stop.emit('click'); await flush(); env.streams.at(-1).onopen();
  assert.equal(env.ids.send.disabled, true);
  assert.equal(env.ids.stop.disabled, true);
  assert.equal(env.ids['pal-control-renew'].disabled, false);
  assert.equal(env.ids['pal-control-release'].disabled, false);
  const saved = JSON.parse(env.storage.getItem('aimix:pal-control:A:pal-cli-lab'));
  assert.equal(saved.controlToken, env.controlToken);
  assert.equal(env.postCalls().filter((call) => call.url.endsWith('/stop')).length, 1);
  env.ids['pal-control-renew'].emit('click'); await flush();
  assert.equal(env.postCalls().at(-1).url, '/api/profiles/pal-cli-lab/renew');
  assert.equal(JSON.parse(env.postCalls().at(-1).options.body).controlToken, env.controlToken);
  assert.equal(env.ids.stop.disabled, false);
});

test('backend and gateway CSRF 403 responses preserve the owner token without replaying input', async () => {
  for (const code of ['CSRF_REQUIRED', 'DEVICE_CSRF_REQUIRED']) {
    const env = await palUiHarness(); await env.arm();
    env.rejectNextAction('send', code);
    env.draft('被拒绝后保留的草稿'); env.ids.composer.emit('submit');
    await flush(); env.streams.at(-1).onopen();
    assert.equal(env.ids.prompt.value, '被拒绝后保留的草稿');
    assert.equal(env.postCalls().filter((call) => call.url.endsWith('/messages')).length, 1);
    assert.equal(JSON.parse(env.storage.getItem('aimix:pal-control:A:pal-cli-lab')).controlToken, env.controlToken);
    assert.equal(env.ids['pal-control-release'].disabled, false);
    env.ids['pal-control-release'].emit('click'); await flush();
    assert.equal(env.postCalls().at(-1).url, '/api/profiles/pal-cli-lab/disconnect');
    assert.equal(JSON.parse(env.postCalls().at(-1).options.body).controlToken, env.controlToken);
  }
});

test('explicit invalid-owner or disconnected codes still forget the local control token', async () => {
  for (const code of ['CONTROL_TOKEN_INVALID', 'CONTROL_NOT_CONNECTED']) {
    const env = await palUiHarness(); await env.arm();
    env.rejectNextAction('send', code);
    env.draft('明确撤销的请求'); env.ids.composer.emit('submit');
    await flush(); env.streams.at(-1).onopen();
    assert.equal(env.storage.getItem('aimix:pal-control:A:pal-cli-lab'), null);
    assert.equal(env.ids.send.disabled, true);
    assert.equal(env.ids['pal-control-release'].hidden, true);
    assert.equal(env.ids.prompt.value, '明确撤销的请求');
  }
});

const screenProfile = () => ({ ...readOnlyProfile('pal-cli-lab'), capabilities: { read: true, write: false, screen: true } });
const snapshot = (instanceId = 'A') => ({ profileId: 'pal-cli-lab', instanceId, capturedAt: Date.now(), screen: {
  text: '<script>文字</script>\n**不是 Markdown** https://example.com', columns: 120, rows: 24, clipped: true, cursor: { x: 0, y: 1 }
} });

test('screen is an explicit read-only Pal capability and never works for Codex, 备用号 or fixtures', async () => {
  const env = harness((url) => url === '/api/bootstrap' ? response({ ...bootstrap('A'), profiles: [screenProfile(), { ...readOnlyProfile('codex-local'), capabilities: { read: true, write: false, screen: true } }] }) : response(snapshot()));
  const client = new env.Client(); await client.bootstrap();
  const result = await client.screen('pal-cli-lab');
  assert.equal(result.screen.text, snapshot().screen.text);
  assert.equal(env.calls.at(-1).url, '/api/profiles/pal-cli-lab/screen');
  assert.equal(env.calls.at(-1).options.method, 'GET');
  assert.equal(Object.hasOwn(env.calls.at(-1).options, 'body'), false);
  const count = env.calls.length;
  for (const id of ['codex-local', 'claude-spare', 'lab-claude']) await assert.rejects(client.screen(id));
  client.updateProfile('pal-cli-lab', { capabilities: { read: true, write: false, screen: false } });
  await assert.rejects(client.screen('pal-cli-lab'));
  assert.equal(env.calls.length, count);
});

test('screen rejects wrong identity, epoch and oversized or invalid geometry before exposing text', async () => {
  let payload = snapshot();
  const env = harness((url) => url === '/api/bootstrap' ? response({ ...bootstrap('A'), profiles: [screenProfile()] }) : response(payload));
  const client = new env.Client(); await client.bootstrap();
  for (const wrong of [
    { ...snapshot(), profileId: 'claude-spare' }, { ...snapshot(), sourceId: 'codex-local' }, { ...snapshot(), instanceId: 'old-instance' },
    { ...snapshot(), capturedAt: NaN }, { ...snapshot(), screen: { ...snapshot().screen, text: 'x'.repeat(24101) } },
    { ...snapshot(), screen: { ...snapshot().screen, columns: 241 } }, { ...snapshot(), screen: { ...snapshot().screen, rows: 101 } },
    { ...snapshot(), screen: { ...snapshot().screen, cursor: { x: 120, y: 0 } } }
  ]) { payload = wrong; await assert.rejects(client.screen('pal-cli-lab')); }
});

test('screen cancellation and an instance change discard late successful responses', async () => {
  let instanceId = 'A';
  const held = deferred();
  const env = harness((url) => url === '/api/bootstrap' ? response({ ...bootstrap(instanceId), profiles: [screenProfile()] }) : held.promise);
  const client = new env.Client(); await client.bootstrap();
  const cancelled = new AbortController(); cancelled.abort();
  await assert.rejects(client.screen('pal-cli-lab', { signal: cancelled.signal }), (error) => error.code === 'REQUEST_CANCELLED');
  assert.equal(env.calls.length, 1);
  const controller = new AbortController();
  const pending = client.screen('pal-cli-lab', { signal: controller.signal });
  controller.abort();
  held.resolve(response(snapshot()));
  await assert.rejects(pending, (error) => error.code === 'REQUEST_CANCELLED');
  const later = deferred();
  const next = harness((url) => url === '/api/bootstrap' ? response({ ...bootstrap(instanceId), profiles: [screenProfile()] }) : later.promise);
  const other = new next.Client(); await other.bootstrap();
  const old = other.screen('pal-cli-lab');
  instanceId = 'B'; await other.bootstrap();
  later.resolve(response(snapshot('A')));
  await assert.rejects(old, (error) => error.code === 'SCREEN_STALE');
});

async function screenUiHarness() {
  const dom = mockDocument(); const storage = memoryStorage();
  dom.ids['window-preview'].hidden = true;
  let instanceId = 'A';
  let nextMode = 'ok';
  const pending = [];
  const env = harness((url, options) => {
    if (url === '/api/bootstrap') return response({ ...bootstrap(instanceId), profiles: [screenProfile(), readOnlyProfile('codex-local')] });
    if (url.endsWith('/screen')) {
      const payload = snapshot(instanceId);
      if (nextMode === 'fail') throw new Error('network unavailable');
      if (nextMode === 'hold') { const held = deferred(); pending.push({ ...held, payload, signal: options.signal }); return held.promise; }
      return response(payload);
    }
    return response({ instanceId, status: 'read-only', events: [], cursor: 0, capabilities: url.includes('pal-cli-lab') ? screenProfile().capabilities : readOnlyProfile('codex-local').capabilities });
  }, { document: dom.document, window: { addEventListener() {} }, sessionStorage: storage, setTimeout: () => 1, clearTimeout() {} });
  vm.runInContext(appSource, env.context); await flush(); env.streams.at(-1).onopen();
  async function select(id) {
    dom.document.querySelector('.profiles').children.find((button) => button.dataset.profile === id).emit('click');
    await flush(); env.streams.at(-1).onopen();
  }
  await select('pal-cli-lab');
  const button = dom.document.querySelectorAll('[data-view]').find((entry) => entry.dataset.view === 'window');
  button.emit('click');
  return { ...env, ...dom, storage, pending, select, windowButton: button,
    mode: (value) => { nextMode = value; }, restart: async () => { instanceId = 'B'; env.streams.at(-1).dispatch('heartbeat', { instanceId }); await flush(); env.streams.at(-1).onopen(); },
    screenCalls: () => env.calls.filter((call) => call.url.endsWith('/screen')) };
}

test('screen UI never auto-reads, renders literal text, and clears content on failure or cancellation', async () => {
  const env = await screenUiHarness();
  const read = env.document.getElementById('screen-read');
  const cancel = env.document.getElementById('screen-cancel');
  const text = env.document.getElementById('screen-text');
  const status = env.document.getElementById('screen-status');
  assert.equal(env.windowButton.textContent, '终端快照');
  assert.equal(env.screenCalls().length, 0);
  read.emit('click'); await flush();
  assert.equal(env.screenCalls().length, 1);
  assert.equal(text.textContent, snapshot().screen.text);
  assert.equal(text.children.length, 0);
  assert.match(env.document.getElementById('screen-meta').textContent, /内容已裁剪/);
  assert.match(status.textContent, /不会自动更新/);
  assert.equal([...env.storage.values.values()].some((value) => value.includes('<script>')), false);
  env.mode('fail'); read.emit('click'); await flush();
  assert.equal(text.textContent, '');
  assert.equal(env.document.getElementById('screen-meta').textContent, '');
  assert.match(status.textContent, /未获得当前快照/);
  env.mode('hold'); read.emit('click');
  const held = env.pending.at(-1);
  read.emit('click'); assert.equal(env.pending.length, 1);
  cancel.emit('click');
  assert.equal(held.signal.aborted, true);
  held.resolve(response(held.payload)); await flush();
  assert.equal(text.textContent, '');
  assert.match(status.textContent, /已取消本页读取/);
  assert.equal(env.calls.some((call) => call.options.method === 'POST'), false);
});

test('screen UI discards old profile and instance responses and never presents a disconnected snapshot as current', async () => {
  const env = await screenUiHarness();
  const read = env.document.getElementById('screen-read');
  const text = env.document.getElementById('screen-text');
  env.mode('hold'); read.emit('click'); const oldProfile = env.pending.at(-1);
  await env.select('codex-local');
  oldProfile.resolve(response(oldProfile.payload)); await flush();
  assert.equal(text.textContent, '');
  assert.equal(env.windowButton.textContent, '窗口示意');
  assert.equal(env.windowButton.hidden, true); assert.equal(env.windowButton.disabled, true);
  assert.equal(env.ids['window-preview'].hidden, true); assert.equal(env.ids.conversation.hidden, false);
  env.windowButton.emit('click');
  assert.equal(env.ids['window-preview'].hidden, true, 'a hidden Codex view cannot be opened by a stale click');
  assert.doesNotMatch(env.ids['window-preview'].textContent, /<script>/);
  await env.select('pal-cli-lab');
  read.emit('click'); const oldInstance = env.pending.at(-1);
  await env.restart();
  oldInstance.resolve(response(oldInstance.payload)); await flush();
  assert.equal(text.textContent, '');
  env.mode('ok'); read.emit('click'); await flush();
  assert.notEqual(text.textContent, '');
  env.streams.at(-1).onerror();
  assert.equal(text.textContent, '');
  assert.match(env.document.getElementById('screen-status').textContent, /连接中断/);
});

test('Codex desktop and waiting workspace expose only the conversation view', async () => {
  for (const codexAvailable of [true, false]) {
    const env = await productionWorkspaceHarness({ codexAvailable });
    const [text, preview] = env.document.querySelectorAll('[data-view]');
    assert.equal(preview.hidden, true); assert.equal(preview.disabled, true);
    assert.equal(env.ids.conversation.hidden, false); assert.equal(env.ids['window-preview'].hidden, true);
    assert.equal(text.attributes['aria-pressed'], 'true'); assert.equal(preview.attributes['aria-pressed'], 'false');
    assert.equal(env.ids['window-preview'].className.split(' ').includes('screen-mode'), false);
    preview.emit('click');
    assert.equal(env.ids.conversation.hidden, false); assert.equal(env.ids['window-preview'].hidden, true);
    assert.equal(env.calls.some(call => call.url.endsWith('/screen')), false);
    await env.emit('pagehide');
  }
});

test('offline Codex demonstration also hides its window illustration and returns to the conversation', () => {
  const dom = mockDocument(), profiles = dom.document.querySelector('.profiles');
  for (const id of ['demo-claude', 'demo-codex']) {
    const button = dom.document.createElement('button'); button.dataset.profile = id; profiles.append(button);
  }
  const context = vm.createContext({ document: dom.document, location: { protocol: 'file:' }, setTimeout: () => 1, clearTimeout() {} });
  vm.runInContext(appSource, context);
  const preview = dom.document.querySelectorAll('[data-view]')[1];
  preview.emit('click'); assert.equal(dom.ids['window-preview'].hidden, false);
  profiles.children[1].emit('click');
  assert.equal(preview.hidden, true); assert.equal(preview.disabled, true);
  assert.equal(dom.ids['window-preview'].hidden, true); assert.equal(dom.ids.conversation.hidden, false);
  preview.emit('click'); assert.equal(dom.ids['window-preview'].hidden, true);
});

test('Claude view buttons preserve drafts and require explicit snapshot reads while Codex selection cancels the preview', async () => {
  const first = claudeWindowProfile('a'), held = deferred();
  const env = await productionWorkspaceHarness({ claudeProfiles: [first], catalogAvailable: true,
    extraRoutes: url => url.endsWith('/screen') ? held.promise : null });
  const [text, preview] = env.document.querySelectorAll('[data-view]');
  env.items('pal-cli-lab')[0].emit('click'); await flush(); env.streams.at(-1).onopen();
  assert.equal(preview.hidden, false); assert.equal(preview.disabled, false);
  assert.equal(env.ids['window-preview'].className.split(' ').includes('screen-mode'), true);
  assert.equal(env.ids['window-preview'].dataset.profile, first.id);
  env.ids.prompt.value = '切换视图时保留草稿'; env.ids.prompt.emit('input');
  preview.emit('click');
  assert.equal(env.ids['window-preview'].hidden, false); assert.equal(env.ids.conversation.hidden, true);
  assert.equal(env.calls.some(call => call.url.endsWith('/screen')), false);
  text.emit('click');
  assert.equal(env.ids.prompt.value, '切换视图时保留草稿');
  assert.equal(env.ids.conversation.hidden, false);
  preview.emit('click');
  env.document.getElementById('screen-read').emit('click'); await flush();
  assert.equal(env.calls.filter(call => call.url.endsWith('/screen')).length, 1);
  const oldText = env.document.getElementById('screen-text');
  env.items('codex').find(node => node.dataset.profile === 'codex-' + codexIds[0]).emit('click');
  await flush(); env.streams.at(-1).onopen();
  assert.equal(preview.hidden, true); assert.equal(preview.disabled, true);
  assert.equal(env.ids['window-preview'].hidden, true); assert.equal(env.ids.conversation.hidden, false);
  held.resolve(response({ ...snapshot('P'), profileId: first.id, sourceId: first.id, conversationId: first.conversationId }));
  await flush(); assert.equal(oldText.textContent, '');
  env.items('pal-cli-lab')[0].emit('click'); await flush(); env.streams.at(-1).onopen();
  assert.equal(env.ids.conversation.hidden, false, 'returning to Claude does not reopen the old snapshot view');
  assert.equal(env.ids.prompt.value, '切换视图时保留草稿');
  assert.equal(env.calls.filter(call => call.url.endsWith('/screen')).length, 1);
  await env.emit('pagehide');
});

test('Pal header distinguishes unknown, fault, expiry and active/pending lease states', async () => {
  const env = await palUiHarness(); await env.arm();
  const original = env.snapshot();
  for (const [state, label] of [['unknown', '控制待确认'], ['error', '控制校验失败'], ['expired', '控制已到期'], ['pending', '控制已启用'], ['active', '控制已启用'], ['disconnected', '控制未启用']]) {
    env.streams.at(-1).dispatch('state', { ...original, control: { ...original.control, state } });
    assert.match(env.document.querySelector('.demo-pill').textContent, new RegExp(label));
  }
});

test('gateway labels accept the same 40 Unicode code points as DeviceStore', async () => {
  const gateway = pairedGateway(); gateway.device.label = '😀'.repeat(40);
  const env = harness(() => response({ ...bootstrap('A'), gateway }), { location: { protocol: 'https:', hostname: 'phone.example' } });
  const client = new env.Client(); await client.bootstrap();
  assert.equal(client.gateway.device.label, gateway.device.label);
});

const claudeConsoleProfile = (id, extra = {}) => ({ id, label: id === 'pal-cli-lab--ffffffffffffffffffffffff' ? 'Claude Pal 第二窗口' : 'Claude Pal', kind: 'real', provider: 'claude',
  source: 'explicit-local-transcript', protected: false, status: 'read-only', executionStatus: 'idle',
  control: { available: true, kind: 'claude-console', mode: 'direct', state: 'ready' },
  capabilities: { read: true, write: true, stop: false, screen: true, command: true, selectProject: true, previewProject: true, closePanel: false, connect: false, disconnect: false, renew: false },
  ...(id.startsWith('pal-cli-lab--') ? { accountProfileId: 'pal-cli-lab', windowId: id.slice(13), window: { id: id.slice(13), running: true }, conversationId: 'ffffffff-ffff-4fff-8fff-ffffffffffff' } : {}), ...extra });

const claudeTestPanel = (requestId, state = 'open') => ({ command: 'usage', requestId, state, capturedAt: 1793000000289,
  screen: { text: 'Current session\n17% used\nCurrent week (all models)\n65% used\n<script>literal</script>', columns: 100, rows: 6, clipped: false, cursor: null },
  usage: { session: { usedPercent: 17, remainingPercent: 17, resetText: 'Resets 7:40pm (Etc/UTC)' }, week: { usedPercent: 65, remainingPercent: 65, resetText: 'Resets Oct 29, 6am (Etc/UTC)' } } });
const claudeTestProjects = (id, currentPath = 'C:\\Work') => ({ profileId: id, currentPath, truncated: false, defaultPath: 'C:\\Users\\fixture\\Desktop\\',
  projects: [{ id: 'project-' + (id === 'pal-cli-lab' ? 'a' : 'd').repeat(32), name: 'Work', path: 'C:\\Work', current: currentPath === 'C:\\Work', lastUsedAt: 1, selectable: true, blockedReason: null },
    { id: 'project-' + (id === 'pal-cli-lab' ? 'b' : 'e').repeat(32), name: '<App>', path: 'C:\\App', current: currentPath === 'C:\\App', lastUsedAt: 2, selectable: true, blockedReason: null },
    { id: 'project-' + (id === 'pal-cli-lab' ? 'c' : 'f').repeat(32), name: 'Blocked', path: 'C:\\Blocked', current: false, lastUsedAt: 3, selectable: false, blockedReason: '项目配置可能改变原环境' }] });

async function claudeDirectUiHarness(options = {}) {
  const dom = mockDocument(); const storage = options.storage || memoryStorage();
  const states = options.states || new Map(['pal-cli-lab', 'pal-cli-lab--ffffffffffffffffffffffff'].map((id) => [id, claudeConsoleProfile(id)]));
  const previewed = new Map();
  let instanceId = options.instanceId || 'A', serial = 0, failSend = null, heldSend = null, screenFailure = false, dropNextClose = false;
  function ready(id, executionStatus = 'idle', lastAction) {
    const state = { ...states.get(id), executionStatus,
      control: { available: true, kind: 'claude-console', mode: 'direct', state: 'ready', ...(lastAction ? { lastAction } : {}) },
      capabilities: { read: true, write: executionStatus === 'idle', stop: executionStatus === 'busy', screen: true, command: executionStatus === 'idle', selectProject: executionStatus === 'idle', previewProject: true, closePanel: false, connect: false, disconnect: false, renew: false } };
    states.set(id, state); return state;
  }
  const env = harness((url, request) => {
    if (url === '/api/bootstrap') return response({ ...bootstrap(instanceId), profiles: [...states.values()] });
    const id = url.split('/')[3], state = states.get(id);
    assert.ok(state);
    if (url.endsWith('/screen')) {
      if (screenFailure) throw new Error('screen unavailable');
      return response(state.control.panel ? { ...state, ...snapshot(instanceId), profileId: id, control: state.control, panel: state.control.panel, screen: state.control.panel.screen } :
        { ...snapshot(instanceId), profileId: id, screen: { ...snapshot().screen, text: 'terminal-' + id, columns: 100 } });
    }
    if (url.endsWith('/projects')) return response({ ...claudeTestProjects(id, state.currentPath), instanceId });
    if (request.method === 'GET') return response({ ...state, instanceId, events: [{ seq: 1, sourceId: id, role: 'assistant', text: 'history-' + id }], cursor: 1 });
    const body = JSON.parse(request.body), action = url.endsWith('/messages') ? 'send' : url.split('/').at(-1);
    if (action === 'preview-project') {
      assert.deepEqual(Object.keys(body), ['path']);
      if (body.path.includes('Blocked')) return response({ error: { code: 'PROJECT_ENVIRONMENT_CHANGE', message: '目标项目配置可能改变网络，未切换。' } }, 403);
      const project = { id: 'project-' + '9'.repeat(32), name: 'New folder', path: body.path, current: false, lastUsedAt: 0, selectable: true, blockedReason: null };
      previewed.set(id, project); return response({ profileId: id, project, instanceId });
    }
    assert.ok(['send', 'stop', 'acknowledge', 'command', 'close-panel', 'select-project'].includes(action));
    assert.deepEqual(Object.keys(body).sort(), action === 'send' ? ['requestId', 'text'] : action === 'command' ? body.command === 'effort' ? ['command', 'level', 'requestId'] : ['command', 'requestId'] : action === 'close-panel' ? ['panelRequestId', 'requestId'] : action === 'select-project' ? ['projectId', 'requestId', 'trustSelectedProject'] : ['requestId']);
    if (action === 'acknowledge') {
      if (state.control.panel) {
        const panel = { ...state.control.panel, state: 'open' };
        const next = { ...state, control: { ...state.control, state: 'panel', panel, lastAction: { requestId: body.requestId, action, state: 'confirmed', code: 'ACKNOWLEDGED' } }, capabilities: { ...state.capabilities, closePanel: true } };
        states.set(id, next); return response({ ...next, instanceId, requestId: body.requestId, action });
      }
      return response({ ...ready(id, state.executionStatus, { requestId: body.requestId, action, state: 'confirmed', code: 'ACKNOWLEDGED' }), instanceId, requestId: body.requestId, action });
    }
    if (action === 'select-project') {
      const project = [...claudeTestProjects(id, state.currentPath).projects, previewed.get(id)].find((item) => item?.id === body.projectId); assert.ok(project?.selectable && !project.current);
      const next = { ...ready(id), currentPath: project.path }; states.set(id, next);
      return response({ ...next, instanceId, requestId: body.requestId, action, project });
    }
    if (action === 'command') {
      if (body.command === 'effort') {
        const next = ready(id, 'idle', { requestId: body.requestId, action, state: 'confirmed', code: 'EFFORT_CHANGED' });
        next.control.effort = { level: body.level, confirmed: true, sessionOnly: body.level === 'max' }; states.set(id, next);
        return response({ ...next, instanceId, requestId: body.requestId, action, command: 'effort', applied: true });
      }
      assert.equal(body.command, 'usage');
      if (heldSend) return heldSend.promise;
      if (failSend === 'before') { failSend = null; throw new Error('command not delivered'); }
      const panel = claudeTestPanel(body.requestId, failSend ? 'unknown' : 'open');
      const next = { ...state, executionStatus: 'unknown', control: { ...state.control, state: failSend ? 'unknown' : 'panel', panel,
        lastAction: { requestId: body.requestId, action, state: failSend ? 'unknown' : 'confirmed' } },
        capabilities: { ...state.capabilities, write: false, stop: false, command: false, selectProject: false, closePanel: !failSend } };
      states.set(id, next);
      if (failSend) { failSend = null; throw new Error('command reply lost'); }
      return response({ ...next, panel, instanceId, requestId: body.requestId, action });
    }
    if (action === 'close-panel') {
      assert.equal(body.panelRequestId, state.control.panel.requestId);
      const next = ready(id);
      if (dropNextClose) { dropNextClose = false; throw new Error('closed reply lost'); }
      return response({ ...next, instanceId, requestId: body.requestId, panelRequestId: body.panelRequestId, action });
    }
    if (action === 'send' && heldSend) return heldSend.promise;
    if (action === 'send' && failSend === 'before') { failSend = null; throw new Error('request not delivered'); }
    const next = { ...state, control: { ...state.control, state: failSend ? 'unknown' : 'pending',
      lastAction: { requestId: body.requestId, action, state: failSend ? 'unknown' : 'queued', code: failSend ? 'INPUT_UNKNOWN' : 'QUEUED' } },
      capabilities: { ...state.capabilities, write: false, stop: false } };
    states.set(id, next);
    if (failSend) { failSend = null; throw new Error('response lost after input'); }
    return response({ ...next, instanceId, requestId: body.requestId, action }, 202);
  }, { document: dom.document, window: { addEventListener() {} }, sessionStorage: storage, localStorage: memoryStorage(),
    crypto: { randomUUID: () => 'claude-request-' + (++serial) }, setTimeout: () => 1, clearTimeout() {} });
  vm.runInContext(appSource, env.context); await flush(); env.streams.at(-1).onopen();
  async function select(id) { dom.document.querySelector('.profiles').children.find((button) => button.dataset.profile === id).emit('click'); await flush(); env.streams.at(-1).onopen(); }
  function draft(text) { dom.ids.prompt.value = text; dom.ids.prompt.emit('input'); }
  function receipt(id, action, requestId, executionStatus = 'idle') { env.streams.at(-1).dispatch('state', { ...ready(id, executionStatus, { requestId, action, state: 'confirmed', code: action === 'send' ? 'TRANSCRIPT_CONFIRMED' : 'CLI_IDLE_OBSERVED' }), sourceId: id, instanceId }); }
  return { ...env, ...dom, storage, states, ready, select, draft, receipt, postCalls: () => env.calls.filter((call) => call.options.method === 'POST'),
    failNextSend: (kind = 'server') => { failSend = kind; }, holdSend: () => (heldSend = deferred()), restart: (next) => { instanceId = next; },
    failScreen: () => { screenFailure = true; }, dropClose: () => { dropNextClose = true; } };
}

test('explicit Claude Pal and 第二窗口 bindings are directly usable without leases, tokens or enable requests', async () => {
  const storage = memoryStorage(); storage.setItem('aimix:pal-control:A:pal-cli-lab', JSON.stringify({ controlToken: 'obsolete', expiresAt: Date.now() + 900000 }));
  const env = await claudeDirectUiHarness({ storage });
  for (const id of ['pal-cli-lab', 'pal-cli-lab--ffffffffffffffffffffffff']) {
    await env.select(id);
    assert.equal(env.ids.send.disabled, false);
    for (const control of ['pal-control-toggle', 'pal-control-renew', 'pal-control-release', 'pal-control-confirm']) assert.equal(env.ids[control].hidden, true);
    assert.doesNotMatch(env.ids['pal-control-state'].textContent, /租约|授权|启用|续期|15 分钟/);
    env.ids['pal-control-enable'].emit('click'); env.ids['pal-control-toggle'].emit('click'); await flush();
  }
  assert.equal(env.postCalls().length, 0);
  assert.equal(storage.getItem('aimix:pal-control:A:pal-cli-lab'), null);
  const refreshed = await claudeDirectUiHarness({ storage, states: env.states });
  assert.equal(refreshed.ids.send.disabled, false);
  assert.match(refreshed.ids['session-title'].textContent, /第二窗口/);
});

test('Claude windows isolate drafts, transcripts and terminal snapshot results', async () => {
  const env = await claudeDirectUiHarness(); await env.select('pal-cli-lab');
  env.draft('Pal 草稿'); const old = env.streams.at(-1);
  await env.select('pal-cli-lab--ffffffffffffffffffffffff'); assert.equal(env.ids.prompt.value, '');
  env.draft('第二窗口 草稿');
  old.dispatch('transcript', { seq: 2, sourceId: 'pal-cli-lab', role: 'assistant', text: 'cross-account text' });
  env.streams.at(-1).dispatch('transcript', { seq: 2, sourceId: 'pal-cli-lab', role: 'assistant', text: 'cross-account text' });
  assert.doesNotMatch(env.ids.conversation.textContent, /cross-account/);
  assert.match(env.ids.conversation.textContent, /history-pal-cli-lab--ffffffffffffffffffffffff/);
  assert.equal(env.calls.some((call) => call.url.endsWith('/screen')), false);
  env.document.getElementById('screen-read').emit('click'); await flush();
  assert.equal(env.calls.at(-1).url, '/api/profiles/pal-cli-lab--ffffffffffffffffffffffff/screen');
  assert.match(env.document.getElementById('screen-text').textContent, /terminal-pal-cli-lab--ffffffffffffffffffffffff/);
  await env.select('pal-cli-lab'); assert.equal(env.ids.prompt.value, 'Pal 草稿');
  assert.equal(env.document.getElementById('screen-text').textContent, '');
  await env.select('pal-cli-lab--ffffffffffffffffffffffff'); assert.equal(env.ids.prompt.value, '第二窗口 草稿');
});

test('direct Claude sends validate single lines and clear only the matching confirmed draft', async () => {
  const env = await claudeDirectUiHarness(); await env.select('pal-cli-lab--ffffffffffffffffffffffff');
  env.draft('first\nsecond'); env.ids.composer.emit('submit'); await flush(); assert.equal(env.postCalls().length, 0);
  env.draft('请回复测试成功 😀'); env.ids.composer.emit('submit'); await flush();
  const sent = JSON.parse(env.postCalls().at(-1).options.body);
  assert.deepEqual(Object.keys(sent).sort(), ['requestId', 'text']); assert.equal(env.ids.prompt.value, sent.text);
  env.receipt('pal-cli-lab--ffffffffffffffffffffffff', 'send', 'wrong-id', 'busy'); assert.equal(env.ids.prompt.value, sent.text);
  env.receipt('pal-cli-lab--ffffffffffffffffffffffff', 'send', sent.requestId, 'busy'); assert.equal(env.ids.prompt.value, '');
  assert.equal(env.ids.stop.disabled, false);
  env.ids.stop.emit('click'); await flush(); env.ids.stop.emit('click'); await flush();
  assert.equal(env.postCalls().filter((call) => call.url.endsWith('/stop')).length, 1);
  const stopped = JSON.parse(env.postCalls().at(-1).options.body);
  env.receipt('pal-cli-lab--ffffffffffffffffffffffff', 'stop', stopped.requestId);
  assert.equal(env.ids.send.disabled, false); assert.match(env.ids['pal-control-state'].textContent, /不代表所有工具或子任务已终止/);
});

test('unknown Claude input is never replayed and recovery uses only the original observed request', async () => {
  for (const kind of ['server', 'before']) {
    const env = await claudeDirectUiHarness(); await env.select('pal-cli-lab--ffffffffffffffffffffffff');
    env.failNextSend(kind); env.draft('未知时保留'); env.ids.composer.emit('submit'); await flush(); env.streams.at(-1).onopen();
    const sent = JSON.parse(env.postCalls().at(-1).options.body);
    assert.equal(env.ids.prompt.value, sent.text); assert.equal(env.ids.send.disabled, true);
    const acknowledge = env.document.getElementById('codex-acknowledge'); assert.equal(acknowledge.hidden, false);
    env.ids.composer.emit('submit'); env.ids.stop.emit('click'); await flush(); assert.equal(env.postCalls().length, 1);
    acknowledge.emit('click'); await flush(); env.streams.at(-1).onopen();
    assert.deepEqual(JSON.parse(env.postCalls().at(-1).options.body), { requestId: sent.requestId });
    assert.equal(env.postCalls().at(-1).url, '/api/profiles/pal-cli-lab--ffffffffffffffffffffffff/acknowledge');
    assert.equal(env.ids.send.disabled, false); assert.equal(env.ids.prompt.value, sent.text);
    assert.equal(env.postCalls().filter((call) => call.url.endsWith('/messages')).length, 1);
  }
});

test('Claude late input receipts do not switch windows or overwrite a newly edited draft', async () => {
  const env = await claudeDirectUiHarness(); await env.select('pal-cli-lab');
  const held = env.holdSend(); env.draft('Pal submitted'); env.ids.composer.emit('submit'); await flush();
  const sent = JSON.parse(env.postCalls().at(-1).options.body);
  await env.select('pal-cli-lab--ffffffffffffffffffffffff'); env.draft('Moss remains');
  held.resolve(response({ ...env.ready('pal-cli-lab', 'idle', { requestId: sent.requestId, action: 'send', state: 'confirmed', code: 'TRANSCRIPT_CONFIRMED' }), instanceId: 'A', requestId: sent.requestId, action: 'send' })); await flush();
  assert.equal(env.ids['session-title'].textContent, 'Claude Pal 第二窗口'); assert.equal(env.ids.prompt.value, 'Moss remains');
  await env.select('pal-cli-lab'); assert.equal(env.ids.prompt.value, '');
});

test('第二窗口 capabilities alone cannot bypass explicit identity, protected state or a mismatched source', async () => {
  let profile = claudeConsoleProfile('pal-cli-lab--ffffffffffffffffffffffff');
  const env = harness(() => response({ ...bootstrap('A'), profiles: [profile] }));
  const client = new env.Client();
  for (const invalid of [{ kind: 'fixture' }, { provider: 'codex' }, { source: 'unknown' }, { protected: true }, { status: 'unbound' }, { control: { available: true, kind: 'claude-console', mode: 'lease' } }, { control: { available: true, kind: 'codex-desktop', mode: 'direct' } }]) {
    profile = { ...claudeConsoleProfile('pal-cli-lab--ffffffffffffffffffffffff'), ...invalid }; await client.bootstrap();
    const count = env.calls.length;
    await assert.rejects(client.history(profile.id, 0)); await assert.rejects(client.screen(profile.id));
    assert.throws(() => client.action(profile.id, 'messages', { requestId: 'nope', text: 'nope' }));
    assert.equal(env.calls.length, count);
  }
});

test('direct Claude bridge rejects lifecycle, token payloads and acknowledgement without fresh GET evidence', async () => {
  let profile = claudeConsoleProfile('pal-cli-lab--ffffffffffffffffffffffff');
  const env = harness((url, request) => url === '/api/bootstrap' ? response({ ...bootstrap('A'), profiles: [profile] }) :
    request.method === 'GET' ? response({ ...profile, instanceId: 'A', events: [], cursor: 0 }) : response({ ...profile, instanceId: 'A', requestId: 'unknown-one', action: 'acknowledge' }));
  const client = new env.Client(); await client.bootstrap();
  for (const action of ['connect', 'renew', 'disconnect']) assert.throws(() => client.action(profile.id, action, {}));
  assert.throws(() => client.action(profile.id, 'messages', { text: 'x', requestId: 'one', controlToken: 'invalid' }));
  assert.throws(() => client.action(profile.id, 'acknowledge', { requestId: 'unknown-one' }));
  profile = { ...profile, control: { ...profile.control, state: 'unknown', lastAction: { requestId: 'unknown-one', action: 'send', state: 'unknown' } }, capabilities: { ...profile.capabilities, write: false } };
  client.stream(profile.id, 0, {}).dispatch('state', { ...profile, sourceId: profile.id, instanceId: 'A' });
  assert.throws(() => client.action(profile.id, 'acknowledge', { requestId: 'unknown-one' }));
  await client.history(profile.id, 0);
  assert.throws(() => client.action(profile.id, 'acknowledge', { requestId: 'wrong' }));
  await client.action(profile.id, 'acknowledge', { requestId: 'unknown-one' });
  assert.equal(env.calls.filter((call) => call.options.method === 'POST').length, 1);
});

test('Claude usage shortcut shows remaining quota, literal details, preserves drafts and closes only its panel', async () => {
  const env = await claudeDirectUiHarness(); await env.select('pal-cli-lab'); env.draft('保留普通任务草稿');
  env.ids['claude-usage-open'].emit('click'); await flush();
  assert.equal(env.ids['claude-usage-dialog'].open, true);
  assert.equal(env.postCalls()[0].url, '/api/profiles/pal-cli-lab/command');
  const opened = JSON.parse(env.postCalls()[0].options.body);
  assert.deepEqual(opened, { command: 'usage', requestId: opened.requestId });
  assert.match(env.ids['claude-usage-windows'].textContent, /83%剩余/); assert.match(env.ids['claude-usage-windows'].textContent, /35%剩余/);
  assert.doesNotMatch(env.ids['claude-usage-windows'].textContent, /17%剩余|65%剩余/);
  assert.match(env.ids['claude-usage-windows'].textContent, /重置：Resets Oct 29, 6am/);
  assert.equal(env.ids['claude-usage-text'].textContent, claudeTestPanel(opened.requestId).screen.text);
  assert.equal(env.ids.prompt.value, '保留普通任务草稿'); assert.equal(env.ids.send.disabled, true);
  env.ids['claude-usage-refresh'].emit('click'); await flush();
  assert.equal(env.postCalls().length, 1, 'refresh reads without reissuing /usage');
  env.ids['claude-usage-return'].emit('click'); await flush();
  const closed = env.postCalls().at(-1); assert.equal(closed.url, '/api/profiles/pal-cli-lab/close-panel');
  assert.equal(JSON.parse(closed.options.body).panelRequestId, opened.requestId);
  assert.equal(env.ids['claude-usage-dialog'].open, false); assert.equal(env.ids.send.disabled, false);
  assert.equal(env.ids.prompt.value, '保留普通任务草稿');
  assert.equal(env.postCalls().some((call) => /\/(messages|stop)$/.test(call.url)), false);
});

test('typing /usage routes once to the command panel and never waits for a transcript message', async () => {
  const env = await claudeDirectUiHarness(); await env.select('pal-cli-lab--ffffffffffffffffffffffff');
  env.draft(' /usage '); env.ids.composer.emit('submit'); await flush();
  assert.equal(env.postCalls().length, 1); assert.equal(env.postCalls()[0].url, '/api/profiles/pal-cli-lab--ffffffffffffffffffffffff/command');
  assert.equal(env.ids.prompt.value, ''); assert.equal(env.ids['claude-usage-dialog'].open, true);
  assert.doesNotMatch(env.ids['pal-control-state'].textContent, /日志确认|等待原 CLI/);
  env.ids.composer.emit('submit'); env.ids['claude-usage-open'].emit('click'); await flush();
  assert.equal(env.postCalls().length, 1);
  const refreshed = await claudeDirectUiHarness({ storage: env.storage, states: env.states });
  refreshed.ids['claude-usage-open'].emit('click'); await flush();
  assert.equal(refreshed.postCalls().length, 0); assert.match(refreshed.ids['claude-usage-windows'].textContent, /83%剩余/);
});

test('unknown usage creation is not replayed and can cancel its original ID before a new command', async () => {
  const env = await claudeDirectUiHarness(); await env.select('pal-cli-lab');
  env.failNextSend('before'); env.draft('/usage'); env.ids.composer.emit('submit'); await flush(); env.streams.at(-1).onopen();
  const original = JSON.parse(env.postCalls()[0].options.body);
  assert.equal(env.ids.prompt.value, '/usage'); assert.equal(env.ids.send.disabled, true);
  env.ids['claude-usage-refresh'].emit('click'); await flush(); assert.equal(env.postCalls().length, 1);
  env.ids['claude-usage-return'].emit('click'); await flush();
  const ack = env.document.getElementById('codex-acknowledge'); assert.equal(ack.hidden, false);
  ack.emit('click'); await flush(); env.streams.at(-1).onopen();
  assert.equal(env.postCalls().at(-1).url, '/api/profiles/pal-cli-lab/acknowledge');
  assert.deepEqual(JSON.parse(env.postCalls().at(-1).options.body), { requestId: original.requestId });
  assert.equal(env.postCalls().filter((call) => call.url.endsWith('/command')).length, 1);
  assert.equal(env.ids.prompt.value, '/usage'); assert.equal(env.ids.send.disabled, false);
});

test('an unknown existing usage panel exposes recovery inside the dialog and then permits exact close', async () => {
  const env = await claudeDirectUiHarness(); await env.select('pal-cli-lab');
  env.failNextSend(); env.ids['claude-usage-open'].emit('click'); await flush(); env.streams.at(-1).onopen();
  const opened = JSON.parse(env.postCalls()[0].options.body);
  assert.equal(env.ids['claude-usage-return'].disabled, true);
  assert.equal(env.ids['claude-usage-recover'].hidden, false); assert.equal(env.ids['claude-usage-recover'].disabled, false);
  env.ids['claude-usage-recover'].emit('click'); await flush(); env.streams.at(-1).onopen();
  assert.deepEqual(JSON.parse(env.postCalls().at(-1).options.body), { requestId: opened.requestId });
  assert.equal(env.ids['claude-usage-return'].disabled, false);
  env.ids['claude-usage-return'].emit('click'); await flush();
  assert.equal(env.ids['claude-usage-dialog'].open, false);
  assert.equal(env.postCalls().filter((call) => call.url.endsWith('/command')).length, 1);
  assert.equal(env.postCalls().filter((call) => call.url.endsWith('/close-panel')).length, 1);
});

test('usage refresh failures remove old quota values and a late command never clears a new draft', async () => {
  const env = await claudeDirectUiHarness(); await env.select('pal-cli-lab');
  const held = env.holdSend(); env.draft('/usage'); env.ids.composer.emit('submit'); await flush();
  const original = JSON.parse(env.postCalls()[0].options.body); env.draft('新草稿保留');
  const panel = claudeTestPanel(original.requestId);
  const state = { ...env.states.get('pal-cli-lab'), executionStatus: 'unknown', control: { available: true, kind: 'claude-console', mode: 'direct', state: 'panel', panel },
    capabilities: { read: true, screen: true, write: false, stop: false, command: false, selectProject: false, closePanel: true } };
  env.states.set('pal-cli-lab', state);
  held.resolve(response({ ...state, instanceId: 'A', requestId: original.requestId, action: 'command' })); await flush();
  assert.equal(env.ids.prompt.value, '新草稿保留');
  env.failScreen(); env.ids['claude-usage-refresh'].emit('click'); await flush();
  assert.equal(env.ids['claude-usage-windows'].textContent, ''); assert.equal(env.ids['claude-usage-text'].textContent, '');
  assert.match(env.ids['claude-usage-status'].textContent, /无法连接/); assert.equal(env.postCalls().length, 1);
});

test('a restored unknown usage panel can be reviewed with its exact ID even when the original command was confirmed', async () => {
  const env = await claudeDirectUiHarness(); await env.select('pal-cli-lab');
  env.ids['claude-usage-open'].emit('click'); await flush();
  const state = env.states.get('pal-cli-lab');
  const requestId = state.control.panel.requestId;
  env.states.set('pal-cli-lab', { ...state, control: { ...state.control, state: 'unknown', panel: { ...state.control.panel, state: 'unknown' } },
    capabilities: { ...state.capabilities, closePanel: false } });
  const restored = await claudeDirectUiHarness({ storage: env.storage, states: env.states });
  await restored.select('pal-cli-lab'); restored.ids['claude-usage-open'].emit('click'); await flush();
  assert.equal(restored.ids['claude-usage-recover'].hidden, false);
  restored.ids['claude-usage-recover'].emit('click'); await flush(); restored.streams.at(-1).onopen();
  assert.equal(restored.postCalls().length, 1);
  assert.equal(restored.postCalls()[0].url, '/api/profiles/pal-cli-lab/acknowledge');
  assert.deepEqual(JSON.parse(restored.postCalls()[0].options.body), { requestId });
  assert.equal(restored.ids['claude-usage-return'].disabled, false);
});

test('Claude usage error pages hide cached quota values and keep exact panel closure available', async () => {
  const env = await claudeDirectUiHarness(); await env.select('pal-cli-lab');
  env.ids['claude-usage-open'].emit('click'); await flush();
  const state = env.states.get('pal-cli-lab');
  state.control.panel.usageError = 'Could not refresh usage data';
  env.ids['claude-usage-refresh'].emit('click'); await flush();
  assert.equal(env.ids['claude-usage-windows'].textContent, '');
  assert.match(env.ids['claude-usage-status'].textContent, /旧数值已隐藏/);
  assert.equal(env.ids['claude-usage-return'].disabled, false);
  env.ids['claude-usage-return'].emit('click'); await flush();
  assert.equal(env.postCalls().filter(call => call.url.endsWith('/command')).length, 1);
  assert.equal(env.postCalls().filter(call => call.url.endsWith('/close-panel')).length, 1);
});

test('unsupported Claude slash commands are rejected before a normal message POST', async () => {
  const env = await claudeDirectUiHarness(); await env.select('pal-cli-lab');
  for (const text of ['/help', '/usage-credits', '/usage extra', '/cd C:\\Other']) { env.draft(text); env.ids.composer.emit('submit'); await flush(); }
  assert.equal(env.postCalls().length, 0); assert.equal(env.ids.prompt.value, '/cd C:\\Other');
  assert.match(env.ids['pal-control-state'].textContent + env.ids.toast.textContent, /尚未开放|选择 Claude 项目/);
});

test('Claude project UI searches account metadata, blocks unsafe targets and preserves dialogue on switch', async () => {
  const env = await claudeDirectUiHarness(); await env.select('pal-cli-lab'); env.draft('项目切换后保留草稿');
  env.ids['claude-projects-open'].emit('click'); await flush();
  const cards = env.ids['claude-project-list'].children;
  assert.equal(cards.length, 3); assert.match(cards[0].textContent, /当前项目/); assert.match(cards[1].textContent, /<App>/);
  const target = cards[1].children.find((node) => node.className === 'claude-project-conversations').children[0];
  const blocked = cards[2].children.find((node) => node.className === 'claude-project-conversations').children[0];
  assert.equal(blocked.disabled, true); blocked.emit('click'); await flush(); assert.equal(env.postCalls().length, 0);
  env.ids['claude-project-search'].value = 'App'; env.ids['claude-project-search'].emit('input');
  assert.equal(env.ids['claude-project-list'].children.length, 1);
  target.emit('click'); await flush(); env.streams.at(-1).onopen();
  const call = env.postCalls().at(-1); assert.equal(call.url, '/api/profiles/pal-cli-lab/select-project');
  assert.deepEqual(Object.keys(JSON.parse(call.options.body)).sort(), ['projectId', 'requestId', 'trustSelectedProject']);
  assert.equal(JSON.parse(call.options.body).trustSelectedProject, true);
  assert.equal(env.ids['claude-projects-dialog'].open, false); assert.equal(env.ids.prompt.value, '项目切换后保留草稿');
  assert.match(env.ids.conversation.textContent, /history-pal-cli-lab/);
  env.ids['claude-projects-open'].emit('click'); await flush(); assert.match(env.ids['claude-projects-status'].textContent, /C:\\App/);
});

test('Claude project input starts at the backend Desktop prefix and refresh preserves user edits', async () => {
  const env = await claudeDirectUiHarness(); await env.select('pal-cli-lab');
  let cursor;
  env.ids['claude-project-path'].setSelectionRange = (...value) => { cursor = value; };
  env.ids['claude-projects-open'].emit('click'); await flush();
  const prefix = 'C:\\Users\\fixture\\Desktop\\';
  assert.equal(env.ids['claude-project-path'].value, prefix); assert.deepEqual(cursor, [prefix.length, prefix.length]);
  env.ids['claude-project-path'].value = prefix + '我的项目'; env.ids['claude-project-path'].emit('input');
  env.ids['claude-projects-refresh'].emit('click'); await flush(); assert.equal(env.ids['claude-project-path'].value, prefix + '我的项目');
  env.ids['claude-projects-close'].emit('click'); env.ids['claude-projects-open'].emit('click'); await flush();
  assert.equal(env.ids['claude-project-path'].value, prefix + '我的项目');
  env.ids['claude-project-preview-form'].emit('submit'); await flush(); env.streams.at(-1).onopen();
  const calls = env.postCalls(); assert.equal(calls.length, 2);
  assert.equal(calls[0].url, '/api/profiles/pal-cli-lab/preview-project');
  assert.deepEqual(JSON.parse(calls[0].options.body), { path: prefix + '我的项目' });
  assert.equal(calls[1].url, '/api/profiles/pal-cli-lab/select-project');
  assert.deepEqual(Object.keys(JSON.parse(calls[1].options.body)).sort(), ['projectId', 'requestId', 'trustSelectedProject']);
  assert.equal(JSON.parse(calls[1].options.body).trustSelectedProject, true);
});

test('failed manual project preflight never sends a project switch or changes the draft', async () => {
  const env = await claudeDirectUiHarness(); await env.select('pal-cli-lab--ffffffffffffffffffffffff'); env.draft('任务草稿');
  env.ids['claude-projects-open'].emit('click'); await flush();
  env.ids['claude-project-path'].value = 'C:\\Blocked'; env.ids['claude-project-path'].emit('input');
  env.ids['claude-project-preview-form'].emit('submit'); await flush();
  assert.equal(env.postCalls().length, 1); assert.match(env.postCalls()[0].url, /preview-project$/);
  assert.match(env.ids['claude-projects-status'].textContent, /未切换/); assert.equal(env.ids.prompt.value, '任务草稿');
});

test('Claude project selection requires a current account catalog and rejects stale or forged identity', async () => {
  const profile = claudeConsoleProfile('pal-cli-lab'); let instanceId = 'A', wrong = false;
  const env = harness((url) => url === '/api/bootstrap' ? response({ ...bootstrap(instanceId), profiles: [profile] }) :
    response({ ...claudeTestProjects(wrong ? 'pal-cli-lab--ffffffffffffffffffffffff' : profile.id), instanceId }));
  const client = new env.Client(); await client.bootstrap();
  const body = { projectId: 'project-' + 'b'.repeat(32), requestId: 'project-request' };
  assert.throws(() => client.action(profile.id, 'select-project', body));
  wrong = true; await assert.rejects(client.claudeProjects(profile.id)); wrong = false;
  await client.claudeProjects(profile.id);
  assert.throws(() => client.action(profile.id, 'select-project', { ...body, path: 'C:\\Forged' }));
  assert.throws(() => client.action(profile.id, 'select-project', { ...body, projectId: 'project-' + 'e'.repeat(32) }));
  instanceId = 'B'; await client.bootstrap(); assert.throws(() => client.action(profile.id, 'select-project', body));
  assert.equal(env.calls.filter((call) => call.options.method === 'POST').length, 0);
});

test('application start and close require a fresh fixed application state and never accept arbitrary targets', async () => {
  const apps = [{ id: 'pal-cli-lab', label: 'Claude Pal', state: 'stopped', canStart: true, canClose: false, shortcutName: 'Moss original.lnk' }];
  const env = harness((url, request) => {
    if (url === '/api/bootstrap') return response(bootstrap('A'));
    if (url === '/api/apps') return response({ applications: apps, instanceId: 'A' });
    const body = JSON.parse(request.body);
    return response({ application: { ...apps[0], state: 'starting' }, instanceId: 'A', action: 'start', requestId: body.requestId });
  });
  const client = new env.Client(); await client.bootstrap();
  await assert.rejects(client.applicationAction('pal-cli-lab', 'start', 'lifecycle-request-1'));
  await client.applications();
  await assert.rejects(client.applicationAction('any-process', 'close', 'lifecycle-request-1'));
  await assert.rejects(client.applicationAction('pal-cli-lab', 'close', 'lifecycle-request-1'));
  await client.applicationAction('pal-cli-lab', 'start', 'lifecycle-request-1');
  await assert.rejects(client.applicationAction('pal-cli-lab', 'start', 'lifecycle-request-2'));
  const posts = env.calls.filter(call => call.options.method === 'POST');
  assert.equal(posts.length, 1); assert.equal(posts[0].url, '/api/apps/pal-cli-lab/start');
  assert.deepEqual(JSON.parse(posts[0].options.body), { requestId: 'lifecycle-request-1' });
});

test('application network failure is never replayed and old instance acknowledgements remain unknown', async () => {
  let instanceId = 'A', fail = true;
  const held = deferred();
  const env = harness((url) => url === '/api/bootstrap' ? response(bootstrap(instanceId)) : url === '/api/apps' ?
    response({ instanceId, applications: [{ id: 'pal-cli-lab', label: 'Pal', state: 'running', canStart: false, canClose: true }] }) :
    fail ? Promise.reject(new Error('lost')) : held.promise);
  const client = new env.Client(); await client.bootstrap(); await client.applications();
  await assert.rejects(client.applicationAction('pal-cli-lab', 'close', 'lifecycle-unknown-1'), error => error.uncertain);
  assert.equal(env.calls.filter(call => call.options.method === 'POST').length, 1);
  fail = false; await client.applications();
  const pending = client.applicationAction('pal-cli-lab', 'close', 'lifecycle-unknown-2');
  instanceId = 'B'; await client.bootstrap();
  held.resolve(response({ instanceId: 'A', requestId: 'lifecycle-unknown-2', action: 'close', application: { id: 'pal-cli-lab', state: 'stopped' } }));
  await assert.rejects(pending, error => error.uncertain);
  assert.equal(env.calls.filter(call => call.options.method === 'POST').length, 2);
});

test('application switches render offline start and exact full-close without duplicate POST or lost drafts', async () => {
  const dom = mockDocument();
  for (const id of ['app-lifecycle', 'app-lifecycle-list', 'app-lifecycle-status', 'app-lifecycle-refresh']) {
    const node = dom.document.createElement('div'); node.id = id; dom.ids[id] = node;
  }
  let apps = [{ id: 'codex-desktop', label: 'Codex', state: 'stopped', canStart: true, canClose: false, shortcutName: 'Original Moss.lnk' },
    { id: 'pal-cli-lab', label: 'Claude Pal', state: 'running', canStart: false, canClose: true, shortcutName: 'Original Pal.lnk' }];
  const closing = deferred(); let sent;
  const env = harness((url, request) => {
    if (url === '/api/bootstrap') return response({ ...bootstrap('A'), profiles: [{ id: 'lab-claude', label: '实验', provider: 'claude', kind: 'fixture', status: 'ready' }] });
    if (url === '/api/apps') return response({ instanceId: 'A', applications: apps });
    if (url === '/api/apps/pal-cli-lab/close') { sent = JSON.parse(request.body); return closing.promise; }
    return response({ instanceId: 'A', events: [], cursor: 0, status: 'ready' });
  }, { document: dom.document, window: { addEventListener() {} }, sessionStorage: memoryStorage(), localStorage: memoryStorage(),
    crypto: { randomUUID: () => 'lifecycle-ui-request' }, setTimeout: () => 1, clearTimeout() {} });
  vm.runInContext(appSource, env.context); await flush(); env.streams.at(-1).onopen();
  dom.ids.prompt.value = '保留任务草稿'; dom.ids.prompt.emit('input');
  const cards = dom.ids['app-lifecycle-list'].children;
  assert.equal(cards.length, 2);
  assert.equal(cards[0].children[0].children[0].textContent, 'Codex');
  assert.equal(cards[0].children[1].children[0].disabled, false);
  assert.equal(cards[0].children[1].children[2].disabled, true);
  const close = cards[1].children[1].children[2];
  // Live events redraw the controls many times a second. The switches keep
  // their buttons while nothing they show has changed, so a tap is never lost.
  env.streams.at(-1).dispatch('state', { status: 'running', sourceId: 'lab-claude', instanceId: 'A' });
  env.streams.at(-1).dispatch('state', { status: 'ready', sourceId: 'lab-claude', instanceId: 'A' });
  assert.equal(dom.ids['app-lifecycle-list'].children[1].children[1].children[2], close, 'the same button is still in the page');
  close.emit('click'); close.emit('click'); await flush();
  assert.equal(env.calls.filter(call => call.options.method === 'POST').length, 1);
  apps[1] = { ...apps[1], state: 'stopped', canStart: true, canClose: false };
  closing.resolve(response({ instanceId: 'A', requestId: sent.requestId, action: 'close', application: apps[1] })); await flush();
  assert.equal(dom.ids.prompt.value, '保留任务草稿');
  assert.equal(dom.ids['app-lifecycle-list'].children[1].children[1].children[0].disabled, false);
  assert.match(dom.ids['app-lifecycle-status'].textContent, /已彻底关闭/);
});

async function mobileStateUiHarness({ storage = memoryStorage(), count = 5000, initialProfiles, onPost, extraRoutes, timers, remote = false, onClient, recovery = false } = {}) {
  const dom = mockDocument(), windowHandlers = new Map(), documentHandlers = new Map();
  dom.document.visibilityState = 'visible';
  dom.document.addEventListener = (type, callback) => { const list = documentHandlers.get(type) || []; list.push(callback); documentHandlers.set(type, list); };
  const window = { addEventListener(type, callback) { const list = windowHandlers.get(type) || []; list.push(callback); windowHandlers.set(type, list); } };
  const profileList = initialProfiles || ['lab-claude', 'lab-codex'].map(id => ({ id, label: id, provider: id.endsWith('claude') ? 'claude' : 'codex', kind: 'fixture', status: 'ready' }));
  let profiles = profileList, instanceId = 'A';
  const history = new Map(profileList.map(profile => [profile.id, Array.from({ length: count }, (_, index) => ({ seq: index + 1, sourceId: profile.id, role: 'assistant', type: 'message', text: 'synthetic '+(index + 1) }))]));
  const fetchDefault = (target, request) => {
    if (target === '/api/bootstrap') return response({ ...bootstrap(instanceId), ...(remote ? { gateway: pairedGateway() } : {}), profiles,
      ...(recovery ? { historyRecovery: HISTORY_RECOVERY } : {}), historyPagination: { version: 1, defaultLimit: 200, maxLimit: 500 } });
    if (remote && target === '/gateway/session') return response({ ok: true, authenticated: true, gateway: pairedGateway() });
    if (request.method === 'POST') return onPost ? onPost(target, request, value => { profiles = value; }) : assert.fail('mobile restoration must never submit a task');
    const parsed = new URL(target, 'http://127.0.0.1');
    const id = parsed.pathname.split('/')[3];
    assert.ok(history.has(id), 'only synthetic profile history may be read');
    const query = parseHistoryQuery(parsed), values = history.get(id), profile = profiles.find(item => item.id === id);
    return response({ ...readHistoryEvents(values, query.after, query.paging), ...profile, instanceId, cursor: values.at(-1)?.seq || 0 });
  };
  const env = harness((target, request) => extraRoutes?.(target, request, () => fetchDefault(target, request)) || fetchDefault(target, request),
    { document: dom.document, window, location: remote ? { protocol: 'https:', hostname: 'gateway.invalid', origin: 'https://gateway.invalid' } : { protocol: 'http:', hostname: '127.0.0.1', origin: 'http://127.0.0.1' },
    localStorage: storage, sessionStorage: memoryStorage(), AImixSessionMemory: sessionMemoryApi,
    crypto: { randomUUID: () => 'mobile-synthetic-request' }, setTimeout: timers?.setTimeout || (() => 1), clearTimeout: timers?.clearTimeout || (() => {}) });
  async function settle() { for (let index = 0; index < 8; index++) await flush(); }
  async function emit(type, properties = {}, documentEvent = false) {
    for (const callback of (documentEvent ? documentHandlers : windowHandlers).get(type) || []) callback(properties);
    await settle();
  }
  const find = id => {
    const walk = node => node.id === id ? node : node.children?.map(walk).find(Boolean);
    return walk(dom.ids.conversation);
  };
  if (onClient) { const Client = env.Client; env.context.AImixBridge = { ...env.context.AImixBridge, BridgeClient: class extends Client { constructor() { super(); onClient(this); } } }; }
  vm.runInContext(appSource, env.context); await settle();
  env.streams.at(-1)?.onopen();
  return { env, dom, history, storage, emit, settle, find, stats: () => dom.ids.conversation.aimixTimeline.stats(),
    setProfiles(value) { profiles = value; }, setInstance(value) { instanceId = value; } };
}

test('the client remembers dropped history only from a valid page at the oldest retained event of the same service run', async () => {
  const stored = Array.from({ length: 12 }, (_, index) => ({ seq: index + 101, sourceId: 'lab-claude', role: 'assistant', type: 'message', text: 'kept ' + (index + 101) }));
  const dropped = Object.freeze({ events: 100, throughSeq: 100, firstUserPrompt: null });
  let instance = 'A', tamper = null;
  const env = harness(target => {
    if (target === '/api/bootstrap') return response({ ...bootstrap(instance), profiles: [{ id: 'lab-claude', label: 'lab', provider: 'claude', kind: 'fixture', status: 'ready' }],
      historyPagination: { version: 1, defaultLimit: 200, maxLimit: 500 } });
    const parsed = new URL(target, 'http://127.0.0.1');
    const query = parseHistoryQuery(parsed);
    const body = { ...readHistoryEvents(stored, query.after, query.paging, dropped), instanceId: instance, cursor: 112 };
    if (tamper) tamper(body);
    return response(body);
  });
  const client = new env.Client(); await client.bootstrap();
  await client.history('lab-claude', 0, { limit: 5, latest: true });
  assert.equal(client.historyDropped('lab-claude'), 0, 'a page that does not reach the oldest event says nothing');
  tamper = body => { body.page.dropped = { events: 100, throughSeq: 100 }; };
  await client.history('lab-claude', 0, { limit: 3, latest: true });
  assert.equal(client.historyDropped('lab-claude'), 0, 'a report on a page with earlier events is ignored');
  for (const bad of [body => { body.page.dropped.throughSeq = body.events[0].seq; }, body => { body.page.dropped.events = 0; },
    body => { body.page.dropped.events = 1.5; }, body => { body.page.dropped = 'dropped'; }]) {
    tamper = bad;
    await client.history('lab-claude', 0, { limit: 3, before: 104 });
    assert.equal(client.historyDropped('lab-claude'), 0, 'a malformed report is ignored');
  }
  tamper = null;
  await client.history('lab-claude', 0, { limit: 3, before: 104 });
  assert.equal(client.historyDropped('lab-claude'), 100);
  instance = 'B'; await client.bootstrap();
  assert.equal(client.historyDropped('lab-claude'), 0, 'a report from an earlier service run no longer applies');
});

test('history the computer dropped from memory is announced at the top of the window instead of looking like the conversation start', async () => {
  const stored = Array.from({ length: 30 }, (_, index) => ({ seq: index + 501, sourceId: 'lab-claude', role: 'assistant', type: 'message', text: 'kept ' + (index + 501) }));
  const dropped = Object.freeze({ events: 500, throughSeq: 500, firstUserPrompt: null });
  const ui = await mobileStateUiHarness({ count: 1, extraRoutes(target, request) {
    const parsed = new URL(target, 'http://127.0.0.1');
    if (request.method !== 'GET' || parsed.pathname !== '/api/profiles/lab-claude/events') return null;
    const query = parseHistoryQuery(parsed);
    return response({ ...readHistoryEvents(stored, query.after, query.paging, dropped), id: 'lab-claude', label: 'lab-claude', provider: 'claude', kind: 'fixture', status: 'ready', instanceId: 'A', cursor: stored.at(-1).seq });
  } });
  const children = () => ui.dom.ids.conversation.children;
  const notice = children().find(node => node.className === 'timeline-dropped');
  assert.ok(notice, 'the notice is rendered');
  assert.equal(notice.textContent, '更早的 500 条记录超出电脑端为每个对话保留的上限，手机上无法查看；电脑上的原始记录没有改动。');
  assert.equal(children().indexOf(notice), 0, 'shown above the oldest retained reply');
  assert.equal(children()[1].dataset.seq, '501');
  assert.equal(ui.find('timeline-older'), undefined, 'no button pretends that more can be loaded');
});

test('replies the memory budget hid from the live window are shown when paging, never left unreachable', async () => {
  // The computer pages history in 1 MB pieces, so one page always fits the
  // 4 MB rendered window. Live replies arriving on top of it can exceed it.
  const reply = seq => ({ seq, sourceId: 'lab-claude', role: 'assistant', type: 'message', text: seq + ' ' + '长'.repeat(70000) });
  const stored = [reply(1), reply(2)];
  const ui = await mobileStateUiHarness({ count: 1, extraRoutes(target, request) {
    const parsed = new URL(target, 'http://127.0.0.1');
    if (request.method !== 'GET' || parsed.pathname !== '/api/profiles/lab-claude/events') return null;
    const query = parseHistoryQuery(parsed);
    return response({ ...readHistoryEvents(stored, query.after, query.paging), id: 'lab-claude', label: 'lab-claude', provider: 'claude', kind: 'fixture', status: 'ready', instanceId: 'A', cursor: stored.at(-1).seq });
  } });
  for (let seq = 3; seq <= 32; seq++) { const event = reply(seq); stored.push(event); ui.env.streams.at(-1).dispatch('transcript', event); }
  await ui.settle();
  const seqs = () => ui.dom.ids.conversation.children.filter(node => node.dataset?.seq).map(node => Number(node.dataset.seq));
  const reads = () => ui.env.calls.filter(call => call.url.startsWith('/api/profiles/lab-claude/events')).length;
  const shown = seqs();
  assert.equal(shown.at(-1), 32); assert.ok(shown[0] > 1, 'the live window was cut to the memory budget');
  const before = reads();
  ui.find('timeline-older').emit('click'); await ui.settle();
  assert.equal(seqs()[0], 1, 'the first replies are shown, not left unreachable');
  assert.ok(seqs().includes(shown[0] - 1), 'continuous with the window shown before');
  assert.equal(reads(), before, 'they were already in memory');
  const seen = new Set(seqs());
  for (let step = 0; step < 12 && ui.find('timeline-newer'); step++) {
    ui.find('timeline-newer').emit('click'); await ui.settle();
    for (const seq of seqs()) seen.add(seq);
  }
  assert.deepEqual(Array.from({ length: 32 }, (_, index) => index + 1).filter(seq => !seen.has(seq)), [], 'every reply is reachable');
  assert.equal(ui.env.calls.filter(call => call.options.method === 'POST').length, 0);
});

test('paged mobile history enables navigation, bounds every displayed page and caches only a finite source window', async () => {
  const ui = await mobileStateUiHarness();
  assert.ok(ui.env.calls.some(call => call.url.endsWith('/events?limit=200')));
  assert.equal(ui.stats().rendered, 200);
  assert.equal(ui.find('timeline-older').disabled, false, 'initial history completion must unlock the older page button');
  for (let page = 0; page < 8; page++) {
    ui.find('timeline-older').emit('click'); await ui.settle();
    const stats = ui.stats();
    assert.ok(stats.rendered <= 200 && stats.rows <= 600 && stats.events <= 800 && stats.bytes <= 8*1024*1024);
    assert.equal(ui.find('timeline-older').disabled, false);
  }
  assert.ok(ui.env.calls.some(call => /before=/.test(call.url)));
  assert.ok(ui.find('timeline-newer'));
  ui.find('timeline-newer').emit('click'); await ui.settle();
  assert.ok(ui.stats().rendered <= 200);
  const cachedEvents = ui.stats().events;
  ui.dom.document.querySelector('.profiles').children.find(button => button.dataset.profile === 'lab-codex').emit('click'); await ui.settle();
  ui.dom.document.querySelector('.profiles').children.find(button => button.dataset.profile === 'lab-claude').emit('click'); await ui.settle();
  assert.equal(ui.stats().events, cachedEvents, 'only the immediately previous bounded reading cache is retained');
  assert.equal(ui.env.calls.filter(call => call.options.method === 'POST').length, 0);
});

test('a background Codex directory read does not block selection or release its newer operation lock', async () => {
  const catalog = deferred(), selected = deferred(); let hold = false, selections = 0;
  const env = await productionWorkspaceHarness({ catalogAvailable: true, extraRoutes(url, request) {
    if (hold && url === '/api/codex/conversations') return catalog.promise;
    if (url === '/api/codex/conversations/select') return ++selections === 1 ? selected.promise : response({ instanceId: 'P', profile: codexProfile(JSON.parse(request.body).threadId) });
  } });
  hold = true; await env.tick(15000);
  const button = env.items('codex').find(item => item.dataset.threadId === codexIds[0]);
  assert.equal(button.disabled, false, 'the existing validated directory stays usable during a background read');
  button.emit('click'); await flush();
  assert.equal(env.calls.filter(call => call.url.endsWith('/conversations/select')).length, 1);
  catalog.resolve(response({ instanceId: 'P', available: true, canCreate: false, projects: [], conversations: [] })); await flush();
  assert.equal(env.items('codex')[0].disabled, true, 'a late catalog must not unlock an in-flight explicit selection');
  env.items('codex')[0].emit('click'); await flush(); assert.equal(env.calls.filter(call => call.url.endsWith('/conversations/select')).length, 1);
  selected.resolve(response({ instanceId: 'P', profile: codexProfile(codexIds[0]) })); await flush();
  assert.equal(env.ids.conversation.dataset.profile, 'codex-' + codexIds[0]);
  env.items('codex').find(item => item.dataset.threadId === codexIds[1]).emit('click'); await flush();
  assert.equal(selections, 2, 'the ignored old directory must not overwrite the client catalog and locally reject the next displayed target');
  assert.equal(env.ids.conversation.dataset.profile, 'codex-' + codexIds[1]); await env.emit('pagehide');
});

test('pausing aborts an old directory GET so its late reply cannot block or replace a new refresh', async () => {
  const held = deferred(); let hold = false, signal;
  const env = await productionWorkspaceHarness({ catalogAvailable: true, extraRoutes(url, request) {
    if (hold && url === '/api/codex/conversations') { hold = false; signal = request.signal; return held.promise; }
  } });
  hold = true; await env.tick(15000); await env.emit('aimix:pause'); assert.equal(signal.aborted, true);
  await env.emit('aimix:resume'); const before = env.calls.length;
  env.ids['codex-catalog-refresh'].emit('click'); await flush();
  assert.equal(env.calls.slice(before).filter(call => call.url === '/api/codex/conversations').length, 1);
  const items = env.items('codex').map(item => item.dataset.threadId);
  held.resolve(response({ instanceId: 'P', available: true, canCreate: false, projects: [], conversations: [] })); await flush();
  assert.deepEqual(env.items('codex').map(item => item.dataset.threadId), items); await env.emit('pagehide');
});

test('returning to the previous conversation displays its reading cache but waits for fresh history and SSE before writing', async () => {
  let hold = false; const pending = [];
  const ui = await mobileStateUiHarness({ count: 1000, extraRoutes(url, request, fallback) {
    if (hold && url.includes('/lab-claude/events?')) { const item = { ...deferred(), url, fallback }; pending.push(item); return item.promise; }
  } });
  ui.find('timeline-older').emit('click'); await ui.settle();
  Object.defineProperties(ui.dom.ids.conversation, { scrollHeight: { value: 5000 }, clientHeight: { value: 500 } }); ui.dom.ids.conversation.scrollTop = 77;
  const keys = ui.dom.ids.conversation.children.filter(node => node.dataset?.rowKey).map(node => node.dataset.rowKey);
  ui.dom.ids.prompt.value = 'A的本地草稿'; ui.dom.ids.prompt.emit('input');
  const select = async id => { ui.dom.document.querySelector('.profiles').children.find(button => button.dataset.profile === id).emit('click'); await ui.settle(); };
  await select('lab-codex'); ui.env.streams.at(-1).onopen();
  ui.history.get('lab-claude').push({ seq: 1001, sourceId: 'lab-claude', role: 'assistant', type: 'message', text: '离开后新增加的记录' }); hold = true;
  await select('lab-claude');
  assert.equal(pending.length, 1); assert.match(pending[0].url, /after=1000&limit=200$/);
  assert.deepEqual(ui.dom.ids.conversation.children.filter(node => node.dataset?.rowKey).map(node => node.dataset.rowKey), keys);
  assert.equal(ui.dom.ids.conversation.scrollTop, 77); assert.equal(ui.dom.ids.prompt.value, 'A的本地草稿'); assert.equal(ui.dom.ids.send.disabled, true);
  pending[0].resolve(pending[0].fallback()); await ui.settle(); assert.equal(ui.dom.ids.send.disabled, true);
  ui.env.streams.at(-1).onopen(); assert.equal(ui.dom.ids.send.disabled, false); assert.equal(ui.dom.ids.conversation.scrollTop, 77);
  assert.equal(ui.env.calls.some(call => call.options.method === 'POST'), false); await ui.emit('pagehide');
});

test('a third conversation evicts the oldest reading cache and oversized previous caches are not retained', async () => {
  const profiles = ['lab-claude', 'lab-codex'].map(id => ({ id, label: id, provider: 'fixture', kind: 'fixture', status: 'ready' }));
  profiles.push(readOnlyProfile('pal-cli-lab'));
  const ui = await mobileStateUiHarness({ count: 300, initialProfiles: profiles });
  const select = async id => { ui.dom.document.querySelector('.profiles').children.find(button => button.dataset.profile === id).emit('click'); await ui.settle(); };
  await select('lab-codex'); await select('pal-cli-lab'); const before = ui.env.calls.length; await select('lab-claude');
  assert.ok(ui.env.calls.slice(before).some(call => call.url.endsWith('/lab-claude/events?limit=200')));
  ui.history.get('lab-claude').push(...Array.from({ length: 200 }, (_, index) => ({ seq: 301 + index, sourceId: 'lab-claude', role: 'assistant', type: 'message', text: '大记录'.repeat(2500) })));
  ui.dom.ids.conversation.aimixTimeline.showLatest(); await ui.settle();
  for (let page = 0; page < 3; page++) { ui.find('timeline-older').emit('click'); await ui.settle(); }
  assert.ok(ui.stats().bytes > 2 * 1024 * 1024);
  await select('lab-codex'); const next = ui.env.calls.length; await select('lab-claude');
  assert.ok(ui.env.calls.slice(next).some(call => call.url.endsWith('/lab-claude/events?limit=200')));
  assert.equal(ui.env.calls.some(call => call.options.method === 'POST'), false); await ui.emit('pagehide');
});

test('an offline conversation cache stays visible without enabling any write or opening a stream', async () => {
  const ui = await mobileStateUiHarness({ count: 20 });
  const select = async id => { ui.dom.document.querySelector('.profiles').children.find(button => button.dataset.profile === id).emit('click'); await ui.settle(); };
  await select('lab-codex'); await ui.emit('offline'); const before = ui.env.calls.length, streams = ui.env.streams.length;
  await select('lab-claude'); assert.match(ui.dom.ids.conversation.textContent, /synthetic 20/);
  assert.equal(ui.dom.ids.send.disabled, true); ui.dom.ids.prompt.value = '离线时不能发'; ui.dom.ids.prompt.emit('input'); ui.dom.ids.composer.emit('submit'); await ui.settle();
  assert.equal(ui.env.calls.length, before); assert.equal(ui.env.streams.length, streams); await ui.emit('pagehide');
});

test('saved reading anchor pages start together and both must be verified before a stream opens', async () => {
  const storage = memoryStorage(), memory = sessionMemoryApi.createMemory({ origin: 'http://127.0.0.1', storage });
  memory.write('lab-claude', { reading: { rowKey: 'message:100', seq: 100, offset: 12, followLatest: false } }); memory.select('lab-claude'); memory.flush(); memory.destroy();
  const pending = [];
  const ui = await mobileStateUiHarness({ count: 1000, storage, extraRoutes(url, request, fallback) {
    if (/before=101|after=100&/.test(url)) { const item = { ...deferred(), url, request, fallback }; pending.push(item); return item.promise; }
  } });
  assert.equal(pending.length, 2, 'before/after anchor reads must not wait for one another'); assert.equal(ui.env.streams.length, 0);
  pending[1].resolve(pending[1].fallback()); await ui.settle(); assert.equal(ui.env.streams.length, 0);
  pending[0].resolve(pending[0].fallback()); await ui.settle(); assert.equal(ui.env.streams.length, 1);
  assert.match(ui.dom.ids.conversation.textContent, /synthetic 100/); assert.equal(ui.dom.ids.send.disabled, true); await ui.emit('pagehide');
});

test('parallel anchor pages cannot restore old ready rights over a newer unknown, pending or unreadable source', async () => {
  for (const state of ['unknown', 'pending', 'error']) for (const newerFirst of [true, false]) {
    const profile = { ...codexProfile(codexIds[0]), conversationId: codexIds[0] }, storage = memoryStorage();
    const memory = sessionMemoryApi.createMemory({ origin: 'http://127.0.0.1', storage });
    const scope = { profileId: profile.id, conversationId: profile.conversationId };
    memory.write(scope, { reading: { rowKey: 'message:100', seq: 100, offset: 0, followLatest: false } }); memory.select(scope); memory.flush(); memory.destroy();
    const pending = []; let stateReads = 0, client;
    const changed = { ...profile, ...(state === 'error' ? { status: 'error' } : {}), capabilities: { read: state !== 'error', write: false, stop: false },
      control: { ...profile.control, state, available: state !== 'error', lastAction: { requestId: 'newer-request', action: 'send', state: state === 'pending' ? 'queued' : 'unknown', code: 'CONTROL_OUTCOME_UNKNOWN' } } };
    const ui = await mobileStateUiHarness({ count: 1000, storage, initialProfiles: [profile], onClient(value) { client = value; }, extraRoutes(url, request, fallback) {
      if (/before=101|after=100&/.test(url)) { const item = { ...deferred(), url, fallback }; pending.push(item); return item.promise; }
      if (/after=1000&limit=1$/.test(url)) { stateReads++; return fallback().json().then(body => response({ ...body, ...changed })); }
    } });
    assert.equal(pending.length, 2);
    ui.history.get(profile.id).push(...Array.from({ length: 5 }, (_, index) => ({ seq: 1001 + index, sourceId: profile.id, role: 'assistant', type: 'message', text: '同步时新增的记录' })));
    const older = pending.find(item => item.url.includes('before=')), newer = pending.find(item => item.url.includes('after='));
    const oldReply = () => older.fallback(), newReply = async () => response({ ...await newer.fallback().json(), ...changed });
    if (newerFirst) { newer.resolve(await newReply()); await ui.settle(); older.resolve(oldReply()); }
    else { older.resolve(oldReply()); await ui.settle(); newer.resolve(await newReply()); }
    await ui.settle(); ui.env.streams.at(-1)?.onopen();
    assert.equal(stateReads, 1, state + ': conflicting anchor state is rechecked after both replies');
    assert.equal(client.profiles[0].control.state, state); assert.equal(ui.dom.ids.send.disabled, true);
    if (state !== 'error') assert.ok(ui.env.streams.at(-1).url.endsWith('after=1000'), 'a one-row state probe must not skip the five intervening messages');
    assert.equal(ui.env.calls.some(call => call.options.method === 'POST'), false); await ui.emit('pagehide');
  }
});

test('a new bridge instance discards the previous conversation cache but preserves its draft', async () => {
  let hold = false; const pending = [];
  const ui = await mobileStateUiHarness({ count: 300, extraRoutes(url, request, fallback) {
    if (hold && url.includes('/lab-claude/events?')) { const item = { ...deferred(), url, fallback }; pending.push(item); return item.promise; }
  } });
  const select = async id => { ui.dom.document.querySelector('.profiles').children.find(button => button.dataset.profile === id).emit('click'); await ui.settle(); };
  ui.dom.ids.prompt.value = '重启前草稿'; ui.dom.ids.prompt.emit('input'); await select('lab-codex');
  ui.setInstance('B'); await ui.emit('aimix:pause'); await ui.emit('aimix:resume');
  ui.history.set('lab-claude', [{ seq: 1, sourceId: 'lab-claude', role: 'assistant', type: 'message', text: '新实例的记录' }]);
  hold = true; await select('lab-claude');
  assert.equal(ui.stats().events, 0); assert.equal(ui.dom.ids.prompt.value, '重启前草稿'); assert.equal(ui.dom.ids.send.disabled, true);
  assert.match(pending[0].url, /events\?limit=200$/); pending[0].resolve(pending[0].fallback()); await ui.settle();
  assert.match(ui.dom.ids.conversation.textContent, /新实例的记录/); assert.doesNotMatch(ui.dom.ids.conversation.textContent, /synthetic/); await ui.emit('pagehide');
});

test('a cached fixed profile changing conversation identity cannot move its old draft or messages into the new scope', async () => {
  const old = claudeConsoleProfile('pal-cli-lab', { conversationId: codexIds[0] }), next = { ...old, conversationId: codexIds[1] };
  const other = { id: 'lab-codex', label: 'B', provider: 'codex', kind: 'fixture', status: 'ready' };
  const ui = await mobileStateUiHarness({ count: 30, initialProfiles: [old, other] });
  const select = async id => { ui.dom.document.querySelector('.profiles').children.find(button => button.dataset.profile === id).emit('click'); await ui.settle(); };
  await select(old.id); ui.dom.ids.prompt.value = '仅属于旧会话'; ui.dom.ids.prompt.emit('input'); await select(other.id);
  ui.setProfiles([next, other]); ui.history.set(old.id, [{ seq: 1, sourceId: old.id, role: 'assistant', type: 'message', text: '新会话的记录' }]);
  await select(old.id);
  assert.equal(ui.dom.ids.prompt.value, ''); assert.match(ui.dom.ids.conversation.textContent, /新会话的记录/); assert.doesNotMatch(ui.dom.ids.conversation.textContent, /synthetic/);
  const memory = sessionMemoryApi.createMemory({ origin: 'http://127.0.0.1', storage: ui.storage });
  assert.equal(memory.read({ profileId: old.id, conversationId: old.conversationId }).draft, '仅属于旧会话'); memory.destroy();
  assert.equal(ui.env.calls.some(call => call.options.method === 'POST'), false); await ui.emit('pagehide');
});

test('leaving a cached conversation aborts its outstanding delta and ignores a late old result', async () => {
  let hold = false; const pending = [];
  const ui = await mobileStateUiHarness({ count: 30, extraRoutes(url, request, fallback) {
    if (hold && url.includes('/lab-claude/events?')) { const item = { ...deferred(), request, fallback }; pending.push(item); return item.promise; }
  } });
  const select = async id => { ui.dom.document.querySelector('.profiles').children.find(button => button.dataset.profile === id).emit('click'); await ui.settle(); };
  await select('lab-codex'); hold = true; await select('lab-claude'); assert.equal(pending.length, 1);
  await select('lab-codex'); ui.env.streams.at(-1).onopen(); ui.dom.ids.prompt.value = 'B仍在编辑'; ui.dom.ids.prompt.emit('input');
  assert.equal(pending[0].request.signal.aborted, true); const stream = ui.env.streams.at(-1);
  pending[0].resolve(pending[0].fallback()); await ui.settle();
  assert.equal(ui.dom.ids.conversation.dataset.profile, 'lab-codex'); assert.equal(ui.dom.ids.prompt.value, 'B仍在编辑');
  assert.equal(ui.env.streams.at(-1), stream); assert.equal(stream.closed, false); await ui.emit('pagehide');
});

test('a failed parallel anchor read aborts its sibling and never displays that late response', async () => {
  const storage = memoryStorage(), memory = sessionMemoryApi.createMemory({ origin: 'http://127.0.0.1', storage });
  memory.write('lab-claude', { reading: { rowKey: 'message:100', seq: 100, offset: 0, followLatest: false } }); memory.select('lab-claude'); memory.flush(); memory.destroy();
  const pending = [];
  const ui = await mobileStateUiHarness({ count: 1000, storage, extraRoutes(url, request, fallback) {
    if (/before=101|after=100&/.test(url)) { const item = { ...deferred(), request, fallback }; pending.push(item); return item.promise; }
  } });
  pending[0].resolve(response({ error: { code: 'SOURCE_UNAVAILABLE', message: 'fixture unavailable' } }, 409)); await ui.settle();
  assert.equal(pending[1].request.signal.aborted, true); pending[1].resolve(pending[1].fallback()); await ui.settle();
  assert.equal(ui.env.streams.length, 0); assert.equal(ui.dom.ids.send.disabled, true); assert.equal(ui.stats().events, 0); await ui.emit('pagehide');
});

test('device restart restores per-profile unsent drafts, selected profile, filter and font without sending', async () => {
  const storage = memoryStorage();
  const seed = sessionMemoryApi.createMemory({ origin: 'http://127.0.0.1', storage });
  seed.write('lab-codex', { draft: '只保存，不发送 😀', filter: 'messages', reading: { followLatest: true } });
  seed.select('lab-codex'); seed.setPreferences({ largeFont: true }); seed.flush(); seed.destroy();
  const first = await mobileStateUiHarness({ storage, count: 300 });
  assert.equal(first.dom.ids.prompt.value, '只保存，不发送 😀');
  assert.equal(first.dom.ids.conversation.dataset.profile, 'lab-codex');
  assert.equal(first.dom.ids.conversation.dataset.filter, 'messages');
  assert.equal(first.dom.ids['font-toggle'].attributes['aria-pressed'], 'true');
  first.dom.ids.prompt.value = '退出前继续编辑'; first.dom.ids.prompt.emit('input');
  await first.emit('aimix:checkpoint'); await first.emit('pagehide');
  const second = await mobileStateUiHarness({ storage, count: 300 });
  assert.equal(second.dom.ids.prompt.value, '退出前继续编辑');
  assert.equal(second.dom.ids.conversation.dataset.profile, 'lab-codex');
  assert.equal([...first.env.calls, ...second.env.calls].filter(call => call.options.method === 'POST').length, 0);
  await second.emit('pagehide');
});

test('background/native recovery closes old streams, catches up bounded pages and never replays writes', async () => {
  const ui = await mobileStateUiHarness({ count: 300 });
  ui.dom.ids.prompt.value = '后台草稿'; ui.dom.ids.prompt.emit('input');
  const original = ui.env.streams.at(-1), callsBefore = ui.env.calls.length;
  ui.dom.document.visibilityState = 'hidden'; await ui.emit('visibilitychange', {}, true);
  assert.equal(original.closed, true);
  assert.equal(ui.env.calls.length, callsBefore);
  const values = ui.history.get('lab-claude');
  values.push(...Array.from({ length: 1200 }, (_, index) => ({ seq: index + 301, sourceId: 'lab-claude', role: 'assistant', type: 'message', text: 'offline '+index })));
  ui.dom.document.visibilityState = 'visible'; await ui.emit('aimix:resume');
  assert.ok(ui.env.streams.at(-1).url.endsWith('after=1500'), 'SSE may advance to the global cursor only after bounded catch-up or explicit latest fallback');
  assert.ok(ui.env.calls.slice(callsBefore).filter(call => call.url.includes('/events')).length <= 5);
  assert.equal(ui.dom.ids.prompt.value, '后台草稿');
  assert.match(ui.dom.document.getElementById('connection-notice').textContent, /新增记录较多/);
  assert.equal(ui.env.calls.filter(call => call.options.method === 'POST').length, 0);
  await ui.emit('pagehide');
});

function recoveryTimers() {
  const pending = new Map(); let serial = 0;
  return {
    pending,
    setTimeout(callback, ms) { const id = ++serial; pending.set(id, { callback, ms }); return id; },
    clearTimeout(id) { pending.delete(id); },
    async fire(ms) { const entry = [...pending].find(([, timer]) => timer.ms === ms); assert.ok(entry, 'expected timer ' + ms); pending.delete(entry[0]); entry[1].callback(); for (let i = 0; i < 8; i++) await flush(); }
  };
}

test('reconnect: cold initialization failure retries GET automatically and restores the unsent draft', async () => {
  const timers = recoveryTimers(), storage = memoryStorage(); let bootstrapReads = 0;
  const memory = sessionMemoryApi.createMemory({ origin: 'http://127.0.0.1', storage });
  memory.write('lab-codex', { draft: '断网前的草稿' }); memory.select('lab-codex'); memory.flush(); memory.destroy();
  const ui = await mobileStateUiHarness({ count: 10, timers, storage,
    extraRoutes(url) { if (url === '/api/bootstrap' && bootstrapReads++ === 0) return Promise.reject(new Error('synthetic offline')); } });
  assert.equal(ui.env.streams.length, 0); assert.equal(ui.dom.ids.replay.disabled, false);
  await timers.fire(1000); await ui.settle();
  assert.equal(bootstrapReads, 2); assert.equal(ui.env.streams.length, 1);
  assert.equal(ui.dom.ids.prompt.value, '断网前的草稿'); assert.equal(ui.dom.ids.conversation.dataset.profile, 'lab-codex');
  assert.equal(ui.env.calls.some(call => call.options.method === 'POST'), false); await ui.emit('pagehide');
});

test('reconnect: online recovers a page with no selected profile and coalesces the native resume', async () => {
  let bootstrapReads = 0;
  const ui = await mobileStateUiHarness({ count: 10,
    extraRoutes(url) { if (url === '/api/bootstrap' && bootstrapReads++ === 0) return Promise.reject(new Error('synthetic offline')); } });
  await ui.emit('online'); await ui.emit('aimix:resume');
  assert.equal(bootstrapReads, 2); assert.equal(ui.env.streams.length, 1);
  assert.equal(ui.env.calls.some(call => call.options.method === 'POST'), false); await ui.emit('pagehide');
});

test('reconnect: foreground visibility and native resume share one current-target read without bootstrap', async () => {
  const ui = await mobileStateUiHarness({ count: 300 });
  ui.dom.ids.prompt.value = '保留前台草稿'; ui.dom.ids.prompt.emit('input');
  const start = ui.env.calls.length, streamCount = ui.env.streams.length;
  ui.dom.document.visibilityState = 'hidden'; await ui.emit('visibilitychange', {}, true);
  ui.dom.document.visibilityState = 'visible'; await ui.emit('visibilitychange', {}, true); await ui.emit('aimix:resume');
  const reads = ui.env.calls.slice(start);
  assert.equal(reads.filter(call => call.url === '/api/bootstrap').length, 0);
  assert.equal(reads.filter(call => call.url.includes('/events?')).length, 1);
  assert.equal(ui.env.streams.length - streamCount, 1);
  assert.equal(ui.dom.ids.send.disabled, true, 'fresh history alone must not enable writes before SSE opens');
  ui.env.streams.at(-1).onopen(); assert.equal(ui.dom.ids.send.disabled, false);
  assert.equal(ui.dom.ids.prompt.value, '保留前台草稿'); await ui.emit('pagehide');
});

test('reconnect: network handoff cancels the obsolete GET, coalesces online, and ignores its late result', async () => {
  let hold = false; const pending = [];
  const ui = await mobileStateUiHarness({ count: 20, extraRoutes(url, request, fallback) {
    if (hold && url.includes('/events?')) { const item = { ...deferred(), request, fallback }; pending.push(item); return item.promise; }
  } });
  hold = true; await ui.emit('aimix:pause'); await ui.emit('aimix:resume');
  assert.equal(pending.length, 1);
  await ui.emit('aimix:networkchange'); await ui.emit('online');
  assert.equal(pending.length, 2); assert.equal(pending[0].request.signal.aborted, true); assert.equal(pending[1].request.signal.aborted, false);
  pending[1].resolve(pending[1].fallback()); await ui.settle(); const restored = ui.env.streams.at(-1); restored.onopen();
  const streamCount = ui.env.streams.length;
  pending[0].resolve(response({ instanceId: 'stale', events: [], cursor: 0 })); await ui.settle();
  assert.equal(ui.env.streams.length, streamCount); assert.equal(restored.closed, false);
  assert.equal(ui.dom.ids.send.disabled, false); assert.equal(ui.env.calls.some(call => call.options.method === 'POST'), false);
  await ui.emit('pagehide');
});

test('reconnect: a paused bootstrap is aborted and cannot replace a newer initialization', async () => {
  const pending = [];
  const ui = await mobileStateUiHarness({ count: 20, extraRoutes(url, request, fallback) {
    if (url === '/api/bootstrap') { const item = { ...deferred(), request, fallback }; pending.push(item); return item.promise; }
  } });
  assert.equal(pending.length, 1); await ui.emit('aimix:pause');
  assert.equal(pending[0].request.signal.aborted, true); await ui.emit('pageshow', { persisted: true }); assert.equal(pending.length, 2);
  pending[1].resolve(pending[1].fallback()); await ui.settle(); assert.equal(ui.env.streams.length, 1);
  const restored = ui.env.streams[0]; restored.onopen();
  pending[0].resolve(response({ ...bootstrap('STALE'), profiles: [] })); await ui.settle();
  assert.equal(restored.closed, false); assert.equal(ui.env.streams.length, 1); assert.equal(ui.dom.ids.send.disabled, false);
  await ui.emit('pagehide');
});

test('reconnect: an unavailable target falls back to one bootstrap before a bounded history retry', async () => {
  let rejectNext = false;
  const ui = await mobileStateUiHarness({ count: 20, extraRoutes(url) {
    if (rejectNext && url.includes('/events?')) { rejectNext = false; return response({ error: { code: 'PROFILE_NOT_FOUND', message: 'synthetic missing source' } }, 404); }
  } });
  const start = ui.env.calls.length; rejectNext = true;
  await ui.emit('aimix:pause'); await ui.emit('aimix:resume');
  const reads = ui.env.calls.slice(start);
  assert.equal(reads.filter(call => call.url === '/api/bootstrap').length, 1);
  assert.equal(reads.filter(call => call.url.includes('/events?')).length, 2);
  assert.equal(ui.env.streams.at(-1).closed, false); assert.equal(reads.some(call => call.options.method === 'POST'), false);
  await ui.emit('pagehide');
});

test('reconnect: a backlog larger than the catch-up budget fetches latest immediately and keeps the reading window', async () => {
  const ui = await mobileStateUiHarness({ count: 1000 });
  ui.find('timeline-older').emit('click'); await ui.settle();
  Object.defineProperties(ui.dom.ids.conversation, { scrollHeight: { value: 5000 }, clientHeight: { value: 500 } }); ui.dom.ids.conversation.scrollTop = 0;
  const beforeKeys = ui.dom.ids.conversation.children.filter(node => node.dataset?.rowKey).map(node => node.dataset.rowKey);
  await ui.emit('aimix:pause');
  const values = ui.history.get('lab-claude');
  values.push(...Array.from({ length: 1200 }, (_, index) => ({ seq: 1001 + index, sourceId: 'lab-claude', role: 'assistant', type: 'message', text: 'new '+index })));
  const start = ui.env.calls.length; await ui.emit('aimix:resume');
  const reads = ui.env.calls.slice(start).filter(call => call.url.includes('/events?'));
  assert.equal(reads.length, 2); assert.ok(reads[1].url.endsWith('/events?limit=200'));
  assert.ok(ui.env.streams.at(-1).url.endsWith('after=2200'));
  assert.deepEqual(ui.dom.ids.conversation.children.filter(node => node.dataset?.rowKey).map(node => node.dataset.rowKey), beforeKeys);
  await ui.emit('pagehide');
});

test('history recovery uses one validated delta GET and resumes exactly at the delivered head', async () => {
  const ui = await mobileStateUiHarness({ count: 100, recovery: true });
  ui.dom.ids.prompt.value = '恢复时不能自动发'; ui.dom.ids.prompt.emit('input'); await ui.emit('aimix:pause');
  ui.history.get('lab-claude').push(...Array.from({ length: 3 }, (_, index) => ({ seq: 101 + index, sourceId: 'lab-claude', role: 'assistant', type: 'message', text: 'delta ' + index })));
  const before = ui.env.calls.length; await ui.emit('aimix:resume');
  assert.deepEqual(ui.env.calls.slice(before).filter(call => call.url.includes('/events?')).map(call => call.url), ['/api/profiles/lab-claude/events?after=100&recover=1']);
  assert.ok(ui.env.streams.at(-1).url.endsWith('after=103')); assert.match(ui.dom.ids.conversation.textContent, /delta 2/);
  assert.equal(ui.dom.ids.prompt.value, '恢复时不能自动发'); assert.equal(ui.dom.ids.send.disabled, true); ui.env.streams.at(-1).onopen();
  assert.equal(ui.dom.ids.send.disabled, false); assert.equal(ui.env.calls.some(call => call.options.method === 'POST'), false); await ui.emit('pagehide');
});

test('history recovery snapshots never mix a 128-row latest window with discontinuous old cache or skip the missing gap', async () => {
  const ui = await mobileStateUiHarness({ count: 100, recovery: true }); await ui.emit('aimix:pause');
  ui.history.get('lab-claude').push(...Array.from({ length: 820 }, (_, index) => ({ seq: 101 + index, sourceId: 'lab-claude', role: 'assistant', type: 'message', text: 'new ' + (101 + index) })));
  const before = ui.env.calls.length; await ui.emit('aimix:resume'); ui.env.streams.at(-1).onopen();
  const visible = () => ui.dom.ids.conversation.children.filter(node => node.dataset?.rowKey).map(node => Number(node.dataset.firstSeq));
  assert.equal(ui.env.calls.slice(before).filter(call => call.url.includes('/events?')).length, 1);
  assert.deepEqual(visible(), Array.from({ length: 128 }, (_, index) => 793 + index)); assert.ok(ui.env.streams.at(-1).url.endsWith('after=920'));
  const older = ui.env.calls.length; ui.find('timeline-older').emit('click'); await ui.settle();
  assert.ok(ui.env.calls.slice(older).some(call => call.url.includes('before=793&limit=200')));
  assert.deepEqual(visible(), Array.from({ length: 200 }, (_, index) => 593 + index));
  assert.equal(ui.env.calls.some(call => call.options.method === 'POST'), false); await ui.emit('pagehide');
});

test('a recovery snapshot keeps a pinned old page separate from the new latest cache', async () => {
  const ui = await mobileStateUiHarness({ count: 500, recovery: true });
  ui.find('timeline-older').emit('click'); await ui.settle();
  Object.defineProperties(ui.dom.ids.conversation, { scrollHeight: { value: 5000 }, clientHeight: { value: 500 } }); ui.dom.ids.conversation.scrollTop = 77;
  const visible = () => ui.dom.ids.conversation.children.filter(node => node.dataset?.rowKey).map(node => Number(node.dataset.firstSeq));
  const oldRows = visible(); await ui.emit('aimix:pause');
  ui.history.get('lab-claude').push(...Array.from({ length: 1000 }, (_, index) => ({ seq: 501 + index, sourceId: 'lab-claude', role: 'assistant', type: 'message', text: 'new ' + (501 + index) })));
  await ui.emit('aimix:resume'); ui.env.streams.at(-1).onopen();
  assert.deepEqual(visible(), oldRows); assert.equal(ui.dom.ids.conversation.scrollTop, 77);
  assert.ok(ui.env.streams.at(-1).url.endsWith('after=1500'));
  ui.dom.ids.conversation.aimixTimeline.showLatest(); await ui.settle();
  assert.equal(visible().at(-1), 1500); assert.ok(visible()[0] >= 1301);
  const before = ui.env.calls.length; ui.find('timeline-older').emit('click'); await ui.settle();
  const query = ui.env.calls.slice(before).find(call => call.url.includes('/events?')).url;
  assert.match(query, /before=(1373|1301)&limit=200$/); assert.ok(visible().at(-1) >= 1300);
  assert.equal(ui.env.calls.some(call => call.options.method === 'POST'), false); await ui.emit('pagehide');
});

function liveTailProbe(ui) {
  const conversation = ui.dom.ids.conversation, state = { following: true };
  // Stands in for the shell: isFollowing() is false while a finger is down.
  conversation.aimixScroll = { isFollowing: () => state.following };
  return { conversation, state,
    emit: seq => ui.env.streams.at(-1).dispatch('transcript', { seq, sourceId: 'lab-claude', role: 'assistant', type: 'message', text: 'live ' + seq }),
    visible: () => conversation.children.filter(node => node.dataset?.rowKey).map(node => Number(node.dataset.firstSeq)),
    reads: from => ui.env.calls.slice(from).filter(call => call.url.includes('/events?')).map(call => call.url) };
}

for (const recovery of [true, false]) {
  test('a record arriving during a touch does not freeze the live tail once the reader follows again (recovery ' + recovery + ')', async () => {
    const ui = await mobileStateUiHarness({ count: recovery ? 100 : 5000, recovery }), tail = liveTailProbe(ui), head = recovery ? 100 : 5000;
    const before = ui.env.calls.length;
    tail.emit(head + 1); assert.equal(tail.visible().at(-1), head + 1);
    tail.state.following = false; tail.emit(head + 2);
    const paused = tail.visible();
    assert.ok(ui.find('timeline-newer'), 'the pause is visible as a newer-records control');
    tail.state.following = true; tail.emit(head + 3);
    assert.equal(tail.visible().at(-1), head + 3); assert.ok(tail.visible().includes(head + 2));
    assert.equal(ui.find('timeline-newer'), undefined);
    tail.emit(head + 4); assert.equal(tail.visible().at(-1), head + 4);
    assert.ok(tail.visible().length <= 200); assert.notDeepEqual(tail.visible(), paused);
    assert.deepEqual(tail.reads(before), [], 'following again must not read history a second time');
    assert.equal(ui.env.calls.some(call => call.options.method === 'POST'), false); await ui.emit('pagehide');
  });
}

test('resumeLatest reveals paused records in place without a request and never releases a historical page', async () => {
  const ui = await mobileStateUiHarness({ count: 500, recovery: true }), tail = liveTailProbe(ui), timeline = tail.conversation.aimixTimeline;
  assert.equal(timeline.resumeLatest(), false, 'nothing is paused while following');
  tail.state.following = false; tail.emit(501); tail.emit(502);
  assert.equal(tail.visible().at(-1), 500);
  const before = ui.env.calls.length;
  assert.equal(timeline.resumeLatest(), true);
  assert.deepEqual(tail.visible().slice(-3), [500, 501, 502]); assert.equal(ui.find('timeline-newer'), undefined);
  assert.equal(timeline.resumeLatest(), false, 'the call is idempotent');
  assert.deepEqual(tail.reads(before), []);
  ui.find('timeline-older').emit('click'); await ui.settle();
  const page = tail.visible(); assert.ok(page.at(-1) < 500 - 127, 'an older page is on screen');
  tail.state.following = true;
  assert.equal(timeline.resumeLatest(), false); assert.deepEqual(tail.visible(), page);
  tail.emit(503); assert.deepEqual(tail.visible(), page, 'a live record must not replace a historical page');
  assert.equal(ui.env.calls.some(call => call.options.method === 'POST'), false); await ui.emit('pagehide');
});

test('resumeLatest goes to the newest record only when the shell reports a plain tap', async () => {
  const ui = await mobileStateUiHarness({ count: 300, recovery: true }), tail = liveTailProbe(ui), timeline = tail.conversation.aimixTimeline;
  let top = 40;
  Object.defineProperty(tail.conversation, 'scrollTop', { get: () => top, set: value => { top = value; }, configurable: true });
  tail.state.following = false; tail.emit(301);
  assert.equal(timeline.resumeLatest({ follow: true }), true);
  assert.equal(top, tail.conversation.scrollHeight, 'a tap while following returns to the end'); assert.equal(tail.visible().at(-1), 301);
  top = 40; tail.emit(302);
  assert.equal(tail.visible().at(-1), 301);
  assert.equal(timeline.resumeLatest(), true);
  assert.equal(top, 40, 'a reader who scrolled back keeps the reading position'); assert.equal(tail.visible().at(-1), 302);
  assert.equal(ui.env.calls.some(call => call.options.method === 'POST'), false); await ui.emit('pagehide');
});

test('back to latest uses the streamed window while live and reads again only when it is not', async () => {
  const ui = await mobileStateUiHarness({ count: 500, recovery: true }), tail = liveTailProbe(ui), timeline = tail.conversation.aimixTimeline;
  tail.state.following = false; tail.emit(501);
  let before = ui.env.calls.length;
  timeline.showLatest(); await ui.settle();
  assert.equal(tail.visible().at(-1), 501); assert.deepEqual(tail.reads(before), [], 'the live window is already in memory');
  ui.find('timeline-older').emit('click'); await ui.settle();
  before = ui.env.calls.length; timeline.showLatest(); await ui.settle();
  assert.equal(tail.visible().at(-1), 501); assert.deepEqual(tail.reads(before), [], 'leaving a historical page needs no request either');
  // Without a live stream the cached window may be behind: read it again.
  await ui.emit('aimix:pause'); await ui.emit('aimix:resume');
  before = ui.env.calls.length; timeline.showLatest(); await ui.settle();
  assert.ok(tail.reads(before).some(url => url.endsWith('/events?limit=200')));
  assert.equal(ui.env.calls.some(call => call.options.method === 'POST'), false); await ui.emit('pagehide');
});

test('an older page opens at its end and a newer page at its start', async () => {
  const ui = await mobileStateUiHarness({ count: 900, recovery: true }), conversation = ui.dom.ids.conversation;
  let top = 0;
  Object.defineProperty(conversation, 'scrollTop', { get: () => top, set: value => { top = value; } });
  Object.defineProperties(conversation, { scrollHeight: { value: 5000, configurable: true }, clientHeight: { value: 500, configurable: true } });
  ui.find('timeline-older').emit('click'); await ui.settle();
  assert.ok(top > 0 && top < 5000 - 500, 'the older page lands at its end, short of the follow position');
  ui.find('timeline-older').emit('click'); await ui.settle(); top = 123;
  ui.find('timeline-newer').emit('click'); await ui.settle();
  assert.equal(top, 0);
  assert.equal(ui.env.calls.some(call => call.options.method === 'POST'), false); await ui.emit('pagehide');
});

test('a burst of live records is drawn once per frame, in stream order, and a dropped burst is read again', async () => {
  const ui = await mobileStateUiHarness({ count: 100, recovery: true }), tail = liveTailProbe(ui), stream = ui.env.streams.at(-1);
  const frames = []; let cancelled = 0;
  ui.env.context.window.requestAnimationFrame = callback => { frames.push(callback); return frames.length; };
  ui.env.context.window.cancelAnimationFrame = () => { cancelled++; };
  tail.emit(101); tail.emit(102); tail.emit(103);
  assert.equal(tail.visible().at(-1), 100, 'nothing is drawn before the frame'); assert.equal(frames.length, 1);
  frames.shift()();
  assert.deepEqual(tail.visible().slice(-4), [100, 101, 102, 103]);
  tail.emit(104); assert.equal(tail.visible().at(-1), 103);
  stream.dispatch('state', { status: 'ready' });
  assert.equal(tail.visible().at(-1), 104, 'a state event never overtakes the records sent before it'); assert.ok(cancelled >= 1);
  tail.emit(105); assert.equal(tail.visible().at(-1), 104);
  await ui.emit('aimix:pause');
  ui.history.get('lab-claude').push(...[101, 102, 103, 104, 105].map(seq => ({ seq, sourceId: 'lab-claude', role: 'assistant', type: 'message', text: 'live ' + seq })));
  const before = ui.env.calls.length; await ui.emit('aimix:resume');
  assert.deepEqual(tail.reads(before), ['/api/profiles/lab-claude/events?after=104&recover=1'], 'the undrawn record did not advance the cursor');
  assert.equal(tail.visible().at(-1), 105);
  assert.equal(ui.env.calls.some(call => call.options.method === 'POST'), false); await ui.emit('pagehide');
});

test('the first screen opens from the last discovery and one full read then confirms the current windows', async () => {
  let reads = 0;
  const ui = await mobileStateUiHarness({ count: 20, recovery: true, extraRoutes: (target, request, fallback) => {
    if (target !== '/api/bootstrap') return null;
    reads++;
    if (reads === 1) return fallback().json().then(body => response({ ...body, discovery: { snapshot: true, refreshing: true, ageMs: 1200 } }));
    // The window shown from the snapshot has since closed.
    return fallback().json().then(body => response({ ...body, profiles: body.profiles.filter(profile => profile.id === 'lab-codex') }));
  } });
  const bootstraps = ui.env.calls.filter(call => call.url === '/api/bootstrap');
  assert.deepEqual(bootstraps.map(call => call.snapshot === true), [true, false], 'one snapshot read, then exactly one full read');
  assert.ok(ui.env.calls.some(call => call.url.startsWith('/api/profiles/lab-claude/events?')), 'the snapshot was enough to start reading');
  assert.equal(ui.dom.ids.conversation.dataset.profile, 'lab-codex', 'the full read replaced the closed window');
  assert.equal(ui.env.calls.some(call => call.options.method === 'POST'), false); await ui.emit('pagehide');
});

test('a fresh bootstrap answer needs no confirming read', async () => {
  const ui = await mobileStateUiHarness({ count: 20, recovery: true });
  const bootstraps = ui.env.calls.filter(call => call.url === '/api/bootstrap');
  assert.deepEqual(bootstraps.map(call => call.snapshot === true), [true]);
  await ui.emit('pagehide');
});

test('bootstrap snapshot falls back once on an older gateway and is never used to answer a full read', async () => {
  const old = harness((url, options, { snapshot }) => snapshot ? response({ error: { code: 'INVALID_QUERY', message: '此接口不接受查询参数。' } }, 400)
    : response({ ...bootstrap('A'), profiles: [] }));
  const legacy = new old.Client();
  assert.equal((await legacy.bootstrap({ snapshot: true })).discovery, null);
  await legacy.bootstrap({ snapshot: true });
  assert.deepEqual(old.calls.map(call => call.snapshot === true), [true, false, false], 'the rejected form is not requested again');

  const gate = deferred();
  const env = harness((url, options, { snapshot }) => snapshot ? gate.promise : response({ ...bootstrap('A'), profiles: [readOnlyProfile('codex-local')] }));
  const client = new env.Client();
  const fast = client.bootstrap({ snapshot: true }), again = client.bootstrap({ snapshot: true }), full = client.bootstrap();
  await flush(); assert.equal(env.calls.length, 1, 'snapshot callers share one request and the full read waits its turn');
  gate.resolve(response({ ...bootstrap('A'), profiles: [], discovery: { snapshot: true, refreshing: true, ageMs: 7 } }));
  const first = await fast; assert.equal(first.discovery.refreshing, true); assert.equal(first.discovery.ageMs, 7); assert.equal(first.profiles.length, 0);
  assert.equal((await again).discovery.ageMs, 7);
  const confirmed = await full;
  assert.equal(confirmed.discovery, null); assert.equal(confirmed.profiles.length, 1);
  assert.deepEqual(env.calls.map(call => call.snapshot === true), [true, false]);
});

test('an empty recovery snapshot honors head zero despite an older higher global cursor', async () => {
  let empty = false;
  const ui = await mobileStateUiHarness({ count: 100, recovery: true, extraRoutes(url, request, fallback) {
    if (empty && url.includes('recover=1')) return fallback().json().then(body => response({ ...body, cursor: 500 }));
  } });
  ui.dom.ids.prompt.value = '零头也保留草稿'; ui.dom.ids.prompt.emit('input'); await ui.emit('aimix:pause'); ui.history.set('lab-claude', []); empty = true;
  const before = ui.env.calls.length; await ui.emit('aimix:resume');
  assert.equal(ui.env.calls.slice(before).filter(call => call.url.includes('/events?')).length, 1);
  assert.ok(ui.env.streams.at(-1).url.endsWith('after=0')); assert.equal(ui.stats().events, 0); assert.equal(ui.dom.ids.prompt.value, '零头也保留草稿');
  assert.equal(ui.env.calls.some(call => call.options.method === 'POST'), false); await ui.emit('pagehide');
});

test('cursor-ahead recovery installs a nonempty lower snapshot once and ignores a higher source cursor', async () => {
  let recovering = false;
  const ui = await mobileStateUiHarness({ count: 800, recovery: true, extraRoutes(url, request, fallback) {
    if (recovering && url.includes('recover=1')) return fallback().json().then(body => response({ ...body, cursor: 900 }));
  } });
  await ui.emit('aimix:pause'); ui.history.get('lab-claude').splice(600); recovering = true;
  const before = ui.env.calls.length; await ui.emit('aimix:resume');
  assert.deepEqual(ui.env.calls.slice(before).filter(call => call.url.includes('/events?')).map(call => call.url), ['/api/profiles/lab-claude/events?after=800&recover=1']);
  assert.ok(ui.env.streams.at(-1).url.endsWith('after=600'));
  assert.deepEqual(ui.dom.ids.conversation.children.filter(node => node.dataset?.rowKey).map(node => Number(node.dataset.firstSeq)), Array.from({ length: 128 }, (_, index) => 473 + index));
  assert.equal(ui.env.calls.some(call => call.options.method === 'POST'), false); await ui.emit('pagehide');
});

test('a single oversized recovery event remains whole and its previous page begins immediately before it', async () => {
  const ui = await mobileStateUiHarness({ count: 100, recovery: true }); await ui.emit('aimix:pause');
  ui.history.get('lab-claude').push(...Array.from({ length: 820 }, (_, index) => ({ seq: 101 + index, sourceId: 'lab-claude', role: 'assistant', type: 'message', text: index === 819 ? 'Z'.repeat(1_100_000) : 'gap ' + index })));
  const before = ui.env.calls.length; await ui.emit('aimix:resume'); ui.env.streams.at(-1).onopen();
  const rows = ui.dom.ids.conversation.children.filter(node => node.dataset?.rowKey);
  assert.equal(rows.length, 1); assert.equal(rows[0].dataset.firstSeq, '920'); assert.match(rows[0].textContent, /Z{1100000}/);
  assert.equal(ui.env.calls.slice(before).filter(call => call.url.includes('/events?')).length, 1);
  const earlier = ui.env.calls.length; ui.find('timeline-older').emit('click'); await ui.settle();
  assert.ok(ui.env.calls.slice(earlier).some(call => call.url.includes('before=920&limit=200')));
  const first = ui.dom.ids.conversation.children.find(node => node.dataset?.rowKey); assert.equal(first.dataset.firstSeq, '720'); await ui.emit('pagehide');
});

test('new recovery opens current state and SSE before restoring an uncached saved reading anchor', async () => {
  const storage = memoryStorage(), memory = sessionMemoryApi.createMemory({ origin: 'http://127.0.0.1', storage });
  memory.write('lab-claude', { draft: '旧页草稿', reading: { rowKey: 'message:100', seq: 100, offset: 10, followLatest: false } }); memory.select('lab-claude'); memory.flush(); memory.destroy();
  const pending = [];
  const ui = await mobileStateUiHarness({ count: 1000, recovery: true, storage, extraRoutes(url, request, fallback) {
    if (/before=101|after=100&/.test(url) && !url.includes('recover=')) { const item = { ...deferred(), request, fallback }; pending.push(item); return item.promise; }
  } });
  assert.equal(ui.env.streams.length, 1); assert.ok(ui.env.streams[0].url.endsWith('after=1000'));
  assert.equal(ui.dom.ids.send.disabled, false, 'the verified current state is usable while old reading pages wait');
  assert.equal(ui.dom.ids.prompt.value, '旧页草稿'); assert.equal(pending.length, 2);
  pending[1].resolve(pending[1].fallback()); pending[0].resolve(pending[0].fallback()); await ui.settle();
  assert.equal(ui.env.streams.length, 1); assert.match(ui.dom.ids.conversation.textContent, /synthetic 100/);
  assert.equal(ui.dom.ids.prompt.value, '旧页草稿'); assert.equal(ui.env.calls.some(call => call.options.method === 'POST'), false); await ui.emit('pagehide');
});

test('reader interaction cancels late saved-anchor restoration without closing the recovered connection', async () => {
  const storage = memoryStorage(), memory = sessionMemoryApi.createMemory({ origin: 'http://127.0.0.1', storage });
  memory.write('lab-claude', { reading: { rowKey: 'message:100', seq: 100, offset: 0, followLatest: false } }); memory.select('lab-claude'); memory.flush(); memory.destroy();
  const pending = [];
  const ui = await mobileStateUiHarness({ count: 1000, recovery: true, storage, extraRoutes(url, request, fallback) {
    if (/before=101|after=100&/.test(url) && !url.includes('recover=')) { const item = { ...deferred(), request, fallback }; pending.push(item); return item.promise; }
  } });
  const stream = ui.env.streams.at(-1); ui.dom.ids.conversation.emit('wheel');
  assert.equal(pending.length, 2); assert.ok(pending.every(item => item.request.signal.aborted));
  for (const item of pending) item.resolve(item.fallback()); await ui.settle();
  assert.equal(ui.env.streams.at(-1), stream); assert.equal(stream.closed, false);
  const rows = ui.dom.ids.conversation.children.filter(node => node.dataset?.rowKey); assert.ok(rows.every(node => Number(node.dataset.firstSeq) >= 873));
  assert.equal(ui.env.calls.some(call => call.options.method === 'POST'), false); await ui.emit('pagehide');
});

test('history recovery validates mode, coverage, source, and actual UTF-8 byte limits before changing state', async () => {
  const id = 'lab-claude', events = Array.from({ length: 5 }, (_, index) => ({ seq: index + 1, sourceId: id, type: 'message', role: 'assistant', text: 'fixture' }));
  const sourceProfile = { id, label: id, provider: 'claude', kind: 'fixture', status: 'ready' };
  const mutations = [
    value => { value.recovery.after = 2; }, value => { value.recovery.head = 6; }, value => { value.recovery.mode = 'other'; },
    value => { value.page.direction = 'latest'; }, value => { value.page.firstSeq = 3; }, value => { value.sourceId = 'lab-codex'; },
    value => { value.cursor = 4; }, value => { value.recovery.reason = 'event_limit'; },
    value => { value.events[1].seq = 6; value.recovery.head = 6; value.page.nextAfter = 6; value.page.lastSeq = 6; value.cursor = 6; },
    value => { value.events.forEach(event => { event.text = '大'.repeat(200000); }); },
    value => { value.events.forEach(event => { event.text = 'Z'.repeat(600000); }); value.recovery.mode = 'snapshot'; value.recovery.reason = 'byte_limit'; value.page.direction = 'latest'; value.page.hasMore = true; }
  ];
  for (const mutate of mutations) {
    const body = structuredClone({ ...readHistoryEvents(events, 3, { recover: true }), instanceId: 'A', cursor: 5, status: 'ready' });
    mutate(body);
    const env = harness(url => response(url === '/api/bootstrap' ? { ...bootstrap('A'), profiles: [sourceProfile], historyPagination: { version: 1, defaultLimit: 200, maxLimit: 500 }, historyRecovery: HISTORY_RECOVERY } : body));
    const client = new env.Client(); await client.bootstrap();
    await assert.rejects(client.history(id, 3, { recover: true }), error => /^INVALID_HISTORY_/.test(error.code));
    assert.equal(client.profiles[0].status, 'ready'); assert.equal(env.calls.some(call => call.options.method === 'POST'), false);
  }
});

test('SSE promotes anchor-prefetched records into covered live history without duplicating their rows', async () => {
  const storage = memoryStorage(), memory = sessionMemoryApi.createMemory({ origin: 'http://127.0.0.1', storage });
  memory.write('lab-claude', { reading: { rowKey: 'message:850', seq: 850, offset: 0, followLatest: false } }); memory.select('lab-claude'); memory.flush(); memory.destroy();
  const pending = [];
  const ui = await mobileStateUiHarness({ count: 1000, recovery: true, storage, extraRoutes(url, request, fallback) {
    if (/before=851|after=850&/.test(url) && !url.includes('recover=')) { const item = { ...deferred(), fallback }; pending.push(item); return item.promise; }
  } });
  const additions = Array.from({ length: 50 }, (_, index) => ({ seq: 1001 + index, sourceId: 'lab-claude', type: 'message', role: 'assistant', text: 'prefetched ' + (1001 + index) }));
  ui.history.get('lab-claude').push(...additions);
  for (const item of pending) item.resolve(item.fallback()); await ui.settle();
  for (const event of additions) ui.env.streams.at(-1).dispatch('transcript', { ...event, instanceId: 'A' });
  const historyReads = ui.env.calls.filter(call => call.url.includes('/events?')).length;
  ui.dom.ids.conversation.aimixTimeline.setFilter('all', { follow: true });
  const liveRows = ui.dom.ids.conversation.children.filter(node => node.dataset?.rowKey).map(node => Number(node.dataset.firstSeq));
  assert.equal(liveRows.at(-1), 1050); assert.equal(new Set(liveRows).size, liveRows.length);
  assert.equal(ui.env.calls.filter(call => call.url.includes('/events?')).length, historyReads);
  await ui.emit('aimix:pause'); const before = ui.env.calls.length; await ui.emit('aimix:resume');
  assert.ok(ui.env.calls.slice(before).some(call => call.url.endsWith('after=1050&recover=1')));
  assert.ok(ui.env.streams.at(-1).url.endsWith('after=1050'));
  ui.dom.ids.conversation.aimixTimeline.showLatest(); await ui.settle();
  const rows = ui.dom.ids.conversation.children.filter(node => node.dataset?.rowKey).map(node => Number(node.dataset.firstSeq));
  assert.equal(new Set(rows).size, rows.length); assert.ok(rows.includes(1050));
  assert.equal(ui.env.calls.some(call => call.options.method === 'POST'), false); await ui.emit('pagehide');
});

test('old or unrecognized history recovery capabilities retain the original pagination fallback', async () => {
  for (const capability of [undefined, { ...HISTORY_RECOVERY, version: 2 }, { ...HISTORY_RECOVERY, maxDeltaEvents: 0 }]) {
    const ui = await mobileStateUiHarness({ count: 300, extraRoutes(url, request, fallback) {
      if (url === '/api/bootstrap') return fallback().json().then(body => response({ ...body, historyRecovery: capability }));
    } });
    await ui.emit('aimix:pause'); await ui.emit('aimix:resume');
    assert.equal(ui.env.calls.some(call => call.url.includes('recover=1')), false);
    assert.ok(ui.env.calls.some(call => call.url.endsWith('after=300&limit=200')));
    assert.equal(ui.env.calls.some(call => call.options.method === 'POST'), false); await ui.emit('pagehide');
  }
});

test('a late cancelled recovery snapshot cannot reset the selected conversation or replace its draft', async () => {
  let hold = false; const pending = [];
  const ui = await mobileStateUiHarness({ count: 1000, recovery: true, extraRoutes(url, request) {
    if (hold && url.includes('/lab-claude/events?') && url.includes('recover=1')) { const item = { ...deferred(), request }; pending.push(item); return item.promise; }
  } });
  hold = true; await ui.emit('aimix:pause'); await ui.emit('aimix:resume'); assert.equal(pending.length, 1);
  ui.dom.document.querySelector('.profiles').children.find(button => button.dataset.profile === 'lab-codex').emit('click'); await ui.settle();
  ui.env.streams.at(-1).onopen(); ui.dom.ids.prompt.value = 'B的独立草稿'; ui.dom.ids.prompt.emit('input');
  const currentStream = ui.env.streams.at(-1); assert.equal(pending[0].request.signal.aborted, true);
  pending[0].resolve(response({ instanceId: 'FORGED-OLD', events: [], cursor: 0, recovery: { version: 1, mode: 'snapshot', after: 1000, head: 0, reason: 'cursor_ahead' } })); await ui.settle();
  assert.equal(ui.dom.ids.conversation.dataset.profile, 'lab-codex'); assert.equal(ui.dom.ids.prompt.value, 'B的独立草稿');
  assert.equal(ui.env.streams.at(-1), currentStream); assert.equal(currentStream.closed, false);
  assert.equal(ui.env.calls.some(call => call.options.method === 'POST'), false); await ui.emit('pagehide');
});

test('a current recovery snapshot preserves an unresolved send and its original input without posting any recovery action', async () => {
  const ready = codexProfile(codexIds[0], { conversationId: codexIds[0], executionStatus: 'busy', capabilities: { read: true, write: true, steer: true, stop: true } });
  let requestId;
  const ui = await mobileStateUiHarness({ count: 100, recovery: true, initialProfiles: [ready], onPost(url, request, setProfiles) {
    assert.ok(url.endsWith('/messages')); requestId = JSON.parse(request.body).requestId;
    const unknown = { ...ready, capabilities: { read: true, write: false, steer: false, stop: false },
      control: { ...ready.control, state: 'unknown', lastAction: { requestId, action: 'send', state: 'unknown', code: 'CONTROL_OUTCOME_UNKNOWN' } } };
    setProfiles([unknown]); return response({ ...unknown, instanceId: 'A', requestId, action: 'send', acknowledged: false }, 202);
  } });
  ui.dom.ids.prompt.value = '只能发送一次的原输入'; ui.dom.ids.prompt.emit('input'); ui.dom.ids.composer.emit('submit'); await ui.settle();
  assert.ok(requestId); assert.equal(ui.env.calls.filter(call => call.options.method === 'POST').length, 1);
  await ui.emit('aimix:pause');
  ui.history.get(ready.id).push(...Array.from({ length: 1000 }, (_, index) => ({ seq: 101 + index, sourceId: ready.id, type: 'message', role: 'assistant', text: 'new output ' + index })));
  const before = ui.env.calls.length; await ui.emit('aimix:resume'); ui.env.streams.at(-1).onopen();
  assert.equal(ui.dom.ids.prompt.value, '只能发送一次的原输入'); assert.equal(ui.dom.ids.send.disabled, true);
  assert.match(ui.dom.ids['pal-control-state'].textContent, /结果未知/);
  assert.equal(ui.env.calls.slice(before).filter(call => call.url.includes('/events?')).length, 1);
  assert.equal(ui.env.calls.slice(before).some(call => call.options.method === 'POST'), false); await ui.emit('pagehide');
});

test('reconnect: joining a directory bootstrap makes its obsolete GET cancellable without blocking the next read', async () => {
  const pending = [], env = harness((url, request) => {
    assert.equal(url, '/api/bootstrap'); const item = { ...deferred(), request }; pending.push(item); return item.promise;
  });
  const client = new env.Client(), first = client.bootstrap(), controller = new AbortController();
  const joined = client.bootstrap({ signal: controller.signal }); assert.equal(pending.length, 1, 'the joiner shares the running read');
  const joinedRejected = assert.rejects(joined, { code: 'REQUEST_CANCELLED' });
  controller.abort(); assert.equal(pending[0].request.signal.aborted, true);
  const next = client.bootstrap(); assert.equal(pending.length, 2);
  pending[1].resolve(response(bootstrap('NEW'))); await next;
  pending[0].resolve(response(bootstrap('OLD'))); await joinedRejected; await flush();
  // The directory read that started it never cancelled anything: it is served
  // by a fresh read instead of failing, and the stale answer is never installed.
  assert.equal(client.instanceId, 'NEW'); assert.equal(client.csrfToken, 'csrf-NEW');
  assert.equal(pending.length, 3, 'the caller without a signal reads again');
  pending[2].resolve(response(bootstrap('NEWER')));
  assert.equal((await first).instanceId, 'NEWER'); assert.equal(client.instanceId, 'NEWER');
});

test('a sidebar or application refresh is not failed when a conversation sync it joined is cancelled', async () => {
  const pending = [], env = harness((url, request) => {
    assert.equal(url, '/api/bootstrap'); const item = { ...deferred(), request }; pending.push(item); return item.promise;
  });
  const client = new env.Client(), sync = new AbortController();
  const refresh = client.bootstrap();
  const joined = client.bootstrap({ signal: sync.signal });
  const joinedRejected = assert.rejects(joined, { code: 'REQUEST_CANCELLED' });
  // Switching conversation cancels the sync; the refresh did not ask for that.
  sync.abort();
  // A browser fetch rejects as soon as its request is aborted.
  pending[0].resolve(Promise.reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
  await joinedRejected; await flush();
  assert.equal(pending.length, 2);
  pending[1].resolve(response(bootstrap('A')));
  assert.equal((await refresh).instanceId, 'A');
});

test('a caller whose own read was not cancelled is served by the next read when another caller cancels the shared one', async () => {
  const pending = [], env = harness((url, request) => {
    assert.equal(url, '/api/bootstrap'); const item = { ...deferred(), request }; pending.push(item); return item.promise;
  });
  const client = new env.Client(), opening = new AbortController(), switching = new AbortController();
  // The page is opening; a second reader joins the same request and is then
  // cancelled, as happens when the user moves to another conversation.
  const page = client.bootstrap({ signal: opening.signal });
  const other = client.bootstrap({ signal: switching.signal });
  assert.equal(pending.length, 1);
  const otherRejected = assert.rejects(other, { code: 'REQUEST_CANCELLED' });
  switching.abort(); assert.equal(pending[0].request.signal.aborted, true);
  pending[0].resolve(response(bootstrap('OLD')));
  await otherRejected; await flush();
  // The opening page did not cancel anything: it gets a fresh read, not an error.
  assert.equal(pending.length, 2, 'the surviving caller reads again');
  pending[1].resolve(response(bootstrap('NEW')));
  assert.equal((await page).instanceId, 'NEW'); assert.equal(client.instanceId, 'NEW');
  // Its own cancellation still ends its read.
  const last = client.bootstrap({ signal: opening.signal }); assert.equal(pending.length, 3);
  const lastRejected = assert.rejects(last, { code: 'REQUEST_CANCELLED' });
  opening.abort(); pending[2].resolve(response(bootstrap('LATE'))); await lastRejected; await flush();
  assert.equal(pending.length, 3, 'a cancelled caller never reads again'); assert.equal(client.instanceId, 'NEW');
});

test('reconnect: remote history and gateway verification run in parallel and both finish before SSE enables controls', async () => {
  const session = deferred(); let hold = false;
  const ui = await mobileStateUiHarness({ count: 20, remote: true, extraRoutes(url) {
    if (hold && url === '/gateway/session') return session.promise;
  } });
  const before = ui.env.calls.length, streams = ui.env.streams.length; hold = true;
  await ui.emit('aimix:pause'); await ui.emit('aimix:resume');
  const reads = ui.env.calls.slice(before);
  assert.equal(reads.filter(call => call.url === '/gateway/session').length, 1);
  assert.equal(reads.filter(call => call.url.includes('/events?')).length, 1);
  assert.equal(reads.some(call => call.url === '/api/bootstrap'), false);
  assert.equal(ui.env.streams.length, streams); assert.equal(ui.dom.ids.send.disabled, true);
  session.resolve(response({ ok: true, authenticated: true, gateway: { ...pairedGateway(), csrfToken: 'N'.repeat(43) } })); await ui.settle();
  assert.equal(ui.env.streams.length, streams + 1); assert.equal(ui.dom.ids.send.disabled, true);
  ui.env.streams.at(-1).onopen(); assert.equal(ui.dom.ids.send.disabled, false);
  assert.equal(ui.env.calls.some(call => call.options.method === 'POST'), false); await ui.emit('pagehide');
});

test('reconnect: gateway-only restart rotates CSRF and newer credential reads defeat both late response orders', async () => {
  const pending = [], gateway = token => ({ ...pairedGateway(), csrfToken: token.repeat(43) }); let hold = false;
  const env = harness((url, request) => {
    if (!hold) return response({ ...bootstrap('A'), gateway: gateway('D') });
    const item = { ...deferred(), url, request }; pending.push(item); return item.promise;
  }, { location: { protocol: 'https:', hostname: 'gateway.invalid' } });
  const client = new env.Client(); await client.bootstrap(); hold = true;
  const sessionFirst = client.refreshGatewaySession(), bootstrapSecond = client.bootstrap();
  pending[1].resolve(response({ ...bootstrap('A'), gateway: gateway('N') })); await bootstrapSecond;
  pending[0].resolve(response({ ok: true, authenticated: true, gateway: gateway('D') })); await sessionFirst;
  assert.equal(client.deviceCsrfToken, 'N'.repeat(43));
  const bootstrapFirst = client.bootstrap(), sessionSecond = client.refreshGatewaySession();
  pending[3].resolve(response({ ok: true, authenticated: true, gateway: gateway('R') })); await sessionSecond;
  pending[2].resolve(response({ ...bootstrap('A'), gateway: gateway('N') })); await bootstrapFirst;
  assert.equal(client.deviceCsrfToken, 'R'.repeat(43)); assert.equal(client.instanceId, 'A');
  const local = harness(() => assert.fail('loopback must not request a gateway'));
  await new local.Client().refreshGatewaySession();
});

test('reconnect: newer gateway credentials still win when the earlier request finishes first', async () => {
  for (const firstIsBootstrap of [false, true]) {
    const pending = [], gateway = token => ({ ...pairedGateway(), csrfToken: token.repeat(43) }); let hold = false;
    const env = harness((url) => {
      if (!hold) return response({ ...bootstrap('A'), gateway: gateway('D') });
      const item = { ...deferred(), url }; pending.push(item); return item.promise;
    }, { location: { protocol: 'https:', hostname: 'gateway.invalid' } });
    const client = new env.Client(); await client.bootstrap(); hold = true;
    const first = firstIsBootstrap ? client.bootstrap() : client.refreshGatewaySession();
    const second = firstIsBootstrap ? client.refreshGatewaySession() : client.bootstrap();
    const reply = (item, token) => response(item.url === '/api/bootstrap' ? { ...bootstrap('A'), gateway: gateway(token) } : { ok: true, authenticated: true, gateway: gateway(token) });
    pending[0].resolve(reply(pending[0], 'D')); await first;
    pending[1].resolve(reply(pending[1], 'N')); await second;
    assert.equal(client.deviceCsrfToken, 'N'.repeat(43), 'later-started credential read wins regardless of completion order');
  }
});

test('reconnect: revoked gateway session blocks an otherwise successful history without replaying or bootstrapping', async () => {
  let revoked = false;
  const ui = await mobileStateUiHarness({ count: 20, remote: true, extraRoutes(url) {
    if (revoked && url === '/gateway/session') return response({ error: { code: 'DEVICE_AUTH_REQUIRED', message: 'synthetic revoked device' } }, 401);
  } });
  const before = ui.env.calls.length, streams = ui.env.streams.length; revoked = true;
  await ui.emit('aimix:pause'); await ui.emit('aimix:resume');
  assert.equal(ui.env.streams.length, streams); assert.equal(ui.dom.ids.send.disabled, true);
  assert.equal(ui.env.calls.slice(before).some(call => call.url === '/api/bootstrap' || call.options.method === 'POST'), false);
});

test('reconnect: waiting for gateway verification never rolls back a newer unknown control result', async () => {
  const pending = deferred(), profile = codexProfile(codexIds[0]); let hold = false, client;
  const ui = await mobileStateUiHarness({ count: 20, remote: true, initialProfiles: [profile], onClient(value) { client = value; }, extraRoutes(url) {
    if (hold && url === '/gateway/session') return pending.promise;
  } });
  hold = true; await ui.emit('aimix:pause'); await ui.emit('aimix:resume');
  client.updateProfile(profile.id, { capabilities: { read: true, write: false, stop: false },
    control: { ...profile.control, state: 'unknown', lastAction: { requestId: 'unknown-after-history', action: 'send', state: 'unknown' } } });
  pending.resolve(response({ ok: true, authenticated: true, gateway: pairedGateway() })); await ui.settle(); ui.env.streams.at(-1).onopen();
  assert.equal(client.profiles[0].control.state, 'unknown'); assert.equal(ui.dom.ids.send.disabled, true);
  assert.equal(ui.env.calls.some(call => call.options.method === 'POST'), false); await ui.emit('pagehide');
});

for (const remote of [false, true]) test('reconnect: a changed history conversation refreshes its identity without another resume event' + (remote ? ' while gateway verification waits' : ''), async () => {
  const first = claudeConsoleProfile('pal-cli-lab', { conversationId: codexIds[0] });
  const next = { ...first, conversationId: codexIds[1] }, pending = deferred(); let client, hold = false;
  const ui = await mobileStateUiHarness({ count: 20, remote, initialProfiles: [first], onClient(value) { client = value; }, extraRoutes(url) {
    if (hold && url === '/gateway/session') return pending.promise;
  } });
  ui.dom.ids.prompt.value = '只属于原会话的草稿'; ui.dom.ids.prompt.emit('input');
  const before = ui.env.calls.length, streams = ui.env.streams.length;
  await ui.emit('aimix:pause'); ui.setProfiles([next]); hold = remote;
  await ui.emit('aimix:resume');
  if (remote) {
    client.updateProfile(first.id, { control: { ...first.control, state: 'unknown' }, capabilities: { read: true, write: false, stop: false } });
    pending.resolve(response({ ok: true, authenticated: true, gateway: pairedGateway() })); await ui.settle();
  }
  assert.equal(ui.env.calls.slice(before).filter(call => call.url === '/api/bootstrap').length, 1);
  assert.equal(client.profiles.find(profile => profile.id === first.id).conversationId, next.conversationId);
  assert.equal(ui.env.streams.length, streams + 1); assert.equal(ui.dom.ids.prompt.value, '');
  const memory = sessionMemoryApi.createMemory({ origin: remote ? 'https://gateway.invalid' : 'http://127.0.0.1', storage: ui.storage });
  assert.equal(memory.read({ profileId: first.id, conversationId: first.conversationId }).draft, '只属于原会话的草稿'); memory.destroy();
  assert.equal(ui.env.calls.some(call => call.options.method === 'POST'), false); await ui.emit('pagehide');
});

test('reconnect: inconsistent history and directory identities back off instead of looping immediate reads', async () => {
  const timers = recoveryTimers(), profile = claudeConsoleProfile('pal-cli-lab', { conversationId: codexIds[0] }); let mismatch = false, reads = 0;
  const ui = await mobileStateUiHarness({ count: 20, timers, initialProfiles: [profile], extraRoutes(url, request, fallback) {
    if (mismatch && url.includes('/events?')) {
      if (++reads > 4) return response({ error: { code: 'SYNTHETIC_READ_BOUND', message: 'bounded fixture' } }, 500);
      return fallback().json().then(body => response({ ...body, conversationId: codexIds[1] }));
    }
  } });
  const before = ui.env.calls.length, streams = ui.env.streams.length;
  mismatch = true; await ui.emit('aimix:pause'); await ui.emit('aimix:resume');
  assert.equal(reads, 2); assert.equal(ui.env.calls.slice(before).filter(call => call.url === '/api/bootstrap').length, 1);
  assert.ok([...timers.pending.values()].some(timer => timer.ms === 1000));
  assert.equal(ui.env.streams.length, streams); assert.equal(ui.dom.ids.send.disabled, true);
  assert.equal(ui.env.calls.some(call => call.options.method === 'POST'), false); await ui.emit('pagehide');
});

test('conversation mismatch refreshes only identity and never resends the rejected profile POST', async () => {
  const oldId = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa', newId = 'bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb';
  let identity = oldId;
  const env = harness((target, request) => {
    if (target === '/api/bootstrap') return response({ ...bootstrap('A'), profiles: [claudeConsoleProfile('pal-cli-lab', { conversationId: identity })] });
    assert.equal(request.method, 'POST');
    assert.equal(request.headers['X-AImix-Conversation'], oldId);
    identity = newId;
    return response({ error: { code: 'CONVERSATION_CHANGED', message: 'Original conversation changed' } }, 409);
  });
  const client = new env.Client(); await client.bootstrap();
  await assert.rejects(client.request('/api/profiles/pal-cli-lab/messages', { method: 'POST', body: { text: 'old conversation only', requestId: 'scope-guard' } }), error => error.code === 'CONVERSATION_CHANGED' && error.uncertain === false);
  assert.equal(client.profiles[0].conversationId, newId);
  assert.equal(env.calls.filter(call => call.options.method === 'POST').length, 1);
  assert.equal(env.calls.filter(call => call.url === '/api/bootstrap').length, 2);
});

test('a reopened Claude conversation cannot inherit or receive the previous conversation draft', async () => {
  const oldId = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa', newId = 'bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb';
  const storage = memoryStorage();
  const seed = sessionMemoryApi.createMemory({ origin: 'http://127.0.0.1', storage });
  seed.write({ profileId: 'pal-cli-lab', conversationId: oldId }, { draft: '只属于旧会话' });
  seed.select({ profileId: 'pal-cli-lab', conversationId: oldId }); seed.flush(); seed.destroy();
  const ui = await mobileStateUiHarness({ storage, count: 2, initialProfiles: [claudeConsoleProfile('pal-cli-lab', { conversationId: oldId })],
    onPost(target, request, setProfiles) {
      assert.equal(target, '/api/profiles/pal-cli-lab/messages');
      assert.equal(request.headers['X-AImix-Conversation'], oldId);
      setProfiles([claudeConsoleProfile('pal-cli-lab', { conversationId: newId })]);
      return response({ error: { code: 'CONVERSATION_CHANGED', message: 'Session changed before input' } }, 409);
    } });
  assert.equal(ui.dom.ids.prompt.value, '只属于旧会话');
  ui.dom.ids.composer.emit('submit'); await ui.settle();
  assert.equal(ui.dom.ids.prompt.value, '', 'the new UUID starts with its own empty draft');
  await ui.emit('aimix:checkpoint');
  const stored = sessionMemoryApi.createMemory({ origin: 'http://127.0.0.1', storage });
  assert.equal(stored.read({ profileId: 'pal-cli-lab', conversationId: oldId }).draft, '只属于旧会话');
  assert.equal(stored.read({ profileId: 'pal-cli-lab', conversationId: newId })?.draft || '', '');
  assert.equal(ui.env.calls.filter(call => call.options.method === 'POST').length, 1);
  stored.destroy(); await ui.emit('pagehide');
});

test('mixed activity history uses raw page cursors rather than the merged activity start or completion', async () => {
  const ui = await mobileStateUiHarness({ count: 1000 });
  const values = ui.history.get('lab-claude');
  values[0] = { seq: 1, sourceId: 'lab-claude', role: 'system', type: 'activity', text: 'start', activity: { id: 'long-job', kind: 'tool', status: 'started', details: { tool: 'read_file' } } };
  values[999] = { seq: 1000, sourceId: 'lab-claude', role: 'system', type: 'activity', text: 'complete', activity: { id: 'long-job', kind: 'tool', status: 'completed' } };
  ui.dom.ids.conversation.aimixTimeline.showLatest(); await ui.settle();
  for (let page = 0; page < 4; page++) { ui.find('timeline-older').emit('click'); await ui.settle(); }
  assert.ok(ui.dom.ids.conversation.children.some(node => node.dataset?.rowKey === 'activity:long-job'));
  const beforeNewer = ui.env.calls.length;
  ui.find('timeline-newer').emit('click'); await ui.settle();
  const request = ui.env.calls.slice(beforeNewer).find(call => call.url.includes('/events?'));
  assert.ok(request.url.includes('after=200&limit=200'), 'the next raw page starts after 200, even when a visible activity completed at 1000');
  assert.ok(!request.url.includes('after=1000'));
  assert.equal(ui.env.calls.filter(call => call.options.method === 'POST').length, 0);
  await ui.emit('pagehide');
});

async function productionWorkspaceHarness({codexAvailable=true,catalogAvailable=false,codexState={},storage=memoryStorage(),claudeProfiles=null,catalogEntries=null,extraCodexProfiles=[],notificationHash='',appEntries=null,catalogExtra={},closeWindowResult=null,conversations=null,extraRoutes=null}={}) {
  const dom=mockDocument(),windowHandlers=new Map(),intervals=[];
  for(const id of ['app-lifecycle','app-lifecycle-list','app-lifecycle-status','app-lifecycle-refresh']){const node=dom.document.createElement('div');node.id=id;dom.ids[id]=node;}
  const pal={id:'pal-cli-lab',label:'Claude Pal',provider:'claude',kind:'real',status:'unbound',source:'configured-local-cli',capabilities:{read:false,write:false,stop:false},preset:{configured:true,state:'waiting'}};
  const windowTwo=claudeConsoleProfile('pal-cli-lab--ffffffffffffffffffffffff',{executionStatus:'busy',capabilities:{read:true,write:false,stop:true,screen:true,projects:true,previewProject:true}});
  const profiles=[{id:'lab-claude',label:'实验Claude',provider:'claude',kind:'fixture',status:'ready'},readOnlyProfile('codex-local'),...(codexAvailable?[codexProfile(codexIds[0]),codexProfile(codexIds[1],codexState)]:[]),...(claudeProfiles || [pal,windowTwo])];
  let apps=appEntries||[{id:'pal-cli-lab',label:'Pal',state:'running',canStart:true,canShow:true,canClose:true},{id:'codex-desktop',label:'Codex',state:codexAvailable?'running':'stopped',canStart:!codexAvailable,canShow:codexAvailable,canClose:codexAvailable}];
  let requestCount=0, heldBootstrap=null;
  const env=harness((url,request)=>{
    const extra=extraRoutes?.(url,request);if(extra)return extra;
    if(url==='/api/bootstrap'){const payload={...bootstrap('P'),productionWorkspace:{enabled:true,preferredCodexThreadId:codexIds[1]},profiles:[...profiles]};if(heldBootstrap){heldBootstrap.payload=payload;return heldBootstrap.promise;}return response(payload);}
    if(url==='/api/apps')return response({instanceId:'P',applications:apps});
    if(url==='/api/apps/pal-cli-lab/start-options')return response({instanceId:'P',id:'pal-cli-lab',desktopPath:'C:\\Users\\Synthetic\\Desktop\\',defaultProjectPath:'C:\\Users\\Synthetic\\Documents\\Default',defaultProjectName:'Default',canCreate:true,desktopFolders:[' English project','设计 项目']});
    if(url==='/api/apps/pal-cli-lab/start'){const body=JSON.parse(request.body);apps=apps.map(a=>a.id==='pal-cli-lab'?{...a,state:'running',canStart:false,canClose:true}:a);return response({instanceId:'P',requestId:body.requestId,action:'start',application:apps[0]});}
    if(url==='/api/codex/conversations')return response({instanceId:'P',...catalogExtra,available:catalogAvailable,canCreate:false,conversations:catalogAvailable?(catalogEntries || codexIds.slice(0,2).map(id=>({id,title:'对话 '+id[0],status:'idle',workspaceLabel:'合成项目',protected:false}))):[],projects:[]});
    if(url==='/api/codex/conversations/select'){const id=JSON.parse(request.body).threadId;const profile=profiles.find(p=>p.threadId===id)||extraCodexProfiles.find(p=>p.threadId===id);if(profile&&!profiles.includes(profile))profiles.push(profile);return response({instanceId:'P',profile});}
    if(url.startsWith('/api/apps/')&&url.endsWith('/conversations'))return response({instanceId:'P',id:url.split('/')[3],conversations:conversations||[],truncated:false});
    if(request.method==='POST'&&url.endsWith('/resume')){const target=url.split('/')[3],body=JSON.parse(request.body),index=profiles.findIndex(p=>p.id===target),before=profiles[index];profiles[index]={...before,conversationId:body.sessionId,capabilities:{...before.capabilities,resume:false}};return response({...before,instanceId:'P',requestId:body.requestId,action:'resume',code:'CONVERSATION_RESUMED',acknowledged:true,sessionId:body.sessionId,resumed:true});}
    if(request.method==='POST'&&url.endsWith('/close-window')){const target=url.split('/')[3],body=JSON.parse(request.body);if(closeWindowResult)return closeWindowResult(target,body,request);const index=profiles.findIndex(p=>p.id===target);if(index>=0)profiles[index]={...profiles[index],window:{...profiles[index].window,running:false}};return response({requestId:body.requestId,action:'close-window',code:'WINDOW_CLOSED',launcherClosed:true,profileId:target,instanceId:'P'});}
    const id=url.split('/')[3],profile=profiles.find(p=>p.id===id);
    if(request.method==='POST'&&url.endsWith('/messages')){const body=JSON.parse(request.body);return response({...profile,instanceId:'P',requestId:body.requestId,action:'send',control:{...profile.control,state:'pending',lastAction:{requestId:body.requestId,action:'send',state:'queued'}},capabilities:{...profile.capabilities,write:false,stop:false}},202);}
    return response({...profile,instanceId:'P',events:[],cursor:0});
  },{document:dom.document,location:{protocol:'http:',hostname:'127.0.0.1',hash:notificationHash},window:{addEventListener(type,handler){const list=windowHandlers.get(type)||[];list.push(handler);windowHandlers.set(type,list);}},sessionStorage:memoryStorage(),localStorage:storage,AImixSessionMemory:sessionMemoryApi,Event:class{constructor(type,init={}){this.type=type;Object.assign(this,init);}},crypto:{randomUUID:()=> 'production-request-'+(++requestCount)},setInterval:(callback,ms)=>{intervals.push({callback,ms});return intervals.length;},setTimeout:()=>1,clearTimeout(){}});
  vm.runInContext(appSource,env.context);await flush();env.streams.at(-1)?.onopen();
  return {...env,...dom,storage,profiles,buttons:()=>dom.document.querySelector('.profiles').children.map(group=>group.children[0]),
    groups:()=>dom.document.querySelector('.profiles').children,
    items:(account)=>dom.document.querySelector('.profiles').children.find(group=>group.dataset.account===account)?.querySelectorAll('.sidebar-conversation')||[],
    holdBootstrap(){heldBootstrap=deferred();return{resolve(){const held=heldBootstrap;heldBootstrap=null;held.resolve(response(held.payload));}};},
    async tick(ms){for(const timer of intervals)if(timer.ms===ms)timer.callback();await flush();},
    async emit(type){for(const handler of windowHandlers.get(type)||[])handler({});await flush();},
    state(patch){const index=profiles.findIndex(p=>p.threadId===codexIds[1]);profiles[index]={...profiles[index],...patch};env.streams.at(-1).dispatch('state',{...profiles[index],instanceId:'P',sourceId:profiles[index].id});}};
}

test('the first paint reuses the last workspace wording and title without enabling anything', async () => {
  const storage = memoryStorage();
  const first = await productionWorkspaceHarness({ storage });
  const saved = JSON.parse(storage.getItem('aimix:shell-hint'));
  assert.deepEqual(saved, { version: 1, production: true, tool: 'Codex', title: first.ids['session-title'].textContent });
  await first.emit('pagehide');

  const gate = deferred(); let held = true;
  const next = await productionWorkspaceHarness({ storage, extraRoutes: url => held && url === '/api/bootstrap' ? gate.promise : null });
  assert.equal(next.ids['session-title'].textContent, saved.title);
  assert.equal(next.ids['session-overline'].textContent, 'CODEX / WORKSPACE');
  assert.equal(next.document.querySelector('.demo-pill').textContent, '正在连接电脑…');
  assert.doesNotMatch(next.document.querySelector('.composer-footnote').textContent, /测试|实验|演示/);
  assert.equal(next.ids.send.disabled, true, 'a remembered title is not a connection');
  assert.equal(next.ids.prompt.disabled, true);
  assert.equal(next.calls.some(call => call.options.method === 'POST' || call.url.includes('/events')), false);
  held = false; gate.resolve(response({ ...bootstrap('P'), productionWorkspace: { enabled: true, preferredCodexThreadId: codexIds[1] }, profiles: [...first.profiles] }));
  await flush(); next.streams.at(-1)?.onopen();
  assert.deepEqual(next.buttons().map(b => b.children[1].children[0].textContent), ['Codex', 'Pal']);
  assert.equal(next.ids.send.disabled, false);
  await next.emit('pagehide');
});

test('tapping a Codex conversation is acknowledged at once and the pane changes only after the computer confirms', async () => {
  const gate = deferred(); let outcome = 'hold';
  const env = await productionWorkspaceHarness({ catalogAvailable: true, extraRoutes: (url, request) => {
    if (url !== '/api/codex/conversations/select' || outcome === 'pass') return null;
    return gate.promise;
  } });
  const target = 'codex-' + codexIds[0], title = env.ids['session-title'].textContent, state = env.ids['task-state'].textContent;
  assert.notEqual(env.ids.conversation.dataset.profile, target);
  env.items('codex').find(node => node.dataset.profile === target).emit('click');
  assert.match(env.ids['task-state'].textContent, /^正在打开「对话 .+」…$/);
  assert.equal(env.ids.conversation.attributes['aria-busy'], 'true');
  const row = env.items('codex').find(node => node.dataset.profile === target);
  assert.equal(row.attributes['aria-pressed'], 'true'); assert.equal(row.children[1].textContent, '正在打开…');
  assert.equal(env.ids['session-title'].textContent, title, 'the title still names what is on screen');
  assert.notEqual(env.ids.conversation.dataset.profile, target);
  gate.resolve(response({ error: { code: 'CODEX_THREAD_IDENTITY_CHANGED', message: 'Codex 会话状态无法安全核对。' } }, 409));
  await flush();
  assert.equal(env.ids.conversation.attributes['aria-busy'], 'false');
  assert.equal(env.ids['task-state'].textContent, state, 'a refused selection restores the previous status line');
  assert.notEqual(env.items('codex').find(node => node.dataset.profile === target).children[1].textContent, '正在打开…');
  outcome = 'pass';
  env.items('codex').find(node => node.dataset.profile === target).emit('click'); await flush(); env.streams.at(-1).onopen();
  assert.equal(env.ids.conversation.dataset.profile, target);
  assert.equal(env.ids.conversation.attributes['aria-busy'], 'false');
  assert.doesNotMatch(env.ids['task-state'].textContent, /正在打开/);
  await env.emit('pagehide');
});

test('a remembered workspace wording is dropped by a test service and malformed values are ignored', async () => {
  const storage = memoryStorage();
  storage.setItem('aimix:shell-hint', JSON.stringify({ version: 1, production: true, tool: 'Pal', title: 'Pal · 旧项目' }));
  const ui = await mobileStateUiHarness({ storage, count: 5 });
  assert.equal(storage.getItem('aimix:shell-hint'), null, 'a non-production service clears the wording');
  assert.notEqual(ui.dom.ids['session-title'].textContent, 'Pal · 旧项目');
  assert.equal(ui.dom.ids['codex-directory-actions'].hidden, false);
  await ui.emit('pagehide');
  for (const invalid of ['{', JSON.stringify({ version: 2, production: true, title: 'x' }), JSON.stringify({ version: 1, production: false, title: 'x' }), JSON.stringify([1])]) {
    const store = memoryStorage(); store.setItem('aimix:shell-hint', invalid);
    const gate = deferred();
    const dom = mockDocument();
    const env = harness(() => gate.promise, { document: dom.document, window: { addEventListener() {} }, localStorage: store, setTimeout: () => 1, clearTimeout() {} });
    vm.runInContext(appSource, env.context);
    assert.equal(dom.ids['session-title'].textContent, '正在连接本机实验服务', 'malformed or foreign values are ignored');
  }
});

test('production workspace displays only Codex and Pal and directs Codex to the preferred writable desktop conversation',async()=>{
  const env=await productionWorkspaceHarness();
  assert.deepEqual(env.buttons().map(b=>b.children[1].children[0].textContent),['Codex','Pal']);
  assert.equal(env.buttons()[0].dataset.profile,'codex-'+codexIds[1]);
  assert.ok(!env.buttons().some(b=>['lab-claude','lab-codex','codex-local'].includes(b.dataset.profile)));
  assert.equal(env.ids.send.disabled,false);assert.doesNotMatch(env.ids['task-state'].textContent,/只读/);
  assert.doesNotMatch(env.document.querySelector('.composer-footnote').textContent,/只读/);
  assert.equal(env.groups().some(group => group.dataset.account === 'claude-spare'), false);
  env.items('pal-cli-lab')[0].emit('click');await flush();env.streams.at(-1).onopen();assert.match(env.ids['task-state'].textContent,/正在工作/);assert.doesNotMatch(env.ids['task-state'].textContent,/只读/);assert.equal(env.ids.stop.hidden,false);
});

test('production workspace retains two launchable slots when Codex has not opened',async()=>{
  const env=await productionWorkspaceHarness({codexAvailable:false});
  assert.deepEqual(env.buttons().map(b=>b.children[1].children[0].textContent),['Codex','Pal']);
  assert.equal(env.buttons()[0].dataset.profile,'codex-workspace');assert.equal(env.ids.prompt.disabled,true);
  assert.equal(env.calls.some(c=>c.url.includes('/codex-workspace/')),false);
  assert.equal(env.calls.some(c=>c.options.method==='POST'),false);
});

test('production busy conversations preserve editable local drafts across reload without queuing or automatic sends',async()=>{
  const busy={executionStatus:'busy',capabilities:{read:true,write:false,stop:true}};
  const first=await productionWorkspaceHarness({codexState:busy});
  assert.equal(first.ids.prompt.disabled,false);assert.equal(first.ids.send.disabled,true);assert.equal(first.ids.stop.disabled,false);
  first.ids.prompt.value='正在工作时写的本地草稿';first.ids.prompt.emit('input');first.ids.composer.emit('submit');await flush();
  assert.equal(first.calls.filter(c=>c.options.method==='POST').length,0);
  await first.emit('aimix:checkpoint');await first.emit('pagehide');
  const restored=await productionWorkspaceHarness({codexState:busy,storage:first.storage});
  assert.equal(restored.ids.prompt.disabled,false);assert.equal(restored.ids.prompt.value,'正在工作时写的本地草稿');assert.equal(restored.ids.send.disabled,true);
  restored.state({executionStatus:'idle',capabilities:{read:true,write:true,stop:false}});await flush();
  assert.equal(restored.ids.prompt.value,'正在工作时写的本地草稿');assert.equal(restored.ids.send.disabled,false);
  assert.equal(restored.calls.filter(c=>c.options.method==='POST').length,0,'becoming idle must not submit a saved draft');
  restored.ids.composer.emit('submit');await flush();
  const posts=restored.calls.filter(c=>c.options.method==='POST');assert.equal(posts.length,1);assert.equal(posts[0].url,'/api/profiles/codex-'+codexIds[1]+'/messages');
  assert.equal(JSON.parse(posts[0].options.body).text,'正在工作时写的本地草稿');
  await restored.emit('pagehide');
});

test('production busy draft editing requires a ready unprotected bound conversation and leaves legacy read-only input disabled',async()=>{
  const busy={executionStatus:'busy',capabilities:{read:true,write:false,stop:true}};
  for(const patch of [{control:{available:true,kind:'codex-desktop',mode:'direct',state:'unknown'}},{control:{available:false,kind:'codex-desktop',mode:'direct',state:'ready'}},{protected:true}]){
    const env=await productionWorkspaceHarness({codexState:{...busy,...patch}});
    assert.equal(env.ids.prompt.disabled,true);assert.equal(env.ids.send.disabled,true);assert.equal(env.calls.some(c=>c.options.method==='POST'),false);
    await env.emit('pagehide');
  }
  const legacy=await mobileStateUiHarness({initialProfiles:[readOnlyProfile('codex-local')],count:1});
  assert.equal(legacy.dom.ids.prompt.disabled,true);assert.equal(legacy.dom.ids.send.disabled,true);await legacy.emit('pagehide');
});

test('Claude launch asks for a desktop project or explicit default and scopes Trust to that selection',async()=>{
  for(const mode of ['existing-desktop','desktop','default']){
    const env=await productionWorkspaceHarness();const start=env.ids['app-lifecycle-list'].children[0].children[1].children[0];start.emit('click');await flush();
    assert.equal(env.ids['claude-start-dialog'].open,true);assert.equal(env.ids['claude-start-prefix'].textContent,'C:\\Users\\Synthetic\\Desktop\\');assert.match(env.ids['claude-start-default-path'].textContent,/Documents\\Default/);
    assert.equal(env.calls.some(c=>c.options.method==='POST'),false);
    assert.equal(env.ids['claude-start-manual'].open, false);
    const picker = env.ids['claude-start-folder'];
    assert.equal(picker.value, '');
    assert.equal(picker.disabled, false);
    assert.deepEqual(picker.children.slice(1).map(item => item.textContent), [' English project','设计 项目']);
    assert.equal(env.ids['claude-start-existing-submit'].disabled, true);
    if(mode==='existing-desktop'){
      picker.value = ' English project'; picker.emit('change');
      assert.equal(env.ids['claude-start-existing-submit'].disabled, false);
      assert.equal(env.calls.some(call => call.options.method === 'POST'), false);
      picker.value = 'Unlisted';
      env.ids['claude-start-existing-form'].emit('submit');
      assert.equal(env.calls.some(call => call.options.method === 'POST'), false);
      picker.value = ' English project'; picker.emit('change');
      env.ids['claude-start-existing-form'].emit('submit'); env.ids['claude-start-existing-form'].emit('submit');
    }
    else if(mode==='desktop'){env.ids['claude-start-manual'].open=true;env.ids['claude-start-name'].value='MyProject';env.ids['claude-start-name'].emit('input');assert.equal(env.ids['claude-start-submit'].disabled,false);env.ids['claude-start-form'].emit('submit');}
    else env.ids['claude-start-default'].emit('click');
    await flush();const posts=env.calls.filter(c=>c.options.method==='POST');assert.equal(posts.length,1);assert.equal(posts[0].url,'/api/apps/pal-cli-lab/start');
    const body=JSON.parse(posts[0].options.body);
    const expected = { 'existing-desktop': {mode,name:' English project'}, desktop: {mode,name:'MyProject'}, default: {mode} };
    assert.deepEqual(body.project,expected[mode]);assert.equal(body.trustSelectedProject,true);assert.equal(env.ids['claude-start-dialog'].open,false);
    await env.emit('pagehide');
  }
});

test('the start dialog reads the lost application list once more, and says so when it still cannot start', async t => {
  for (const failures of [1, 2]) {
    let failApps = 0;
    const env = await productionWorkspaceHarness({ extraRoutes(url) {
      if (url === '/api/apps' && failApps > 0) { failApps--; return response({ error: { code: 'LIFECYCLE_UNAVAILABLE', message: '应用状态暂不可读。' } }, 503); }
    } });
    t.after(() => env.emit('pagehide'));
    env.ids['app-lifecycle-list'].children[0].children[1].children[0].emit('click'); await flush();
    assert.equal(env.ids['claude-start-dialog'].open, true);
    // The list's next read fails while the dialog stays open.
    failApps = failures; env.ids['app-lifecycle-refresh'].emit('click'); await flush();
    env.ids['claude-start-default'].emit('click'); await flush();
    const starts = env.calls.filter(call => call.options.method === 'POST' && call.url === '/api/apps/pal-cli-lab/start');
    if (failures === 1) { assert.equal(starts.length, 1, 'read again, then started once'); assert.equal(env.ids['claude-start-dialog'].open, false); }
    else {
      assert.equal(starts.length, 0);
      assert.match(env.ids['claude-start-status'].textContent, /应用状态暂未读到.*没有新开窗口/);
    }
  }
});

test('empty, unavailable and old desktop listings preserve explicit manual and default project choices', async t => {
  for (const desktopFolders of [[], null, undefined, ['nested/path']]) {
    const env = await productionWorkspaceHarness({ extraRoutes(url) {
      if (url.endsWith('/start-options')) return response({ instanceId: 'P', id: 'pal-cli-lab',
        desktopPath: 'C:\\Fixture\\Desktop\\', defaultProjectPath: 'C:\\Fixture\\Default', canCreate: true, desktopFolders });
    } });
    t.after(() => env.emit('pagehide'));
    env.ids['app-lifecycle-list'].children[0].children[1].children[0].emit('click'); await flush();
    assert.equal(env.ids['claude-start-existing-form'].hidden, true);
    assert.equal(env.ids['claude-start-existing-submit'].disabled, true);
    assert.equal(env.ids['claude-start-manual'].hidden, false);
    assert.equal(env.ids['claude-start-manual'].open, true);
    assert.equal(env.ids['claude-start-name'].disabled, false);
    assert.equal(env.ids['claude-start-default'].disabled, false);
    assert.match(env.ids['claude-start-status'].textContent, desktopFolders?.length === 0 ? /没有可选文件夹/ : /无法读取/);
    assert.equal(env.calls.some(call => call.options.method === 'POST'), false);
  }
});

const runningPalApps = (windows = 1, max = {}) => [
  { id: 'pal-cli-lab', label: 'Pal', state: 'running', canStart: true, canShow: windows === 1, canClose: windows === 1, windows, ...max },
  { id: 'codex-desktop', label: 'Codex', state: 'running', canStart: false, canShow: true, canClose: true }];
const findNode = (node, match) => match(node) ? node : (node.children || []).map(child => findNode(child, match)).find(Boolean) || null;

test('a running Claude account starts another session from its sidebar group via the desktop project dialog and opens the new window', async () => {
  const first = claudeWindowProfile('a'), second = claudeWindowProfile('b', { conversationId: codexIds[2] || '55555555-5555-4555-8555-555555555555', projectName: '新项目' });
  const env = await productionWorkspaceHarness({ claudeProfiles: [first], appEntries: runningPalApps(1) });
  const group = env.groups().find(node => node.dataset.account === 'pal-cli-lab');
  const button = findNode(group, node => node.dataset?.newSession === 'pal-cli-lab');
  assert.ok(button); assert.equal(button.textContent, '新建会话'); assert.equal(button.disabled, false);
  button.emit('click'); await flush();
  assert.equal(env.ids['claude-start-dialog'].open, true); assert.equal(env.ids['claude-start-title'].textContent, '新建 Pal 会话');
  assert.equal(env.ids['claude-start-prefix'].textContent, 'C:\\Users\\Synthetic\\Desktop\\');
  assert.equal(env.calls.some(call => call.options.method === 'POST'), false);
  env.ids['claude-start-folder'].value = '设计 项目'; env.ids['claude-start-folder'].emit('change');
  env.ids['claude-start-existing-form'].emit('submit'); await flush();
  const posts = env.calls.filter(call => call.options.method === 'POST');
  assert.equal(posts.length, 1); assert.equal(posts[0].url, '/api/apps/pal-cli-lab/start');
  assert.deepEqual(JSON.parse(posts[0].options.body).project, { mode: 'existing-desktop', name: '设计 项目' });
  assert.equal(JSON.parse(posts[0].options.body).trustSelectedProject, true);
  assert.equal(env.ids['claude-start-dialog'].open, false);
  assert.notEqual(env.ids.conversation.dataset.profile, second.id);
  env.profiles.push(second); await env.tick(15000);
  assert.equal(env.ids.conversation.dataset.profile, second.id, 'the window opened from the dialog becomes current once listed');
  assert.deepEqual(env.items('pal-cli-lab').map(item => item.dataset.profile), [first.id, second.id]);
  env.profiles.push(claudeWindowProfile('c', { conversationId: '66666666-6666-4666-8666-666666666666' })); await env.tick(15000);
  assert.equal(env.ids.conversation.dataset.profile, second.id, 'later windows never steal the selection');
  assert.equal(env.calls.filter(call => call.options.method === 'POST').length, 1);
});

test('project changes opened for another window during a slow read are read for that window afterwards', async () => {
  const first = claudeWindowProfile('a'), second = claudeWindowProfile('b'), held = deferred();
  const changes = url => ({ instanceId: 'P', profileId: url.split('/')[3], available: true, repository: true, projectPath: 'C:\\Work\\' + url.split('/')[3], root: 'C:\\Work\\' + url.split('/')[3],
    branch: 'main', files: [], filesTruncated: false, diff: '', diffTruncated: false, checkedAt: 1793000000000 });
  let hold = true;
  const env = await productionWorkspaceHarness({ claudeProfiles: [first, second], extraRoutes: url => {
    if (!url.endsWith('/changes')) return null;
    if (hold) { hold = false; return held.promise.then(() => response(changes(url))); }
    return response(changes(url));
  } });
  env.items('pal-cli-lab')[0].emit('click'); await flush(); env.streams.at(-1).onopen();
  env.ids['project-changes-open'].emit('click'); await flush();
  env.items('pal-cli-lab')[1].emit('click'); await flush(); env.streams.at(-1).onopen();
  env.ids['project-changes-open'].emit('click'); await flush();
  const reads = () => env.calls.filter(call => call.url.endsWith('/changes')).map(call => call.url.split('/')[3]);
  assert.deepEqual(reads(), [first.id], 'the second open waits for the read in flight');
  held.resolve(); await flush(); await flush();
  assert.deepEqual(reads(), [first.id, second.id]);
  assert.equal(env.ids['project-changes-project'].textContent, 'C:\\Work\\' + second.id);
  await env.emit('pagehide');
});

test('workbench tools read status, quota and project changes only when opened', async () => {
  const storage = memoryStorage(), resetsAt = Date.now() + 3600000;
  const env = await productionWorkspaceHarness({ storage, extraRoutes: url => {
    if (url === '/api/system') return response({ instanceId: 'P', checkedAt: 1793000000000, version: '0.17.0', uptimeSeconds: 7200,
      runtime: { state: 'running', observedAt: '2026-10-29T12:00:00.000Z', services: [{ id: 'bridge', state: 'listening', failures: 0 }, { id: 'gateway', state: 'listening', failures: 0 }, { id: 'frpc', state: 'running', failures: 1 }] },
      certificate: { notBefore: '2026-10-26T11:02:27.000Z', expiresAt: '2026-11-02T03:02:26.000Z', remainingHours: 20 },
      renewal: { state: 'error', lastSuccess: '2026-10-29T08:18:34.404Z', errorCode: 'ACME_FAILED' },
      alerts: [{ code: 'certificate-expiring', level: 'warning', remainingHours: 20 }, { code: 'renewal-failed', level: 'warning', errorCode: 'ACME_FAILED' }] });
    if (url === '/api/codex/usage') return response({ instanceId: 'P', source: 'codex-account', available: true, checkedAt: 1793000000000,
      windows: [{ id: 'primary', label: '5 小时', usedPercent: 92, remainingPercent: 8, resetsAt }] });
    if (url.endsWith('/changes')) return response({ instanceId: 'P', profileId: url.split('/')[3], available: true, repository: true, projectPath: 'C:\\Work\\demo', root: 'C:\\Work\\demo',
      branch: 'main...origin/main', files: [{ status: ' M', path: 'src/a.js' }, { status: '??', path: 'notes.md' }], filesTruncated: false,
      diff: 'diff --git a/src/a.js b/src/a.js\n@@ -1 +1 @@\n-old\n+new\n', diffTruncated: false, checkedAt: 1793000000000 });
    return null;
  } });
  const reads = () => env.calls.filter(call => ['/api/system', '/api/codex/usage'].includes(call.url) || call.url.endsWith('/changes')).length;
  assert.equal(env.ids['workspace-tools'].hidden, false); assert.equal(reads(), 0, 'nothing is read before a tool is opened');
  env.ids['system-status-open'].emit('click'); await flush();
  assert.equal(env.ids['system-status-dialog'].open, true);
  assert.match(env.ids['system-status-summary'].textContent, /公网证书将在 20 小时内到期/); assert.match(env.ids['system-status-summary'].textContent, /续期失败（ACME_FAILED）/);
  assert.equal(env.ids['system-status-list'].children.length, 6); assert.match(env.ids['system-status-list'].textContent, /公网通道运行中 · 已重启 1 次/);
  env.ids['quota-overview-open'].emit('click'); await flush();
  assert.match(env.ids['quota-overview-list'].textContent, /Codex5 小时8%剩余/); assert.match(env.ids['quota-overview-list'].textContent, /额度不足，重置时会推送提醒/);
  assert.equal(env.ids['project-changes-open'].hidden, false);
  env.ids['project-changes-open'].emit('click'); await flush();
  assert.equal(env.calls.filter(call => call.url.endsWith('/changes')).at(-1).url, '/api/profiles/codex-' + codexIds[1] + '/changes');
  assert.equal(env.ids['project-changes-status'].textContent, '分支 main · 2 个文件有改动。');
  assert.deepEqual(env.ids['project-changes-files'].children.map(item => item.textContent), ['修改src/a.js', '未跟踪notes.md']);
  assert.equal(env.ids['project-changes-diff-details'].hidden, false);
  assert.equal(env.ids['attach-file'].hidden, false);
  assert.equal(env.calls.some(call => call.options.method === 'POST'), false, 'no tool sends anything to an AI');
});

async function attachmentUiHarness(options = {}) {
  const pending = deferred();
  const env = await productionWorkspaceHarness({ ...options, extraRoutes: (url, request) => url === '/api/attachments' ? pending.promise : options.extraRoutes?.(url, request) });
  env.context.Blob = require('node:buffer').Blob;
  const file = new env.context.Blob(['synthetic attachment'], { type: 'text/plain' });
  Object.defineProperty(file, 'name', { value: 'selected-file.txt' });
  const saved = { instanceId: 'P', path: 'C:\\Users\\Synthetic\\Documents\\AImix-Attachments\\selected-file.txt', name: file.name, size: file.size };
  return { ...env, saved,
    async upload() { env.ids['attach-input'].files = [file]; env.ids['attach-input'].emit('change', { target: env.ids['attach-input'] }); await flush(); },
    async finish() { pending.resolve(response(saved)); await flush(); await flush(); }
  };
}

test('an attachment completing after resume cannot replace the restored conversation draft', async () => {
  const blank = blankWindow('a');
  const env = await attachmentUiHarness({ claudeProfiles: [blank], appEntries: runningPalApps(1), conversations: closedConversations() });
  env.items('pal-cli-lab')[0].emit('click'); await flush(); env.streams.at(-1).onopen();
  env.ids.prompt.value = '旧会话的文件说明'; env.ids.prompt.emit('input'); await env.upload();
  assert.equal(env.ids['claude-resume-here'].disabled, false);
  env.ids['claude-resume-here'].emit('click'); await flush();
  const restore = env.ids['claude-resume-list'].children[0].children[0]; assert.equal(restore.disabled, false);
  restore.emit('click'); await flush(); await flush(); env.streams.at(-1).onopen();
  assert.equal(env.profiles.find(profile => profile.id === blank.id).conversationId, RESUMED);
  env.ids.prompt.value = '新会话不能丢失的草稿'; env.ids.prompt.emit('input');
  await env.finish();
  assert.equal(env.ids.prompt.value, '新会话不能丢失的草稿');
  assert.match(env.ids.toast.textContent, /附件已保存.*原会话已变化.*未插入/);
  await env.emit('pagehide');
  const memory = sessionMemoryApi.createMemory({ origin: 'http://127.0.0.1', storage: env.storage });
  assert.equal(memory.read({ profileId: blank.id, conversationId: RESUMED }).draft, '新会话不能丢失的草稿');
  assert.equal(memory.read({ profileId: blank.id, conversationId: BLANK_SESSION }).draft, '旧会话的文件说明');
  memory.destroy();
  assert.equal(env.calls.filter(call => call.url.endsWith('/messages')).length, 0);
});

test('Claude attachment appends to the latest same-conversation draft without inserting a forbidden newline', async () => {
  const env = await attachmentUiHarness({ claudeProfiles: [claudeWindowProfile('a')] });
  env.items('pal-cli-lab')[0].emit('click'); await flush(); env.streams.at(-1).onopen();
  env.ids.prompt.value = '开始上传时的说明'; env.ids.prompt.emit('input'); await env.upload();
  const latest = '  上传期间改成的新说明  '; env.ids.prompt.value = latest; env.ids.prompt.emit('input');
  await env.finish();
  const expected = latest + ' [附件] ' + env.saved.path;
  assert.equal(env.ids.prompt.value, expected);
  assert.equal(env.context.AImixBridge.validatePalText(expected), null);
  env.ids.composer.emit('submit'); await flush();
  const sent = env.calls.filter(call => call.url.endsWith('/messages'));
  assert.equal(sent.length, 1); assert.equal(JSON.parse(sent[0].options.body).text, expected);
  await env.emit('pagehide');
});

test('an attachment path fits whenever the input box itself still has room for it', async () => {
  const env = await attachmentUiHarness({ claudeProfiles: [claudeWindowProfile('a')] });
  env.items('pal-cli-lab')[0].emit('click'); await flush(); env.streams.at(-1).onopen();
  assert.equal(env.ids.prompt.maxLength, 4000);
  const draft = '长'.repeat(3000);
  env.ids.prompt.value = draft; env.ids.prompt.emit('input'); await env.upload(); await env.finish();
  assert.equal(env.ids.prompt.value, draft + ' [附件] ' + env.saved.path, 'a 3000-character draft still takes the path');
  assert.doesNotMatch(env.ids.toast.textContent, /输入框已满/);
  await env.emit('pagehide');
});

test('switching windows during attachment upload only updates the original conversation draft', async () => {
  const first = claudeWindowProfile('a'), second = claudeWindowProfile('b');
  const env = await attachmentUiHarness({ claudeProfiles: [first, second] });
  env.items('pal-cli-lab')[0].emit('click'); await flush(); env.streams.at(-1).onopen();
  env.ids.prompt.value = '第一个窗口的说明'; env.ids.prompt.emit('input'); await env.upload();
  env.items('pal-cli-lab')[1].emit('click'); await flush(); env.streams.at(-1).onopen();
  env.ids.prompt.value = '第二个窗口自己的草稿'; env.ids.prompt.emit('input'); await env.finish();
  assert.equal(env.ids.prompt.value, '第二个窗口自己的草稿');
  env.items('pal-cli-lab')[0].emit('click'); await flush(); env.streams.at(-1).onopen();
  assert.equal(env.ids.prompt.value, '第一个窗口的说明 [附件] ' + env.saved.path);
  assert.equal(env.calls.filter(call => call.url.endsWith('/messages')).length, 0);
  await env.emit('pagehide');
});

test('Codex attachments preserve existing multiline and trailing draft text while appending the file', async () => {
  const env = await attachmentUiHarness();
  const draft = '  第一行\n第二行  '; env.ids.prompt.value = draft; env.ids.prompt.emit('input');
  await env.upload(); await env.finish();
  assert.equal(env.ids.prompt.value, draft + '\n[附件] ' + env.saved.path);
  assert.equal(env.calls.filter(call => call.url.endsWith('/messages')).length, 0);
  await env.emit('pagehide');
});

test('removed quick prompts have no UI or behavior and leave stored conversation drafts intact', async () => {
  const html = fs.readFileSync(path.join(__dirname, '../index.html'), 'utf8');
  const css = fs.readFileSync(path.join(__dirname, '../src/styles.css'), 'utf8');
  assert.doesNotMatch(html, /quick-prompt|快捷指令/);
  assert.doesNotMatch(css, /quick-prompt/);
  assert.doesNotMatch(appSource, /quickPrompts|QUICK_PROMPTS|quick-prompt|快捷指令/);
  const storage = memoryStorage(); storage.setItem('aimix.quickPrompts.v1', '["旧常用语"]');
  const env = await productionWorkspaceHarness({ storage });
  const draft = '继续\n自己修改过的旧草稿'; env.ids.prompt.value = draft; env.ids.prompt.emit('input');
  await env.emit('pagehide');
  const restored = await productionWorkspaceHarness({ storage });
  assert.equal(restored.ids.prompt.value, draft);
  assert.equal(restored.calls.some(call => call.options.method === 'POST'), false);
  await restored.emit('pagehide');
});

const RESUMED = '77777777-7777-4777-8777-777777777777', BLANK_SESSION = '88888888-8888-4888-8888-888888888888';
const LEDGER = 'C:\\Users\\Synthetic\\Desktop\\ledger';
const closedConversations = () => [
  { sessionId: RESUMED, title: '账本导入', projectPath: LEDGER, projectName: 'ledger', updatedAt: 1793000000000, resumable: true, project: { mode: 'desktop', name: 'ledger' } },
  { sessionId: '99999999-9999-4999-8999-999999999999', title: '外部任务', projectPath: 'D:\\elsewhere', projectName: 'elsewhere', updatedAt: 1792000000000, resumable: false, reason: 'PROJECT_OUTSIDE_DESKTOP' }];
const blankWindow = (serial, extra = {}) => claudeWindowProfile(serial, { conversationId: BLANK_SESSION, projectName: 'ledger', projectPath: LEDGER,
  capabilities: { ...claudeConsoleProfile('pal-cli-lab').capabilities, resume: true }, ...extra });

test('a blank Claude window reopens a closed conversation of its own project with exactly one /resume request', async () => {
  const blank = blankWindow('a');
  const env = await productionWorkspaceHarness({ claudeProfiles: [blank], appEntries: runningPalApps(1), conversations: closedConversations() });
  env.items('pal-cli-lab')[0].emit('click'); await flush(); env.streams.at(-1)?.onopen();
  assert.equal(env.ids['claude-resume-here'].hidden, false);
  env.ids['claude-resume-here'].emit('click'); await flush();
  assert.equal(env.ids['claude-resume-dialog'].open, true); assert.equal(env.ids['claude-resume-title'].textContent, '在此窗口恢复会话');
  const [same, other] = env.ids['claude-resume-list'].children.map(row => row.children[0]);
  assert.match(same.textContent, /账本导入/); assert.equal(same.disabled, false);
  assert.equal(other.disabled, true); assert.match(other.textContent, /属于其他项目/);
  assert.equal(env.calls.some(call => call.options.method === 'POST'), false, 'listing never types into the console');
  same.emit('click'); await flush();
  const posts = env.calls.filter(call => call.options.method === 'POST');
  assert.deepEqual(posts.map(call => call.url), ['/api/profiles/' + blank.id + '/resume']);
  const body = JSON.parse(posts[0].options.body);
  assert.deepEqual(Object.keys(body).sort(), ['requestId', 'sessionId']); assert.equal(body.sessionId, RESUMED);
  assert.equal(posts[0].options.headers['X-AImix-Conversation'], BLANK_SESSION, 'the request is pinned to the blank session');
  assert.equal(env.ids['claude-resume-dialog'].open, false);
  same.emit('click'); await flush();
  assert.equal(env.calls.filter(call => call.options.method === 'POST').length, 1);
});

test('the new-session dialog reopens a closed conversation in a fresh window of its project and resumes it there once it is ready', async () => {
  const first = claudeWindowProfile('a');
  const env = await productionWorkspaceHarness({ claudeProfiles: [first], appEntries: runningPalApps(1), conversations: closedConversations() });
  const group = env.groups().find(node => node.dataset.account === 'pal-cli-lab');
  findNode(group, node => node.dataset?.newSession === 'pal-cli-lab').emit('click'); await flush();
  assert.equal(env.ids['claude-resume-open'].disabled, false);
  env.ids['claude-resume-open'].emit('click'); await flush();
  assert.equal(env.ids['claude-start-dialog'].open, false); assert.equal(env.ids['claude-resume-dialog'].open, true);
  const [ledger, outside] = env.ids['claude-resume-list'].children.map(row => row.children[0]);
  assert.equal(outside.disabled, true); assert.match(outside.textContent, /不在桌面或默认目录/);
  ledger.emit('click'); await flush();
  let posts = env.calls.filter(call => call.options.method === 'POST');
  assert.deepEqual(posts.map(call => call.url), ['/api/apps/pal-cli-lab/start']);
  assert.deepEqual(JSON.parse(posts[0].options.body).project, { mode: 'desktop', name: 'ledger' });
  assert.equal(JSON.parse(posts[0].options.body).trustSelectedProject, true);
  // The original shortcut's window appears while the CLI is still starting up.
  const fresh = blankWindow('b', { executionStatus: 'busy', capabilities: { ...claudeConsoleProfile('pal-cli-lab').capabilities, command: false, resume: false } });
  env.profiles.push(fresh); await env.tick(15000);
  assert.equal(env.ids.conversation.dataset.profile, fresh.id, 'the opened window becomes current');
  assert.equal(env.calls.filter(call => call.options.method === 'POST').length, 1, 'nothing is typed before the new window is ready');
  env.streams.at(-1).onopen();
  env.streams.at(-1).dispatch('state', { ...fresh, executionStatus: 'idle', capabilities: { ...fresh.capabilities, command: true, resume: true }, instanceId: 'P', sourceId: fresh.id });
  await flush();
  posts = env.calls.filter(call => call.options.method === 'POST');
  assert.deepEqual(posts.map(call => call.url), ['/api/apps/pal-cli-lab/start', '/api/profiles/' + fresh.id + '/resume']);
  assert.equal(JSON.parse(posts[1].options.body).sessionId, RESUMED);
  env.streams.at(-1).dispatch('state', { ...fresh, executionStatus: 'idle', capabilities: { ...fresh.capabilities, command: true, resume: true }, instanceId: 'P', sourceId: fresh.id });
  await flush();
  assert.equal(env.calls.filter(call => call.options.method === 'POST').length, 2, 'the resume is sent once only');
});

test('a queued /resume waits while the page is hidden and is typed once the page is back in front', async () => {
  const first = claudeWindowProfile('a');
  const env = await productionWorkspaceHarness({ claudeProfiles: [first], appEntries: runningPalApps(1), conversations: closedConversations() });
  const group = env.groups().find(node => node.dataset.account === 'pal-cli-lab');
  findNode(group, node => node.dataset?.newSession === 'pal-cli-lab').emit('click'); await flush();
  env.ids['claude-resume-open'].emit('click'); await flush();
  env.ids['claude-resume-list'].children[0].children[0].emit('click'); await flush();
  const fresh = blankWindow('b', { executionStatus: 'busy', capabilities: { ...claudeConsoleProfile('pal-cli-lab').capabilities, command: false, resume: false } });
  env.profiles.push(fresh); await env.tick(15000); env.streams.at(-1).onopen();
  const resumes = () => env.calls.filter(call => call.options.method === 'POST' && call.url.endsWith('/resume')).length;
  // The user leaves the app just before the new window becomes ready.
  env.document.visibilityState = 'hidden';
  env.streams.at(-1).dispatch('state', { ...fresh, executionStatus: 'idle', capabilities: { ...fresh.capabilities, command: true, resume: true }, instanceId: 'P', sourceId: fresh.id });
  await flush();
  assert.equal(resumes(), 0, 'nothing is typed while the page is hidden');
  // Back in front: the next look (its 2-second retry or the next state) types it once.
  env.document.visibilityState = 'visible';
  env.streams.at(-1).dispatch('state', { ...fresh, executionStatus: 'idle', capabilities: { ...fresh.capabilities, command: true, resume: true }, instanceId: 'P', sourceId: fresh.id });
  await flush();
  assert.equal(resumes(), 1);
});

test('the app card names multiple Claude windows and offers a new session instead of an ambiguous review state', async () => {
  const env = await productionWorkspaceHarness({ claudeProfiles: [claudeWindowProfile('a'), claudeWindowProfile('b')], appEntries: runningPalApps(2) });
  const card = env.ids['app-lifecycle-list'].children[0];
  assert.match(card.textContent, /运行中 · 2 个窗口/); assert.doesNotMatch(card.textContent, /待核对/);
  const [start, show, close] = card.children[1].children;
  assert.equal(start.textContent, '新建会话'); assert.equal(start.disabled, false);
  assert.equal(show.disabled, true); assert.equal(close.disabled, true);
  const busy = await productionWorkspaceHarness({ claudeProfiles: [claudeWindowProfile('a')], appEntries: runningPalApps(1, { state: 'starting', canStart: false }) });
  const pending = findNode(busy.groups().find(node => node.dataset.account === 'pal-cli-lab'), node => node.dataset?.newSession === 'pal-cli-lab');
  assert.equal(pending.disabled, true, 'a pending start cannot be repeated from the sidebar');
});

test('the workbench shows which missing launch file needs repair', async () => {
  const blocked = { state: 'error', canStart: false, canShow: false, canClose: false };
  const env = await productionWorkspaceHarness({ appEntries: [
    { ...blocked, id: 'codex-desktop', label: 'Codex', shortcutName: 'Original.lnk', errorCode: 'LIFECYCLE_SHORTCUT_MISSING' },
    { ...blocked, id: 'pal-cli-lab', label: 'Claude Pal', errorCode: 'LIFECYCLE_SCRIPT_MISSING' }
  ] });
  const [codexCard, palCard] = env.ids['app-lifecycle-list'].children;
  assert.match(codexCard.textContent, /Original\.lnk.*桌面快捷方式不存在.*重新绑定/);
  assert.match(palCard.textContent, /启动脚本不存在.*核对脚本位置.*重新绑定/);
});

test('Codex directory distinguishes a failed desktop connection from an empty online list', async () => {
  let available = false, errorCode = 'TARGET_EXITED';
  const env = await productionWorkspaceHarness({ extraRoutes: url => url === '/api/codex/conversations'
    ? response({ instanceId: 'P', available, canCreate: false, errorCode, projects: [], conversations: available ? [] : [
      { id: codexIds[0], title: '旧目录', protected: false }
    ] }) : null });
  const sidebarText = () => env.groups().find(node => node.dataset.account === 'codex').textContent;
  assert.match(sidebarText(), /上次连接的 Codex 进程已退出/);
  assert.match(env.ids['codex-directory-status'].textContent, /上次连接的 Codex 进程已退出/);
  assert.equal(env.items('codex').length, 0);
  errorCode = 'private-path-canary';
  env.ids['codex-catalog-refresh'].emit('click'); await flush();
  assert.doesNotMatch(sidebarText() + env.ids['codex-directory-status'].textContent, /private-path-canary|旧目录|进程已退出/);
  available = true;
  env.ids['codex-catalog-refresh'].emit('click'); await flush();
  assert.match(sidebarText(), /暂无最近对话/);
  assert.match(env.ids['codex-conversation-list'].textContent, /没有可选择的原桌面对话/);
});

test('the full Codex directory pages beyond recent entries, retries the same cursor and selects only a clicked row', async t => {
  const recent = codexIds[0], older = codexIds[2], oldest = '44444444-4444-4444-8444-444444444444';
  const item = id => ({ id, title: '目录 ' + id[0], protected: false });
  const cursor = 'page|2:next', secondPage = '/api/codex/conversations?older=1&cursor=' + encodeURIComponent(cursor);
  let retry = false;
  const env = await productionWorkspaceHarness({ catalogAvailable: true, extraRoutes(url, request) {
    if (url === '/api/codex/conversations?older=1') return response({ instanceId: 'P', conversations: [item(recent), item(older)], nextCursor: cursor });
    if (url === secondPage) {
      if (!retry) { retry = true; return response({ error: { code: 'READ_FAILED' } }, 503); }
      return response({ instanceId: 'P', conversations: [item(older), item(oldest)], nextCursor: null });
    }
    if (url.endsWith('/select')) return response({ instanceId: 'P', profile: codexProfile(JSON.parse(request.body).threadId) });
  } });
  t.after(() => env.emit('pagehide'));
  const more = env.ids['codex-catalog-older'], list = env.ids['codex-conversation-list'];
  const ids = () => list.children.map(row => row.dataset.threadId);
  const previous = env.ids.conversation.dataset.profile;
  env.ids.prompt.value = '原草稿'; env.ids.prompt.emit('input');
  more.emit('click'); await flush(); assert.deepEqual(ids(), [recent, codexIds[1], older]); assert.equal(more.hidden, false);
  more.emit('click'); await flush(); assert.equal(more.textContent, '重试读取更早对话');
  assert.deepEqual(ids(), [recent, codexIds[1], older]);
  more.emit('click'); await flush(); assert.deepEqual(ids(), [recent, codexIds[1], older, oldest]); assert.equal(more.hidden, true);
  assert.equal(env.ids.conversation.dataset.profile, previous); assert.equal(env.ids.prompt.value, '原草稿');
  assert.equal(env.calls.filter(c => c.options.method === 'POST').length, 0);
  list.children.at(-1).emit('click'); await flush();
  assert.equal(env.ids.conversation.dataset.profile, 'codex-' + oldest);
  assert.deepEqual(env.calls.filter(c => c.options.method === 'POST').map(c => JSON.parse(c.options.body)), [{ threadId: oldest }]);
});

test('a known Codex notification outside the recent directory opens only its verified thread', async t => {
  const target = codexIds[2];
  const env = await productionWorkspaceHarness({ notificationHash: '#notify=codex&thread=' + target, catalogAvailable: true,
    extraRoutes(url) { if (url.endsWith('/select')) return response({ instanceId: 'P', profile: codexProfile(target) }); } });
  t.after(() => env.emit('pagehide'));
  assert.equal(env.ids.conversation.dataset.profile, 'codex-' + target);
  assert.deepEqual(env.calls.filter(c => c.options.method === 'POST').map(c => JSON.parse(c.options.body)), [{ threadId: target }]);
});

test('desktop history explains a partial page or a verified empty thread and never offers input', async t => {
  for (const [truncated, noText] of [[true, false], [false, false], [false, true]]) {
    const history = { historyOnly: true, historyTruncated: truncated, historyNoText: noText, status: 'read-only', capabilities: { read: true, write: false, stop: false },
      control: { kind: 'codex-desktop', mode: 'direct', available: false, errorCode: 'CODEX_HISTORY_READ_ONLY' } };
    const p = codexProfile(codexIds[1], history);
    const env = await productionWorkspaceHarness({ catalogAvailable: true, codexState: history, extraRoutes(url) {
      if (url.startsWith('/api/profiles/' + p.id + '/events?')) return response({ ...p, instanceId: 'P', cursor: truncated ? 1 : 0,
        events: truncated ? [{ seq: 1, sourceId: p.id, type: 'message', role: 'user', text: '近期的合成内容' }] : [] });
    } });
    t.after(() => env.emit('pagehide'));
    assert.equal(env.ids.send.disabled, true); assert.equal(env.ids.stop.hidden, true);
    assert.match(env.ids.conversation.textContent, truncated ? /近期的合成内容/ : noText ? /桌面记录中没有可显示的文字消息/ : /还没有消息/);
    const notice = env.document.getElementById('connection-notice');
    assert.match(notice.textContent, truncated ? /仅显示桌面返回的近期记录/ : /显示桌面返回的对话记录/);
    assert.equal(env.calls.filter(c => c.options.method === 'POST').length, 0);
  }
});

test('reselecting the same Codex thread across desktop history and its journal resets event numbers and keeps the draft', async t => {
  const id = codexIds[1], journal = codexProfile(id);
  const desktop = { ...journal, historyOnly: true, historyRevision: 'a'.repeat(32), historyTruncated: true, capabilities: { read: true, write: false, stop: false },
    control: { available: false, kind: 'codex-desktop', mode: 'direct', errorCode: 'CODEX_HISTORY_READ_ONLY' } };
  const updated = { ...desktop, historyRevision: 'b'.repeat(32) };
  let next = journal;
  const env = await productionWorkspaceHarness({ catalogAvailable: true, extraRoutes(url) {
    if (url.endsWith('/select')) return response({ instanceId: 'P', profile: next });
    if (url.startsWith('/api/profiles/' + journal.id + '/events?')) return response({ ...next, instanceId: 'P', cursor: 1,
      events: [{ seq: 1, sourceId: next.id, type: 'message', role: 'user', text: next === journal ? '原日志一号' : next === desktop ? '桌面快照一号' : '更新快照一号' }] });
  } });
  t.after(() => env.emit('pagehide'));
  env.ids.prompt.value = '原对话独立草稿'; env.ids.prompt.emit('input');
  async function reopen(profile) {
    next = profile;
    env.items('codex').find(row => row.dataset.profile === journal.id).emit('click'); await flush();
    env.streams.at(-1).onopen();
    assert.equal(env.ids.prompt.value, '原对话独立草稿');
  }
  await reopen(desktop);
  assert.match(env.ids.conversation.textContent, /桌面快照一号/); assert.doesNotMatch(env.ids.conversation.textContent, /原日志一号/);
  assert.equal(env.ids.send.disabled, true);
  const same = env.streams.at(-1);
  await reopen(desktop); assert.equal(env.streams.at(-1), same);
  await reopen(updated);
  assert.match(env.ids.conversation.textContent, /更新快照一号/); assert.doesNotMatch(env.ids.conversation.textContent, /桌面快照一号/);
  env.streams.at(-1).onerror();
  await reopen(journal);
  assert.match(env.ids.conversation.textContent, /原日志一号/); assert.doesNotMatch(env.ids.conversation.textContent, /桌面快照一号/);
  assert.equal(env.ids.send.disabled, false);
  assert.deepEqual(env.calls.filter(c => c.options.method === 'POST').map(c => c.url), Array(4).fill('/api/codex/conversations/select'));
});

test('Codex online history stays selectable and shows why the desktop controls are unavailable', async () => {
  const code = 'CODEX_COORDINATION_UNAVAILABLE';
  const readOnly = { sourceStatus: 'ready', capabilities: { read: true, write: false, stop: false },
    control: { available: false, kind: 'codex-desktop', mode: 'direct', state: 'error', errorCode: code } };
  const env = await productionWorkspaceHarness({ catalogAvailable: true, codexState: readOnly, catalogExtra: { controlErrorCode: code } });
  const notice = env.document.getElementById('connection-notice');
  assert.equal(notice.hidden, false); assert.match(notice.textContent, /可以查看对话记录.*桌面控制连接暂不可用/);
  assert.equal(env.ids.prompt.disabled, true); assert.equal(env.ids.send.disabled, true); assert.equal(env.ids.stop.hidden, true);
  assert.equal(env.document.querySelector('.demo-pill').textContent, 'Codex · 只读');
  assert.match(env.ids['codex-directory-status'].textContent, /选择对话即可查看记录/);
  assert.ok(env.items('codex').every(item => !item.disabled && item.textContent.includes('只读')));
  assert.doesNotMatch(env.ids['codex-conversation-list'].textContent, /直接操作/);
  assert.equal(env.calls.filter(call => call.options.method === 'POST').length, 0);
  const recovered = codexProfile(codexIds[1]);
  env.state({ sourceStatus: 'ready', control: recovered.control, capabilities: recovered.capabilities });
  assert.doesNotMatch(notice.textContent, /桌面控制连接暂不可用/);
  assert.equal(env.ids.send.disabled, false);
});

test('a selected Codex conversation whose desktop exited says so, keeps the draft, never posts, and reconnects after a restart', async () => {
  const exited = { desktop: { running: false }, capabilities: { read: true, write: false, stop: false }, control: { available: false, kind: 'codex-desktop', mode: 'direct', state: 'error' } };
  const env = await productionWorkspaceHarness({ codexState: exited, catalogExtra: { desktopRunning: false },
    appEntries: [...runningPalApps(1).slice(0, 1), { id: 'codex-desktop', label: 'Codex', state: 'stopped', canStart: true, canShow: false, canClose: false }] });
  assert.equal(env.ids.conversation.dataset.profile, 'codex-' + codexIds[1]);
  assert.equal(env.document.querySelector('.demo-pill').textContent, 'Codex · 已退出');
  assert.equal(env.ids['task-state'].textContent, 'Codex 已退出');
  assert.match(env.document.getElementById('connection-notice').textContent, /Codex 已退出.*应用开关中启动 Codex/);
  assert.equal(env.ids.prompt.disabled, true); assert.equal(env.ids.send.disabled, true);
  assert.match(env.groups().find(node => node.dataset.account === 'codex').textContent, /Codex 未运行/);
  const card = env.ids['app-lifecycle-list'].children[1];
  assert.match(card.textContent, /未运行/); assert.equal(card.children[1].children[0].disabled, false);
  // A restarted desktop gets a new manager; its old sessions announce a reset.
  const index = env.profiles.findIndex(profile => profile.threadId === codexIds[1]), stream = env.streams.at(-1);
  env.profiles[index] = codexProfile(codexIds[1]);
  stream.dispatch('reset', { code: 'CODEX_INSTANCE_CHANGED' }); await flush();
  assert.notEqual(env.streams.at(-1), stream); env.streams.at(-1).onopen();
  await env.tick(15000);
  assert.notEqual(env.document.querySelector('.demo-pill').textContent, 'Codex · 已退出');
  assert.doesNotMatch(env.ids['task-state'].textContent, /已退出/); assert.equal(env.ids.send.disabled, false);
  assert.equal(env.calls.filter(call => call.options.method === 'POST').length, 0);
});

test('with Codex closed at page load, the sidebar still shows the Claude new-session button and that Codex is not running', async () => {
  // The Codex slot has no stream, so nothing else re-renders the sidebar after
  // the application list arrives.
  const env = await productionWorkspaceHarness({ codexAvailable: false, claudeProfiles: [claudeWindowProfile('a'), claudeWindowProfile('b')],
    catalogExtra: { desktopRunning: false },
    appEntries: [...runningPalApps(2).slice(0, 1), { id: 'codex-desktop', label: 'Codex', state: 'stopped', canStart: true, canShow: false, canClose: false }] });
  assert.equal(env.buttons()[0].dataset.profile, 'codex-workspace');
  const button = findNode(env.groups().find(node => node.dataset.account === 'pal-cli-lab'), node => node.dataset?.newSession === 'pal-cli-lab');
  assert.ok(button, 'new-session button rendered without another refresh'); assert.equal(button.disabled, false);
  assert.match(env.groups().find(node => node.dataset.account === 'codex').textContent, /Codex 未运行/);
  assert.equal(env.calls.filter(call => call.options.method === 'POST').length, 0);
});

test('dialogs that act on one window never follow the selection to another window', async () => {
  const first = claudeWindowProfile('a'), second = claudeWindowProfile('b');
  let changesRelease = null;
  const env = await productionWorkspaceHarness({ claudeProfiles: [first, second], appEntries: runningPalApps(2), extraRoutes(url) {
    if (!url.endsWith('/changes')) return null;
    return new Promise(resolve => { changesRelease = () => resolve(response({ instanceId: 'P', profileId: url.split('/')[3], available: true, repository: true,
      projectPath: 'C:\\Work\\demo', root: 'C:\\Work\\demo', branch: 'main', files: [{ status: ' M', path: 'late.js' }], filesTruncated: false, diff: '', diffTruncated: false, checkedAt: 1 })); });
  } });
  env.items('pal-cli-lab')[0].emit('click'); await flush(); env.streams.at(-1).onopen();
  // The close confirmation names the first window.
  env.ids['claude-window-close-open'].emit('click'); await flush();
  assert.equal(env.ids['claude-window-close-dialog'].open, true);
  env.items('pal-cli-lab')[1].emit('click'); await flush(); env.streams.at(-1).onopen();
  assert.equal(env.ids.conversation.dataset.profile, second.id);
  assert.equal(env.ids['claude-window-close-dialog'].open, false, 'the confirmation for the first window is gone');
  // Project changes of the second window; its answer arrives after moving back.
  env.ids['project-changes-open'].emit('click'); await flush();
  assert.equal(env.ids['project-changes-dialog'].open, true);
  env.items('pal-cli-lab')[0].emit('click'); await flush();
  assert.equal(env.ids['project-changes-dialog'].open, false, 'the changes of another window are not left on screen');
  changesRelease?.(); await flush();
  assert.equal(env.ids['project-changes-files'].children.length, 0, 'the late answer is ignored');
  assert.equal(env.calls.filter(call => call.options.method === 'POST').length, 0, 'switching never closes a window or sends anything');
});

test('the dialog registry dismisses only dialogs bound elsewhere and keeps a dialog whose operation is still running', () => {
  const lifecycle = require('../src/app-dialogs.js').create();
  const dismissed = [];
  lifecycle.opened('usage', { profileId: 'a', dismiss: () => { dismissed.push('usage'); } });
  lifecycle.opened('effort', { profileId: 'b', dismiss: () => { dismissed.push('effort'); } });
  lifecycle.opened('close', { profileId: 'a', dismiss: () => { dismissed.push('close'); return false; } });
  assert.deepEqual(lifecycle.leaveProfile('b'), ['usage']);
  assert.deepEqual(dismissed, ['usage', 'close']);
  assert.deepEqual(lifecycle.boundIds().sort(), ['close', 'effort'], 'the running one stays registered');
  lifecycle.opened('effort', { profileId: 'c', dismiss: () => { dismissed.push('effort-c'); } });
  assert.equal(lifecycle.boundTo('effort'), 'c', 'reopening for another entry replaces the registration');
  assert.deepEqual(lifecycle.leaveProfile('c'), []);
  assert.deepEqual(dismissed, ['usage', 'close', 'close']);
  for (const bad of [[''], ['x', { profileId: '' , dismiss() {} }], ['x', { profileId: 'a' }]]) assert.throws(() => lifecycle.opened(...bad), TypeError);
});

test('one Claude window closes alone only after confirmation, by its exact route and conversation, and the reader moves to the window that remains', async () => {
  const first = claudeWindowProfile('a'), second = claudeWindowProfile('b');
  const env = await productionWorkspaceHarness({ claudeProfiles: [first, second], appEntries: runningPalApps(2) });
  env.items('pal-cli-lab')[0].emit('click'); await flush(); env.streams.at(-1).onopen();
  assert.equal(env.ids.conversation.dataset.profile, first.id);
  const open = env.ids['claude-window-close-open'];
  assert.equal(open.hidden, false); assert.equal(open.disabled, false);
  open.emit('click'); await flush();
  assert.equal(env.ids['claude-window-close-dialog'].open, true);
  assert.equal(env.ids['claude-window-close-title'].textContent, '关闭这个 Pal 窗口？');
  assert.match(env.ids['claude-window-close-target'].textContent, /同名项目 · 窗口 aaaaaa/);
  env.ids['claude-window-close-cancel'].emit('click'); await flush();
  assert.equal(env.ids['claude-window-close-dialog'].open, false);
  assert.equal(env.calls.filter(call => call.options.method === 'POST').length, 0, 'opening and cancelling never closes anything');
  open.emit('click'); await flush(); env.ids['claude-window-close-submit'].emit('click'); await flush();
  const posts = env.calls.filter(call => call.options.method === 'POST');
  assert.equal(posts.length, 1); assert.equal(posts[0].url, '/api/profiles/' + first.id + '/close-window');
  assert.deepEqual(Object.keys(JSON.parse(posts[0].options.body)), ['requestId']);
  assert.equal(posts[0].options.headers['X-AImix-Conversation'], first.conversationId);
  assert.equal(env.ids['claude-window-close-dialog'].open, false);
  assert.match(env.ids.toast.textContent, /已关闭这个窗口/);
  assert.equal(env.ids.conversation.dataset.profile, second.id, 'the remaining window becomes current');
  assert.deepEqual(env.items('pal-cli-lab').map(item => item.dataset.profile), [second.id]);
  assert.equal(env.calls.filter(call => call.options.method === 'POST').length, 1);
});

test('each sidebar window has its own close button that names that window, keeps the current reader, and closes only it after confirmation', async () => {
  const first = claudeWindowProfile('a'), second = claudeWindowProfile('b');
  const env = await productionWorkspaceHarness({ claudeProfiles: [first, second], appEntries: runningPalApps(2) });
  env.items('pal-cli-lab')[0].emit('click'); await flush(); env.streams.at(-1).onopen();
  const group = env.groups().find(node => node.dataset.account === 'pal-cli-lab');
  const closeSecond = findNode(group, node => node.dataset?.closeWindow === second.id);
  assert.ok(closeSecond); assert.equal(closeSecond.disabled, false); assert.match(closeSecond.attributes['aria-label'], /关闭窗口 同名项目 bbbbbb/);
  closeSecond.emit('click'); await flush();
  assert.equal(env.ids['claude-window-close-dialog'].open, true);
  assert.match(env.ids['claude-window-close-target'].textContent, /窗口 bbbbbb/);
  assert.equal(env.ids.conversation.dataset.profile, first.id, 'opening the confirmation never switches the reader');
  assert.equal(env.calls.filter(call => call.options.method === 'POST').length, 0);
  env.ids['claude-window-close-submit'].emit('click'); await flush();
  const posts = env.calls.filter(call => call.options.method === 'POST');
  assert.equal(posts.length, 1); assert.equal(posts[0].url, '/api/profiles/' + second.id + '/close-window');
  assert.equal(posts[0].options.headers['X-AImix-Conversation'], second.conversationId);
  assert.equal(env.ids.conversation.dataset.profile, first.id, 'closing another window keeps the current one');
  assert.deepEqual(env.items('pal-cli-lab').map(item => item.dataset.profile), [first.id]);
});

test('closing a window is offered only for running Claude windows and an uncertain result is shown for review without retrying', async () => {
  const codex = await productionWorkspaceHarness();
  assert.equal(codex.ids['claude-window-close-open'].hidden, true, 'not for Codex conversations');
  const first = claudeWindowProfile('a'), second = claudeWindowProfile('b');
  let attempts = 0;
  const env = await productionWorkspaceHarness({ claudeProfiles: [first, second], appEntries: runningPalApps(2),
    closeWindowResult: () => { attempts++; return response({ error: { code: 'PROCESS_CLOSE_FAILED', message: '窗口关闭结果未确认，请刷新窗口列表核对；不会自动重试。', uncertain: true } }, 409); } });
  env.items('pal-cli-lab')[1].emit('click'); await flush(); env.streams.at(-1).onopen();
  env.ids['claude-window-close-open'].emit('click'); await flush(); env.ids['claude-window-close-submit'].emit('click'); await flush();
  assert.equal(attempts, 1); assert.equal(env.ids['claude-window-close-dialog'].open, true);
  assert.match(env.ids['claude-window-close-status'].textContent, /关闭结果待核对.*不会自动重试/);
  assert.equal(env.ids.conversation.dataset.profile, second.id);
  await env.tick(15000);
  assert.equal(attempts, 1, 'refreshes never repeat the close');
  const closed = await productionWorkspaceHarness({ claudeProfiles: [claudeWindowProfile('c', { window: { id: 'c'.repeat(24), running: false } })], appEntries: runningPalApps(0),
    notificationHash: '#notify=pal-cli-lab&source=pal-cli-lab--' + 'c'.repeat(24) });
  assert.equal(closed.ids['claude-window-close-open'].hidden, true, 'a closed window cannot be closed again');
});

test('an open Codex stream shows the desktop exit at once, before any list refresh', async () => {
  const env = await productionWorkspaceHarness();
  assert.equal(env.ids.send.disabled, false);
  const before = env.calls.length;
  env.state({ desktop: { running: false }, capabilities: { read: true, write: false, stop: false }, control: { available: false, kind: 'codex-desktop', mode: 'direct', state: 'error' } });
  await flush();
  assert.equal(env.document.querySelector('.demo-pill').textContent, 'Codex · 已退出');
  assert.equal(env.ids.send.disabled, true); assert.match(env.document.getElementById('connection-notice').textContent, /Codex 已退出/);
  assert.equal(env.calls.slice(before).some(call => call.url === '/api/bootstrap'), false);
  assert.equal(env.calls.filter(call => call.options.method === 'POST').length, 0);
});

test('production Codex slot switches conversations while keeping exactly two tools',async()=>{
  const env=await productionWorkspaceHarness({catalogAvailable:true});
  env.ids['codex-conversations-open'].emit('click');await flush();
  env.ids['codex-conversation-list'].children[0].emit('click');await flush();env.streams.at(-1).onopen();
  assert.equal(env.buttons().length,2);assert.equal(env.buttons()[0].dataset.profile,'codex-'+codexIds[0]);
  assert.equal(env.ids['session-title'].textContent,'对话 1');assert.equal(env.ids.send.disabled,false);
  assert.equal(env.calls.filter(c=>c.options.method==='POST').length,1);assert.equal(env.calls.find(c=>c.options.method==='POST').url,'/api/codex/conversations/select');
});

function claudeWindowProfile(serial, extra = {}) {
  const windowId = serial.repeat(24), accountProfileId = 'pal-cli-lab';
  return claudeConsoleProfile(accountProfileId + '--' + windowId, {
    accountProfileId, windowId, window: { id: windowId, running: true }, conversationId: serial === 'a' ? codexIds[0] : codexIds[1],
    projectName: '同名项目', projectPath: 'C:\\Projects\\' + serial + '\\同名项目', ...extra
  });
}

function interruptedClaudeConnection(profile, { hard = false } = {}) {
  const code = hard ? 'PROCESS_IDENTITY_MISMATCH' : 'PAL_IDENTIFY_TIMEOUT';
  return { ...profile, status: 'error', errorCode: code,
    connectionRecovery: hard ? null : { state: 'retrying', code, retryAt: Date.now() + 2000, attempts: 1 },
    capabilities: { ...profile.capabilities, read: false, write: false, stop: false },
    control: { ...profile.control, available: false, state: 'error' } };
}

test('a temporary Claude identity timeout locks the original window and automatically catches up after recovery', async () => {
  const first = claudeWindowProfile('a'), second = claudeWindowProfile('b');
  const env = await productionWorkspaceHarness({ claudeProfiles: [first, second] });
  env.items('pal-cli-lab')[0].emit('click'); await flush(); env.streams.at(-1).onopen();
  env.ids.prompt.value = '原窗口未发送草稿'; env.ids.prompt.emit('input');
  let focused = 0; env.ids.prompt.focus = () => { focused++; };
  const oldStream = env.streams.at(-1), interrupted = interruptedClaudeConnection(first);
  env.profiles[env.profiles.indexOf(first)] = interrupted;
  oldStream.dispatch('state', { ...interrupted, sourceId: first.id, instanceId: 'P', code: interrupted.errorCode });
  assert.equal(oldStream.closed, true);
  assert.equal(env.ids.send.disabled, true); assert.equal(env.ids.prompt.disabled, true);
  assert.match(env.ids['task-state'].textContent, /正在重新核对连接/);
  assert.match(env.document.getElementById('connection-notice').textContent, /确认后会自动恢复/);
  assert.match(env.items('pal-cli-lab')[0].textContent, /正在重新核对连接/);
  const beforeRecovery = env.calls.length;
  env.profiles[env.profiles.indexOf(interrupted)] = { ...first, connectionRecovery: null, errorCode: null };
  await env.tick(15000);
  const restoredStream = env.streams.at(-1);
  assert.notEqual(restoredStream, oldStream); assert.match(restoredStream.url, new RegExp('/' + first.id + '/stream'));
  assert.ok(env.calls.slice(beforeRecovery).some(call => call.url.startsWith('/api/profiles/' + first.id + '/events?')));
  restoredStream.onopen();
  assert.equal(env.ids.conversation.dataset.profile, first.id); assert.equal(env.ids.send.disabled, false);
  assert.equal(env.ids.prompt.value, '原窗口未发送草稿'); assert.equal(focused, 0);
  assert.equal(env.calls.filter(call => call.options.method === 'POST').length, 0);
});

test('a page initially loaded during Claude recovery reconnects its remembered window without another selection', async () => {
  const first = claudeWindowProfile('a'), interrupted = interruptedClaudeConnection(first), storage = memoryStorage();
  const memory = sessionMemoryApi.createMemory({ origin: 'http://127.0.0.1', storage });
  const scope = { profileId: first.id, conversationId: first.conversationId };
  memory.write(scope, { draft: '重开页面也保留' }); memory.select(scope); memory.flush(); memory.destroy();
  const env = await productionWorkspaceHarness({ storage, claudeProfiles: [interrupted] });
  assert.equal(env.ids.conversation.dataset.profile, first.id);
  assert.equal(env.ids.prompt.value, '重开页面也保留'); assert.equal(env.ids.send.disabled, true);
  assert.match(env.ids['task-state'].textContent, /正在重新核对连接/);
  env.profiles[env.profiles.indexOf(interrupted)] = { ...first, connectionRecovery: null, errorCode: null };
  env.ids['workspace-list-refresh'].emit('click'); await flush(); env.streams.at(-1).onopen();
  assert.equal(env.ids.conversation.dataset.profile, first.id);
  assert.equal(env.ids.prompt.value, '重开页面也保留'); assert.equal(env.ids.send.disabled, false);
  assert.equal(env.calls.filter(call => call.options.method === 'POST').length, 0);
});

test('hard Claude identity failures remain locked and never claim automatic recovery', async () => {
  const first = claudeWindowProfile('a'), hard = interruptedClaudeConnection(first, { hard: true });
  const env = await productionWorkspaceHarness({ claudeProfiles: [hard], notificationHash: '#notify=pal-cli-lab&source=' + first.id });
  const before = env.calls.length;
  await env.tick(15000);
  assert.equal(env.ids.conversation.dataset.profile, first.id); assert.equal(env.ids.send.disabled, true);
  assert.match(env.ids['task-state'].textContent, /核验未通过/);
  assert.doesNotMatch(env.document.getElementById('connection-notice').textContent, /自动恢复|正在重新/);
  assert.equal(env.calls.slice(before).some(call => call.url.startsWith('/api/profiles/' + first.id + '/events')), false);
  assert.equal(env.calls.filter(call => call.options.method === 'POST').length, 0);
});

test('every bridge-retried Claude check shows automatic recovery, while an unlisted retry code stays a failed verification', async () => {
  for (const [code, retried] of [['PAL_RECOVERY_HELPER_TIMEOUT', true], ['PAL_RECOVERY_HELPER_PIPE_FAILED', true], ['PAL_REGISTRY_MISSING', true],
    ['PAL_REGISTRY_UNAVAILABLE', true], ['CLAUDE_POLL_UNAVAILABLE', false]]) {
    const first = claudeWindowProfile('a'), interrupted = interruptedClaudeConnection(first);
    const profile = { ...interrupted, errorCode: code, connectionRecovery: { ...interrupted.connectionRecovery, code } };
    const env = await productionWorkspaceHarness({ claudeProfiles: [profile], notificationHash: '#notify=pal-cli-lab&source=' + first.id });
    assert.equal(env.ids.conversation.dataset.profile, first.id); assert.equal(env.ids.send.disabled, true);
    assert.match(env.ids['task-state'].textContent, retried ? /正在重新核对连接/ : /核验未通过/, code);
    if (retried) assert.match(env.document.getElementById('connection-notice').textContent, /确认后会自动恢复/);
    else assert.doesNotMatch(env.document.getElementById('connection-notice').textContent, /自动恢复|正在重新/);
    assert.equal(env.calls.filter(call => call.options.method === 'POST').length, 0);
  }
});

test('recovering one Claude window never replaces a different selected window or its draft', async () => {
  const first = claudeWindowProfile('a'), second = claudeWindowProfile('b'), interrupted = interruptedClaudeConnection(first);
  const env = await productionWorkspaceHarness({ claudeProfiles: [interrupted, second] });
  env.items('pal-cli-lab')[1].emit('click'); await flush(); env.streams.at(-1).onopen();
  env.ids.prompt.value = '第二个窗口继续工作'; env.ids.prompt.emit('input');
  const stream = env.streams.at(-1);
  env.profiles[env.profiles.indexOf(interrupted)] = { ...first, connectionRecovery: null, errorCode: null };
  await env.tick(15000);
  assert.equal(env.ids.conversation.dataset.profile, second.id); assert.equal(env.ids.prompt.value, '第二个窗口继续工作');
  assert.equal(env.streams.at(-1), stream); assert.equal(stream.closed, false);
  assert.equal(env.ids.send.disabled, false);
});

test('Claude transport recovery preserves an unknown send and never replays or acknowledges it', async () => {
  const first = claudeWindowProfile('a'), env = await productionWorkspaceHarness({ claudeProfiles: [first] });
  env.items('pal-cli-lab')[0].emit('click'); await flush(); env.streams.at(-1).onopen();
  env.ids.prompt.value = '尚未确认的原发送'; env.ids.prompt.emit('input'); env.ids.composer.emit('submit'); await flush();
  const sent = env.calls.find(call => call.options.method === 'POST'), requestId = JSON.parse(sent.options.body).requestId;
  const interrupted = interruptedClaudeConnection(first);
  env.profiles[env.profiles.indexOf(first)] = interrupted;
  env.streams.at(-1).dispatch('state', { ...interrupted, sourceId: first.id, instanceId: 'P' });
  env.profiles[env.profiles.indexOf(interrupted)] = { ...first, connectionRecovery: null, errorCode: null,
    capabilities: { ...first.capabilities, write: false, stop: false },
    control: { ...first.control, state: 'unknown', lastAction: { action: 'send', state: 'unknown', requestId } } };
  await env.tick(15000); env.streams.at(-1).onopen();
  assert.equal(env.ids.send.disabled, true); assert.equal(env.ids.prompt.value, '尚未确认的原发送');
  assert.match(env.document.getElementById('pal-control-state').textContent, /结果未知/);
  assert.equal(env.calls.filter(call => call.options.method === 'POST').length, 1);
  assert.equal(env.document.getElementById('codex-acknowledge').hidden, false);
});

test('sidebar lists each running Claude window under its account and isolates drafts and selected targets', async () => {
  const first = claudeWindowProfile('a'), second = claudeWindowProfile('b');
  const closed = claudeWindowProfile('c', { window: { id: 'c'.repeat(24), running: false } });
  const env = await productionWorkspaceHarness({ claudeProfiles: [first, second, closed] });
  assert.deepEqual(env.groups().map(group => group.dataset.account), ['codex', 'pal-cli-lab']);
  assert.deepEqual(env.items('pal-cli-lab').map(item => item.dataset.profile), [first.id, second.id]);
  assert.match(env.items('pal-cli-lab')[0].textContent, /同名项目.*aaaaaa/);
  assert.match(env.items('pal-cli-lab')[1].textContent, /同名项目.*bbbbbb/);
  env.items('pal-cli-lab')[0].emit('click'); await flush(); env.streams.at(-1).onopen();
  env.ids.prompt.value = '第一个窗口的草稿'; env.ids.prompt.emit('input');
  const oldStream = env.streams.at(-1);
  env.items('pal-cli-lab')[1].emit('click'); await flush(); env.streams.at(-1).onopen();
  assert.equal(env.ids.prompt.value, ''); assert.equal(env.ids.conversation.dataset.profile, second.id);
  assert.match(env.ids['session-title'].textContent, /Pal · 同名项目/);
  assert.match(env.ids['target-label'].textContent, /Claude Pal · 同名项目 · 窗口 bbbbbb/);
  assert.match(env.ids['task-state'].textContent, /Claude Pal/);
  env.ids.prompt.value = '第二个窗口的草稿'; env.ids.prompt.emit('input');
  oldStream.dispatch('transcript', { instanceId: 'P', sourceId: first.id, seq: 30, role: 'assistant', text: '不应串进第二个窗口' });
  assert.doesNotMatch(env.ids.conversation.textContent, /不应串进/);
  env.items('pal-cli-lab')[0].emit('click'); await flush(); env.streams.at(-1).onopen();
  assert.equal(env.ids.prompt.value, '第一个窗口的草稿');
  assert.equal(env.items('pal-cli-lab')[0].attributes['aria-pressed'], 'true');
  assert.equal(env.items('pal-cli-lab')[1].attributes['aria-pressed'], 'false');
  assert.equal(env.calls.filter(call => call.options.method === 'POST').length, 0);
});

test('sidebar refresh discovers new windows and keeps a removed selected window draft without selecting another', async () => {
  const first = claudeWindowProfile('a'), second = claudeWindowProfile('b');
  const env = await productionWorkspaceHarness({ claudeProfiles: [first] });
  env.items('pal-cli-lab')[0].emit('click'); await flush(); env.streams.at(-1).onopen();
  env.ids.prompt.value = '不要发送到其他窗口'; env.ids.prompt.emit('input');
  env.profiles.splice(env.profiles.indexOf(first), 1, second);
  env.ids['workspace-list-refresh'].emit('click'); await flush();
  assert.deepEqual(env.items('pal-cli-lab').map(item => item.dataset.profile), [second.id]);
  assert.equal(env.ids.conversation.dataset.profile, first.id);
  assert.equal(env.ids.prompt.value, '不要发送到其他窗口');
  assert.equal(env.ids.prompt.disabled, true); assert.equal(env.ids.send.disabled, true);
  assert.match(env.ids['task-state'].textContent, /项目窗口已关闭/);
  assert.match(env.document.querySelector('.demo-pill').textContent, /Pal · 窗口已关闭/);
  assert.doesNotMatch(env.document.querySelector('.demo-pill').textContent, /功能验证|只读/);
  assert.match(env.document.getElementById('connection-notice').textContent, /原草稿已保留/);
  assert.equal(env.calls.filter(call => call.options.method === 'POST').length, 0);
});

test('a pending send stays on its selected Claude window while another window remains separately usable', async () => {
  const first = claudeWindowProfile('a'), second = claudeWindowProfile('b');
  const env = await productionWorkspaceHarness({ claudeProfiles: [first, second] });
  env.items('pal-cli-lab')[0].emit('click'); await flush(); env.streams.at(-1).onopen();
  env.ids.prompt.value = '只发到第一个窗口'; env.ids.prompt.emit('input'); env.ids.composer.emit('submit'); await flush();
  assert.equal(env.ids.send.disabled, true);
  env.items('pal-cli-lab')[1].emit('click'); await flush(); env.streams.at(-1).onopen();
  assert.equal(env.ids.send.disabled, false); assert.equal(env.ids.prompt.value, '');
  env.ids.prompt.value = '只属于第二个窗口'; env.ids.prompt.emit('input');
  const posts = env.calls.filter(call => call.options.method === 'POST');
  assert.equal(posts.length, 1); assert.equal(posts[0].url, '/api/profiles/' + first.id + '/messages');
  assert.equal(JSON.parse(posts[0].options.body).text, '只发到第一个窗口');
  env.items('pal-cli-lab')[0].emit('click'); await flush(); env.streams.at(-1).onopen();
  assert.equal(env.ids.prompt.value, '只发到第一个窗口'); assert.equal(env.ids.send.disabled, true);
});

test('sidebar shows the latest three Codex conversations by time and can select an uncached original conversation', async () => {
  const fourthId = '44444444-4444-4444-8444-444444444444';
  const entries = [
    { id: codexIds[0], title: '置顶旧对话', updatedAt: 100 },
    { id: codexIds[1], title: '第二新', updatedAt: 300 },
    { id: codexIds[2], title: '最新 <script>不执行</script>', updatedAt: 400 },
    { id: fourthId, title: '第三新', updatedAt: 200 }
  ].map(item => ({ ...item, status: 'idle', protected: false, workspaceLabel: '项目' }));
  const env = await productionWorkspaceHarness({ catalogAvailable: true, catalogEntries: entries, extraCodexProfiles: [codexProfile(codexIds[2]), codexProfile(fourthId)] });
  assert.deepEqual(env.items('codex').map(item => item.dataset.threadId), [codexIds[2], codexIds[1], fourthId]);
  assert.match(env.items('codex')[0].textContent, /<script>不执行<\/script>/);
  assert.equal(env.calls.filter(call => call.options.method === 'POST').length, 0);
  env.ids.prompt.value = '原Codex对话草稿'; env.ids.prompt.emit('input');
  env.items('codex')[0].emit('click'); await flush(); env.streams.at(-1).onopen();
  assert.equal(env.ids.conversation.dataset.profile, 'codex-' + codexIds[2]);
  assert.equal(env.ids.prompt.value, '');
  const posts = env.calls.filter(call => call.options.method === 'POST');
  assert.equal(posts.length, 1); assert.equal(posts[0].url, '/api/codex/conversations/select');
  assert.equal(JSON.parse(posts[0].options.body).threadId, codexIds[2]);
  env.items('codex').find(item => item.dataset.threadId === codexIds[1]).emit('click'); await flush(); env.streams.at(-1).onopen();
  assert.equal(env.ids.prompt.value, '原Codex对话草稿');
});

test('a late sidebar bootstrap cannot replace an uncached Codex conversation selected while it was in flight', async () => {
  const entries = codexIds.map((id, index) => ({ id, title: '对话 ' + index, status: 'idle', protected: false, updatedAt: index + 1 }));
  const env = await productionWorkspaceHarness({ catalogAvailable: true, catalogEntries: entries, extraCodexProfiles: [codexProfile(codexIds[2])] });
  env.ids.prompt.value = '原对话保留'; env.ids.prompt.emit('input');
  const held = env.holdBootstrap();
  env.ids['workspace-list-refresh'].emit('click'); await flush();
  env.items('codex').find(item => item.dataset.threadId === codexIds[2]).emit('click'); await flush(); env.streams.at(-1).onopen();
  assert.equal(env.ids.conversation.dataset.profile, 'codex-' + codexIds[2]);
  env.ids.prompt.value = '新选择的草稿'; env.ids.prompt.emit('input');
  held.resolve(); await flush();
  assert.equal(env.ids.conversation.dataset.profile, 'codex-' + codexIds[2]);
  assert.equal(env.ids.prompt.value, '新选择的草稿'); assert.equal(env.ids.send.disabled, false);
  const posts = env.calls.filter(call => call.options.method === 'POST');
  assert.equal(posts.length, 1); assert.equal(posts[0].url, '/api/codex/conversations/select');
});

test('selecting Codex after a Claude terminal pane replaced its original note does not lose the selection', async () => {
  const env = await productionWorkspaceHarness({ claudeProfiles: [claudeWindowProfile('a')], catalogAvailable: true });
  env.items('pal-cli-lab')[0].emit('click'); await flush(); env.streams.at(-1).onopen();
  const originalQuery = env.document.querySelector;
  env.document.querySelector = selector => selector === '.window-note' ? null : originalQuery(selector);
  env.items('codex')[0].emit('click'); await flush(); env.streams.at(-1).onopen();
  assert.equal(env.ids.conversation.dataset.profile, 'codex-' + codexIds[0]);
  assert.equal(env.ids.send.disabled, false);
  assert.doesNotMatch(env.ids['codex-directory-status'].textContent, /未打开|Cannot/);
  assert.equal(env.calls.filter(call => call.options.method === 'POST').length, 1);
});

test('Claude notification source opens the exact running window and rejects mismatched accounts or closed windows', async () => {
  const first = claudeWindowProfile('a'), second = claudeWindowProfile('b');
  const env = await productionWorkspaceHarness({ claudeProfiles: [first, second], notificationHash: '#notify=pal-cli-lab&source=' + second.id });
  assert.equal(env.ids.conversation.dataset.profile, second.id);
  assert.equal(env.calls.filter(call => call.options.method === 'POST').length, 0);
  const wrong = await productionWorkspaceHarness({ claudeProfiles: [first, second], notificationHash: '#notify=claude-spare&source=' + second.id });
  assert.equal(wrong.ids.conversation.dataset.profile, 'codex-' + codexIds[1]);
  const closed = await productionWorkspaceHarness({ claudeProfiles: [first, { ...second, window: { ...second.window, running: false } }], notificationHash: '#notify=pal-cli-lab&source=' + second.id });
  assert.equal(closed.ids.conversation.dataset.profile, 'codex-' + codexIds[1]);
  assert.match(closed.ids.toast.textContent, /原窗口已关闭或当前不可用/);
});


test('a notification tapped while the workbench is already open opens its window without reloading the page', async () => {
  const first = claudeWindowProfile('a'), second = claudeWindowProfile('b');
  const env = await productionWorkspaceHarness({ claudeProfiles: [first, second] });
  assert.equal(env.ids.conversation.dataset.profile, 'codex-' + codexIds[1]);
  const bootstraps = env.calls.filter(call => call.url === '/api/bootstrap').length;
  env.context.location.hash = '#notify=pal-cli-lab&source=' + second.id;
  await env.emit('aimix:notification');
  assert.equal(env.ids.conversation.dataset.profile, second.id);
  assert.equal(env.calls.filter(call => call.url === '/api/bootstrap').length, bootstraps, 'no new bootstrap is needed');
  assert.equal(env.calls.filter(call => call.options.method === 'POST').length, 0);
});

async function currentClaudeUiHarness({ busy = false, questions = [], compactFailure = false } = {}) {
  const dom = mockDocument();
  let serial = 0, heldAnswer = null, heldQuestions = null, heldUsage = null;
  let state = claudeConsoleProfile('pal-cli-lab', { conversationId: codexIds[0], executionStatus: busy ? 'busy' : 'idle' });
  state.capabilities = { ...state.capabilities, write: true, busySend: busy, stop: busy, command: !busy, compact: !busy, usageRead: true, contextRead: true };
  const common = () => ({ instanceId: 'A', profileId: state.id, conversationId: state.conversationId });
  const usage = () => ({ ...common(), source: 'claude-cache', available: true, stale: true, checkedAt: 1793000005000, capturedAt: 1792000000000,
    windows: [{ id: 'week', label: '本周', usedPercent: 25, remainingPercent: 75, resetAt: 1794000000000, resetText: '' }] });
  const context = () => ({ ...common(), source: 'claude-transcript', available: true, checkedAt: 1793000005000, capturedAt: 1793000000000,
    contextTokens: 42000, contextWindow: null, inputTokens: 2000, cacheReadTokens: 40000, cacheCreationTokens: 0, outputTokens: 512,
    usedPercent: null, model: 'claude-test', compactAvailable: state.capabilities.compact, compaction: { count: 0, latestAt: null, preTokens: null } });
  const pending = (body, action, code) => ({ ...state, ...common(), action, requestId: body.requestId, questionRequestId: body.questionRequestId, applied: false,
    control: { ...state.control, state: 'pending', lastAction: { requestId: body.requestId, action, state: 'queued', code } },
    capabilities: { ...state.capabilities, write: false, command: false, compact: false } });
  const answerResponse = body => ({ ...state, ...common(), action: 'answer', requestId: body.requestId, questionRequestId: body.questionRequestId, applied: true,
    control: { ...state.control, state: 'ready', lastAction: { requestId: body.requestId, action: 'answer', state: 'confirmed' } } });
  const env = harness((url, options) => {
    if (url === '/api/bootstrap') return response({ ...bootstrap('A'), profiles: [state] });
    if (url.endsWith('/usage')) return heldUsage ? heldUsage.promise : response(usage());
    if (url.endsWith('/context')) return response(context());
    if (url.endsWith('/questions')) return heldQuestions ? heldQuestions.promise : response({ ...common(), available: true, requests: questions });
    if (options.method === 'GET') return response({ ...state, ...common(), cursor: 0, events: [] });
    const body = JSON.parse(options.body);
    if (url.endsWith('/answer')) return heldAnswer ? heldAnswer.promise : response(answerResponse(body));
    if (url.endsWith('/messages')) { state = pending(body, 'send', 'QUEUED'); return response(state, 202); }
    if (url.endsWith('/command')) {
      assert.equal(body.command, 'compact');
      if (compactFailure) {
        state = { ...state, control: { ...state.control, state: 'ready', lastAction: { requestId: body.requestId, action: 'command', state: 'confirmed', code: 'CONTEXT_COMPACTION_FAILED' } } };
        return response({ ...state, ...common(), requestId: body.requestId, action: 'command', applied: false, acknowledged: true });
      }
      state = pending(body, 'command', 'CONTEXT_COMPACTION_QUEUED'); return response(state, 202);
    }
    assert.fail(url);
  }, { document: dom.document, window: { addEventListener() {} }, sessionStorage: memoryStorage(), localStorage: memoryStorage(),
    crypto: { randomUUID: () => 'new-controls-' + (++serial) }, setTimeout: () => 1, clearTimeout() {} });
  vm.runInContext(appSource, env.context); await flush(); env.streams.at(-1).onopen(); await flush();
  return { ...env, ...dom, usage, answerResponse, state: () => state,
    draft(text) { dom.ids.prompt.value = text; dom.ids.prompt.emit('input'); },
    posts: () => env.calls.filter(call => call.options.method === 'POST'),
    holdAnswer() { return heldAnswer = deferred(); }, holdQuestions() { return heldQuestions = deferred(); }, holdUsage() { return heldUsage = deferred(); },
    patch(patch) { state = { ...state, ...patch }; env.streams.at(-1).dispatch('state', { ...state, ...common(), sourceId: state.id }); },
    async poll() { dom.ids['question-refresh'].emit('click'); await flush(); },
    questionInputs() { const all = []; const walk = node => { all.push(node); for (const child of node.children || []) walk(child); }; walk(dom.ids['question-fields']); return all; }
  };
}
const oneQuestion = (requestId = 'question-one') => ({ requestId, answerable: true, kind: 'claude-ask-user-question', questions: [
  { id: 'q1', header: '选择', question: '先处理哪个部分？', multiSelect: false, allowCustom: true, options: [{ label: '界面', description: '' }, { label: '后端', description: '' }] }
] });

test('Claude busy send keeps the next draft editable while quota remains readable without native commands', async () => {
  const env = await currentClaudeUiHarness({ busy: true });
  assert.equal(env.ids.prompt.disabled, false); assert.equal(env.ids['claude-usage-open'].disabled, false);
  env.draft('保留当前任务，先查原因'); env.ids.prompt.emit('keydown', { key: 'Enter', shiftKey: true }); await flush();
  assert.equal(env.posts().length, 1); assert.ok(env.posts()[0].url.endsWith('/messages'));
  assert.equal(env.ids.prompt.disabled, false); env.draft('下一条尚未发送的草稿');
  env.ids['claude-usage-open'].emit('click'); await flush();
  assert.match(env.ids['claude-usage-status'].textContent, /可能已过期/); assert.match(env.ids['claude-usage-captured'].textContent, /Claude 更新于/);
  assert.match(env.ids['claude-usage-windows'].textContent, /75%剩余/); assert.equal(env.posts().length, 1);
  assert.equal(env.ids.prompt.value, '下一条尚未发送的草稿');
  env.ids['claude-usage-return'].emit('click'); assert.equal(env.ids['claude-usage-dialog'].open, false);
});

test('quota window closes immediately during a slow read and ignores the late result', async () => {
  const env = await currentClaudeUiHarness({ busy: true }), held = env.holdUsage();
  env.ids['claude-usage-open'].emit('click'); await flush();
  env.ids['claude-usage-close'].emit('click'); assert.equal(env.ids['claude-usage-dialog'].open, false);
  held.resolve(response(env.usage())); await flush();
  assert.equal(env.ids['claude-usage-dialog'].open, false); assert.equal(env.posts().length, 0);
});

test('context inspection is read-only while compact sends once and waits for the matching completion', async () => {
  const env = await currentClaudeUiHarness(); env.draft('保留草稿');
  env.ids['claude-context-open'].emit('click'); await flush();
  assert.match(env.ids['claude-context-values'].textContent, /42,000 tokens/);
  assert.match(env.ids['claude-context-values'].textContent, /未提供上下文窗口上限/);
  assert.equal(env.posts().length, 0); assert.equal(env.ids['claude-context-compact'].disabled, false);
  env.ids['claude-context-compact'].emit('click'); env.ids['claude-context-compact'].emit('click'); await flush();
  assert.equal(env.posts().length, 1); const body = JSON.parse(env.posts()[0].options.body);
  assert.deepEqual(body, { command: 'compact', requestId: body.requestId });
  assert.match(env.ids['claude-context-status'].textContent, /等待原 Claude 完成/); assert.equal(env.ids['claude-context-compact'].disabled, true);
  env.patch({ executionStatus: 'idle', control: { ...env.state().control, state: 'ready', lastAction: { action: 'command', requestId: body.requestId, state: 'confirmed', code: 'CONTEXT_COMPACTED' } },
    capabilities: { ...env.state().capabilities, command: true, compact: true, write: true } }); await flush();
  assert.match(env.ids['claude-context-status'].textContent, /上下文已压缩/); assert.equal(env.ids['claude-context-compact'].disabled, false);
  assert.equal(env.ids.prompt.value, '保留草稿'); assert.equal(env.posts().length, 1);
});

test('busy context remains inspectable but cannot send compact', async () => {
  const env = await currentClaudeUiHarness({ busy: true }); env.ids['claude-context-open'].emit('click'); await flush();
  assert.match(env.ids['claude-context-values'].textContent, /42,000/); assert.equal(env.ids['claude-context-compact'].disabled, true);
  env.ids['claude-context-compact'].emit('click'); await flush(); assert.equal(env.posts().length, 0);
});

test('dismissed questions stay dismissed across polls and confirmed answers never reopen from stale snapshots', async () => {
  const env = await currentClaudeUiHarness({ questions: [oneQuestion()] }); await env.poll();
  assert.equal(env.ids['question-panel'].hidden, false);
  env.ids['question-dismiss'].emit('click'); await env.poll(); assert.equal(env.ids['question-panel'].hidden, true); assert.equal(env.ids['question-reopen'].hidden, false);
  env.ids['question-reopen'].emit('click'); await flush(); assert.equal(env.ids['question-panel'].hidden, false);
  const choice = env.questionInputs().find(node => node.type === 'radio'); choice.checked = true;
  env.ids['question-form'].emit('submit'); await flush(); await env.poll();
  assert.equal(env.posts().length, 1); assert.equal(env.ids['question-panel'].hidden, true); assert.equal(env.ids['question-reopen'].hidden, true);
});

test('a question read begun before submission cannot reopen the answered card after its late response', async () => {
  const question = oneQuestion(), env = await currentClaudeUiHarness({ questions: [question] }); await env.poll();
  const held = env.holdQuestions(); env.ids['question-refresh'].emit('click'); await flush();
  const custom = env.questionInputs().find(node => node.autocomplete === 'off'); custom.value = '请先修复两端输入';
  custom.emit('keydown', { key: 'Enter', shiftKey: true }); await flush();
  assert.equal(env.posts().length, 1); assert.equal(env.ids['question-panel'].hidden, true);
  held.resolve(response({ instanceId: 'A', profileId: 'pal-cli-lab', available: true, requests: [question] })); await flush();
  assert.equal(env.ids['question-panel'].hidden, true);
});

test('question custom input is not sent by IME and a later option choice replaces the old custom text', async () => {
  const env = await currentClaudeUiHarness({ questions: [oneQuestion()] }); await env.poll();
  const custom = env.questionInputs().find(node => node.autocomplete === 'off'), choice = env.questionInputs().find(node => node.type === 'radio');
  custom.value = '旧的自定义文字'; custom.emit('compositionstart'); custom.emit('keydown', { key: 'Enter', isComposing: true }); custom.emit('compositionend');
  await flush(); assert.equal(env.posts().length, 0);
  choice.checked = true; choice.emit('change'); assert.equal(custom.value, '');
  env.ids['question-form'].emit('submit'); await flush();
  assert.deepEqual(JSON.parse(env.posts()[0].options.body).answers, { q1: ['界面'] });
});

test('Claude questions that permit multiple options submit each selected value once', async () => {
  const card = oneQuestion(); card.questions[0].multiSelect = true;
  const env = await currentClaudeUiHarness({ questions: [card] }); await env.poll();
  const inputs = env.questionInputs().filter(node => node.type === 'checkbox');
  assert.equal(inputs.length, 2);
  for (const input of inputs) { input.checked = true; input.emit('change'); }
  env.ids['question-form'].emit('submit'); await flush();
  assert.equal(env.posts().length, 1);
  assert.deepEqual(JSON.parse(env.posts()[0].options.body).answers, { q1: ['界面', '后端'] });
});

test('noncancelable mobile input removes only the inserted line break before sending', async () => {
  const env = await currentClaudeUiHarness(); env.draft('手机输入');
  env.ids.prompt.emit('beforeinput', { inputType: 'insertParagraph', cancelable: false });
  env.ids.prompt.value += '\n'; env.ids.prompt.selectionStart = env.ids.prompt.value.length;
  env.ids.prompt.emit('input', { inputType: 'insertParagraph' }); await flush();
  assert.equal(env.posts().length, 1); assert.equal(JSON.parse(env.posts()[0].options.body).text, '手机输入');
});

test('Claude readouts reject stale session identities and never coerce missing values into zero', async () => {
  const profile = claudeConsoleProfile('pal-cli-lab', { conversationId: codexIds[0] });
  const env = harness(url => response(url === '/api/bootstrap' ? { ...bootstrap('A'), profiles: [profile] } : {
    instanceId: 'A', profileId: profile.id, conversationId: codexIds[1], source: 'claude-transcript', available: true, contextTokens: null, contextWindow: null }));
  const client = new env.Client(); await client.bootstrap();
  await assert.rejects(client.claudeContext(profile.id), error => error.code === 'CLAUDE_READOUT_STALE');
  assert.equal(env.calls.some(call => call.options.method === 'POST'), false);
});


test('Claude live usage handles original ISO timestamps, expired windows and its longer read timeout', async () => {
  const profile = claudeConsoleProfile('pal-cli-lab', { conversationId: codexIds[0] }), timeouts = [];
  const env = harness(url => response(url === '/api/bootstrap' ? { ...bootstrap('A'), profiles: [profile] } : {
    instanceId: 'A', profileId: profile.id, conversationId: codexIds[0], source: url.endsWith('/usage') ? 'claude-account' : 'claude-transcript', available: true,
    capturedAt: '2026-10-28T03:00:00.000Z', compaction: { count: 1, latestAt: '2026-10-28T02:00:00.000Z' },
    windows: [{ id: 'expired', label: '5 小时', usedPercent: null, remainingPercent: null, expired: true, resetAt: '2026-10-28T02:00:00.000Z' }] }),
    { setTimeout(fn, ms) { timeouts.push(ms); return 1; }, clearTimeout() {} });
  const client = new env.Client(); await client.bootstrap(); const result = await client.claudeUsage(profile.id);
  assert.equal(result.source, 'claude-account'); assert.equal(result.windows[0].remainingPercent, null); assert.equal(result.windows[0].expired, true);
  assert.equal(result.windows[0].resetAt, Date.parse('2026-10-28T02:00:00.000Z'));
  assert.equal(result.capturedAt, Date.parse('2026-10-28T03:00:00.000Z')); assert.equal(timeouts.at(-1), 20000);
  const context = await client.claudeContext(profile.id); assert.equal(context.compaction.latestAt, Date.parse('2026-10-28T02:00:00.000Z')); assert.equal(timeouts.at(-1), 15000);
});


test('a cancelled or otherwise resolved question closes and unlocks without claiming its answer was submitted', async () => {
  for (const code of ['QUESTION_CANCELLED', 'QUESTION_RESOLVED']) {
    const env = await currentClaudeUiHarness({ questions: [oneQuestion()] }); await env.poll();
    env.draft('原草稿保留');
    const held = env.holdAnswer(), custom = env.questionInputs().find(node => node.autocomplete === 'off');
    custom.value = '本次答案'; env.ids['question-form'].emit('submit'); await flush();
    const body = JSON.parse(env.posts()[0].options.body), settled = env.answerResponse(body);
    held.resolve(response({ ...settled, applied: false, confirmed: false, acknowledged: true, code,
      control: { ...settled.control, lastAction: { ...settled.control.lastAction, code } } }));
    await flush(); await env.poll();
    assert.equal(env.ids['question-panel'].hidden, true); assert.equal(env.ids.send.disabled, false);
    assert.equal(env.ids.prompt.value, '原草稿保留'); assert.match(env.ids.toast.textContent, /原问题已结束/);
    assert.match(env.ids['pal-control-state'].textContent, /原问题已结束/);
    assert.doesNotMatch(env.ids['pal-control-state'].textContent, /收到该输入|回答已提交/);
    assert.equal(env.posts().length, 1);
  }
});


test('a failed compact command releases controls and reports failure without success or automatic retries', async () => {
  for (const compactFailure of [true, false]) {
    const env = await currentClaudeUiHarness({ compactFailure }); env.draft('未发送的原草稿');
    env.ids['claude-context-open'].emit('click'); await flush(); env.ids['claude-context-compact'].emit('click'); await flush();
    const body = JSON.parse(env.posts()[0].options.body);
    if (!compactFailure) {
      assert.match(env.ids['claude-context-status'].textContent, /等待原 Claude 完成/);
      env.patch({ executionStatus: 'idle', control: { ...env.state().control, state: 'ready', lastAction: { action: 'command', requestId: body.requestId, state: 'confirmed', code: 'CONTEXT_COMPACTION_FAILED' } },
        capabilities: { ...env.state().capabilities, command: true, compact: true, write: true } }); await flush();
    }
    assert.match(env.ids['claude-context-status'].textContent, /压缩未完成/);
    assert.match(env.ids['pal-control-state'].textContent, /压缩未完成/);
    assert.doesNotMatch(env.ids['claude-context-status'].textContent + env.ids['pal-control-state'].textContent, /上下文已压缩/);
    assert.equal(env.ids['claude-context-compact'].disabled, false); assert.equal(env.ids.send.disabled, false);
    assert.equal(env.ids.prompt.value, '未发送的原草稿'); assert.equal(env.posts().length, 1);
    env.ids['claude-context-refresh'].emit('click'); await flush(); assert.equal(env.posts().length, 1);
  }
});


const codexQuestion = (suffix = 'a', kind = 'blocking', two = false) => ({ requestId: 'codex-question-' + suffix.repeat(40), kind, answerable: true,
  questions: [{ id: kind === 'async' ? JSON.stringify(['request_user_input_async', 'call-' + suffix, 0]) : 'q-' + suffix,
    header: '处理方向', question: '先处理哪个问题？', multiSelect: false, allowCustom: true,
    options: [{ label: '输入', description: '先处理发送' }, { label: '通知', description: '先处理提醒' }] },
    ...(two ? [{ id: 'detail-' + suffix, header: '补充', question: '还有哪些限制？', multiSelect: false, allowCustom: true, options: [] }] : [])] });
async function codexQuestionUiHarness({ question = codexQuestion(), statePatch = {}, tabStorage = memoryStorage(), threadId = codexIds[0] } = {}) {
  const dom = mockDocument(); let serial = 0;
  let state = codexProfile(threadId, { conversationId: threadId, executionStatus: 'busy', capabilities: { read: true, write: true, steer: true, stop: true, answer: true }, ...statePatch });
  let questions = [question], held = null; const receiptTimers = [];
  const common = () => ({ instanceId: 'A', profileId: state.id, sourceId: state.id });
  const env = harness((url, options) => {
    if (url === '/api/bootstrap') return response({ ...bootstrap('A'), profiles: [state] });
    if (url.endsWith('/questions')) return response({ ...common(), available: true, requests: questions });
    if (options.method === 'GET') return response({ ...state, ...common(), cursor: 0, events: [] });
    assert.ok(url.endsWith('/answer'));
    const body = JSON.parse(options.body);
    const pending = { ...state, ...common(), requestId: body.requestId, questionRequestId: body.questionRequestId, action: 'answer', applied: false,
      control: { ...state.control, state: 'pending', lastAction: { requestId: body.requestId, questionRequestId: body.questionRequestId, action: 'answer', state: 'queued', code: 'CODEX_QUESTION_ANSWER_QUEUED' } },
      capabilities: { ...state.capabilities, write: false, steer: false, answer: false } };
    held = { body, pending, ...deferred() }; return held.promise;
  }, { document: dom.document, window: { addEventListener() {} }, sessionStorage: tabStorage, localStorage: memoryStorage(),
    crypto: { randomUUID: () => 'codex-answer-' + (++serial) }, setTimeout: (callback, ms) => { if (ms === 1500 || ms === 3000) receiptTimers.push(callback); return 1; }, clearTimeout() {} });
  vm.runInContext(appSource, env.context); await flush(); env.streams.at(-1).onopen(); await flush();
  const inputs = () => { const all = []; const walk = node => { all.push(node); for (const child of node.children || []) walk(child); }; walk(dom.ids['question-fields']); return all; };
  return { ...env, ...dom, inputs, current: () => state, held: () => held,
    posts: () => env.calls.filter(call => call.options.method === 'POST'),
    async poll() { dom.ids['question-refresh'].emit('click'); await flush(); },
    async readReceipt(receipt) {
      state = { ...state, control: { ...state.control, state: 'ready', lastAction: receipt } };
      const callback = receiptTimers.shift(); assert.ok(callback); await callback(); await flush();
    },
    setQuestions(value) { questions = value; },
    submit(text = '保留原环境，先修输入') { const custom = inputs().find(node => node.autocomplete === 'off'); custom.value = text; dom.ids['question-form'].emit('submit'); },
    confirm(code = 'CODEX_QUESTION_ANSWERED') {
      const body = held.body;
      state = { ...state, control: { ...state.control, state: 'ready', lastAction: { requestId: body.requestId, questionRequestId: body.questionRequestId, action: 'answer', state: 'confirmed', code } },
        capabilities: { read: true, write: true, steer: true, stop: true, answer: true } };
      env.streams.at(-1).dispatch('state', { ...state, ...common() }); return { ...state, ...common(), requestId: body.requestId, questionRequestId: body.questionRequestId, action: 'answer', applied: code === 'CODEX_QUESTION_ANSWERED', acknowledged: true };
    }
  };
}

test('an incomplete mobile question stays in place and a previous field cannot submit the next page', async () => {
  const q = codexQuestion('a', 'async', true), env = await codexQuestionUiHarness({ question: q }); await env.poll();
  env.ids['question-form'].emit('submit'); assert.match(env.ids['question-status'].textContent, /先回答/);
  assert.match(env.ids['question-fields'].textContent, /第 1 题/);
  const [first, second] = env.inputs().filter(n => n.autocomplete === 'off');
  first.value = '第一项'; first.emit('input'); first.emit('keydown', { key: 'Enter' });
  second.value = '第二项'; second.emit('input');
  first.emit('beforeinput', { inputType: 'insertLineBreak' }); await flush(); assert.equal(env.posts().length, 0);
  env.ids['question-form'].emit('submit'); await flush(); assert.equal(env.posts().length, 1);
  const done = env.confirm(); env.held().resolve(response(done)); await flush();
});

test('an exact read-only receipt unlocks a mobile answer before a delayed POST returns without SSE', async () => {
  const env = await codexQuestionUiHarness(); await env.poll(); env.submit(); await flush();
  const old = env.held(), receipt = { action: 'answer', requestId: old.body.requestId, state: 'confirmed', code: 'CODEX_QUESTION_ANSWERED' };
  await env.readReceipt(receipt);
  assert.equal(env.ids['question-panel'].hidden, true); assert.equal(env.posts().length, 1);
  old.resolve(response(old.pending, 202)); await flush(); assert.equal(env.ids['question-panel'].hidden, true);
});

for (const legacy of [false, true]) test('a recorded no-write answer restores its editable draft before a late HTTP response, legacy=' + legacy, async () => {
  const env = await codexQuestionUiHarness(); await env.poll(); env.submit('保留选定的回答'); await flush();
  const old = env.held(), receipt = { action: legacy ? 'acknowledge' : 'answer', requestId: old.body.requestId,
    state: legacy ? 'confirmed' : 'rejected', code: 'QUESTION_NOT_SUBMITTED' };
  await env.readReceipt(receipt);
  assert.match(env.ids['question-status'].textContent, /未提交/); assert.equal(env.ids['question-submit'].disabled, false);
  assert.equal(env.inputs().find(n => n.autocomplete === 'off').value, '保留选定的回答');
  old.resolve(response(old.pending, 202)); await flush();
  assert.equal(env.ids['question-submit'].disabled, false); assert.equal(env.posts().length, 1);
});

test('mobile shows the same scoped Codex refusal for POST and recovered receipts, and keeps uncertain answers locked', async () => {
  const legacy = '原问题状态已变化或暂不可提交，答案已保留，请刷新问题后再提交。';
  for (const [code, expected] of [
    ['UI_STOP_WINDOW_CHANGED', /输入焦点/], ['UI_ANSWER_CARD_UNAVAILABLE', /尚未加载/], ['QUESTION_CHANGED', /问题内容或步骤已变化/],
    ['UI_ANSWER_DRAFT_CHANGED', /不同的草稿/], ['UI_ANSWER_SUBMIT_DISABLED', /提交按钮尚未启用/],
    ['CREATE_UIA_CALL_FAILED', /CREATE_UIA_CALL_FAILED/], ['PRIVATE_CANARY', /手机草稿已保留/]
  ]) {
    const direct = await codexQuestionUiHarness(); await direct.poll(); direct.submit('保留文字'); await flush();
    direct.held().resolve(response({ error: { code, message: legacy, submitted: false } }, 409)); await flush();
    const message = direct.ids['question-status'].textContent;
    assert.match(message, expected); assert.doesNotMatch(message, /原问题状态已变化或暂不可提交|PRIVATE_CANARY/);
    const recovered = await codexQuestionUiHarness(); await recovered.poll(); recovered.submit('保留文字'); await flush();
    const held = recovered.held();
    await recovered.readReceipt({ requestId: held.body.requestId, action: 'answer', state: 'rejected', code });
    assert.equal(recovered.ids['question-status'].textContent, message);
    assert.equal(recovered.ids['question-submit'].disabled, false);
    assert.equal(recovered.posts().length, 1);
    held.resolve(response(held.pending, 202)); await flush();
  }
  const unknown = await codexQuestionUiHarness(); await unknown.poll(); unknown.submit('保留文字'); await flush();
  unknown.held().resolve(response({ error: { code: 'UI_ANSWER_TIMEOUT', message: legacy } }, 409)); await flush();
  assert.equal(unknown.ids['question-submit'].disabled, true);
  assert.doesNotMatch(unknown.ids['question-status'].textContent, /尚未提交|原问题状态已变化或暂不可提交/);
  assert.equal(unknown.posts().length, 1);
});

test('a reload during answer submission restores the same request ID and checks it without a second POST', async () => {
  const tabStorage = memoryStorage(), first = await codexQuestionUiHarness({ tabStorage }); await first.poll(); first.submit('待核对内容'); await flush();
  const previous = first.held(), next = await codexQuestionUiHarness({ tabStorage }); await next.poll();
  assert.equal(next.ids['question-submit'].disabled, true);
  next.ids['question-form'].emit('submit'); await next.poll(); assert.equal(next.posts().length, 0);
  assert.equal(next.inputs().find(n => n.autocomplete === 'off').value, '待核对内容');
  await next.readReceipt({ requestId: previous.body.requestId, action: 'answer', state: 'confirmed', code: 'CODEX_QUESTION_ANSWERED' });
  assert.equal(next.ids['question-panel'].hidden, true); assert.equal(next.posts().length, 0);
  assert.equal(tabStorage.getItem('aimix:codex-question-draft'), null);
  previous.resolve(response(first.confirm())); await flush();
});

test('Codex matching SSE answer confirmation closes the card immediately and a late queued HTTP cannot relock it', async () => {
  const env = await codexQuestionUiHarness(); await env.poll(); env.submit(); await flush();
  const old = env.held(); env.confirm();
  assert.equal(env.ids['question-panel'].hidden, true, 'matching desktop confirmation closes immediately without waiting for another question poll');
  old.resolve(response(old.pending, 202)); await flush();
  assert.equal(env.ids.send.disabled, false); assert.equal(env.posts().length, 1);
  env.setQuestions([codexQuestion('b', 'async')]); await env.poll();
  assert.equal(env.ids['question-panel'].hidden, false); assert.equal(env.ids['question-submit'].disabled, false);
  env.submit('下一条独立问题'); await flush(); assert.equal(env.posts().length, 2);
  const next = env.held(), done = env.confirm(); next.resolve(response(done)); await flush();
});

test('Codex confirmed SSE answer survives a later failed HTTP response without reopening or locking the next question', async () => {
  const env = await codexQuestionUiHarness({ question: codexQuestion('a', 'async') }); await env.poll(); env.submit(); await flush();
  const old = env.held(); env.confirm();
  old.resolve(response({ error: { code: 'CONTROL_OUTCOME_UNKNOWN', message: '旧请求返回超时', uncertain: true } }, 409)); await flush();
  assert.equal(env.ids['question-panel'].hidden, true); assert.equal(env.ids.send.disabled, false);
  assert.doesNotMatch(env.ids['pal-control-state'].textContent, /结果未知/);
  env.setQuestions([codexQuestion('b')]); await env.poll(); assert.equal(env.ids['question-submit'].disabled, false);
});

test('out of order Codex question reads cannot replace the newer displayed request in the client cache', async () => {
  const first = deferred(), second = deferred(); let reads = 0;
  const profile = codexProfile(codexIds[0]);
  const env = harness((url, options) => {
    if (url === '/api/bootstrap') return response({ ...bootstrap('A'), profiles: [profile] });
    if (url.endsWith('/questions')) return (++reads === 1 ? first : second).promise;
    const body = JSON.parse(options.body); return response({ instanceId: 'A', requestId: body.requestId, questionRequestId: body.questionRequestId, action: 'answer', applied: true });
  });
  const client = new env.Client(); await client.bootstrap(); const a = client.questions(profile.id), b = client.questions(profile.id);
  second.resolve(response({ instanceId: 'A', profileId: profile.id, available: true, requests: [codexQuestion('b')] })); await b;
  first.resolve(response({ instanceId: 'A', profileId: profile.id, available: true, requests: [codexQuestion('a')] })); await a;
  await client.answer(profile.id, { requestId: 'new-answer', questionRequestId: codexQuestion('b').requestId, answers: { 'q-b': ['输入'] } });
  assert.equal(env.calls.filter(call => call.options.method === 'POST').length, 1);
});

test('Codex question disappearance alone does not confirm an answer and QUESTION_RESOLVED settles without claiming success', async () => {
  const env = await codexQuestionUiHarness(); await env.poll(); env.submit(); await flush();
  const old = env.held(); old.resolve(response(old.pending, 202)); await flush();
  env.setQuestions([]); await env.poll(); assert.equal(env.ids.send.disabled, true); assert.doesNotMatch(env.ids.toast.textContent, /回答已提交/);
  env.confirm('QUESTION_RESOLVED'); await flush();
  assert.equal(env.ids.send.disabled, false); assert.match(env.ids['pal-control-state'].textContent, /原问题已结束/);
  assert.doesNotMatch(env.ids['pal-control-state'].textContent, /收到该输入|回答已提交/);
});


test('a different Codex question can be answered before the previous confirmed HTTP finishes without old state or cache deletion', async () => {
  const env = await codexQuestionUiHarness(); await env.poll(); env.submit('第一题'); await flush();
  const old = env.held(); env.confirm(); env.setQuestions([codexQuestion('b', 'async')]); await env.poll();
  assert.equal(env.ids['question-submit'].disabled, false); env.submit('第二题'); await flush();
  const next = env.held(); assert.equal(env.posts().length, 2);
  old.resolve(response(old.pending, 202)); await flush();
  assert.equal(env.ids['question-panel'].hidden, false); assert.equal(env.ids['question-submit'].disabled, true);
  assert.equal(env.inputs().find(node => node.autocomplete === 'off').value, '第二题');
  const done = env.confirm(); next.resolve(response(done)); await flush();
  assert.equal(env.ids['question-panel'].hidden, true); assert.equal(env.ids.send.disabled, false); assert.equal(env.posts().length, 2);
});

test('Codex multi-question inputs survive request list reordering and submit one exact option/custom answer set', async () => {
  const question = codexQuestion('a', 'async', true), env = await codexQuestionUiHarness({ question }); await env.poll();
  const choice = env.inputs().find(node => node.type === 'radio'), custom = env.inputs().filter(node => node.autocomplete === 'off');
  choice.checked = true; custom[1].value = '不修改原账号和网络';
  env.setQuestions([codexQuestion('b'), question]); await env.poll();
  assert.equal(env.inputs().find(node => node.type === 'radio').checked, true);
  assert.equal(env.inputs().filter(node => node.autocomplete === 'off')[1].value, '不修改原账号和网络');
  env.ids['question-form'].emit('submit'); env.ids['question-form'].emit('submit'); await flush();
  assert.equal(env.posts().length, 1); const body = JSON.parse(env.posts()[0].options.body);
  assert.equal(body.questionRequestId, question.requestId);
  assert.deepEqual(body.answers, { [question.questions[0].id]: ['输入'], 'detail-a': ['不修改原账号和网络'] });
  const held = env.held(), done = env.confirm(); held.resolve(response(done)); await flush();
});

test('a Codex answer box keeps Shift+Enter line breaks and submits on Enter', async () => {
  const env = await codexQuestionUiHarness(); await env.poll();
  const custom = env.inputs().find(node => node.autocomplete === 'off');
  custom.value = '第一行'; custom.emit('input', { inputType: 'insertText' });
  custom.emit('keydown', { key: 'Enter', shiftKey: true }); custom.emit('beforeinput', { inputType: 'insertLineBreak' });
  custom.value = '第一行\n'; custom.selectionStart = custom.value.length; custom.emit('input', { inputType: 'insertLineBreak' }); await flush();
  assert.equal(env.posts().length, 0); assert.equal(custom.value, '第一行\n');
  custom.value = '第一行\n第二行'; custom.emit('input', { inputType: 'insertText' });
  custom.emit('keydown', { key: 'Enter' }); await flush();
  assert.equal(env.posts().length, 1);
  assert.deepEqual(Object.values(JSON.parse(env.posts()[0].options.body).answers), [['第一行\n第二行']]);
});

test('Codex mobile pages restore unsubmitted answers after tab reload and clear them only after confirmation', async () => {
  const tabStorage = memoryStorage(), question = codexQuestion('a', 'async', true);
  const first = await codexQuestionUiHarness({ question, tabStorage }); await first.poll();
  const choice = first.inputs().find(node => node.type === 'radio'); choice.checked = true; choice.emit('change');
  assert.equal(first.ids['question-submit'].textContent, '下一题');
  first.ids['question-form'].emit('submit');
  const custom = first.inputs().filter(node => node.autocomplete === 'off')[1]; custom.value = '结果 20'; custom.emit('input');
  assert.equal(first.posts().length, 0);
  const next = await codexQuestionUiHarness({ question, tabStorage }); await next.poll();
  assert.equal(next.ids['question-submit'].textContent, '提交全部回答');
  assert.equal(next.inputs().filter(node => node.autocomplete === 'off')[1].value, '结果 20');
  const back = next.inputs().find(node => node.textContent === '上一题'); back.emit('click');
  assert.equal(next.inputs().find(node => node.type === 'radio').checked, true);
  next.ids['question-form'].emit('submit'); assert.equal(next.posts().length, 0);
  next.ids['question-form'].emit('submit'); await flush();
  const { body } = next.held(); assert.deepEqual(body.answers, { [question.questions[0].id]: ['输入'], 'detail-a': ['结果 20'] });
  const held = next.held(), done = next.confirm(); held.resolve(response(done)); await flush();
  assert.equal(tabStorage.getItem('aimix:codex-question-draft'), null);
});

test('a retired async card preserves the draft and sends a chat followup only after the new explicit button click', async () => {
  const card = codexQuestion('d', 'async'), env = await codexQuestionUiHarness({ question: card }); await env.poll();
  let custom = env.inputs().find(node => node.autocomplete === 'off');
  custom.value = '填写的测试回答'; custom.emit('input');
  env.setQuestions([{ ...card, delivery: 'followup' }]); await env.poll();
  custom = env.inputs().find(node => node.autocomplete === 'off'); assert.equal(custom.value, '填写的测试回答');
  assert.match(env.ids['question-status'].textContent, /普通聊天消息/);
  assert.equal(env.ids['question-submit'].textContent, '发送补答到对话');
  custom.emit('keydown', { key: 'Enter' }); env.ids['question-form'].emit('submit'); await flush();
  assert.equal(env.posts().length, 0);
  env.ids['question-submit'].emit('click'); await flush();
  assert.equal(env.posts().length, 1); assert.equal(env.held().body.delivery, 'followup');
  const held = env.held(), done = env.confirm('QUESTION_FOLLOWUP_DELIVERED'); held.resolve(response(done)); await flush();
  assert.equal(env.ids['question-panel'].hidden, true); assert.match(env.ids.toast.textContent, /补答已作为聊天消息送达/);
});

test('a second async call extends the same mobile wizard and keeps each original question and draft', async () => {
  const first = { ...codexQuestion('a', 'async'), turnId: codexIds[1] }, more = codexQuestion('b', 'async');
  const added = { ...more.questions[0], question: '第二次调用的问题', options: [] };
  const group = { ...first, requestId: 'codex-question-' + 'f'.repeat(40), questions: [first.questions[0], added] };
  const env = await codexQuestionUiHarness({ question:first }); await env.poll();
  const selected = env.inputs().find(i => i.type === 'radio'); selected.checked = true; selected.emit('change');
  env.setQuestions([group]); await env.poll();
  assert.equal(env.inputs().find(i => i.type === 'radio').checked, true);
  assert.match(env.ids['question-fields'].textContent, /第 1 题，共 2 题/);
  env.ids['question-form'].emit('submit');
  const typed = env.inputs().filter(i => i.autocomplete === 'off')[1]; typed.value = '补充答案'; typed.emit('input');
  env.ids['question-form'].emit('submit'); await flush();
  const held = env.held(); assert.equal(held.body.questionRequestId, group.requestId);
  assert.deepEqual(held.body.answers, { [first.questions[0].id]: ['输入'], [added.id]: ['补充答案'] });
  assert.equal(env.posts().length, 1); held.resolve(response(env.confirm())); await flush();
});

test('editing another chat preserves the first idle card and a changing question set restores only the same question', async () => {
  const tabStorage = memoryStorage(), initial = { ...codexQuestion('a','async',true), delivery:'followup', turnId:codexIds[2] };
  const first = await codexQuestionUiHarness({question:initial,tabStorage}); await first.poll();
  const selection=first.inputs().find(node=>node.type==='radio'); selection.checked=true;selection.emit('change');
  first.ids['question-form'].emit('submit');
  const custom = first.inputs().filter(node=>node.autocomplete==='off')[1];custom.value='原题的补答';custom.emit('input');
  const other = await codexQuestionUiHarness({question:initial,tabStorage,threadId:codexIds[1]}); await other.poll();
  assert.ok(!other.inputs().find(node=>node.type==='radio').checked);
  const different=other.inputs().find(node=>node.autocomplete==='off');different.value='另一个聊天';different.emit('input');
  const back = await codexQuestionUiHarness({question:initial,tabStorage}); await back.poll();
  assert.equal(back.ids['question-submit'].textContent,'发送补答到对话');
  assert.equal(back.inputs().find(node=>node.type==='radio').checked,true);
  assert.equal(back.inputs().filter(node=>node.autocomplete==='off')[1].value,'原题的补答');
  const added={...initial.questions[1], id:'fresh',question:'新出现的问题'};
  back.setQuestions([{...initial, questions:[added, initial.questions[1]]}]);await back.poll();
  const typed = ()=>back.inputs().filter(node=>node.autocomplete==='off').map(node=>node.value || '');
  assert.deepEqual(typed(),['','原题的补答']);
  back.setQuestions([{...initial, questions:[{...initial.questions[1],question:'编号相同，但问的是另一个问题'}]}]);await back.poll();
  assert.deepEqual(typed(),['']);assert.equal(back.posts().length,0);
});

test('Codex async wizards accept 64 questions and continue to bound blocking cards and the total answer size', async () => {
  const profile = codexProfile(codexIds[0]), sample = codexQuestion('a', 'async');
  const questions = Array.from({ length: 65 }, (_, index) => ({ ...sample.questions[0],
    id: JSON.stringify(['request_user_input_async', 'call-' + Math.floor(index / 8), index % 8]) }));
  const card = { ...sample, questions:questions.slice(0,64), delivery:'followup' };
  const env = harness(url => response(url === '/api/bootstrap' ? { ...bootstrap('A'), profiles:[profile] } :
    { instanceId:'A',profileId:profile.id,available:true,requests:[card,{...card,questions},{...card,kind:'blocking'}] }));
  const client = new env.Client(); await client.bootstrap(); const ready = await client.questions(profile.id);
  assert.equal(ready.requests.length,1); assert.equal(ready.requests[0].questions.length,64);
  const answers=Object.fromEntries(card.questions.map(q=>[q.id,['a'.repeat(500)]]));
  await assert.rejects(client.answer(profile.id,{requestId:'oversized',questionRequestId:card.requestId,delivery:'followup',answers}),/过长/);
  assert.equal(env.calls.some(call=>call.options.method==='POST'),false);
});

test('the client rejects an answer delivery method that differs from the last question read', async () => {
  const profile = codexProfile(codexIds[0]), card = codexQuestion('e', 'async');
  let followup = false;
  const env = harness(url => response(url === '/api/bootstrap' ? { ...bootstrap('A'), profiles: [profile] } :
    { instanceId: 'A', profileId: profile.id, available: true, requests: [followup ? { ...card, delivery: 'followup' } : card] }));
  const client = new env.Client(); await client.bootstrap(); await client.questions(profile.id);
  const body = { requestId: 'method-check', questionRequestId: card.requestId, answers: { [card.questions[0].id]: ['输入'] } };
  await assert.rejects(client.answer(profile.id, { ...body, delivery: 'followup' }), /提交方式/);
  followup = true; await client.questions(profile.id);
  await assert.rejects(client.answer(profile.id, body), /提交方式/);
  assert.equal(env.calls.some(call => call.options.method === 'POST'), false);
});

test('Codex questions remain readable without a write connection and secret input never enters tab storage', async () => {
  const tabStorage = memoryStorage(), question = codexQuestion('a', 'async', true);
  question.questions[0].multiSelect = true; question.questions[1].isSecret = true;
  const env = await codexQuestionUiHarness({ question, tabStorage, statePatch: {
    control: { kind: 'codex-desktop', mode: 'direct', available: false, state: 'error' },
    capabilities: { read: true, write: false, answer: false }
  } }); await env.poll();
  assert.equal(env.ids['question-panel'].hidden, false);
  assert.equal(env.inputs().some(node => node.type === 'checkbox'), false);
  env.ids['question-form'].emit('submit'); assert.equal(env.ids['question-submit'].disabled, true);
  const secret = env.inputs().find(node => node.type === 'password'); secret.value = 'private-answer'; secret.emit('input');
  assert.doesNotMatch(tabStorage.getItem('aimix:codex-question-draft'), /private-answer/);
  env.ids['question-form'].emit('submit'); await flush(); assert.equal(env.posts().length, 0);
});

test('a definite Codex no-write rejection preserves the filled answer and permits an explicit new submission', async () => {
  const env = await codexQuestionUiHarness(); await env.poll(); env.submit('保留我的回答'); await flush();
  env.held().resolve(response({ error: { code: 'QUESTION_NOT_SUBMITTED', message: '原问题尚未提交，请核对后重试。', uncertain: false } }, 409));
  await flush(); await env.poll();
  assert.equal(env.ids['question-panel'].hidden, false); assert.equal(env.ids['question-submit'].disabled, false);
  assert.equal(env.inputs().find(node => node.autocomplete === 'off').value, '保留我的回答');
  assert.match(env.ids['question-status'].textContent, /尚未提交/); assert.equal(env.posts().length, 1);
  env.ids['question-form'].emit('submit'); await flush(); assert.equal(env.posts().length, 2);
  assert.notEqual(JSON.parse(env.posts()[0].options.body).requestId, JSON.parse(env.posts()[1].options.body).requestId);
  const held = env.held(), done = env.confirm(); held.resolve(response(done)); await flush();
});


test('Codex creation previews the desktop selection and shows only verified actual turn permissions after creation', async () => {
  const env = await codexUiHarness({ creationPermission: codexPermissionFixture('full-access', 'codex-desktop-selection'), actualPermission: codexPermissionFixture('full-access') });
  await env.select(codexIds[0]); await env.directory();
  assert.match(env.ids['codex-create-permission'].textContent, /原桌面新会话设置：Full Access/);
  assert.match(env.ids['pal-control-state'].textContent, /最近回合权限：未确认/);
  assert.doesNotMatch(env.ids['pal-control-state'].textContent, /Full Access/);
  env.ids['codex-create-prompt'].value = '按原选择创建'; env.ids['codex-create-form'].emit('submit'); await flush(); env.live();
  const create = env.postCalls().find(call => call.url.endsWith('/create'));
  assert.deepEqual(Object.keys(JSON.parse(create.options.body)).sort(), ['prompt', 'requestId']);
  assert.equal(env.ids['codex-create-prompt'].value, ''); assert.match(env.ids['pal-control-state'].textContent, /最近回合权限：Full Access/);
  assert.match(env.ids.toast.textContent, /Full Access/);
  const state = env.states.get(codexIds[1]);
  env.streams.at(-1).dispatch('state', { ...state, instanceId: 'A', sourceId: state.id, control: { ...state.control, permission: codexPermissionFixture('read-only') } });
  assert.match(env.ids['pal-control-state'].textContent, /最近回合权限：只读/); assert.doesNotMatch(env.ids['pal-control-state'].textContent, /Full Access/);
});

test('unknown or unverified desktop creation permission disables new conversations without defaulting to Full Access', async () => {
  for (const creationPermission of [null, codexPermissionFixture('full-access', 'codex-desktop-selection', { verified: false, label: 'Full Access' }),
    codexPermissionFixture('unknown', 'codex-desktop-selection', { label: 'Full Access' }), codexPermissionFixture('full-access', 'wrong-source')]) {
    const env = await codexUiHarness({ creationPermission }); await env.directory();
    assert.equal(env.ids['codex-create-submit'].disabled, true); assert.match(env.ids['codex-create-permission'].textContent, /尚未确认/);
    assert.doesNotMatch(env.ids['codex-create-permission'].textContent, /Full Access/);
    env.ids['codex-create-prompt'].value = '保留未提交首条'; env.ids['codex-create-form'].emit('submit'); await flush();
    assert.equal(env.postCalls().filter(call => call.url.endsWith('/create')).length, 0); assert.equal(env.ids['codex-create-prompt'].value, '保留未提交首条');
  }
});

test('a mismatched actual Codex permission preserves the first-message draft and cannot be reported as inherited Full Access', async () => {
  const env = await codexUiHarness({ creationPermission: codexPermissionFixture('full-access', 'codex-desktop-selection'),
    actualPermission: codexPermissionFixture('default', 'codex-turn-context', { label: 'Full Access' }) });
  await env.select(codexIds[0]); await env.directory();
  env.ids['codex-create-prompt'].value = '保留这个首条草稿'; env.ids['codex-create-form'].emit('submit'); await flush();
  assert.equal(env.ids['codex-create-prompt'].value, '保留这个首条草稿'); assert.equal(env.ids['codex-create-submit'].disabled, true);
  assert.match(env.ids['codex-directory-status'].textContent, /实际权限为“默认权限”.*不一致/);
  assert.doesNotMatch(env.ids['pal-control-state'].textContent, /最近回合权限：Full Access/);
  env.ids['codex-catalog-refresh'].emit('click'); await flush(); env.ids['codex-create-form'].emit('submit'); await flush();
  assert.equal(env.postCalls().filter(call => call.url.endsWith('/create')).length, 1, 'permission mismatch must never auto-create another conversation');
});

test('a desktop selection is not accepted as proof of the created conversation actual permissions', async () => {
  for (const actualPermission of [null, codexPermissionFixture('full-access', 'codex-desktop-selection'),
    codexPermissionFixture('full-access', 'codex-turn-context', { verified: false })]) {
    const env = await codexUiHarness({ creationPermission: codexPermissionFixture('full-access', 'codex-desktop-selection'), actualPermission });
    await env.directory(); env.ids['codex-create-prompt'].value = '实际权限待确认'; env.ids['codex-create-form'].emit('submit'); await flush();
    assert.match(env.ids['codex-directory-status'].textContent, /实际权限尚未确认/);
    assert.equal(env.ids['codex-create-prompt'].value, '实际权限待确认'); assert.equal(env.ids['codex-create-submit'].disabled, true);
    assert.equal(env.postCalls().filter(call => call.url.endsWith('/create')).length, 1);
  }
});


test('Codex creation, stop and answer receive their desktop timeouts only on the exact POST routes', async () => {
  const timeouts = [];
  const env = harness(url => response(url === '/api/bootstrap' ? bootstrap('A') : { ok: true }),
    { setTimeout(fn, ms) { timeouts.push(ms); return 1; }, clearTimeout() {} });
  const client = new env.Client(); await client.bootstrap();
  for (const [path, method, expected] of [
    ['/api/codex/conversations/create', 'POST', 60000],
    ['/api/codex/conversations/create', 'GET', 15000],
    ['/api/profiles/codex-' + codexIds[0] + '/stop', 'POST', 105000],
    ['/api/profiles/codex-' + codexIds[0] + '/answer', 'POST', 150000],
    ['/api/profiles/codex-' + codexIds[0] + '/answer', 'GET', 40000],
    ['/api/profiles/lab-codex/answer', 'POST', 40000],
    ['/api/profiles/codex-' + codexIds[0] + '/stop', 'GET', 15000],
    ['/api/profiles/codex-' + codexIds[0] + '/messages', 'POST', 15000],
    ['/api/profiles/lab-codex/stop', 'POST', 15000],
    ['/api/profiles/pal-cli-lab/stop', 'POST', 15000],
    ['/api/profiles/lab-codex/messages', 'POST', 15000],
    ['/api/profiles/pal-cli-lab/answer', 'POST', 75000],
    ['/api/profiles/pal-cli-lab/answer', 'GET', 40000],
    ['/api/profiles/pal-cli-lab/usage', 'GET', 20000]
  ]) {
    await client.request(path, { method, ...(method === 'POST' ? { body: {} } : {}) });
    assert.equal(timeouts.at(-1), expected, method + ' ' + path);
  }
});

const desktopClientId = 'claude-desktop--' + 'c'.repeat(24);
const desktopClientProfile = (extra = {}) => ({ id: desktopClientId, windowId: 'c'.repeat(24), label: 'Claude 客户端 · 项目接手', provider: 'claude', kind: 'real',
  source: 'claude-desktop-code', client: 'claude-desktop', accountProfileId: 'claude-desktop', status: 'read-only', executionStatus: 'busy',
  conversationId: '55555555-5555-4555-8555-555555555555', projectName: 'sample', projectPath: 'C:\Users\Synthetic\Desktop\sample', sessionName: '项目接手',
  window: { id: 'c'.repeat(24), running: true }, capabilities: { read: true, write: false, stop: false }, control: { available: false, kind: 'claude-desktop', mode: 'read-only' }, ...extra });

test('retired Claude desktop client profiles never form a sidebar group or fetch history', async () => {
  const pal = { id: 'pal-cli-lab', label: 'Claude Pal', provider: 'claude', kind: 'real', status: 'unbound', source: 'configured-local-cli', capabilities: { read: false, write: false, stop: false }, preset: { configured: true, state: 'waiting' } };
  const env = await productionWorkspaceHarness({ claudeProfiles: [pal, claudeConsoleProfile('pal-cli-lab'), desktopClientProfile()] });
  assert.deepEqual(env.groups().map(group => group.dataset.account), ['codex', 'pal-cli-lab']);
  assert.equal(env.items('claude-desktop').length, 0);
  assert.notEqual(env.ids.conversation.dataset.profile, desktopClientId);
  assert.equal(env.calls.some(call => call.url.includes(desktopClientId)), false);
  await env.tick(15000);
  assert.equal(env.items('claude-desktop').length, 0);
  assert.equal(env.calls.some(call => call.url.includes(desktopClientId)), false);
  await env.emit('pagehide');
});

test('old desktop discovery cannot reactivate its client transport, even with read-only or forged write capabilities', async () => {
  const env = harness(url => response(url === '/api/bootstrap' ? { ...bootstrap('D'), claudeDesktop: { enabled: true, state: 'ready', errorCode: null, sessions: 1, pending: 0 },
    profiles: [desktopClientProfile(), desktopClientProfile({ id: 'claude-desktop--' + 'd'.repeat(24), windowId: 'd'.repeat(24), source: 'explicit-local-transcript' })] } : {}));
  const client = new env.Client(); await client.bootstrap();
  assert.equal(client.claudeDesktop, null); assert.equal(client.profiles.length, 0);
  const count = env.calls.length;
  for (const action of ['events', 'stream', 'messages', 'stop', 'acknowledge', 'screen', 'usage', 'context', 'resume']) {
    assert.throws(() => client.profilePath(desktopClientId, action), { code: 'RETIRED_PROFILE' });
  }
  await assert.rejects(client.history(desktopClientId, 0), { code: 'RETIRED_PROFILE' });
  assert.equal(env.calls.length, count);
  for (const extra of [{}, { capabilities: { read: true, write: true, stop: false } }, { control: { available: true, kind: 'claude-desktop', mode: 'direct' } }]) {
    assert.equal(env.context.AImixBridge.claudeDesktopSource(desktopClientProfile(extra)), false);
    assert.equal(env.context.AImixBridge.isClaudeDesktopProfile(desktopClientProfile(extra)), false);
  }
});

// A question that Claude Code 2.1.322 shows only in its terminal: the card is
// read from the screen, answered one step at a time and ends with the review.
async function claudeScreenQuestionUiHarness() {
  const dom = mockDocument(); let serial = 0;
  const id = 'pal-cli-lab', posts = [], steps = [];
  const waitingControl = question => ({ available: true, kind: 'claude-console', mode: 'direct', state: 'ready', waiting: { reason: 'input needed', question, since: 5 } });
  let state = claudeConsoleProfile(id, { executionStatus: 'waiting', control: waitingControl(true),
    capabilities: { read: true, write: false, stop: false, screen: true, questions: true, answer: true, command: false, connect: false, disconnect: false, renew: false } });
  let questions = [];
  const common = () => ({ instanceId: 'A', profileId: id, sourceId: id });
  const env = harness((url, options) => {
    if (url === '/api/bootstrap') return response({ ...bootstrap('A'), profiles: [state] });
    if (url.endsWith('/questions')) return response({ ...common(), available: true, requests: questions, ...(state.control.waiting ? { waiting: state.control.waiting } : {}) });
    if (options.method === 'GET') return response({ ...state, ...common(), cursor: 0, events: [] });
    assert.ok(url.endsWith('/answer'));
    const body = JSON.parse(options.body), step = steps.shift(); posts.push(body); questions = step.questions;
    state = { ...state, ...(step.state || {}), control: { ...(step.state?.control || state.control), lastAction: { requestId: body.requestId, action: 'answer', state: 'confirmed', code: step.code } } };
    return response({ ...state, ...common(), requestId: body.requestId, questionRequestId: body.questionRequestId, action: 'answer', applied: true, confirmed: true, acknowledged: true, code: step.code });
  }, { document: dom.document, window: { addEventListener() {} }, sessionStorage: memoryStorage(), localStorage: memoryStorage(),
    crypto: { randomUUID: () => 'claude-answer-' + (++serial) }, setTimeout: () => 1, clearTimeout() {} });
  vm.runInContext(appSource, env.context); await flush(); env.streams.at(-1).onopen(); await flush();
  const nodes = () => { const all = []; const walk = node => { all.push(node); for (const child of node.children || []) walk(child); }; walk(dom.ids['question-fields']); return all; };
  return { ...env, ...dom, posts, steps, nodes, waitingControl,
    setQuestions(value) { questions = value; },
    async poll() { dom.ids['question-refresh'].emit('click'); await flush(); },
    async push(patch) { state = { ...state, ...patch }; env.streams.at(-1).dispatch('state', { ...state, ...common() }); await flush(); },
    async submit() { dom.ids['question-form'].emit('submit'); await flush(); await flush(); } };
}
const screenStep = (serial, question, options, extra = {}) => ({ requestId: 'screen-' + serial + '-' + String(serial).repeat(24), kind: 'claude', source: 'screen', phase: 'question', answerable: true,
  questions: [{ id: 'question-0', header: '', question, options, multiSelect: false, allowCustom: true, isSecret: false }], ...extra });

test('Claude terminal question is shown step by step, its review confirms once, and the task then continues', async () => {
  const env = await claudeScreenQuestionUiHarness();
  const first = screenStep(1, 'Which color should the fixture use?', [{ label: 'Red', description: 'First color' }, { label: 'Green', description: 'Second color' }], { progress: { total: 2, answered: 0 } });
  env.setQuestions([first]); await env.poll();
  assert.equal(env.ids['question-panel'].hidden, false); assert.equal(env.ids['question-submit'].disabled, false);
  assert.equal(env.ids['question-submit'].textContent, '提交并继续');
  assert.match(env.ids['question-fields'].textContent, /Which color should the fixture use\?/);
  assert.match(env.ids['question-fields'].textContent, /逐题回答：共 2 题，已答 0 题/);
  assert.match(env.ids['question-fields'].textContent, /Second color/);
  assert.match(env.ids['pal-control-state'].textContent, /正在向你提问/); assert.match(env.ids['task-state'].textContent, /等待你处理/);
  assert.equal(env.ids.send.disabled, true);

  const review = { requestId: 'screen-2-' + '2'.repeat(24), kind: 'claude', source: 'screen', phase: 'review', answerable: true, progress: { total: 2, answered: 2 },
    review: [{ question: 'Which color should the fixture use?', answer: 'Green' }, { question: 'Which fixture features?', answer: 'One, <b>custom</b>' }],
    questions: [{ id: 'question-0', header: '核对回答', question: '请核对原 Claude 终端中已选的回答，确认后提交。', options: [{ label: '提交回答', description: '' }], multiSelect: false, allowCustom: false, isSecret: false }] };
  env.steps.push({ code: 'QUESTION_STEP_ANSWERED', questions: [review] });
  env.nodes().find(node => node.type === 'radio' && node.value === 'Green').checked = true;
  await env.submit();
  assert.deepEqual(env.posts[0].answers, { 'question-0': ['Green'] }); assert.equal(env.posts[0].questionRequestId, first.requestId);
  assert.match(env.ids.toast.textContent, /这一步已提交，请继续回答下一项/);
  assert.equal(env.ids['question-panel'].hidden, false); assert.equal(env.ids['question-submit'].textContent, '确认提交全部回答');
  assert.match(env.ids['question-fields'].textContent, /→ Green/); assert.match(env.ids['question-fields'].textContent, /→ One, <b>custom<\/b>/);
  const confirm = env.nodes().find(node => node.type === 'radio' && node.value === '提交回答');
  assert.equal(confirm.checked, true); assert.equal(confirm.parent.hidden, true);
  assert.equal(env.nodes().some(node => node.autocomplete === 'off'), false);

  env.steps.push({ code: 'QUESTION_ANSWER_CONFIRMED', questions: [], state: { executionStatus: 'busy', control: { available: true, kind: 'claude-console', mode: 'direct', state: 'ready' },
    capabilities: { read: true, write: true, busySend: true, stop: true, screen: true, questions: true, answer: false } } });
  await env.submit();
  assert.deepEqual(env.posts[1].answers, { 'question-0': ['提交回答'] }); assert.equal(env.posts[1].questionRequestId, review.requestId);
  assert.equal(env.posts.length, 2); assert.equal(env.ids['question-panel'].hidden, true);
  assert.match(env.ids.toast.textContent, /回答已提交，原任务继续/);
});

test('Claude waiting on a prompt AImix cannot read says so instead of looking idle or unknown', async () => {
  const env = await claudeScreenQuestionUiHarness();
  await env.push({ control: env.waitingControl(false) });
  assert.equal(env.ids['question-panel'].hidden, true);
  assert.match(env.ids['pal-control-state'].textContent, /等待你在电脑终端里处理/);
  assert.match(env.ids['task-state'].textContent, /等待你处理/); assert.doesNotMatch(env.ids['task-state'].textContent, /来源状态待确认/);
  // The card appears as soon as the stream reports a readable question.
  env.setQuestions([screenStep(3, 'Which plan?', [{ label: 'Plan A', description: '' }, { label: 'Plan B', description: '' }])]);
  await env.push({ control: env.waitingControl(true) });
  assert.equal(env.ids['question-panel'].hidden, false); assert.equal(env.ids['question-submit'].textContent, '提交回答');
  assert.match(env.ids['pal-control-state'].textContent, /正在向你提问/);
  assert.equal(env.posts.length, 0);
});

test('the last Claude phone step explicitly submits all verified answers with a single request', async () => {
  const env = await claudeScreenQuestionUiHarness();
  const final = screenStep(2, 'Choose a size', [{ label: 'Large' }], { progress: { total: 2, answered: 1 }, finishOnReview: true });
  env.setQuestions([final]); await env.poll();
  assert.equal(env.ids['question-submit'].textContent, '提交全部回答');
  env.steps.push({ code: 'QUESTION_ANSWER_CONFIRMED', questions: [], state: { executionStatus: 'busy',
    control: { available: true, kind: 'claude-console', mode: 'direct', state: 'ready' } } });
  env.nodes().find(node => node.type === 'radio' && node.value === 'Large').checked = true;
  await env.submit();
  assert.equal(env.posts.length, 1);
  assert.equal(env.posts[0].questionRequestId, final.requestId);
  assert.equal(env.ids['question-panel'].hidden, true);
  assert.match(env.ids.toast.textContent, /回答已提交，原任务继续/);
});

test('client keeps only bounded terminal-question fields', async () => {
  const profile = claudeConsoleProfile('pal-cli-lab', { executionStatus: 'waiting' });
  const raw = { ...screenStep(4, 'Which plan?', [{ label: 'Plan A', description: 'x' }]), progress: { total: 2, answered: 1, secret: 'no' }, secret: 'no',
    review: [{ question: 'Q', answer: 'A', secret: 'no' }, { question: 7, answer: 'dropped' }] };
  const env = harness(url => url === '/api/bootstrap' ? response({ ...bootstrap('A'), profiles: [profile] }) :
    response({ instanceId: 'A', profileId: profile.id, available: true, requests: [raw, { ...raw, requestId: 'screen-5-' + '5'.repeat(24), progress: { total: 99, answered: 1 }, phase: 'other', source: 'elsewhere' }],
      waiting: { reason: 'input needed', question: true, since: 5, secret: 'no' } }));
  const client = new env.Client(); await client.bootstrap();
  const result = await client.questions(profile.id);
  assert.equal(JSON.stringify(result).includes('secret'), false);
  // Values come from the page's own realm: compare them as data.
  const data = value => JSON.parse(JSON.stringify(value));
  assert.deepEqual(data(result.requests[0].progress), { total: 2, answered: 1 }); assert.equal(result.requests[0].source, 'screen'); assert.equal(result.requests[0].phase, 'question');
  assert.deepEqual(data(result.requests[0].review), [{ question: 'Q', answer: 'A' }]);
  assert.equal(result.requests[1].progress, null); assert.equal(result.requests[1].source, ''); assert.equal(result.requests[1].phase, 'question');
  assert.deepEqual(data(result.waiting), { question: true, reason: 'input needed' });
});
