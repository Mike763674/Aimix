'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { EventEmitter } = require('node:events');
const { spawnSync } = require('node:child_process');
const { ClaudePresetManager } = require('../bridge/claude-preset-manager.cjs');
const { createBridgeServer } = require('../bridge/server.cjs');
const { windowProfileId } = require('../bridge/claude-profile.cjs');

const preset = { profileId: 'pal-cli-lab', label: 'Claude Pal', executable: 'D:\\ClaudeCodeCLI-AccountX\\bin\\claude.exe',
  configDir: 'D:\\ClaudeCodeCLI-AccountX\\config', pythonPath: 'D:\\FixturePython\\python.exe', defaultPath: 'D:\\Desktop\\', cliOnly: true, autoBind: true };
const candidate = { profileId: preset.profileId, phase: 'read-only', pid: 222, createdAt: '134000000000000222', executable: preset.executable,
  configDir: preset.configDir, sessionId: '00000000-0000-4000-8000-000000000222',
  sessionFile: preset.configDir + '\\projects\\fixture\\00000000-0000-4000-8000-000000000222.jsonl', approvedConsolePids: [222, 333], cwd: 'D:\\Desktop\\fixture', executionStatus: 'idle' };
const binding = Object.fromEntries(['profileId', 'phase', 'pid', 'createdAt', 'executable', 'configDir', 'sessionFile', 'sessionId'].map(key => [key, candidate[key]]));
const otherBinding = { ...binding, pid: 111, createdAt: '134000000000000111', sessionId: '00000000-0000-4000-8000-000000000111',
  sessionFile: preset.configDir + '\\projects\\other\\00000000-0000-4000-8000-000000000111.jsonl' };
otherBinding.profileId = windowProfileId(otherBinding);

class Session extends EventEmitter {
  constructor(id, healthy = false) { super(); this.id = id; this.healthy = healthy; this.initializations = 0; this.closures = 0; }
  info() { return { id: this.id, kind: 'real', provider: 'claude', label: this.id, status: this.healthy ? 'read-only' : 'error',
    source: 'explicit-local-transcript', capabilities: { read: this.healthy, write: this.healthy, stop: false }, control: { kind: 'claude-console', mode: 'direct', state: 'ready' } }; }
  async initialize() { this.initializations++; this.healthy = true; return this.info(); }
  async close() { this.closures++; this.healthy = false; }
  async pump() {}
  readEvents() { return { events: [], cursor: 0, ...this.info() }; }
}

function harness(projectRoot, options = {}) {
  const sessions = options.sessions || new Map(), controls = options.controls || new Map(), made = [];
  let discovery = { state: 'waiting' }, reads = [], savedControls = [], discoverCalls = 0, binds = 0;
  const dependencies = { discover: async selected => { discoverCalls++; assert.equal(selected.profileId, preset.profileId); return options.discover ? options.discover() : discovery; },
    bind: async request => {
      binds++; assert.equal(request.apply, true); assert.equal(request.expectedCreatedAt, candidate.createdAt);
      assert.equal(request.pythonPath, preset.pythonPath);
      if (options.bind) await options.bind(request);
      reads = [{ id: preset.profileId, provider: 'claude', mode: 'read-only', pythonPath: preset.pythonPath, binding: { ...binding } }];
      savedControls = [{ id: preset.profileId, mode: 'console-input', binding: { ...binding }, approvedConsolePids: [222, 333] }];
      if (options.mismatch) reads[0].binding.createdAt = '134000000000000999';
      return { ok: true, profileId: preset.profileId, written: true, inputSent: false };
    }, loadSources: async () => reads, loadControls: async () => savedControls };
  const create = selected => { assert.deepEqual(selected, binding); const session = new Session(selected.profileId); made.push(session); return session; };
  const manager = new ClaudePresetManager({ projectRoot, presets: [preset], sessions, controls, createSession: create,
    minimumRefreshMs: 0, ...dependencies });
  return { manager, dependencies, create, sessions, controls, made, setDiscovery: value => { discovery = value; },
    counters: () => ({ discovers: discoverCalls, binds }) };
}

