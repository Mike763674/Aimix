'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { createBridgeServer } = require('../bridge/server.cjs');
const { CodexDesktopManager } = require('../bridge/codex-desktop-manager.cjs');

test('selected Codex conversations operate directly; restart preserves unknown-command protection without leases', { timeout: 30000 }, async t => {
  const parent = path.resolve(__dirname, '.tmp');
  await fs.mkdir(parent, { recursive: true });
  const root = await fs.mkdtemp(path.join(parent, 'codex-direct-http-'));
  const caller = crypto.randomUUID(), threadId = crypto.randomUUID(), turnId = crypto.randomUUID();
  const profileId = 'codex-' + threadId;
  const transcriptRoot = path.join(root, '.codex', 'sessions');
  await fs.mkdir(transcriptRoot, { recursive: true });
  await fs.mkdir(path.join(root, '.aimix-local'));
  const file = path.join(transcriptRoot, 'rollout-' + threadId + '.jsonl');
  const line = value => JSON.stringify(value) + '\n';
  await fs.writeFile(file, [
    { type: 'session_meta', payload: { id: threadId, cwd: root } },
    { type: 'event_msg', payload: { type: 'task_started', turn_id: turnId } },
    { type: 'event_msg', payload: { type: 'task_complete', turn_id: turnId } }
  ].map(line).join(''));
  const pipePath = '\\\\.\\pipe\\codex-app-tools-' + crypto.randomUUID();
  const config = { version: 1, enabled: true, callerThreadId: caller, pipePath, transcriptRoot,
    pythonPath: path.join(root, 'python.exe'), binding: { pid: 42001, executable: path.join(root, 'Codex', 'codex.exe'), createdAt: '134374099725817461', appToolsPipePath: pipePath } };
  let now = Date.now(), app, origin, csrf, aiWrites = 0, uncertain = false, identityTimeout = false;
  const makeClient = () => ({
    async listTools() { return { tools: [{ name: 'send_message_to_thread' }] }; },
    async listThreads() { return { pinnedThreads: [], threads: [{ id: threadId, kind: 'codex', hostId: 'local', cwd: root, title: 'Synthetic direct control', status: 'notLoaded' }] }; },
    async listProjects() { return { projects: [] }; },
    async readThread() { return { thread: { id: threadId, kind: 'codex', hostId: 'local', cwd: root, title: 'Synthetic direct control', status: { type: 'notLoaded' } } }; },
    async sendMessageToThread({ prompt }) {
      aiWrites++;
      if (uncertain) throw Object.assign(new Error('synthetic lost response'), { uncertain: true });
      const next = crypto.randomUUID();
      await fs.appendFile(file, [
        { type: 'event_msg', payload: { type: 'task_started', turn_id: next } },
        { type: 'response_item', payload: { type: 'function_call_output', id: crypto.randomUUID(), name: 'send_message_to_thread', namespace: 'codex_app', output: '<codex_delegation>\n  <source_thread_id>' + caller + '</source_thread_id>\n  <input>' + prompt + '</input>\n</codex_delegation>' } },
        { type: 'event_msg', payload: { type: 'task_complete', turn_id: next } }
      ].map(line).join(''));
      return { ok: true };
    },
    close() {}
  });
  const native = async request => {
    assert.notEqual(request.operation, 'stop');
    if (identityTimeout && request.operation === 'identify') {
      throw Object.assign(new Error('fixture identity lookup timed out'), { code: 'CODEX_CONTROL_TIMEOUT' });
    }
    return { ok: true, code: request.threadId ? 'CODEX_THREAD_OWNER_VERIFIED' : 'CODEX_IDENTITY_VERIFIED',
      ...(request.operation === 'identifyRead' ? { coordinationAvailable: true } : {}),
      identity: { pid: config.binding.pid, exe: config.binding.executable, createdAt: config.binding.createdAt },
      ...(request.threadId ? { threadId: request.threadId, ownerClientId: '33333333-3333-4333-8333-333333333333' } : {}) };
  };
  async function start() {
    app = createBridgeServer({ projectRoot: root, directory: path.join(root, '.aimix-lab', crypto.randomUUID()), codexConfig: config,
      createCodexManager: options => new CodexDesktopManager({ ...options, client: makeClient(), turnControl: native, now: () => now }) });
    origin = await app.listen(0);
    const bootstrap = await (await fetch(origin + '/api/bootstrap')).json(); csrf = bootstrap.csrfToken; return bootstrap;
  }
  async function api(route, data) {
    const response = await fetch(origin + route, { method: data === undefined ? 'GET' : 'POST',
      headers: { 'Content-Type': 'application/json', 'X-AImix-CSRF': csrf }, ...(data === undefined ? {} : { body: JSON.stringify(data) }) });
    return { status: response.status, body: await response.json() };
  }
  t.after(async () => {
    await app?.close(); const resolved = await fs.realpath(root);
    assert.equal(path.dirname(resolved), await fs.realpath(parent)); assert.match(path.basename(resolved), /^codex-direct-http-/);
    await fs.rm(resolved, { recursive: true, force: true });
  });
  const first = await start();
  const selected = await api('/api/codex/conversations/select', { threadId });
  assert.equal(selected.status, 200);
  assert.equal(selected.body.profile.control.mode, 'direct');
  assert.equal(selected.body.profile.capabilities.write, true);
  for (const key of ['controlToken', 'expiresAt', 'authorizationId', 'persistent']) assert.equal(key in selected.body.profile.control, false);
  assert.equal((await api('/api/profiles/' + profileId + '/connect', { inputReady: true })).status, 405);
  identityTimeout = true;
  const rejected = await api('/api/profiles/' + profileId + '/messages', { text: 'retained draft', requestId: 'preflight-rejected' });
  assert.equal(rejected.status, 409);
  assert.equal(rejected.body.error.code, 'CODEX_CONTROL_TIMEOUT');
  assert.equal(rejected.body.error.submitted, false);
  assert.notEqual(rejected.body.error.uncertain, true);
  assert.equal(aiWrites, 0);
  identityTimeout = false;
  now += 366 * 86400000;
  const sent = await api('/api/profiles/' + profileId + '/messages', { text: '无需启用的中文\n第二行😀', requestId: 'direct-http-message' });
  assert.equal(sent.status, 202, JSON.stringify(sent.body));
  assert.equal(sent.body.control.lastAction.state, 'confirmed');
  assert.equal(aiWrites, 1);
  uncertain = true;
  const unknown = await api('/api/profiles/' + profileId + '/messages', { text: 'unknown fixture', requestId: 'direct-http-unknown' });
  assert.equal(unknown.body.error.uncertain, true);
  assert.equal(unknown.body.error.submitted, undefined);
  assert.equal(aiWrites, 2);
  await app.close(); const restarted = await start();
  assert.notEqual(restarted.instanceId, first.instanceId);
  const restored = restarted.profiles.find(profile => profile.id === profileId);
  assert.ok(restored);
  assert.equal(restored.control.state, 'unknown');
  assert.equal(restored.capabilities.write, false);
  assert.equal((await api('/api/profiles/' + profileId + '/messages', { text: 'must stay blocked', requestId: 'fresh-id-while-unknown' })).status, 409);
  assert.equal(aiWrites, 2);
  const acknowledged = await api('/api/profiles/' + profileId + '/acknowledge', { requestId: 'direct-http-unknown' });
  assert.equal(acknowledged.status, 200, JSON.stringify(acknowledged.body));
  assert.equal(aiWrites, 2);
  assert.equal((await api('/api/profiles/' + profileId + '/messages', { text: 'unknown fixture', requestId: 'direct-http-unknown' })).status, 409);
  const cancelled = await api('/api/profiles/' + profileId + '/acknowledge', { requestId: 'never-received-request' });
  assert.equal(cancelled.status, 200);
  assert.equal((await api('/api/profiles/' + profileId + '/messages', { text: 'late request', requestId: 'never-received-request' })).status, 409);
  assert.equal(aiWrites, 2);
  assert.equal((await api('/api/health')).body.ok, true);
});
