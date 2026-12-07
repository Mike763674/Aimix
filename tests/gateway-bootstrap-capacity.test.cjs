'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs/promises'), path = require('node:path'), http = require('node:http'), https = require('node:https');
const { createGateway } = require('../gateway/server.cjs');

test('authenticated bootstrap retains thousands of selected conversations and pending states while still bounding the upstream body', async t => {
  const base = path.join(__dirname, '.tmp'); await fs.mkdir(base, { recursive: true });
  const root = await fs.mkdtemp(path.join(base, 'bootstrap-capacity-'));
  const cert = await fs.readFile(path.join(__dirname, 'fixtures/tls-localhost-cert.pem'));
  const key = await fs.readFile(path.join(__dirname, 'fixtures/tls-localhost-key.pem'));
  const profiles = Array.from({ length: 4096 }, (_, index) => {
    const id = '11111111-1111-4111-8111-' + index.toString(16).padStart(12, '0');
    return { id: 'codex-' + id, threadId: id, conversationId: id, label: '合成会话'.repeat(40), provider: 'codex', kind: 'real',
      status: 'read-only', source: 'codex-desktop-ipc', protected: false, executionStatus: 'idle', sourceStatus: 'ready', errorCode: null,
      capabilities: { read: true, write: false, steer: false, stop: false, answer: false, connect: false, renew: false, disconnect: false, screen: false, acknowledge: true },
      control: { kind: 'codex-desktop', mode: 'direct', available: true, state: 'unknown',
        permission: { source: 'codex-turn-context', available: true, verified: true, mode: 'full-access', label: 'Full Access', approvalPolicy: 'never', sandboxMode: 'danger-full-access', networkAccess: true, turnId: id },
        pending: { requestId: 'pending-' + index, action: 'send', state: 'unknown', since: 1 },
        lastAction: { requestId: 'pending-' + index, action: 'send', state: 'unknown', code: 'CONTROL_OUTCOME_UNKNOWN' } } };
  });
  let body = JSON.stringify({ mode: 'lab', csrfToken: 'synthetic-csrf', instanceId: 'fixture', profiles });
  assert.ok(Buffer.byteLength(body) > 65536);
  const backend = http.createServer((_q, r) => { r.setHeader('Content-Type', 'application/json'); r.end(body); });
  await new Promise(resolve => backend.listen(0, '127.0.0.1', resolve));
  const gateway = createGateway({ projectRoot: root, publicOrigin: 'https://localhost', backendPort: backend.address().port, cert, key });
  t.after(async () => {
    await gateway.close(); backend.closeAllConnections(); await new Promise(resolve => backend.close(resolve));
    const actual = await fs.realpath(root), parent = await fs.realpath(base);
    assert.ok(actual.startsWith(parent + path.sep)); await fs.rm(actual, { recursive: true, force: true });
  });
  await gateway.listen(0);
  const code = await gateway.deviceStore.mintPairing(), paired = await gateway.deviceStore.pair(code.code);
  const request = () => new Promise((resolve, reject) => {
    const q = https.get({ hostname: '127.0.0.1', port: gateway.server.address().port, servername: 'localhost', ca: cert,
      agent: false, path: '/api/bootstrap', headers: { Host: 'localhost', Cookie: '__Host-aimix_device=' + paired.token } }, r => {
      const chunks = []; r.on('data', chunk => chunks.push(chunk)); r.once('error', reject);
      r.once('end', () => resolve({ status: r.statusCode, value: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
    }); q.once('error', reject); q.setTimeout(10000, () => q.destroy(new Error('fixture timeout')));
  });
  const received = await request();
  assert.equal(received.status, 200); assert.deepEqual(received.value.profiles, profiles);
  assert.equal(received.value.gateway.authenticated, true); assert.equal(received.value.csrfToken, 'synthetic-csrf');
  assert.equal(received.value.gateway.device.id, paired.device.id);
  body = JSON.stringify({ mode: 'lab', csrfToken: 'synthetic-csrf', profiles: [], overflow: 'x'.repeat(16 * 1024 * 1024) });
  const rejected = await request(); assert.equal(rejected.status, 502); assert.equal(rejected.value.error.code, 'BRIDGE_UNAVAILABLE');
});
