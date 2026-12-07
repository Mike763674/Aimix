'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { createBridgeServer } = require('../bridge/server.cjs');

function gate() { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; }
async function fixture(t) {
  const base = path.join(__dirname, '.tmp'); await fs.mkdir(base, { recursive: true });
  const root = await fs.mkdtemp(path.join(base, 'reconnect-latency-'));
  const entered = [gate(), gate()], released = [gate(), gate()];
  const calls = [0, 0], coordinators = []; let blocked = false, desktopStarts = 0;
  const refresh = index => async () => { if (blocked) { calls[index]++; entered[index].resolve(); await released[index].promise; } };
  const app = createBridgeServer({ projectRoot: root, directory: path.join(root, '.aimix-lab', 'fixture'), desktopConfig: {},
    createPresetManager: options => { coordinators[0] = options.coordinateBinding; return { refresh: refresh(0), has: () => false, infoProfiles: () => [], close: async () => {} }; },
    createCodexReconnectManager: options => { coordinators[1] = options.coordinateBinding; return { refresh: refresh(1), close: async () => {} }; },
    createDesktopManager: () => { desktopStarts++; throw new Error('Retired desktop reader must not start'); } });
  t.after(async () => {
    released.forEach(value => value.resolve()); await app.close();
    assert.equal(desktopStarts, 0);
    const real = await fs.realpath(root), parent = await fs.realpath(base);
    assert.ok(real.startsWith(parent + path.sep)); await fs.rm(real, { recursive: true, force: true });
  });
  const origin = await app.listen(0); blocked = true;
  return { origin, calls, entered, released, coordinators };
}

test('bridge health is independent of slow AI discovery and does not initiate any refresh', async t => {
  const env = await fixture(t);
  const response = await fetch(env.origin + '/api/health', { signal: AbortSignal.timeout(2000) });
  assert.equal(response.status, 200); assert.equal((await response.json()).ok, true);
  assert.deepEqual(env.calls, [0, 0]);
});

test('bootstrap starts active Claude and Codex refreshes together while the retired desktop never starts', async t => {
  const env = await fixture(t);
  const response = fetch(env.origin + '/api/bootstrap', { signal: AbortSignal.timeout(5000) });
  let timer;
  try {
    await Promise.race([Promise.all(env.entered.map(value => value.promise)), new Promise((resolve, reject) => { timer = setTimeout(() => reject(new Error('provider refreshes did not start together')), 2000); })]);
    assert.deepEqual(env.calls, [1, 1]);
    const health = await fetch(env.origin + '/api/health', { signal: AbortSignal.timeout(2000) });
    assert.equal(health.status, 200); assert.equal((await health.json()).ok, true);
    assert.deepEqual(env.calls, [1, 1]);
  } finally { clearTimeout(timer); env.released.forEach(value => value.resolve()); }
  const bootstrap = await response;
  assert.equal(bootstrap.status, 200); const data = await bootstrap.json(); assert.ok(Array.isArray(data.profiles)); assert.deepEqual(data.claudeDesktop, { enabled: false });
});

test('overlapping provider bindings preserve the source snapshot and a rejected transaction releases the shared queue', async t => {
  const env = await fixture(t), entered = gate(), released = gate();
  assert.equal(typeof env.coordinators[0], 'function'); assert.equal(env.coordinators[0], env.coordinators[1]);
  let sourceRevision = 1, changed = false;
  const codex = env.coordinators[1](async () => {
    const before = sourceRevision; entered.resolve(); await released.promise;
    assert.equal(sourceRevision, before, 'the source list stays fixed throughout Codex binding');
  });
  const claude = env.coordinators[0](async () => { sourceRevision++; changed = true; });
  await entered.promise; assert.equal(changed, false); released.resolve();
  await Promise.all([codex, claude]); assert.equal(sourceRevision, 2);
  const failed = env.coordinators[0](async () => { throw Object.assign(new Error('identity changed'), { code: 'CONFIG_CHANGED' }); });
  const following = env.coordinators[1](async () => { sourceRevision++; });
  await assert.rejects(failed, { code: 'CONFIG_CHANGED' }); await following;
  assert.equal(sourceRevision, 3);
});
