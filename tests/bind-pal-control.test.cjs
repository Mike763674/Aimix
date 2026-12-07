'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { bindPalControl, parseArguments } = require('../tools/bind-pal-control.cjs');

const SESSION = '00000000-0000-4000-8000-000000000123';
const OLD = { profileId: 'pal-cli-lab', phase: 'read-only', pid: 1234, createdAt: '134000000000000123',
  executable: 'D:\\SyntheticPal\\bin\\claude.exe', configDir: 'D:\\SyntheticPal\\config',
  sessionFile: 'D:\\SyntheticPal\\config\\projects\\fixture\\' + SESSION + '.jsonl', sessionId: SESSION };

async function harness(t) {
  const root = path.join(__dirname, '.tmp');
  await fs.mkdir(root, { recursive: true });
  const project = await fs.mkdtemp(path.join(root, 'bind-pal-'));
  t.after(async () => {
    const resolved = await fs.realpath(project);
    const relative = path.relative(await fs.realpath(root), resolved);
    assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative));
    await fs.rm(resolved, { recursive: true, force: true });
  });
  const privateRoot = path.join(project, '.aimix-local');
  await fs.mkdir(privateRoot);
  const file = path.join(privateRoot, 'read-sources.json');
  const sources = [{ id: 'pal-cli-lab', provider: 'claude', mode: 'read-only', binding: OLD }];
  await fs.writeFile(file, JSON.stringify({ version: 1, sources }));
  const calls = [];
  const identity = { exe: OLD.executable, createdAt: '134000000000000456' };
  const options = { projectRoot: project, pid: 5678, sessionFile: OLD.sessionFile, approvedConsolePids: [5678, 8765] };
  const deps = {
    validateDraft: async value => ({ profileId: 'pal-cli-lab', phase: 'identity-pending', ...value }),
    readRegistry: async () => ({ pid: 5678, sessionId: SESSION, status: 'idle' }),
    invokeNative: async request => { calls.push(request); return { ok: true, code: request.operation === 'identify' ? 'IDENTIFY_OK' : 'PROBE_OK', pid: 5678, identity, ...(request.operation === 'probe' ? { consolePids: [5678, 8765] } : {}) }; }
  };
  return { project, privateRoot, file, calls, options, deps };
}

test('explicit binding requires all selectors and never infers the latest PID', () => {
  assert.deepEqual(parseArguments(['--pid', '123', '--session-file', OLD.sessionFile, '--console-pids', '123,456', '--apply']),
    { pid: 123, sessionFile: OLD.sessionFile, approvedConsolePids: [123, 456], apply: true });
  for (const args of [[], ['--pid', 'latest'], ['--auto'], ['--pid', '1', '--session-file', OLD.sessionFile, '--console-pids', '1,1']]) {
    assert.throws(() => parseArguments(args), { code: 'INVALID_ARGUMENTS' });
  }
});

test('dry run uses only identify/probe and leaves both configurations unchanged', async t => {
  const env = await harness(t);
  const before = await fs.readFile(env.file);
  const result = await bindPalControl(env.options, env.deps);
  assert.equal(result.code, 'PAL_BINDING_CHECKED');
  assert.equal(result.inputSent, false);
  assert.deepEqual(env.calls.map(call => call.operation), ['identify', 'probe']);
  assert.ok((await fs.readFile(env.file)).equals(before));
  await assert.rejects(fs.stat(path.join(env.privateRoot, 'control-sources.json')), { code: 'ENOENT' });
});

test('apply saves matching identities only in the project private configuration', async t => {
  const env = await harness(t);
  const result = await bindPalControl({ ...env.options, apply: true }, env.deps);
  assert.equal(result.restartRequired, true);
  const read = JSON.parse(await fs.readFile(env.file, 'utf8'));
  const control = JSON.parse(await fs.readFile(path.join(env.privateRoot, 'control-sources.json'), 'utf8'));
  assert.equal(read.sources[0].binding.pid, 5678);
  assert.equal(read.sources[0].binding.createdAt, '134000000000000456');
  assert.deepEqual(read.sources[0].binding, control.sources[0].binding);
  assert.ok(env.calls.every(call => !Object.hasOwn(call, 'text')));
});

test('protected paths, busy registry, console mismatch and changed config prevent saving', async t => {
  const env = await harness(t);
  const before = await fs.readFile(env.file);
  await assert.rejects(bindPalControl({ ...env.options, sessionFile: 'C:\\ClaudeCodeCLI-Isolated\\config\\projects\\' + SESSION + '.jsonl' }, env.deps), { code: 'PAL_TEMPLATE_REQUIRED' });
  assert.equal(env.calls.length, 0);
  await assert.rejects(bindPalControl({ ...env.options, apply: true }, { ...env.deps, readRegistry: async () => ({ pid: 5678, sessionId: SESSION, status: 'busy' }) }), { code: 'PAL_NOT_IDLE' });
  const invoke = env.deps.invokeNative;
  await assert.rejects(bindPalControl({ ...env.options, apply: true }, { ...env.deps, invokeNative: async request => ({ ...await invoke(request), ...(request.operation === 'probe' ? { consolePids: [5678, 9999] } : {}) }) }), { code: 'PAL_CONSOLE_REJECTED' });
  assert.ok((await fs.readFile(env.file)).equals(before));
  await assert.rejects(bindPalControl({ ...env.options, apply: true }, { ...env.deps, invokeNative: async request => {
    const value = await invoke(request);
    if (request.operation === 'probe') await fs.appendFile(env.file, '\n');
    return value;
  } }), { code: 'CONFIG_CHANGED' });
  await assert.rejects(fs.stat(path.join(env.privateRoot, 'control-sources.json')), { code: 'ENOENT' });
});

