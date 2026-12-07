'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { PalControlSession, invokeNative } = require('../bridge/pal-control-session.cjs');

// All process/native/registry/transcript dependencies are synthetic. The only
// real writes are private request receipts under a generated temporary project.
const BINDING = Object.freeze({ profileId: 'pal-cli-lab', phase: 'read-only', pid: 4242, createdAt: '134000000000000424',
  executable: 'D:\\SyntheticPal\\bin\\claude.exe', configDir: 'D:\\SyntheticPal\\config',
  sessionFile: 'D:\\SyntheticPal\\config\\projects\\00000000-0000-4000-8000-000000000424.jsonl',
  sessionId: '00000000-0000-4000-8000-000000000424' });
const MEMBERS = [4242, 7777];
const digest = value => crypto.createHash('sha256').update(value).digest('hex');
const snapshot = binding => ({ ok: true, pid: binding.pid, identity: { exe: binding.executable, createdAt: binding.createdAt } });
const event = (seq, text, role = 'user') => ({ seq, id: 'synthetic-' + seq, sourceId: 'pal-cli-lab', type: 'message', role, text, timestamp: null });
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };

async function harness(t, { projectRoot, binding = BINDING, initial = [], native: customNative } = {}) {
  const ownsProject = !projectRoot;
  projectRoot ||= await fs.mkdtemp(path.join(os.tmpdir(), 'aimix-control-test-'));
  const receiptDirectory = path.join(projectRoot, '.aimix-local', 'control-receipts');
  const calls = [], states = [];
  let now = 1000, status = 'idle', identity = snapshot(binding), events = [...initial], native = customNative;
  let readerCalls = 0, identityCalls = 0, registryCalls = 0;
  // The console helper reads the same process as the identity helper, so a
  // changed identity shows in both.
  const resultFor = request => ({ ...identity, code: request.operation === 'probe' ? 'PROBE_OK' : request.operation === 'screen' ? 'SCREEN_CAPTURED' : request.operation === 'send' ? 'INPUT_QUEUED' : 'STOP_QUEUED',
    consolePids: [...MEMBERS], ...(request.operation === 'send' ? { eventsWritten: (request.text.length + 1) * 2, submitted: true, acknowledged: false }
      : request.operation === 'stop' ? { eventsWritten: 2, acknowledged: false }
        : request.operation === 'screen' ? { acknowledged: false, screen: { text: 'synthetic screen', columns: 40, rows: 1, clipped: false, cursor: { x: 16, y: 0 } } } : {}) });
  const session = new PalControlSession(binding, {
    projectRoot, autoPoll: false, now: () => now,
    control: { approvedConsolePids: MEMBERS, receiptDirectory },
    validateSelection: async () => binding,
    identify: async () => { identityCalls++; return identity; },
    readRegistry: async () => { registryCalls++; return { pid: binding.pid, sessionId: binding.sessionId, status }; },
    createReader: () => ({
      async readNew() { readerCalls++; const value = events; events = []; return { events: value, cursor: 0, reset: false, warnings: [] }; },
      async close() {}
    }),
    invokeNative: async request => { calls.push(request); return native ? native(request, resultFor) : resultFor(request); }
  });
  session.on('state', state => states.push(state));
  t.after(async () => {
    await session.close();
    if (ownsProject) {
      const target = path.resolve(projectRoot), base = path.resolve(os.tmpdir());
      const relative = path.relative(base, target);
      assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative));
      assert.match(path.basename(target), /^aimix-control-test-/);
      await fs.rm(target, { recursive: true, force: true });
    }
  });
  await session.initialize();
  return { session, calls, states, projectRoot, receiptDirectory, resultFor,
    setTime: value => { now = value; }, setStatus: value => { status = value; }, setIdentity: value => { identity = value; },
    setNative: value => { native = value; }, push: (...value) => events.push(...value), reads: () => readerCalls,
    enable: () => session.connect({ inputReady: true }), inputs: () => calls.filter(call => ['send', 'stop'].includes(call.operation)),
    identityReads: () => identityCalls, registryReads: () => registryCalls };
}

