'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const http = require('node:http');
const https = require('node:https');
const { createGateway } = require('../gateway/server.cjs');
const { FILENAME } = require('../gateway/download-store.cjs');

const ORIGIN = 'https://localhost';
const COOKIE = '__Host-aimix_device';
const APK = Buffer.from('PK\u0003\u0004 AImix synthetic download fixture; no live release or account data.');
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };

async function fixture(t) {
  const base = path.join(__dirname, '.tmp');
  await fs.mkdir(base, { recursive: true });
  const projectRoot = await fs.mkdtemp(path.join(base, 'gateway-download-http-'));
  const releaseDirectory = path.join(projectRoot, '.aimix-local', 'android', 'releases');
  await fs.mkdir(releaseDirectory, { recursive: true });
  await fs.writeFile(path.join(releaseDirectory, FILENAME), APK);
  const [key, cert] = await Promise.all(['tls-localhost-key.pem', 'tls-localhost-cert.pem']
    .map(file => fs.readFile(path.join(__dirname, 'fixtures', file))));
  const backendRequests = [];
  const backend = http.createServer((request, response) => {
    backendRequests.push({ method: request.method, path: request.url });
    response.writeHead(500, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ unexpected: 'BACKEND_MUST_NOT_BE_USED' }));
  });
  await new Promise(resolve => backend.listen(0, '127.0.0.1', resolve));
  assert.notEqual(backend.address().port, 43180);
  let clock = Date.now(), gateway;

  async function restart() {
    await gateway?.close();
    gateway = createGateway({ projectRoot, publicOrigin: ORIGIN, backendPort: backend.address().port,
      key, cert, now: () => clock });
    await gateway.listen(0);
    assert.notEqual(gateway.server.address().port, 43181);
  }
  await restart();
  t.after(async () => {
    await gateway?.close();
    await new Promise(resolve => backend.close(resolve));
    const actual = await fs.realpath(projectRoot), relative = path.relative(await fs.realpath(base), actual);
    assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative));
    await fs.rm(actual, { recursive: true, force: true });
  });

  function request(target, { method = 'GET', data, device, cookie, headers = {} } = {}) {
    return new Promise((resolve, reject) => {
      const bytes = data === undefined ? undefined : Buffer.from(JSON.stringify(data));
      const requestHeaders = { Host: 'localhost',
        ...(device?.cookie || cookie ? { Cookie: device?.cookie || cookie } : {}),
        ...(bytes ? { Origin: ORIGIN, 'Content-Type': 'application/json', 'Content-Length': bytes.length } : {}),
        ...(method === 'POST' && device ? { 'X-AImix-Device-CSRF': device.csrf } : {}) };
      for (const [name, value] of Object.entries(headers)) {
        if (value === undefined) delete requestHeaders[name]; else requestHeaders[name] = value;
      }
      const req = https.request({ hostname: '127.0.0.1', port: gateway.server.address().port,
        servername: 'localhost', ca: cert, rejectUnauthorized: true, agent: false,
        path: target, method, headers: requestHeaders }, response => {
        const chunks = [];
        response.on('data', chunk => chunks.push(chunk));
        response.once('error', reject);
        response.once('end', () => {
          const bytes = Buffer.concat(chunks), text = bytes.toString('utf8');
          let body = null; try { body = JSON.parse(text); } catch { /* HTML and APK are not JSON. */ }
          resolve({ status: response.statusCode, headers: response.headers, body, bytes, text });
        });
      });
      req.once('error', reject);
      req.setTimeout(4000, () => req.destroy(new Error('Synthetic download request timed out')));
      req.end(bytes);
    });
  }
  async function refresh(device) {
    const response = await request('/gateway/download-session', { cookie: device.cookie });
    assert.equal(response.status, 200);
    assert.deepEqual(Object.keys(response.body).sort(), ['csrfToken', 'ok']);
    assert.equal(response.body.ok, true);
    assert.match(response.body.csrfToken, /^[A-Za-z0-9_-]{43}$/);
    device.csrf = response.body.csrfToken;
    return device;
  }
  async function pair(label = 'Synthetic recipient') {
    const issued = await gateway.deviceStore.mintPairing({ label });
    const result = await request('/gateway/pair', { method: 'POST', data: { code: issued.code, label } });
    assert.equal(result.status, 200);
    const cookie = result.headers['set-cookie'][0].split(';')[0];
    const device = await gateway.deviceStore.authenticate(cookie.slice(COOKIE.length + 1));
    assert.ok(device);
    return refresh({ cookie, id: device.id });
  }
  async function mint(device) {
    await gateway.downloadStore.initialize();
    return gateway.downloadStore.mint({ deviceId: device.id });
  }
  const post = (action, ticket, device, headers) => request('/gateway/download-' + action,
    { method: 'POST', data: { token: ticket.token }, device, headers });
  return { request, pair, mint, post, refresh, restart, backendRequests,
    advance(milliseconds) { clock += milliseconds; }, get gateway() { return gateway; } };
}

