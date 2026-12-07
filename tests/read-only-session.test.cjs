'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { ReadOnlySession } = require('../bridge/read-only-session.cjs');
const { createBridgeServer } = require('../bridge/server.cjs');
const root = path.resolve(__dirname, '..', '.aimix-lab');
const uuid = '00000000-0000-4000-8000-000000000001';
const stamp = '2026-10-25T12:00:00.000Z';
const row = (id, text) => JSON.stringify({ id, timestamp: stamp, type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] } }) + '\n';
async function sourceFixture(t, override = {}) {
  await fs.mkdir(root, { recursive: true });
  const directory = await fs.mkdtemp(path.join(root, 'readonly-test-'));
  const workspace = path.join(directory, 'work');
  const file = path.join(directory, 'rollout-' + uuid + '.jsonl');
  const header = JSON.stringify({ type: 'session_meta', payload: { id: uuid, cwd: workspace, ...override } }) + '\n';
  await fs.writeFile(file, header + row('one', '合成的只读会话内容'));
  t.after(async () => {
    const actual = await fs.realpath(directory);
    assert.ok(actual.startsWith((await fs.realpath(root)) + path.sep) && path.basename(actual).startsWith('readonly-test-'));
    await fs.rm(actual, { recursive: true, force: true });
  });
  return { directory, file, header, source: { id: 'codex-local', label: 'Codex fixture read-only', provider: 'codex', mode: 'read-only', root: directory, file, expectedSessionId: uuid, expectedWorkspace: workspace } };
}

test('explicit Codex source loads and incrementally reads without modifying its file', async t => {
  const fixture = await sourceFixture(t);
  const session = new ReadOnlySession(fixture.source);
  try {
    const before = await fs.readFile(fixture.file);
    await session.initialize();
    assert.equal(session.info().capabilities.write, false);
    assert.equal(session.readEvents().events[0].text, '合成的只读会话内容');
    assert.deepEqual(await fs.readFile(fixture.file), before);
    await fs.appendFile(fixture.file, row('two', '新增中文只读记录'));
    await session.pump();
    assert.equal(session.readEvents(1).events[0].sourceId, 'codex-local');
    assert.equal(session.readEvents(1).events[0].text, '新增中文只读记录');
  } finally { await session.close(); }
});
test('wrong session/workspace fails before conversation events are exposed', async t => {
  for (const override of [{ id: 'different' }, { cwd: path.resolve('wrong-workspace') }]) {
    const fixture = await sourceFixture(t, override);
    const session = new ReadOnlySession(fixture.source);
    await assert.rejects(() => session.initialize(), { code: 'SESSION_IDENTITY_MISMATCH' });
    assert.equal(session.history.length, 0);
    await session.close();
  }
});
test('protected profile/path and Pal config cannot enable a source', () => {
  assert.throws(() => new ReadOnlySession({ id: 'claude-spare', mode: 'read-only' }), { code: 'INVALID_READ_SOURCE' });
  const common = { id: 'pal-cli-lab', provider: 'claude', mode: 'read-only' };
  assert.throws(() => new ReadOnlySession({ ...common, root: path.resolve('ClaudeCodeCLI-Isolated'), file: path.resolve('ClaudeCodeCLI-Isolated/a.jsonl') }), { code: 'PROTECTED_READ_SOURCE' });
  assert.throws(() => new ReadOnlySession({ ...common, root: path.resolve('fictional-pal'), file: path.resolve('fictional-pal/a.jsonl') }), { code: 'PAL_NOT_BOUND' });
});
test('replacing an active source fails closed instead of following a new session', async t => {
  const fixture = await sourceFixture(t);
  const session = new ReadOnlySession(fixture.source);
  try {
    await session.initialize();
    await fs.writeFile(fixture.file, fixture.header + row('new', '替换文件的新内容'));
    await session.pump();
    assert.equal(session.status, 'error');
    assert.equal(session.info().capabilities.read, false);
    assert.equal(session.history.some((event) => event.text === '替换文件的新内容'), false);
  } finally { await session.close(); }
});
test('HTTP exposes selected readonly history but rejects all control routes', async t => {
  const fixture = await sourceFixture(t);
  const app = createBridgeServer({ directory: path.join(fixture.directory, 'workers'), readSources: [fixture.source] });
  try {
    const origin = await app.listen(0);
    const bootstrap = await (await fetch(origin + '/api/bootstrap')).json();
    const profile = bootstrap.profiles.find((item) => item.id === 'codex-local');
    assert.equal(profile.status, 'read-only');
    assert.deepEqual(profile.capabilities, { read: true, write: false });
    const history = await (await fetch(origin + '/api/profiles/codex-local/events')).json();
    assert.equal(history.events[0].text, '合成的只读会话内容');
    for (const action of ['messages', 'stop', 'disconnect', 'connect']) {
      const response = await fetch(origin + '/api/profiles/codex-local/' + action, { method: 'POST', headers: { 'content-type': 'application/json', 'x-aimix-csrf': bootstrap.csrfToken }, body: '{}' });
      assert.equal(response.status, 403);
      assert.equal((await response.json()).error.code, 'READ_ONLY_PROFILE');
    }
  } finally { await app.close(); }
});