test('connect requires explicit empty-input readiness and idle state; a second owner cannot replace its token', async t => {
  const env = await harness(t);
  assert.equal(env.session.info().status, 'read-only');
  assert.equal(env.session.info().capabilities.write, false);
  await assert.rejects(env.session.connect(), { code: 'INPUT_READINESS_REQUIRED' });
  env.setStatus('busy');
  await assert.rejects(env.enable(), { code: 'PAL_NOT_IDLE' });
  assert.equal(env.calls.length, 0);
  env.setStatus('idle');
  const connected = await env.enable();
  assert.equal(connected.control.state, 'active');
  assert.equal(connected.capabilities.write, true);
  assert.equal(connected.expiresAt, undefined);
  assert.equal(connected.control.expiresAt, 1000 + 15 * 60 * 1000);
  assert.match(connected.controlToken, /^[A-Za-z0-9_-]{40,}$/);
  await assert.rejects(env.enable(), { code: 'CONTROL_ALREADY_CONNECTED' });
  await assert.rejects(env.session.send('hello', 'wrong-owner', { controlToken: 'wrong-token' }), { code: 'CONTROL_TOKEN_INVALID' });
  assert.equal(env.inputs().length, 0);
  assert.ok(!JSON.stringify(env.session.info()).includes(connected.controlToken));
  assert.ok(!JSON.stringify(env.states).includes(connected.controlToken));
});

test('receipt is durable before input, contains only hashes and binding, and two clicks inject once', async t => {
  const env = await harness(t);
  const connected = await env.enable();
  const text = 'PRIVATE_PROMPT_中文🙂';
  env.setNative(async (request, normal) => {
    if (request.operation === 'send') {
      const files = await fs.readdir(env.receiptDirectory);
      assert.equal(files.length, 1);
      const body = await fs.readFile(path.join(env.receiptDirectory, files[0]), 'utf8');
      const receipt = JSON.parse(body);
      assert.equal(receipt.state, 'reserved');
      assert.equal(receipt.textHash, digest(text));
      assert.deepEqual(receipt.binding, BINDING);
      assert.ok(!body.includes(text));
      assert.ok(!body.includes(connected.controlToken));
    }
    return normal(request);
  });
  const results = await Promise.all([
    env.session.send(text, 'double-click', { controlToken: connected.controlToken }),
    env.session.send(text, 'double-click', { controlToken: connected.controlToken })
  ]);
  assert.equal(env.inputs().length, 1);
  assert.equal(results[0].acknowledged, false);
  assert.equal(results[1].deduplicated, true);
  assert.equal(env.session.info().control.state, 'pending');
  assert.equal(env.session.info().control.lastAction.code, 'INPUT_QUEUED');
  await assert.rejects(env.session.send('different', 'double-click', { controlToken: connected.controlToken }), { code: 'REQUEST_ID_CONFLICT' });
  await assert.rejects(env.session.send('next', 'next-request', { controlToken: connected.controlToken }), { code: 'CONTROL_ACTION_PENDING' });
  assert.equal(env.inputs().length, 1);
});

test('only exact newly read user text confirms send; historical and assistant text do not', async t => {
  const env = await harness(t, { initial: [event(1, 'hello')] });
  const { controlToken } = await env.enable();
  await env.session.send('hello', 'confirm-exact', { controlToken });
  env.push(event(1, 'hello'), event(2, 'hello', 'assistant'), event(3, 'different'));
  await env.session.pump();
  assert.equal(env.session.info().control.state, 'pending');
  env.push(event(4, 'hello'));
  await env.session.pump();
  assert.equal(env.session.info().control.state, 'active');
  assert.deepEqual(env.session.info().control.lastAction, { requestId: 'confirm-exact', action: 'send', state: 'confirmed', code: 'TRANSCRIPT_CONFIRMED' });
  assert.equal(env.session.readEvents().control.lastAction.state, 'confirmed');
});