async function temporary(t) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'aimix-preset-manager-')));
  t.after(async () => {
    const relative = path.relative(await fs.realpath(os.tmpdir()), root);
    assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative));
    assert.match(path.basename(root), /^aimix-preset-manager-/); await fs.rm(root, { recursive: true, force: true });
  });
  return root;
}

test('offline and ambiguous presets expose configured CLI status with every operation disabled', async t => {
  const env = harness(await temporary(t));
  await env.manager.refresh();
  const waiting = env.manager.profile(preset.profileId);
  assert.equal(waiting.label, 'Claude Pal');
  assert.equal(preset.label, 'Claude Pal', 'the original account configuration is not rewritten');
  assert.equal(waiting.status, 'unbound'); assert.deepEqual(waiting.preset, { configured: true, cliOnly: true, state: 'waiting' });
  assert.equal(Object.values(waiting.capabilities).some(Boolean), false);
  assert.equal(JSON.stringify(waiting).includes(preset.configDir), false);
  assert.throws(() => env.manager.assertAvailable(preset.profileId), { code: 'CLAUDE_PRESET_WAITING' });
  env.setDiscovery({ state: 'ambiguous', errorCode: 'CLAUDE_PRESET_MULTIPLE_INSTANCES' }); await env.manager.refresh();
  assert.equal(env.manager.profile(preset.profileId).preset.state, 'ambiguous');
  assert.equal(env.counters().binds, 0); assert.equal(env.made.length, 0);
});

test('a unique running CLI activates once after fresh binding checks and leaves the existing Pal instance untouched', async t => {
  const pal = new Session(otherBinding.profileId, true), sessions = new Map([[otherBinding.profileId, pal]]);
  const env = harness(await temporary(t), { sessions });
  env.setDiscovery({ state: 'ready', candidate }); await env.manager.refresh();
  assert.equal(env.manager.profile(preset.profileId).preset.state, 'ready');
  assert.equal(env.manager.profile(preset.profileId).capabilities.write, true);
  assert.equal(env.made[0].initializations, 1); assert.equal(pal.closures, 0); assert.equal(pal.initializations, 0);
  await env.manager.refresh(); await env.manager.refresh({ force: true });
  assert.deepEqual(env.counters(), { discovers: 1, binds: 1 });
  assert.equal(env.sessions.get(otherBinding.profileId), pal);
  await env.manager.close(); await env.made[0].close();
});

test('candidate/account or saved binding mismatch fails closed without creating a controller', async t => {
  const root = await temporary(t), wrong = harness(root);
  wrong.setDiscovery({ state: 'ready', candidate: { ...candidate, executable: 'D:\\Other\\claude.exe' } });
  await wrong.manager.refresh(); assert.equal(wrong.manager.profile(preset.profileId).preset.state, 'blocked'); assert.equal(wrong.counters().binds, 0);
  const changed = harness(root, { mismatch: true }); changed.setDiscovery({ state: 'ready', candidate }); await changed.manager.refresh();
  assert.equal(changed.manager.profile(preset.profileId).errorCode, 'CLAUDE_PRESET_BINDING_CHANGED'); assert.equal(changed.made.length, 0);
});

test('a source fault in the same process generation cannot be bypassed by automatic rediscovery', async t => {
  const previous = new Session(preset.profileId, false);
  previous.binding = { ...binding }; previous.errorCode = 'READ_SOURCE_REPLACED';
  const env = harness(await temporary(t), { sessions: new Map([[preset.profileId, previous]]) });
  env.setDiscovery({ state: 'ready', candidate }); await env.manager.refresh();
  assert.equal(env.manager.profile(preset.profileId).errorCode, 'CLAUDE_PRESET_SOURCE_REVIEW_REQUIRED');
  assert.equal(env.manager.profile(preset.profileId).preset.state, 'blocked');
  assert.equal(env.counters().binds, 0); assert.equal(previous.closures, 0); assert.equal(env.made.length, 0);
});

test('concurrent refreshes share one activation and shutdown prevents late controller creation', async t => {
  let entered, release;
  const started = new Promise(resolve => { entered = resolve; }), held = new Promise(resolve => { release = resolve; });
  const env = harness(await temporary(t), { bind: async () => { entered(); await held; } });
  env.setDiscovery({ state: 'ready', candidate });
  const first = env.manager.refresh(), second = env.manager.refresh(); assert.equal(first, second);
  await started; const closing = env.manager.close(); release(); await first; await closing;
  assert.deepEqual(env.counters(), { discovers: 1, binds: 1 }); assert.equal(env.made.length, 0);
});