test('concurrent apply transactions cannot both pass preflight and interleave the two config commits', async t => {
  const env = await harness(t);
  let entered, release;
  const firstEntered = new Promise(resolve => { entered = resolve; });
  const held = new Promise(resolve => { release = resolve; });
  const invoke = env.deps.invokeNative;
  const first = bindPalControl({ ...env.options, apply: true }, { ...env.deps, invokeNative: async request => {
    if (request.operation === 'identify') { entered(); await held; }
    return invoke(request);
  } });
  await firstEntered;
  let secondInvoked = false;
  try {
    await assert.rejects(bindPalControl({ ...env.options, pid: 9999, approvedConsolePids: [9999], apply: true }, {
      ...env.deps, validateDraft: async () => { secondInvoked = true; throw new Error('Second transaction must not start'); }
    }), { code: 'CONFIG_LOCKED', status: 409 });
  } finally { release(); }
  assert.equal((await first).ok, true);
  assert.equal(secondInvoked, false);
  const read = JSON.parse(await fs.readFile(env.file, 'utf8'));
  const control = JSON.parse(await fs.readFile(path.join(env.privateRoot, 'control-sources.json'), 'utf8'));
  assert.deepEqual(read.sources[0].binding, control.sources[0].binding);
  assert.equal(read.sources[0].binding.pid, env.options.pid);
  await assert.rejects(fs.stat(path.join(env.privateRoot, 'pal-binding.lock')), { code: 'ENOENT' });
});

test('an existing lock is not stolen or deleted and a replaced owner lock is preserved', async t => {
  const env = await harness(t);
  const lock = path.join(env.privateRoot, 'pal-binding.lock');
  const other = '{"owner":"another-transaction"}\n';
  await fs.writeFile(lock, other);
  await assert.rejects(bindPalControl({ ...env.options, apply: true }, env.deps), { code: 'CONFIG_LOCKED' });
  assert.equal(await fs.readFile(lock, 'utf8'), other);
  assert.equal(env.calls.length, 0);
  await fs.unlink(lock);
  const before = await fs.readFile(env.file);
  const invoke = env.deps.invokeNative;
  await assert.rejects(bindPalControl({ ...env.options, apply: true }, { ...env.deps, invokeNative: async request => {
    const result = await invoke(request);
    if (request.operation === 'probe') await fs.writeFile(lock, other);
    return result;
  } }), { code: 'CONFIG_LOCK_CHANGED' });
  assert.equal(await fs.readFile(lock, 'utf8'), other);
  assert.deepEqual(await fs.readFile(env.file), before);
});

test('a read-source symlink fails before any native identity query or protected target content read', async t => {
  const env = await harness(t);
  await fs.unlink(env.file);
  const protectedDirectory = path.join(env.project, 'ClaudeCodeCLI-Isolated');
  await fs.mkdir(protectedDirectory);
  const target = path.join(protectedDirectory, 'synthetic-protected.json');
  await fs.writeFile(target, 'PRIVATE_CANARY_NOT_JSON');
  try { await fs.symlink(target, env.file, 'file'); }
  catch (error) {
    if (process.platform === 'win32' && ['EPERM', 'EACCES'].includes(error.code)) { t.skip('Windows symlink permission unavailable'); return; }
    throw error;
  }
  await assert.rejects(bindPalControl({ ...env.options, apply: true }, env.deps), error =>
    error.code === 'PRIVATE_CONFIG_PATH' && !error.message.includes('PRIVATE_CANARY'));
  assert.equal(env.calls.length, 0);
  await assert.rejects(fs.stat(path.join(env.privateRoot, 'pal-binding.lock')), { code: 'ENOENT' });
});

test('a control config changed during preflight is not overwritten', async t => {
  const env = await harness(t);
  const before = await fs.readFile(env.file);
  const control = path.join(env.privateRoot, 'control-sources.json');
  const manuallySelected = JSON.stringify({ version: 1, sources: [] });
  const invoke = env.deps.invokeNative;
  await assert.rejects(bindPalControl({ ...env.options, apply: true }, { ...env.deps, invokeNative: async request => {
    const result = await invoke(request);
    if (request.operation === 'probe') await fs.writeFile(control, manuallySelected);
    return result;
  } }), { code: 'CONFIG_CHANGED' });
  assert.deepEqual(await fs.readFile(env.file), before);
  assert.equal(await fs.readFile(control, 'utf8'), manuallySelected);
});

test('a failed second atomic replacement is not reported as success and leaves no owned lock/temp file', async t => {
  const env = await harness(t);
  const control = path.join(env.privateRoot, 'control-sources.json');
  const originalRename = fs.rename;
  fs.rename = async function(from, to) {
    if (to === control) throw Object.assign(new Error('synthetic rename failure'), { code: 'EACCES' });
    return originalRename.call(fs, from, to);
  };
  try { await assert.rejects(bindPalControl({ ...env.options, apply: true }, env.deps), { code: 'EACCES' }); }
  finally { fs.rename = originalRename; }
  const names = await fs.readdir(env.privateRoot);
  assert.equal(names.includes('pal-binding.lock'), false);
  assert.equal(names.some(name => name.endsWith('.tmp')), false);
});
