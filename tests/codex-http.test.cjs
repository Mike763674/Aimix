'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { createBridgeServer } = require('../bridge/server.cjs');
const { BridgeError } = require('../bridge/errors.cjs');

const THREAD = '11111111-1111-4111-8111-111111111111';
const PROFILE = 'codex-' + THREAD;

async function fixture(t, configured = true) {
  const parent = path.resolve(__dirname, '..', '.aimix-lab');
  await fs.mkdir(parent, { recursive: true });
  const directory = await fs.mkdtemp(path.join(parent, 'codex-http-'));
  const calls = [];
  const session = new EventEmitter();
  Object.assign(session, {
    info: () => ({ id: PROFILE, threadId: THREAD, source: 'codex-desktop-ipc', provider: 'codex', kind: 'real', status: 'read-only', executionStatus: 'idle', capabilities: { read: true, write: true, stop: false }, control: { available: true, kind: 'codex-desktop', mode: 'direct', state: 'ready' } }),
    async pump() {},
    readEvents: () => ({ events: [], cursor: 0, status: 'read-only', capabilities: { read: true, write: true }, executionStatus: 'idle' }),
    async send(text, requestId, options) { calls.push({ action: 'send', text, requestId, ...options }); return this.info(); },
    async stop(input) { calls.push({ action: 'stop', input }); return this.info(); },
    async acknowledge(input) { calls.push({ action: 'acknowledge', input }); return this.info(); },
    async connect(input) { calls.push({ action: 'connect', input }); return this.info(); },
    async renew(input) { calls.push({ action: 'renew', input }); return this.info(); },
    async disconnect(input) { calls.push({ action: 'disconnect', input }); return this.info(); }
  });
  const manager = {
    sessions: new Map(), async initialize() {}, async close() {},
    get(id) { return this.sessions.get(id); }, infoProfiles() { return [...this.sessions.values()].map(s => s.info()); },
    async catalog() { return { available: true, canCreate: true, conversations: [{ id: THREAD, title: 'Synthetic' }], projects: [] }; },
    async historyCatalogPage(cursor) { calls.push({ action: 'historyPage', cursor }); return { conversations: [{ id: THREAD }], nextCursor: cursor ? null : 'page|2' }; },
    async select(id) { if (id !== THREAD) throw new BridgeError('UNKNOWN_CONVERSATION', '不在目录中的对话。', 404); calls.push({ action: 'select', id }); this.sessions.set(PROFILE, session); return session; },
    async create(input) { calls.push({ action: 'create', input }); this.sessions.set(PROFILE, session); return { session, threadId: THREAD }; }
  };
  const app = createBridgeServer({ directory, codexConfig: configured ? { enabled: true } : null, createCodexManager: () => manager });
  const origin = await app.listen(0);
  const bootstrap = await (await fetch(origin + '/api/bootstrap')).json();
  async function api(route, body, override = {}) {
    const response = await fetch(origin + route, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { 'Content-Type': 'application/json', 'X-AImix-CSRF': bootstrap.csrfToken, ...override },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
    return { status: response.status, body: await response.json() };
  }
  t.after(async () => {
    await app.close();
    const resolved = await fs.realpath(directory);
    assert.equal(path.dirname(resolved), await fs.realpath(parent));
    assert.match(path.basename(resolved), /^codex-http-/);
    await fs.rm(resolved, { recursive: true, force: true });
  });
  return { api, calls, manager, session, bootstrap };
}

test('a conversation request during a Codex reconnect is served by the replacement manager, not the closed one', async t => {
  const parent = path.resolve(__dirname, '..', '.aimix-lab');
  await fs.mkdir(parent, { recursive: true });
  const directory = await fs.mkdtemp(path.join(parent, 'codex-http-'));
  const calls = [];
  const conversation = label => {
    const session = new EventEmitter();
    return Object.assign(session, {
      info: () => ({ id: PROFILE, threadId: THREAD, source: 'codex-desktop-ipc', provider: 'codex', kind: 'real', status: 'read-only', executionStatus: 'idle',
        capabilities: { read: true, write: true, stop: false }, control: { available: true, kind: 'codex-desktop', mode: 'direct', state: 'ready' } }),
      async pump() {},
      readEvents: () => ({ events: [{ seq: 1, sourceId: PROFILE, role: 'assistant', type: 'message', text: label }], cursor: 1, status: 'read-only', executionStatus: 'idle' }),
      async send(text, requestId) {
        if (label === 'old') throw new BridgeError('CONTROL_CLOSED', 'Codex 连接正在关闭。', 409);
        calls.push({ label, text, requestId }); return this.info();
      }
    });
  };
  const managerFor = label => { const session = conversation(label); return { sessions: new Map([[PROFILE, session]]), async initialize() {}, async close() {},
    get(id) { return this.sessions.get(id); }, infoProfiles() { return [...this.sessions.values()].map(item => item.info()); } }; };
  let install, gate = null;
  const app = createBridgeServer({ directory, codexConfig: { enabled: true }, createCodexManager: () => managerFor('old'),
    createCodexReconnectManager: options => { install = options.setManager;
      return { refresh: async () => {}, close: async () => {}, info: () => ({ state: 'binding' }), settled: () => gate?.promise }; } });
  const origin = await app.listen(0);
  t.after(async () => { await app.close(); await fs.rm(await fs.realpath(directory), { recursive: true, force: true }); });
  const { csrfToken } = await (await fetch(origin + '/api/bootstrap')).json();
  const post = (route, body) => fetch(origin + route, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-AImix-CSRF': csrfToken }, body: JSON.stringify(body) });
  // The swap starts: the old manager is closed, its replacement not yet installed.
  let release; gate = { promise: new Promise(resolve => { release = resolve; }) };
  let sendDone = false, readDone = false;
  const sending = post('/api/profiles/' + PROFILE + '/messages', { text: '重连时发送', requestId: 'codex-reconnect-wait-01' }).then(response => { sendDone = true; return response; });
  const reading = fetch(origin + '/api/profiles/' + PROFILE + '/events').then(response => { readDone = true; return response.json(); });
  const lab = await fetch(origin + '/api/profiles/lab-claude/events');
  assert.equal(lab.status, 200, 'other entries are not held by a Codex reconnect');
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(sendDone, false); assert.equal(readDone, false);
  install(managerFor('new')); gate = null; release();
  const sent = await sending;
  assert.equal(sent.status, 202);
  assert.deepEqual(calls, [{ label: 'new', text: '重连时发送', requestId: 'codex-reconnect-wait-01' }]);
  assert.equal((await reading).events[0].text, 'new');
});

test('Codex directory and explicitly selected stable profile are served by the same bridge', async t => {
  const { api, calls, bootstrap } = await fixture(t);
  const directory = await api('/api/codex/conversations');
  assert.equal(directory.status, 200);
  assert.equal(directory.body.instanceId, bootstrap.instanceId);
  assert.equal((await api('/api/profiles/' + PROFILE + '/events')).status, 404);
  const selected = await api('/api/codex/conversations/select', { threadId: THREAD });
  assert.equal(selected.body.profile.id, PROFILE);
  assert.equal((await api('/api/bootstrap')).body.profiles.some(p => p.id === PROFILE), true);
  for (const oldAction of ['connect', 'disconnect', 'renew']) assert.equal((await api('/api/profiles/' + PROFILE + '/' + oldAction, {})).status, 405);
  const sent = await api('/api/profiles/' + PROFILE + '/messages', { text: '手机\n多行 😀', requestId: 'codex-http-send-01' });
  assert.equal(sent.status, 202);
  assert.equal(sent.body.instanceId, bootstrap.instanceId);
  assert.deepEqual(calls.at(-1), { action: 'send', text: '手机\n多行 😀', requestId: 'codex-http-send-01' });
  assert.equal((await api('/api/profiles/' + PROFILE + '/stop', { requestId: 'codex-http-stop-01' })).status, 200);
  assert.equal((await api('/api/profiles/' + PROFILE + '/acknowledge', { requestId: 'codex-http-send-01' })).status, 200);
  assert.deepEqual(calls.at(-1), { action: 'acknowledge', input: { requestId: 'codex-http-send-01' } });
  assert.equal((await api('/api/profiles/' + PROFILE + '/messages', { text: 'old client', requestId: 'old-client-request', controlToken: 'unexpected' })).status, 400);
  assert.equal((await api('/api/profiles/' + PROFILE + '/screen')).status, 403);
});

test('older Codex directory pages pass only their opaque cursor and do not select a conversation', async t => {
  const { api, bootstrap, calls } = await fixture(t);
  const first = await api('/api/codex/conversations?older=1');
  assert.deepEqual(first, { status: 200, body: { conversations: [{ id: THREAD }], nextCursor: 'page|2', instanceId: bootstrap.instanceId } });
  const last = await api('/api/codex/conversations?older=1&cursor=page%7C2');
  assert.equal(last.body.nextCursor, null);
  for (const query of ['?cursor=test', '?older=0', '?older=1&older=1', '?older=1&cursor=', '?older=1&cursor=a&cursor=b', '?older=1&archived=true']) {
    assert.equal((await api('/api/codex/conversations'+query)).status, 400);
  }
  assert.deepEqual(calls, [{ action:'historyPage', cursor:null }, { action:'historyPage', cursor:'page|2' }]);
  assert.equal((await api('/api/profiles/'+PROFILE+'/events')).status, 404);
});

test('Codex create/select enforce CSRF, exact fields and keep Moss excluded', async t => {
  const { api, calls } = await fixture(t);
  assert.equal((await api('/api/codex/conversations/select', { threadId: THREAD }, { 'X-AImix-CSRF': 'bad' })).status, 403);
  assert.equal((await api('/api/codex/conversations/create', { requestId: 'new-test-01', prompt: 'hello' }, { Origin: 'https://foreign.invalid' })).status, 403);
  for (const extra of [{ pid: 1 }, { pipePath: 'forged' }, { model: 'override' }, { cwd: 'C:\\' }]) {
    assert.equal((await api('/api/codex/conversations/create', { requestId: 'new-test-02', prompt: 'hello', ...extra })).status, 400);
  }
  assert.equal((await api('/api/codex/conversations/select', { threadId: THREAD, file: 'wrong' })).status, 400);
  assert.equal((await api('/api/codex/conversations?host=remote')).status, 400);
  assert.equal(calls.length, 0);
  const created = await api('/api/codex/conversations/create', { requestId: 'new-test-03', prompt: 'hello', title: 'Test' });
  assert.equal(created.status, 201);
  assert.equal(created.body.threadId, THREAD);
  for (const action of ['connect', 'messages', 'stop', 'disconnect', 'renew']) {
    assert.equal((await api('/api/profiles/claude-spare/' + action, {})).status, 403);
  }
  assert.equal((await api('/api/profiles/claude-spare/events')).status, 403);
  assert.equal(calls.length, 1, 'protected operations never reach the Codex adapter');
});

test('an uncertain desktop write preserves the explicit uncertainty marker', async t => {
  const { api, session } = await fixture(t);
  await api('/api/codex/conversations/select', { threadId: THREAD });
  session.send = async () => { const error = new BridgeError('CONTROL_OUTCOME_UNKNOWN', '结果待确认。', 409); error.uncertain = true; throw error; };
  const result = await api('/api/profiles/' + PROFILE + '/messages', { text: 'test', requestId: 'uncertain-test' });
  assert.equal(result.status, 409);
  assert.equal(result.body.error.uncertain, true);
});

test('without a desktop binding the directory is unavailable and no write adapter is created', async t => {
  const { api, calls } = await fixture(t, false);
  const catalog = await api('/api/codex/conversations');
  assert.equal(catalog.body.available, false);
  assert.deepEqual(catalog.body.conversations, []);
  assert.equal((await api('/api/codex/conversations/create', { requestId: 'disabled-new', prompt: 'test' })).status, 503);
  assert.equal(calls.length, 0);
});
