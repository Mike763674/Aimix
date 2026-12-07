'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { validateClaudePresets, loadClaudePresets, discoverClaudePreset } = require('../bridge/claude-presets.cjs');
const { discoverClaudeWindows } = require('../bridge/claude-presets.cjs');
const { configureClaudePreset, parseArguments } = require('../tools/configure-claude-preset.cjs');
const SESSION = '00000000-0000-4000-8000-000000000777';
const CREATED = '134000000000000777';

async function harness(t) {
  const base = path.join(__dirname, '.tmp'); await fs.mkdir(base, { recursive: true });
  const root = await fs.mkdtemp(path.join(base, 'claude-presets-'));
  t.after(async () => {
    const real = await fs.realpath(root), relative = path.relative(await fs.realpath(base), real);
    assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative));
    await fs.rm(real, { recursive: true, force: true });
  });
  const install = path.join(root, 'ClaudeCodeCLI-AccountX'), configDir = path.join(install, 'config');
  const defaultPath = path.join(root, 'Desktop'), pythonPath = path.join(root, 'python.exe'), executable = path.join(install, 'bin', 'claude.exe');
  for (const directory of [path.dirname(executable), path.join(configDir, 'sessions'), path.join(configDir, 'projects', 'record-directory'), defaultPath, path.join(root, '.aimix-local')]) await fs.mkdir(directory, { recursive: true });
  await fs.writeFile(executable, 'never execute fixture'); await fs.writeFile(pythonPath, 'never execute fixture');
  await fs.writeFile(path.join(configDir, '.credentials.json'), 'AUTH_CANARY_NOT_JSON');
  await fs.writeFile(path.join(configDir, 'sessions', 'not-a-pid.json'), 'PRIVATE_IGNORE_CANARY');
  const preset = { profileId: 'pal-cli-lab', label: 'Claude Pal', executable, configDir, pythonPath, defaultPath, cliOnly: true, autoBind: true };
  const calls = [], live = new Map();
  async function put(pid, extra = {}, alive = true) {
    const value = { pid, sessionId: SESSION, procStart: CREATED, cwd: defaultPath, status: 'idle', kind: 'interactive', entrypoint: 'cli', ...extra };
    await fs.writeFile(path.join(configDir, 'sessions', pid + '.json'), JSON.stringify(value));
    if (alive) live.set(pid, value.procStart);
    const sessionFile = path.join(configDir, 'projects', 'record-directory', value.sessionId + '.jsonl');
    await fs.writeFile(sessionFile, JSON.stringify({ type: 'user', sessionId: value.sessionId, cwd: defaultPath, message: { role: 'user', content: 'PROMPT_CANARY' } }) + '\n');
    return value;
  }
  const invoke = async request => {
    calls.push(request);
    if (!live.has(request.pid)) throw Object.assign(new Error('not alive'), { code: 'TARGET_UNAVAILABLE' });
    const actual = live.get(request.pid);
    if (request.expectedCreatedAt && request.expectedCreatedAt !== actual) throw Object.assign(new Error('generation changed'), { code: 'IDENTITY_MISMATCH' });
    assert.equal(request.expectedExe, executable);
    return { ok: true, code: request.operation === 'members' ? 'MEMBERS_OBSERVED' : 'IDENTIFY_OK', pid: request.pid,
      identity: { exe: executable, createdAt: actual }, ...(request.operation === 'members' ? { consolePids: [request.pid, 999], acknowledged: false } : {}) };
  };
  return { root, preset, calls, live, put, invoke, configDir, defaultPath };
}

test('multiwindow discovery returns both original consoles without choosing newest or writing input', { skip: process.platform !== 'win32' }, async t => {
  const env = await harness(t);
  await env.put(777);
  await env.put(888, { sessionId: '00000000-0000-4000-8000-000000000888' });
  const result = await discoverClaudeWindows(env.preset, { projectRoot: env.root, invokeNative: async request => {
    const value = await env.invoke(request);
    return request.operation === 'members' ? { ...value, consolePids: [request.pid, request.pid + 1000] } : value;
  } });
  assert.equal(result.state, 'windows'); assert.equal(result.windows.length, 2);
  assert.deepEqual(result.windows.map(value => value.candidate.pid).sort(), [777, 888]);
  assert.ok(result.windows.every(value => value.state === 'ready'));
  assert.ok(env.calls.every(value => ['identify', 'members'].includes(value.operation)));
});

