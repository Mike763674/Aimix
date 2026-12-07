'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const http = require('node:http');
const https = require('node:https');
const { DeviceStore } = require('../gateway/device-store.cjs');
const { createGateway } = require('../gateway/server.cjs');

const DAY = 24 * 60 * 60 * 1000;
const COOKIE = '__Host-aimix_device';
async function sandbox(t) {
  const base = path.join(__dirname, '.tmp'); await fs.mkdir(base, { recursive: true });
  const projectRoot = await fs.mkdtemp(path.join(base, 'gateway-remembered-'));
  t.after(async () => {
    const resolved = await fs.realpath(projectRoot), relative = path.relative(await fs.realpath(base), resolved);
    assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative)); await fs.rm(resolved, { recursive: true, force: true });
  });
  return projectRoot;
}

test('default devices are remembered beyond thirty days and server restarts until explicitly revoked', async t => {
  const projectRoot = await sandbox(t); let clock = Date.now();
  let store = new DeviceStore({ projectRoot, now: () => clock }); await store.initialize();
  const code = await store.mintPairing(); const paired = await store.pair(code.code);
  assert.equal(paired.device.expiresAt, null);
  const file = path.join(projectRoot, '.aimix-local/gateway/devices.json');
  const saved = await fs.readFile(file, 'utf8');
  assert.equal(JSON.parse(saved).devices[0].expiresAt, null);
  assert.equal(saved.includes(paired.token), false);
  clock += 31 * DAY;
  assert.deepEqual(await store.authenticate(paired.token), paired.device);
  assert.equal(await store.sweepExpired(), 0);
  clock += 730 * DAY;
  store = new DeviceStore({ projectRoot, now: () => clock }); await store.initialize();
  assert.deepEqual(await store.authenticate(paired.token), paired.device);
  assert.deepEqual(store.list(), [paired.device]);
  assert.equal(await fs.readFile(file, 'utf8'), saved, 'returning remembered devices need no disk rewrite or replacement token');
  await assert.rejects(store.pair(code.code), { code: 'PAIRING_CODE_INVALID' });
  await store.revoke(paired.device.id);
  store = new DeviceStore({ projectRoot, now: () => clock }); await store.initialize();
  assert.equal(await store.authenticate(paired.token), null);
  assert.deepEqual(store.list(), []);
});

test('a valid unexpired legacy token becomes remembered; expired or revoked legacy devices never revive', async t => {
  const projectRoot = await sandbox(t); let clock = Date.now();
  const legacy = new DeviceStore({ projectRoot, now: () => clock, deviceTtlMs: 30 * DAY }); await legacy.initialize();
  const firstCode = await legacy.mintPairing(), first = await legacy.pair(firstCode.code);
  const revokedCode = await legacy.mintPairing(), revoked = await legacy.pair(revokedCode.code); await legacy.revoke(revoked.device.id);
  clock += DAY;
  const current = new DeviceStore({ projectRoot, now: () => clock }); await current.initialize();
  assert.equal(current.list()[0].expiresAt, first.device.expiresAt, 'legacy data is not silently widened merely by loading');
  assert.equal(await current.authenticate(crypto.randomBytes(32).toString('base64url')), null);
  assert.equal(current.list()[0].expiresAt, first.device.expiresAt);
  assert.equal((await current.authenticate(first.token)).expiresAt, null);
  assert.equal(await current.authenticate(revoked.token), null);
  clock += 40 * DAY;
  assert.equal((await current.authenticate(first.token)).expiresAt, null);
  assert.equal(JSON.parse(await fs.readFile(path.join(projectRoot, '.aimix-local/gateway/devices.json'), 'utf8')).devices[0].expiresAt, null);

  const expiredRoot = path.join(projectRoot, 'expired'); await fs.mkdir(expiredRoot);
  const expiring = new DeviceStore({ projectRoot: expiredRoot, now: () => clock, deviceTtlMs: 1000 }); await expiring.initialize();
  const expiresCode = await expiring.mintPairing(), expires = await expiring.pair(expiresCode.code);
  clock += 1000;
  const afterExpiry = new DeviceStore({ projectRoot: expiredRoot, now: () => clock }); await afterExpiry.initialize();
  assert.equal(await afterExpiry.authenticate(expires.token), null); assert.deepEqual(afterExpiry.list(), []);
});

