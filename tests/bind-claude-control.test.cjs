'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { bindClaudeControl, parseArguments } = require('../tools/bind-claude-control.cjs');
const { bindPalControl } = require('../tools/bind-pal-control.cjs');
const { windowProfileId } = require('../bridge/claude-profile.cjs');

const PAL_SESSION = '00000000-0000-4000-8000-000000000123';
const SECOND_SESSION = '00000000-0000-4000-8000-000000000456';
const PAL = { profileId: 'pal-cli-lab', phase: 'read-only', pid: 1234, createdAt: '134000000000000123',
  executable: 'D:\\SyntheticPal\\bin\\claude.exe', configDir: 'D:\\SyntheticPal\\config',
  sessionFile: 'D:\\SyntheticPal\\config\\projects\\fixture\\' + PAL_SESSION + '.jsonl', sessionId: PAL_SESSION };
const SECOND = { profileId: 'pal-cli-lab', phase: 'read-only', pid: 5678, createdAt: '134000000000000456',
  executable: 'D:\\SyntheticPal\\bin\\claude.exe', configDir: 'D:\\SyntheticPal\\config',
  sessionFile: 'D:\\SyntheticPal\\config\\projects\\fixture\\' + SECOND_SESSION + '.jsonl', sessionId: SECOND_SESSION };
SECOND.profileId = windowProfileId(SECOND);
const READ_PAL = { id: 'pal-cli-lab', provider: 'claude', mode: 'read-only', binding: PAL };
const CONTROL_PAL = { id: 'pal-cli-lab', mode: 'console-input', binding: PAL, approvedConsolePids: [1234, 4321] };
const CODEX = { id: 'codex-local', provider: 'codex', mode: 'read-only', root: 'D:\\Codex\\sessions',
  file: 'D:\\Codex\\sessions\\fixture.jsonl', expectedSessionId: 'codex-fixture', expectedWorkspace: 'D:\\Fixture' };

async function harness(t, selected = SECOND) {
  const root = path.join(__dirname, '.tmp');
  await fs.mkdir(root, { recursive: true });
  const project = await fs.mkdtemp(path.join(root, 'bind-claude-'));
  t.after(async () => {
    const resolved = await fs.realpath(project);
    const relative = path.relative(await fs.realpath(root), resolved);
    assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative));
    await fs.rm(resolved, { recursive: true, force: true });
  });
  const privateRoot = path.join(project, '.aimix-local');
  await fs.mkdir(privateRoot);
  const file = path.join(privateRoot, 'read-sources.json');
  const control = path.join(privateRoot, 'control-sources.json');
  await fs.writeFile(file, JSON.stringify({ version: 1, sources: [CODEX, READ_PAL] }));
  await fs.writeFile(control, JSON.stringify({ version: 1, sources: [CONTROL_PAL] }));
  const options = { projectRoot: project, profileId: selected.profileId, pid: selected.pid,
    executable: selected.executable, configDir: selected.configDir, sessionFile: selected.sessionFile,
    approvedConsolePids: [selected.pid, 8765] };
  const calls = [];
  let registryReads = 0;
  const deps = {
    validateDraft: async (value, options) => ({ profileId: options.profileId, phase: 'identity-pending', ...value }),
    readRegistry: async () => { registryReads++; return { pid: selected.pid, sessionId: selected.sessionId, status: 'idle' }; },
    invokeNative: async request => { calls.push(request); return { ok: true,
      code: request.operation === 'identify' ? 'IDENTIFY_OK' : 'PROBE_OK', pid: selected.pid,
      identity: { exe: selected.executable, createdAt: selected.createdAt },
      ...(request.operation === 'probe' ? { consolePids: options.approvedConsolePids } : {}) }; }
  };
  return { project, privateRoot, file, control, options, calls, deps, registryReads: () => registryReads };
}

function args(overrides = []) {
  return ['--profile', SECOND.profileId, '--pid', '5678', '--exe', SECOND.executable,
    '--config-dir', SECOND.configDir, '--session-file', SECOND.sessionFile, '--console-pids', '5678,8765', ...overrides];
}