test('stop is busy-only, injects only one Escape request and confirms only CLI idle', async t => {
  const env = await harness(t); const { controlToken } = await env.enable();
  await assert.rejects(env.session.stop({ requestId: 'idle-stop', controlToken }), { code: 'PAL_NOT_BUSY' });
  assert.equal(env.inputs().length, 0);
  env.setStatus('busy'); await env.session.pump();
  const stopped = await env.session.stop({ requestId: 'busy-stop', controlToken });
  assert.equal(stopped.code, 'STOP_QUEUED'); assert.equal(stopped.acknowledged, false);
  const request = env.inputs()[0];
  assert.equal(request.operation, 'stop');
  assert.equal('text' in request, false); assert.equal('submit' in request, false);
  await env.session.pump();
  assert.equal(env.session.info().control.lastAction.state, 'queued');
  env.setStatus('idle'); await env.session.pump();
  assert.equal(env.session.info().control.lastAction.code, 'CLI_IDLE_OBSERVED');
  assert.equal(env.session.info().control.lastAction.state, 'confirmed');
  assert.equal(env.inputs().length, 1);
});

test('changed process identity prevents input and disables the source', async t => {
  const env = await harness(t); const { controlToken } = await env.enable();
  env.setIdentity({ ...snapshot(BINDING), identity: { exe: BINDING.executable, createdAt: '134000000000000425' } });
  await assert.rejects(env.session.send('text', 'changed-process', { controlToken }), { code: 'PROCESS_IDENTITY_MISMATCH' });
  assert.equal(env.inputs().length, 0);
  assert.equal(env.session.info().capabilities.read, false);
  assert.equal(env.session.info().capabilities.write, false);
});

test('unapproved console membership fails before reservation or input', async t => {
  const env = await harness(t); const { controlToken } = await env.enable();
  env.setNative(async (request, normal) => ({ ...normal(request), consolePids: [4242, 8888] }));
  await assert.rejects(env.session.send('text', 'changed-members', { controlToken }), { code: 'CONSOLE_MEMBERS_CHANGED' });
  assert.equal(env.inputs().length, 0);
  assert.deepEqual(await fs.readdir(env.receiptDirectory), []);
  assert.equal(env.session.info().control.state, 'error');
  await env.session.disconnect({ controlToken });
  assert.equal(env.session.info().control.state, 'disconnected');
});

test('partial or timed-out native input becomes unknown and cannot be retried', async t => {
  for (const kind of ['partial', 'timeout']) {
    const env = await harness(t); const { controlToken } = await env.enable();
    env.setNative(async (request, normal) => {
      if (request.operation !== 'send') return normal(request);
      if (kind === 'timeout') throw Object.assign(new Error('PRIVATE_NATIVE_DETAIL'), { code: 'NATIVE_TIMEOUT', uncertain: true });
      return { ...normal(request), eventsWritten: 1 };
    });
    await assert.rejects(env.session.send('text', kind + '-request', { controlToken }), error => error.code === 'CONTROL_OUTCOME_UNKNOWN' && error.uncertain);
    assert.equal(env.session.info().control.state, 'unknown');
    assert.equal(env.session.info().capabilities.write, false);
    assert.equal(env.session.info().capabilities.stop, false);
    await assert.rejects(env.session.send('text', kind + '-request', { controlToken }), { code: 'CONTROL_OUTCOME_UNKNOWN' });
    await assert.rejects(env.session.send('next', kind + '-next', { controlToken }), { code: 'CONTROL_RECONNECT_REQUIRED' });
    assert.equal(env.inputs().length, 1);
    assert.ok(!JSON.stringify(env.states).includes('PRIVATE_NATIVE_DETAIL'));
    await env.session.disconnect({ controlToken });
    const replacement = await env.enable();
    assert.notEqual(replacement.controlToken, controlToken);
    assert.equal(env.session.info().control.state, 'active');
  }
});

test('lack of transcript confirmation times out without retry and late text does not silently unlock', async t => {
  const env = await harness(t); const { controlToken } = await env.enable();
  await env.session.send('text', 'confirmation-timeout', { controlToken });
  env.setTime(31000); await env.session.pump();
  assert.equal(env.session.info().control.state, 'unknown');
  assert.equal(env.session.info().control.lastAction.code, 'CONFIRMATION_TIMEOUT');
  env.push(event(1, 'text')); await env.session.pump();
  assert.equal(env.session.info().control.state, 'unknown');
  assert.equal(env.inputs().length, 1);
});