test('download previews, HEAD and metadata checks never spend the recipient ticket or access the bridge', async t => {
  const env = await fixture(t), owner = await env.pair(), ticket = await env.mint(owner);
  for (const method of ['GET', 'HEAD']) {
    const result = await env.request('/download', { method });
    assert.equal(result.status, 200);
    assert.equal(result.headers['cache-control'], 'no-store');
    if (method === 'HEAD') assert.equal(result.bytes.length, 0);
    else { assert.match(result.text, /id="download-button"/); assert.ok(!result.text.includes(ticket.token)); }
  }
  const preview = await env.request('/download', { headers: {
    'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document' } });
  assert.equal(preview.status, 200);
  assert.equal(preview.headers['set-cookie'], undefined);
  for (const resource of ['/gateway/download.js', '/gateway/download.css']) {
    assert.equal((await env.request(resource)).status, 200);
  }
  for (let index = 0; index < 3; index++) {
    const info = await env.post('info', ticket, owner);
    assert.equal(info.status, 200); assert.equal(info.body.state, 'ready');
    assert.equal(info.body.filename, FILENAME); assert.equal(info.body.size, APK.length);
    assert.ok(!info.text.includes(ticket.token)); assert.ok(!info.text.includes(owner.cookie));
  }
  assert.equal((await env.gateway.downloadStore.inspect(ticket.token, owner.id)).state, 'ready');
  assert.deepEqual(env.backendRequests, []);
});

test('an unpaired scanner or another valid device cannot inspect, consume or exhaust an owner ticket', async t => {
  const env = await fixture(t), owner = await env.pair('Owner'), other = await env.pair('Different device');
  const ticket = await env.mint(owner);
  assert.equal((await env.request('/gateway/download-session')).status, 401);
  assert.equal((await env.request('/gateway/download-session', { cookie: COOKIE + '=invalid' })).status, 401);
  for (const action of ['info', 'claim']) {
    assert.equal((await env.post(action, ticket)).status, 401);
    const denied = await env.post(action, ticket, other);
    assert.equal(denied.status, 403); assert.equal(denied.body.error.code, 'DOWNLOAD_DEVICE_MISMATCH');
    assert.ok(!denied.bytes.equals(APK));
  }
  assert.equal((await env.gateway.downloadStore.inspect(ticket.token, owner.id)).state, 'ready');
  const delivered = await env.post('claim', ticket, owner);
  assert.equal(delivered.status, 200); assert.deepEqual(delivered.bytes, APK);
  assert.deepEqual(env.backendRequests, []);
});

test('concurrent HTTP claims have one winner and used tickets stay used after a gateway restart', async t => {
  const env = await fixture(t), owner = await env.pair(), ticket = await env.mint(owner);
  const results = await Promise.all([env.post('claim', ticket, owner), env.post('claim', ticket, owner)]);
  assert.deepEqual(results.map(result => result.status).sort(), [200, 410]);
  const delivered = results.find(result => result.status === 200);
  assert.deepEqual(delivered.bytes, APK);
  assert.equal(delivered.headers['content-type'], 'application/vnd.android.package-archive');
  assert.match(delivered.headers['content-disposition'], /attachment; filename="AImix-0\.12\.0\.apk"/);
  assert.equal(Number(delivered.headers['content-length']), APK.length);
  assert.equal(delivered.headers['accept-ranges'], 'none');
  assert.equal(delivered.headers['cache-control'], 'no-store');
  assert.equal(results.find(result => result.status === 410).body.error.code, 'DOWNLOAD_USED');
  await env.restart(); await env.refresh(owner);
  const again = await env.post('claim', ticket, owner);
  assert.equal(again.status, 410); assert.equal(again.body.error.code, 'DOWNLOAD_USED');
  assert.equal((await env.post('info', ticket, owner)).body.state, 'used');
  assert.deepEqual(env.backendRequests, []);
});

