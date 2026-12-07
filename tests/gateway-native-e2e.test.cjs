'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const http = require('node:http');
const https = require('node:https');
const { StringDecoder } = require('node:string_decoder');
const { spawnSync } = require('node:child_process');

const workspace = path.resolve(__dirname, '..');
const temporaryRoot = path.join(__dirname, '.tmp');
const python = (process.env.AIMIX_TEST_PYTHON || require('node:path').join(require('node:os').homedir(), 'miniconda3', 'python.exe'));
const fixtureScript = path.join(workspace, 'bridge', 'native', 'fixture_console.py');
const nativeHelper = path.join(workspace, 'bridge', 'native', 'console_bridge.py');
const publicOrigin = 'https://localhost';
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

async function until(check, label, timeout = 10000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const result = await check();
    if (result) return result;
    await delay(70);
  }
  assert.fail('Timed out: ' + label);
}
async function within(promise, label, timeout = 4000) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Timed out: ' + label)), timeout); })]);
  } finally { clearTimeout(timer); }
}
function safeCode(value) {
  const code = value?.error?.code || value?.code;
  return typeof code === 'string' && /^[A-Z0-9_]{1,64}$/.test(code) ? code : 'UNCLASSIFIED';
}

test('独立HTTPS→实际bridge→自建Win32假控制台→JSONL/SSE完整闭环', {
  skip: process.platform !== 'win32' ? 'Windows native fixture only' : false,
  timeout: 45000,
}, async () => {
  const { createBridgeServer } = require('../bridge/server.cjs');
  const { PalControlSession } = require('../bridge/pal-control-session.cjs');
  const { createGateway } = require('../gateway/server.cjs');
  const { DeviceStore } = require('../gateway/device-store.cjs');

  await fs.mkdir(temporaryRoot, { recursive: true });
  const project = await fs.mkdtemp(path.join(temporaryRoot, 'gateway-native-'));
  const sessionId = crypto.randomUUID();
  let fixtureStarted = false;
  let fixture, bridge, gateway, stream;
  const nativeCalls = [];

  try {
    const launched = spawnSync(python, ['-B', fixtureScript, '--launch', '--directory', project,
      '--session-id', sessionId, '--reply-delay', '2'], {
      encoding: 'utf8', windowsHide: true, shell: false, timeout: 5000, cwd: workspace,
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
    });
    fixtureStarted = launched.status === 0;
    assert.equal(launched.status, 0, 'owned fixture launcher failed');
    const ownChild = JSON.parse(launched.stdout);
    assert.equal(ownChild.fixture, true);
    fixture = await until(async () => {
      try { return JSON.parse(await fs.readFile(path.join(project, 'ready.json'), 'utf8')); }
      catch (error) { if (error.code === 'ENOENT') return null; throw new Error('owned fixture readiness invalid'); }
    }, 'owned fixture ready');
    assert.equal(fixture.fixture, true);
    assert.equal(fixture.pid, ownChild.pid);
    assert.ok(path.resolve(fixture.expectedExe).toLowerCase() === path.resolve(python).toLowerCase(), 'only the Python fixture executable is allowed');
    assert.equal(fixture.configDir, path.join(project, 'config'));
    assert.equal(fixture.sessionFile, path.join(project, 'config', 'projects', 'fixture', sessionId + '.jsonl'));
    assert.equal(fixture.sessionId, sessionId);
    await fs.mkdir(path.join(project, '.aimix-local'), { recursive: true });

    const binding = Object.freeze({ profileId: 'pal-cli-lab', phase: 'read-only',
      pid: fixture.pid, executable: fixture.expectedExe, createdAt: fixture.expectedCreatedAt,
      configDir: fixture.configDir, sessionFile: fixture.sessionFile, sessionId });
    async function ownNative(request) {
      // This seam replaces only the production executable-name restriction.
      // Every actual helper call is locked to the exact child created above.
      assert.ok(['identify', 'probe', 'send', 'stop'].includes(request.operation));
      assert.equal(request.pid, fixture.pid, 'no other PID may reach the helper');
      assert.equal(request.expectedExe, fixture.expectedExe, 'no other executable may reach the helper');
      assert.equal(request.expectedCreatedAt, fixture.expectedCreatedAt, 'creation identity must remain exact');
      if (request.operation !== 'identify') {
        assert.deepEqual([...request.approvedConsolePids].sort((a, b) => a - b), [...fixture.consolePids].sort((a, b) => a - b));
      }
      nativeCalls.push(request.operation);
      const result = spawnSync(python, ['-I', '-B', nativeHelper], {
        input: JSON.stringify(request) + '\n', encoding: 'utf8', windowsHide: true,
        shell: false, timeout: 7000, cwd: workspace,
      });
      let body;
      try { body = JSON.parse(result.stdout); } catch { assert.fail('owned native helper returned invalid metadata'); }
      assert.equal(result.status, 0, 'owned native operation failed: ' + safeCode(body));
      assert.equal(body.ok, true);
      return body;
    }
    const readSources = [{ id: 'pal-cli-lab', label: 'Owned TLS fixture', mode: 'read-only', provider: 'claude', pythonPath: python, binding }];
    const controlSources = [{ id: 'pal-cli-lab', mode: 'console-input', binding, approvedConsolePids: fixture.consolePids }];
    const createControlSession = (selected, options) => {
      assert.deepEqual(selected, binding);
      return new PalControlSession(selected, { ...options,
        identify: selectedBinding => ownNative({ operation: 'identify', pid: selectedBinding.pid,
          expectedExe: selectedBinding.executable, expectedCreatedAt: selectedBinding.createdAt }),
        invokeNative: ownNative,
      });
    };
    // Explicit synthetic sources only: no loadReadSources/loadControlSources,
    // real private config, real-session discovery, or baseline-file reads.
    bridge = createBridgeServer({ projectRoot: project, directory: path.join(project, '.aimix-lab', 'run'),
      readSources, controlSources, createControlSession });
    // Use the lab route to exercise the historical console lease protocol in
    // this isolated process. The public gateway always refuses the retired ID.
    bridge.server.prependListener('request', request => {
      request.url = request.url.replace('/api/profiles/lab-claude/', '/api/profiles/pal-cli-lab/');
    });
    await bridge.listen(0);
    const backendPort = bridge.server.address().port;
    assert.equal(bridge.server.address().address, '127.0.0.1');
    assert.notEqual(backendPort, 43180, 'the current app backend must not be used');

    const [key, cert] = await Promise.all([
      fs.readFile(path.join(__dirname, 'fixtures', 'tls-localhost-key.pem')),
      fs.readFile(path.join(__dirname, 'fixtures', 'tls-localhost-cert.pem')),
    ]);
    const store = new DeviceStore({ projectRoot: project });
    gateway = createGateway({ projectRoot: project, publicOrigin, backendPort, key, cert, store });
    assert.equal(gateway.deviceStore, store);
    await gateway.listen(0);
    const gatewayPort = gateway.server.address().port;
    assert.equal(gateway.server.address().address, '127.0.0.1');
    assert.notEqual(gatewayPort, 43181, 'the current gateway must not be used');

    let cookie = ''; let backendCsrf = ''; let deviceCsrf = '';
    function jsonRequest(target, { data, direct = false, extraHeaders = {} } = {}) {
      return new Promise((resolve, reject) => {
        const isPost = data !== undefined;
        const bytes = isPost ? Buffer.from(JSON.stringify(data)) : undefined;
        const headers = direct ? {
          Host: '127.0.0.1:' + backendPort,
          ...(isPost ? { Origin: 'http://127.0.0.1:' + backendPort, 'X-AImix-CSRF': backendCsrf } : {}),
        } : {
          Host: 'localhost', ...(cookie ? { Cookie: cookie } : {}),
          ...(isPost ? { Origin: publicOrigin, 'X-AImix-CSRF': backendCsrf, 'X-AImix-Device-CSRF': deviceCsrf } : {}),
        };
        if (bytes) { headers['Content-Type'] = 'application/json'; headers['Content-Length'] = bytes.length; }
        Object.assign(headers, extraHeaders);
        const transport = direct ? http : https;
        const req = transport.request({ hostname: '127.0.0.1', port: direct ? backendPort : gatewayPort,
          path: target, method: isPost ? 'POST' : 'GET', headers, agent: false,
          ...(direct ? {} : { servername: 'localhost', ca: cert, rejectUnauthorized: true }),
        }, response => {
          const chunks = []; let size = 0;
          response.on('data', chunk => { size += chunk.length; if (size > 1024 * 1024) req.destroy(new Error('synthetic response exceeded bound')); else chunks.push(chunk); });
          response.once('error', reject);
          response.once('end', () => {
            let body;
            try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
            catch { reject(new Error('expected JSON from synthetic chain')); return; }
            resolve({ status: response.statusCode, body, headers: response.headers });
          });
        });
        req.once('error', reject);
        req.setTimeout(10000, () => req.destroy(new Error('synthetic chain timeout')));
        req.end(bytes);
      });
    }

    assert.equal((await jsonRequest('/api/bootstrap')).status, 401);
    const code = await store.mintPairing({ label: 'TLS native fixture phone' });
    const paired = await jsonRequest('/gateway/pair', { data: { code: code.code, label: 'TLS native fixture phone' } });
    assert.equal(paired.status, 200, safeCode(paired.body));
    assert.equal(paired.body.ok, true);
    const header = paired.headers['set-cookie']?.find(value => value.startsWith('__Host-aimix_device='));
    assert.ok(typeof header === 'string', 'device cookie must be present');
    assert.ok(/; HttpOnly(?:;|$)/i.test(header) && /; Secure(?:;|$)/i.test(header) && /; SameSite=Strict(?:;|$)/i.test(header));
    cookie = header.split(';')[0];
    const bootstrap = await jsonRequest('/api/bootstrap');
    assert.equal(bootstrap.status, 200, safeCode(bootstrap.body));
    assert.equal(bootstrap.body.gateway.authenticated, true);
    backendCsrf = bootstrap.body.csrfToken;
    deviceCsrf = bootstrap.body.gateway.csrfToken;
    assert.ok(typeof backendCsrf === 'string' && backendCsrf.length > 0);
    assert.ok(typeof deviceCsrf === 'string' && /^[A-Za-z0-9_-]{43}$/.test(deviceCsrf));
    const profile = bootstrap.body.profiles.find(item => item.id === 'pal-cli-lab');
    assert.equal(profile.control.available, true);

    const writesBeforeProtected = nativeCalls.filter(operation => ['send', 'stop'].includes(operation)).length;
    for (const direct of [false, true]) {
      for (const action of ['events', 'stream']) {
        assert.equal((await jsonRequest('/api/profiles/claude-moss/' + action, { direct })).status, 403);
      }
      for (const action of ['connect', 'messages', 'stop', 'disconnect', 'renew']) {
        assert.equal((await jsonRequest('/api/profiles/claude-moss/' + action, { direct, data: {} })).status, 403);
      }
    }
    assert.equal(nativeCalls.filter(operation => ['send', 'stop'].includes(operation)).length, writesBeforeProtected);

    const connected = await jsonRequest('/api/profiles/lab-claude/connect', { data: { inputReady: true } });
    assert.equal(connected.status, 200, safeCode(connected.body));
    const controlToken = connected.body.controlToken;
    assert.ok(typeof controlToken === 'string' && controlToken.length > 0, 'controller token must exist');

    stream = await new Promise((resolve, reject) => {
      let started = false;
      const request = https.get({ hostname: '127.0.0.1', port: gatewayPort, servername: 'localhost', ca: cert,
        rejectUnauthorized: true, agent: false, path: '/api/profiles/lab-claude/stream?after=0',
        headers: { Host: 'localhost', Cookie: cookie },
      }, response => {
        if (response.statusCode !== 200) { response.resume(); reject(new Error('synthetic SSE rejected')); return; }
        let finish;
        const closed = new Promise(done => { finish = done; });
        const decoder = new StringDecoder('utf8');
        const state = { request, response, closed, text: '' };
        response.once('end', finish); response.once('close', finish); response.once('error', finish);
        response.on('data', chunk => {
          state.text += decoder.write(chunk);
          if (state.text.length > 1024 * 1024) { request.destroy(); reject(new Error('synthetic SSE bound exceeded')); return; }
          if (!started) { started = true; request.setTimeout(0); resolve(state); }
        });
      });
      request.once('error', error => { if (!started) reject(error); });
      request.setTimeout(5000, () => request.destroy(new Error('synthetic SSE timeout')));
    });

    const text = 'HTTPS 原生回环 ' + sessionId.slice(0, 8) + '：中文与表情 😀';
    const requestId = 'tls-native-' + crypto.randomUUID();
    const sent = await jsonRequest('/api/profiles/lab-claude/messages', { data: { text, requestId, controlToken } });
    assert.equal(sent.status, 202, safeCode(sent.body));
    assert.equal(sent.body.code, 'INPUT_QUEUED');
    assert.equal(sent.body.acknowledged, false);
    const completed = await until(async () => {
      const result = await jsonRequest('/api/profiles/lab-claude/events');
      assert.equal(result.status, 200, safeCode(result.body));
      return result.body.events.some(event => event.role === 'assistant' && event.text === 'fixture echo: ' + text) &&
        result.body.executionStatus === 'idle' && result.body;
    }, 'HTTPS transcript confirms owned console echo');
    assert.equal(completed.events.filter(event => event.role === 'user' && event.text === text).length, 1);
    assert.equal(completed.control.lastAction.requestId, requestId);
    assert.equal(completed.control.lastAction.state, 'confirmed');
    await until(() => stream.text.includes('fixture echo: ' + text), 'echo reaches HTTPS SSE');

    const secondText = 'HTTPS 停止回环 ' + sessionId.slice(0, 8);
    const second = await jsonRequest('/api/profiles/lab-claude/messages', {
      data: { text: secondText, requestId: 'tls-stop-send-' + crypto.randomUUID(), controlToken },
    });
    assert.equal(second.status, 202, safeCode(second.body));
    await until(async () => {
      const result = await jsonRequest('/api/profiles/lab-claude/events');
      return result.body.executionStatus === 'busy' && result.body.capabilities?.stop;
    }, 'owned fixture confirmed busy');
    const stop = await jsonRequest('/api/profiles/lab-claude/stop', { data: { requestId: 'tls-stop-' + crypto.randomUUID(), controlToken } });
    assert.equal(stop.status, 200, safeCode(stop.body));
    assert.equal(stop.body.code, 'STOP_QUEUED');
    assert.equal(stop.body.acknowledged, false);
    const interrupted = await until(async () => {
      const result = await jsonRequest('/api/profiles/lab-claude/events');
      return result.body.executionStatus === 'idle' && result.body.events.some(event => event.text === 'fixture interrupted') && result.body;
    }, 'owned fixture interruption confirmed');
    assert.equal(interrupted.control.lastAction.code, 'CLI_IDLE_OBSERVED');
    await until(() => stream.text.includes('fixture interrupted'), 'interruption reaches HTTPS SSE');

    const rows = (await fs.readFile(fixture.sessionFile, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    assert.equal(rows.filter(row => row.type === 'user').length, 2);
    assert.equal(rows.filter(row => row.type === 'assistant').length, 2);
    assert.ok(rows.every(row => row.fixture === true && row.sessionId === sessionId));
    assert.equal(rows.some(row => row.type === 'assistant' && row.message.content[0].text === 'fixture echo: ' + secondText), false);
    const keys = (await fs.readFile(path.join(project, 'events.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    assert.equal(keys.filter(event => event.virtualKey === 27 && event.down).length, 1);
    assert.ok(keys.filter(event => event.virtualKey === 27).every(event => event.scanCode > 0));
    assert.equal(keys.some(event => event.unit === 3), false, 'no Ctrl+C input');
    assert.equal(nativeCalls.filter(operation => operation === 'send').length, 2);
    assert.equal(nativeCalls.filter(operation => operation === 'stop').length, 1);
    for (const secret of [code.code, cookie.slice(cookie.indexOf('=') + 1), controlToken, backendCsrf, deviceCsrf]) {
      assert.equal(stream.text.includes(secret), false, 'SSE must not expose pairing or control credentials');
    }

    const writesBeforeLogout = nativeCalls.filter(operation => ['send', 'stop'].includes(operation)).length;
    const loggedOut = await jsonRequest('/gateway/logout', { data: {} });
    assert.equal(loggedOut.status, 200, safeCode(loggedOut.body));
    assert.equal(loggedOut.body.ok, true);
    assert.ok(loggedOut.headers['set-cookie']?.some(value => value.startsWith('__Host-aimix_device=;') && /Max-Age=0/.test(value)));
    await within(stream.closed, 'logout closes paired SSE');
    assert.equal((await jsonRequest('/api/bootstrap')).status, 401);
    assert.equal((await jsonRequest('/api/profiles/lab-claude/events')).status, 401);
    assert.equal((await jsonRequest('/api/profiles/lab-claude/messages', { data: { text: '不得转发', requestId: 'after-logout-' + sessionId, controlToken } })).status, 401);
    assert.equal(nativeCalls.filter(operation => ['send', 'stop'].includes(operation)).length, writesBeforeLogout);
    await ownNative({ operation: 'identify', pid: fixture.pid, expectedExe: fixture.expectedExe, expectedCreatedAt: fixture.expectedCreatedAt });
  } finally {
    stream?.request.destroy();
    if (stream) await within(stream.closed, 'owned SSE cleanup').catch(() => {});
    await gateway?.close();
    await bridge?.close();
    if (fixtureStarted) {
      await fs.writeFile(path.join(project, 'stop'), 'stop only this test-owned fixture');
      await until(async () => fs.stat(path.join(project, 'stopped.json')).then(() => true, () => false), 'owned fixture shutdown');
    }
    const resolved = await fs.realpath(project);
    const relative = path.relative(await fs.realpath(temporaryRoot), resolved);
    assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative));
    assert.match(path.basename(resolved), /^gateway-native-/);
    await fs.rm(resolved, { recursive: true, force: true });
  }
});
