'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const http = require('node:http');
const https = require('node:https');
const { DeviceStore } = require('../gateway/device-store.cjs');
const { createGateway, routeFor } = require('../gateway/server.cjs');

test('paired Codex history listing accepts only the read-only local directory query', () => {
  const route = (method, path) => routeFor(method, new URL(path, 'https://example.test'));
  for (const query of ['?older=1','?older=1&cursor=x%7C2']) assert.equal(route('GET','/api/codex/conversations'+query).stream,false);
  for (const query of ['?older=1&archived=1','?older=1&cursor=a%00','?older=1&cursor=a&cursor=b','?cursor=x']) {
    assert.throws(()=>route('GET','/api/codex/conversations'+query),{code:'INVALID_QUERY'});
  }
  assert.throws(()=>route('POST','/api/codex/conversations/select?older=1'),{code:'INVALID_QUERY'});
});

test('gateway drops retired OpenAI chat routes before forwarding', () => {
  const route = (method, target) => routeFor(method, new URL(target, 'https://example.test'));
  for (const target of ['/openai.html', '/src/openai-tools-ui.js', '/api/openai/conversations']) {
    assert.throws(() => route('GET', target), { code: 'NOT_FOUND' });
  }
  assert.throws(() => route('POST', '/api/openai/conversations'), { code: 'NOT_FOUND' });
  const chat = '/api/profiles/openai-11111111-1111-4111-8111-111111111111';
  assert.throws(() => route('GET', chat + '/events'), { code: 'PROTECTED_PROFILE' });
  assert.throws(() => route('POST', chat + '/messages'), { code: 'PROTECTED_PROFILE' });
});

test('both independent accounts and their exact window routes pass through the paired gateway', () => {
  const route = (method, target) => routeFor(method, new URL(target, 'https://example.test'));
  for (const account of ['claude-xx', 'claude-line02']) {
    const app = '/api/apps/' + account;
    assert.equal(route('GET', app + '/start-options').stream, false);
    assert.equal(route('GET', app + '/conversations').stream, false);
    assert.equal(route('POST', app + '/start').stream, false);
    const window = '/api/profiles/' + account + '--' + 'a'.repeat(24);
    assert.equal(route('GET', window + '/events').stream, false);
    assert.equal(route('POST', window + '/answer').timeoutMs, 80000);
    assert.throws(() => route('POST', window + '/renew'), { code: 'PROTECTED_PROFILE' });
  }
  for (const bad of ['claude-xx--abc', 'claude-line02--abc', 'claude-line02--' + 'b'.repeat(25), 'claude-spare--' + 'a'.repeat(24)]) {
    assert.throws(() => route('POST', '/api/profiles/' + bad + '/messages'), { code: 'PROTECTED_PROFILE' });
  }
});

test('only real Codex stop and answer routes receive the desktop interaction deadline', () => {
  const target = 'codex-11111111-1111-4111-8111-111111111111';
  const route = (profile, action) => new URL('/api/profiles/' + profile + '/' + action, 'https://example.test');
  assert.equal(routeFor('POST', route(target, 'stop')).timeoutMs, 110000);
  assert.equal(routeFor('POST', route(target, 'answer')).timeoutMs, 155000);
  assert.equal(routeFor('POST', route('claude-xx', 'answer')).timeoutMs, 80000);
  assert.equal(routeFor('POST', route('claude-xx--' + 'a'.repeat(24), 'answer')).timeoutMs, 80000);
  assert.throws(() => routeFor('GET', route(target, 'answer')), { code: 'METHOD_NOT_ALLOWED' });
  for (const [profile, action] of [[target, 'messages'], ['claude-xx', 'stop'], ['lab-codex', 'stop']]) {
    assert.equal(routeFor('POST', route(profile, action)).timeoutMs, undefined);
  }
  assert.throws(() => routeFor('GET', route(target, 'stop')), { code: 'METHOD_NOT_ALLOWED' });
});

const PROJECT = path.resolve(__dirname, '..');
const TEMPORARY = path.join(__dirname, '.tmp');
const ORIGIN = 'https://localhost';
const BACKEND_CSRF = 'synthetic-backend-csrf';
const COOKIE = '__Host-aimix_device';
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

async function until(read, label, timeout = 5000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await read();
    if (value) return value;
    await delay(15);
  }
  assert.fail('Timed out: ' + label);
}

async function within(promise, label, timeout = 3000) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Timed out: ' + label)), timeout);
    })]);
  } finally { clearTimeout(timer); }
}

