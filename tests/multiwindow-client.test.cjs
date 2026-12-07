'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createMemory } = require('../src/session-memory.js');
const source = fs.readFileSync(path.join(__dirname, '../src/bridge-client.js'), 'utf8');
const UUIDS = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222'];
function profile(index, account = 'pal-cli-lab') {
  const key = String(index + 1).repeat(24);
  return { id: account + '--' + key, accountProfileId: account, windowId: key, window: { id: key, running: true },
    conversationId: UUIDS[index], provider: 'claude', kind: 'real', source: 'explicit-local-transcript', status: 'read-only', executionStatus: 'idle',
    capabilities: { read: true, write: true, screen: true, stop: true }, control: { available: true, kind: 'claude-console', mode: 'direct', state: 'ready' } };
}
function harness(profiles, extra) {
  const calls = [];
  const context = vm.createContext({ location: { protocol: 'http:', hostname: '127.0.0.1' }, AbortController, setTimeout, clearTimeout,
    fetch: async (url, options) => { calls.push({ url, options }); const body = url === '/api/bootstrap' ? { mode: 'lab', instanceId: 'A', csrfToken: 'csrf', profiles } : extra?.(url, options) || { instanceId: 'A' };
      return { ok: true, status: 200, json: async () => body }; } });
  vm.runInContext(source, context);
  return { api: context.AImixBridge, client: new context.AImixBridge.BridgeClient(), calls };
}
test('two same-account windows keep separate routes and conversation guards', async () => {
  const windows = [profile(0), profile(1)]; const h = harness(windows); await h.client.bootstrap();
  for (const window of windows) {
    assert.equal(h.api.isClaudeConsoleProfile(window), true);
    assert.equal(h.client.profilePath(window.id, 'messages'), '/api/profiles/' + window.id + '/messages');
    await h.client.request(h.client.profilePath(window.id, 'messages'), { method: 'POST', body: { requestId: 'synthetic-' + window.windowId, text: 'synthetic only' } });
    assert.equal(h.calls.at(-1).options.headers['X-AImix-Conversation'], window.conversationId);
  }
  assert.notEqual(h.calls[1].url, h.calls[2].url);
  assert.throws(() => h.client.profilePath('claude-spare--' + 'f'.repeat(24), 'messages'));
});
test('window profiles reject mismatched account, malformed identities, missing metadata and closed windows', () => {
  const good = profile(0); const h = harness([]);
  for (const bad of [{ ...good, accountProfileId: 'claude-spare' }, { ...good, windowId: 'f'.repeat(24) },
    { ...good, window: undefined }, { ...good, id: 'claude-spare--1234' }, { ...good, window: { ...good.window, running: false } },
    { ...good, protected: true }, { ...good, source: 'arbitrary-console' }]) assert.equal(h.api.isClaudeConsoleProfile(bad), false);
  assert.equal(h.api.isClaudeConsoleProfile({ ...good, id: 'pal-cli-lab', accountProfileId: undefined, windowId: undefined, window: undefined }), true);
});
test('draft storage isolates two windows even if they share an account or conversation ID', () => {
  const data = new Map(); const storage = { getItem: key => data.get(key) ?? null, setItem: (key, value) => data.set(key, value), removeItem: key => data.delete(key) };
  const memory = createMemory({ origin: 'http://127.0.0.1:43180', storage });
  const first = { profileId: profile(0).id, conversationId: UUIDS[0] }, second = { profileId: profile(1).id, conversationId: UUIDS[0] };
  assert.equal(memory.write(first, { draft: '示例项目草稿' }), true); assert.equal(memory.write(second, { draft: '笔记项目草稿' }), true);
  memory.flush();
  const restored = createMemory({ origin: 'http://127.0.0.1:43180', storage });
  assert.equal(restored.read(first).draft, '示例项目草稿'); assert.equal(restored.read(second).draft, '笔记项目草稿');
});
test('client preserves verified catalog timestamps and does not invent missing recency', async () => {
  const h = harness([], () => ({ instanceId: 'A', available: true, canCreate: false, projects: [], conversations: [
    { id: UUIDS[0], title: 'new', protected: false, updatedAt: 1793198259000 },
    { id: UUIDS[1], title: 'unknown', protected: false, updatedAt: 'untrusted' }] }));
  await h.client.bootstrap(); const result = await h.client.conversations();
  assert.equal(result.conversations[0].updatedAt, 1793198259000); assert.equal(result.conversations[1].updatedAt, null);
});

const codexProfile = threadId => ({ id: 'codex-' + threadId, threadId, label: 'Test chat', provider: 'codex', kind: 'real', source: 'codex-desktop-ipc',
  status: 'read-only', protected: false, capabilities: { read: true, write: true }, control: { available: true, kind: 'codex-desktop', mode: 'direct', state: 'ready' } });
