'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { IdentityWorker } = require('../bridge/identity-worker.cjs');
const { identifyNative } = require('../bridge/pal-read-only-session.cjs');

const python = process.env.AIMIX_TEST_PYTHON || require('node:path').join(require('node:os').homedir(), 'miniconda3', 'python.exe');
// This test process itself, with a creation time that cannot match: the full
// identity read runs and is refused. No other process is touched.
const ownRequest = { operation: 'identify', pid: process.pid, expectedExe: process.execPath, expectedCreatedAt: '1' };

// A fake worker process: every request frame it receives is handed to the
// responder set for the next check.
let respond = null;
function fakeChild() {
  const child = new EventEmitter();
  child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
  child.kills = 0; child.kill = () => { child.kills++; return true; };
  child.frames = []; let pending = '';
  child.stdin.on('data', chunk => {
    pending += chunk;
    let split;
    while ((split = pending.indexOf('\n')) >= 0) {
      const frame = JSON.parse(pending.slice(0, split)); pending = pending.slice(split + 1);
      child.frames.push(frame); respond?.(child, frame);
    }
  });
  return child;
}
const reply = (child, frame, result = { ok: true, code: 'IDENTIFY_OK' }) => child.stdout.write(JSON.stringify({ serial: frame.serial, result }) + '\n');

test('one resident worker answers many identity checks and refuses every other operation', { skip: process.platform !== 'win32', timeout: 30000 }, async () => {
  let started = 0;
  const worker = new IdentityWorker(python, { spawnProcess: (...args) => { started++; return spawn(...args); } });
  try {
    for (let index = 0; index < 25; index++) {
      const result = await worker.identify(ownRequest, 10000);
      assert.equal(result.ok, false); assert.equal(result.code, 'IDENTITY_MISMATCH');
    }
    assert.equal(started, 1, 'all checks were answered by one process');
    for (const operation of ['probe', 'send', 'stop', 'screen', 'members']) {
      const refused = await worker.identify({ ...ownRequest, operation, text: 'never typed' }, 10000);
      assert.deepEqual([refused.ok, refused.code], [false, 'INVALID_OPERATION'], operation);
    }
    assert.equal(started, 1);
  } finally { worker.close(); }
});

test('a slow, broken or exited worker fails only that check and is replaced on the next one', async () => {
  const children = [];
  const worker = new IdentityWorker('py', { spawnProcess: (program, args, options) => {
    assert.deepEqual(args.slice(0, 4), ['-I', '-B', '-W', 'ignore']); assert.match(args[4], /identity_worker.py$/);
    assert.equal(options.shell, false); assert.equal(options.windowsHide, true);
    const child = fakeChild(); children.push(child); return child;
  }, maxRequests: 3 });
  // An answered check.
  respond = reply;
  assert.equal((await worker.identify(ownRequest, 1000)).code, 'IDENTIFY_OK');
  assert.equal(children[0].frames[0].serial, 1); assert.deepEqual(children[0].frames[0].request, ownRequest);
  // A wrong serial is a protocol failure: that worker is stopped.
  respond = (child, frame) => child.stdout.write(JSON.stringify({ serial: frame.serial + 5, result: {} }) + '\n');
  await assert.rejects(worker.identify(ownRequest, 1000), error => error.transport === true && error.reason === 'protocol');
  assert.equal(children[0].kills, 1);
  // The next check starts a new worker; a timeout kills it.
  respond = null;
  await assert.rejects(worker.identify(ownRequest, 30), error => error.transport === true && error.reason === 'timeout');
  assert.equal(children.length, 2); assert.equal(children[1].kills, 1);
  // A worker that exits in the middle of a check.
  respond = child => child.emit('exit', 1);
  await assert.rejects(worker.identify(ownRequest, 1000), error => error.transport === true && error.reason === 'exit');
  assert.equal(children.length, 3);
  // Recycled after maxRequests answers: its input ends and a fresh one follows.
  respond = reply;
  for (let index = 0; index < 3; index++) await worker.identify(ownRequest, 1000);
  assert.equal(children.length, 4); assert.equal(children[3].stdin.writableEnded, true, 'the recycled worker got end of input');
  await worker.identify(ownRequest, 1000);
  assert.equal(children.length, 5);
  worker.close();
  assert.equal(children[4].stdin.writableEnded, true, 'close ends an idle worker politely');
  respond = null;
});

test('the session identity check uses the worker and falls back to a one-shot helper when the worker cannot start', { skip: process.platform !== 'win32', timeout: 30000 }, async () => {
  const binding = { pid: process.pid, executable: process.execPath, createdAt: '1' };
  await assert.rejects(identifyNative(binding, { pythonPath: python, timeoutMs: 10000 }), { code: 'IDENTITY_MISMATCH' });
  await assert.rejects(identifyNative(binding, { pythonPath: 'C:\\AImix-missing-interpreter\\python.exe', timeoutMs: 10000 }), { code: 'PAL_IDENTIFY_START_FAILED' });
});
