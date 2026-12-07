'use strict';

// Sustained integration test against one newly created, hidden fake console,
// through the paired HTTPS gateway and direct (lease-free) Claude control, the
// way the phone uses an independent Claude line today. No real source
// configuration, account, AI process, network route or trust setting is
// loaded. This is deliberately outside the default npm test suite.
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const https = require('node:https');
const { spawn, spawnSync } = require('node:child_process');
const { StringDecoder } = require('node:string_decoder');
const { createBridgeServer } = require('../bridge/server.cjs');
const { ClaudeDirectControlSession } = require('../bridge/claude-direct-control-session.cjs');
const { createGateway } = require('../gateway/server.cjs');
const { DeviceStore } = require('../gateway/device-store.cjs');
const { assertPrivateDirectory } = require('../bridge/private-config.cjs');
const { pythonArgs } = require('../bridge/native-runner.cjs');

const WORKSPACE = path.resolve(__dirname, '..');
const TEMPORARY = path.join(WORKSPACE, 'tests', '.tmp');
const PYTHON = process.env.AIMIX_TEST_PYTHON || require('node:path').join(require('node:os').homedir(), 'miniconda3', 'python.exe');
const HELPER = path.join(WORKSPACE, 'bridge', 'native', 'console_bridge.py');
const FIXTURE = path.join(WORKSPACE, 'bridge', 'native', 'fixture_console.py');
const ORIGIN = 'https://localhost';
// The fixture is bound as the lab Pal ID, which the bridge accepts only outside
// the installed workspace. The real XX/02 IDs require the account's own
// executable and config paths, so a fake console can never stand in for them.
// The public gateway refuses the retired Pal ID, so requests use the lab route
// and this process alone rewrites it for the synthetic bridge (as the gateway
// native e2e test does). Production code has no such alias.
const PROFILE = 'pal-cli-lab';
const ROUTE = 'lab-claude';
const BASE = '/api/profiles/' + ROUTE + '/';
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const fault = code => Object.assign(new Error(code), { code });
const check = (condition, code) => { if (!condition) throw fault(code); };
const safeCode = (value, fallback = 'SOAK_FAILED') => {
  const code = value?.error?.code || value?.code;
  return typeof code === 'string' && /^[A-Z0-9_]{1,64}$/.test(code) ? code : fallback;
};

function parseOptions(args) {
  if (!args.length) return { minutes: 17 };
  if (args.length === 1 && args[0] === '--help') return { help: true };
  if (args.length !== 2 || args[0] !== '--minutes' || !/^\d+$/.test(args[1])) throw fault('INVALID_SOAK_OPTIONS');
  const minutes = Number(args[1]);
  check(minutes >= 1 && minutes <= 20, 'INVALID_SOAK_OPTIONS');
  return { minutes };
}

async function saveReport(report) {
  const directory = path.join(WORKSPACE, '.aimix-local');
  try { await fs.mkdir(directory, { mode: 0o700 }); } catch (error) { if (error.code !== 'EEXIST') throw error; }
  await assertPrivateDirectory(WORKSPACE);
  const destination = path.join(directory, 'soak-control-report.json');
  try {
    const stat = await fs.lstat(destination);
    check(stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1, 'UNSAFE_SOAK_REPORT');
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const temporary = path.join(directory, '.soak-control-report-' + crypto.randomUUID() + '.tmp');
  let handle;
  try {
    handle = await fs.open(temporary, 'wx', 0o600);
    await handle.writeFile(JSON.stringify(report, null, 2) + '\n');
    await handle.sync(); await handle.close(); handle = null;
    await assertPrivateDirectory(WORKSPACE);
    await fs.rename(temporary, destination);
  } finally {
    await handle?.close();
    await fs.unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; });
  }
}