function fakeBackend() {
  const calls = [];
  const sockets = new Set();
  const streams = new Set();
  let dropNextPost = false;
  let palBound = false;
  const server = http.createServer(async (request, response) => {
    const call = { method: request.method, path: request.url, headers: { ...request.headers }, body: null };
    calls.push(call);
    try {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const raw = Buffer.concat(chunks).toString('utf8');
      if (raw) call.body = JSON.parse(raw);
      if (request.method === 'POST' && dropNextPost) {
        dropNextPost = false;
        request.socket.destroy();
        return;
      }
      if (request.method === 'POST' && request.headers['x-aimix-csrf'] !== BACKEND_CSRF) {
        response.writeHead(403, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ error: { code: 'BACKEND_CSRF_REQUIRED' } }));
        return;
      }
      if (request.url.startsWith('/api/profiles/claude-xx/') && !palBound) {
        response.writeHead(403, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ error: { code: 'PROTECTED_PROFILE', message: 'Synthetic bridge has no explicit Pal binding.' } }));
        return;
      }
      if (request.url === '/api/bootstrap') {
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({
          mode: 'lab', instanceId: 'synthetic-backend', csrfToken: BACKEND_CSRF,
          profiles: [{ id: 'lab-claude', kind: 'fixture', status: 'ready', label: '合成后端' }],
          gateway: { authenticated: false, csrfToken: 'must-be-replaced' },
        }));
      } else if (/\/stream(?:\?|$)/.test(request.url)) {
        response.writeHead(200, { 'Content-Type': 'text/event-stream' });
        streams.add(response);
        response.once('close', () => streams.delete(response));
        response.write('id: 1\nevent: transcript\ndata: ' + JSON.stringify({ seq: 1, sourceId: request.url.split('/')[3], text: 'synthetic event' }) + '\n\n');
      } else if (request.url.startsWith('/src/')) {
        response.writeHead(200, { 'Content-Type': 'text/javascript', 'Set-Cookie': 'untrusted-upstream-cookie=not-forwarded' });
        response.end('// synthetic static response');
      } else {
        response.writeHead(request.method === 'POST' ? 202 : 200, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ ok: true, status: 'ready', events: [], cursor: 0, instanceId: 'synthetic-backend' }));
      }
    } catch { response.destroy(); }
  });
  server.on('connection', socket => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)); });
  return {
    calls, streams, server,
    set dropNextPost(value) { dropNextPost = value; },
    set palBound(value) { palBound = value; },
    async listen() {
      await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
      const port = server.address().port;
      assert.notEqual(port, 43180, 'test must never use the running application backend');
      return port;
    },
    async close() {
      for (const response of streams) response.destroy();
      for (const socket of sockets) socket.destroy();
      await new Promise(resolve => server.close(resolve));
    },
  };
}