test('a bound, healthy window keeps its verified members and is not attached again on every refresh', { skip: process.platform !== 'win32' }, async t => {
  const env = await harness(t);
  await env.put(777);
  await env.put(888, { sessionId: '00000000-0000-4000-8000-000000000888' });
  const known = [];
  const result = await discoverClaudeWindows(env.preset, { projectRoot: env.root, invokeNative: env.invoke,
    knownMembers: binding => { known.push(binding.pid); return binding.pid === 777 ? [777, 1777] : null; } });
  assert.deepEqual(known.sort(), [777, 888]);
  assert.deepEqual(result.windows.map(value => [value.candidate.pid, value.candidate.approvedConsolePids]).sort(), [[777, [777, 1777]], [888, [888, 999]]]);
  assert.deepEqual(env.calls.filter(value => value.operation === 'members').map(value => value.pid), [888]);
  assert.ok(env.calls.some(value => value.operation === 'identify' && value.pid === 777), 'the bound process identity is still read');
});

test('a window running a background bash task ("shell" status) is discovered as its idle prompt; other unknown states wait', { skip: process.platform !== 'win32' }, async t => {
  const env = await harness(t);
  await env.put(777, { status: 'shell' });
  await env.put(888, { sessionId: '00000000-0000-4000-8000-000000000888', status: 'compacting' });
  const result = await discoverClaudeWindows(env.preset, { projectRoot: env.root, invokeNative: async request => {
    const value = await env.invoke(request);
    return request.operation === 'members' ? { ...value, consolePids: [request.pid, request.pid + 1000] } : value;
  } });
  assert.equal(result.state, 'windows');
  const ready = result.windows.filter(value => value.state === 'ready');
  assert.deepEqual(ready.map(value => [value.candidate.pid, value.candidate.executionStatus]), [[777, 'idle']]);
  assert.ok(result.windows.some(value => value.errorCode === 'PRESET_TARGET_NOT_READY'));
  assert.ok(env.calls.every(value => ['identify', 'members'].includes(value.operation)));
});

test('a window exiting during inspection does not hide a different verified original window', { skip: process.platform !== 'win32' }, async t => {
  const env = await harness(t);
  await env.put(777);
  await env.put(888, { sessionId: '00000000-0000-4000-8000-000000000888' });
  const result = await discoverClaudeWindows(env.preset, { projectRoot: env.root, invokeNative: async request => {
    if (request.pid === 777 && request.operation === 'members') throw Object.assign(new Error('gone'), { code: 'TARGET_EXITED' });
    return env.invoke(request);
  } });
  assert.equal(result.state, 'windows');
  assert.equal(result.windows.filter(value => value.state === 'ready').length, 1);
  assert.equal(result.windows.find(value => value.state === 'ready').candidate.pid, 888);
  assert.ok(result.windows.some(value => value.errorCode === 'TARGET_EXITED'));
});

test('CLI preset has no runtime identity, credentials or environment and requires explicit CLI-only installation paths', async t => {
  const env = await harness(t);
  const valid = (await validateClaudePresets([env.preset]))[0];
  assert.equal(valid.cliOnly, true); assert.equal(valid.autoBind, true); assert.equal(valid.defaultPath, env.defaultPath + path.sep);
  for (const changed of [{ pid: 123 }, { sessionId: SESSION }, { env: {} }, { token: 'secret' }, { cliOnly: false }, { autoBind: false }, { executable: env.preset.pythonPath }]) {
    await assert.rejects(validateClaudePresets([{ ...env.preset, ...changed }]), { code: 'INVALID_CLAUDE_PRESET' });
  }
  await assert.rejects(validateClaudePresets([env.preset, env.preset]), { code: 'INVALID_CLAUDE_PRESET' });
});

test('the fixed conda Python may be hard-linked while Claude executable hard links remain rejected', async t => {
  const env = await harness(t);
  await fs.link(env.preset.pythonPath, path.join(env.root, 'conda-package-cache-python.exe'));
  assert.equal((await fs.stat(env.preset.pythonPath)).nlink, 2);
  assert.equal((await validateClaudePresets([env.preset]))[0].pythonPath, env.preset.pythonPath);
  await fs.link(env.preset.executable, path.join(env.root, 'duplicate-claude.exe'));
  await assert.rejects(validateClaudePresets([env.preset]), { code: 'PRESET_PATH_UNSAFE' });
});

