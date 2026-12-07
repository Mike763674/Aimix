'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { CodexReconnectManager } = require('../bridge/codex-reconnect.cjs');

const exe = 'D:\\Apps\\Codex\\Codex.exe', pythonPath = 'D:\\Python\\python.exe';
const firstPipe = '\\\\.\\pipe\\codex-app-tools-11111111-1111-4111-8111-111111111111';
const secondPipe = '\\\\.\\pipe\\codex-app-tools-22222222-2222-4222-8222-222222222222';
const callerThreadId = '33333333-3333-4333-8333-333333333333';
const oldConfig = { version: 1, enabled: true, callerThreadId, pipePath: firstPipe, transcriptRoot: 'D:\\Fixture\\.codex\\sessions', pythonPath,
  binding: { pid: 111, executable: exe, createdAt: '134000000000000111', appToolsPipePath: firstPipe } };
const newIdentity = { pid: 222, exe, createdAt: '134000000000000222' };
const entry = { id: '44444444-4444-4444-8444-444444444444', cwd: 'D:\\Fixture\\project', title: 'Existing task' };

function harness({ selected = { source: { executable: exe, pythonPath }, identity: newIdentity }, pipes = [secondPipe], mismatch = false, configuredExecutable = exe } = {}) {
  const calls = [], records = [{ value: { threadId: entry.id, cwd: entry.cwd, bindingId: 'old-binding', pending: { requestId: 'unknown-before-restart' } } }];
  let config = structuredClone(oldConfig);
  config.binding.executable = configuredExecutable;
  const targetIdentity = selected?.identity || newIdentity;
  const old = { config, bindingId: 'old-binding', available: true, sessions: new Map(), errorCode: null,
    verify: async () => calls.push('verify-current'), catalog: async () => {}, restoreSelectedSessions: async () => {},
    close: async () => calls.push('close-old-manager') };
  let current = old;
  const reconnect = new CodexReconnectManager({ projectRoot: process.cwd(), minimumRefreshMs: 0,
    lifecycleManager: { connectionIdentity: async id => { assert.equal(id, 'codex-desktop'); calls.push('identity'); return selected; } },
    getManager: () => current, setManager: value => { current = value; },
    discover: async identity => { assert.deepEqual(identity, targetIdentity); calls.push('discover'); return { identity: { ...identity }, pipePaths: pipes }; },
    bind: async (options, dependencies) => {
      calls.push('bind'); assert.equal(options.expectedCreatedAt, targetIdentity.createdAt); assert.equal(options.apply, true);
      assert.equal(options.pid, targetIdentity.pid); assert.equal(options.executable, targetIdentity.exe);
      assert.equal(dependencies.env.CODEX_APP_TOOLS_PIPE_PATH, secondPipe); assert.equal(dependencies.env.CODEX_THREAD_ID, callerThreadId);
      config = { ...oldConfig, pipePath: secondPipe, binding: { pid: targetIdentity.pid, executable: targetIdentity.exe,
        createdAt: mismatch ? '134000000000000999' : targetIdentity.createdAt, appToolsPipePath: secondPipe } };
      return { ok: true, written: true, inputSent: false, stopRequested: false };
    }, loadConfig: async () => config,
    createManager: options => ({ config: options.config, bindingId: 'new-binding', sessions: new Map(), available: true,
      initialize: async () => calls.push('initialize-new-manager'), operationStore: { list: async () => records },
      confirmThreadMetadata: async (id, cwd, stored) => { assert.equal(id, entry.id); assert.equal(cwd, entry.cwd); assert.equal(stored, true); calls.push('verify-existing-thread'); return entry; },
      selectEntry: async value => { assert.equal(value, entry); calls.push('restore-existing-thread'); },
      verify: async () => calls.push('verify-new'), close: async () => calls.push('close-new-manager') }) });
  return { reconnect, calls, old, current: () => current };
}

test('a healthy original Codex process and pipe are retained without discovering or rebinding', async () => {
  const env = harness({ selected: { source: { executable: exe, pythonPath }, identity: { pid: 111, exe, createdAt: oldConfig.binding.createdAt } } });
  await env.reconnect.refresh();
  assert.deepEqual(env.calls, ['identity', 'verify-current']); assert.equal(env.current(), env.old);
  assert.equal(env.reconnect.info().state, 'ready');
});

