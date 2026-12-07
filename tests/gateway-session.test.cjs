'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const http = require('node:http');
const https = require('node:https');
const { createGateway } = require('../gateway/server.cjs');
const { DeviceStore } = require('../gateway/device-store.cjs');

const ORIGIN = 'https://localhost';
const COOKIE = '__Host-aimix_device';

async function fixture(t) {
  const base = path.join(__dirname, '.tmp');
  await fs.mkdir(base, { recursive: true });
  const projectRoot = await fs.mkdtemp(path.join(base, 'gateway-session-'));
  const [key, cert] = await Promise.all(['tls-localhost-key.pem', 'tls-localhost-cert.pem'].map(file => fs.readFile(path.join(__dirname, 'fixtures', file))));
  const backendRequests = [];
  const backend = http.createServer((request, response) => {
    backendRequests.push(request.url);
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ privateData: 'BACKEND_PAYLOAD_CANARY' }));
  });
  await new Promise(resolve => backend.listen(0, '127.0.0.1', resolve));
  const backendPort = backend.address().port;
  assert.notEqual(backendPort, 43180);
  let clock = Date.now(), gateway, store;
  async function restart() {
    await gateway?.close();
    store = new DeviceStore({ projectRoot, now: () => clock });
    gateway = createGateway({ projectRoot, publicOrigin: ORIGIN, backendPort, key, cert, store, now: () => clock });
    await gateway.listen(0);
    assert.notEqual(gateway.server.address().port, 43181);
  }
  await restart();
  t.after(async () => {
    await gateway?.close();
    await new Promise(resolve => backend.close(resolve));
    const resolved = await fs.realpath(projectRoot), relative = path.relative(await fs.realpath(base), resolved);
    assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative));
    await fs.rm(resolved, { recursive: true, force: true });
  });
  function request(target, { method = 'GET', data, cookie, headers = {} } = {}) {
    return new Promise((resolve, reject) => {
      const bytes = data === undefined ? undefined : Buffer.from(JSON.stringify(data));
      const req = https.request({ hostname: '127.0.0.1', port: gateway.server.address().port, servername: 'localhost', ca: cert,
        rejectUnauthorized: true, agent: false, path: target, method,
        headers: { Host: 'localhost', ...(cookie ? { Cookie: cookie } : {}),
          ...(bytes ? { Origin: ORIGIN, 'Content-Type': 'application/json', 'Content-Length': bytes.length } : {}), ...headers } }, response => {
        const chunks = [];
        response.on('data', chunk => chunks.push(chunk)); response.once('error', reject);
        response.once('end', () => {
          const text = Buffer.concat(chunks).toString('utf8'); let body = null;
          try { body = JSON.parse(text); } catch { /* The public landing page is HTML. */ }
          resolve({ status: response.statusCode, headers: response.headers, body, text });
        });
      });
      req.once('error', reject); req.setTimeout(4000, () => req.destroy(new Error('Synthetic session request timed out'))); req.end(bytes);
    });
  }
  async function pair() {
    const minted = await store.mintPairing({ label: 'Synthetic browser' });
    const paired = await request('/gateway/pair', { method: 'POST', data: { code: minted.code } });
    assert.equal(paired.status, 200);
    const cookie = paired.headers['set-cookie'][0].split(';')[0];
    return { cookie, header: paired.headers['set-cookie'][0], device: await store.authenticate(cookie.slice(COOKIE.length + 1)) };
  }
  return { request, pair, restart, backendRequests, advance: milliseconds => { clock += milliseconds; }, get store() { return store; } };
}

test('session recovery authenticates and refreshes only the existing cookie without touching the bridge', async t => {
  const env = await fixture(t);
  assert.equal((await env.request('/gateway/session')).status, 401);
  assert.equal((await env.request('/gateway/session', { cookie: COOKIE + '=invalid' })).status, 401);
  const device = await env.pair();
  for (const beforeRequest of [async () => {}, async () => env.advance(45 * 86400000), env.restart]) {
    await beforeRequest();
    const result = await env.request('/gateway/session', { cookie: device.cookie });
    assert.equal(result.status, 200);
    assert.equal(result.body.ok, true); assert.equal(result.body.authenticated, true);
    assert.equal(result.body.gateway.authenticated, true); assert.equal(result.body.gateway.transport, 'pc-tls');
    assert.match(result.body.gateway.csrfToken, /^[A-Za-z0-9_-]{43}$/);
    assert.deepEqual(result.body.gateway.device, device.device);
    assert.equal(result.headers['set-cookie'][0], device.header);
    assert.equal(result.headers['cache-control'], 'no-store');
    assert.equal(result.text.includes(device.cookie.slice(COOKIE.length + 1)), false);
    assert.equal(result.text.includes('tokenHash'), false);
  }
  assert.deepEqual(env.backendRequests, []);
  await env.store.revoke(device.device.id);
  const revoked = await env.request('/gateway/session', { cookie: device.cookie });
  assert.equal(revoked.status, 401);
  assert.equal(revoked.headers['set-cookie'], undefined);
  assert.deepEqual(env.backendRequests, []);
});