test('preset CLI defaults to inspection and only saves AImix configuration on apply', async t => {
  const env = await harness(t);
  const argumentsList = ['--profile', 'pal-cli-lab', '--exe', env.preset.executable, '--config-dir', env.configDir,
    '--python', env.preset.pythonPath, '--default-path', env.defaultPath];
  const parsed = parseArguments(argumentsList);
  assert.equal(parsed.apply, false);
  for (const args of [[], [...argumentsList, '--pid', '123'], [...argumentsList, '--env', 'x'], [...argumentsList, '--profile', 'pal-cli-lab']]) assert.throws(() => parseArguments(args), { code: 'INVALID_ARGUMENTS' });
  const inspected = await configureClaudePreset({ ...parsed, projectRoot: env.root });
  assert.equal(inspected.written, false); assert.equal(inspected.processStarted, false); assert.equal(inspected.desktopClient, 'excluded');
  assert.deepEqual(await loadClaudePresets(env.root), []);
  await configureClaudePreset({ ...parsed, projectRoot: env.root, apply: true });
  const sources = await loadClaudePresets(env.root); assert.equal(sources.length, 1); assert.equal(sources[0].profileId, 'pal-cli-lab');
  assert.equal(Object.hasOwn(sources[0], 'pid'), false); assert.equal(env.calls.length, 0);
  const privateNames = await fs.readdir(path.join(env.root, '.aimix-local'));
  assert.deepEqual(privateNames, ['claude-presets.json']);
});

test('closed CLI waits without inventing a PID, reading auth or launching any process', async t => {
  const env = await harness(t);
  const result = await discoverClaudePreset(env.preset, { invokeNative: env.invoke });
  assert.deepEqual(result, { state: 'waiting', errorCode: 'CLAUDE_NOT_RUNNING' });
  assert.equal(env.calls.length, 0);
  assert.ok(!JSON.stringify(result).includes('CANARY'));
});

test('only one original live process with exact procStart and UUID becomes a read-only binding candidate', { skip: process.platform !== 'win32' }, async t => {
  const env = await harness(t); await env.put(777);
  const result = await discoverClaudePreset(env.preset, { invokeNative: env.invoke });
  assert.equal(result.state, 'ready'); assert.equal(result.candidate.pid, 777); assert.equal(result.candidate.createdAt, CREATED);
  assert.equal(result.candidate.profileId, 'pal-cli-lab'); assert.equal(result.candidate.sessionId, SESSION);
  assert.deepEqual(result.candidate.approvedConsolePids, [777, 999]);
  assert.deepEqual(env.calls.map(item => item.operation), ['identify', 'members']);
  assert.ok(env.calls.every(item => !('text' in item) && !('submit' in item)));
  assert.ok(!JSON.stringify(result).includes('CANARY'));
});

test('stale or reused PID is ignored but multiple live instances never select the newest', async t => {
  const env = await harness(t); await env.put(111, {}, false); await env.put(222); env.live.set(222, '134000000000000222');
  assert.equal((await discoverClaudePreset(env.preset, { invokeNative: env.invoke })).state, 'waiting');
  await env.put(333, { sessionId: '00000000-0000-4000-8000-000000000333' }); await env.put(444, { sessionId: '00000000-0000-4000-8000-000000000444' });
  const result = await discoverClaudePreset(env.preset, { invokeNative: env.invoke });
  assert.equal(result.state, 'ambiguous'); assert.equal(result.count, 2);
  assert.equal(env.calls.some(item => item.operation === 'members'), false);
});

test('an alive CLI with a malformed registry blocks automatic selection of a different valid instance', async t => {
  const env = await harness(t); await env.put(777); await env.put(555);
  await fs.writeFile(path.join(env.configDir, 'sessions', '555.json'), '{ incomplete');
  const result = await discoverClaudePreset(env.preset, { invokeNative: env.invoke });
  assert.equal(result.state, 'waiting'); assert.equal(result.errorCode, 'PRESET_REGISTRY_UNCONFIRMED');
  assert.equal(env.calls.some(item => item.operation === 'members'), false);
});

