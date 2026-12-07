'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { PalReadOnlySession, readRegistryFile } = require('../bridge/pal-read-only-session.cjs');

const UUID = '00000000-0000-4000-8000-000000000123';
const BINDING = Object.freeze({ profileId: 'pal-cli-lab', phase: 'read-only', pid: 1234, createdAt: '134000000000000123',
  executable: 'D:\\SyntheticPal\\bin\\claude.exe', configDir: 'D:\\SyntheticPal\\config',
  sessionFile: 'D:\\SyntheticPal\\config\\projects\\synthetic\\' + UUID + '.jsonl', sessionId: UUID });
const snapshot = binding => ({ ok: true, pid: binding.pid, identity: { exe: binding.executable, createdAt: binding.createdAt } });
const row = (seq, text = '合成只读内容') => ({ seq, id: 'event-' + seq, role: 'assistant', type: 'message', text, sourceId: 'pal-cli-lab', timestamp: null });

function harness(t, overrides = {}) {
  const calls = { validate: [], identify: [], registry: [], reader: [], reads: 0, closes: 0 };
  let now = 0;
  let registry = { pid: BINDING.pid, sessionId: UUID, status: 'busy', token: 'PRIVATE_TOKEN', socket: 'PRIVATE_SOCKET' };
  let next = { events: [row(1)], cursor: 12, reset: false, warnings: [] };
  let identity = snapshot(BINDING);
  const options = {
    autoPoll: false, now: () => now,
    validateSelection: async value => { calls.validate.push(value); return BINDING; },
    identify: async value => { calls.identify.push(value); if (identity instanceof Error) throw identity; return identity; },
    readRegistry: async (...args) => { calls.registry.push(args); if (registry instanceof Error) throw registry; return registry; },
    createReader: value => {
      calls.reader.push(value);
      return { async readNew() { calls.reads++; const value = next; next = { events: [], cursor: 12, reset: false, warnings: [] }; return value; }, async close() { calls.closes++; } };
    },
    ...overrides
  };
  const session = new PalReadOnlySession(BINDING, options);
  t.after(() => session.close());
  return { session, calls, options, setTime: value => { now = value; }, setRegistry: value => { registry = value; },
    setIdentity: value => { identity = value; }, setNext: value => { next = value; } };
}

test('strict initialization is single-flight, uses only selected paths and advertises busy as read-only', async t => {
  const env = harness(t);
  assert.equal(env.session.info().capabilities.read, false);
  await Promise.all([env.session.initialize(), env.session.initialize()]);
  const info = env.session.info();
  assert.equal(info.kind, 'real');
  assert.equal(info.status, 'read-only');
  assert.equal(info.executionStatus, 'busy');
  assert.deepEqual(info.capabilities, { read: true, write: false });
  assert.equal(env.calls.validate.length, 1);
  assert.equal(env.calls.identify.length, 1);
  assert.equal(env.calls.registry.length, 1);
  assert.equal(env.calls.reads, 1);
  assert.deepEqual(Object.keys(env.calls.validate[0]).sort(), ['configDir', 'createdAt', 'executable', 'pid', 'sessionFile', 'sessionId']);
  assert.equal(env.calls.registry[0][0], path.join(BINDING.configDir, 'sessions', '1234.json'));
  assert.deepEqual(env.calls.reader[0], { root: path.join(BINDING.configDir, 'projects'), file: BINDING.sessionFile, provider: 'claude', sourceId: 'pal-cli-lab' });
  assert.ok(!JSON.stringify(info).includes('PRIVATE'));
  assert.equal(env.session.readEvents().events[0].text, '合成只读内容');
  for (const method of ['send', 'stop', 'connect', 'disconnect']) assert.equal(typeof env.session[method], 'undefined');
});

