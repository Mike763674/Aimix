'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { ClaudeDirectControlSession } = require('../bridge/claude-direct-control-session.cjs');
const { windowProfileId } = require('../bridge/claude-profile.cjs');
const UUID = '00000000-0000-4000-8000-000000000123';
const row = (id, text) => JSON.stringify({ type: 'assistant', sessionId: UUID, uuid: id, message: { role: 'assistant', content: [{ type: 'text', text }] } }) + '\n';
const error = code => Object.assign(new Error('synthetic private diagnostic'), { code });

async function harness(t, { initialFailure = null } = {}) {
  const base = path.join(__dirname, '.tmp'); await fs.mkdir(base, { recursive: true });
  const root = await fs.mkdtemp(path.join(base, 'claude-recovery-'));
  const configDir = path.join(root, 'config'), projectDir = path.join(configDir, 'projects', 'fixture');
  await fs.mkdir(projectDir, { recursive: true }); await fs.mkdir(path.join(configDir, 'sessions'));
  const executable = path.join(root, 'claude.exe'), sessionFile = path.join(projectDir, UUID + '.jsonl');
  await fs.writeFile(executable, 'fixture never executed'); await fs.writeFile(sessionFile, row('one', 'first public message'));
  const registryPath = path.join(configDir, 'sessions', '1234.json');
  const registry = { pid: 1234, sessionId: UUID, status: 'idle' }; await fs.writeFile(registryPath, JSON.stringify(registry));
  const binding = { profileId: 'pal-cli-lab', phase: 'read-only', pid: 1234, createdAt: '134000000000000123', executable, configDir, sessionFile, sessionId: UUID };
  binding.profileId = windowProfileId(binding);
  let now = 0, identifyFailure = null, changedIdentity = null, nativeFailure = null, members = [1234, 2345], held = null;
  const identities = [], calls = [], states = [];
  const snapshot = () => ({ ok: true, pid: binding.pid, identity: changedIdentity || { exe: binding.executable, createdAt: binding.createdAt } });
  const session = new ClaudeDirectControlSession(binding, { projectRoot: root, autoPoll: false, now: () => now,
    control: { approvedConsolePids: members, receiptDirectory: path.join(root, '.aimix-local', 'control-receipts') },
    identify: async selected => { identities.push(selected); if (held) await held; if (identifyFailure) throw identifyFailure; return snapshot(); },
    invokeNative: async request => {
      calls.push(request); if (nativeFailure) throw nativeFailure;
      assert.ok(['probe', 'check-editor', 'send'].includes(request.operation));
      return { ...snapshot(), consolePids: members,
        code: request.operation === 'check-editor' ? 'EDITOR_READY' : request.operation === 'send' ? 'INPUT_QUEUED' : 'PROBE_OK',
        ...(request.operation === 'check-editor' ? { editorEventsWritten: 0, acknowledged: false } : {}),
        ...(request.operation === 'send' ? { eventsWritten: (request.text.length + 1) * 2, submitted: true, acknowledged: false } : {}) };
    } });
  session.on('state', state => states.push(state));
  t.after(async () => { await session.close(); const relative = path.relative(await fs.realpath(base), await fs.realpath(root)); assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative)); await fs.rm(root, { recursive: true, force: true }); });
  identifyFailure = initialFailure;
  const initError = await session.initialize().then(() => null, failure => failure);
  if (initError && !initialFailure) throw initError;
  return { session, binding, initError, root, sessionFile, registryPath, registry, states, identities, calls,
    time: value => { now = value; }, identityError: value => { identifyFailure = value; }, nativeError: value => { nativeFailure = value; },
    identity: value => { changedIdentity = value; }, members: value => { members = value; }, hold: value => { held = value; },
    async pause(code = 'PAL_IDENTIFY_TIMEOUT') { now = 3000; identifyFailure = error(code); await session.pump(); identifyFailure = null; } };
}