test('desktop entrypoints and duplicate UUID transcript locations do not become CLI candidates', { skip: process.platform !== 'win32' }, async t => {
  const env = await harness(t); await env.put(777, { entrypoint: 'desktop' });
  assert.equal((await discoverClaudePreset(env.preset, { invokeNative: env.invoke })).state, 'waiting');
  await env.put(777);
  const duplicate = path.join(env.configDir, 'projects', 'duplicate'); await fs.mkdir(duplicate);
  await fs.copyFile(path.join(env.configDir, 'projects', 'record-directory', SESSION + '.jsonl'), path.join(duplicate, SESSION + '.jsonl'));
  const result = await discoverClaudePreset(env.preset, { invokeNative: env.invoke });
  assert.equal(result.state, 'ambiguous'); assert.equal(result.errorCode, 'PRESET_SESSION_AMBIGUOUS');
  assert.equal(env.calls.some(item => item.operation === 'members'), false);
});

test('a registry changed during member discovery is not committed as a binding', { skip: process.platform !== 'win32' }, async t => {
  const env = await harness(t); await env.put(777);
  const result = await discoverClaudePreset(env.preset, { invokeNative: async request => {
    const value = await env.invoke(request);
    if (request.operation === 'members') await env.put(777, { sessionId: '00000000-0000-4000-8000-000000000888' });
    return value;
  } });
  assert.equal(result.state, 'waiting'); assert.equal(result.errorCode, 'PRESET_REGISTRY_CHANGED');
  assert.equal((await fs.readdir(path.join(env.root, '.aimix-local'))).length, 0);
});

test('waiting and busy CLI registrations may be bound without input', { skip: process.platform !== 'win32' }, async t => {
  const env = await harness(t);
  for (const status of ['waiting', 'busy']) {
    await env.put(777, { status });
    const result = await discoverClaudePreset(env.preset, { invokeNative: env.invoke });
    assert.equal(result.state, 'ready'); assert.equal(result.candidate.executionStatus, status);
  }
  assert.ok(env.calls.every(item => ['identify', 'members'].includes(item.operation)));
});

test('a unique blank CLI is pending without a fake log path, while an ever-seen missing log never re-enters pending', { skip: process.platform !== 'win32' }, async t => {
  const { createFirstTranscriptReader, hasSeenTranscript } = require('../bridge/claude-first-transcript.cjs');
  const env = await harness(t); await env.put(777);
  const file = path.join(env.configDir, 'projects', 'record-directory', SESSION + '.jsonl');
  await fs.unlink(file);
  const pending = await discoverClaudePreset(env.preset, { projectRoot: env.root, invokeNative: env.invoke });
  assert.equal(pending.state, 'pending'); assert.equal(pending.candidate.phase, 'awaiting-transcript');
  assert.equal(pending.candidate.sessionFile, null); assert.equal(pending.candidate.pid, 777);
  assert.deepEqual(pending.candidate.approvedConsolePids, [777, 999]);
  await assert.rejects(fs.stat(file), { code: 'ENOENT' });
  await env.put(777);
  const reader = createFirstTranscriptReader({ projectRoot: env.root, profileId: 'pal-cli-lab', configDir: env.configDir, sessionId: SESSION,
    cwd: env.defaultPath, expectedFile: file });
  await reader.readNew(); await reader.close();
  assert.equal(await hasSeenTranscript(env.root, 'pal-cli-lab', SESSION), true);
  await fs.unlink(file);
  const lost = await discoverClaudePreset(env.preset, { projectRoot: env.root, invokeNative: env.invoke });
  assert.deepEqual(lost, { state: 'waiting', errorCode: 'PRESET_TRANSCRIPT_LOST' });
});

