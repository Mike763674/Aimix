'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const net = require('node:net');
const tls = require('node:tls');
const http = require('node:http');
const https = require('node:https');
const { DeviceStore } = require('../gateway/device-store.cjs');
const { createGateway } = require('../gateway/server.cjs');

const TEMPORARY = path.join(__dirname, '.tmp');
const ORIGIN = 'https://localhost';
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

async function until(read, label, timeout = 8000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await read();
    if (value) return value;
    await delay(15);
  }
  assert.fail('Timed out: ' + label);
}

async function within(promise, label, timeout = 4000) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Timed out: ' + label)), timeout); })]);
  } finally { clearTimeout(timer); }
}

// Streams stay open and history reads are held until released, so the test
// controls exactly how many forwards one device owns at a time.
async function fixture(t, options = {}) {
  await fs.mkdir(TEMPORARY, { recursive: true });
  const root = await fs.mkdtemp(path.join(TEMPORARY, 'gateway-connections-'));
  const key = await fs.readFile(path.join(__dirname, 'fixtures', 'tls-localhost-key.pem'));
  const cert = await fs.readFile(path.join(__dirname, 'fixtures', 'tls-localhost-cert.pem'));
  const calls = [], held = new Set(), streams = new Set();
  const backend = http.createServer((request, response) => {
    calls.push(request.url); request.resume();
    if (request.url === '/api/notifications' || /\/stream(?:\?|$)/.test(request.url)) {
      response.writeHead(200, { 'Content-Type': 'text/event-stream' }); response.write('event: heartbeat\ndata: {}\n\n');
      streams.add(response); response.once('close', () => streams.delete(response));
    } else if (request.url.includes('/events?')) {
      held.add(response); response.once('close', () => held.delete(response));
    } else {
      response.writeHead(200, { 'Content-Type': 'application/json' }); response.end(JSON.stringify({ ok: true }));
    }
  });
  await new Promise((resolve, reject) => { backend.once('error', reject); backend.listen(0, '127.0.0.1', resolve); });
  assert.notEqual(backend.address().port, 43180, 'test must never use the running application backend');
  const store = new DeviceStore({ projectRoot: root });
  const gateway = createGateway({ projectRoot: path.resolve(__dirname, '..'), publicOrigin: ORIGIN, backendPort: backend.address().port, key, cert, store, ...options });
  await gateway.listen(0);
  const port = gateway.server.address().port;
  assert.notEqual(port, 43181, 'test uses an independent ephemeral HTTPS listener');
  const opened = new Set();
  t.after(async () => {
    for (const request of opened) request.destroy();
    await gateway.close(); backend.closeAllConnections(); await new Promise(resolve => backend.close(resolve));
    const actual = await fs.realpath(root), relative = path.relative(await fs.realpath(TEMPORARY), actual);
    assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative));
    await fs.rm(actual, { recursive: true, force: true });
  });
  async function pair(label) {
    const issued = await store.mintPairing({ label }), paired = await store.pair(issued.code);
    return { id: paired.device.id, cookie: '__Host-aimix_device=' + paired.token };
  }
  // Resolves when the whole response has arrived. `agent: false` gives every
  // request its own socket unless a keep-alive agent is passed.
  function send(target, { device, agent = false } = {}) {
    return new Promise((resolve, reject) => {
      const request = https.get({ hostname: '127.0.0.1', port, servername: 'localhost', ca: cert, rejectUnauthorized: true, agent, path: target,
        headers: { Host: 'localhost', ...(device ? { Cookie: device.cookie } : {}) } }, response => {
        const chunks = [];
        response.on('data', chunk => chunks.push(chunk)); response.once('error', reject);
        response.once('end', () => {
          let body = null;
          try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* CSS and manifests are intentional. */ }
          resolve({ status: response.statusCode, headers: response.headers, body, socket: request.socket, reused: request.reusedSocket });
        });
      });
      opened.add(request); request.once('close', () => opened.delete(request));
      request.once('error', reject);
    });
  }
  // Resolves on the first event of a stream that stays open.
  function open(target, device) {
    return new Promise((resolve, reject) => {
      const request = https.get({ hostname: '127.0.0.1', port, servername: 'localhost', ca: cert, rejectUnauthorized: true, agent: false, path: target,
        headers: { Host: 'localhost', Cookie: device.cookie } }, response => {
        if (response.statusCode !== 200) { response.resume(); reject(new Error('stream rejected: ' + response.statusCode)); return; }
        const closed = new Promise(done => { response.once('close', done); response.once('error', done); });
        response.once('data', () => resolve({ request, response, closed }));
      });
      opened.add(request); request.once('close', () => opened.delete(request));
      request.once('error', reject);
    });
  }
  function release(count = Infinity) {
    for (const response of [...held].slice(0, count)) {
      held.delete(response);
      response.writeHead(200, { 'Content-Type': 'application/json' }); response.end(JSON.stringify({ ok: true, events: [] }));
    }
  }
  // A bare keep-alive connection without any client-side idle policy, so only
  // the gateway decides when it closes. Used for bodies sent with a length.
  function raw() {
    const socket = tls.connect({ host: '127.0.0.1', port, servername: 'localhost', ca: cert, rejectUnauthorized: true });
    const opened = Date.now();
    let buffer = Buffer.alloc(0), waiting = null, ended = false;
    const closed = new Promise(resolve => socket.once('close', () => { ended = true; waiting?.reject(new Error('connection closed')); resolve(Date.now() - opened); }));
    socket.on('error', () => {});
    socket.on('data', chunk => {
      buffer = Buffer.concat([buffer, chunk]);
      const end = buffer.indexOf('\r\n\r\n');
      if (!waiting || end < 0) return;
      const head = buffer.subarray(0, end).toString('latin1').split('\r\n');
      const headers = Object.fromEntries(head.slice(1).map(line => [line.slice(0, line.indexOf(':')).toLowerCase(), line.slice(line.indexOf(':') + 1).trim()]));
      const length = Number(headers['content-length']);
      if (!Number.isSafeInteger(length) || buffer.length < end + 4 + length) return;
      buffer = buffer.subarray(end + 4 + length);
      const { resolve } = waiting; waiting = null;
      resolve({ status: Number(head[0].split(' ')[1]), headers });
    });
    t.after(() => socket.destroy());
    return { closed, get closedNow() { return ended; },
      get(target, device) {
        return new Promise((resolve, reject) => {
          if (ended) return reject(new Error('connection closed'));
          waiting = { resolve, reject };
          socket.write('GET ' + target + ' HTTP/1.1\r\nHost: localhost\r\n' + (device ? 'Cookie: ' + device.cookie + '\r\n' : '') + '\r\n');
        });
      } };
  }
  return { gateway, store, calls, held, streams, pair, send, open, release, raw };
}

