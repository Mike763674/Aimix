'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const http = require('node:http');
const https = require('node:https');
const { DeviceStore } = require('../gateway/device-store.cjs');
const { createGateway } = require('../gateway/server.cjs');

test('notification SSE requires pairing, forwards only a validated cursor, and revocation closes it', { timeout: 10000 }, async t => {
  const base = path.resolve(__dirname, '.tmp'); await fs.mkdir(base, { recursive: true });
  const temp = await fs.mkdtemp(path.join(base, 'notify-gateway-'));
  const calls = [], responses = new Set();
  const backend = http.createServer((req, res) => {
    calls.push({ path: req.url, headers: req.headers }); responses.add(res); res.once('close', () => responses.delete(res));
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('id: 11111111-1111-4111-8111-111111111111:1\nevent: cursor\ndata: {"id":"11111111-1111-4111-8111-111111111111:1","createdAt":1}\n\n');
  });
  const cert = await fs.readFile(path.join(__dirname, 'fixtures/tls-localhost-cert.pem'));
  const key = await fs.readFile(path.join(__dirname, 'fixtures/tls-localhost-key.pem'));
  await new Promise(resolve => backend.listen(0, '127.0.0.1', resolve));
  const store = new DeviceStore({ projectRoot: temp });
  const gateway = createGateway({ projectRoot: path.resolve(__dirname, '..'), publicOrigin: 'https://localhost', backendPort: backend.address().port, cert, key, store });
  await gateway.listen(0);
  t.after(async () => {
    await gateway.close(); for (const res of responses) res.destroy(); await new Promise(resolve => backend.close(resolve));
    const relative = path.relative(base, path.resolve(temp)); assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative));
    await fs.rm(temp, { recursive: true, force: true });
  });
  function open(headers = {}, route = '/gateway/notifications') {
    return new Promise((resolve, reject) => {
      const request = https.get({ hostname: '127.0.0.1', port: gateway.server.address().port, servername: 'localhost', ca: cert, path: route, headers: { Host: 'localhost', ...headers } }, response => resolve({ request, response }));
      request.on('error', reject);
    });
  }
  const rejected = await open(); assert.equal(rejected.response.statusCode, 401); rejected.response.resume(); assert.equal(calls.length, 0);
  const issued = await store.mintPairing({ label: 'synthetic notification device' }), paired = await store.pair(issued.code);
  const cookie = '__Host-aimix_device=' + paired.token;
  const invalid = await open({ Cookie: cookie, 'Last-Event-ID': 'bad-cursor' }); assert.equal(invalid.response.statusCode, 400); invalid.response.resume(); assert.equal(calls.length, 0);
  const stream = await open({ Cookie: cookie, 'Last-Event-ID': '11111111-1111-4111-8111-111111111111:0', 'X-Forwarded-Host': 'untrusted' });
  assert.equal(stream.response.statusCode, 200); assert.match(stream.response.headers['content-type'], /text\/event-stream/);
  assert.equal(calls.length, 1); assert.equal(calls[0].path, '/api/notifications'); assert.equal(calls[0].headers.cookie, undefined);
  assert.equal(calls[0].headers['x-forwarded-host'], undefined); assert.equal(calls[0].headers['last-event-id'], '11111111-1111-4111-8111-111111111111:0');
  stream.response.resume();
  const closed = new Promise(resolve => stream.response.once('close', resolve)); await store.revoke(paired.device.id); await closed;
  const after = await open({ Cookie: cookie }); assert.equal(after.response.statusCode, 401); after.response.resume();
});