test('session recovery after a gateway-only restart rotates device CSRF without a bridge bootstrap', async t => {
  const env = await fixture(t), device = await env.pair();
  const before = await env.request('/gateway/session', { cookie: device.cookie });
  const oldCsrf = before.body.gateway.csrfToken;
  await env.restart();
  const recovered = await env.request('/gateway/session', { cookie: device.cookie });
  assert.equal(recovered.status, 200); assert.notEqual(recovered.body.gateway.csrfToken, oldCsrf);
  assert.deepEqual(recovered.body.gateway.device, before.body.gateway.device);
  assert.deepEqual(env.backendRequests, [], 'session recovery does not query or restart the bridge');
  const send = csrf => env.request('/api/profiles/lab-claude/messages', { method: 'POST', cookie: device.cookie,
    headers: { 'x-aimix-device-csrf': csrf, 'x-aimix-csrf': 'synthetic-bridge-token' },
    data: { text: 'synthetic transport check', requestId: 'gateway-session-refresh-only' } });
  const rejected = await send(oldCsrf);
  assert.equal(rejected.status, 403); assert.equal(rejected.body.error.code, 'DEVICE_CSRF_REQUIRED');
  assert.deepEqual(env.backendRequests, []);
  assert.equal((await send(recovered.body.gateway.csrfToken)).status, 200);
  assert.deepEqual(env.backendRequests, ['/api/profiles/lab-claude/messages']);
  await env.store.revoke(device.device.id);
  const revoked = await env.request('/gateway/session', { cookie: device.cookie });
  assert.equal(revoked.status, 401); assert.equal(revoked.body.gateway, undefined);
  assert.equal((await send(recovered.body.gateway.csrfToken)).status, 401);
  const unpaired = await env.request('/gateway/session');
  assert.equal(unpaired.status, 401); assert.equal(unpaired.body.gateway, undefined);
  assert.deepEqual(env.backendRequests, ['/api/profiles/lab-claude/messages']);
});

test('session recovery preserves Host, Origin, Fetch Metadata, method and query boundaries', async t => {
  const env = await fixture(t), device = await env.pair();
  const valid = { cookie: device.cookie };
  for (const [target, options, status] of [
    ['/gateway/session?refresh=1', valid, 400],
    ['/gateway/session', { ...valid, method: 'POST', data: {} }, 405],
    ['/gateway/session', { ...valid, method: 'HEAD' }, 405],
    ['/gateway/session', { ...valid, method: 'PUT' }, 405],
    ['/gateway/session/', valid, 404],
    ['/gateway/session', { ...valid, headers: { Host: 'evil.invalid' } }, 403],
    ['/gateway/session', { ...valid, headers: { Origin: 'https://evil.invalid' } }, 403],
    ['/gateway/session', { ...valid, headers: { 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document' } }, 403],
  ]) {
    const result = await env.request(target, options);
    assert.equal(result.status, status, target + ' ' + (options.method || 'GET'));
    assert.equal(result.headers['set-cookie'], undefined);
  }
  const duplicate = await env.request('/gateway/session', { cookie: device.cookie + '; ' + device.cookie });
  assert.equal(duplicate.status, 401);
  assert.deepEqual(env.backendRequests, []);
});

test('cross-site top-level entry gets only the public landing page, never authenticated content or cookies', async t => {
  const env = await fixture(t), device = await env.pair();
  const navigation = { 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document' };
  for (const target of ['/', '/gateway/pair']) {
    for (const cookie of [undefined, device.cookie]) {
      const result = await env.request(target, { cookie, headers: navigation });
      assert.equal(result.status, 200);
      assert.match(result.text, /id="pair-form"/);
      assert.doesNotMatch(result.text, /BACKEND_PAYLOAD_CANARY|id="conversation"/);
      assert.equal(result.headers['set-cookie'], undefined);
      assert.equal(result.headers.location, undefined);
    }
  }
  for (const [target, headers, method = 'GET'] of [
    ['/?code=unsafe', navigation], ['/gateway/pair?code=unsafe', navigation],
    ['/%2e', navigation], ['/elsewhere/../gateway/pair', navigation],
    ['/api/bootstrap', navigation], ['/gateway/session', navigation], ['/src/app.js', navigation], ['/index.html', navigation],
    ['/', { ...navigation, Origin: 'https://evil.invalid' }], ['/', { ...navigation, Host: 'evil.invalid' }],
    ['/', { ...navigation, 'Sec-Fetch-Mode': 'cors' }], ['/', { ...navigation, 'Sec-Fetch-Dest': 'iframe' }],
    ['/', { 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Mode': 'navigate' }],
    ['/gateway/pair', { ...navigation, Origin: ORIGIN }, 'POST'],
  ]) {
    const result = await env.request(target, { method, cookie: device.cookie, headers });
    assert.equal(result.status, 403, target + ' ' + method);
    assert.equal(result.headers['set-cookie'], undefined);
  }
  assert.deepEqual(env.backendRequests, []);
});