test('paired connections get a 35 second idle allowance and the configuration is bounded', async () => {
  const key = await fs.readFile(path.join(__dirname, 'fixtures', 'tls-localhost-key.pem'));
  const cert = await fs.readFile(path.join(__dirname, 'fixtures', 'tls-localhost-cert.pem'));
  // Nothing listens and no device storage is touched; only the listener's configuration is read.
  const store = new DeviceStore({ projectRoot: path.join(TEMPORARY, 'gateway-connections-unused') });
  const configured = createGateway({ publicOrigin: ORIGIN, backendPort: 1, key, cert, store });
  assert.equal(configured.server.keepAliveTimeout, 35000);
  assert.equal(configured.server.headersTimeout, 10000);
  assert.equal(configured.server.requestTimeout, 65000);
  assert.ok(configured.server.maxConnections >= 64);
  assert.equal(createGateway({ publicOrigin: ORIGIN, backendPort: 1, key, cert, store, keepAliveTimeoutMs: 60000 }).server.keepAliveTimeout, 60000);
  for (const value of [0, 999, 120001, 1500.5, NaN, Infinity, '35000', null]) {
    assert.throws(() => createGateway({ publicOrigin: ORIGIN, backendPort: 1, key, cert, store, keepAliveTimeoutMs: value }), { code: 'INVALID_GATEWAY_CONFIG' }, String(value));
    assert.throws(() => createGateway({ publicOrigin: ORIGIN, backendPort: 1, key, cert, store, anonymousKeepAliveTimeoutMs: value }), { code: 'INVALID_GATEWAY_CONFIG' }, String(value));
  }
});

