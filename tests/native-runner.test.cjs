'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { PYTHON_FLAGS, pythonArgs, runHelper, parseOutput } = require('../bridge/native-runner.cjs');

const python = process.env.AIMIX_TEST_PYTHON || require('node:path').join(require('node:os').homedir(), 'miniconda3', 'python.exe');

function fakeChild({ spawn = true } = {}) {
  const child = new EventEmitter();
  child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
  child.kills = 0; child.kill = () => { child.kills++; return true; };
  child.input = ''; child.stdin.on('data', chunk => { child.input += chunk; });
  if (spawn) setImmediate(() => child.emit('spawn'));
  return child;
}
const turn = () => new Promise(resolve => setImmediate(resolve));

test('every helper runs isolated, without bytecode and with warnings silenced', () => {
  assert.deepEqual(PYTHON_FLAGS, ['-I', '-B', '-W', 'ignore']);
  assert.ok(Object.isFrozen(PYTHON_FLAGS));
  assert.deepEqual(pythonArgs('helper.py', ['--x']), ['-I', '-B', '-W', 'ignore', 'helper.py', '--x']);
});

test('a finished helper returns its exit code, bounded output and stderr size; nothing is killed', async () => {
  let seen;
  const child = fakeChild();
  const running = runHelper({ pythonPath: 'py', script: 'h.py', input: { operation: 'probe' }, timeoutMs: 1000,
    spawnProcess: (program, args, options) => { seen = { program, args, options }; return child; } });
  await turn();
  child.stdout.write('{"ok":'); child.stdout.write('true}'); child.stderr.write('warning noise');
  child.emit('close', 0);
  const result = await running;
  assert.deepEqual(seen.args, ['-I', '-B', '-W', 'ignore', 'h.py']);
  assert.equal(seen.options.shell, false); assert.equal(seen.options.windowsHide, true);
  assert.deepEqual(seen.options.stdio, ['pipe', 'pipe', 'pipe']);
  assert.equal(child.input, '{"operation":"probe"}\n');
  assert.equal(result.ok, true); assert.equal(result.exitCode, 0); assert.equal(result.spawned, true);
  assert.equal(result.errorBytes, 13); assert.deepEqual(parseOutput(result), { ok: true });
  assert.equal(child.kills, 0);
  assert.equal(parseOutput({ output: Buffer.from('not json') }), undefined);
});

test('limits, timeouts, pipe errors and cancellation stop only this child and say why', async () => {
  const cases = [
    ['output', (child, options) => { options.maxOutput = 4; return () => child.stdout.write('12345'); }],
    ['error-output', (child, options) => { options.maxErrorOutput = 2; return () => child.stderr.write('abc'); }],
    ['timeout', (child, options) => { options.timeoutMs = 20; return () => {}; }],
    ['pipe', child => () => child.stdin.emit('error', new Error('EPIPE'))],
    ['start', child => () => child.emit('error', new Error('ENOENT'))],
  ];
  for (const [reason, arrange] of cases) {
    const child = fakeChild(), options = { pythonPath: 'py', script: 'h.py', input: {}, timeoutMs: 1000, spawnProcess: () => child };
    const act = arrange(child, options);
    const running = runHelper(options);
    await turn(); act();
    const result = await running;
    assert.deepEqual([result.ok, result.reason], [false, reason], reason);
    assert.equal(child.kills, 1, reason + ' kills the helper once');
    child.emit('close', 1);
  }
  const controller = new AbortController(), child = fakeChild();
  const running = runHelper({ pythonPath: 'py', script: 'h.py', input: {}, timeoutMs: 1000, signal: controller.signal, spawnProcess: () => child });
  await turn(); controller.abort();
  assert.deepEqual(await running, { ok: false, reason: 'cancelled', spawned: true });
  assert.equal(child.kills, 1);
  let started = 0;
  const aborted = new AbortController(); aborted.abort();
  assert.deepEqual(await runHelper({ pythonPath: 'py', script: 'h.py', input: {}, timeoutMs: 1000, signal: aborted.signal, spawnProcess: () => { started++; return fakeChild(); } }),
    { ok: false, reason: 'cancelled', spawned: false });
  assert.equal(started, 0, 'a cancelled request never starts a helper');
  assert.deepEqual(await runHelper({ pythonPath: 'py', script: 'h.py', input: {}, timeoutMs: 1000, spawnProcess: () => { throw new Error('EACCES'); } }),
    { ok: false, reason: 'spawn', spawned: false });
});

test('a real helper that emits a Python warning still has an empty stderr', { skip: process.platform !== 'win32' }, async () => {
  const script = path.join(__dirname, 'fixtures', 'native_runner_warning.py');
  const result = await runHelper({ pythonPath: python, script, input: { value: '中文 😀' }, timeoutMs: 15000 });
  assert.equal(result.ok, true); assert.equal(result.exitCode, 0);
  assert.equal(result.errorBytes, 0, 'the warning is silenced, not reported on stderr');
  assert.deepEqual(parseOutput(result), { ok: true, echo: '中文 😀', isolated: true, bytecode: false });
});