test('temporary identify failure keeps the exact reader and resumes after a full read-only identity/console/checkpoint check', async t => {
  const env = await harness(t), originalReader = env.session.reader, originalBinding = env.session.binding;
  await env.pause();
  assert.equal(env.session.reader, originalReader); assert.equal(env.session.binding, originalBinding);
  assert.equal(env.session.info().capabilities.write, false);
  assert.deepEqual(env.session.info().connectionRecovery, { state: 'retrying', code: 'PAL_IDENTIFY_TIMEOUT', retryAt: 5000, attempts: 0 });
  assert.deepEqual(env.session.readEvents().connectionRecovery, env.session.info().connectionRecovery);
  assert.deepEqual(env.states.at(-1).connectionRecovery, env.session.info().connectionRecovery);
  const attempts = env.identities.length;
  env.time(4999); await Promise.all([env.session.pump(), env.session.pump()]); assert.equal(env.identities.length, attempts);
  await fs.appendFile(env.sessionFile, row('two', 'second public message'));
  env.time(5000); await Promise.all([env.session.pump(), env.session.pump(), env.session.pump()]);
  assert.equal(env.session.reader, originalReader); assert.equal(env.session.binding, originalBinding);
  assert.equal(env.session.info().connectionRecovery, null); assert.equal(env.session.errorCode, null); assert.equal(env.session.info().capabilities.write, true);
  assert.deepEqual(env.calls.map(value => value.operation), ['probe']);
  assert.equal(env.calls[0].requireEmptyInput, undefined);
  assert.deepEqual(env.session.readEvents().events.filter(value => value.type === 'message').map(value => value.text), ['first public message', 'second public message']);
  assert.equal(env.states.at(-1).connectionRecovery, null);
});

test('helper retry is single-flight and exponentially backed off without resetting the reader', async t => {
  const env = await harness(t); await env.pause(); env.identityError(error('PAL_IDENTIFY_PIPE_FAILED'));
  env.time(5000); await Promise.all([env.session.pump(), env.session.pump(), env.session.pump()]);
  assert.equal(env.session.info().connectionRecovery.retryAt, 9000); assert.equal(env.session.info().connectionRecovery.attempts, 1);
  const count = env.identities.length; env.time(8999); await env.session.pump(); assert.equal(env.identities.length, count);
  env.time(9000); await env.session.pump(); assert.equal(env.session.info().connectionRecovery.retryAt, 17000);
  assert.equal(env.session.info().connectionRecovery.attempts, 2); assert.equal(env.calls.length, 0);
});

test('wall-clock rollback reschedules a bounded retry instead of leaving the connection stuck', async t => {
  const env = await harness(t); await env.pause();
  env.time(1000); await env.session.pump(); assert.equal(env.session.info().connectionRecovery.retryAt, 3000);
  env.time(3000); await env.session.pump(); assert.equal(env.session.info().connectionRecovery, null);
  assert.equal(env.session.info().capabilities.write, true);
});

test('a transient read-only probe failure retries, but never runs an editor check or an input command', async t => {
  const env = await harness(t); await env.pause(); env.nativeError(error('NATIVE_TIMEOUT'));
  env.time(5000); await env.session.pump();
  assert.equal(env.session.info().connectionRecovery.code, 'PAL_RECOVERY_HELPER_TIMEOUT');
  env.nativeError(null); env.time(9000); await env.session.pump();
  assert.equal(env.session.info().capabilities.write, true); assert.deepEqual(env.calls.map(value => value.operation), ['probe', 'probe']);
});

test('a briefly missing or unreadable CLI status file retries with the exact reader instead of failing permanently', async t => {
  for (const kind of ['missing', 'not-a-file']) {
    const env = await harness(t), originalReader = env.session.reader, moved = env.registryPath + '.moving';
    if (kind === 'missing') await fs.rename(env.registryPath, moved);
    else { await fs.rm(env.registryPath); await fs.mkdir(env.registryPath); }
    env.time(1000); await env.session.pump();
    assert.equal(env.session.info().connectionRecovery?.code, kind === 'missing' ? 'PAL_REGISTRY_MISSING' : 'PAL_REGISTRY_INVALID');
    assert.equal(env.session.info().capabilities.write, false); assert.equal(env.session.reader, originalReader);
    if (kind === 'missing') await fs.rename(moved, env.registryPath);
    else { await fs.rmdir(env.registryPath); await fs.writeFile(env.registryPath, JSON.stringify(env.registry)); }
    env.time(3000); await env.session.pump();
    assert.equal(env.session.info().connectionRecovery, null); assert.equal(env.session.errorCode, null);
    assert.equal(env.session.reader, originalReader); assert.equal(env.session.info().capabilities.write, true);
    assert.deepEqual(env.calls.map(value => value.operation), ['probe']);
  }
});

