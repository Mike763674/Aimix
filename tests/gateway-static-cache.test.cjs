'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const http = require('node:http');
const https = require('node:https');
const zlib = require('node:zlib');
const { DeviceStore } = require('../gateway/device-store.cjs');
const { createGateway, routeFor } = require('../gateway/server.cjs');

const TEMPORARY = path.join(__dirname, '.tmp');
const ORIGIN = 'https://localhost';
const IMMUTABLE = 'private, max-age=31536000, immutable';
const CURRENT = '0123456789abcdef';
const STALE = 'fedcba9876543210';
const SCRIPT = '// synthetic versioned script\n'.repeat(200);
const ASSETS = ['/src/styles.css', '/src/app.js', '/src/bridge-client.js', '/src/message-renderer.js', '/src/ui-shell.js', '/src/device-viewport.js',
  '/src/device-info.js', '/src/safety-policy.js', '/src/install-app.js', '/src/timeline-window.js', '/src/session-memory.js', '/src/connection-health.js'];

// The default replies follow the bridge contract: only a request naming the
// current content hash is answered as immutable. A test may replace `reply`
// to model a bridge that sends cache headers where it must not.
function contract(target) {
  const url = new URL(target, 'http://127.0.0.1');
  const json = value => ({ status: 200, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }, body: JSON.stringify(value) });
  if (url.pathname === '/api/bootstrap') {
    return json({ mode: 'lab', instanceId: 'static-cache-fixture', csrfToken: 'synthetic-backend-csrf', profiles: [],
      ...(url.search === '?snapshot=1' ? { discovery: { ageMs: 1234, refreshing: true } } : {}) });
  }
  if (url.pathname.startsWith('/src/')) {
    const current = url.search === '?v=' + CURRENT;
    return { status: 200, body: SCRIPT, headers: { 'Content-Type': 'text/javascript; charset=utf-8', 'Set-Cookie': 'untrusted-upstream-cookie=not-forwarded',
      'Cache-Control': current ? IMMUTABLE : 'no-store', ...(current ? { ETag: '"' + CURRENT + '"' } : {}) } };
  }
  if (url.pathname === '/' || url.pathname === '/index.html') {
    return { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }, body: '<!doctype html><script defer src="src/app.js?v=' + CURRENT + '"></script>' };
  }
  return json({ ok: true, events: [], cursor: 0, instanceId: 'static-cache-fixture' });
}

async function fixture(t) {
  await fs.mkdir(TEMPORARY, { recursive: true });
  const root = await fs.mkdtemp(path.join(TEMPORARY, 'gateway-static-cache-'));
  const key = await fs.readFile(path.join(__dirname, 'fixtures', 'tls-localhost-key.pem'));
  const cert = await fs.readFile(path.join(__dirname, 'fixtures', 'tls-localhost-cert.pem'));
  const calls = [];
  const state = { reply: contract };
  const backend = http.createServer((request, response) => {
    calls.push({ method: request.method, path: request.url, headers: { ...request.headers } });
    request.resume();
    const answer = state.reply(request.url);
    response.writeHead(answer.status, answer.headers); response.end(answer.body);
  });
  await new Promise((resolve, reject) => { backend.once('error', reject); backend.listen(0, '127.0.0.1', resolve); });
  assert.notEqual(backend.address().port, 43180, 'test must never use the running application backend');
  const store = new DeviceStore({ projectRoot: root });
  const gateway = createGateway({ projectRoot: path.resolve(__dirname, '..'), publicOrigin: ORIGIN, backendPort: backend.address().port, key, cert, store });
  await gateway.listen(0);
  assert.notEqual(gateway.server.address().port, 43181, 'test uses an independent ephemeral HTTPS listener');
  t.after(async () => {
    await gateway.close(); backend.closeAllConnections(); await new Promise(resolve => backend.close(resolve));
    const actual = await fs.realpath(root), relative = path.relative(await fs.realpath(TEMPORARY), actual);
    assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative));
    await fs.rm(actual, { recursive: true, force: true });
  });
  const issued = await store.mintPairing({ label: 'synthetic cache device' }), paired = await store.pair(issued.code);
  const cookie = '__Host-aimix_device=' + paired.token;
  function request(target, { authenticated = true, encoding = 'gzip', headers = {} } = {}) {
    return new Promise((resolve, reject) => {
      const req = https.get({ hostname: '127.0.0.1', port: gateway.server.address().port, servername: 'localhost', ca: cert, rejectUnauthorized: true,
        agent: false, path: target, headers: { Host: 'localhost', ...(authenticated ? { Cookie: cookie } : {}), ...(encoding ? { 'Accept-Encoding': encoding } : {}), ...headers },
      }, response => {
        const chunks = [];
        response.on('data', chunk => chunks.push(chunk)); response.once('error', reject);
        response.once('end', () => {
          const bytes = Buffer.concat(chunks), text = (response.headers['content-encoding'] === 'gzip' ? zlib.gunzipSync(bytes) : bytes).toString('utf8');
          let body = null;
          try { body = JSON.parse(text); } catch { /* Scripts and HTML are intentional. */ }
          resolve({ status: response.statusCode, headers: response.headers, text, body });
        });
      });
      req.once('error', reject); req.setTimeout(5000, () => req.destroy(new Error('synthetic request timeout')));
    });
  }
  return { gateway, store, paired, calls, state, request };
}

