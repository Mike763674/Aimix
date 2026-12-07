'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { bindCodexDesktop, parseArguments, resolvePythonPath } = require('../tools/bind-codex-desktop.cjs');
const { validateCodexDesktopConfig } = require('../bridge/codex-desktop-manager.cjs');

const CALLER = '11111111-1111-4111-8111-111111111111';
const PIPE = '\\\\.\\pipe\\codex-app-tools-22222222-2222-4222-8222-222222222222';
const CREATED = '134000000000000456';
const supported = process.platform === 'win32' ? false : 'Windows desktop binding paths';

async function harness(t) {
  const temporaryRoot = path.resolve(__dirname, '.tmp');
  await fs.mkdir(temporaryRoot, { recursive: true });
  const projectRoot = await fs.mkdtemp(path.join(temporaryRoot, 'bind-codex-'));
  t.after(async () => {
    const resolved = await fs.realpath(projectRoot);
    const relative = path.relative(await fs.realpath(temporaryRoot), resolved);
    assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative));
    await fs.rm(resolved, { recursive: true, force: true });
  });
  const privateRoot = path.join(projectRoot, '.aimix-local');
  await fs.mkdir(privateRoot);
  const sourceFile = path.join(privateRoot, 'read-sources.json');
  const configFile = path.join(privateRoot, 'codex-desktop.json');
  const lockFile = path.join(privateRoot, 'codex-desktop-binding.lock');
  const transcriptRoot = path.join(projectRoot, '.codex', 'sessions');
  const sourceValue = { version: 1, sources: [
    { id: 'codex-local', provider: 'codex', mode: 'read-only', root: transcriptRoot },
    { id: 'pal-cli-lab', provider: 'claude', mode: 'read-only', label: 'SYNTHETIC_PRIVATE_CANARY' }
  ] };
  await fs.writeFile(sourceFile, JSON.stringify(sourceValue));
  const options = { projectRoot, pid: 1234, executable: path.join(projectRoot, 'Codex', 'Codex.exe') };
  const pythonPath = path.join(projectRoot, 'Python', 'python.exe');
  const oldValue = { version: 1, enabled: true, callerThreadId: CALLER, pipePath: PIPE, transcriptRoot, pythonPath,
    binding: { pid: 9999, executable: options.executable, createdAt: '134000000000000123', appToolsPipePath: PIPE } };
  await fs.writeFile(configFile, JSON.stringify(oldValue));
  const calls = [];
  const resolverCalls = [];
  const deps = { env: { CODEX_THREAD_ID: CALLER, CODEX_APP_TOOLS_PIPE_PATH: PIPE },
    resolvePythonPath: async value => { resolverCalls.push(value); return pythonPath; },
    invokeNative: async (request, nativeOptions) => {
      calls.push({ request, nativeOptions });
      return { ok: true, code: 'CODEX_IDENTITY_VERIFIED', coordinationAvailable: true, acknowledged: false, uncertain: false,
        identity: { pid: options.pid, exe: options.executable, createdAt: CREATED } };
    }
  };
  return { projectRoot, privateRoot, sourceFile, configFile, lockFile, sourceValue, oldValue, options, deps,
    calls, resolverCalls, pythonPath, transcriptRoot };
}

test('Codex binder requires explicit PID/exe and exposes no pipe or caller flags', () => {
  assert.deepEqual(parseArguments(['--pid', '1234', '--exe', 'C:\\Codex\\Codex.exe']),
    { pid: 1234, executable: 'C:\\Codex\\Codex.exe', pythonPath: 'python', apply: false });
  assert.equal(parseArguments(['--pid', '1234', '--exe', 'C:\\Codex\\Codex.exe', '--python', 'C:\\Python\\python.exe', '--apply']).apply, true);
  for (const args of [[], ['--pid', 'latest'], ['--pid', '1'], ['--auto'], ['--pipe', PIPE], ['--caller', CALLER],
    ['--pid', '1', '--exe', 'C:\\Codex\\Codex.exe', '--apply', '--apply'], ['--pid', '1', '--pid', '2']]) {
    assert.throws(() => parseArguments(args), { code: 'INVALID_ARGUMENTS' });
  }
});