test('a second same-account window saves a distinct immutable binding without replacing the existing console', async t => {
  const selected = { ...SECOND, pid: 9012, createdAt: '134000000000000901', sessionId: '00000000-0000-4000-8000-000000000901' };
  selected.sessionFile = selected.configDir + '\\projects\\second\\' + selected.sessionId + '.jsonl';
  selected.profileId = windowProfileId(selected);
  const env = await harness(t, selected);
  const originalRead = { id: SECOND.profileId, mode: 'read-only', provider: 'claude', binding: SECOND };
  const originalControl = { id: SECOND.profileId, mode: 'console-input', binding: SECOND, approvedConsolePids: [SECOND.pid, 6789] };
  await fs.writeFile(env.file, JSON.stringify({ version: 1, sources: [CODEX, READ_PAL, originalRead] }));
  await fs.writeFile(env.control, JSON.stringify({ version: 1, sources: [CONTROL_PAL, originalControl] }));
  const result = await bindClaudeControl({ ...env.options, apply: true }, env.deps);
  assert.equal(result.written, true); assert.equal(result.inputSent, false);
  const reads = JSON.parse(await fs.readFile(env.file, 'utf8')).sources;
  const controls = JSON.parse(await fs.readFile(env.control, 'utf8')).sources;
  assert.equal(reads.length, 4); assert.equal(controls.length, 3);
  assert.deepEqual(reads.find(value => value.id === SECOND.profileId), originalRead);
  assert.deepEqual(controls.find(value => value.id === SECOND.profileId), originalControl);
  assert.deepEqual(reads.find(value => value.id === selected.profileId).binding, selected);
  assert.ok(env.calls.every(value => ['identify', 'probe'].includes(value.operation)));
});

test('a dynamic binding ID cannot choose another process than its server-derived identity', async t => {
  const selected = { ...SECOND, profileId: windowProfileId(SECOND) };
  const env = await harness(t, selected), before = await fs.readFile(env.file);
  env.options.profileId = 'pal-cli-lab--' + 'f'.repeat(24);
  await assert.rejects(bindClaudeControl({ ...env.options, apply: true }, env.deps), { code: 'CLAUDE_WINDOW_ID_MISMATCH' });
  assert.deepEqual(await fs.readFile(env.file), before);
});

test('CLI requires an explicit profile and complete process identity without automatic selection', () => {
  const parsed = parseArguments(args());
  assert.equal(parsed.profileId, SECOND.profileId);
  assert.equal(parsed.executable, SECOND.executable);
  assert.deepEqual(parsed.approvedConsolePids, [5678, 8765]);
  assert.equal(parsed.apply, false);
  assert.equal(parseArguments(args(['--apply'])).apply, true);
  for (const value of [[], args(['--auto']), args(['--profile', 'pal-cli-lab']), args(['--apply', '--apply']),
    args().slice(2), args().map(value => value === '5678,8765' ? '5678,5678' : value),
    args().map(value => value === SECOND.profileId ? 'claude-other' : value),
    args().map(value => value === '5678' ? 'latest' : value)]) {
    assert.throws(() => parseArguments(value), { code: 'INVALID_ARGUMENTS' });
  }
});

test('additional Pal window dry run only identifies/probes explicit target and leaves both configurations byte-identical', async t => {
  const env = await harness(t);
  const [readBefore, controlBefore] = await Promise.all([fs.readFile(env.file), fs.readFile(env.control)]);
  const result = await bindClaudeControl(env.options, env.deps);
  assert.equal(result.code, 'CLAUDE_BINDING_CHECKED');
  assert.equal(result.inputSent, false);
  assert.equal(result.networkChanged, false);
  assert.deepEqual(env.calls.map(call => call.operation), ['identify', 'probe']);
  assert.ok(env.calls.every(call => !Object.hasOwn(call, 'text') && !Object.hasOwn(call, 'submit')));
  assert.equal(env.registryReads(), 2);
  assert.deepEqual(await fs.readFile(env.file), readBefore);
  assert.deepEqual(await fs.readFile(env.control), controlBefore);
});

test('adding a Pal window preserves the existing Pal and Codex bindings and saves matching read/control identities', async t => {
  const env = await harness(t);
  const result = await bindClaudeControl({ ...env.options, apply: true }, env.deps);
  assert.equal(result.code, 'CLAUDE_BINDING_SAVED');
  assert.equal(result.restartRequired, true);
  const read = JSON.parse(await fs.readFile(env.file, 'utf8'));
  const control = JSON.parse(await fs.readFile(env.control, 'utf8'));
  assert.equal(read.sources.length, 3);
  assert.equal(control.sources.length, 2);
  assert.deepEqual(read.sources.find(source => source.id === 'codex-local'), CODEX);
  assert.deepEqual(read.sources.find(source => source.id === 'pal-cli-lab'), READ_PAL);
  assert.deepEqual(control.sources.find(source => source.id === 'pal-cli-lab'), CONTROL_PAL);
  assert.deepEqual(read.sources.find(source => source.id === SECOND.profileId).binding, SECOND);
  assert.deepEqual(control.sources.find(source => source.id === SECOND.profileId).binding, SECOND);
});

test('explicit rebinding replaces only the selected account and never duplicates it', async t => {
  const env = await harness(t);
  await bindClaudeControl({ ...env.options, apply: true }, env.deps);
  await bindClaudeControl({ ...env.options, apply: true }, env.deps);
  const read = JSON.parse(await fs.readFile(env.file, 'utf8'));
  const control = JSON.parse(await fs.readFile(env.control, 'utf8'));
  assert.equal(read.sources.filter(source => source.id === SECOND.profileId).length, 1);
  assert.equal(control.sources.filter(source => source.id === SECOND.profileId).length, 1);
  assert.deepEqual(control.sources.find(source => source.id === 'pal-cli-lab'), CONTROL_PAL);
});