test('an idle paired socket is reused after a gap; unpaired and revoked sockets keep the short allowance', { timeout: 30000 }, async t => {
  const e = await fixture(t, { keepAliveTimeoutMs: 4000, anonymousKeepAliveTimeoutMs: 1000 });
  const device = await e.pair('synthetic keep-alive device');
  // Node's own agent stops reusing a socket one second before the announced
  // allowance, so the idle gap below stays inside both sides' limits.
  const agent = new https.Agent({ keepAlive: true, maxSockets: 1 });
  t.after(() => agent.destroy());

  const first = await e.send('/api/health', { device, agent });
  assert.equal(first.status, 200); assert.equal(first.reused, false);
  assert.equal(first.headers.connection, 'keep-alive'); assert.equal(first.headers['keep-alive'], 'timeout=4');
  const paired = e.raw();
  assert.equal((await paired.get('/gateway/session', device)).headers['keep-alive'], 'timeout=4');

  const anonymous = e.raw();
  const css = await anonymous.get('/gateway/pair.css');
  assert.equal(css.status, 200); assert.equal(css.headers['keep-alive'], 'timeout=1', 'an unpaired peer is told its shorter allowance');
  const denied = await anonymous.get('/gateway/session');
  assert.equal(denied.status, 401); assert.equal(denied.headers['keep-alive'], 'timeout=1');

  // The same socket earns the long allowance once a paired device has used it,
  // and keeps it for the public files the page fetches without credentials.
  const upgraded = e.raw();
  assert.equal((await upgraded.get('/gateway/pair.css')).headers['keep-alive'], 'timeout=1');
  assert.equal((await upgraded.get('/gateway/session', device)).headers['keep-alive'], 'timeout=4');
  const manifest = await upgraded.get('/manifest.webmanifest');
  assert.equal(manifest.status, 200); assert.equal(manifest.headers['keep-alive'], 'timeout=4');

  const idleSince = Date.now();
  await delay(1700);
  const lifetime = await within(anonymous.closed, 'the unpaired idle socket stayed open past its allowance', 1500);
  assert.ok(lifetime >= 900, 'the unpaired socket was kept for its allowance, not dropped at once: ' + lifetime + 'ms');
  assert.equal(paired.closedNow, false); assert.equal(upgraded.closedNow, false);

  const second = await e.send('/api/health', { device, agent });
  assert.equal(second.status, 200); assert.equal(second.reused, true, 'the paired socket survived an idle gap longer than the old allowance');
  assert.equal(second.socket, first.socket);
  assert.equal((await paired.get('/gateway/session', device)).status, 200);
  assert.equal((await upgraded.get('/gateway/session', device)).status, 200);
  assert.ok(Date.now() - idleSince >= 1700);

  // Revocation ends the long allowance for sockets that are merely idle.
  const revokedAt = Date.now();
  await e.store.revoke(device.id);
  await within(Promise.all([paired.closed, upgraded.closed]), 'revoked idle sockets kept the paired allowance', 2800);
  assert.ok(Date.now() - revokedAt >= 700, 'idle sockets get the short allowance, they are not cut mid-flight');
  assert.equal((await e.send('/api/health', { device })).status, 401);
});