test('a versioned asset leaves no-store only when the bridge confirms the requested version', async t => {
  const e = await fixture(t);
  const target = '/src/app.js?v=' + CURRENT;

  const anonymous = await e.request(target, { authenticated: false });
  assert.equal(anonymous.status, 401); assert.equal(anonymous.body.error.code, 'DEVICE_AUTH_REQUIRED');
  assert.equal(anonymous.headers['cache-control'], 'no-store'); assert.equal(e.calls.length, 0, 'pairing is required before any static fetch');

  const cached = await e.request(target, { headers: { 'If-None-Match': '"' + CURRENT + '"', 'If-Modified-Since': 'Tue, 10 Nov 2026 00:00:00 GMT' } });
  assert.equal(cached.status, 200); assert.equal(cached.text, SCRIPT);
  assert.equal(cached.headers['cache-control'], IMMUTABLE); assert.equal(cached.headers.etag, '"' + CURRENT + '"');
  assert.equal(cached.headers['content-encoding'], 'gzip'); assert.match(cached.headers.vary, /Accept-Encoding/i);
  assert.equal(cached.headers['set-cookie'], undefined, 'upstream cookies stay out of a cacheable response');
  const forwarded = e.calls.at(-1);
  assert.equal(forwarded.path, target); assert.equal(forwarded.method, 'GET');
  for (const name of ['cookie', 'if-none-match', 'if-modified-since', 'accept-encoding']) assert.equal(forwarded.headers[name], undefined, name);

  const plain = await e.request(target, { encoding: null });
  assert.equal(plain.headers['content-encoding'], undefined); assert.equal(plain.text, SCRIPT);
  assert.equal(plain.headers['cache-control'], IMMUTABLE); assert.match(plain.headers.vary, /Accept-Encoding/i);

  for (const asset of ASSETS) {
    const result = await e.request(asset + '?v=' + CURRENT);
    assert.equal(result.status, 200, asset); assert.equal(result.headers['cache-control'], IMMUTABLE, asset);
    assert.equal(e.calls.at(-1).path, asset + '?v=' + CURRENT);
  }

  for (const fallback of ['/src/app.js?v=' + STALE, '/src/app.js']) {
    const result = await e.request(fallback);
    assert.equal(result.status, 200, fallback); assert.equal(result.text, SCRIPT);
    assert.equal(result.headers['cache-control'], 'no-store', fallback); assert.equal(result.headers.etag, undefined, fallback);
    assert.equal(e.calls.at(-1).path, fallback);
  }
});

test('an upstream cache header never widens the policy beyond a matching versioned asset', async t => {
  const e = await fixture(t);
  const eager = (status = 200, cache = IMMUTABLE, tag = '"' + CURRENT + '"') => target => {
    const answer = contract(target);
    return { ...answer, status, headers: { ...answer.headers, 'Cache-Control': cache, ETag: tag } };
  };

  e.state.reply = eager();
  for (const target of ['/src/app.js', '/', '/index.html', '/api/apps', '/api/health', '/api/bootstrap', '/api/bootstrap?snapshot=1',
    '/api/profiles/lab-claude/events?limit=200', '/api/codex/conversations']) {
    const result = await e.request(target);
    assert.equal(result.status, 200, target);
    assert.equal(result.headers['cache-control'], 'no-store', target); assert.equal(result.headers.etag, undefined, target);
  }

  for (const status of [404, 500]) {
    e.state.reply = eager(status);
    const result = await e.request('/src/app.js?v=' + CURRENT);
    assert.equal(result.status, status);
    assert.equal(result.headers['cache-control'], 'no-store'); assert.equal(result.headers.etag, undefined);
  }

  for (const cache of ['public, max-age=31536000, immutable', 'private, max-age=31536000', 'private, max-age=31536000, immutable, stale-while-revalidate=60',
    'max-age=31536000', 'PRIVATE, MAX-AGE=31536000, IMMUTABLE', IMMUTABLE + ', no-transform']) {
    e.state.reply = eager(200, cache);
    const result = await e.request('/src/app.js?v=' + CURRENT);
    assert.equal(result.status, 200, cache);
    assert.equal(result.headers['cache-control'], 'no-store', cache); assert.equal(result.headers.etag, undefined, cache);
  }

  for (const tag of ['W/"' + CURRENT + '"', '"short"', '"' + CURRENT.toUpperCase() + '"', CURRENT, '"' + CURRENT + '", "' + STALE + '"']) {
    e.state.reply = eager(200, IMMUTABLE, tag);
    const result = await e.request('/src/app.js?v=' + CURRENT);
    assert.equal(result.headers['cache-control'], IMMUTABLE, tag);
    assert.equal(result.headers.etag, undefined, 'only a plain 16-hex validator is forwarded: ' + tag);
  }
});