test('native identity revalidates every three seconds; registry state never enables writes', async t => {
  const env = harness(t);
  const states = [];
  env.session.on('state', value => states.push(value));
  await env.session.initialize();
  env.setTime(2999);
  env.setRegistry({ pid: 1234, sessionId: UUID, status: 'idle', token: 'PRIVATE' });
  await env.session.pump();
  assert.equal(env.calls.identify.length, 1);
  assert.equal(env.session.info().executionStatus, 'idle');
  assert.equal(states.at(-1).status, 'read-only');
  assert.equal(states.at(-1).sourceStatus, 'idle');
  assert.equal(states.at(-1).capabilities.write, false);
  env.setTime(3000); await env.session.pump();
  assert.equal(env.calls.identify.length, 2);
  env.setTime(6000); await env.session.pump();
  assert.equal(env.calls.identify.length, 3);
  assert.ok(!JSON.stringify(states).includes('PRIVATE'));
});

test('PID, creation-time or executable mismatch stops reading without fallback', async t => {
  for (const identity of [
    { ...snapshot(BINDING), pid: 4321 },
    { ok: true, pid: 1234, identity: { exe: BINDING.executable, createdAt: '134000000000000124' } },
    { ok: true, pid: 1234, identity: { exe: 'D:\\OtherSynthetic\\claude.exe', createdAt: BINDING.createdAt } }
  ]) {
    const env = harness(t);
    await env.session.initialize();
    env.setIdentity(identity); env.setTime(3000);
    env.setNext({ events: [row(2, '不应读取')], reset: false, warnings: [] });
    await env.session.pump();
    assert.equal(env.session.info().status, 'error');
    assert.equal(env.session.info().errorCode, 'PROCESS_IDENTITY_MISMATCH');
    assert.deepEqual(env.session.info().capabilities, { read: false, write: false });
    assert.equal(env.calls.reads, 1);
    env.setTime(9000); await env.session.pump();
    assert.equal(env.calls.identify.length, 2);
    assert.equal(env.session.readEvents().events.length, 1);
  }
});

test('registry PID/session mismatches fail before exposing initial transcript events', async t => {
  for (const registry of [{ pid: 4321, sessionId: UUID, status: 'busy' }, { pid: 1234, sessionId: 'different', status: 'idle' }]) {
    const env = harness(t); env.setRegistry(registry);
    await assert.rejects(env.session.initialize(), { code: 'PAL_REGISTRY_IDENTITY_MISMATCH' });
    assert.equal(env.calls.reads, 0);
    assert.equal(env.calls.reader.length, 0);
    assert.equal(env.session.info().capabilities.read, false);
  }
});

test('registry is rechecked before each incremental read and unknown statuses are not echoed', async t => {
  const env = harness(t); await env.session.initialize();
  env.setRegistry({ pid: 1234, sessionId: UUID, status: 'PRIVATE_STATUS', token: 'PRIVATE_TOKEN' });
  await env.session.pump();
  assert.equal(env.session.info().executionStatus, 'unknown');
  assert.ok(!JSON.stringify(env.session.info()).includes('PRIVATE'));
  const reads = env.calls.reads;
  env.setRegistry({ pid: 1234, sessionId: 'different-session', status: 'busy' });
  await env.session.pump();
  assert.equal(env.calls.reads, reads);
  assert.equal(env.session.errorCode, 'PAL_REGISTRY_IDENTITY_MISMATCH');
});