test('service restart never reinjects a persisted request ID', async t => {
  const first = await harness(t); const owner = await first.enable();
  await first.session.send('PRIVATE_RESTART_TEXT', 'persisted-request', { controlToken: owner.controlToken });
  await first.session.close();
  const restarted = await harness(t, { projectRoot: first.projectRoot });
  const next = await restarted.enable();
  await assert.rejects(restarted.session.send('PRIVATE_RESTART_TEXT', 'persisted-request', { controlToken: next.controlToken }), { code: 'CONTROL_OUTCOME_UNKNOWN' });
  assert.equal(restarted.inputs().length, 0);
  assert.equal(restarted.session.info().control.lastAction.code, 'REQUEST_ALREADY_RECORDED');
});

test('a changed binding cannot reuse an old request receipt', async t => {
  const first = await harness(t); const owner = await first.enable();
  await first.session.send('text', 'binding-specific', { controlToken: owner.controlToken });
  await first.session.close();
  const restarted = await harness(t, { projectRoot: first.projectRoot, binding: { ...BINDING, createdAt: '134000000000000999' } });
  const next = await restarted.enable();
  await assert.rejects(restarted.session.send('text', 'binding-specific', { controlToken: next.controlToken }), { code: 'REQUEST_ID_CONFLICT' });
  assert.equal(restarted.inputs().length, 0);
});

test('malformed durable receipt blocks input instead of replacing it', async t => {
  const env = await harness(t); const { controlToken } = await env.enable();
  const file = path.join(env.receiptDirectory, digest('broken-receipt') + '.json');
  await fs.writeFile(file, '{partial');
  await assert.rejects(env.session.send('text', 'broken-receipt', { controlToken }), { code: 'CONTROL_OUTCOME_UNKNOWN' });
  assert.equal(await fs.readFile(file, 'utf8'), '{partial');
  assert.equal(env.inputs().length, 0);
});

test('shutdown during awaited probe revokes immediately, so a queued send never reaches input', async t => {
  const env = await harness(t); const { controlToken } = await env.enable();
  const entered = deferred(), held = deferred();
  env.setNative(async (request, normal) => {
    if (request.operation === 'probe') { entered.resolve(); await held.promise; }
    return normal(request);
  });
  const sending = env.session.send('text', 'shutdown-race', { controlToken });
  await entered.promise;
  const closing = env.session.close();
  held.resolve();
  await assert.rejects(sending, { code: 'CONTROL_CLOSED' });
  await closing;
  assert.equal(env.inputs().length, 0);
  assert.equal(env.session.info().capabilities.write, false);
});

test('lease expiry during a probe is checked again before reserving or injecting', async t => {
  const env = await harness(t); const owner = await env.enable();
  const entered = deferred(), held = deferred();
  env.setNative(async (request, normal) => {
    if (request.operation === 'probe') { entered.resolve(); await held.promise; }
    return normal(request);
  });
  const sending = env.session.send('text', 'expiry-race', { controlToken: owner.controlToken });
  await entered.promise; env.setTime(owner.control.expiresAt + 1); held.resolve();
  await assert.rejects(sending, { code: 'CONTROL_LEASE_EXPIRED' });
  assert.equal(env.inputs().length, 0);
  assert.deepEqual(await fs.readdir(env.receiptDirectory), []);
  assert.equal(env.session.info().control.state, 'expired');
});

test('old owner can explicitly renew an expired busy lease without input; replacement token invalidates old owner', async t => {
  const env = await harness(t); const owner = await env.enable();
  env.setTime(owner.control.expiresAt + 1); env.setStatus('busy'); await env.session.pump();
  assert.equal(env.session.info().capabilities.renew, true);
  const renewed = await env.session.renew({ controlToken: owner.controlToken });
  assert.equal(renewed.control.state, 'active');
  assert.equal(renewed.capabilities.stop, true);
  assert.equal(renewed.controlToken, undefined);
  assert.ok(renewed.control.expiresAt > owner.control.expiresAt);
  assert.equal(env.inputs().length, 0);
  env.setTime(renewed.control.expiresAt + 1); env.setStatus('idle'); await env.session.pump();
  const replacement = await env.enable();
  assert.notEqual(replacement.controlToken, owner.controlToken);
  await assert.rejects(env.session.renew({ controlToken: owner.controlToken }), { code: 'CONTROL_TOKEN_INVALID' });
  await assert.rejects(env.session.disconnect({ controlToken: owner.controlToken }), { code: 'CONTROL_TOKEN_INVALID' });
});

