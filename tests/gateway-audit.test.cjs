'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const http = require('node:http');
const https = require('node:https');
const { EventEmitter } = require('node:events');
const { createGateway } = require('../gateway/server.cjs');

// Independent loopback listeners, an in-memory store, and the repository's
// synthetic TLS fixture only. Never load real pairing/configuration/AI state.
const ORIGIN = 'https://localhost';
const TOKEN = Buffer.alloc(32, 7).toString('base64url');
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

async function resources(t, store) {
  const cert = await fs.readFile(path.join(__dirname, 'fixtures', 'tls-localhost-cert.pem'));
  const key = await fs.readFile(path.join(__dirname, 'fixtures', 'tls-localhost-key.pem'));
  const posts = [], backendSockets = new Set();
  const backend = http.createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    if (request.method === 'POST') posts.push({ path: request.url, body: Buffer.concat(chunks).toString('utf8') });
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify(request.url === '/api/bootstrap'
      ? { mode: 'lab', instanceId: 'synthetic-audit-backend', profiles: [], csrfToken: 'synthetic-csrf' }
      : { ok: true }));
  });
  backend.on('connection', socket => { backendSockets.add(socket); socket.once('close', () => backendSockets.delete(socket)); });
  await new Promise(resolve => backend.listen(0, '127.0.0.1', resolve));
  assert.notEqual(backend.address().port, 43180);
  const gateway = createGateway({ publicOrigin: ORIGIN, backendPort: backend.address().port, key, cert, store });
  t.after(async () => {
    await gateway.close();
    // Defensive cleanup also covers the startup/close race this test detects.
    if (gateway.server.listening) await new Promise(resolve => gateway.server.close(resolve));
    for (const socket of backendSockets) socket.destroy();
    await new Promise(resolve => backend.close(resolve));
  });
  function request(target, { data, headers = {} } = {}) {
    const bytes = data === undefined ? undefined : Buffer.from(JSON.stringify(data));
    return new Promise((resolve, reject) => {
      const req = https.request({ hostname: '127.0.0.1', port: gateway.server.address().port, servername: 'localhost', ca: cert,
        rejectUnauthorized: true, agent: false, method: data === undefined ? 'GET' : 'POST', path: target,
        headers: { Host: 'localhost', Cookie: '__Host-aimix_device=' + TOKEN,
          ...(bytes ? { Origin: ORIGIN, 'Content-Type': 'application/json', 'Content-Length': bytes.length } : {}), ...headers }
      }, response => {
        const chunks = []; response.on('data', chunk => chunks.push(chunk));
        response.once('error', reject);
        response.once('end', () => resolve({ status: response.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
      });
      req.once('error', reject);
      req.setTimeout(3000, () => req.destroy(new Error('synthetic audit request timed out')));
      req.end(bytes);
    });
  }
  return { gateway, posts, request };
}

function memoryStore() {
  const store = new EventEmitter();
  const device = Object.freeze({ id: '00000000-0000-4000-8000-000000000007', label: 'synthetic audit device', createdAt: Date.now(), expiresAt: Date.now() + 3600000 });
  store.initialize = async () => store;
  store.authenticate = async token => token === TOKEN ? device : null;
  store.sweepExpired = async () => 0;
  return { store, device };
}

test('close during device-store initialization must not open a listener afterward', { timeout: 5000 }, async t => {
  const { store } = memoryStore();
  const entered = deferred(), held = deferred();
  store.initialize = async () => { entered.resolve(); await held.promise; return store; };
  const { gateway } = await resources(t, store);
  const starting = gateway.listen(0).catch(error => error);
  await entered.promise;
  const closing = gateway.close();
  held.resolve();
  await starting;
  await closing;
  assert.equal(gateway.server.listening, false, 'a completed close must prevent late listen after the initialization await');
  await assert.rejects(gateway.listen(0), { code: 'GATEWAY_CLOSING' });
});

test('close during the final POST authorization must not create an upstream write afterward', { timeout: 5000 }, async t => {
  const { store, device } = memoryStore();
  const { gateway, posts, request } = await resources(t, store);
  await gateway.listen(0);
  const bootstrap = await request('/api/bootstrap');
  assert.equal(bootstrap.status, 200);
  const entered = deferred(), held = deferred();
  let postAuthentications = 0;
  store.authenticate = async token => {
    if (++postAuthentications === 2) { entered.resolve(); await held.promise; }
    return token === TOKEN ? device : null;
  };
  const sending = request('/api/profiles/claude-xx/messages', {
    data: { text: 'synthetic-only-audit', requestId: 'synthetic-audit-request', controlToken: 'synthetic-control-token' },
    headers: { 'X-AImix-CSRF': bootstrap.body.csrfToken, 'X-AImix-Device-CSRF': bootstrap.body.gateway.csrfToken }
  }).catch(() => null);
  await entered.promise;
  await gateway.close();
  // Let response/socket close notifications fully drain before auth resumes.
  await delay(25);
  held.resolve();
  await sending;
  await delay(100);
  assert.equal(posts.length, 0, 'closed gateway must not forward a POST resumed after an async auth check');
});