test('remembered-device migration failures and malformed expiration records fail closed', async t => {
  const projectRoot = await sandbox(t); const clock = Date.now();
  const legacy = new DeviceStore({ projectRoot, now: () => clock, deviceTtlMs: 1000 }); await legacy.initialize();
  const code = await legacy.mintPairing(), paired = await legacy.pair(code.code);
  const file = path.join(projectRoot, '.aimix-local/gateway/devices.json');
  const before = await fs.readFile(file, 'utf8');
  const current = new DeviceStore({ projectRoot, now: () => clock }); await current.initialize();
  const revocations = []; current.on('revoked', item => revocations.push(item));
  const originalRename = fs.rename;
  fs.rename = async (from, to) => { if (to === file) throw new Error('synthetic persistence failure'); return originalRename(from, to); };
  try { assert.equal(await current.authenticate(paired.token), null); } finally { fs.rename = originalRename; }
  assert.equal(await fs.readFile(file, 'utf8'), before);
  assert.equal(revocations[0].reason, 'store-unavailable'); assert.deepEqual(current.list(), []);
  for (const deviceTtlMs of [0, -1, 30 * DAY + 1, 1.5, 'forever']) assert.throws(() => new DeviceStore({ projectRoot, deviceTtlMs }), { code: 'INVALID_DEVICE_TTL' });
  for (const invalid of [undefined, 'never', false, -1]) {
    const value = JSON.parse(before); value.devices[0].expiresAt = invalid; await fs.writeFile(file, JSON.stringify(value));
    await assert.rejects(new DeviceStore({ projectRoot, now: () => clock }).initialize(), { code: 'INVALID_DEVICE_STORE' });
  }
});