test('the same verified desktop can resume after a transient absent process observation', async () => {
  const env = harness({ selected: { source: { executable: exe, pythonPath }, identity: { pid: 111, exe, createdAt: oldConfig.binding.createdAt } } });
  env.old.desktopRunning = false;
  env.old.available = false;
  env.old.catalog = async () => { env.old.available = env.old.desktopRunning === true; };
  await env.reconnect.refresh();
  assert.equal(env.reconnect.info().state, 'ready');
  assert.deepEqual(env.calls, ['identity', 'verify-current']);
});

test('one newly identified GUI and its unique pipe replace only the manager and restore selected operation state', async () => {
  const env = harness(); await env.reconnect.refresh();
  assert.equal(env.reconnect.info().state, 'ready');
  assert.deepEqual(env.calls, ['identity', 'discover', 'bind', 'close-old-manager', 'initialize-new-manager', 'verify-existing-thread', 'restore-existing-thread']);
  assert.equal(env.current().config.callerThreadId, callerThreadId);
  assert.equal(env.current().config.binding.pid, newIdentity.pid);
});

test('closing while Codex binding waits for the source transaction leaves the original manager and config untouched', async () => {
  const env = harness(); let release, entered;
  const queued = new Promise(resolve => { entered = resolve; }), wait = new Promise(resolve => { release = resolve; });
  env.reconnect.coordinateBinding = async task => { entered(); await wait; return task(); };
  const refreshing = env.reconnect.refresh(); await queued;
  const closing = env.reconnect.close(); release(); await Promise.all([refreshing, closing]);
  assert.deepEqual(env.calls, ['identity', 'discover']); assert.equal(env.current(), env.old);
  assert.equal(env.current().config.binding.pid, oldConfig.binding.pid);
});

test('missing, ambiguous, foreign GUI or changed saved identity cannot enable a replacement manager', async () => {
  for (const options of [{ selected: null }, { pipes: [] }, { pipes: [firstPipe, secondPipe] },
    { selected: { source: { executable: exe, pythonPath }, identity: { ...newIdentity, exe: 'D:\\Other\\Codex.exe' } } }, { mismatch: true }]) {
    const env = harness(options); await env.reconnect.refresh();
    assert.equal(env.current(), env.old); assert.equal(env.calls.includes('close-old-manager'), false);
    assert.notEqual(env.reconnect.info().state, 'ready');
  }
});

const oldStoreExecutable = 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1021.3705.0_x64__2p2nqsd0c76g0\\app\\ChatGPT.exe';
const newStoreExecutable = 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1023.6621.0_x64__2p2nqsd0c76g0\\app\\ChatGPT.exe';
const registeredInstallation = { packageFamilyName: 'OpenAI.Codex_2p2nqsd0c76g0',
  packageFullName: 'OpenAI.Codex_26.1023.6621.0_x64__2p2nqsd0c76g0', executable: newStoreExecutable, registered: true };

test('a registered upgrade of the same Store package reconnects to its new path and retains the caller and selections', async () => {
  const selected = { source: { executable: newStoreExecutable, pythonPath },
    identity: { ...newIdentity, exe: newStoreExecutable }, installation: registeredInstallation };
  const env = harness({ selected, configuredExecutable: oldStoreExecutable });
  await env.reconnect.refresh();
  assert.equal(env.reconnect.info().state, 'ready');
  assert.equal(env.current().config.binding.executable, newStoreExecutable);
  assert.equal(env.current().config.callerThreadId, callerThreadId);
  assert.deepEqual(env.calls, ['identity', 'discover', 'bind', 'close-old-manager', 'initialize-new-manager', 'verify-existing-thread', 'restore-existing-thread']);
});