test('late bootstrap cannot erase a newer selected Codex conversation or live control receipt', async () => {
  const first = codexProfile(UUIDS[0]), second = codexProfile(UUIDS[1]); const h = harness([first]); await h.client.bootstrap();
  let finish; h.client.request = () => new Promise(resolve => { finish = resolve; });
  const pending = h.client.bootstrap();
  h.client.registerCodexProfile(second, UUIDS[1], 'A');
  h.client.updateProfile(first.id, { control: { ...first.control, state: 'unknown', lastAction: { requestId: 'newer-control', state: 'unknown' } } });
  finish({ mode: 'lab', instanceId: 'A', csrfToken: 'next', profiles: [first] });
  const result = await pending;
  assert.ok(h.client.profiles.some(p => p.id === second.id)); assert.ok(result.profiles.some(p => p.id === second.id));
  assert.equal(h.client.profiles.find(p => p.id === first.id).control.lastAction.requestId, 'newer-control');
});
test('late bootstrap never preserves old-instance selection or overrides an explicit protection', async () => {
  for (const replacementInstance of ['A', 'B']) {
    const first = codexProfile(UUIDS[0]), second = codexProfile(UUIDS[1]); const h = harness([first]); await h.client.bootstrap();
    let finish; h.client.request = () => new Promise(resolve => { finish = resolve; }); const pending = h.client.bootstrap();
    h.client.registerCodexProfile(second, UUIDS[1], 'A');
    finish({ mode: 'lab', instanceId: replacementInstance, csrfToken: 'next', profiles: replacementInstance === 'A' ? [{ ...second, protected: true, control: { available: false }, capabilities: { read: true, write: false } }] : [first] });
    await pending;
    if (replacementInstance === 'A') assert.equal(h.client.profiles.find(p => p.id === second.id).protected, true);
    else assert.equal(h.client.profiles.some(p => p.id === second.id), false);
  }
});

test('sidebar refresh preserves a newer Claude unknown result but closed-window and identity changes win', async () => {
  for (const scenario of ['same', 'closed', 'changed']) {
    const original = profile(0); const h = harness([original]); await h.client.bootstrap();
    let finish; h.client.request = () => new Promise(resolve => { finish = resolve; }); const pending = h.client.bootstrap();
    h.client.updateProfile(original.id, { control: { ...original.control, state: 'unknown', pending: { requestId: 'uncertain-send' } } });
    const snapshot = { ...original, projectName: 'Updated project', ...(scenario === 'closed' ? { window: { ...original.window, running: false }, capabilities: { read: false, write: false } } : {}),
      ...(scenario === 'changed' ? { conversationId: UUIDS[1] } : {}) };
    finish({ mode: 'lab', instanceId: 'A', csrfToken: 'next', profiles: [snapshot] }); await pending;
    const latest = h.client.profiles[0]; assert.equal(latest.projectName, 'Updated project');
    if (scenario === 'same') assert.equal(latest.control.pending.requestId, 'uncertain-send');
    if (scenario === 'closed') assert.equal(h.api.isClaudeConsoleProfile(latest), false);
    if (scenario === 'changed') { assert.equal(latest.conversationId, UUIDS[1]); assert.equal(latest.control.pending, undefined); }
  }
});

test('a late healthy bootstrap keeps newer Claude recovery metadata together with its revoked capabilities', async () => {
  for (const scenario of ['same', 'closed', 'changed', 'hard', 'restarted']) {
    const original = { ...profile(0), errorCode: null, connectionRecovery: null };
    const h = harness([original]); await h.client.bootstrap();
    let finish; h.client.request = () => new Promise(resolve => { finish = resolve; });
    const pending = h.client.bootstrap();
    const recovery = { state: 'retrying', code: 'PAL_IDENTIFY_TIMEOUT', retryAt: 1793200002000, attempts: 1 };
    h.client.updateProfile(original.id, { status: 'error', errorCode: 'PAL_IDENTIFY_TIMEOUT', connectionRecovery: recovery,
      capabilities: { read: false, write: false }, control: { ...original.control, available: false, state: 'error' } });
    const snapshot = { ...original,
      ...(scenario === 'closed' ? { window: { ...original.window, running: false }, capabilities: { read: false, write: false } } : {}),
      ...(scenario === 'changed' ? { conversationId: UUIDS[1] } : {}),
      ...(scenario === 'hard' ? { status: 'error', errorCode: 'PROCESS_IDENTITY_MISMATCH', connectionRecovery: null,
        capabilities: { read: false, write: false }, control: { ...original.control, available: false, state: 'error' } } : {}) };
    finish({ mode: 'lab', instanceId: scenario === 'restarted' ? 'B' : 'A', csrfToken: 'next', profiles: [snapshot] });
    const result = await pending, latest = result.profiles[0];
    if (scenario === 'same') {
      assert.equal(latest.status, 'error'); assert.equal(latest.capabilities.read, false);
      assert.equal(latest.errorCode, 'PAL_IDENTIFY_TIMEOUT'); assert.deepEqual({ ...latest.connectionRecovery }, recovery);
    } else {
      assert.equal(latest.connectionRecovery, null);
      if (scenario === 'hard') assert.equal(latest.errorCode, 'PROCESS_IDENTITY_MISMATCH');
      if (scenario === 'closed') assert.equal(latest.window.running, false);
      if (scenario === 'changed') assert.equal(latest.conversationId, UUIDS[1]);
      if (scenario === 'restarted') assert.equal(latest.status, 'read-only');
    }
  }
});