test('unsafe request metadata, unsupported methods, Range and invalid payloads do not consume tickets', async t => {
  const env = await fixture(t), owner = await env.pair(), ticket = await env.mint(owner);
  const target = '/gateway/download-claim';
  for (const [options, status] of [
    [{ headers: { Origin: 'https://evil.invalid' } }, 403],
    [{ headers: { Origin: undefined } }, 403],
    [{ headers: { Host: 'evil.invalid' } }, 403],
    [{ headers: { 'Sec-Fetch-Site': 'cross-site' } }, 403],
    [{ headers: { 'X-AImix-Device-CSRF': undefined } }, 403],
    [{ headers: { 'X-AImix-Device-CSRF': 'invalid' } }, 403],
    [{ headers: { Range: 'bytes=0-10' } }, 400],
    [{ headers: { 'If-Range': 'anything' } }, 400],
    [{ data: { token: ticket.token, filename: '../private' } }, 400],
    [{ data: { token: 'too-short' } }, 400],
  ]) {
    const result = await env.request(target, { method: 'POST', data: { token: ticket.token }, device: owner, ...options });
    assert.equal(result.status, status);
  }
  for (const method of ['GET', 'HEAD', 'PUT']) assert.equal((await env.request(target, { method, device: owner })).status, 400);
  assert.equal((await env.request(target + '?token=not-accepted', { method: 'POST', data: { token: ticket.token }, device: owner })).status, 400);
  assert.equal((await env.request('/gateway/download-session?refresh=1', { device: owner })).status, 400);
  assert.equal((await env.request('/gateway/download-session', { method: 'POST', data: {}, device: owner })).status, 405);
  assert.equal((await env.gateway.downloadStore.inspect(ticket.token, owner.id)).state, 'ready');
  assert.deepEqual(env.backendRequests, []);
});

test('revocation during a completed store claim prevents APK bytes without reviving the spent ticket', async t => {
  const env = await fixture(t), owner = await env.pair(), ticket = await env.mint(owner);
  const reached = deferred(), release = deferred();
  const store = env.gateway.downloadStore, originalClaim = store.claim.bind(store);
  store.claim = async (...args) => {
    const result = await originalClaim(...args);
    reached.resolve(); await release.promise;
    return result;
  };
  try {
    const pending = env.post('claim', ticket, owner);
    await Promise.race([reached.promise, new Promise((_, reject) => {
      const timer = setTimeout(() => reject(new Error('Claim did not reach its committed boundary')), 3000); timer.unref();
    })]);
    assert.equal(await env.gateway.deviceStore.revoke(owner.id), true);
    release.resolve();
    const result = await pending;
    assert.equal(result.status, 401); assert.equal(result.body.error.code, 'DEVICE_AUTH_REQUIRED');
    assert.ok(!result.bytes.equals(APK)); assert.doesNotMatch(result.headers['content-type'], /package-archive/);
    assert.equal((await store.inspect(ticket.token, owner.id)).state, 'used');
  } finally { release.resolve(); store.claim = originalClaim; }
  assert.deepEqual(env.backendRequests, []);
});

test('expired tickets and the retired direct APK route cannot bypass one-time delivery', async t => {
  const env = await fixture(t), owner = await env.pair(), ticket = await env.mint(owner);
  for (const device of [undefined, owner]) {
    for (const method of ['GET', 'HEAD']) {
      const result = await env.request('/download/aimix.apk', { method, device });
      assert.equal(result.status, 410); assert.ok(!result.bytes.equals(APK));
    }
  }
  for (const target of ['/.aimix-local/android/releases/' + FILENAME, '/gateway/download-mint', '/download/' + FILENAME]) {
    assert.equal((await env.request(target, { device: owner })).status, 404);
  }
  assert.equal((await env.gateway.downloadStore.inspect(ticket.token, owner.id)).state, 'ready');
  env.advance(30 * 60 * 1000);
  for (const action of ['info', 'claim']) {
    const result = await env.post(action, ticket, owner);
    assert.equal(result.status, 410); assert.equal(result.body.error.code, 'DOWNLOAD_EXPIRED');
    assert.ok(!result.bytes.equals(APK));
  }
  assert.deepEqual(env.backendRequests, []);
});