test('disconnect/close only revoke control and never invoke stop, restart, Ctrl+C or kill on the target', async t => {
  const env = await harness(t); const { controlToken } = await env.enable();
  const calls = env.calls.length;
  await env.session.disconnect({ controlToken });
  assert.equal(env.calls.length, calls);
  assert.equal(env.session.info().control.state, 'disconnected');
  await env.session.close();
  assert.equal(env.calls.length, calls);
  assert.equal(env.inputs().length, 0);
});

test('multiline, control characters, invalid UTF16 and oversized text fail without input', async t => {
  const env = await harness(t); const { controlToken } = await env.enable();
  for (const text of ['', '  ', 'a\nb', 'a\rb', 'a\u2028b', 'a\u2029b', '\t', 'x\x1b', 'x\u0085', '\ud800', '\udc00', 'x'.repeat(4001)]) {
    await assert.rejects(env.session.send(text, 'invalid-text', { controlToken }), error => error.status === 400);
  }
  assert.equal(env.inputs().length, 0);
  assert.deepEqual(await fs.readdir(env.receiptDirectory), []);
});

test('Moss, protected paths and arbitrary receipt locations are denied before any dependencies run', () => {
  const options = { control: { approvedConsolePids: MEMBERS, receiptDirectory: path.resolve('.aimix-local', 'control-receipts') } };
  assert.throws(() => new PalControlSession({ ...BINDING, profileId: 'claude-spare' }, options), { code: 'INVALID_PAL_BINDING' });
  assert.throws(() => new PalControlSession({ ...BINDING, executable: 'C:\\Synthetic\\ClaudeCodeCLI-Isolated\\claude.exe' }, options), { code: 'PROTECTED_PATH' });
  assert.throws(() => new PalControlSession(BINDING, { control: { approvedConsolePids: MEMBERS, receiptDirectory: os.tmpdir() } }), { code: 'INVALID_RECEIPT_DIRECTORY' });
  assert.throws(() => invokeNative({ operation: 'probe', pid: 4242, expectedExe: 'C:\\Synthetic\\CLAUDECODECLI-ISOLATED\\claude.exe' }), { code: 'PROTECTED_NATIVE_TARGET' });
  assert.throws(() => invokeNative({ operation: 'send', pid: 4242, expectedExe: BINDING.executable }), { code: 'NATIVE_INPUT_DISABLED' });
});

test('native metadata helper uses fixed stdin request and strips private stdout/stderr fields', async () => {
  let submitted;
  const result = await invokeNative({ operation: 'probe', pid: 4242, expectedExe: BINDING.executable, expectedCreatedAt: BINDING.createdAt,
    approvedConsolePids: MEMBERS }, { pythonPath: 'synthetic-python', spawnProcess(program, args, options) {
    assert.equal(program, 'synthetic-python'); assert.equal(options.shell, false); assert.equal(options.windowsHide, true);
    assert.deepEqual(args.slice(0, 4), ['-I', '-B', '-W', 'ignore']);
    const child = new EventEmitter(); child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.kill = () => {};
    let input = '';
    child.stdin.on('data', chunk => { input += chunk.toString(); });
    child.stdin.on('finish', () => queueMicrotask(() => {
      submitted = JSON.parse(input);
      child.stderr.write('PRIVATE_STDERR');
      child.stdout.write(JSON.stringify({ ...snapshot(BINDING), code: 'PROBE_OK', consolePids: MEMBERS, reason: 'PRIVATE_REASON', raw: 'PRIVATE_RAW' }));
      child.emit('close', 0);
    }));
    return child;
  } });
  assert.equal(submitted.operation, 'probe');
  assert.equal(result.code, 'PROBE_OK');
  assert.ok(!JSON.stringify(result).includes('PRIVATE'));
});