test('bootstrap refresh activates a configured CLI without changing an unrelated healthy profile', async t => {
  const root = await temporary(t), dependency = harness(root), palBinding = otherBinding;
  let manager;
  const pal = new Session(otherBinding.profileId);
  const app = createBridgeServer({ projectRoot: root, directory: path.join(root, '.aimix-lab', 'run'), claudePresets: [preset],
    readSources: [{ id: otherBinding.profileId, provider: 'claude', mode: 'read-only', binding: palBinding }],
    controlSources: [{ id: otherBinding.profileId, mode: 'console-input', binding: palBinding, approvedConsolePids: [111] }],
    createControlSession: selected => selected.profileId === otherBinding.profileId ? pal : dependency.create(selected),
    createPresetManager: options => (manager = new ClaudePresetManager({ ...options, ...dependency.dependencies, minimumRefreshMs: 0 })) });
  try {
    const origin = await app.listen(0);
    const first = await fetch(origin + '/api/bootstrap').then(r => r.json());
    assert.equal(first.profiles.find(item => item.id === preset.profileId).preset.state, 'waiting');
    assert.equal((await fetch(origin + '/api/profiles/pal-cli-lab/events')).status, 409);
    dependency.setDiscovery({ state: 'ready', candidate });
    const next = await fetch(origin + '/api/bootstrap').then(r => r.json());
    assert.equal(next.profiles.filter(item => item.id === preset.profileId).length, 1);
    assert.equal(next.profiles.find(item => item.id === preset.profileId).preset.state, 'ready');
    assert.equal(pal.initializations, 1); assert.equal(pal.closures, 0);
    assert.equal(manager.isActive(preset.profileId), true);
  } finally { await app.close(); }
});

test('native member observation opens no input handle, sends no keys and rejects a changing console', { skip: process.platform !== 'win32' }, () => {
  const script = String.raw`
import importlib.util, os, sys
spec = importlib.util.spec_from_file_location('bridge', sys.argv[1]); bridge = importlib.util.module_from_spec(spec); spec.loader.exec_module(bridge)
EXE = 'C:\\fixture\\claude.exe'
calls = []
class Api:
    def FreeConsole(self): calls.append('detach-helper')
    def AttachConsole(self, pid): calls.append(('attach', pid)); return True
    def CloseHandle(self, handle): calls.append(('close', handle))
class Win:
    api = Api()
    def open_process(self, pid): return 1
    def identity(self, handle): return {'exe': EXE, 'createdAt': '134000000000000222'}
    def console_pids(self): return [222, 333, os.getpid()]
    def open_console_input(self): raise AssertionError('input handle opened')
    def open_console_output(self): raise AssertionError('screen opened')
bridge.Win32 = Win
request = {'operation':'members','pid':222,'expectedExe':EXE,'expectedCreatedAt':'134000000000000222'}
result = bridge.execute(request)
assert result['code'] == 'MEMBERS_OBSERVED' and result['consolePids'] == [222,333] and result['acknowledged'] is False
for key in ('text','submit','approvedConsolePids'):
    try: bridge.execute(dict(request, **{key: None}))
    except bridge.BridgeError as error: assert error.code == 'INVALID_MEMBERS_REQUEST'
    else: raise AssertionError('input fields accepted')
class Changing(Win):
    count = 0
    def console_pids(self):
        self.count += 1
        return [222,333] if self.count == 1 else [222,444]
bridge.Win32 = Changing
try: bridge.execute(request)
except bridge.BridgeError as error: assert error.code == 'CONSOLE_MEMBERS_CHANGED'
else: raise AssertionError('unstable members accepted')
print('read-only membership verified')
`;
  const result = spawnSync((process.env.AIMIX_TEST_PYTHON || require('node:path').join(require('node:os').homedir(), 'miniconda3', 'python.exe')), ['-I', '-B', '-c', script,
    path.join(__dirname, '../bridge/native/console_bridge.py')], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
  assert.equal(result.status, 0, result.stderr);
});