test('registry transient update retries once at exactly the same derived path, never identity/path mismatches', async () => {
  const registryPath = path.join(BINDING.configDir, 'sessions', '1234.json');
  for (const code of ['PAL_REGISTRY_TRANSIENT', 'PAL_REGISTRY_INCOMPLETE', 'PAL_REGISTRY_MISSING']) {
    const calls = []; let waits = 0;
    const value = await readRegistryFile(registryPath, BINDING, {
      readSnapshot: async (file, binding) => {
        calls.push({ file, binding });
        if (calls.length === 1) throw Object.assign(new Error('synthetic transient'), { code });
        return { pid: 1234, sessionId: UUID, status: 'idle' };
      },
      wait: async () => { waits++; }
    });
    assert.equal(value.status, 'idle');
    assert.equal(waits, 1);
    assert.equal(calls.length, 2);
    assert.ok(calls.every(call => call.file === registryPath && call.binding === BINDING));
  }
  for (const code of ['PAL_REGISTRY_PATH_CHANGED', 'PAL_REGISTRY_IDENTITY_MISMATCH']) {
    let calls = 0, waits = 0;
    await assert.rejects(readRegistryFile(registryPath, BINDING, {
      readSnapshot: async () => { calls++; throw Object.assign(new Error('synthetic permanent'), { code }); },
      wait: async () => { waits++; }
    }), { code });
    assert.equal(calls, 1); assert.equal(waits, 0);
  }
  let attempts = 0;
  await assert.rejects(readRegistryFile(registryPath, BINDING, {
    readSnapshot: async () => { attempts++; throw Object.assign(new Error('synthetic incomplete'), { code: 'PAL_REGISTRY_INCOMPLETE' }); },
    wait: async () => {}
  }), { code: 'PAL_REGISTRY_INVALID' });
  assert.equal(attempts, 2);
});

test('native failure and private exception text fail closed without raw diagnostics', async t => {
  const env = harness(t); await env.session.initialize();
  const states = []; env.session.on('state', state => states.push(state));
  env.setIdentity(new Error('PRIVATE_NATIVE_DETAIL')); env.setTime(3000);
  await env.session.pump();
  assert.equal(env.session.errorCode, 'PAL_IDENTIFY_FAILED');
  assert.equal(env.calls.reads, 1);
  assert.ok(!JSON.stringify(states).includes('PRIVATE'));
  assert.equal(env.session.info().capabilities.read, false);
});

test('replaced source rejects the new content and closes the reader', async t => {
  const env = harness(t); await env.session.initialize();
  env.setNext({ events: [row(2, '替换源私有内容')], reset: true, warnings: [] });
  await env.session.pump();
  assert.equal(env.session.errorCode, 'READ_SOURCE_REPLACED');
  assert.equal(env.session.readEvents().events.length, 1);
  assert.ok(env.calls.closes >= 1);
});

test('protected identities, non-read-only phases and caller-supplied registry paths are rejected', () => {
  for (const extra of [{ profileId: 'claude-spare' }, { phase: 'identity-pending' }, { phase: 'write' }, { inputEnabled: true }, { registryPath: 'D:\\Other\\1234.json' }]) {
    assert.throws(() => new PalReadOnlySession({ ...BINDING, ...extra }), { code: 'INVALID_PAL_BINDING' });
  }
  assert.throws(() => new PalReadOnlySession({ ...BINDING, executable: 'D:\\Synthetic\\CLAUDECODECLI-ISOLATED\\claude.exe' }), { code: 'PROTECTED_PATH' });
});

test('preflight failure does not identify a process or create a reader', async t => {
  const env = harness(t, { validateSelection: async () => { throw Object.assign(new Error('PRIVATE path'), { code: 'PATH_NOT_FOUND', field: 'sessionFile' }); } });
  await assert.rejects(env.session.initialize(), error => error.code === 'PAL_TRANSCRIPT_MISSING' && !error.message.includes('PRIVATE'));
  assert.equal(env.calls.identify.length, 0);
  assert.equal(env.calls.reader.length, 0);
});