test('native rejection keeps a concrete safe reason and code without echoing terminal or private diagnostics', async () => {
  let invocations = 0;
  await assert.rejects(invokeNative({ operation: 'probe', pid: 4242, expectedExe: BINDING.executable,
    expectedCreatedAt: BINDING.createdAt, approvedConsolePids: MEMBERS, requireEmptyInput: true }, {
    spawnProcess() {
      invocations++;
      const child = new EventEmitter(); child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.kill = () => {};
      child.stdin.on('finish', () => queueMicrotask(() => {
        child.stderr.write('PRIVATE_DRAFT');
        child.stdout.write(JSON.stringify({ ok: false, code: 'INPUT_NOT_EMPTY', reason: 'PRIVATE_DRAFT', screen: 'PRIVATE_DRAFT' }));
        child.emit('close', 1);
      }));
      child.stdin.resume(); return child;
    }
  }), failure => {
    assert.equal(failure.code, 'INPUT_NOT_EMPTY'); assert.match(failure.message, /原 Claude 输入框已有内容/);
    assert.match(failure.message, /INPUT_NOT_EMPTY/); assert.match(failure.message, /不会自动重试/);
    assert.equal(failure.message.includes('PRIVATE_DRAFT'), false); assert.notEqual(failure.uncertain, true); return true;
  });
  assert.equal(invocations, 1);
});

test('screen is available without a write lease, revalidates identity and exposes only snapshot fields', async t => {
  const env = await harness(t);
  const before = env.session.info();
  const identities = env.identityReads(), registries = env.registryReads(), states = env.states.length;
  assert.equal(before.capabilities.screen, true);
  assert.equal(before.control.state, 'disconnected');
  const captured = await env.session.screen();
  assert.deepEqual(Object.keys(captured), ['profileId', 'capturedAt', 'screen']);
  assert.equal(captured.profileId, 'pal-cli-lab');
  assert.equal(captured.capturedAt, 1000);
  assert.equal(captured.screen.text, 'synthetic screen');
  assert.deepEqual(env.calls.map(call => call.operation), ['screen']);
  assert.equal(env.identityReads(), identities + 1);
  assert.equal(env.registryReads(), registries + 1);
  assert.equal(env.inputs().length, 0);
  assert.equal('text' in env.calls[0], false);
  assert.equal('submit' in env.calls[0], false);
  assert.deepEqual(env.session.info(), before);
  assert.equal(env.states.length, states);
  assert.ok(!JSON.stringify(captured).includes(BINDING.executable));
  assert.ok(!JSON.stringify(captured).includes(String(BINDING.pid)));
  await assert.rejects(fs.stat(env.receiptDirectory), { code: 'ENOENT' });
});

test('screen preserves lease and pending stop; only ordinary polling confirms CLI idle', async t => {
  const env = await harness(t); const { controlToken } = await env.enable();
  env.setStatus('busy'); await env.session.pump();
  await env.session.stop({ requestId: 'snapshot-pending-stop', controlToken });
  const before = env.session.info();
  const files = await fs.readdir(env.receiptDirectory);
  const states = env.states.length;
  env.setStatus('idle');
  await env.session.screen();
  assert.deepEqual(env.session.info(), before);
  assert.deepEqual(await fs.readdir(env.receiptDirectory), files);
  assert.equal(env.states.length, states);
  assert.equal(env.session.info().control.lastAction.state, 'queued');
  await env.session.pump();
  assert.equal(env.session.info().control.lastAction.code, 'CLI_IDLE_OBSERVED');
  assert.equal(env.inputs().length, 1);
});

test('screen strips extra metadata and neutralizes controls without interpreting terminal escapes', async t => {
  const env = await harness(t);
  env.setNative(async (request, normal) => ({ ...normal(request), screen: {
    text: 'A\x1b[31m\tB\u202eC\ud800', columns: 40, rows: 1, clipped: true,
    cursor: { x: 1, y: 0, secret: 'PRIVATE_CURSOR' }, raw: 'PRIVATE_RAW', pid: 4242, executable: BINDING.executable
  } }));
  const result = await env.session.screen();
  assert.deepEqual(Object.keys(result.screen), ['text', 'columns', 'rows', 'clipped', 'cursor']);
  assert.deepEqual(result.screen.cursor, { x: 1, y: 0 });
  assert.equal(result.screen.text, 'A [31m B C\ufffd');
  assert.ok(!JSON.stringify(result).includes('PRIVATE'));
  assert.equal(env.inputs().length, 0);
});