test('a changed executable needs matching current-user package registration before pipe discovery or rebinding', async () => {
  for (const installation of [undefined, { ...registeredInstallation, registered: false },
    { ...registeredInstallation, executable: oldStoreExecutable },
    { ...registeredInstallation, packageFamilyName: 'OpenAI.Codex_untrusted' },
    { ...registeredInstallation, packageFullName: 'OpenAI.Codex_26.1023.6621.0_arm64__2p2nqsd0c76g0' }]) {
    const selected = { source: { executable: newStoreExecutable, pythonPath },
      identity: { ...newIdentity, exe: newStoreExecutable }, installation };
    const env = harness({ selected, configuredExecutable: oldStoreExecutable });
    await env.reconnect.refresh();
    assert.equal(env.reconnect.info().errorCode, 'CODEX_RECONNECT_TARGET_MISMATCH');
    assert.deepEqual(env.calls, ['identity']);
    assert.equal(env.current(), env.old);
  }
});

test('native discovery checks the app pipe owner and accepts an absent coordination pipe for reads only', { skip: process.platform !== 'win32' }, () => {
  const script = String.raw`
import ctypes, importlib.util, sys
spec = importlib.util.spec_from_file_location('discovery', sys.argv[1]); module = importlib.util.module_from_spec(spec); spec.loader.exec_module(module)
bridge = module.bridge
request = {'pid':222,'executable':'D:\\Apps\\Codex\\Codex.exe','createdAt':'134000000000000222'}
names = ['codex-app-tools-11111111-1111-4111-8111-111111111111','codex-app-tools-22222222-2222-4222-8222-222222222222','unrelated-service']
class Win:
    def __init__(self, ipc=222): self.ipc=ipc; self.closed=[]
    def open_process(self, pid): assert pid==222; return ('process',pid)
    def identity(self, handle): return {'exe':request['executable'],'createdAt':request['createdAt']}
    def open_pipe(self, name):
        if name == bridge.COORDINATION_PIPE and self.ipc is None:
            raise bridge.PipeNotFound('PIPE_UNAVAILABLE','absent')
        return ('pipe',name)
    def pipe_server_pid(self, handle):
        if handle[1] == bridge.COORDINATION_PIPE: return self.ipc
        return 222 if '22222222-' in handle[1] else 999
    def close(self, handle): self.closed.append(handle)
    def transfer(self, *args): raise AssertionError('protocol frame sent during discovery')
result = module.run_discovery(request, Win(), names)
assert result['ok'] is True and result['pipePaths'] == [bridge.APP_TOOLS_PREFIX+'22222222-2222-4222-8222-222222222222']
assert module.run_discovery(request, Win(999), names)['pipePaths'] == []
assert module.run_discovery(request, Win(None), names)['pipePaths'] == result['pipePaths']
binding = dict(request, appToolsPipePath=result['pipePaths'][0])
read = bridge.run_request({'operation':'identifyRead','binding':binding}, Win(None))
assert read['code'] == 'CODEX_READ_IDENTITY_VERIFIED' and read['coordinationAvailable'] is False
assert bridge.run_request({'operation':'identify','binding':binding}, Win(None))['ok'] is False
assert bridge.run_request({'operation':'probe','binding':binding,'threadId':'11111111-1111-4111-8111-111111111111'}, Win(None))['ok'] is False
class Denied(Win):
    def open_pipe(self, name):
        if name == bridge.COORDINATION_PIPE: raise bridge.PipeError('PIPE_UNAVAILABLE','access denied')
        return super().open_pipe(name)
assert module.run_discovery(request, Denied(), names)['pipePaths'] == []
class MissingEndpointApi:
    def __init__(self, error): self.error = error
    def CreateFileW(self, *args):
        ctypes.set_last_error(self.error)
        return ctypes.c_void_p(-1).value
for error, expected in [(2, bridge.PipeNotFound), (5, bridge.PipeError), (231, bridge.PipeError)]:
    win = bridge.Win32.__new__(bridge.Win32)
    win.api = MissingEndpointApi(error)
    try: win.open_pipe(bridge.COORDINATION_PIPE)
    except bridge.PipeError as failure: assert type(failure) is expected
    else: raise AssertionError('unexpected handle')
assert module.run_discovery(request, Win(), ['x']*4097)['code'] == 'PIPE_DISCOVERY_LIMIT'
assert module.run_discovery(dict(request, command='forbidden'), Win(), names)['code'] == 'INVALID_REQUEST'
print('bounded metadata-only discovery verified')
`;
  const result = spawnSync((process.env.AIMIX_TEST_PYTHON || require('node:path').join(require('node:os').homedir(), 'miniconda3', 'python.exe')), ['-I', '-B', '-c', script,
    path.join(__dirname, '../bridge/native/codex_pipe_discovery.py')], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
  assert.equal(result.status, 0, result.stderr);
});

test('an exited original desktop marks the retained manager closed without discarding its selections or rebinding', async () => {
  const env = harness({ selected: null });
  let stopped = 0; env.old.markDesktopStopped = () => { stopped++; };
  await env.reconnect.refresh();
  assert.equal(stopped, 1); assert.equal(env.current(), env.old);
  assert.deepEqual(env.calls, ['identity']); assert.equal(env.reconnect.info().state, 'waiting');
});

const turn = () => new Promise(resolve => setImmediate(resolve));

test('settled() holds requests from closing the old manager until the replacement is installed', async () => {
  const env = harness();
  assert.equal(env.reconnect.swap, null); await env.reconnect.settled();
  let release; const held = new Promise(resolve => { release = resolve; });
  const original = env.reconnect.createManager;
  env.reconnect.createManager = options => {
    const manager = original(options), initialize = manager.initialize;
    manager.initialize = async () => { await held; return initialize(); };
    return manager;
  };
  const refreshing = env.reconnect.refresh();
  while (!env.calls.includes('close-old-manager')) await turn();
  let settled = false;
  const waiting = env.reconnect.settled().then(() => { settled = true; });
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(settled, false, 'a request is not let through to the closed manager');
  assert.equal(env.current(), env.old);
  release(); await refreshing; await waiting;
  assert.equal(settled, true); assert.notEqual(env.current(), env.old);
  assert.equal(env.current().config.binding.pid, newIdentity.pid, 'released only after the replacement was installed');
  assert.equal(env.reconnect.swap, null);
});

test('a stuck swap delays a request only up to the bound, and a failed swap still releases its waiters', async () => {
  const env = harness();
  let release; const held = new Promise(resolve => { release = resolve; });
  const original = env.reconnect.createManager;
  env.reconnect.createManager = options => {
    const manager = original(options);
    manager.initialize = async () => { await held; throw Object.assign(new Error('catalog'), { code: 'CODEX_CATALOG_UNAVAILABLE' }); };
    manager.available = false;
    return manager;
  };
  const refreshing = env.reconnect.refresh();
  while (!env.calls.includes('close-old-manager')) await turn();
  const started = Date.now();
  await env.reconnect.settled(40);
  assert.ok(Date.now() - started >= 35, 'waited for the bound');
  assert.ok(env.reconnect.swap, 'the swap is still in progress');
  let released = false;
  const waiting = env.reconnect.settled(60000).then(() => { released = true; });
  release(); await refreshing; await waiting;
  assert.equal(released, true); assert.equal(env.reconnect.swap, null);
  assert.equal(env.reconnect.info().state, 'blocked');
});

test('a replacement that fails to initialize is installed as unavailable instead of leaving the closed manager in service', async () => {
  const env = harness();
  const original = env.reconnect.createManager;
  env.reconnect.createManager = options => {
    const manager = original(options);
    manager.initialize = async () => { env.calls.push('initialize-new-manager'); throw Object.assign(new Error('catalog'), { code: 'CODEX_CATALOG_UNAVAILABLE' }); };
    manager.available = false;
    return manager;
  };
  await env.reconnect.refresh();
  assert.ok(env.calls.includes('close-old-manager'));
  assert.notEqual(env.current(), env.old, 'the closed manager is not served again');
  assert.equal(env.current().config.binding.pid, newIdentity.pid);
  assert.equal(env.calls.includes('close-new-manager'), false);
  assert.equal(env.reconnect.info().state, 'blocked'); assert.equal(env.reconnect.info().errorCode, 'CODEX_CATALOG_UNAVAILABLE');
});