async function runSoak({ minutes = 17, signal } = {}) {
  check(process.platform === 'win32', 'WINDOWS_FIXTURE_REQUIRED');
  check(Number.isInteger(minutes) && minutes >= 1 && minutes <= 20, 'INVALID_SOAK_OPTIONS');
  const started = new Date().toISOString();
  const begun = Date.now();
  const counts = { plannedMinutes: minutes, elapsedSeconds: 0, rounds: 0, sends: 0, echoes: 0, escapes: 0,
    stopConfirmations: 0, snapshots: 0, stateReads: 0, sseHeartbeats: 0, sseTranscriptFrames: 0,
    sseConnections: 0, nativeIdentities: 0, nativeProbes: 0, nativeSends: 0, nativeStops: 0,
    nativeScreens: 0, nativeEditorChecks: 0, expectedInputEvents: 0, cleanupFailures: 0 };
  const restarts = { gateway: 0, bridge: 0, fixture: 0 };
  let ok = false, errorCode = null;
  let project, fixture, bridge, gateway, stream, progress;
  let launchedFixture = false, launchAttempted = false;
  let gatewayPort, backendPort, cookie = '', backendCsrf = '', deviceCsrf = '';
  let pairDeviceId, bridgeInstance, soakStarted, endAt;
  let streamFailure = null;
  const secrets = new Set();
  const sseMessages = new Map();
  let lastSeq = 0;
  const sentTexts = [], expectedEchoes = new Set();
  const sessionId = crypto.randomUUID();
  let key, cert;

  async function native(request) {
    check(fixture && ['identify', 'probe', 'send', 'stop', 'screen', 'check-editor'].includes(request.operation), 'UNEXPECTED_NATIVE_OPERATION');
    check(request.pid === fixture.pid && request.expectedExe === fixture.expectedExe &&
      request.expectedCreatedAt === fixture.expectedCreatedAt, 'OWNED_FIXTURE_IDENTITY_MISMATCH');
    if (request.operation !== 'identify') check(JSON.stringify([...request.approvedConsolePids].sort((a, b) => a - b)) ===
      JSON.stringify([...fixture.consolePids].sort((a, b) => a - b)), 'OWNED_FIXTURE_MEMBERS_MISMATCH');
    // Direct sends type only into an empty original prompt.
    if (request.operation === 'send') check(request.requireEmptyInput === true, 'SOAK_SEND_WITHOUT_EMPTY_INPUT_GUARD');
    const field = { identify: 'nativeIdentities', probe: 'nativeProbes', send: 'nativeSends', stop: 'nativeStops', screen: 'nativeScreens', 'check-editor': 'nativeEditorChecks' }[request.operation];
    counts[field]++;
    return new Promise((resolve, reject) => {
      let settled = false, output = Buffer.alloc(0), timer;
      const child = spawn(PYTHON, pythonArgs(HELPER), { cwd: WORKSPACE, windowsHide: true, shell: false,
        stdio: ['pipe', 'pipe', 'pipe'] });
      const finish = (error, value) => { if (settled) return; settled = true; clearTimeout(timer); error ? reject(error) : resolve(value); };
      const abort = code => { finish(fault(code)); try { child.kill(); } catch { /* This exact one-shot helper only. */ } };
      timer = setTimeout(() => abort('OWNED_NATIVE_TIMEOUT'), 7000);
      child.once('error', () => abort('OWNED_NATIVE_START_FAILED'));
      child.stdin.on('error', () => abort('OWNED_NATIVE_PIPE_FAILED'));
      child.stderr.on('data', () => {});
      child.stdout.on('data', chunk => {
        if (output.length + chunk.length > 256 * 1024) { abort('OWNED_NATIVE_RESPONSE_TOO_LARGE'); return; }
        output = Buffer.concat([output, chunk]);
      });
      child.once('close', code => {
        if (settled) return;
        let body;
        try { body = JSON.parse(output.toString('utf8')); } catch { finish(fault('OWNED_NATIVE_PROTOCOL')); return; }
        if (code !== 0 || body?.ok !== true) { finish(fault(safeCode(body, 'OWNED_NATIVE_FAILED'))); return; }
        finish(null, body);
      });
      child.stdin.end(JSON.stringify(request) + '\n');
    });
  }

  function request(target, data) {
    const bytes = data === undefined ? undefined : Buffer.from(JSON.stringify(data));
    return new Promise((resolve, reject) => {
      const req = https.request({ hostname: '127.0.0.1', port: gatewayPort, servername: 'localhost', ca: cert,
        rejectUnauthorized: true, agent: false, method: bytes ? 'POST' : 'GET', path: target,
        headers: { Host: 'localhost', ...(cookie ? { Cookie: cookie } : {}), ...(bytes ? { Origin: ORIGIN,
          'Content-Type': 'application/json', 'Content-Length': bytes.length,
          'X-AImix-CSRF': backendCsrf, 'X-AImix-Device-CSRF': deviceCsrf } : {}) }
      }, response => {
        const chunks = []; let size = 0;
        response.on('data', chunk => {
          size += chunk.length;
          if (size > 1024 * 1024) req.destroy(fault('SOAK_HTTP_RESPONSE_TOO_LARGE')); else chunks.push(chunk);
        });
        response.once('error', error => reject(fault(safeCode(error, 'SOAK_HTTP_RESPONSE_FAILED'))));
        response.once('end', () => {
          let body;
          try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { reject(fault('SOAK_HTTP_PROTOCOL')); return; }
          resolve({ status: response.statusCode, body, headers: response.headers });
        });
      });
      req.once('error', error => reject(fault(safeCode(error, 'SOAK_HTTP_FAILED'))));
      req.setTimeout(15000, () => req.destroy(fault('SOAK_HTTP_TIMEOUT')));
      // No retry path exists for POST, including unknown outcomes.
      req.end(bytes);
    });
  }

  async function health() {
    if (signal?.aborted) throw fault('SOAK_CANCELLED');
    if (streamFailure) throw fault(streamFailure);
    if (stream && !stream.expectedClose && Date.now() - stream.lastFrame > 40000) throw fault('SSE_HEARTBEAT_STALE');
    if (project && launchAttempted) {
      if (await fs.stat(path.join(project, 'error.json')).then(() => true, () => false)) throw fault('OWNED_FIXTURE_ERROR');
      if (await fs.stat(path.join(project, 'stopped.json')).then(() => true, () => false)) throw fault('OWNED_FIXTURE_EXITED_EARLY');
    }
  }

  async function until(checkValue, code, timeout = 15000) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      await health();
      const value = await checkValue();
      if (value) return value;
      await delay(250);
    }
    throw fault(code);
  }

  async function idleWait(deadline) {
    while (Date.now() < deadline) { await health(); await delay(Math.min(500, deadline - Date.now())); }
  }

  async function state() {
    counts.stateReads++;
    const result = await request(BASE + 'events?after=0');
    check(result.status === 200, safeCode(result.body, 'SOAK_STATE_FAILED'));
    check(result.body.instanceId === bridgeInstance, 'BRIDGE_RESTARTED_UNEXPECTEDLY');
    check(result.body.status === 'read-only' && result.body.capabilities?.read === true, result.body.errorCode || 'SOAK_SOURCE_UNAVAILABLE');
    return result.body;
  }

  async function bootstrap() {
    const result = await request('/api/bootstrap');
    check(result.status === 200 && result.body.gateway?.authenticated === true, 'DEVICE_COOKIE_REAUTH_FAILED');
    if (bridgeInstance) check(result.body.instanceId === bridgeInstance, 'BRIDGE_RESTARTED_UNEXPECTEDLY');
    else bridgeInstance = result.body.instanceId;
    const deviceId = result.body.gateway.device.id;
    if (pairDeviceId) check(deviceId === pairDeviceId, 'DEVICE_ID_CHANGED_AFTER_RESTART'); else pairDeviceId = deviceId;
    backendCsrf = result.body.csrfToken; deviceCsrf = result.body.gateway.csrfToken;
    check(typeof backendCsrf === 'string' && typeof deviceCsrf === 'string', 'SOAK_CSRF_MISSING');
    secrets.add(backendCsrf); secrets.add(deviceCsrf);
    return result.body;
  }

  async function openStream() {
    return new Promise((resolve, reject) => {
      let started = false;
      const req = https.get({ hostname: '127.0.0.1', port: gatewayPort, servername: 'localhost', ca: cert,
        rejectUnauthorized: true, agent: false, path: BASE + 'stream?after=' + lastSeq,
        headers: { Host: 'localhost', Cookie: cookie }
      }, response => {
        if (response.statusCode !== 200) { response.resume(); reject(fault('SSE_REJECTED')); return; }
        let finish;
        const closed = new Promise(done => { finish = done; });
        const current = { request: req, response, closed, expectedClose: false, lastFrame: Date.now() };
        const decoder = new StringDecoder('utf8'); let buffer = '';
        const end = () => {
          if (!current.expectedClose) streamFailure ||= 'SSE_CLOSED_UNEXPECTEDLY';
          finish();
        };
        response.once('end', end); response.once('close', end); response.once('error', end);
        response.on('data', chunk => {
          try {
            buffer += decoder.write(chunk);
            check(buffer.length <= 1024 * 1024, 'SSE_FRAME_TOO_LARGE');
            let split;
            while ((split = buffer.indexOf('\n\n')) >= 0) {
              const frame = buffer.slice(0, split); buffer = buffer.slice(split + 2);
              current.lastFrame = Date.now();
              for (const secret of secrets) check(!secret || !frame.includes(secret), 'SSE_SECRET_LEAK');
              const type = /^event: ([^\n]+)/m.exec(frame)?.[1];
              const data = frame.split('\n').filter(line => line.startsWith('data: ')).map(line => line.slice(6)).join('\n');
              if (!data) continue;
              const value = JSON.parse(data);
              if (type === 'heartbeat') { check(value.instanceId === bridgeInstance, 'SSE_INSTANCE_CHANGED'); counts.sseHeartbeats++; }
              if (type === 'transcript') {
                check(value.sourceId === PROFILE && Number.isSafeInteger(value.seq), 'SSE_SOURCE_MISMATCH');
                counts.sseTranscriptFrames++; lastSeq = Math.max(lastSeq, value.seq);
                if (sseMessages.has(value.seq)) check(JSON.stringify(sseMessages.get(value.seq)) === JSON.stringify(value), 'SSE_EVENT_CHANGED');
                else sseMessages.set(value.seq, value);
              }
            }
            if (!started) { started = true; counts.sseConnections++; req.setTimeout(0); resolve(current); }
          } catch (error) { streamFailure ||= safeCode(error, 'SSE_PROTOCOL_ERROR'); req.destroy(); if (!started) reject(fault(streamFailure)); }
        });
      });
      req.once('error', error => { if (!started) reject(fault(safeCode(error, 'SSE_START_FAILED'))); });
      req.setTimeout(10000, () => req.destroy(fault('SSE_START_TIMEOUT')));
    });
  }

  async function startGateway() {
    const store = new DeviceStore({ projectRoot: project });
    gateway = createGateway({ projectRoot: project, publicOrigin: ORIGIN, backendPort, key, cert, store });
    await gateway.listen(0);
    gatewayPort = gateway.server.address().port;
    check(gateway.server.address().address === '127.0.0.1' && ![43180, 43181].includes(gatewayPort), 'UNSAFE_GATEWAY_PORT');
    return store;
  }

  async function snapshotRead() {
    const eventsFile = path.join(project, 'events.jsonl');
    const before = await fs.readFile(eventsFile);
    const controlsBefore = (await state()).control;
    // The gateway serves terminal snapshots only for the independent lines, so
    // this read goes to the synthetic backend directly. It still runs the real
    // native screen operation and must neither type nor change control state.
    const response = await fetch('http://127.0.0.1:' + backendPort + '/api/profiles/' + PROFILE + '/screen', { signal: AbortSignal.timeout(15000) });
    const result = { status: response.status, body: await response.json() };
    check(result.status === 200 && result.body.profileId === PROFILE, safeCode(result.body, 'SOAK_SCREEN_FAILED'));
    check(result.body.screen?.text.includes('Fixture console snapshot 中文 '), 'SOAK_SCREEN_MARKER_MISSING');
    check(!/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/.test(result.body.screen.text), 'SOAK_SCREEN_CONTROL_CHARACTER');
    check((await fs.readFile(eventsFile)).equals(before), 'SCREEN_PRODUCED_INPUT_EVENTS');
    const after = (await state()).control;
    check(controlsBefore.state === after.state && JSON.stringify(controlsBefore.lastAction || null) === JSON.stringify(after.lastAction || null), 'SCREEN_CHANGED_CONTROL_STATE');
    counts.snapshots++;
  }

  async function restartGateway() {
    const oldDeviceCsrf = deviceCsrf, oldBackendCsrf = backendCsrf;
    const writes = counts.nativeSends + counts.nativeStops;
    stream.expectedClose = true;
    await gateway.close(); await stream.closed; stream = null;
    await startGateway();
    await bootstrap();
    check(deviceCsrf !== oldDeviceCsrf && backendCsrf === oldBackendCsrf, 'GATEWAY_RESTART_CSRF_INVALID');
    check(counts.nativeSends + counts.nativeStops === writes, 'GATEWAY_RESTART_INJECTED_INPUT');
    restarts.gateway++;
    stream = await openStream();
    await native({ operation: 'identify', pid: fixture.pid, expectedExe: fixture.expectedExe, expectedCreatedAt: fixture.expectedCreatedAt });
    process.stdout.write(JSON.stringify({ type: 'gateway-restarted', synthetic: true, restarts: restarts.gateway }) + '\n');
  }

  try {
    await fs.mkdir(TEMPORARY, { recursive: true });
    project = await fs.mkdtemp(path.join(TEMPORARY, 'soak-control-'));
    launchAttempted = true;
    const launched = spawnSync(PYTHON, ['-B', FIXTURE, '--launch', '--directory', project, '--session-id', sessionId,
      '--reply-delay', '4', '--duration', '1500', '--claude-prompt'], { encoding: 'utf8', windowsHide: true, shell: false, cwd: WORKSPACE, timeout: 5000 });
    launchedFixture = launched.status === 0;
    check(launchedFixture, 'OWNED_FIXTURE_LAUNCH_FAILED');
    let child;
    try { child = JSON.parse(launched.stdout); } catch { throw fault('OWNED_FIXTURE_LAUNCH_PROTOCOL'); }
    check(child.fixture === true, 'OWNED_FIXTURE_LAUNCH_PROTOCOL');
    fixture = await until(async () => {
      try { return JSON.parse(await fs.readFile(path.join(project, 'ready.json'), 'utf8')); }
      catch (error) { if (error.code === 'ENOENT') return null; throw fault('OWNED_FIXTURE_READY_INVALID'); }
    }, 'OWNED_FIXTURE_READY_TIMEOUT');
    check(fixture.fixture === true && fixture.pid === child.pid && fixture.sessionId === sessionId &&
      path.resolve(fixture.expectedExe).toLowerCase() === path.resolve(PYTHON).toLowerCase() &&
      fixture.configDir === path.join(project, 'config') && fixture.sessionFile === path.join(project, 'config', 'projects', 'fixture', sessionId + '.jsonl'),
    'OWNED_FIXTURE_IDENTITY_MISMATCH');
    await fs.mkdir(path.join(project, '.aimix-local'), { recursive: true });
    const binding = Object.freeze({ profileId: PROFILE, phase: 'read-only', pid: fixture.pid,
      executable: fixture.expectedExe, createdAt: fixture.expectedCreatedAt, configDir: fixture.configDir, sessionFile: fixture.sessionFile, sessionId });
    bridge = createBridgeServer({ projectRoot: project, directory: path.join(project, '.aimix-lab', 'run'),
      readSources: [{ id: PROFILE, label: 'Synthetic soak only', provider: 'claude', mode: 'read-only', pythonPath: PYTHON, binding }],
      controlSources: [{ id: PROFILE, mode: 'console-input', binding, approvedConsolePids: fixture.consolePids }],
      createControlSession: (selected, options) => {
        check(JSON.stringify(selected) === JSON.stringify(binding), 'OWNED_FACTORY_BINDING_MISMATCH');
        // Reads happen when the soak asks (events, stream): no background poll.
        return new ClaudeDirectControlSession(selected, { ...options, autoPoll: false, invokeNative: native,
          identify: selectedBinding => native({ operation: 'identify', pid: selectedBinding.pid, expectedExe: selectedBinding.executable, expectedCreatedAt: selectedBinding.createdAt }) });
      }
    });
    bridge.server.prependListener('request', incoming => {
      incoming.url = incoming.url.replace('/api/profiles/' + ROUTE + '/', '/api/profiles/' + PROFILE + '/');
    });
    await bridge.listen(0); backendPort = bridge.server.address().port;
    check(bridge.server.address().address === '127.0.0.1' && ![43180, 43181].includes(backendPort), 'UNSAFE_BACKEND_PORT');
    [key, cert] = await Promise.all([fs.readFile(path.join(WORKSPACE, 'tests', 'fixtures', 'tls-localhost-key.pem')),
      fs.readFile(path.join(WORKSPACE, 'tests', 'fixtures', 'tls-localhost-cert.pem'))]);
    const store = await startGateway();
    const code = await store.mintPairing({ label: 'Synthetic soak device' }); secrets.add(code.code);
    const paired = await request('/gateway/pair', { code: code.code, label: 'Synthetic soak device' });
    check(paired.status === 200, safeCode(paired.body, 'SOAK_PAIRING_FAILED'));
    cookie = paired.headers['set-cookie']?.find(value => value.startsWith('__Host-aimix_device='))?.split(';')[0];
    check(typeof cookie === 'string', 'SOAK_COOKIE_MISSING'); secrets.add(cookie.slice(cookie.indexOf('=') + 1));
    const opened = await bootstrap();
    const profile = opened.profiles.find(item => item.id === PROFILE);
    check(profile?.control?.mode === 'direct' && profile.capabilities?.write === true && profile.control.expiresAt === undefined, 'SOAK_DIRECT_CONTROL_UNAVAILABLE');
    // The retired lease API stays closed: no token is issued and nothing is typed.
    const lease = await request(BASE + 'connect', { inputReady: true });
    check(lease.status === 405 && !('controlToken' in lease.body), 'SOAK_LEASE_API_STILL_OPEN');
    stream = await openStream();
    soakStarted = Date.now(); endAt = soakStarted + minutes * 60000;
    let nextRound = soakStarted;
    process.stdout.write(JSON.stringify({ type: 'started', synthetic: true, minutes }) + '\n');
    progress = setInterval(() => {
      counts.elapsedSeconds = Math.floor((Date.now() - begun) / 1000);
      process.stdout.write(JSON.stringify({ type: 'progress', synthetic: true, counts, restarts }) + '\n');
    }, 60000);

    while (Date.now() < endAt) {
      await health();
      if (!restarts.gateway && Date.now() - soakStarted >= 8 * 60000) await restartGateway();
      if (Date.now() < nextRound) { await idleWait(Math.min(nextRound, endAt)); continue; }
      if (endAt - Date.now() < 7000) break;
      const baseline = await state();
      check(baseline.executionStatus === 'idle' && baseline.capabilities.write === true, 'SOAK_NOT_READY_FOR_NEXT_ROUND');
      await snapshotRead();
      const round = counts.rounds + 1;
      const text = '持续合成回环 ' + sessionId.slice(0, 8) + ' 第' + round + '轮 中文 😀';
      const sendId = 'soak-send-' + crypto.randomUUID();
      const sent = await request(BASE + 'messages', { text, requestId: sendId });
      check(sent.status === 202 && sent.body.requestId === sendId && !sent.body.deduplicated, safeCode(sent.body, 'SOAK_SEND_FAILED'));
      counts.sends++; counts.expectedInputEvents += (text.length + 1) * 2; sentTexts.push(text);
      let completed;
      if (round % 2 === 0) {
        await until(async () => { const value = await state(); return value.executionStatus === 'busy' && value.capabilities.stop === true && value; }, 'SOAK_BUSY_TIMEOUT');
        const stopId = 'soak-stop-' + crypto.randomUUID();
        const stopped = await request(BASE + 'stop', { requestId: stopId });
        check(stopped.status === 200 && stopped.body.requestId === stopId, safeCode(stopped.body, 'SOAK_STOP_FAILED'));
        counts.escapes++; counts.expectedInputEvents += 2;
        completed = await until(async () => { const value = await state(); return value.executionStatus === 'idle' &&
          value.control.lastAction?.requestId === stopId && value.control.lastAction.code === 'CLI_IDLE_OBSERVED' &&
          value.events.some(event => event.seq > baseline.cursor && event.role === 'assistant' && event.text === 'fixture interrupted') && value; }, 'SOAK_STOP_CONFIRM_TIMEOUT');
        counts.stopConfirmations++;
      } else {
        completed = await until(async () => { const value = await state(); return value.executionStatus === 'idle' &&
          value.control.lastAction?.requestId === sendId && value.control.lastAction.state === 'confirmed' &&
          value.events.some(event => event.seq > baseline.cursor && event.role === 'assistant' && event.text === 'fixture echo: ' + text) && value; }, 'SOAK_ECHO_TIMEOUT');
        expectedEchoes.add(text); counts.echoes++;
      }
      check(completed.events.filter(event => event.role === 'user' && event.text === text).length === 1, 'SOAK_DUPLICATE_INPUT');
      await until(() => [...sseMessages.values()].some(event => event.role === 'user' && event.text === text) && lastSeq >= completed.cursor, 'SOAK_SSE_DELIVERY_TIMEOUT');
      counts.rounds++;
      nextRound = Math.max(nextRound + 25000, Date.now() + 1000);
    }
    await idleWait(endAt);
    check(counts.rounds > 0 && counts.echoes + counts.stopConfirmations === counts.sends, 'SOAK_COUNTS_MISMATCH');
    if (minutes >= 9) check(restarts.gateway === 1 && counts.sseConnections === 2, 'SOAK_GATEWAY_RESTART_NOT_EXERCISED');
    check(counts.sseHeartbeats >= Math.max(1, Math.floor(minutes * 60 / 15) - 5), 'SOAK_HEARTBEATS_MISSING');
    const rows = (await fs.readFile(fixture.sessionFile, 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
    check(rows.every(row => row.fixture === true && row.sessionId === sessionId), 'SOAK_TRANSCRIPT_IDENTITY_MISMATCH');
    const users = rows.filter(row => row.type === 'user');
    const assistants = rows.filter(row => row.type === 'assistant').map(row => row.message.content[0].text);
    check(users.length === counts.sends && assistants.length === counts.echoes + counts.stopConfirmations, 'SOAK_TRANSCRIPT_COUNT_MISMATCH');
    for (const text of sentTexts) {
      check(users.filter(row => row.message.content === text).length === 1, 'SOAK_TRANSCRIPT_DUPLICATE_INPUT');
      check(assistants.includes('fixture echo: ' + text) === expectedEchoes.has(text), 'SOAK_INTERRUPTED_TASK_ECHOED');
    }
    const keys = (await fs.readFile(path.join(project, 'events.jsonl'), 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
    check(keys.length === counts.expectedInputEvents, 'SOAK_UNEXPECTED_INPUT_EVENTS');
    check(keys.filter(event => event.down && event.virtualKey === 13).length === counts.sends, 'SOAK_RETURN_COUNT_MISMATCH');
    check(keys.filter(event => event.down && event.virtualKey === 27).length === counts.escapes, 'SOAK_ESCAPE_COUNT_MISMATCH');
    check(!keys.some(event => event.unit === 3), 'SOAK_CTRL_C_DETECTED');
    check(counts.nativeSends === counts.sends && counts.nativeStops === counts.escapes, 'SOAK_NATIVE_REPLAY_DETECTED');
    await native({ operation: 'identify', pid: fixture.pid, expectedExe: fixture.expectedExe, expectedCreatedAt: fixture.expectedCreatedAt });
    ok = true;
  } catch (error) {
    errorCode = safeCode(error);
    process.stdout.write(JSON.stringify({ type: 'failed', synthetic: true, errorCode, counts,
      ...(project ? { evidenceDirectory: path.relative(WORKSPACE, project) } : {}) }) + '\n');
    if (project) await fs.writeFile(path.join(project, 'soak-error.json'), JSON.stringify({ synthetic: true, errorCode, counts }, null, 2)).catch(() => {});
  } finally {
    clearInterval(progress);
    if (stream) { stream.expectedClose = true; stream.request.destroy(); }
    try { await gateway?.close(); await bridge?.close(); }
    catch { ok = false; errorCode ||= 'SOAK_SERVER_CLEANUP_FAILED'; counts.cleanupFailures++; }
    if (project && launchAttempted) {
      try {
        await fs.writeFile(path.join(project, 'stop'), 'stop this owned soak fixture only');
        const deadline = Date.now() + 10000;
        let stopped = false;
        while (Date.now() < deadline) {
          stopped = await fs.stat(path.join(project, 'stopped.json')).then(() => true, () => false);
          if (stopped) break;
          await delay(50);
        }
        check(stopped || !launchedFixture, 'SOAK_FIXTURE_CLEANUP_TIMEOUT');
      } catch { ok = false; errorCode ||= 'SOAK_FIXTURE_CLEANUP_FAILED'; counts.cleanupFailures++; }
    }
    if (project && ok) {
      try {
        const resolved = await fs.realpath(project), root = await fs.realpath(TEMPORARY);
        const relative = path.relative(root, resolved);
        check(relative && !relative.startsWith('..') && !path.isAbsolute(relative) && path.basename(resolved).startsWith('soak-control-'), 'UNSAFE_SOAK_CLEANUP');
        await fs.rm(resolved, { recursive: true, force: true });
      } catch { ok = false; errorCode ||= 'SOAK_PROJECT_CLEANUP_FAILED'; counts.cleanupFailures++; }
    }
    counts.elapsedSeconds = Math.floor((Date.now() - begun) / 1000);
    const report = { synthetic: true, profile: PROFILE, control: 'direct', started, completed: new Date().toISOString(), counts, restarts, ok, errorCode };
    await saveReport(report);
    process.stdout.write(JSON.stringify({ type: 'completed', ...report }) + '\n');
  }
  return { ok, errorCode };
}

if (require.main === module) {
  let options;
  try { options = parseOptions(process.argv.slice(2)); }
  catch (error) { process.stderr.write(safeCode(error) + '\n'); process.exitCode = 1; }
  if (options?.help) process.stdout.write('node tools/soak-control.cjs [--minutes 1..20]\nDefault: 17 minutes. Synthetic hidden Windows fixture, independent loopback ports, no real AI/configuration.\n');
  else if (options) {
    const cancellation = new AbortController();
    process.once('SIGINT', () => cancellation.abort()); process.once('SIGTERM', () => cancellation.abort());
    runSoak({ ...options, signal: cancellation.signal }).then(result => { if (!result.ok) process.exitCode = 1; })
      .catch(error => { process.stderr.write(JSON.stringify({ synthetic: true, ok: false, errorCode: safeCode(error, 'SOAK_REPORT_FAILED') }) + '\n'); process.exitCode = 1; });
  }
}

module.exports = { runSoak, parseOptions };