test('only the exact version query is accepted, and never on the document or an API', async t => {
  const e = await fixture(t);
  const url = target => new URL(target, ORIGIN);
  assert.deepEqual(routeFor('GET', url('/src/app.js?v=' + CURRENT)), { stream: false, bootstrap: false, versioned: true });
  assert.deepEqual(routeFor('GET', url('/src/app.js')), { stream: false, bootstrap: false });

  const rejected = ['/?v=' + CURRENT, '/index.html?v=' + CURRENT, '/api/health?v=' + CURRENT, '/api/apps?v=' + CURRENT, '/api/bootstrap?v=' + CURRENT,
    '/src/app.js?v=' + CURRENT.toUpperCase(), '/src/app.js?v=' + CURRENT.slice(1), '/src/app.js?v=' + CURRENT + '0', '/src/app.js?v=', '/src/app.js?v',
    '/src/app.js?v=' + CURRENT + '&v=' + CURRENT, '/src/app.js?v=' + CURRENT + '&pid=1', '/src/app.js?pid=1&v=' + CURRENT, '/src/app.js?V=' + CURRENT,
    '/src/app.js?v=%30123456789abcdef', '/src/app.js?v=' + CURRENT + '&', '/src/app.js?x=' + CURRENT, '/src/app.js?snapshot=1', '/src/styles.css?v=g123456789abcdef'];
  for (const target of rejected) {
    assert.throws(() => routeFor('GET', url(target)), { code: 'INVALID_QUERY' }, target);
    const result = await e.request(target);
    assert.equal(result.status, 400, target); assert.equal(result.body.error.code, 'INVALID_QUERY', target);
    assert.equal(result.headers['cache-control'], 'no-store', target);
  }
  // A versioned path outside the fixed asset list is not a route at all.
  for (const target of ['/src/offline.css?v=' + CURRENT, '/sw.js?v=' + CURRENT, '/src/unknown.js?v=' + CURRENT, '/.aimix-local/gateway/devices.json?v=' + CURRENT]) {
    const result = await e.request(target);
    assert.ok([400, 404].includes(result.status), target + ': ' + result.status); assert.equal(result.headers['cache-control'], 'no-store', target);
  }
  assert.equal(e.calls.length, 0, 'no rejected query reaches the bridge');
});

test('bootstrap snapshot uses the authenticated bootstrap path and no other query', async t => {
  const e = await fixture(t);
  const url = target => new URL(target, ORIGIN);
  assert.deepEqual(routeFor('GET', url('/api/bootstrap?snapshot=1')), { stream: false, bootstrap: true });

  const anonymous = await e.request('/api/bootstrap?snapshot=1', { authenticated: false });
  assert.equal(anonymous.status, 401); assert.equal(e.calls.length, 0);

  const snapshot = await e.request('/api/bootstrap?snapshot=1');
  assert.equal(snapshot.status, 200, snapshot.text);
  assert.equal(snapshot.headers['cache-control'], 'no-store');
  assert.deepEqual(snapshot.body.discovery, { ageMs: 1234, refreshing: true }, 'unknown bridge fields pass through');
  assert.equal(snapshot.body.csrfToken, 'synthetic-backend-csrf');
  assert.equal(snapshot.body.gateway.authenticated, true); assert.equal(snapshot.body.gateway.transport, 'pc-tls');
  assert.match(snapshot.body.gateway.csrfToken, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(snapshot.body.gateway.device.id, e.paired.device.id);
  assert.ok(snapshot.headers['set-cookie']?.some(value => value.startsWith('__Host-aimix_device=' + e.paired.token + ';')), 'the device cookie is refreshed as for a plain bootstrap');
  assert.equal(snapshot.text.includes('tokenHash'), false);
  assert.equal(e.calls.length, 1); assert.equal(e.calls[0].path, '/api/bootstrap?snapshot=1'); assert.equal(e.calls[0].headers.cookie, undefined);

  const plain = await e.request('/api/bootstrap');
  assert.equal(plain.status, 200); assert.equal(plain.body.discovery, undefined); assert.equal(e.calls.at(-1).path, '/api/bootstrap');
  assert.equal(plain.body.gateway.csrfToken, snapshot.body.gateway.csrfToken);

  const before = e.calls.length;
  for (const target of ['/api/bootstrap?snapshot=0', '/api/bootstrap?snapshot=true', '/api/bootstrap?snapshot', '/api/bootstrap?snapshot=1&snapshot=1',
    '/api/bootstrap?snapshot=1&pid=1', '/api/bootstrap?pid=1', '/api/bootstrap?Snapshot=1', '/api/bootstrap?snapshot=%31', '/api/health?snapshot=1', '/api/apps?snapshot=1']) {
    assert.throws(() => routeFor('GET', url(target)), { code: 'INVALID_QUERY' }, target);
    const result = await e.request(target);
    assert.equal(result.status, 400, target); assert.equal(result.body.error.code, 'INVALID_QUERY', target);
  }
  assert.equal(e.calls.length, before);

  // A revoked device gets no snapshot either, and the bridge is not asked.
  await e.store.revoke(e.paired.device.id);
  assert.equal((await e.request('/api/bootstrap?snapshot=1')).status, 401);
  assert.equal(e.calls.length, before);
});