test('malformed screen dimensions, cursor and bounds are rejected, never clipped silently by the wrapper', async t => {
  const env = await harness(t);
  const valid = { text: 'ok', columns: 40, rows: 1, clipped: false, cursor: null };
  for (const change of [{ columns: 0 }, { columns: 241 }, { rows: 0 }, { rows: 101 }, { clipped: 'false' },
    { cursor: { x: 40, y: 0 } }, { cursor: { x: 0, y: 1 } }, { cursor: undefined },
    { text: 'a\nb' }, { text: 'long', columns: 2 }, { text: 'x'.repeat(24101), columns: 240, rows: 100 }]) {
    env.setNative(async (request, normal) => ({ ...normal(request), screen: { ...valid, ...change } }));
    await assert.rejects(env.session.screen(), { code: 'INVALID_SCREEN_SNAPSHOT' });
  }
  assert.equal(env.inputs().length, 0);
  assert.equal(env.session.info().control.state, 'disconnected');
});

test('screen failure never returns a cached snapshot or exposes private diagnostics', async t => {
  const env = await harness(t);
  assert.equal((await env.session.screen()).screen.text, 'synthetic screen');
  env.setNative(async () => { throw Object.assign(new Error('PRIVATE_CAPTURE_FAILURE'), { code: 'NATIVE_TIMEOUT' }); });
  await assert.rejects(env.session.screen(), error => error.code === 'NATIVE_TIMEOUT' && !error.uncertain &&
    !error.message.includes('PRIVATE') && !error.message.includes('synthetic screen'));
  assert.equal(env.session.info().control.state, 'disconnected');
  assert.equal(env.inputs().length, 0);
});

test('screen rejects mismatched members and changed process identity without exposing the captured text', async t => {
  const env = await harness(t);
  env.setNative(async (request, normal) => ({ ...normal(request), consolePids: [4242, 8888],
    screen: { text: 'PRIVATE_WRONG_CONSOLE', columns: 40, rows: 1, clipped: false, cursor: null } }));
  await assert.rejects(env.session.screen(), error => error.code === 'CONSOLE_MEMBERS_CHANGED' && !error.message.includes('PRIVATE'));
  const calls = env.calls.length;
  env.setIdentity({ ...snapshot(BINDING), identity: { exe: BINDING.executable, createdAt: '134000000000000425' } });
  await assert.rejects(env.session.screen(), { code: 'PROCESS_IDENTITY_MISMATCH' });
  assert.equal(env.calls.length, calls);
  assert.equal(env.session.info().capabilities.screen, false);
  assert.equal(env.inputs().length, 0);
});

test('shutdown during a read-only capture discards the late result', async t => {
  const env = await harness(t);
  const entered = deferred(), held = deferred();
  env.setNative(async (request, normal) => { entered.resolve(); await held.promise; return normal(request); });
  const reading = env.session.screen();
  await entered.promise;
  const closing = env.session.close();
  held.resolve();
  await assert.rejects(reading, { code: 'CONTROL_CLOSED' });
  await closing;
  assert.equal(env.session.info().capabilities.screen, false);
  assert.equal(env.inputs().length, 0);
});