test('explicit interpreter selection rejects AI/shell/relative executables without executing them', { skip: supported }, async () => {
  for (const selected of ['C:\\Codex\\Codex.exe', 'C:\\Python\\cmd.exe', 'python.exe', 'C:\\ClaudeCodeCLI-Isolated\\python.exe', '\\\\host\\share\\python.exe']) {
    await assert.rejects(resolvePythonPath(selected), { code: 'INVALID_PYTHON_PATH' });
  }
  assert.equal(await resolvePythonPath('C:\\SyntheticPython\\python.exe'), 'C:\\SyntheticPython\\python.exe');
});

test('default preflight pins exact creation time, sends no input, writes no files or lock', { skip: supported }, async t => {
  const h = await harness(t);
  const beforeSources = await fs.readFile(h.sourceFile);
  const beforeConfig = await fs.readFile(h.configFile);
  const names = await fs.readdir(h.privateRoot);
  const result = await bindCodexDesktop(h.options, h.deps);
  assert.equal(result.code, 'CODEX_BINDING_CHECKED');
  assert.deepEqual([result.written, result.restartRequired, result.inputSent, result.stopRequested, result.networkChanged], [false, false, false, false, false]);
  assert.deepEqual(h.calls.map(x => x.request.operation), ['identifyRead', 'identifyRead']);
  assert.equal(h.calls[0].request.binding.createdAt, undefined);
  assert.equal(h.calls[1].request.binding.createdAt, CREATED);
  assert.ok(h.calls.every(x => x.nativeOptions.pythonPath === h.pythonPath && !Object.hasOwn(x.request, 'threadId')));
  assert.deepEqual(h.resolverCalls, ['python']);
  assert.deepEqual(await fs.readFile(h.sourceFile), beforeSources);
  assert.deepEqual(await fs.readFile(h.configFile), beforeConfig);
  assert.deepEqual(await fs.readdir(h.privateRoot), names);
  assert.equal(JSON.stringify(result).includes(PIPE), false);
  assert.equal(JSON.stringify(result).includes('SYNTHETIC_PRIVATE_CANARY'), false);
});

test('the original desktop can be rebound for reading without a coordination endpoint', { skip: supported }, async t => {
  const h = await harness(t);
  const previous = { ...h.oldValue, preferredThreadId: CALLER, unlockedThreadIds: [CALLER] };
  await fs.writeFile(h.configFile, JSON.stringify(previous));
  const result = await bindCodexDesktop({ ...h.options, apply: true }, { ...h.deps, invokeNative: async (...args) => ({
    ...await h.deps.invokeNative(...args), code: 'CODEX_READ_IDENTITY_VERIFIED', coordinationAvailable: false
  }) });
  assert.deepEqual([result.written, result.coordinationAvailable, result.inputSent, result.stopRequested], [true, false, false, false]);
  assert.deepEqual(h.calls.map(call => call.request.operation), ['identifyRead', 'identifyRead']);
  const saved = JSON.parse(await fs.readFile(h.configFile, 'utf8'));
  assert.equal(saved.binding.createdAt, CREATED); assert.equal(saved.binding.appToolsPipePath, PIPE);
  assert.equal(saved.callerThreadId, previous.callerThreadId);
  assert.equal(saved.preferredThreadId, previous.preferredThreadId); assert.deepEqual(saved.unlockedThreadIds, previous.unlockedThreadIds);
  assert.equal(Object.hasOwn(saved, 'coordinationAvailable'), false);
});

test('a lifecycle-discovered creation time is pinned before either binding write', { skip: supported }, async t => {
  const h = await harness(t), before = await fs.readFile(h.configFile);
  await assert.rejects(bindCodexDesktop({ ...h.options, apply: true, expectedCreatedAt: '134000000000000999' }, h.deps), { code: 'CODEX_IDENTITY_REJECTED' });
  assert.equal(h.calls.length, 1); assert.equal(h.calls[0].request.binding.createdAt, '134000000000000999');
  assert.deepEqual(await fs.readFile(h.configFile), before);
});