test('remembered HTTPS cookie refreshes without re-pairing, survives gateway restart, and still honors revocation, SSE closure and logout', { timeout: 15000 }, async t => {
  const projectRoot = await sandbox(t); let clock = Date.now();
  const key = await fs.readFile(path.join(__dirname, 'fixtures/tls-localhost-key.pem'));
  const cert = await fs.readFile(path.join(__dirname, 'fixtures/tls-localhost-cert.pem'));
  const backendSockets = new Set();
  const backend = http.createServer((request, response) => {
    if (request.url === '/api/bootstrap') { response.writeHead(200, { 'Content-Type': 'application/json' }); response.end(JSON.stringify({ mode: 'lab', profiles: [], csrfToken: 'synthetic-csrf' })); }
    else { response.writeHead(200, { 'Content-Type': 'text/event-stream' }); response.write('event: heartbeat\ndata: {}\n\n'); }
  });
  backend.on('connection', socket => { backendSockets.add(socket); socket.once('close', () => backendSockets.delete(socket)); });
  await new Promise(resolve => backend.listen(0, '127.0.0.1', resolve));
  assert.notEqual(backend.address().port, 43180);
  let gateway, store;
  async function start() {
    store = new DeviceStore({ projectRoot, now: () => clock });
    gateway = createGateway({ projectRoot, publicOrigin: 'https://localhost', backendPort: backend.address().port, key, cert, store, now: () => clock });
    await gateway.listen(0); assert.notEqual(gateway.server.address().port, 43181);
  }
  await start();
  t.after(async () => { await gateway?.close(); for (const socket of backendSockets) socket.destroy(); await new Promise(resolve => backend.close(resolve)); });
  function request(target, { cookie, data, headers = {} } = {}) {
    return new Promise((resolve, reject) => {
      const bytes = data === undefined ? undefined : Buffer.from(JSON.stringify(data));
      const outgoing = https.request({ hostname: '127.0.0.1', port: gateway.server.address().port, servername: 'localhost', ca: cert, rejectUnauthorized: true, agent: false,
        method: bytes ? 'POST' : 'GET', path: target, headers: { Host: 'localhost', ...(cookie ? { Cookie: cookie } : {}),
          ...(bytes ? { Origin: 'https://localhost', 'Content-Type': 'application/json', 'Content-Length': bytes.length } : {}), ...headers } }, response => {
        const chunks = []; response.on('data', chunk => chunks.push(chunk)); response.once('error', reject);
        response.once('end', () => resolve({ status: response.statusCode, headers: response.headers, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
      }); outgoing.once('error', reject); outgoing.end(bytes);
    });
  }
  const issued = await store.mintPairing();
  const pairing = await request('/gateway/pair', { data: { code: issued.code } }); assert.equal(pairing.status, 200);
  const pairCookie = pairing.headers['set-cookie'][0], cookie = pairCookie.split(';')[0];
  for (const expected of ['HttpOnly', 'Secure', 'SameSite=Strict', 'Path=/', 'Max-Age=34560000']) assert.ok(pairCookie.includes(expected));
  let bootstrap = await request('/api/bootstrap', { cookie });
  assert.equal(bootstrap.body.gateway.device.expiresAt, null);
  assert.equal(bootstrap.headers['set-cookie'][0], pairCookie);
  assert.equal(JSON.stringify(bootstrap.body).includes(cookie.slice(COOKIE.length + 1)), false);

  let stream;
  const streamReady = new Promise((resolve, reject) => {
    const outgoing = https.get({ hostname: '127.0.0.1', port: gateway.server.address().port, servername: 'localhost', ca: cert, rejectUnauthorized: true, agent: false,
      path: '/api/profiles/lab-claude/stream', headers: { Host: 'localhost', Cookie: cookie } }, response => {
      stream = response; stream.on('error', () => {}); stream.once('data', resolve);
    }); outgoing.once('error', reject);
  });
  await streamReady;
  clock += 45 * DAY;
  assert.equal(await store.sweepExpired(), 0); assert.equal(stream.destroyed, false);
  bootstrap = await request('/api/bootstrap', { cookie });
  assert.equal(bootstrap.status, 200); assert.equal(bootstrap.headers['set-cookie'][0], pairCookie, 'every successful bootstrap refreshes the same cookie for 400 more days');
  await gateway.close(); await start();
  bootstrap = await request('/api/bootstrap', { cookie });
  assert.equal(bootstrap.status, 200); assert.equal(bootstrap.body.gateway.device.expiresAt, null);
  assert.equal(bootstrap.headers['set-cookie'][0], pairCookie);
  const closed = new Promise(resolve => {
    const outgoing = https.get({ hostname: '127.0.0.1', port: gateway.server.address().port, servername: 'localhost', ca: cert, rejectUnauthorized: true, agent: false,
      path: '/api/profiles/lab-claude/stream', headers: { Host: 'localhost', Cookie: cookie } }, response => {
      response.on('error', () => {}); response.once('close', resolve); response.once('data', () => { void store.revoke(bootstrap.body.gateway.device.id); });
    }); outgoing.on('error', resolve);
  });
  await Promise.race([closed, new Promise((_, reject) => { const timer = setTimeout(() => reject(new Error('revoked remembered SSE did not close')), 3000); timer.unref(); })]);
  const denied = await request('/api/bootstrap', { cookie }); assert.equal(denied.status, 401); assert.equal(denied.headers['set-cookie'], undefined);

  const nextCode = await store.mintPairing(); const nextPair = await request('/gateway/pair', { data: { code: nextCode.code } });
  const nextCookie = nextPair.headers['set-cookie'][0].split(';')[0];
  const next = await request('/api/bootstrap', { cookie: nextCookie });
  const logout = await request('/gateway/logout', { cookie: nextCookie, data: {}, headers: { 'X-AImix-CSRF': next.body.csrfToken, 'X-AImix-Device-CSRF': next.body.gateway.csrfToken } });
  assert.equal(logout.status, 200); assert.match(logout.headers['set-cookie'][0], /Max-Age=0/);
  assert.equal((await request('/api/bootstrap', { cookie: nextCookie })).status, 401);
});