test('native screen wrapper is read-only and accepts bounded escaped Chinese JSON beyond 64 KiB', async () => {
  const text = Array.from({ length: 100 }, () => '中'.repeat(240)).join('\n');
  let requestSeen;
  const request = { operation: 'screen', pid: 4242, expectedExe: BINDING.executable, expectedCreatedAt: BINDING.createdAt, approvedConsolePids: MEMBERS };
  const result = await invokeNative(request, { spawnProcess(_program, _args, options) {
    assert.equal(options.shell, false); assert.equal(options.windowsHide, true);
    const child = new EventEmitter(); child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.kill = () => {};
    let input = '';
    child.stdin.on('data', chunk => { input += chunk.toString(); });
    child.stdin.on('finish', () => queueMicrotask(() => {
      requestSeen = JSON.parse(input);
      const payload = JSON.stringify({ ...snapshot(BINDING), code: 'SCREEN_CAPTURED', acknowledged: false, consolePids: MEMBERS,
        eventsWritten: 999, raw: 'PRIVATE_METADATA', screen: { text, columns: 240, rows: 100, clipped: false, cursor: null, raw: 'PRIVATE_METADATA' } })
        .replace(/[^\x00-\x7f]/g, character => '\\u' + character.charCodeAt(0).toString(16).padStart(4, '0'));
      assert.ok(Buffer.byteLength(payload) > 65536);
      child.stdout.write(payload); child.emit('close', 0);
    }));
    return child;
  } });
  assert.deepEqual(requestSeen, request);
  assert.equal(result.screen.text.length, 24099);
  assert.equal(result.screen.text, text);
  assert.equal('eventsWritten' in result, false);
  assert.ok(!JSON.stringify(result).includes('PRIVATE_METADATA'));
  assert.throws(() => invokeNative({ ...request, text: 'not allowed' }), { code: 'INVALID_SCREEN_REQUEST' });
  assert.throws(() => invokeNative({ ...request, expectedExe: 'C:\\Synthetic\\ClaudeCodeCLI-Isolated\\claude.exe' }), { code: 'PROTECTED_NATIVE_TARGET' });
  assert.throws(() => invokeNative({ ...request, expectedExe: 'C:\\Synthetic\\codex.exe' }), { code: 'PROTECTED_NATIVE_TARGET' });
});

// --- 0.18.7: one console probe is the native proof of a prepare

test('connect, send and stop each prove the process with one console probe and start no separate identity helper', async t => {
  const env = await harness(t);
  const identities = env.identityReads();
  let registries = env.registryReads();
  const { controlToken } = await env.enable();
  assert.deepEqual(env.calls.map(call => call.operation), ['probe']);
  assert.ok(env.registryReads() >= registries + 2, 'registry, session and state are still read before and after the probe');
  registries = env.registryReads();
  await env.session.send('text', 'single-proof-send', { controlToken });
  assert.deepEqual(env.calls.map(call => call.operation), ['probe', 'probe', 'send']);
  assert.ok(env.registryReads() >= registries + 2);
  env.push(event(1, 'text')); await env.session.pump();
  env.setStatus('busy'); await env.session.pump();
  await env.session.stop({ requestId: 'single-proof-stop', controlToken });
  assert.deepEqual(env.calls.map(call => call.operation), ['probe', 'probe', 'send', 'probe', 'stop']);
  assert.equal(env.identityReads(), identities, 'no identity-only helper during successful operations');
  for (const call of env.calls) assert.deepEqual(call.approvedConsolePids, MEMBERS);
});

test('a console probe that reports another process refuses input before any reservation, even while the identity helper still answers', async t => {
  const env = await harness(t); const { controlToken } = await env.enable();
  const identities = env.identityReads();
  env.setNative(async (request, normal) => request.operation === 'probe'
    ? { ...normal(request), identity: { exe: BINDING.executable, createdAt: '134000000000000425' } } : normal(request));
  await assert.rejects(env.session.send('text', 'probe-identity', { controlToken }), { code: 'PROCESS_IDENTITY_MISMATCH' });
  assert.equal(env.inputs().length, 0);
  assert.deepEqual(await fs.readdir(env.receiptDirectory), []);
  assert.equal(env.session.info().control.state, 'error');
  assert.equal(env.identityReads(), identities + 1, 'a failed proof is classified by the forced identity check');
  assert.equal(env.session.info().capabilities.read, true);
});

test('when the probe fails because the process is gone, the session ends with the identity verdict and nothing is typed', async t => {
  const env = await harness(t); const { controlToken } = await env.enable();
  env.setNative(async () => { throw Object.assign(new Error('synthetic private diagnostic'), { code: 'TARGET_UNAVAILABLE' }); });
  env.setIdentity({ ok: false, code: 'TARGET_UNAVAILABLE' });
  await assert.rejects(env.session.send('text', 'process-gone', { controlToken }), { code: 'TARGET_UNAVAILABLE' });
  assert.equal(env.inputs().length, 0);
  assert.deepEqual(await fs.readdir(env.receiptDirectory), []);
  assert.equal(env.session.errorCode, 'TARGET_UNAVAILABLE');
  assert.equal(env.session.info().capabilities.read, false);
});