test('malformed seen ledger is not hidden as a new blank CLI and an empty exact log remains bindable', { skip: process.platform !== 'win32' }, async t => {
  const env = await harness(t); await env.put(777);
  const file = path.join(env.configDir, 'projects', 'record-directory', SESSION + '.jsonl');
  await fs.writeFile(file, '');
  assert.equal((await discoverClaudePreset(env.preset, { projectRoot: env.root, invokeNative: env.invoke })).state, 'ready');
  await fs.unlink(file);
  const directory = path.join(env.root, '.aimix-local', 'claude-first-transcripts', 'pal-cli-lab'); await fs.mkdir(directory, { recursive: true });
  await fs.writeFile(path.join(directory, SESSION + '.json'), '{ invalid');
  await assert.rejects(discoverClaudePreset(env.preset, { projectRoot: env.root, invokeNative: env.invoke }), { code: 'PRIVATE_CONFIG_INVALID' });
});

test('preset links and unsupported process/configuration fields fail before native discovery', async t => {
  const env = await harness(t), real = path.join(env.root, '.aimix-local', 'claude-presets.json');
  const target = path.join(env.root, 'untrusted.json'); await fs.writeFile(target, 'CREDENTIAL_CANARY');
  try { await fs.symlink(target, real, 'file'); }
  catch (error) { if (['EACCES', 'EPERM'].includes(error.code)) { t.skip('symlink unavailable'); return; } throw error; }
  await assert.rejects(loadClaudePresets(env.root), { code: 'PRIVATE_CONFIG_PATH' });
  assert.equal(env.calls.length, 0);
});

test('registered windows are identified and inspected at the same time while each window keeps its own step order', { skip: process.platform !== 'win32' }, async t => {
  const env = await harness(t);
  await env.put(777);
  await env.put(888, { sessionId: '00000000-0000-4000-8000-000000000888' });
  const order = [], held = { identify: [], members: [] };
  // Each kind of helper call waits until both windows are inside that kind; a
  // one-by-one scan can never get its second call started.
  const invokeNative = async request => {
    order.push(request.operation + ':' + request.pid);
    await new Promise((resolve, reject) => {
      const group = held[request.operation];
      const timer = setTimeout(() => reject(Object.assign(new Error('helper calls did not overlap'), { code: 'TEST_SERIAL_DISCOVERY' })), 1500);
      group.push(() => { clearTimeout(timer); resolve(); });
      if (group.length === 2) group.splice(0).forEach(done => done());
    });
    const value = await env.invoke(request);
    return request.operation === 'members' ? { ...value, consolePids: [request.pid, request.pid + 1000] } : value;
  };
  const result = await discoverClaudeWindows(env.preset, { projectRoot: env.root, invokeNative });
  assert.equal(result.state, 'windows'); assert.equal(result.errorCode, undefined);
  assert.deepEqual(result.windows.map(value => [value.state, value.candidate?.pid]), [['ready', 777], ['ready', 888]], 'results keep directory order');
  assert.deepEqual(order.slice(0, 2).sort(), ['identify:777', 'identify:888']);
  assert.deepEqual(order.slice(2).sort(), ['members:777', 'members:888']);
  assert.ok(env.calls.every(value => ['identify', 'members'].includes(value.operation) && !('text' in value)));
});

test('discovery bounds its concurrent helpers and folds an uncertain registration in directory order', { skip: process.platform !== 'win32' }, async t => {
  const env = await harness(t), pids = [701, 702, 703, 704, 705, 706, 707];
  for (const pid of pids) await env.put(pid, { sessionId: '00000000-0000-4000-8000-000000000' + pid });
  let active = 0, peak = 0;
  const invokeNative = async request => {
    peak = Math.max(peak, ++active);
    try {
      await new Promise(resolve => setTimeout(resolve, 20));
      const value = await env.invoke(request);
      return request.operation === 'members' ? { ...value, consolePids: [request.pid, request.pid + 1000] } : value;
    } finally { active--; }
  };
  const result = await discoverClaudeWindows(env.preset, { projectRoot: env.root, invokeNative });
  assert.deepEqual(result.windows.map(value => value.candidate.pid), pids);
  assert.ok(peak >= 2 && peak <= 4, 'between two and four helpers ran at once, observed ' + peak);
  // An alive process behind a malformed record still blocks guessing, whichever helper answers first.
  await fs.writeFile(path.join(env.configDir, 'sessions', '702.json'), '{');
  const uncertain = await discoverClaudeWindows(env.preset, { projectRoot: env.root, invokeNative });
  assert.deepEqual(uncertain, { state: 'windows', windows: [], errorCode: 'PRESET_REGISTRY_UNCONFIRMED' });
});
