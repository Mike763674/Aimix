'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { withConsoleLock, consoleKeys, pendingConsoleLocks } = require('../bridge/console-attach-lock.cjs');
const { invokeNative } = require('../bridge/pal-control-session.cjs');

const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
const tick = () => new Promise(resolve => setImmediate(resolve));

test('console keys are the distinct valid PIDs in a fixed order', () => {
  assert.deepEqual(consoleKeys([7777, 4242, 4242, 0, -1, 1.5, 'x', 0xffffffff]), [4242, 7777]);
  assert.deepEqual(consoleKeys(4242), [4242]);
});

test('helpers on one console run one at a time, while other consoles proceed', async () => {
  const order = [], first = deferred();
  const a = withConsoleLock([4242, 7777], async () => { order.push('a:start'); await first.promise; order.push('a:end'); });
  const b = withConsoleLock([4242], async () => { order.push('b'); });
  const c = withConsoleLock([9999], async () => { order.push('c'); });
  await c; await tick();
  assert.deepEqual(order, ['a:start', 'c'], 'a disjoint console is not blocked');
  first.resolve(); await Promise.all([a, b]);
  assert.deepEqual(order, ['a:start', 'c', 'a:end', 'b']);
  assert.equal(pendingConsoleLocks(), 0);
});

test('overlapping lock sets queue in arrival order and never wait on each other', async () => {
  const seen = [];
  const gates = [deferred(), deferred(), deferred()];
  const runs = [
    withConsoleLock([1, 2], async () => { seen.push(1); await gates[0].promise; }),
    withConsoleLock([2, 3], async () => { seen.push(2); await gates[1].promise; }),
    withConsoleLock([3, 1], async () => { seen.push(3); await gates[2].promise; })
  ];
  await tick(); assert.deepEqual(seen, [1]);
  gates[0].resolve(); await tick(); await tick(); assert.deepEqual(seen, [1, 2]);
  gates[1].resolve(); await tick(); await tick(); assert.deepEqual(seen, [1, 2, 3]);
  gates[2].resolve(); await Promise.all(runs);
  assert.equal(pendingConsoleLocks(), 0);
});

test('a failed helper releases its console', async () => {
  await assert.rejects(withConsoleLock([5], async () => { throw Object.assign(new Error('x'), { code: 'NATIVE_TIMEOUT' }); }), { code: 'NATIVE_TIMEOUT' });
  assert.equal(await withConsoleLock([5], async () => 'next'), 'next');
  assert.equal(pendingConsoleLocks(), 0);
});

test('a discovery members read never overlaps a send on the same console', async () => {
  const EXE = 'D:\\SyntheticPal\\bin\\claude.exe', CREATED = '134000000000000424';
  let active = 0, peak = 0;
  const release = [];
  const spawnProcess = () => {
    const child = new EventEmitter(); child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.kill = () => {};
    let input = '';
    child.stdin.on('data', chunk => { input += chunk.toString(); });
    child.stdin.on('finish', () => {
      active++; peak = Math.max(peak, active);
      const request = JSON.parse(input), gate = deferred(); release.push(gate.resolve);
      gate.promise.then(() => {
        active--;
        const body = request.operation === 'members'
          ? { ok: true, code: 'MEMBERS_OBSERVED', acknowledged: false, pid: 4242, identity: { exe: EXE, createdAt: CREATED }, consolePids: [4242, 7777] }
          : { ok: true, code: 'PROBE_OK', pid: 4242, identity: { exe: EXE, createdAt: CREATED }, consolePids: [4242, 7777] };
        child.stdout.write(JSON.stringify(body)); child.emit('close', 0);
      });
    });
    return child;
  };
  const probe = invokeNative({ operation: 'probe', pid: 4242, expectedExe: EXE, expectedCreatedAt: CREATED, approvedConsolePids: [4242, 7777] }, { spawnProcess });
  const members = invokeNative({ operation: 'members', pid: 4242, expectedExe: EXE, expectedCreatedAt: CREATED }, { spawnProcess });
  for (let index = 0; index < 20 && release.length < 1; index++) await tick();
  assert.equal(release.length, 1, 'the second helper waits for the console');
  release.shift()(); await probe;
  for (let index = 0; index < 20 && release.length < 1; index++) await tick();
  release.shift()(); const observed = await members;
  assert.deepEqual(observed.consolePids, [4242, 7777]);
  assert.equal(peak, 1);
});