test('a CLI that exits while its status file is missing ends recovery as a proven exit without retrying forever', async t => {
  const env = await harness(t);
  await fs.rm(env.registryPath);
  env.time(1000); await env.session.pump();
  assert.equal(env.session.info().connectionRecovery?.code, 'PAL_REGISTRY_MISSING');
  env.identityError(error('TARGET_UNAVAILABLE'));
  env.time(3000); await env.session.pump();
  assert.equal(env.session.info().connectionRecovery, null); assert.equal(env.session.errorCode, 'TARGET_UNAVAILABLE');
  assert.equal(env.session.info().capabilities.read, false);
  const count = env.identities.length; env.time(999999); await env.session.pump(); assert.equal(env.identities.length, count);
  assert.equal(env.calls.length, 0);
});

test('a background bash task ("shell" status) keeps the window usable as an idle prompt instead of an unknown state', async t => {
  const env = await harness(t);
  for (const [status, expected] of [['shell', 'idle'], ['busy', 'busy'], ['shell', 'idle'], ['compacting', 'unknown']]) {
    await fs.writeFile(env.registryPath, JSON.stringify({ ...env.registry, status }));
    env.time(env.session.now() + 3000); await env.session.pump();
    const info = env.session.info();
    assert.equal(info.errorCode, null); assert.equal(info.executionStatus, expected, status);
    assert.equal(info.capabilities.write, expected !== 'unknown'); assert.equal(info.capabilities.stop, expected === 'busy');
    assert.equal(info.capabilities.command, expected === 'idle');
  }
  assert.equal(env.calls.length, 0);
});

test('PID reuse, registry changes and console changes turn recovery into a permanent identity failure', async t => {
  for (const kind of ['identity', 'registry', 'console']) {
    const env = await harness(t); await env.pause();
    if (kind === 'identity') env.identity({ exe: env.binding.executable, createdAt: '134000000000000999' });
    if (kind === 'registry') await fs.writeFile(env.registryPath, JSON.stringify({ ...env.registry, sessionId: '00000000-0000-4000-8000-000000000999' }));
    if (kind === 'console') env.members([1234, 9999]);
    env.time(5000); await env.session.pump();
    assert.equal(env.session.info().connectionRecovery, null); assert.equal(env.session.info().capabilities.write, false);
    assert.equal(env.session.errorCode, { identity: 'PROCESS_IDENTITY_MISMATCH', registry: 'PAL_REGISTRY_IDENTITY_MISMATCH', console: 'CONSOLE_MEMBERS_CHANGED' }[kind]);
    const count = env.identities.length; env.time(999999); await env.session.pump(); assert.equal(env.identities.length, count);
  }
});

test('byte-identical file replacement and in-place rewrite cannot be accepted after a helper timeout', async t => {
  for (const kind of ['replacement', 'rewrite']) {
    const env = await harness(t); await env.pause();
    const before = await fs.readFile(env.sessionFile);
    if (kind === 'replacement') { await fs.rename(env.sessionFile, env.sessionFile + '.old'); await fs.writeFile(env.sessionFile, before); }
    else await fs.writeFile(env.sessionFile, row('other', 'private replacement payload'));
    env.time(5000); await env.session.pump();
    assert.equal(env.session.info().connectionRecovery, null); assert.equal(env.session.info().capabilities.read, false);
    assert.equal(env.session.errorCode, 'FIRST_TRANSCRIPT_CHANGED');
    assert.equal(env.session.readEvents().events.filter(value => value.type === 'message').length, 1);
    assert.doesNotMatch(JSON.stringify(env.session.readEvents()), /private replacement payload/);
  }
});

test('unknown and pending control receipts survive recovery without being erased or replayed', async t => {
  for (const unknown of [false, true]) {
    const env = await harness(t);
    await env.session.send('synthetic pending input', 'recovery-pending-request');
    if (unknown) { env.session.markUnknown(env.session.pending, 'SYNTHETIC_UNKNOWN'); await env.session.flushPersistence(); }
    const pending = env.session.pending, saved = (await env.session.operationStore.read(UUID)).value;
    const count = env.calls.filter(value => value.operation === 'send').length;
    await env.pause(); env.time(5000); await env.session.pump();
    assert.equal(env.session.errorCode, null); assert.equal(env.session.pending, pending); assert.equal(env.session.unknown, unknown);
    assert.equal(env.session.info().capabilities.write, false);
    assert.deepEqual((await env.session.operationStore.read(UUID)).value.pending, saved.pending);
    assert.equal(env.calls.filter(value => value.operation === 'send').length, count);
  }
});