test('HTTPS gateway 使用显式测试CA和独立假后端验证；不访问真实app/AI', { timeout: 45000 }, async t => {
  await fs.mkdir(TEMPORARY, { recursive: true });
  const projectRoot = await fs.mkdtemp(path.join(TEMPORARY, 'gateway-https-'));
  const key = await fs.readFile(path.join(__dirname, 'fixtures', 'tls-localhost-key.pem'));
  const cert = await fs.readFile(path.join(__dirname, 'fixtures', 'tls-localhost-cert.pem'));
  let clock = Date.now();
  const store = new DeviceStore({ projectRoot, now: () => clock, deviceTtlMs: 30 * 24 * 60 * 60 * 1000 });
  const backend = fakeBackend();
  let gateway;
  try {
    const backendPort = await backend.listen();
    gateway = createGateway({ projectRoot: PROJECT, publicOrigin: ORIGIN, backendPort, key, cert, store, now: () => clock });
    assert.equal(gateway.deviceStore, store, 'only the injected synthetic device store may be used');
    await gateway.listen(0);
    assert.equal(gateway.server.address().address, '127.0.0.1');
    const port = gateway.server.address().port;
    assert.notEqual(port, 43181, 'test uses an independent ephemeral HTTPS listener');

    function request(target, { method = 'GET', data, rawBody, headers = {}, ca = cert, servername = 'localhost' } = {}) {
      return new Promise((resolve, reject) => {
        const bytes = rawBody === undefined ? (data === undefined ? undefined : Buffer.from(JSON.stringify(data))) : Buffer.from(rawBody);
        let finished = false;
        const done = value => { if (!finished) { finished = true; resolve(value); } };
        const req = https.request({ hostname: '127.0.0.1', port, servername, ca, rejectUnauthorized: true,
          path: target, method, agent: false,
          headers: { Host: 'localhost', ...(bytes ? { 'Content-Type': 'application/json', 'Content-Length': bytes.length } : {}), ...headers },
        }, response => {
          const chunks = []; let total = 0;
          response.on('data', chunk => { total += chunk.length; if (total > 1024 * 1024) return req.destroy(new Error('test response too large')); chunks.push(chunk); });
          response.once('error', reject);
          response.once('end', () => {
            const text = Buffer.concat(chunks).toString('utf8'); let body = null;
            try { body = JSON.parse(text); } catch { /* HTML/CSS/JS are intentional. */ }
            done({ status: response.statusCode, headers: response.headers, text, body });
          });
        });
        const rawReply = (response, socket) => { socket.destroy(); done({ status: response.statusCode, headers: response.headers, text: '', body: null }); };
        req.once('connect', rawReply); req.once('upgrade', rawReply);
        req.once('error', error => { if (!finished) { finished = true; reject(error); } });
        req.setTimeout(5000, () => req.destroy(new Error('synthetic request timeout')));
        req.end(bytes);
      });
    }

    async function pair(label = '测试手机') {
      const issued = await store.mintPairing({ label });
      const response = await request('/gateway/pair', { method: 'POST', data: { code: issued.code, label }, headers: { Origin: ORIGIN } });
      assert.equal(response.status, 200, response.text);
      assert.deepEqual(response.body, { ok: true });
      const setCookie = response.headers['set-cookie']?.find(value => value.startsWith(COOKIE + '='));
      assert.ok(setCookie);
      const cookie = setCookie.split(';')[0];
      const token = cookie.slice(COOKIE.length + 1);
      assert.match(token, /^[A-Za-z0-9_-]{43}$/);
      assert.match(setCookie, /; HttpOnly(?:;|$)/i);
      assert.match(setCookie, /; Secure(?:;|$)/i);
      assert.match(setCookie, /; SameSite=Strict(?:;|$)/i);
      assert.match(setCookie, /; Path=\/(?:;|$)/i);
      assert.doesNotMatch(setCookie, /; Domain=/i);
      const bootstrap = await request('/api/bootstrap', { headers: { Cookie: cookie } });
      assert.equal(bootstrap.status, 200, bootstrap.text);
      assert.equal(bootstrap.body.gateway.authenticated, true);
      assert.equal(bootstrap.body.gateway.transport, 'pc-tls');
      assert.match(bootstrap.body.gateway.csrfToken, /^[A-Za-z0-9_-]{43}$/);
      assert.deepEqual(Object.keys(bootstrap.body.gateway.device).sort(), ['createdAt', 'expiresAt', 'id', 'label']);
      assert.equal(bootstrap.text.includes(token), false);
      assert.equal(bootstrap.text.includes('tokenHash'), false);
      return { cookie, token, code: issued.code, device: bootstrap.body.gateway.device,
        csrf: bootstrap.body.gateway.csrfToken, backendCsrf: bootstrap.body.csrfToken };
    }

    function writeHeaders(device, override = {}) {
      return { Cookie: device.cookie, Origin: ORIGIN, 'X-AImix-Device-CSRF': device.csrf, 'X-AImix-CSRF': device.backendCsrf, ...override };
    }

    function openStream(device, profileId = 'lab-claude') {
      return new Promise((resolve, reject) => {
        let initial = false;
        const req = https.get({ hostname: '127.0.0.1', port, servername: 'localhost', ca: cert,
          rejectUnauthorized: true, agent: false, path: '/api/profiles/' + profileId + '/stream?after=0',
          headers: { Host: 'localhost', Cookie: device.cookie },
        }, response => {
          if (response.statusCode !== 200) { response.resume(); reject(new Error('stream rejected: ' + response.statusCode)); return; }
          let close;
          const closed = new Promise(done => { close = done; });
          response.once('end', close); response.once('close', close); response.once('error', close);
          response.on('data', () => {
            if (!initial) { initial = true; req.setTimeout(0); resolve({ request: req, response, closed }); }
          });
        });
        req.once('error', error => { if (!initial) reject(error); });
        req.setTimeout(5000, () => req.destroy(new Error('stream startup timeout')));
      });
    }

    let device;
    await t.test('只有配对首屏及配对资源公开；未认证数据均拒绝且不接触backend', async () => {
      const before = backend.calls.length;
      assert.equal((await request('/')).status, 200);
      assert.equal((await request('/gateway/pair.css')).status, 200);
      assert.equal((await request('/gateway/pair.js')).status, 200);
      for (const asset of ['/manifest.webmanifest', '/sw.js', '/offline.html', '/src/offline.css', '/assets/app-icon.svg']) {
        const result = await request(asset);
        assert.equal(result.status, 200, asset);
        assert.equal(result.headers['cache-control'], 'no-store');
      }
      for (const target of ['/src/app.js', '/api/bootstrap', '/api/health', '/api/profiles/lab-claude/events', '/api/profiles/lab-claude/stream', '/api/profiles/claude-spare/events', '/api/profiles/claude-spare/screen', '/api/codex/conversations']) {
        const result = await request(target);
        assert.equal(result.status, 401, target);
        assert.equal(result.body.error.code, 'DEVICE_AUTH_REQUIRED');
      }
      assert.equal(backend.calls.length, before);
    });

    await t.test('TLS真正校验证书和主机名，测试未关闭安全校验', async () => {
      await assert.rejects(request('/', { ca: [] }), error => /CERT|SELF_SIGNED|ISSUER|VERIFY/.test(error.code || ''));
      await assert.rejects(request('/', { servername: 'wrong-host.invalid' }), error => error.code === 'ERR_TLS_CERT_ALTNAME_INVALID');
    });

    await t.test('一次配对、严格cookie属性、bootstrap设备凭据；配对码不可重用', async () => {
      device = await pair();
      const repeated = await request('/gateway/pair', { method: 'POST', data: { code: device.code, label: '重复配对' }, headers: { Origin: ORIGIN } });
      assert.equal(repeated.status, 403);
      assert.equal(repeated.body.error.code, 'PAIRING_CODE_INVALID');
      const duplicateCookie = await request('/api/bootstrap', { headers: { Cookie: device.cookie + '; ' + COOKIE + '=invalid' } });
      assert.equal(duplicateCookie.status, 401);
      const staticFile = await request('/src/app.js', { headers: { Cookie: device.cookie } });
      assert.equal(staticFile.status, 200);
      assert.equal(staticFile.headers['set-cookie'], undefined, 'upstream must not replace device cookies');
    });

    await t.test('Host/Origin验证与双CSRF，鉴权后只向固定loopback地址转发干净头部', async () => {
      const before = backend.calls.length;
      assert.equal((await request('/api/bootstrap', { headers: { Host: 'evil.invalid', Cookie: device.cookie } })).status, 403);
      assert.equal((await request('/api/bootstrap', { headers: { Origin: 'https://evil.invalid', Cookie: device.cookie } })).status, 403);
      assert.equal((await request('/gateway/pair', { method: 'POST', data: { code: 'not-used' } })).status, 403);
      const payload = { text: '只送给合成backend', requestId: 'gateway-synthetic-01' };
      const target = '/api/profiles/lab-claude/messages';
      const noDeviceCsrf = writeHeaders(device); delete noDeviceCsrf['X-AImix-Device-CSRF'];
      const noOriginalCsrf = writeHeaders(device); delete noOriginalCsrf['X-AImix-CSRF'];
      assert.equal((await request(target, { method: 'POST', data: payload, headers: noDeviceCsrf })).status, 403);
      assert.equal((await request(target, { method: 'POST', data: payload, headers: noOriginalCsrf })).status, 403);
      assert.equal(backend.calls.length, before);
      const invalidOriginal = await request(target, { method: 'POST', data: payload, headers: writeHeaders(device, { 'X-AImix-CSRF': 'invalid-original' }) });
      assert.equal(invalidOriginal.status, 403);
      assert.equal(invalidOriginal.body.error.code, 'BACKEND_CSRF_REQUIRED');
      const sent = await request(target, { method: 'POST', data: payload, headers: writeHeaders(device, {
        Cookie: device.cookie + '; other_secret=CANARY_COOKIE', Authorization: 'Bearer CANARY_AUTH',
        'X-Forwarded-For': '198.51.100.5', 'X-Forwarded-Host': 'evil.invalid', 'X-Forwarded-Proto': 'http',
        'X-AImix-Device-Id': 'forged', 'X-AImix-Internal-Caller': 'forged',
      }) });
      assert.equal(sent.status, 202, sent.text);
      const forwarded = backend.calls.at(-1);
      assert.deepEqual(forwarded.body, payload);
      assert.equal(forwarded.headers.host, '127.0.0.1:' + backendPort);
      assert.equal(forwarded.headers.origin, 'http://127.0.0.1:' + backendPort);
      assert.equal(forwarded.headers['x-aimix-csrf'], BACKEND_CSRF);
      for (const name of ['cookie', 'authorization', 'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'x-aimix-device-id', 'x-aimix-internal-caller', 'x-aimix-device-csrf']) assert.equal(forwarded.headers[name], undefined, name);
    });

    await t.test('历史分页仅转发有界事件游标，不扩大实时流或控制请求', async () => {
      for (const query of ['limit=200', 'before=900&limit=200', 'after=500&limit=200']) {
        const target = '/api/profiles/lab-claude/events?' + query;
        assert.equal((await request(target, { headers: { Cookie: device.cookie } })).status, 200);
        assert.equal(backend.calls.at(-1).path, target);
      }
      const before = backend.calls.length;
      for (const suffix of ['events?limit=501', 'events?limit=0', 'events?before=8&after=2', 'events?limit=2&limit=3', 'stream?limit=200', 'events?before=-1']) {
        assert.equal((await request('/api/profiles/lab-claude/' + suffix, { headers: { Cookie: device.cookie } })).status, 400);
      }
      assert.equal(backend.calls.length, before);
    });

    await t.test('恢复模式仍需配对和同源，只向已有事件读取路由转发一次', async () => {
      const target = '/api/profiles/lab-claude/events?after=500&recover=1';
      let before = backend.calls.length;
      assert.equal((await request(target)).status, 401);
      assert.equal((await request(target, { headers: { Cookie: device.cookie, Origin: 'https://evil.invalid' } })).status, 403);
      assert.equal(backend.calls.length, before);
      assert.equal((await request(target, { headers: { Cookie: device.cookie } })).status, 200);
      assert.equal(backend.calls.length, before + 1);
      assert.equal(backend.calls.at(-1).path, target);
      assert.equal(backend.calls.at(-1).method, 'GET');
      before = backend.calls.length;
      for (const suffix of ['events?recover=1', 'events?after=1&recover=01', 'events?after=1&recover=1&limit=128',
        'events?after=1&recover=1&before=2', 'events?after=1&recover=1&recover=1', 'stream?after=1&recover=1']) {
        assert.equal((await request('/api/profiles/lab-claude/' + suffix, { headers: { Cookie: device.cookie } })).status, 400);
      }
      assert.equal((await request('/api/profiles/lab-claude/messages?recover=1&after=1', {
        method: 'POST', data: { text: 'never forwarded', requestId: 'invalid-recovery' }, headers: writeHeaders(device) })).status, 400);
      assert.equal(backend.calls.length, before);
    });

    await t.test('管理路径、任意账号或PID目标、CONNECT和Upgrade不能进入backend', async () => {
      const before = backend.calls.length;
      for (const target of ['/gateway/admin', '/gateway/mint', '/gateway/devices', '/.aimix-local/gateway/devices.json', '/api/native/send', '/api/profiles/lab-claude/pid/1234', '/api/profiles/claude-other20/events', '/api/profiles/claude-spare/pid/1234']) {
        const result = await request(target, { headers: { Cookie: device.cookie } });
        assert.ok([403, 404].includes(result.status), target + ': ' + result.status);
      }
      assert.equal((await request('/api/profiles/claude-unknown/messages', { method: 'POST', data: {}, headers: writeHeaders(device) })).status, 403);
      const absolute = await request('https://not-a-real-destination.invalid/api/bootstrap', { headers: { Cookie: device.cookie } });
      assert.ok([400, 403].includes(absolute.status));
      assert.ok([400, 403, 405].includes((await request('unused.invalid:443', { method: 'CONNECT', headers: { Cookie: device.cookie } })).status));
      const upgrade = await request('/api/bootstrap', { headers: { Cookie: device.cookie, Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==' } });
      assert.ok([400, 403, 405, 426].includes(upgrade.status));
      assert.equal(backend.calls.length, before);
    });

    await t.test('Codex directory and UUID profiles use the same pairing and dual-CSRF boundary', async () => {
      const profile = 'codex-11111111-1111-4111-8111-111111111111';
      const before = backend.calls.length;
      assert.equal((await request('/api/codex/conversations', { headers: { Cookie: device.cookie } })).status, 200);
      const body = { threadId: profile.slice(6) };
      assert.equal((await request('/api/codex/conversations/select', { method: 'POST', data: body, headers: writeHeaders(device) })).status, 202);
      const withoutDeviceCsrf = writeHeaders(device); delete withoutDeviceCsrf['X-AImix-Device-CSRF'];
      assert.equal((await request('/api/codex/conversations/create', { method: 'POST', data: { requestId: 'new-synthetic', prompt: 'synthetic' }, headers: withoutDeviceCsrf })).status, 403);
      assert.equal((await request('/api/profiles/' + profile + '/events?after=0', { headers: { Cookie: device.cookie } })).status, 200);
      assert.equal((await request('/api/profiles/' + profile + '/stop', { method: 'POST', data: { requestId: 'stop-synthetic' }, headers: writeHeaders(device) })).status, 202);
      assert.equal((await request('/api/profiles/' + profile + '/acknowledge', { method: 'POST', data: { requestId: 'stop-synthetic' }, headers: writeHeaders(device) })).status, 202);
      assert.equal((await request('/api/profiles/lab-claude/acknowledge', { method: 'POST', data: { requestId: 'stop-synthetic' }, headers: writeHeaders(device) })).status, 405);
      assert.equal((await request('/api/profiles/codex-claude-spare/stop', { method: 'POST', data: {}, headers: writeHeaders(device) })).status, 403);
      assert.equal((await request('/api/codex/conversations?pipe=forged', { headers: { Cookie: device.cookie } })).status, 400);
      assert.equal((await request('/api/profiles/' + profile + '/screen', { headers: { Cookie: device.cookie } })).status, 403);
      assert.equal(backend.calls.length, before + 5);
    });

    await t.test('task transfers use paired reads and dual-CSRF writes without gateway retry', async () => {
      clock += 60001;
      const id = 'transfer-gateway-001', source = 'claude-xx--' + '1'.repeat(24);
      const reads = ['/api/profiles/' + source + '/transfer-options', '/api/profiles/' + source + '/transfer-preview',
        '/api/profiles/codex-11111111-1111-4111-8111-111111111111/transfer-options',
        '/api/transfers/' + id, '/api/transfers/' + id + '/retry-options'];
      for (const route of reads) {
        assert.equal((await request(route)).status, 401);
        assert.equal((await request(route, { headers: { Cookie: device.cookie } })).status, 200);
      }
      const data = { requestId: id, sourceProfileId: source, sourceConversationId: '11111111-1111-4111-8111-111111111111',
        target: 'codex', effort: 'none', keepSource: false, trustSelectedProject: false };
      const before = backend.calls.length;
      for (const old of [{ target: 'pal-cli-lab' }, { sourceProfileId: 'pal-cli-lab--' + '1'.repeat(24) }, { target: 'claude-spare' }]) {
        const rejected = await request('/api/transfers', { method: 'POST', data: { ...data, ...old }, headers: writeHeaders(device) });
        assert.equal(rejected.status, 403);
        assert.equal(rejected.body.error.code, 'PROTECTED_PROFILE');
      }
      assert.equal(backend.calls.length, before);
      for (const header of ['X-AImix-Device-CSRF', 'X-AImix-CSRF']) {
        const headers = writeHeaders(device); delete headers[header];
        assert.equal((await request('/api/transfers', { method: 'POST', data, headers })).status, 403);
      }
      for (const route of reads) {
        assert.equal((await request(route + '?path=arbitrary', { headers: { Cookie: device.cookie } })).status, 400);
        assert.equal((await request(route, { method: 'POST', data, headers: writeHeaders(device) })).status, 405);
      }
      for (const id of ['lab-claude', 'codex-local', 'claude-moss', 'claude-desktop', 'claude-spare', 'claude-spare--' + 'a'.repeat(24), 'openai-11111111-1111-4111-8111-111111111111']) {
        assert.equal((await request('/api/profiles/' + id + '/transfer-options', { headers: { Cookie: device.cookie } })).status, 403);
      }
      assert.equal((await request('/api/transfers', { headers: { Cookie: device.cookie } })).status, 405);
      assert.equal((await request('/api/transfers/short', { headers: { Cookie: device.cookie } })).status, 404);
      assert.equal(backend.calls.length, before);
      assert.equal((await request('/api/transfers', { method: 'POST', data, headers: writeHeaders(device) })).status, 202);
      assert.equal(backend.calls.length, before + 1);
      assert.deepEqual(backend.calls.at(-1).body, data);
      backend.dropNextPost = true;
      const lost = await request('/api/transfers', { method: 'POST', data: { ...data, requestId: id + '-lost' }, headers: writeHeaders(device) });
      assert.equal(lost.status, 502);
      await delay(30);
      assert.equal(backend.calls.length, before + 2, 'a lost transfer reply must never resend the input');
      // Releasing a transfer the user has checked is the only other write:
      // paired device, both CSRF tokens, POST only, no query and no deeper path.
      const acknowledge = '/api/transfers/' + id + '/acknowledge', beforeAcknowledge = backend.calls.length;
      assert.ok([401, 403].includes((await request(acknowledge, { method: 'POST', data: {} })).status), 'an unpaired write is refused');
      assert.equal((await request(acknowledge, { method: 'POST', data: {}, headers: { Origin: ORIGIN } })).status, 401);
      for (const header of ['X-AImix-Device-CSRF', 'X-AImix-CSRF']) {
        const headers = writeHeaders(device); delete headers[header];
        assert.equal((await request(acknowledge, { method: 'POST', data: {}, headers })).status, 403);
      }
      assert.equal((await request(acknowledge, { headers: { Cookie: device.cookie } })).status, 405);
      assert.equal((await request(acknowledge + '?force=1', { method: 'POST', data: {}, headers: writeHeaders(device) })).status, 400);
      assert.equal((await request(acknowledge + '/again', { method: 'POST', data: {}, headers: writeHeaders(device) })).status, 404);
      assert.equal((await request('/api/transfers/' + id + '/retry-options', { method: 'POST', data: {}, headers: writeHeaders(device) })).status, 405);
      assert.equal(backend.calls.length, beforeAcknowledge);
      assert.ok((await request(acknowledge, { method: 'POST', data: {}, headers: writeHeaders(device) })).status < 300);
      assert.equal(backend.calls.length, beforeAcknowledge + 1);
      assert.equal(backend.calls.at(-1).path, acknowledge); assert.deepEqual(backend.calls.at(-1).body, {});
    });

    await t.test('同账号独立窗口通过严格路由与双CSRF，未知ID不扩大入口', async () => {
      const windows = ['claude-xx--' + '1'.repeat(24), 'claude-xx--' + '2'.repeat(24), 'claude-xx--' + '3'.repeat(24)];
      for (const id of windows) {
        const prefix = '/api/profiles/' + id + '/';
        assert.equal((await request(prefix + 'events?limit=200', { headers: { Cookie: device.cookie } })).status, 200);
        for (const action of ['screen', 'projects', 'usage', 'context', 'questions']) assert.equal((await request(prefix + action, { headers: { Cookie: device.cookie } })).status, 200);
        const headers = { ...writeHeaders(device), 'X-AImix-Conversation': '11111111-1111-4111-8111-111111111111' };
        assert.equal((await request(prefix + 'messages', { method: 'POST', data: { requestId: 'window-check', text: 'synthetic only' }, headers })).status, 202);
        assert.equal(backend.calls.at(-1).path, prefix + 'messages');
        assert.equal(backend.calls.at(-1).headers['x-aimix-conversation'], headers['X-AImix-Conversation']);
        delete headers['X-AImix-Device-CSRF']; const count = backend.calls.length;
        assert.equal((await request(prefix + 'stop', { method: 'POST', data: { requestId: 'denied-check' }, headers })).status, 403);
        assert.equal(backend.calls.length, count);
        assert.equal((await request(prefix + 'connect', { method: 'POST', data: {}, headers: writeHeaders(device) })).status, 403);
      }
      const count = backend.calls.length;
      for (const id of ['claude-xx--1234', 'claude-xx--' + 'f'.repeat(25), 'claude-xx--pid-1234', 'unknown--' + '1'.repeat(24)]) {
        assert.equal((await request('/api/profiles/' + id + '/screen', { headers: { Cookie: device.cookie } })).status, 403);
      }
      assert.equal(backend.calls.length, count);
    });

    await t.test('retired spare-account, moss and desktop IDs never forward reads, writes or lifecycle actions to Pal', async () => {
      clock += 60001; // This additional denial matrix gets its own synthetic rate window.
      const before = backend.calls.length;
      backend.palBound = true;
      try {
        for (const id of ['claude-spare', 'claude-spare--' + '3'.repeat(24), 'claude-moss', 'claude-moss--' + '1'.repeat(24), 'claude-desktop', 'claude-desktop--' + '2'.repeat(24)]) {
          clock += 60001;
          for (const action of ['events?after=0', 'stream?after=0', 'screen', 'projects', 'usage', 'context', 'questions', 'changes', 'transfer-options', 'transfer-preview']) {
            const response = await request('/api/profiles/' + id + '/' + action, { headers: { Cookie: device.cookie } });
            assert.equal(response.status, 403); assert.equal(response.body.error.code, 'PROTECTED_PROFILE');
          }
          for (const action of ['messages', 'stop', 'acknowledge', 'command', 'answer', 'close-window', 'connect', 'disconnect', 'renew', 'resume', 'select-project', 'preview-project']) {
            assert.equal((await request('/api/profiles/' + id + '/' + action, { method: 'POST', data: { requestId: 'retired-never-forwarded' }, headers: writeHeaders(device) })).status, 403);
          }
          for (const action of ['start', 'close', 'show']) assert.equal((await request('/api/apps/' + id + '/' + action, { method: 'POST', data: { requestId: 'retired-never-started' }, headers: writeHeaders(device) })).status, 403);
          for (const action of ['start-options', 'conversations']) assert.equal((await request('/api/apps/' + id + '/' + action, { headers: { Cookie: device.cookie } })).status, 403);
        }
        assert.equal(backend.calls.length, before, 'retired IDs are denied at the gateway without any backend call');
      } finally { backend.palBound = false; clock += 60001; }
    });

    await t.test('明确Claude路由经配对和双CSRF转发，未绑定拒绝由bridge保持', async () => {
      const target = '/api/profiles/claude-xx/';
      const before = backend.calls.length;
      for (const action of ['events', 'screen']) {
        const denied = await request(target + action, { headers: { Cookie: device.cookie } });
        assert.equal(denied.status, 403);
        assert.equal(denied.body.error.code, 'PROTECTED_PROFILE');
      }
      const deniedInput = await request(target + 'messages', { method: 'POST', data: { requestId: 'unbound-pal-account', text: 'synthetic only' }, headers: writeHeaders(device) });
      assert.equal(deniedInput.status, 403);
      assert.equal(backend.calls.length, before + 3, 'bridge, not gateway, owns current binding authority');

      backend.palBound = true;
      try {
        for (const action of ['events?after=0', 'screen', 'projects', 'usage', 'context']) assert.equal((await request(target + action, { headers: { Cookie: device.cookie } })).status, 200);
        const stream = await openStream(device, 'claude-xx');
        assert.equal(backend.calls.at(-1).path, target + 'stream?after=0');
        stream.request.destroy(); await within(stream.closed, 'Claude stream close');
        await until(() => backend.streams.size === 0, 'Claude upstream cleanup');
        for (const [id, action] of [['claude-xx', 'messages'], ['claude-xx', 'stop'], ['claude-xx', 'acknowledge'], ['claude-xx--' + 'b'.repeat(24), 'acknowledge'], ['claude-xx', 'command'], ['claude-xx--' + 'b'.repeat(24), 'command'], ['claude-xx', 'close-panel'], ['claude-xx--' + 'b'.repeat(24), 'close-panel'], ['claude-xx', 'select-project'], ['claude-xx--' + 'b'.repeat(24), 'select-project'], ['claude-xx', 'preview-project'], ['claude-xx--' + 'b'.repeat(24), 'preview-project'],
          ['claude-xx--' + 'a'.repeat(24), 'close-window']]) {
          const route = '/api/profiles/' + id + '/' + action;
          const body = { requestId: id + '-' + action, ...(action === 'messages' ? { text: 'synthetic only' } : {}),
            ...(action === 'command' ? { command: 'usage' } : {}), ...(action === 'close-panel' ? { panelRequestId: 'owned-usage-panel' } : {}),
            ...(action === 'select-project' ? { projectId: 'project-' + '1'.repeat(32) } : {}),
            ...(action === 'preview-project' ? { path: 'C:\\owned-fixture\\new project' } : {}) };
          const missingCsrf = writeHeaders(device); delete missingCsrf['X-AImix-Device-CSRF'];
          const count = backend.calls.length;
          assert.equal((await request(route, { method: 'POST', data: body, headers: missingCsrf })).status, 403);
          assert.equal(backend.calls.length, count);
          assert.equal((await request(route, { method: 'POST', data: body, headers: writeHeaders(device) })).status, 202);
          assert.equal(backend.calls.at(-1).path, route);
          assert.deepEqual(backend.calls.at(-1).body, body);
        }
        const count = backend.calls.length;
        // The fixed Pal endpoint retains legacy lease compatibility; an explicitly identified window is direct-only.
        for (const action of ['connect', 'disconnect', 'renew']) assert.equal((await request('/api/profiles/claude-xx--' + 'b'.repeat(24) + '/' + action, { method: 'POST', data: {}, headers: writeHeaders(device) })).status, 403);
        assert.equal((await request(target + 'screen?pid=1234', { headers: { Cookie: device.cookie } })).status, 403);
        assert.equal((await request(target + 'events?pid=1234', { headers: { Cookie: device.cookie } })).status, 400);
        assert.equal((await request(target + 'messages?pid=1234', { method: 'POST', data: {}, headers: writeHeaders(device) })).status, 400);
        assert.equal((await request(target + 'messages', { headers: { Cookie: device.cookie } })).status, 405);
        assert.equal((await request(target + 'screen', { method: 'POST', data: {}, headers: writeHeaders(device) })).status, 405);
        for (const action of ['command', 'close-panel', 'select-project', 'preview-project']) {
          assert.equal((await request(target + action, { headers: { Cookie: device.cookie } })).status, 405);
          assert.equal((await request('/api/profiles/lab-claude/' + action, { method: 'POST', data: {}, headers: writeHeaders(device) })).status, 405);
        }
        // Closing a single window is a Claude-only POST without query options.
        assert.equal((await request(target + 'close-window', { headers: { Cookie: device.cookie } })).status, 405);
        assert.equal((await request('/api/profiles/codex-01a17805-0000-7000-8000-000000000205/close-window', { method: 'POST', data: { requestId: 'close-codex-01' }, headers: writeHeaders(device) })).status, 405);
        assert.equal((await request(target + 'close-window?pid=1234', { method: 'POST', data: { requestId: 'close-query-01' }, headers: writeHeaders(device) })).status, 400);
        assert.equal((await request(target + 'projects?after=0', { headers: { Cookie: device.cookie } })).status, 400);
        assert.equal((await request(target + 'projects', { method: 'POST', data: {}, headers: writeHeaders(device) })).status, 405);
        assert.equal((await request('/api/profiles/codex-local/projects', { headers: { Cookie: device.cookie } })).status, 405);
        for (const action of ['usage', 'context']) {
          assert.equal((await request(target + action + '?pid=1', { headers: { Cookie: device.cookie } })).status, 400);
          assert.equal((await request(target + action, { method: 'POST', data: {}, headers: writeHeaders(device) })).status, 405);
          assert.equal((await request('/api/profiles/lab-claude/' + action, { headers: { Cookie: device.cookie } })).status, 405);
        }
        assert.equal(backend.calls.length, count);
      } finally { backend.palBound = false; }
    });

    await t.test('应用启动与彻底关闭只走固定入口、设备鉴权和双CSRF', async () => {
      const initial = backend.calls.length;
      assert.equal((await request('/api/apps')).status, 401);
      assert.equal(backend.calls.length, initial);
      assert.equal((await request('/api/apps', { headers: { Cookie: device.cookie } })).status, 200);
      for (const id of ['claude-xx', 'claude-line02', 'codex-desktop']) {
        for (const action of ['start', 'close', 'show']) {
          const route = '/api/apps/' + id + '/' + action;
          const missing = writeHeaders(device); delete missing['X-AImix-Device-CSRF'];
          const before = backend.calls.length;
          assert.equal((await request(route, { method: 'POST', data: { requestId: 'lifecycle-test-' + action }, headers: missing })).status, 403);
          assert.equal(backend.calls.length, before);
          assert.equal((await request(route, { method: 'POST', data: { requestId: 'lifecycle-test-' + action }, headers: writeHeaders(device) })).status, 202);
          assert.equal(backend.calls.at(-1).path, route);
          assert.deepEqual(backend.calls.at(-1).body, { requestId: 'lifecycle-test-' + action });
        }
      }
      const before = backend.calls.length;
      assert.equal((await request('/api/apps/claude-desktop/start', { method: 'POST', data: {}, headers: writeHeaders(device) })).status, 403);
      assert.equal((await request('/api/apps/arbitrary-pid/close', { method: 'POST', data: {}, headers: writeHeaders(device) })).status, 404);
      assert.equal((await request('/api/apps?pid=123', { headers: { Cookie: device.cookie } })).status, 400);
      assert.equal((await request('/api/apps/claude-xx/close?pid=123', { method: 'POST', data: {}, headers: writeHeaders(device) })).status, 400);
      assert.equal((await request('/api/apps/claude-xx/start', { headers: { Cookie: device.cookie } })).status, 405);
      assert.equal(backend.calls.length, before);
    });

    await t.test('过大正文不转发，上游在POST后断开也不会重放请求', async () => {
      const before = backend.calls.length;
      const oversized = await request('/api/profiles/lab-claude/messages', { method: 'POST', data: { text: 'a'.repeat(40000), requestId: 'oversized' }, headers: writeHeaders(device) });
      assert.equal(oversized.status, 413);
      assert.equal(backend.calls.length, before);
      backend.dropNextPost = true;
      const result = await request('/api/profiles/lab-claude/messages', { method: 'POST', data: { text: 'synthetic drop', requestId: 'drop-no-replay' }, headers: writeHeaders(device) });
      assert.equal(result.status, 502);
      assert.equal(result.body.error.code, 'CONTROL_OUTCOME_UNKNOWN');
      await delay(100);
      assert.equal(backend.calls.filter(call => call.body?.requestId === 'drop-no-replay').length, 1);
    });

    await t.test('本机撤销设备主动关闭已有SSE并取消upstream', async () => {
      const other = await pair('仅撤销的测试设备');
      const stream = await openStream(other);
      assert.equal(backend.streams.size, 1);
      await store.revoke(other.device.id);
      await within(stream.closed, 'revoked stream stayed open');
      await until(() => backend.streams.size === 0, 'revoked upstream cleanup');
      assert.equal((await request('/api/bootstrap', { headers: { Cookie: other.cookie } })).status, 401);
    });

    await t.test('上传请求正文期间撤销设备，收完正文后仍不得转发控制', async () => {
      const other = await pair('慢上传测试设备');
      const bytes = Buffer.from(JSON.stringify({ text: 'must never reach the fake backend', requestId: 'revoked-during-upload' }));
      const before = backend.calls.length;
      const original = store.authenticate.bind(store);
      let authenticated;
      const seen = new Promise(resolve => { authenticated = resolve; });
      store.authenticate = async token => {
        const result = await original(token);
        if (token === other.token && result) authenticated();
        return result;
      };
      let req;
      try {
        const result = new Promise((resolve, reject) => {
          req = https.request({ hostname: '127.0.0.1', port, servername: 'localhost', ca: cert, rejectUnauthorized: true,
            method: 'POST', path: '/api/profiles/lab-claude/messages', agent: false,
            headers: { Host: 'localhost', 'Content-Type': 'application/json', 'Content-Length': bytes.length, ...writeHeaders(other) }
          }, response => {
            const parts = [];
            response.on('data', chunk => parts.push(chunk));
            response.on('end', () => resolve({ status: response.statusCode, body: JSON.parse(Buffer.concat(parts).toString()) }));
          });
          req.once('error', reject);
          req.setTimeout(5000, () => req.destroy(new Error('slow upload test timeout')));
          req.write(bytes.subarray(0, 8));
        });
        await within(seen, 'initial request authentication');
        await store.revoke(other.device.id);
        req.end(bytes.subarray(8));
        const denied = await result;
        assert.equal(denied.status, 401);
        assert.equal(denied.body.error.code, 'DEVICE_AUTH_REQUIRED');
        assert.equal(backend.calls.length, before);
      } finally { store.authenticate = original; req?.destroy(); }
    });

    await t.test('a flood of wrong pairing codes cannot keep a currently issued code from pairing', async () => {
      for (let index = 0; index < 14; index++) {
        const result = await request('/gateway/pair', { method: 'POST', data: { code: require('node:crypto').randomBytes(32).toString('base64url') }, headers: { Origin: ORIGIN } });
        assert.equal(result.status, index < 10 ? 403 : 429, 'attempt ' + index);
      }
      await pair('洪泛之后的配对');
    });

    await t.test('logout needs only the device credential, so it works while the bridge is offline', async () => {
      const offline = await pair('离线退出');
      const headers = writeHeaders(offline); delete headers['X-AImix-CSRF'];
      const before = backend.calls.length;
      const result = await request('/gateway/logout', { method: 'POST', data: {}, headers });
      assert.equal(result.status, 200, result.text);
      assert.equal(await store.authenticate(offline.token), null);
      assert.equal(backend.calls.length, before);
    });

    await t.test('logout撤销当前设备并清cookie，不向backend发送停止操作', async () => {
      const before = backend.calls.length;
      const invalidHeaders = writeHeaders(device); delete invalidHeaders['X-AImix-Device-CSRF'];
      assert.equal((await request('/gateway/logout', { method: 'POST', data: {}, headers: invalidHeaders })).status, 403);
      const result = await request('/gateway/logout', { method: 'POST', data: {}, headers: writeHeaders(device) });
      assert.equal(result.status, 200, result.text);
      assert.deepEqual(result.body, { ok: true });
      assert.ok(result.headers['set-cookie'].some(value => value.startsWith(COOKIE + '=;') && /Max-Age=0/.test(value)));
      assert.equal(await store.authenticate(device.token), null);
      assert.equal((await request('/api/bootstrap', { headers: { Cookie: device.cookie } })).status, 401);
      assert.equal(backend.calls.length, before);
    });

    await t.test('服务器定时过期检查主动关闭SSE，无需新HTTP请求或手动sweep', async () => {
      const expiring = await pair('过期测试设备');
      const stream = await openStream(expiring);
      clock = expiring.device.expiresAt;
      await within(stream.closed, 'automatic expiry did not close SSE', 7000);
      await until(() => backend.streams.size === 0, 'expired upstream cleanup');
      assert.equal((await request('/api/health', { headers: { Cookie: expiring.cookie } })).status, 401);
    });
  } finally {
    if (gateway) await gateway.close();
    await backend.close();
    const resolved = await fs.realpath(projectRoot); const parent = await fs.realpath(TEMPORARY);
    const relative = path.relative(parent, resolved);
    assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative));
    assert.match(path.basename(resolved), /^gateway-https-/);
    await fs.rm(resolved, { recursive: true, force: true });
  }
});
