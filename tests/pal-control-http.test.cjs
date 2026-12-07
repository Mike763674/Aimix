'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');

const workspace = path.resolve(__dirname, '..');
const temporaryRoot = path.join(__dirname, '.tmp');
const python = (process.env.AIMIX_TEST_PYTHON || require('node:path').join(require('node:os').homedir(), 'miniconda3', 'python.exe'));
const fixtureScript = path.join(workspace, 'bridge', 'native', 'fixture_console.py');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check, timeout = 8000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) { const result = await check(); if (result) return result; await delay(40); }
  assert.fail('Timed out waiting for own console fixture');
}

test('HTTP control reaches an owned native console, confirms JSONL and interrupts through SSE', {
  skip: process.platform !== 'win32' ? 'Windows native console only' : false,
  timeout: 45000,
}, async () => {
  const { createBridgeServer } = require('../bridge/server.cjs');
  const { PalControlSession } = require('../bridge/pal-control-session.cjs');
  await fs.mkdir(temporaryRoot, { recursive: true });
  const project = await fs.mkdtemp(path.join(temporaryRoot, 'pal-http-'));
  const sessionId = crypto.randomUUID();
  const launched = spawnSync(python, ['-B', fixtureScript, '--launch', '--directory', project, '--session-id', sessionId, '--reply-delay', '2'],
    { encoding: 'utf8', windowsHide: true, cwd: workspace, timeout: 5000 });
  assert.equal(launched.status, 0, launched.stderr);
  const child = JSON.parse(launched.stdout);
  let app, streamController, streamTask;
  let streamText = '';
  let fixture;
  try {
    fixture = await until(async () => {
      try { return JSON.parse(await fs.readFile(path.join(project, 'ready.json'), 'utf8')); }
      catch (error) { if (error.code === 'ENOENT') return null; throw error; }
    });
    assert.equal(fixture.pid, child.pid);
    assert.equal(fixture.fixture, true);
    await fs.mkdir(path.join(project, '.aimix-local'));
    const directory = path.join(project, '.aimix-lab', 'run');
    const binding = { profileId: 'pal-cli-lab', phase: 'read-only', pid: fixture.pid,
      createdAt: fixture.expectedCreatedAt, executable: fixture.expectedExe,
      configDir: fixture.configDir, sessionFile: fixture.sessionFile, sessionId };
    const readSources = [{ id: 'pal-cli-lab', label: 'Owned fixture only', provider: 'claude', mode: 'read-only', pythonPath: python, binding }];
    const controlSources = [{ id: 'pal-cli-lab', mode: 'console-input', binding, approvedConsolePids: fixture.consolePids }];
    const createControlSession = (selected, options) => new PalControlSession(selected, { ...options,
      invokeNative: async request => {
        // The production wrapper accepts only claude.exe. This code-only test
        // seam authorizes exactly the Python fixture we just created instead.
        assert.equal(request.pid, fixture.pid);
        assert.equal(request.expectedExe, fixture.expectedExe);
        assert.equal(request.expectedCreatedAt, fixture.expectedCreatedAt);
        const result = spawnSync(python, ['-I', '-B', path.join(workspace, 'bridge', 'native', 'console_bridge.py')],
          { input: JSON.stringify(request) + '\n', encoding: 'utf8', windowsHide: true, timeout: 5000, cwd: workspace });
        assert.equal(result.status, 0, result.stdout + result.stderr);
        return JSON.parse(result.stdout);
      }
    });
    const create = () => createBridgeServer({ projectRoot: project, directory, readSources, controlSources, createControlSession });
    app = create();
    let origin = await app.listen(0);
    let csrf;
    async function api(route, data, headers = {}) {
      const response = await fetch(origin + route, { method: data === undefined ? 'GET' : 'POST',
        headers: { ...(data === undefined ? {} : { 'content-type': 'application/json', 'x-aimix-csrf': csrf }), ...headers },
        body: data === undefined ? undefined : JSON.stringify(data) });
      return { status: response.status, body: await response.json() };
    }
    let bootstrap = (await api('/api/bootstrap')).body;
    csrf = bootstrap.csrfToken;
    const profile = bootstrap.profiles.find(item => item.id === 'pal-cli-lab');
    assert.equal(profile.control.available, true);
    assert.equal(profile.capabilities.write, false);
    assert.equal(profile.capabilities.connect, true);
    for (const action of ['messages', 'stop', 'connect', 'disconnect']) {
      assert.equal((await api('/api/profiles/claude-spare/' + action, {})).status, 403);
    }
    assert.equal((await api('/api/profiles/pal-cli-lab/connect', { inputReady: true }, { 'x-aimix-csrf': 'wrong' })).status, 403);
    assert.notEqual((await api('/api/profiles/pal-cli-lab/connect', { inputReady: false })).status, 200);
    const connected = await api('/api/profiles/pal-cli-lab/connect', { inputReady: true });
    assert.equal(connected.status, 200, JSON.stringify(connected.body));
    const controlToken = connected.body.controlToken;
    assert.equal(typeof controlToken, 'string');
    assert.equal(connected.body.capabilities.write, true);
    assert.equal((await api('/api/profiles/pal-cli-lab/connect', { inputReady: true })).status, 409);

    streamController = new AbortController();
    const stream = await fetch(origin + '/api/profiles/pal-cli-lab/stream?after=0', { signal: streamController.signal });
    assert.equal(stream.status, 200);
    streamTask = (async () => {
      try { for await (const chunk of stream.body) streamText += Buffer.from(chunk).toString('utf8'); }
      catch (error) { if (!streamController.signal.aborted) throw error; }
    })();
    const text = 'HTTP 原进程回环：中文与表情 😀';
    const requestId = 'http-send-' + crypto.randomUUID();
    const sent = await api('/api/profiles/pal-cli-lab/messages', { text, requestId, controlToken });
    assert.equal(sent.status, 202, JSON.stringify(sent.body));
    assert.equal(sent.body.code, 'INPUT_QUEUED');
    assert.equal(sent.body.acknowledged, false);
    const complete = await until(async () => {
      const result = await api('/api/profiles/pal-cli-lab/events');
      return result.body.events.some(event => event.role === 'assistant' && event.text === 'fixture echo: ' + text) && result.body;
    });
    assert.equal(complete.events.filter(event => event.role === 'user' && event.text === text).length, 1);
    assert.equal(complete.control.lastAction.requestId, requestId);
    assert.equal(complete.control.lastAction.state, 'confirmed');
    const beforeDuplicate = await fs.readFile(path.join(project, 'events.jsonl'), 'utf8');
    const duplicate = await api('/api/profiles/pal-cli-lab/messages', { text, requestId, controlToken });
    assert.equal(duplicate.status, 202, JSON.stringify(duplicate.body));
    assert.equal(await fs.readFile(path.join(project, 'events.jsonl'), 'utf8'), beforeDuplicate);
    assert.equal((await api('/api/profiles/pal-cli-lab/messages', { text: 'changed', requestId, controlToken })).status, 409);

    assert.notEqual((await api('/api/profiles/pal-cli-lab/messages', { text: '第一行\n第二行', requestId: 'multiline-' + sessionId, controlToken })).status, 202);
    const second = await api('/api/profiles/pal-cli-lab/messages', { text: 'interrupt this fixture', requestId: 'send-stop-' + sessionId, controlToken });
    assert.equal(second.status, 202, JSON.stringify(second.body));
    let waitingState;
    try {
      await until(async () => {
        waitingState = (await api('/api/profiles/pal-cli-lab/events')).body;
        return waitingState.capabilities?.stop;
      });
    } catch (error) {
      const fixtureError = await fs.readFile(path.join(project, 'error.json'), 'utf8').catch(() => null);
      assert.fail(error.message + ': ' + JSON.stringify({ status: waitingState?.status, executionStatus: waitingState?.executionStatus,
        control: waitingState?.control, errorCode: waitingState?.errorCode, events: waitingState?.events, fixtureError }));
    }
    const stopped = await api('/api/profiles/pal-cli-lab/stop', { requestId: 'stop-' + sessionId, controlToken });
    assert.equal(stopped.status, 200, JSON.stringify(stopped.body));
    assert.equal(stopped.body.code, 'STOP_QUEUED');
    const interrupted = await until(async () => {
      const result = (await api('/api/profiles/pal-cli-lab/events')).body;
      return result.events.some(event => event.text === 'fixture interrupted') && result.executionStatus === 'idle' && result;
    });
    assert.equal(interrupted.control.lastAction.code, 'CLI_IDLE_OBSERVED');
    const recorded = (await fs.readFile(path.join(project, 'events.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    assert.equal(recorded.filter(event => event.virtualKey === 27 && event.down).length, 1);
    assert.ok(recorded.filter(event => event.virtualKey === 27).every(event => event.scanCode > 0));
    await until(() => streamText.includes('fixture interrupted'));
    assert.equal(streamText.includes(controlToken), false);
    assert.equal((await api('/api/profiles/pal-cli-lab/disconnect', { controlToken })).status, 200);
    assert.equal((await api('/api/profiles/pal-cli-lab/messages', { text: 'denied', requestId: 'after-disconnect-' + sessionId, controlToken })).status, 403);

    streamController.abort();
    await streamTask;
    await app.close();
    app = create();
    origin = await app.listen(0);
    bootstrap = (await api('/api/bootstrap')).body;
    csrf = bootstrap.csrfToken;
    assert.equal(bootstrap.profiles.find(item => item.id === 'pal-cli-lab').capabilities.write, false);
    const rearmed = await api('/api/profiles/pal-cli-lab/connect', { inputReady: true });
    assert.equal(rearmed.status, 200, JSON.stringify(rearmed.body));
    const beforeRestartReplay = await fs.readFile(path.join(project, 'events.jsonl'), 'utf8');
    await api('/api/profiles/pal-cli-lab/messages', { text, requestId, controlToken: rearmed.body.controlToken });
    assert.equal(await fs.readFile(path.join(project, 'events.jsonl'), 'utf8'), beforeRestartReplay);
    const after = (await api('/api/profiles/pal-cli-lab/events')).body;
    assert.equal(after.events.filter(event => event.role === 'user' && event.text === text).length, 1);
    assert.equal(after.events.some(event => event.text === 'fixture echo: interrupt this fixture'), false);
  } finally {
    streamController?.abort();
    await streamTask?.catch(() => {});
    await app?.close();
    // Only the fixture created above receives its private shutdown flag.
    await fs.writeFile(path.join(project, 'stop'), 'stop this owned test fixture');
    await until(async () => fs.stat(path.join(project, 'stopped.json')).then(() => true, () => false));
    const resolved = await fs.realpath(project);
    const relative = path.relative(await fs.realpath(temporaryRoot), resolved);
    assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative));
    await fs.rm(resolved, { recursive: true, force: true });
  }
});