test('Node keeps an idle keep-alive socket past headersTimeout and requestTimeout', { timeout: 20000 }, async t => {
  // The gateway's 35 second allowance exceeds its 10 and 15 second request
  // timers. This pins the runtime behaviour that makes that combination work.
  const server = http.createServer({ connectionsCheckingInterval: 100 }, (request, response) => { request.resume(); response.end('ok'); });
  server.headersTimeout = 300; server.requestTimeout = 500; server.keepAliveTimeout = 5000;
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  t.after(async () => { agent.destroy(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const port = server.address().port;

  // Control: the request timers are active here. An unfinished header is cut off.
  const unfinished = net.connect(port, '127.0.0.1');
  const cut = new Promise(resolve => unfinished.once('close', resolve));
  unfinished.on('error', () => {}); unfinished.on('data', () => {});
  unfinished.write('GET / HTTP/1.1\r\nHost: localhost\r\n');
  await within(cut, 'an unfinished request header was never timed out', 5000);

  const get = () => new Promise((resolve, reject) => {
    const request = http.get({ hostname: '127.0.0.1', port, agent, path: '/' }, response => {
      response.resume(); response.once('end', () => resolve({ status: response.statusCode, socket: request.socket, reused: request.reusedSocket }));
    });
    request.once('error', reject);
  });
  const first = await get();
  await delay(1500);
  const second = await get();
  assert.equal(second.status, 200); assert.equal(second.reused, true); assert.equal(second.socket, first.socket);
});

test('streams and short requests are limited separately for each device, and revocation closes both kinds', { timeout: 40000 }, async t => {
  const e = await fixture(t);
  const a = await e.pair('synthetic device A'), b = await e.pair('synthetic device B');
  const limited = result => { assert.equal(result.status, 429); assert.equal(result.body.error.code, 'CONNECTION_LIMIT'); };

  // The page stream and the app's notification stream are open for the whole session.
  const streams = [await e.open('/api/profiles/lab-claude/stream?after=0', a), await e.open('/gateway/notifications', a)];
  const settled = [];
  const pending = Array.from({ length: 12 }, (_, index) => e.send('/api/profiles/lab-claude/events?after=' + index, { device: a })
    .then(result => { settled.push(result); return result; }, error => { settled.push({ error }); return { error }; }));
  await until(() => e.held.size === 12, 'twelve short reads beside two open streams');
  assert.equal(settled.length, 0);

  const forwarded = e.calls.length;
  limited(await e.send('/api/profiles/lab-claude/events?after=99', { device: a }));
  limited(await e.send('/api/apps', { device: a }));
  assert.equal(e.calls.length, forwarded, 'a refused request never reaches the bridge');

  // Streams have their own budget of four, unaffected by the short requests.
  streams.push(await e.open('/api/profiles/lab-codex/stream?after=0', a), await e.open('/api/profiles/codex-local/stream?after=0', a));
  assert.equal(e.streams.size, 4);
  limited(await e.send('/api/profiles/lab-claude/stream?after=7', { device: a }));
  limited(await e.send('/gateway/notifications', { device: a }));
  assert.equal(e.streams.size, 4);

  // Another device is not affected by A's budget.
  assert.equal((await e.send('/api/apps', { device: b })).status, 200);
  const other = await e.open('/api/profiles/lab-claude/stream?after=0', b);

  // A finished read frees its place.
  e.release(1);
  await until(() => settled.length === 1, 'one released read');
  assert.equal(settled[0].status, 200);
  await until(async () => (await e.send('/api/apps', { device: a })).status === 200, 'a freed short-request place');

  const closed = Promise.all(streams.map(stream => stream.closed));
  await e.store.revoke(a.id);
  await within(closed, 'revocation left a stream open');
  await until(() => e.held.size === 0 && e.streams.size === 1, 'revocation left an upstream request open');
  const results = await within(Promise.all(pending), 'revocation left a held read open');
  assert.equal(results.filter(result => result.error).length, 11, 'every held read of the revoked device was cut off');
  assert.equal((await e.send('/api/apps', { device: a })).status, 401);
  assert.equal((await e.send('/api/apps', { device: b })).status, 200);
  other.request.destroy(); await within(other.closed, 'second device stream close');
});

test('all devices together stay below the listener socket ceiling', { timeout: 40000 }, async t => {
  const e = await fixture(t);
  const devices = [];
  for (let index = 0; index < 5; index++) devices.push(await e.pair('synthetic device ' + index));
  const pending = [];
  for (const device of devices.slice(0, 4)) {
    for (let index = 0; index < 12; index++) pending.push(e.send('/api/profiles/lab-claude/events?after=' + index, { device }));
  }
  await until(() => e.held.size === 48, 'forty-eight concurrent reads from four devices');
  assert.ok(e.gateway.server.maxConnections > 48 + 2);
  const forwarded = e.calls.length;
  for (const device of [devices[4], devices[0]]) {
    const result = await e.send('/api/apps', { device });
    assert.equal(result.status, 429); assert.equal(result.body.error.code, 'CONNECTION_LIMIT');
  }
  assert.equal(e.calls.length, forwarded);
  e.release();
  for (const result of await within(Promise.all(pending), 'released reads', 8000)) assert.equal(result.status, 200);
  await until(async () => (await e.send('/api/apps', { device: devices[4] })).status === 200, 'capacity after release');
});

test('silent TCP connections that never start TLS cannot fill the listener', { timeout: 30000 }, async t => {
  const e = await fixture(t), port = e.gateway.server.address().port;
  const silent = [];
  // More silent connections than the old 64-socket ceiling, all left idle.
  for (let index = 0; index < 70; index++) {
    const socket = net.connect({ host: '127.0.0.1', port }); socket.on('error', () => {});
    silent.push(socket); t.after(() => socket.destroy());
  }
  await until(() => silent.every(socket => socket.remotePort), 'silent sockets connected');
  await delay(3200);
  // New arrivals push out the silent ones that waited longest; a real client still gets in.
  const device = await e.pair('after silent flood');
  const result = await within(e.send('/api/apps', { device }), 'paired request beside silent sockets', 8000);
  assert.equal(result.status, 200);
  assert.ok(silent.some(socket => socket.destroyed || socket.readyState === 'closed'), 'the longest-waiting silent sockets were closed');
});