test('legacy Pal rebinding preserves the independently configured Pal window', async t => {
  const env = await harness(t);
  await bindClaudeControl({ ...env.options, apply: true }, env.deps);
  const maxRead = JSON.parse(await fs.readFile(env.file, 'utf8')).sources.find(source => source.id === SECOND.profileId);
  const maxControl = JSON.parse(await fs.readFile(env.control, 'utf8')).sources.find(source => source.id === SECOND.profileId);
  const nextPid = 9999;
  const palDeps = {
    validateDraft: async value => ({ profileId: 'pal-cli-lab', phase: 'identity-pending', ...value }),
    readRegistry: async () => ({ pid: nextPid, sessionId: PAL_SESSION, status: 'idle' }),
    invokeNative: async request => ({ ok: true, code: request.operation === 'identify' ? 'IDENTIFY_OK' : 'PROBE_OK',
      pid: nextPid, identity: { exe: PAL.executable, createdAt: '134000000000000789' }, consolePids: [nextPid, 1111] })
  };
  const result = await bindPalControl({ projectRoot: env.project, pid: nextPid, sessionFile: PAL.sessionFile,
    approvedConsolePids: [nextPid, 1111], apply: true }, palDeps);
  assert.equal(result.code, 'PAL_BINDING_SAVED');
  assert.deepEqual(JSON.parse(await fs.readFile(env.file, 'utf8')).sources.find(source => source.id === SECOND.profileId), maxRead);
  assert.deepEqual(JSON.parse(await fs.readFile(env.control, 'utf8')).sources.find(source => source.id === SECOND.profileId), maxControl);
});

test('binding a busy existing session is read-only and does not interrupt it', async t => {
  const env = await harness(t);
  const result = await bindClaudeControl(env.options, { ...env.deps,
    readRegistry: async () => ({ pid: SECOND.pid, sessionId: SECOND_SESSION, status: 'busy' }) });
  assert.equal(result.executionStatus, 'busy');
  assert.equal(result.inputSent, false);
  assert.deepEqual(env.calls.map(call => call.operation), ['identify', 'probe']);
});

test('trusted expected creation time rejects PID reuse before saving and explicit Python is retained', async t => {
  const env = await harness(t);
  const before = await fs.readFile(env.file);
  await assert.rejects(bindClaudeControl({ ...env.options, apply: true, expectedCreatedAt: '134000000000000999' }, env.deps), { code: 'PROCESS_IDENTITY_MISMATCH' });
  assert.deepEqual(await fs.readFile(env.file), before);
  assert.deepEqual(env.calls.map(item => item.operation), ['identify']);
  const pythonPath = path.join(env.project, 'python.exe'); await fs.writeFile(pythonPath, 'synthetic helper never run');
  await fs.link(pythonPath, path.join(env.project, 'conda-cache-python.exe'));
  assert.equal((await fs.stat(pythonPath)).nlink, 2);
  await bindClaudeControl({ ...env.options, apply: true, expectedCreatedAt: SECOND.createdAt, pythonPath }, { ...env.deps,
    readRegistry: async () => ({ pid: SECOND.pid, sessionId: SECOND_SESSION, status: 'waiting' }) });
  const saved = JSON.parse(await fs.readFile(env.file, 'utf8')).sources.find(item => item.id === SECOND.profileId);
  assert.equal(saved.pythonPath, pythonPath);
});

test('process, account-directory, transcript and shared console collisions are rejected', async t => {
  for (const overrides of [{ pid: PAL.pid, approvedConsolePids: [PAL.pid, 8765] }, { configDir: 'D:\\DifferentPal\\config' },
    { sessionFile: PAL.sessionFile }, { approvedConsolePids: [SECOND.pid, 4321] }]) {
    const env = await harness(t);
    const before = await fs.readFile(env.file);
    await assert.rejects(bindClaudeControl({ ...env.options, ...overrides, apply: true }, env.deps), { code: 'CLAUDE_BINDING_CONFLICT' });
    assert.equal(env.calls.length, 0);
    assert.deepEqual(await fs.readFile(env.file), before);
  }
});

