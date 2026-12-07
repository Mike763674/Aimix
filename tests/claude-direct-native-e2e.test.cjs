'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { createBridgeServer } = require('../bridge/server.cjs');
const { ClaudeDirectControlSession } = require('../bridge/claude-direct-control-session.cjs');
const workspace = path.resolve(__dirname, '..');
const python = (process.env.AIMIX_TEST_PYTHON || require('node:path').join(require('node:os').homedir(), 'miniconda3', 'python.exe'));
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check, label) {
  const end = Date.now() + 10000;
  while (Date.now() < end) { const value = await check(); if (value) return value; await delay(50); }
  assert.fail('Timed out: ' + label);
}

test('Claude direct HTTP -> guarded Win32 -> transcript confirmation, dedupe, stop and restart without AI', {
  skip: process.platform !== 'win32', timeout: 30000,
}, async () => {
  const root = path.join(workspace, 'tests/.tmp');
  await fs.mkdir(root, { recursive: true });
  const project = await fs.mkdtemp(path.join(root, 'claude-direct-native-'));
  let app, started = false;
  const nativeCalls = [];
  try {
    const sessionId = crypto.randomUUID();
    const launched = spawnSync(python, ['-B', path.join(workspace, 'bridge/native/fixture_console.py'), '--launch',
      '--directory', project, '--session-id', sessionId, '--reply-delay', '2', '--claude-prompt'],
    { encoding: 'utf8', windowsHide: true, timeout: 5000 });
    started = launched.status === 0;
    assert.equal(launched.status, 0, launched.stderr);
    const ready = await until(async () => {
      try { return JSON.parse(await fs.readFile(path.join(project, 'ready.json'))); }
      catch (error) { if (error.code === 'ENOENT') return null; throw error; }
    }, 'owned fixture ready');
    const binding = { profileId: 'pal-cli-lab', phase: 'read-only', pid: ready.pid, createdAt: ready.expectedCreatedAt,
      executable: ready.expectedExe, configDir: ready.configDir, sessionFile: ready.sessionFile, sessionId };
    const ownNative = async request => {
      assert.equal(request.pid, ready.pid);
      assert.equal(request.expectedExe, ready.expectedExe);
      assert.equal(request.expectedCreatedAt, ready.expectedCreatedAt);
      if (request.operation === 'send') assert.equal(request.requireEmptyInput, true);
      nativeCalls.push(request.operation);
      const result = spawnSync(python, ['-I', '-B', path.join(workspace, 'bridge/native/console_bridge.py')],
        { input: JSON.stringify(request) + '\n', encoding: 'utf8', windowsHide: true, timeout: 5000 });
      assert.equal(result.status, 0, result.stdout + result.stderr);
      return JSON.parse(result.stdout);
    };
    const options = { projectRoot: project, directory: path.join(project, '.aimix-lab/run'),
      readSources: [{ id: binding.profileId, label: 'Direct owned fixture', mode: 'read-only', provider: 'claude', pythonPath: python, binding }],
      controlSources: [{ id: binding.profileId, mode: 'console-input', binding, approvedConsolePids: ready.consolePids }],
      createControlSession: (selected, config) => new ClaudeDirectControlSession(selected, { ...config, autoPoll: false,
        identify: value => ownNative({ operation: 'identify', pid: value.pid, expectedExe: value.executable, expectedCreatedAt: value.createdAt }), invokeNative: ownNative }) };
    app = createBridgeServer(options);
    await app.listen(0);
    let csrf;
    const request = async (route, data) => {
      const response = await fetch(app.origin + route, { ...(data === undefined ? {} : { method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: app.origin, 'X-AImix-CSRF': csrf }, body: JSON.stringify(data) }) });
      return { status: response.status, body: await response.json() };
    };
    let bootstrap = (await request('/api/bootstrap')).body;
    csrf = bootstrap.csrfToken;
    const profile = bootstrap.profiles.find(item => item.id === binding.profileId);
    assert.equal(profile.control.mode, 'direct');
    assert.equal(profile.capabilities.write, true);
    assert.equal(profile.control.expiresAt, undefined);
    const base = '/api/profiles/pal-cli-lab/';
    assert.equal((await request(base + 'connect', {})).status, 405);
    assert.equal((await request('/api/profiles/claude-spare/events')).status, 403);
    const sent = await request(base + 'messages', { text: '原生直控 中文 😀', requestId: 'direct-native-send-1' });
    assert.equal(sent.status, 202, JSON.stringify(sent.body));
    const confirmed = await until(async () => {
      const state = (await request(base + 'events')).body;
      return state.control?.lastAction?.code === 'TRANSCRIPT_CONFIRMED' && state;
    }, 'transcript confirmation');
    assert.equal(confirmed.control.lastAction.requestId, 'direct-native-send-1');
    assert.equal((await request(base + 'messages', { text: '原生直控 中文 😀', requestId: 'direct-native-send-1' })).body.deduplicated, true);
    assert.equal(nativeCalls.filter(action => action === 'send').length, 1);
    await until(async () => (await request(base + 'events')).body.executionStatus === 'idle', 'fixture idle');
    assert.equal((await request(base + 'screen')).status, 200);
    assert.equal((await request(base + 'messages', { text: '等待停止', requestId: 'direct-native-send-2' })).status, 202);
    await until(async () => { const result = (await request(base + 'events')).body; return result.control.state === 'ready' && result.executionStatus === 'busy'; }, 'busy before stop');
    assert.equal((await request(base + 'stop', { requestId: 'direct-native-stop-1' })).status, 200);
    const stopped = await until(async () => { const result = (await request(base + 'events')).body; return result.control.lastAction?.code === 'CLI_IDLE_OBSERVED' && result; }, 'Escape stop confirmed');
    assert.equal(stopped.executionStatus, 'idle');
    assert.equal(nativeCalls.filter(action => action === 'stop').length, 1);
    // Close before reading the queued operation. Reopening must not replay it,
    // even when its original transcript is already present on disk.
    assert.equal((await request(base + 'messages', { text: '重启不重发', requestId: 'direct-native-send-3' })).status, 202);
    await app.close();
    app = createBridgeServer(options);
    await app.listen(0);
    bootstrap = (await request('/api/bootstrap')).body;
    csrf = bootstrap.csrfToken;
    assert.equal(bootstrap.profiles.find(item => item.id === binding.profileId).control.state, 'unknown');
    assert.equal(nativeCalls.filter(action => action === 'send').length, 3);
    assert.equal((await request(base + 'acknowledge', { requestId: 'stale-request-id' })).status, 409);
    assert.equal((await request(base + 'acknowledge', { requestId: 'direct-native-send-3' })).status, 200);
    assert.equal(nativeCalls.filter(action => action === 'send').length, 3);
  } finally {
    await app?.close();
    if (started) {
      await fs.writeFile(path.join(project, 'stop'), 'stop this owned fixture');
      await until(async () => { try { await fs.access(path.join(project, 'stopped.json')); return true; } catch { return false; } }, 'fixture shutdown');
    }
    const real = await fs.realpath(project);
    const relative = path.relative(await fs.realpath(root), real);
    assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative));
    await fs.rm(real, { recursive: true });
  }
});
