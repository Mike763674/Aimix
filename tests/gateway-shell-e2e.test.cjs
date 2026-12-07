'use strict';

// The real bridge behind the real gateway: the document the bridge serves must
// name only asset addresses the gateway admits, and the phone must be allowed
// to keep exactly those. A mismatch between the two would leave a paired device
// with a page whose scripts are refused.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const https = require('node:https');
const zlib = require('node:zlib');
const crypto = require('node:crypto');
const { createBridgeServer } = require('../bridge/server.cjs');
const { createGateway } = require('../gateway/server.cjs');

const project = path.join(__dirname, '..');
const IMMUTABLE = 'private, max-age=31536000, immutable';

async function fixture(t) {
  const base = path.join(__dirname, '.tmp'); await fs.mkdir(base, { recursive: true });
  const root = await fs.mkdtemp(path.join(base, 'shell-e2e-'));
  const lab = path.join(project, '.aimix-lab', 'shell-e2e-' + crypto.randomUUID());
  const bridge = createBridgeServer({ projectRoot: project, directory: lab });
  const origin = await bridge.listen(0);
  const cert = await fs.readFile(path.join(__dirname, 'fixtures/tls-localhost-cert.pem')), key = await fs.readFile(path.join(__dirname, 'fixtures/tls-localhost-key.pem'));
  const gateway = createGateway({ projectRoot: root, publicOrigin: 'https://localhost', backendPort: Number(new URL(origin).port), cert, key });
  await gateway.listen(0);
  t.after(async () => {
    await gateway.close(); await bridge.close();
    const real = await fs.realpath(root), relative = path.relative(await fs.realpath(base), real);
    assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative));
    await fs.rm(real, { recursive: true, force: true });
    const owned = path.relative(path.join(project, '.aimix-lab'), lab);
    assert.ok(owned && !owned.startsWith('..') && !path.isAbsolute(owned));
    await fs.rm(lab, { recursive: true, force: true });
  });
  const code = await gateway.deviceStore.mintPairing(), paired = await gateway.deviceStore.pair(code.code);
  const cookie = '__Host-aimix_device=' + paired.token;
  const request = (target, { authenticated = true } = {}) => new Promise((resolve, reject) => {
    const outgoing = https.request({ host: '127.0.0.1', port: gateway.server.address().port, servername: 'localhost', ca: cert, agent: false, path: target, method: 'GET',
      headers: { Host: 'localhost', 'Accept-Encoding': 'gzip', ...(authenticated ? { Cookie: cookie } : {}) } }, response => {
      const chunks = []; response.on('data', chunk => chunks.push(chunk)); response.once('error', reject);
      response.once('end', () => { const wire = Buffer.concat(chunks); resolve({ status: response.statusCode, headers: response.headers,
        bytes: response.headers['content-encoding'] === 'gzip' ? zlib.gunzipSync(wire) : wire }); });
    });
    outgoing.once('error', reject); outgoing.setTimeout(10000, () => outgoing.destroy(new Error('fixture timed out'))); outgoing.end();
  });
  return { request };
}

test('every asset the served document names is admitted by the gateway and may be kept by the phone', async t => {
  const { request } = await fixture(t);
  const home = await request('/');
  assert.equal(home.status, 200); assert.equal(home.headers['cache-control'], 'no-store'); assert.equal(home.headers.etag, undefined);
  const html = home.bytes.toString('utf8');
  const references = [...html.matchAll(/\s(?:src|href)="(src\/[a-z-]+\.(?:js|css))(\?v=[0-9a-f]{16})?"/g)].map(match => ({ file: match[1], query: match[2] || '' }));
  const workbenchAssets = require('../src/workbench-assets.json');
  assert.deepEqual(references.map(item => item.file).sort(), [...workbenchAssets.styles, ...workbenchAssets.scripts].map(name => name.slice(1)).sort());
  assert.match(html, /id="codex-conversations-open"/);
  assert.ok(references.every(item => item.query), 'no shell reference is left without a version');
  for (const item of references) {
    const asset = await request('/' + item.file + item.query);
    assert.equal(asset.status, 200, item.file + ' must load through the gateway');
    assert.equal(asset.headers['cache-control'], IMMUTABLE); assert.equal(asset.headers.etag, '"' + item.query.slice(3) + '"');
    assert.match(asset.headers.vary || '', /accept-encoding/i); assert.equal(asset.headers['set-cookie'], undefined);
    const disk = await fs.readFile(path.join(project, item.file));
    assert.ok(asset.bytes.equals(disk)); assert.equal(crypto.createHash('sha256').update(disk).digest('hex').slice(0, 16), item.query.slice(3));
  }
  const first = references[0];
  assert.equal((await request('/' + first.file + first.query, { authenticated: false })).status, 401, 'a cacheable address is still not public');
  const bare = await request('/' + first.file); assert.equal(bare.status, 200); assert.equal(bare.headers['cache-control'], 'no-store'); assert.equal(bare.headers.etag, undefined);
  const stale = await request('/' + first.file + '?v=0000000000000000'); assert.equal(stale.status, 200); assert.equal(stale.headers['cache-control'], 'no-store');
  assert.equal((await request('/index.html' + first.query)).status, 400, 'the document itself is never versioned');
  for (const fixed of ['/sw.js', '/manifest.webmanifest']) assert.equal((await request(fixed)).headers['cache-control'], 'no-store');
});

test('the snapshot bootstrap passes through the gateway with its discovery note and device credentials', async t => {
  const { request } = await fixture(t);
  const full = await request('/api/bootstrap'); assert.equal(full.status, 200);
  const plain = JSON.parse(full.bytes); assert.equal(plain.discovery, undefined); assert.equal(plain.gateway.authenticated, true);
  const fast = await request('/api/bootstrap?snapshot=1'); assert.equal(fast.status, 200); assert.equal(fast.headers['cache-control'], 'no-store');
  const snapshot = JSON.parse(fast.bytes);
  assert.equal(snapshot.discovery.snapshot, true); assert.equal(snapshot.discovery.refreshing, true); assert.ok(Number.isSafeInteger(snapshot.discovery.ageMs));
  assert.equal(snapshot.instanceId, plain.instanceId); assert.equal(snapshot.gateway.device.id, plain.gateway.device.id); assert.equal(typeof snapshot.gateway.csrfToken, 'string');
  assert.deepEqual(snapshot.profiles.map(profile => profile.id), plain.profiles.map(profile => profile.id));
  assert.equal((await request('/api/bootstrap?snapshot=1', { authenticated: false })).status, 401);
  assert.equal((await request('/api/bootstrap?snapshot=0')).status, 400);
});