test('apply atomically replaces only the Codex config and it passes the manager validator', { skip: supported }, async t => {
  const h = await harness(t);
  const beforeSources = await fs.readFile(h.sourceFile);
  const result = await bindCodexDesktop({ ...h.options, apply: true }, h.deps);
  assert.equal(result.code, 'CODEX_BINDING_SAVED');
  assert.equal(result.restartRequired, true);
  const stored = validateCodexDesktopConfig(JSON.parse(await fs.readFile(h.configFile, 'utf8')));
  assert.equal(stored.binding.pid, h.options.pid);
  assert.equal(stored.binding.createdAt, CREATED);
  assert.equal(stored.binding.appToolsPipePath, PIPE);
  assert.equal(stored.pipePath, PIPE);
  assert.equal(stored.callerThreadId, CALLER);
  assert.equal(stored.transcriptRoot, h.transcriptRoot);
  assert.equal(stored.pythonPath, h.pythonPath);
  assert.deepEqual(await fs.readFile(h.sourceFile), beforeSources);
  assert.deepEqual((await fs.readdir(h.privateRoot)).sort(), ['codex-desktop.json', 'read-sources.json']);
});

test('initial config creation uses the same strict apply path', { skip: supported }, async t => {
  const h = await harness(t);
  await fs.unlink(h.configFile);
  await bindCodexDesktop(h.options, h.deps);
  await assert.rejects(fs.stat(h.configFile), { code: 'ENOENT' });
  await bindCodexDesktop({ ...h.options, apply: true }, h.deps);
  assert.equal(validateCodexDesktopConfig(JSON.parse(await fs.readFile(h.configFile, 'utf8'))).binding.createdAt, CREATED);
});

test('missing environment never falls back to saved or guessed pipe/caller values', { skip: supported }, async t => {
  const h = await harness(t);
  for (const env of [{}, { CODEX_THREAD_ID: CALLER }, { CODEX_APP_TOOLS_PIPE_PATH: PIPE },
    { CODEX_THREAD_ID: 'latest', CODEX_APP_TOOLS_PIPE_PATH: PIPE }]) {
    await assert.rejects(bindCodexDesktop(h.options, { ...h.deps, env }), { code: 'CODEX_ENVIRONMENT_REQUIRED' });
  }
  assert.equal(h.calls.length, 0);
  assert.equal(h.resolverCalls.length, 0);
});

test('invalid/protected sources and interpreter paths fail before any native access', { skip: supported }, async t => {
  const h = await harness(t);
  for (const sources of [[], [h.sourceValue.sources[0], h.sourceValue.sources[0]],
    [{ ...h.sourceValue.sources[0], provider: 'claude' }],
    [{ ...h.sourceValue.sources[0], root: path.join(h.projectRoot, 'ClaudeCodeCLI-Isolated', '.codex', 'sessions') }]]) {
    await fs.writeFile(h.sourceFile, JSON.stringify({ version: 1, sources }));
    await assert.rejects(bindCodexDesktop(h.options, h.deps), { code: 'CODEX_SOURCE_REQUIRED' });
  }
  await fs.writeFile(h.sourceFile, JSON.stringify(h.sourceValue));
  await assert.rejects(bindCodexDesktop(h.options, { ...h.deps, resolvePythonPath: async () => 'python' }), { code: 'PROTECTED_CODEX_PATH' });
  assert.equal(h.calls.length, 0);
});

test('native identity disagreement or target change cannot save a new binding', { skip: supported }, async t => {
  const h = await harness(t);
  const before = await fs.readFile(h.configFile);
  for (const field of ['pid', 'exe', 'createdAt', 'code']) {
    let n = 0;
    const deps = { ...h.deps, invokeNative: async (...args) => {
      const result = await h.deps.invokeNative(...args); n++;
      if (field === 'pid') result.identity.pid++;
      if (field === 'exe') result.identity.exe = 'C:\\different\\Codex.exe';
      if (field === 'createdAt' && n === 2) result.identity.createdAt = '134000000000000999';
      if (field === 'code') result.code = 'PIPE_IDENTITY_MISMATCH';
      return result;
    } };
    await assert.rejects(bindCodexDesktop({ ...h.options, apply: true }, deps), { code: 'CODEX_IDENTITY_REJECTED' });
    assert.deepEqual(await fs.readFile(h.configFile), before);
    await assert.rejects(fs.stat(h.lockFile), { code: 'ENOENT' });
  }
});