test('unknown registry state, wrong account and changed registry prevent a binding commit', async t => {
  const env = await harness(t);
  const before = await fs.readFile(env.file);
  await assert.rejects(bindClaudeControl({ ...env.options, apply: true }, { ...env.deps,
    validateDraft: async value => ({ profileId: 'pal-cli-lab', phase: 'identity-pending', ...value }) }), { code: 'CLAUDE_IDENTITY_REJECTED' });
  await assert.rejects(bindClaudeControl({ ...env.options, apply: true }, { ...env.deps,
    readRegistry: async () => ({ pid: SECOND.pid, sessionId: SECOND_SESSION, status: 'unknown' }) }), { code: 'CLAUDE_REGISTRY_REJECTED' });
  let reads = 0;
  await assert.rejects(bindClaudeControl({ ...env.options, apply: true }, { ...env.deps,
    readRegistry: async () => ({ pid: SECOND.pid, sessionId: ++reads === 1 ? SECOND_SESSION : PAL_SESSION, status: 'idle' }) }), { code: 'CLAUDE_REGISTRY_REJECTED' });
  assert.deepEqual(await fs.readFile(env.file), before);
});

test('console member mismatch and native identity changes fail before writing either file', async t => {
  const env = await harness(t);
  const before = await fs.readFile(env.file);
  const invoke = env.deps.invokeNative;
  await assert.rejects(bindClaudeControl({ ...env.options, apply: true }, { ...env.deps,
    invokeNative: async request => ({ ...await invoke(request), consolePids: [SECOND.pid, 9999] }) }), { code: 'CLAUDE_CONSOLE_REJECTED' });
  await assert.rejects(bindClaudeControl({ ...env.options, apply: true }, { ...env.deps,
    invokeNative: async request => ({ ...await invoke(request), ...(request.operation === 'probe' ? { identity: { exe: SECOND.executable, createdAt: '134000000000000999' } } : {}) }) }), { code: 'PROCESS_IDENTITY_MISMATCH' });
  assert.deepEqual(await fs.readFile(env.file), before);
});

test('concurrent old/new setup commands share one lock and preserve another owner lock', async t => {
  const env = await harness(t);
  let release;
  let enter;
  const entered = new Promise(resolve => { enter = resolve; });
  const held = new Promise(resolve => { release = resolve; });
  const invoke = env.deps.invokeNative;
  const first = bindClaudeControl({ ...env.options, apply: true }, { ...env.deps, invokeNative: async request => {
    if (request.operation === 'identify') { enter(); await held; }
    return invoke(request);
  } });
  await entered;
  try {
    await assert.rejects(bindPalControl({ projectRoot: env.project, pid: PAL.pid, sessionFile: PAL.sessionFile,
      approvedConsolePids: [PAL.pid, 4321], apply: true }), { code: 'CONFIG_LOCKED' });
  } finally { release(); }
  assert.equal((await first).written, true);
  const lock = path.join(env.privateRoot, 'pal-binding.lock');
  await fs.writeFile(lock, '{"owner":"someone-else"}\n');
  await assert.rejects(bindClaudeControl({ ...env.options, apply: true }, env.deps), { code: 'CONFIG_LOCKED' });
  assert.equal(await fs.readFile(lock, 'utf8'), '{"owner":"someone-else"}\n');
});

test('an intervening configuration edit is retained without overwriting it', async t => {
  const env = await harness(t);
  const before = await fs.readFile(env.file);
  const edited = JSON.stringify({ version: 1, sources: [] });
  const invoke = env.deps.invokeNative;
  await assert.rejects(bindClaudeControl({ ...env.options, apply: true }, { ...env.deps, invokeNative: async request => {
    const result = await invoke(request);
    if (request.operation === 'probe') await fs.writeFile(env.control, edited);
    return result;
  } }), { code: 'CONFIG_CHANGED' });
  assert.deepEqual(await fs.readFile(env.file), before);
  assert.equal(await fs.readFile(env.control, 'utf8'), edited);
});

test('the initial explicit source can be saved when the project configuration is empty', async t => {
  const env = await harness(t);
  await fs.unlink(env.file);
  await fs.unlink(env.control);
  const result = await bindClaudeControl({ ...env.options, apply: true }, env.deps);
  assert.equal(result.written, true);
  assert.equal(JSON.parse(await fs.readFile(env.file, 'utf8')).sources[0].id, SECOND.profileId);
  assert.equal(JSON.parse(await fs.readFile(env.control, 'utf8')).sources[0].id, SECOND.profileId);
});

test('a failed second replacement is never reported as success and cleans only its own temporary files', async t => {
  const env = await harness(t);
  const originalRename = fs.rename;
  fs.rename = async function(from, to) {
    if (to === env.control) throw Object.assign(new Error('synthetic failure'), { code: 'EACCES' });
    return originalRename.call(fs, from, to);
  };
  try { await assert.rejects(bindClaudeControl({ ...env.options, apply: true }, env.deps), { code: 'EACCES' }); }
  finally { fs.rename = originalRename; }
  const names = await fs.readdir(env.privateRoot);
  assert.equal(names.includes('pal-binding.lock'), false);
  assert.equal(names.some(name => name.endsWith('.tmp')), false);
});