test('closing while a recovery probe is queued prevents re-enabling the original session', async t => {
  const env = await harness(t); await env.pause();
  let release; const held = new Promise(resolve => { release = resolve; }); env.hold(held); env.time(5000);
  const recovering = env.session.pump(); await new Promise(resolve => setImmediate(resolve));
  const closing = env.session.close(); release(); await recovering; await closing;
  assert.equal(env.session.closed, true); assert.equal(env.session.info().capabilities.write, false); assert.equal(env.session.info().connectionRecovery, null);
  assert.equal(env.calls.some(value => value.operation !== 'probe'), false);
});

test('a helper timeout while the bridge starts retries the whole start on the recovery backoff instead of failing for good', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const env = await harness(t, { initialFailure: error('PAL_IDENTIFY_TIMEOUT') });
  assert.equal(env.initError.code, 'PAL_IDENTIFY_TIMEOUT'); assert.equal(env.session.info().capabilities.read, false);
  assert.deepEqual(env.session.info().connectionRecovery, { state: 'retrying', phase: 'initialize', code: 'PAL_IDENTIFY_TIMEOUT', retryAt: 2000, attempts: 0 });
  assert.deepEqual(env.states.at(-1).connectionRecovery, env.session.info().connectionRecovery);
  env.identityError(error('PAL_IDENTIFY_PIPE_FAILED'));
  const first = env.identities.length; t.mock.timers.tick(1999); assert.equal(env.identities.length, first);
  t.mock.timers.tick(1); await env.session.initializing.catch(() => {});
  assert.equal(env.identities.length, first + 1);
  assert.deepEqual(env.session.info().connectionRecovery, { state: 'retrying', phase: 'initialize', code: 'PAL_IDENTIFY_PIPE_FAILED', retryAt: 4000, attempts: 1 });
  env.identityError(null); t.mock.timers.tick(4000); await env.session.initializing;
  assert.equal(env.session.info().connectionRecovery, null); assert.equal(env.session.errorCode, null);
  assert.equal(env.session.info().capabilities.read, true); assert.equal(env.session.info().executionStatus, 'idle');
  assert.equal(env.states.at(-1).connectionRecovery, null);
  assert.deepEqual(env.session.readEvents().events.filter(value => value.type === 'message').map(value => value.text), ['first public message']);
});

test('a start failure that is not transient, or a session closed while waiting, is never retried', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const gone = await harness(t, { initialFailure: error('TARGET_UNAVAILABLE') });
  assert.equal(gone.session.info().connectionRecovery, null); gone.identityError(null);
  const count = gone.identities.length; t.mock.timers.tick(60000); await new Promise(resolve => setImmediate(resolve));
  assert.equal(gone.identities.length, count); assert.equal(gone.session.errorCode, 'TARGET_UNAVAILABLE');
  const closed = await harness(t, { initialFailure: error('PAL_IDENTIFY_TIMEOUT') });
  await closed.session.close(); closed.identityError(null);
  const before = closed.identities.length; t.mock.timers.tick(60000); await new Promise(resolve => setImmediate(resolve));
  assert.equal(closed.identities.length, before); assert.equal(closed.session.info().capabilities.read, false);
});

test('a failure reported while a start retry runs stays final instead of being erased by that retry', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const env = await harness(t, { initialFailure: error('PAL_IDENTIFY_TIMEOUT') });
  let release; env.hold(new Promise(resolve => { release = resolve; })); env.identityError(null);
  t.mock.timers.tick(2000); const attempt = env.session.initializing;
  env.session.fail(error('CLAUDE_WINDOW_CONFLICT')); release();
  await assert.rejects(attempt, { code: 'CLAUDE_WINDOW_CONFLICT' });
  assert.equal(env.session.errorCode, 'CLAUDE_WINDOW_CONFLICT'); assert.equal(env.session.info().connectionRecovery, null);
  assert.equal(env.session.info().capabilities.read, false); assert.equal(env.session.readEvents().events.length, 0);
  const count = env.identities.length; t.mock.timers.tick(60000); await new Promise(resolve => setImmediate(resolve));
  assert.equal(env.identities.length, count);
});