test('default native wrapper sends identify only for the bound PID, without shell or raw stderr output', async t => {
  const requests = [], spawned = [];
  function fakeSpawn(program, args, options) {
    spawned.push({ program, args, options });
    const child = new EventEmitter();
    child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.kill = () => true;
    let input = '';
    child.stdin.on('data', chunk => { input += chunk.toString(); });
    child.stdin.on('finish', () => queueMicrotask(() => {
      requests.push(JSON.parse(input));
      child.stderr.write('PRIVATE_STDERR');
      child.stdout.write(JSON.stringify({ ok: true, code: 'IDENTIFY_OK', ...snapshot(BINDING), reason: 'PRIVATE_UNUSED_REASON' }) + '\n');
      child.emit('close', 0);
    }));
    return child;
  }
  const env = harness(t, { identify: undefined, spawnProcess: fakeSpawn, pythonPath: 'synthetic-python.exe' });
  await env.session.initialize();
  assert.deepEqual(requests, [{ operation: 'identify', pid: 1234, expectedExe: BINDING.executable, expectedCreatedAt: BINDING.createdAt }]);
  assert.equal(spawned.length, 1);
  assert.equal(spawned[0].options.windowsHide, true);
  assert.equal(spawned[0].options.shell, false);
  assert.deepEqual(spawned[0].args.slice(0, 4), ['-I', '-B', '-W', 'ignore']);
  assert.match(spawned[0].args[4], /bridge[\\/]native[\\/]console_bridge\.py$/);
  assert.ok(!JSON.stringify(env.session.info()).includes('PRIVATE'));
});

test('close stops polling and future pumps do not invoke dependencies', async t => {
  const env = harness(t); await env.session.initialize(); await env.session.close();
  const count = env.calls.registry.length;
  env.setTime(9999); await env.session.pump(); await env.session.close();
  assert.equal(env.calls.registry.length, count);
  assert.equal(env.session.info().capabilities.read, false);
  await assert.rejects(env.session.initialize(), { code: 'PAL_SESSION_CLOSED' });
});

test('default preflight, registry and transcript readers work only on a synthetic temp fixture', { skip: process.platform !== 'win32' }, async t => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'aimix-pal-read-test-'));
  t.after(async () => {
    const target = path.resolve(temp), base = path.resolve(os.tmpdir());
    const relative = path.relative(base, target);
    assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative));
    assert.match(path.basename(target), /^aimix-pal-read-test-/);
    await fs.rm(target, { recursive: true, force: true });
  });
  const configDir = path.join(temp, 'config');
  const projects = path.join(configDir, 'projects');
  const registries = path.join(configDir, 'sessions');
  await fs.mkdir(projects, { recursive: true }); await fs.mkdir(registries);
  const executable = path.join(temp, 'claude.exe');
  await fs.writeFile(executable, 'synthetic placeholder; never executed');
  const sessionFile = path.join(projects, UUID + '.jsonl');
  const transcript = JSON.stringify({ type: 'assistant', uuid: 'fixture-msg', message: { role: 'assistant', content: [{ type: 'text', text: '合成目录中的只读回复' }] } }) + '\n';
  await fs.writeFile(sessionFile, transcript);
  const registryPath = path.join(registries, '1234.json');
  await fs.writeFile(registryPath, JSON.stringify({ pid: 1234, sessionId: UUID, status: 'busy', token: 'PRIVATE_TOKEN', socket: 'PRIVATE_SOCKET' }));
  const session = new PalReadOnlySession({ ...BINDING, executable, configDir, sessionFile }, { autoPoll: false, identify: async binding => snapshot(binding) });
  t.after(() => session.close());
  await session.initialize();
  assert.equal(session.info().status, 'read-only');
  assert.equal(session.info().executionStatus, 'busy');
  assert.equal(session.readEvents().events[0].text, '合成目录中的只读回复');
  assert.equal(await fs.readFile(sessionFile, 'utf8'), transcript);
  assert.ok(!JSON.stringify(session.info()).includes('PRIVATE'));
  await fs.unlink(registryPath);
  await session.pump();
  assert.equal(session.info().status, 'error');
  assert.equal(session.errorCode, 'PAL_REGISTRY_MISSING');
  await assert.rejects(fs.stat(registryPath), { code: 'ENOENT' });
});