test('source and old config changes during preflight reject instead of overwriting', { skip: supported }, async t => {
  const h = await harness(t);
  for (const file of [h.sourceFile, h.configFile]) {
    const before = await fs.readFile(file);
    const originalConfig = await fs.readFile(h.configFile);
    let changed = false;
    await assert.rejects(bindCodexDesktop({ ...h.options, apply: true }, { ...h.deps, invokeNative: async (...args) => {
      const result = await h.deps.invokeNative(...args);
      if (!changed) { changed = true; await fs.appendFile(file, '\n'); }
      return result;
    } }), { code: 'CONFIG_CHANGED' });
    assert.deepEqual(await fs.readFile(file), Buffer.concat([before, Buffer.from('\n')]));
    if (file !== h.configFile) assert.deepEqual(await fs.readFile(h.configFile), originalConfig);
    await fs.writeFile(file, before);
  }
});

test('concurrent apply holds an exclusive lock before any native preflight', { skip: supported }, async t => {
  const h = await harness(t);
  let entered, release;
  const arrived = new Promise(resolve => { entered = resolve; });
  const held = new Promise(resolve => { release = resolve; });
  let count = 0;
  const first = bindCodexDesktop({ ...h.options, apply: true }, { ...h.deps, invokeNative: async (...args) => {
    if (count++ === 0) { entered(); await held; }
    return h.deps.invokeNative(...args);
  } });
  await arrived;
  let nativeCalled = false;
  try {
    await assert.rejects(bindCodexDesktop({ ...h.options, apply: true }, { ...h.deps, invokeNative: async () => { nativeCalled = true; } }), { code: 'CONFIG_LOCKED' });
  } finally { release(); }
  assert.equal((await first).ok, true);
  assert.equal(nativeCalled, false);
  await assert.rejects(fs.stat(h.lockFile), { code: 'ENOENT' });
});

test('existing or replaced transaction locks are never stolen or removed', { skip: supported }, async t => {
  const h = await harness(t);
  const otherLock = '{"owner":"other","pid":999}\n';
  await fs.writeFile(h.lockFile, otherLock);
  await assert.rejects(bindCodexDesktop({ ...h.options, apply: true }, h.deps), { code: 'CONFIG_LOCKED' });
  assert.equal(await fs.readFile(h.lockFile, 'utf8'), otherLock);
  assert.equal(h.calls.length, 0);
  await fs.unlink(h.lockFile);
  const oldConfig = await fs.readFile(h.configFile);
  await assert.rejects(bindCodexDesktop({ ...h.options, apply: true }, { ...h.deps, invokeNative: async (...args) => {
    const result = await h.deps.invokeNative(...args);
    await fs.writeFile(h.lockFile, otherLock);
    return result;
  } }), { code: 'CONFIG_LOCK_CHANGED' });
  assert.equal(await fs.readFile(h.lockFile, 'utf8'), otherLock);
  assert.deepEqual(await fs.readFile(h.configFile), oldConfig);
});

test('rename failure preserves prior config and cleans only owned temporary/lock files', { skip: supported }, async t => {
  const h = await harness(t);
  const before = await fs.readFile(h.configFile);
  await assert.rejects(bindCodexDesktop({ ...h.options, apply: true }, { ...h.deps,
    rename: async () => { throw Object.assign(new Error('synthetic write failure'), { code: 'EIO' }); }
  }), { code: 'EIO' });
  assert.deepEqual(await fs.readFile(h.configFile), before);
  assert.deepEqual((await fs.readdir(h.privateRoot)).sort(), ['codex-desktop.json', 'read-sources.json']);
});

test('oversized JSON and hardlink/symlink configs fail before native access', { skip: supported }, async t => {
  const h = await harness(t);
  const original = await fs.readFile(h.configFile);
  await fs.writeFile(h.configFile, ' '.repeat(32769));
  await assert.rejects(bindCodexDesktop(h.options, h.deps), { code: 'PRIVATE_CONFIG_TOO_LARGE' });
  await fs.writeFile(h.configFile, original);
  const other = path.join(h.projectRoot, 'synthetic-private-config.json');
  await fs.writeFile(other, original);
  await fs.unlink(h.configFile);
  await fs.link(other, h.configFile);
  await assert.rejects(bindCodexDesktop(h.options, h.deps), { code: 'PRIVATE_CONFIG_PATH' });
  await fs.unlink(h.configFile);
  await fs.symlink(other, h.configFile, 'file');
  await assert.rejects(bindCodexDesktop(h.options, h.deps), { code: 'PRIVATE_CONFIG_PATH' });
  assert.equal(h.calls.length, 0);
});
