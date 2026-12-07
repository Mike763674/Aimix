'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { AppLifecycleManager, validateSources, fileHash, callNative } = require('../bridge/app-lifecycle.cjs');
const { configureAppLifecycle } = require('../tools/configure-app-lifecycle.cjs');
const temporaryRoot = path.join(__dirname, '.tmp');
const digest = text => crypto.createHash('sha256').update(text).digest('hex');
const source = { id: 'pal-cli-lab', label: 'Synthetic Pal', shortcut: 'C:\\fixture\\Desktop\\Pal.lnk', shortcutSha256: digest('link'),
  executable: 'C:\\fixture\\pal\\claude.exe', pythonPath: 'C:\\fixture\\python.exe', launcherExecutable: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
  launchScript: 'C:\\fixture\\pal\\Start.ps1', launchScriptSha256: digest('script'), defaultProject: 'C:\\fixture\\project' };
const identity = { pid: 1234, exe: source.executable, createdAt: '134000000000000000' };
const launcher = { pid: 4321, exe: source.launcherExecutable, createdAt: '134000000000000001' };

async function setup(t, sources = [source], options = {}) {
  await fs.mkdir(temporaryRoot, { recursive: true });
  const root = await fs.mkdtemp(path.join(temporaryRoot, 'lifecycle-'));
  await fs.mkdir(path.join(root, '.aimix-local'));
  t.after(async () => { const real = await fs.realpath(root); const relative = path.relative(await fs.realpath(temporaryRoot), real); assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative)); await fs.rm(real, { recursive: true }); });
  // roots: windows already open on the desktop; launched: the CLI started by
  // this start's own launcher, which the native status reports separately.
  const state = { roots: [], launched: [], launchIdentity: identity, launcherAlive: false, defaultPrompt: false, error: null, closeError: null, watchAlive: [] };
  const calls = [];
  const invoke = async request => {
    calls.push(request);
    if (request.operation === 'status') return { ok: true, code: 'LIFECYCLE_STATUS', roots: [...state.roots, ...state.launched].filter(root => root.exe === request.executable), launcherAlive: state.launcherAlive,
      launched: request.launcher && state.launcherAlive ? state.launched.filter(root => root.exe === request.executable) : [], defaultPrompt: state.defaultPrompt,
      ...(request.closeWatch ? { closeWatchRemaining: request.closeWatch.filter(expected => state.watchAlive.some(actual => actual.pid === expected.pid && (expected.createdAt === null || actual.createdAt === expected.createdAt))) } : {}) };
    if (state.error) throw state.error;
    if (request.operation === 'start') { state.launcherAlive = true; return { ok: true, code: 'SHORTCUT_STARTED', launcher }; }
    if (request.operation === 'accept-default') { state.defaultPrompt = false; state.launched = [state.launchIdentity]; return { ok: true, code: 'DEFAULT_PROJECT_ACCEPTED', eventsWritten: 2 }; }
    if (request.operation === 'close') {
      if (state.closeError) throw state.closeError;
      state.roots = []; state.launched = []; state.launcherAlive = false; return { ok: true, code: 'APP_CLOSED' };
    }
    if (request.operation === 'close-window') {
      if (state.closeWindowError) throw state.closeWindowError;
      state.roots = state.roots.filter(root => root.pid !== request.target.pid || root.createdAt !== request.target.createdAt);
      return { ok: true, code: 'WINDOW_CLOSED', closedCount: 2, launcherClosed: true };
    }
    if (request.operation === 'show') return { ok: true, code: 'APP_WINDOW_SHOWN', visible: true, foreground: false };
    assert.fail('unexpected native operation');
  };
  const clock = { now: 1000000 };
  const make = () => new AppLifecycleManager({ projectRoot: root, sources, invokeNative: invoke, verifySource: async () => {}, resolveInstallation: async () => null, now: () => clock.now, ...options });
  return { root, state, calls, make, clock };
}
const codex = { ...source, id: 'codex-desktop', label: 'Synthetic Codex', shortcut: 'C:\\fixture\\Desktop\\Codex.lnk',
  executable: 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_1.0.0.0_x64__fixture\\app\\ChatGPT.exe', defaultProject: null };
const codexRoot = { pid: 2222, exe: codex.executable, createdAt: '134000000000000222' };

test('lifecycle config only permits fixed CLI/desktop profiles and rejects aliases across accounts', () => {
  assert.equal(validateSources({ version: 1, sources: [source] }).length, 1);
  assert.throws(() => validateSources({ version: 1, sources: [{ ...source, id: 'claude-desktop' }] }));
  assert.throws(() => validateSources({ version: 1, sources: [{ ...source, env: { HTTP_PROXY: 'changed' } }] }));
  assert.throws(() => validateSources({ version: 1, sources: [source, { ...codex, shortcut: source.shortcut }] }), { code: 'LIFECYCLE_SOURCE_CONFLICT' });
  assert.throws(() => validateSources({ version: 1, sources: [{ ...source, id: 'claude-spare' }] }), { code: 'INVALID_LIFECYCLE_SOURCE' });
  assert.throws(() => validateSources({ version: 1, sources: [{ ...source, shortcut: '\\\\server\\share\\App.lnk' }] }));
});

test('start only invokes original shortcut once and persisted default prompt is accepted once', async t => {
  const env = await setup(t), manager = env.make();
  assert.equal((await manager.status()).applications[0].state, 'stopped');
  assert.equal((await manager.start(source.id, { requestId: 'launch-once-001' })).code, 'APP_STARTING');
  env.state.defaultPrompt = true;
  await Promise.all([manager.status(), manager.status()]);
  assert.equal((await manager.status()).applications[0].state, 'running');
  assert.equal(env.calls.filter(call => call.operation === 'start').length, 1);
  assert.equal(env.calls.find(call => call.operation === 'start').windowStyle, 'Normal');
  assert.equal(env.calls.filter(call => call.operation === 'accept-default').length, 1);
  const reboot = env.make();
  assert.equal((await reboot.start(source.id, { requestId: 'launch-once-001' })).deduplicated, true);
  assert.equal(env.calls.filter(call => call.operation === 'start').length, 1);
  await reboot.shutdown();
  assert.equal(env.calls.filter(call => call.operation === 'close').length, 0);
});

test('transfer locates only the window belonging to its exact recorded start', async t => {
  const env = await setup(t), manager = env.make();
  env.state.roots = [{ ...identity, pid: 7777 }];
  await manager.start(source.id, { requestId: 'transfer-start-001' });
  let found = await manager.startedWindow(source.id, { requestId: 'transfer-start-001' });
  assert.equal(found.state, 'starting'); assert.equal(found.window, null, 'an existing account window cannot substitute for the new one');
  env.state.defaultPrompt = true;
  found = await manager.startedWindow(source.id, { requestId: 'transfer-start-001' });
  assert.equal(found.state, 'starting', 'accepting the launcher prompt still needs a fresh process observation');
  found = await manager.startedWindow(source.id, { requestId: 'transfer-start-001' });
  assert.equal(found.state, 'running'); assert.deepEqual(found.window, identity);
  assert.equal(env.calls.filter(call => call.operation === 'start').length, 1);
  assert.equal(env.calls.filter(call => call.operation === 'accept-default').length, 1);
  await manager.startedWindow(source.id, { requestId: 'transfer-start-001' });
  assert.equal(env.calls.filter(call => call.operation === 'accept-default').length, 1, 'status confirmation cannot repeat Enter');
  const reboot = env.make();
  assert.deepEqual((await reboot.startedWindow(source.id, { requestId: 'transfer-start-001' })).window, identity);
  await manager.start(source.id, { requestId: 'transfer-start-002' });
  await assert.rejects(manager.startedWindow(source.id, { requestId: 'transfer-start-001' }), { code: 'APP_START_SUPERSEDED', uncertain: true });
  assert.equal(env.calls.filter(call => call.operation === 'start').length, 2);
});

test('transfer refuses unrecorded or ambiguous target windows without starting anything', async t => {
  const env = await setup(t, [source, codex]), manager = env.make();
  await assert.rejects(manager.startedWindow(source.id, { requestId: 'transfer-no-start' }), { code: 'APP_START_SUPERSEDED' });
  assert.throws(() => manager.startedWindow('codex-desktop', { requestId: 'transfer-no-start' }), { code: 'APP_WINDOW_UNSUPPORTED' });
  assert.equal(env.calls.some(call => call.operation === 'start'), false);
  await manager.start(source.id, { requestId: 'transfer-ambiguous' });
  env.state.launched = [identity, { ...identity, pid: 1235 }];
  const found = await manager.startedWindow(source.id, { requestId: 'transfer-ambiguous' });
  assert.equal(found.window, null);
  assert.notEqual(found.state, 'running');
  assert.equal(env.calls.filter(call => call.operation === 'start').length, 1);
});

test('two manager instances share a process lock and fresh state, preventing duplicate shortcuts and Enter', async t => {
  const env = await setup(t), left = env.make(), right = env.make();
  const results = await Promise.allSettled([left.start(source.id, { requestId: 'left-launch-001' }), right.start(source.id, { requestId: 'right-launch-001' })]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(results.find(result => result.status === 'rejected').reason.code, 'APP_START_PENDING');
  assert.equal(env.calls.filter(call => call.operation === 'start').length, 1);
  env.state.defaultPrompt = true;
  await Promise.all([left.status(), right.status()]);
  assert.equal(env.calls.filter(call => call.operation === 'accept-default').length, 1);
});

test('a lock its holder releases between the failed create and the inspection is retried instead of surfacing ENOENT', async t => {
  const env = await setup(t), manager = env.make();
  const lock = path.join(env.root, '.aimix-local', 'lifecycle-operations', source.id + '.lock');
  await fs.mkdir(path.dirname(lock), { recursive: true });
  await fs.writeFile(lock, JSON.stringify({ owner: 'other-bridge', pid: process.pid }) + '\n');
  const lstat = fs.lstat; let released = 0;
  fs.lstat = async (file, ...rest) => {
    if (!released && path.resolve(String(file)) === lock) { released += 1; await fs.unlink(lock); }
    return lstat.call(fs, file, ...rest);
  };
  t.after(() => { fs.lstat = lstat; });
  assert.equal((await manager.start(source.id, { requestId: 'released-lock-001' })).code, 'APP_STARTING');
  assert.equal(released, 1);
  assert.equal(env.calls.filter(call => call.operation === 'start').length, 1);
});

test('a Claude account opens another window beside existing ones and tracks only the CLI its own launcher started', async t => {
  const env = await setup(t), manager = env.make(), second = { ...identity, pid: 1235, createdAt: '134000000000000002' };
  env.state.roots = [identity]; env.state.launchIdentity = second;
  let info = (await manager.status()).applications[0];
  assert.equal(info.state, 'running'); assert.equal(info.windows, 1); assert.equal(info.canStart, true);
  assert.equal((await manager.start(source.id, { requestId: 'second-window-1' })).code, 'APP_STARTING');
  assert.equal(env.calls.find(call => call.operation === 'start').additional, true);
  // The earlier window never stands in for the new one, even as the only CLI.
  info = (await manager.status()).applications[0];
  assert.equal(info.state, 'starting'); assert.equal(info.canStart, false); assert.equal(info.canClose, false); assert.equal(info.canShow, false);
  await assert.rejects(manager.start(source.id, { requestId: 'second-window-2' }), { code: 'APP_START_PENDING' });
  await assert.rejects(manager.close(source.id, { requestId: 'mixed-close' }), { code: 'APP_AMBIGUOUS' });
  env.state.defaultPrompt = true; await manager.status();
  assert.equal(env.calls.filter(call => call.operation === 'accept-default').length, 1);
  info = (await manager.status()).applications[0];
  assert.equal(info.state, 'running'); assert.equal(info.windows, 2); assert.equal(info.canStart, true);
  assert.equal(info.canClose, false); assert.equal(info.canShow, false);
  await assert.rejects(manager.close(source.id, { requestId: 'ambiguous-close' }), { code: 'APP_AMBIGUOUS' });
  await assert.rejects(manager.show(source.id, { requestId: 'ambiguous-show' }), { code: 'APP_AMBIGUOUS' });
  assert.equal(env.calls.filter(call => ['close', 'show'].includes(call.operation)).length, 0);
  assert.equal(env.calls.filter(call => call.operation === 'start').length, 1);
});

test('the single-instance desktop app is never started twice or guessed by newest PID', async t => {
  const env = await setup(t, [codex]), manager = env.make();
  env.state.roots = [codexRoot];
  assert.equal((await manager.start(codex.id, { requestId: 'already-running' })).code, 'APP_ALREADY_RUNNING');
  env.state.roots = [codexRoot, { ...codexRoot, pid: 2223 }];
  env.state.launcherAlive = true;
  const info = (await manager.status()).applications[0];
  assert.equal(info.state, 'ambiguous'); assert.equal(info.canStart, false); assert.equal(info.canClose, false);
  await assert.rejects(manager.close(codex.id, { requestId: 'ambiguous-close' }), { code: 'APP_AMBIGUOUS' });
  assert.equal(env.calls.some(call => call.operation === 'start' || call.operation === 'close'), false);
});

test('a removed old Codex installation is resolved before file checks, status and exact-instance operations', async t => {
  const executable = codex.executable.replace('1.0.0.0', '1.1.0.0');
  const installation = { registered: true, executable, packageFamilyName: 'OpenAI.Codex_fixture', packageFullName: 'OpenAI.Codex_1.1.0.0_x64__fixture' };
  const verified = [];
  const env = await setup(t, [codex], { resolveInstallation: async original => {
    assert.equal(original, codex.executable); return installation;
  }, verifySource: async source => {
    if (source.executable === codex.executable) throw Object.assign(new Error('removed after Store update'), { code: 'ENOENT' });
    assert.equal(source.shortcut, codex.shortcut); assert.equal(source.shortcutSha256, codex.shortcutSha256);
    assert.equal(source.launchScript, codex.launchScript); assert.equal(source.launchScriptSha256, codex.launchScriptSha256);
    verified.push(source.executable);
  } });
  env.state.roots = [{ ...codexRoot, exe: executable }];
  const manager = env.make();
  const app = (await manager.status()).applications[0];
  assert.equal(app.state, 'running'); assert.equal(app.canShow, true); assert.equal(app.canClose, true);
  const selected = await manager.connectionIdentity();
  assert.equal(selected.source.executable, executable); assert.deepEqual(selected.installation, installation);
  assert.deepEqual(selected.identity, env.state.roots[0]);
  await manager.show(codex.id, { requestId: 'show-upgraded-codex' });
  assert.equal(env.calls.find(call => call.operation === 'show').executable, executable);
  assert.equal((await manager.start(codex.id, { requestId: 'existing-upgraded-codex' })).code, 'APP_ALREADY_RUNNING');
  assert.equal(env.calls.some(call => call.operation === 'start'), false);
  await manager.close(codex.id, { requestId: 'close-upgraded-codex' });
  assert.equal(env.calls.find(call => call.operation === 'close').executable, executable);
  assert.ok(verified.length >= 5 && verified.every(value => value === executable));
});

test('read-only Codex discovery reuses only registration while source and process checks remain fresh', async t => {
  const installation = { registered: true, executable: codex.executable, packageFamilyName: 'OpenAI.Codex_fixture', packageFullName: 'OpenAI.Codex_1.0.0.0_x64__fixture' };
  let registrations = 0, verifications = 0;
  const env = await setup(t, [codex], { resolveInstallation: async () => { registrations++; return installation; }, verifySource: async () => { verifications++; } });
  env.state.roots = [codexRoot]; const manager = env.make();
  await manager.status(); await manager.connectionIdentity(); await manager.status();
  assert.equal(registrations, 1); assert.equal(verifications, 3);
  assert.equal(env.calls.filter(call => call.operation === 'status').length, 3);
  await manager.show(codex.id, { requestId: 'fresh-registration-show' }); assert.equal(registrations, 2);
  await manager.start(codex.id, { requestId: 'fresh-registration-start' }); assert.equal(registrations, 3);
  await manager.close(codex.id, { requestId: 'fresh-registration-close' }); assert.equal(registrations, 4);
  assert.equal(env.calls.find(call => call.operation === 'close').executable, codex.executable);
});

test('an absent or removed cached Store path refreshes immediately through successive upgrades', async t => {
  const install = version => ({ registered: true, executable: codex.executable.replace('1.0.0.0', version), packageFamilyName: 'OpenAI.Codex_fixture', packageFullName: `OpenAI.Codex_${version}_x64__fixture` });
  let installation = install('1.1.0.0'), registrations = 0, removed = null;
  const env = await setup(t, [codex], { resolveInstallation: async () => { registrations++; return installation; }, verifySource: async source => {
    if (source.executable === removed) throw Object.assign(new Error('old path removed'), { code: 'ENOENT' });
  } });
  const manager = env.make(); env.state.roots = [{ ...codexRoot, exe: installation.executable }];
  assert.equal((await manager.connectionIdentity()).source.executable, installation.executable); assert.equal(registrations, 1);
  installation = install('1.2.0.0'); env.state.roots = [{ ...codexRoot, pid: 3333, exe: installation.executable }];
  assert.equal((await manager.connectionIdentity()).source.executable, installation.executable); assert.equal(registrations, 2);
  removed = installation.executable; installation = install('1.3.0.0'); env.state.roots = [{ ...codexRoot, pid: 4444, exe: installation.executable }];
  assert.equal((await manager.status()).applications[0].state, 'running'); assert.equal(registrations, 3);
  assert.equal((await manager.connectionIdentity()).source.executable, installation.executable); assert.equal(registrations, 3);
  assert.equal(env.calls.some(call => call.operation !== 'status'), false);
});

test('cached-path absence cannot settle an unknown close before checking current registration and old targets', async t => {
  const install = version => ({ registered: true, executable: codex.executable.replace('1.0.0.0', version), packageFamilyName: 'OpenAI.Codex_fixture', packageFullName: `OpenAI.Codex_${version}_x64__fixture` });
  let installation = install('1.1.0.0');
  const env = await setup(t, [codex], { resolveInstallation: async () => installation }), manager = env.make();
  env.state.roots = [{ ...codexRoot, exe: installation.executable }]; await manager.connectionIdentity();
  const stateFile = path.join(env.root, '.aimix-local/lifecycle-operations/codex-desktop.json');
  const oldTarget = { ...codexRoot, pid: 3333, exe: installation.executable.replace('1.1.0.0', '1.2.0.0') };
  installation = install('1.3.0.0'); env.state.roots = [oldTarget];
  const unknown = { version: 1, id: codex.id, action: 'close', state: 'unknown', requestId: 'unsettled-close-cache', launcher: null, observedExecutable: oldTarget.exe, closeTargets: [oldTarget], errorCode: 'PROCESS_CLOSE_TIMEOUT' };
  await fs.writeFile(stateFile, JSON.stringify(unknown));
  await assert.rejects(manager.connectionIdentity(), { code: 'CODEX_UPGRADE_RESTART_PENDING' });
  assert.deepEqual(JSON.parse(await fs.readFile(stateFile, 'utf8')), unknown);
  assert.equal(env.calls.some(call => call.operation !== 'status'), false);
});

test('an installed upgrade never makes a still-running old Codex invisible or clears its uncertain close', async t => {
  const installation = { registered: true, executable: codex.executable.replace('1.0.0.0', '1.1.0.0'), packageFamilyName: 'OpenAI.Codex_fixture', packageFullName: 'OpenAI.Codex_1.1.0.0_x64__fixture' };
  const env = await setup(t, [codex], { resolveInstallation: async () => installation }), manager = env.make();
  env.state.roots = [codexRoot];
  const file = path.join(env.root, '.aimix-local/lifecycle-operations/codex-desktop.json');
  await fs.mkdir(path.dirname(file), { recursive: true });
  const state = { version: 1, id: codex.id, action: 'close', state: 'unknown', requestId: 'old-close-upgrade', launcher: null, closeTargets: [codexRoot], errorCode: 'PROCESS_CLOSE_TIMEOUT' };
  await fs.writeFile(file, JSON.stringify(state));
  const blocked = (await manager.status()).applications[0];
  assert.equal(blocked.state, 'error'); assert.equal(blocked.errorCode, 'CODEX_UPGRADE_RESTART_PENDING');
  assert.equal(blocked.canStart, false); assert.equal(blocked.canClose, false);
  assert.deepEqual(JSON.parse(await fs.readFile(file, 'utf8')), state);
  await assert.rejects(manager.connectionIdentity(), { code: 'CODEX_UPGRADE_RESTART_PENDING' });
  await assert.rejects(manager.start(codex.id, { requestId: 'do-not-double-start' }), { code: 'CODEX_UPGRADE_RESTART_PENDING' });
  env.state.roots = [{ ...codexRoot, pid: 3333, createdAt: '134000000000000333', exe: installation.executable }];
  const recovered = (await manager.status()).applications[0];
  assert.equal(recovered.state, 'running'); assert.equal(recovered.errorCode, undefined);
  assert.equal(JSON.parse(await fs.readFile(file, 'utf8')).state, 'closed');
  assert.equal(env.calls.some(call => call.operation !== 'status'), false);
});

test('a changed original shortcut remains blocked after resolving a valid Codex upgrade', async t => {
  const installation = { registered: true, executable: codex.executable.replace('1.0.0.0', '1.1.0.0'), packageFamilyName: 'OpenAI.Codex_fixture', packageFullName: 'OpenAI.Codex_1.1.0.0_x64__fixture' };
  const env = await setup(t, [codex], { resolveInstallation: async () => installation,
    verifySource: async () => { throw Object.assign(new Error('shortcut changed'), { code: 'LIFECYCLE_FILE_CHANGED' }); } });
  const manager = env.make(), app = (await manager.status()).applications[0];
  assert.equal(app.state, 'error'); assert.equal(app.errorCode, 'LIFECYCLE_FILE_CHANGED'); assert.equal(app.canStart, false);
  await assert.rejects(manager.start(codex.id, { requestId: 'no-unverified-shortcut' }), { code: 'LIFECYCLE_FILE_CHANGED' });
  assert.equal(env.calls.some(call => call.operation !== 'status'), false);
});

test('missing launch files identify the binding to repair while a missing Codex executable still retries registration', async t => {
  const { root } = await setup(t);
  const entry = { ...codex, shortcut: path.join(root, 'Codex.lnk'), launchScript: path.join(root, 'Start.ps1'),
    executable: path.join(root, 'WindowsApps', 'OpenAI.Codex_1.0.0.0_x64__fixture', 'app', 'ChatGPT.exe') };
  const installation = { registered: true, executable: entry.executable, packageFamilyName: 'OpenAI.Codex_fixture', packageFullName: 'OpenAI.Codex_1.0.0.0_x64__fixture' };
  let registrations = 0;
  const manager = new AppLifecycleManager({ projectRoot: root, sources: [entry], resolveInstallation: async () => { registrations++; return installation; },
    invokeNative: async () => assert.fail('unverified launch files cannot reach native operations') });
  async function expectBlocked(code, lookups) {
    const previous = registrations;
    const [app] = (await manager.status()).applications;
    assert.equal(app.state, 'error'); assert.equal(app.errorCode, code);
    assert.equal(app.canStart, false); assert.equal(app.canShow, false); assert.equal(app.canClose, false);
    assert.equal(registrations - previous, lookups);
  }
  await expectBlocked('LIFECYCLE_SHORTCUT_MISSING', 1);
  await fs.writeFile(entry.shortcut, 'link');
  await expectBlocked('LIFECYCLE_SCRIPT_MISSING', 1);
  await fs.writeFile(entry.launchScript, 'script');
  await expectBlocked('ENOENT', 2);
});

test('successive Store upgrades retain the last observed version across bridge restarts before any pipe binding exists', async t => {
  const install = version => ({ registered: true, executable: codex.executable.replace('1.0.0.0', version), packageFamilyName: 'OpenAI.Codex_fixture', packageFullName: `OpenAI.Codex_${version}_x64__fixture` });
  let installation = install('1.1.0.0');
  const env = await setup(t, [codex], { resolveInstallation: async () => installation });
  env.state.roots = [{ ...codexRoot, exe: installation.executable }];
  assert.equal((await env.make().status()).applications[0].state, 'running');
  const stateFile = path.join(env.root, '.aimix-local/lifecycle-operations/codex-desktop.json');
  assert.equal(JSON.parse(await fs.readFile(stateFile, 'utf8')).observedExecutable, installation.executable);
  installation = install('1.2.0.0');
  const restarted = env.make(), info = (await restarted.status()).applications[0];
  assert.equal(info.state, 'error'); assert.equal(info.errorCode, 'CODEX_UPGRADE_RESTART_PENDING'); assert.equal(info.canStart, false);
  await assert.rejects(restarted.connectionIdentity(), { code: 'CODEX_UPGRADE_RESTART_PENDING' });
  assert.equal(env.calls.some(call => call.operation !== 'status'), false);
  env.state.roots = [{ ...codexRoot, pid: 3333, exe: installation.executable }];
  assert.equal((await restarted.status()).applications[0].state, 'running');
  assert.equal(JSON.parse(await fs.readFile(stateFile, 'utf8')).observedExecutable, installation.executable);
});

test('an existing desktop binding protects an intermediate version that the original lifecycle configuration never named', async t => {
  const installation = { registered: true, executable: codex.executable.replace('1.0.0.0', '1.2.0.0'), packageFamilyName: 'OpenAI.Codex_fixture', packageFullName: 'OpenAI.Codex_1.2.0.0_x64__fixture' };
  const env = await setup(t, [codex], { resolveInstallation: async () => installation });
  const intermediate = codex.executable.replace('1.0.0.0', '1.1.0.0');
  await fs.writeFile(path.join(env.root, '.aimix-local/codex-desktop.json'), JSON.stringify({ enabled: true, binding: { executable: intermediate } }));
  env.state.roots = [{ ...codexRoot, exe: intermediate }];
  const info = (await env.make().status()).applications[0];
  assert.equal(info.state, 'error'); assert.equal(info.errorCode, 'CODEX_UPGRADE_RESTART_PENDING');
  assert.ok(env.calls.some(call => call.operation === 'status' && call.executable === intermediate));
  assert.equal(env.calls.some(call => call.operation !== 'status'), false);
});

test('an uncertain close settles to stopped only after the application is verifiably gone, without repeating the close', async t => {
  const env = await setup(t, [codex]), manager = env.make();
  env.state.roots = [codexRoot];
  env.state.closeError = Object.assign(new Error('a child refused termination'), { code: 'PROCESS_CLOSE_FAILED', uncertain: true });
  await assert.rejects(manager.close(codex.id, { requestId: 'close-uncertain-1' }), failure => failure.uncertain === true);
  let info = (await manager.status()).applications[0];
  assert.equal(info.state, 'unknown'); assert.equal(info.canStart, false); assert.equal(info.errorCode, 'PROCESS_CLOSE_FAILED');
  env.state.roots = [];
  info = (await manager.status()).applications[0];
  assert.equal(info.state, 'stopped'); assert.equal(info.canStart, true); assert.equal(info.errorCode, undefined);
  assert.equal(env.calls.filter(call => call.operation === 'close').length, 1);
  const reboot = env.make(); assert.equal((await reboot.status()).applications[0].state, 'stopped');
});

test('a legacy close keeps named children unresolved after the main app exits until every watched PID is gone', async t => {
  const env = await setup(t, [codex]), manager = env.make();
  env.state.roots = [codexRoot];
  env.state.closeError = Object.assign(new Error('still exiting'), { code: 'PROCESS_CLOSE_TIMEOUT', uncertain: true, lingering: [{ pid: 4242, name: 'codex-helper.exe' }] });
  env.state.watchAlive = [{ pid: 4242, createdAt: '134000000000004242' }];
  await assert.rejects(manager.close(codex.id, { requestId: 'close-lingering-1' }), failure => failure.uncertain === true);
  let info = (await manager.status()).applications[0];
  assert.equal(info.state, 'unknown'); assert.deepEqual(info.lingering, [{ pid: 4242, name: 'codex-helper.exe' }]);
  env.state.roots = [];
  info = (await manager.status()).applications[0];
  assert.equal(info.state, 'unknown'); assert.equal(info.canStart, false); assert.equal(info.canClose, false);
  assert.deepEqual(info.lingering, [{ pid: 4242, name: 'codex-helper.exe' }]);
  await assert.rejects(manager.close(codex.id, { requestId: 'do-not-close-reused-pid' }), { code: 'APP_CLOSE_UNCONFIRMED' });
  env.state.watchAlive = [];
  info = (await manager.status()).applications[0];
  assert.equal(info.state, 'stopped'); assert.equal(info.lingering, undefined);
  const saved = JSON.parse(await fs.readFile(path.join(env.root, '.aimix-local', 'lifecycle-operations', codex.id + '.json'), 'utf8'));
  assert.equal(saved.lingering, undefined); assert.equal(env.calls.filter(call => call.operation === 'close').length, 1);
});

test('exact residual child identities survive restart and PID reuse completes only the old close without terminating the new process', async t => {
  const env = await setup(t, [codex]), manager = env.make(); env.state.roots = [codexRoot];
  const watch = { pid: 4242, createdAt: '134000000000004242' };
  env.state.closeError = Object.assign(new Error('child pending'), { code: 'PROCESS_CLOSE_TIMEOUT', uncertain: true, closeWatch: [watch], lingering: [{ pid: watch.pid, name: 'worker.exe' }] });
  env.state.watchAlive = [watch];
  await assert.rejects(manager.close(codex.id, { requestId: 'exact-residual-close' }));
  env.state.roots = [];
  const restarted = env.make();
  assert.equal((await restarted.status()).applications[0].state, 'unknown');
  env.state.watchAlive = [{ ...watch, createdAt: '134000000000004243' }];
  assert.equal((await restarted.status()).applications[0].state, 'stopped');
  assert.equal(env.calls.filter(call => call.operation === 'close').length, 1);
  const saved = JSON.parse(await fs.readFile(path.join(env.root, '.aimix-local/lifecycle-operations/codex-desktop.json')));
  assert.equal(saved.state, 'closed'); assert.equal(saved.closeWatch, undefined);
});

test('a close rejected before any termination attempt stays retryable and never leaves an incomplete-close block', async t => {
  const env = await setup(t, [codex]), manager = env.make(); env.state.roots = [codexRoot];
  env.state.closeError = Object.assign(new Error('preflight denied'), { code: 'PROCESS_CLOSE_DENIED', uncertain: false, terminationAttempted: false, closeWatch: [], closeWatchIncomplete: true });
  await assert.rejects(manager.close(codex.id, { requestId: 'unattempted-close-1' }), failure => failure.uncertain === false);
  const running = (await manager.status()).applications[0];
  assert.equal(running.state, 'running'); assert.equal(running.canClose, true);
  const file = path.join(env.root, '.aimix-local/lifecycle-operations/codex-desktop.json');
  const saved = JSON.parse(await fs.readFile(file, 'utf8'));
  assert.equal(saved.state, 'failed'); assert.equal(saved.closeWatchIncomplete, undefined);
  env.state.roots = [];
  assert.equal((await env.make().status()).applications[0].state, 'stopped');
  env.state.roots = [codexRoot]; env.state.closeError = null;
  assert.equal((await manager.close(codex.id, { requestId: 'explicit-retry-close-2' })).code, 'APP_CLOSED');
  assert.equal(env.calls.filter(call => call.operation === 'close').length, 2);
});

test('late unknown parent and child PIDs both have to exit before a partially attempted close settles', async t => {
  const env = await setup(t, [codex]), manager = env.make(); env.state.roots = [codexRoot];
  const watch = [{ pid: 4242, createdAt: null }, { pid: 4243, createdAt: null }];
  env.state.closeError = Object.assign(new Error('late parent denied'), { code: 'PROCESS_CLOSE_DENIED', uncertain: true, terminationAttempted: true, closeWatch: watch });
  env.state.watchAlive = watch.map(item => ({ ...item, createdAt: '134000000000004242' }));
  await assert.rejects(manager.close(codex.id, { requestId: 'late-denied-parent' }), failure => failure.uncertain === true);
  env.state.roots = []; env.state.watchAlive.shift();
  assert.equal((await env.make().status()).applications[0].state, 'unknown');
  env.state.watchAlive = [];
  assert.equal((await env.make().status()).applications[0].state, 'stopped');
  assert.equal(env.calls.filter(call => call.operation === 'close').length, 1);
});

test('the native wrapper keeps lingering diagnostics only as a PID and a plain file name', async () => {
  const { EventEmitter } = require('node:events'), { PassThrough } = require('node:stream');
  const run = (lingering, closeWatch) => callNative({ operation: 'close' }, { pythonPath: 'python', spawnProcess: () => {
    const child = new EventEmitter(); child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.stdin = new PassThrough(); child.kill = () => {};
    child.stdin.on('finish', () => { child.stdout.once('end', () => child.emit('close', 2)); child.stdout.end(JSON.stringify({ ok: false, code: 'PROCESS_CLOSE_TIMEOUT', uncertain: true, lingering, closeWatch })); });
    return child;
  } }).then(() => assert.fail('a failed close resolved'), failure => failure);
  const named = await run([{ pid: 4242, name: 'codex-helper.exe', commandLine: 'secret --token x' }]);
  assert.equal(named.code, 'PROCESS_CLOSE_TIMEOUT'); assert.equal(named.uncertain, true);
  assert.deepEqual(named.lingering, [{ pid: 4242, name: 'codex-helper.exe' }]);
  for (const unsafe of [[{ pid: 4242, name: 'C:\\Users\\x\\codex.exe' }], [{ pid: -1, name: 'x.exe' }], [], 'codex.exe', Array(17).fill({ pid: 1, name: 'x.exe' })])
    assert.equal((await run(unsafe)).lingering, undefined, JSON.stringify(unsafe).slice(0, 80));
  const watched = await run([{ pid: 4242, name: 'worker.exe' }], [{ pid: 4242, createdAt: '134000000000004242', exe: 'private path', commandLine: 'private command' }]);
  assert.deepEqual(watched.closeWatch, [{ pid: 4242, createdAt: '134000000000004242' }]);
  for (const unsafe of [[{ pid: -1, createdAt: '123' }], [{ pid: 1, createdAt: 'bad' }], Array(257).fill({ pid: 1, createdAt: '123' })]) {
    const result = await run([{ pid: 4242, name: 'worker.exe' }], unsafe);
    assert.equal(result.closeWatch, undefined); assert.equal(result.closeWatchIncomplete, true);
  }
});

test('an uncertain start is settled only by its own instance or its exited launcher', async t => {
  for (const outcome of ['instance', 'exited', 'waiting']) {
    const env = await setup(t), manager = env.make();
    env.state.roots = [identity];
    await manager.start(source.id, { requestId: 'uncertain-start-1' });
    const saved = path.join(env.root, '.aimix-local', 'lifecycle-operations', source.id + '.json');
    await fs.writeFile(saved, JSON.stringify({ ...JSON.parse(await fs.readFile(saved, 'utf8')), state: 'unknown', errorCode: 'LIFECYCLE_OUTCOME_UNKNOWN' }));
    if (outcome === 'instance') env.state.launched = [{ ...identity, pid: 1236, createdAt: '134000000000000003' }];
    if (outcome === 'exited') env.state.launcherAlive = false;
    const info = (await env.make().status()).applications[0];
    assert.equal(info.state, { instance: 'running', exited: 'running', waiting: 'unknown' }[outcome], outcome);
    assert.equal(info.canStart, outcome !== 'waiting', outcome);
    if (outcome === 'exited') assert.equal(info.errorCode, 'LAUNCHER_EXITED');
    assert.equal(env.calls.filter(call => call.operation === 'start').length, 1);
  }
});

test('a Claude start that cannot progress stops blocking after the settle window, but never while its prompt is still answerable', async t => {
  // The launcher stays open (for example on a failed proxy check) and never
  // shows the project prompt or a CLI.
  const stalled = await setup(t), quiet = stalled.make();
  stalled.state.roots = [identity];
  await quiet.start(source.id, { requestId: 'never-prompts-1' });
  stalled.clock.now += 119000;
  assert.equal((await quiet.status()).applications[0].state, 'starting');
  stalled.clock.now += 2000;
  const settled = (await quiet.status()).applications[0];
  assert.equal(settled.state, 'running'); assert.equal(settled.windows, 1); assert.equal(settled.canStart, true); assert.equal(settled.errorCode, 'START_UNCONFIRMED');
  assert.equal(stalled.calls.filter(call => call.operation === 'start').length, 1);
  // An answerable project prompt keeps the start pending however long it waits.
  const waiting = await setup(t), patient = waiting.make();
  await patient.start(source.id, { requestId: 'prompt-waits-1' });
  waiting.state.defaultPrompt = true; waiting.clock.now += 600000;
  await assert.rejects(patient.start(source.id, { requestId: 'prompt-waits-2' }), { code: 'APP_START_PENDING' });
  assert.equal(waiting.calls.filter(call => call.operation === 'start').length, 1);
  await patient.status();
  assert.equal(waiting.calls.filter(call => call.operation === 'accept-default').length, 1);
  assert.equal((await patient.status()).applications[0].state, 'running');
});

test('close uses fresh exact identities and preserves the bridge plus other configured applications', async t => {
  const env = await setup(t, [source, codex]), manager = env.make(); env.state.roots = [identity];
  const closed = await manager.close(source.id, { requestId: 'close-exact-001' });
  assert.equal(closed.code, 'APP_CLOSED');
  const command = env.calls.find(call => call.operation === 'close');
  assert.deepEqual(command.roots, [identity]); assert.ok(command.preservePids.includes(process.pid)); assert.deepEqual(command.preserveExecutables, [codex.executable]);
  assert.equal((await manager.close(source.id, { requestId: 'close-exact-001' })).deduplicated, true);
  assert.equal(env.calls.filter(call => call.operation === 'close').length, 1);
});

test('definite launch failure can be retried with a new ID while uncertain results are never replayed', async t => {
  const env = await setup(t), manager = env.make();
  env.state.error = Object.assign(new Error('not started'), { code: 'SHORTCUT_START_FAILED', uncertain: false });
  await assert.rejects(manager.start(source.id, { requestId: 'definite-failure' }), failure => failure.uncertain === false);
  assert.equal((await manager.status()).applications[0].canStart, true);
  env.state.error = Object.assign(new Error('unknown'), { code: 'LIFECYCLE_OUTCOME_UNKNOWN', uncertain: true });
  await assert.rejects(manager.start(source.id, { requestId: 'unknown-launch-1' }), failure => failure.uncertain === true);
  const unknown = (await manager.status()).applications[0]; assert.equal(unknown.canStart, false); assert.equal(unknown.canClose, true);
  env.state.error = null;
  await manager.start(source.id, { requestId: 'unknown-launch-1' });
  assert.equal(env.calls.filter(call => call.operation === 'start').length, 2);
  await manager.close(source.id, { requestId: 'review-absence-1' });
  assert.equal((await manager.status()).applications[0].canStart, true);
});

test('request IDs cannot cross accounts/actions and readonly connection identity never assists startup', async t => {
  const env = await setup(t), manager = env.make();
  await manager.start(source.id, { requestId: 'shared-request-01' });
  await assert.rejects(manager.close(source.id, { requestId: 'shared-request-01' }), { code: 'REQUEST_ID_CONFLICT' });
  env.state.defaultPrompt = true;
  assert.equal(await manager.connectionIdentity(source.id), null);
  assert.equal(env.calls.filter(call => call.operation === 'accept-default').length, 0);
});

test('show restores only the current exact application identity without start, Enter or termination', async t => {
  const env = await setup(t), manager = env.make(); env.state.roots = [identity];
  assert.equal((await manager.status()).applications[0].canShow, true);
  const result = await manager.show(source.id, { requestId: 'show-window-once' });
  assert.equal(result.visible, true); assert.equal(result.foreground, false); assert.equal(result.action, 'show');
  assert.deepEqual(env.calls.find(call => call.operation === 'show').target, identity);
  await manager.show(source.id, { requestId: 'show-window-once' });
  assert.equal(env.calls.filter(call => call.operation === 'show').length, 1);
  assert.equal(env.calls.some(call => ['start', 'accept-default', 'close'].includes(call.operation)), false);
  env.state.roots = [];
  assert.equal((await manager.status()).applications[0].canShow, false);
  await assert.rejects(manager.show(source.id, { requestId: 'show-missing-root' }), { code: 'APP_NOT_RUNNING' });
});

test('configuration command only reads the LNK and saves AImix fields, preserving other apps', async t => {
  const env = await setup(t), desktop = path.join(env.root, 'Desktop'), installation = path.join(env.root, 'install');
  await fs.mkdir(desktop); await fs.mkdir(installation); const project = path.join(env.root, 'project'); await fs.mkdir(project);
  const paths = { shortcut: path.join(desktop, 'Moss.lnk'), executable: path.join(installation, 'claude.exe'), pythonPath: path.join(installation, 'python.exe'),
    launcher: path.join(installation, 'pwsh.exe'), script: path.join(installation, 'Start.ps1') };
  await Promise.all(Object.values(paths).map(file => fs.writeFile(file, file)));
  const options = { projectRoot: env.root, id: 'pal-cli-lab', shortcut: paths.shortcut, executable: paths.executable, pythonPath: paths.pythonPath, defaultProject: project, apply: true };
  const result = await configureAppLifecycle(options, { desktopDirectories: [desktop], inspectShortcut: async () => ({ target: paths.launcher, arguments: '-NoProfile -File "' + paths.script + '"' }) });
  assert.equal(result.applicationStarted, false); assert.equal(result.applicationClosed, false);
  const saved = JSON.parse(await fs.readFile(path.join(env.root, '.aimix-local/lifecycle-sources.json')));
  assert.deepEqual(saved.excludedClients, ['claude-desktop']); assert.equal(saved.sources[0].shortcutSha256, await fileHash(paths.shortcut));
  assert.equal(saved.sources[0].launchScriptSha256, await fileHash(paths.script));
});

test('closing one Claude window passes only its exact identity, keeps the others and the account record, and is deduplicated', async t => {
  const env = await setup(t), manager = env.make(), other = { ...identity, pid: 1235, createdAt: '134000000000000002' };
  env.state.roots = [identity, other];
  const statePath = path.join(env.root, '.aimix-local', 'lifecycle-operations', source.id + '.json');
  await manager.status(); const recordBefore = await fs.readFile(statePath, 'utf8').catch(() => null);
  const closed = await manager.closeWindow(source.id, { requestId: 'close-window-one', target: identity, consolePids: [4000, identity.pid] });
  assert.equal(closed.code, 'WINDOW_CLOSED'); assert.equal(closed.launcherClosed, true);
  const call = env.calls.find(value => value.operation === 'close-window');
  assert.deepEqual(call.target, identity); assert.deepEqual(call.consolePids, [4000, identity.pid]);
  assert.equal(call.executable, source.executable); assert.equal(call.launcherExecutable, source.launcherExecutable);
  assert.ok(call.preservePids.includes(process.pid)); assert.deepEqual(call.preserveExecutables, []);
  assert.deepEqual(env.state.roots, [other], 'the other window stays');
  assert.equal(await fs.readFile(statePath, 'utf8').catch(() => null), recordBefore, 'the account lifecycle record is untouched');
  assert.equal((await manager.closeWindow(source.id, { requestId: 'close-window-one', target: identity, consolePids: [4000, identity.pid] })).deduplicated, true);
  await assert.rejects(manager.closeWindow(source.id, { requestId: 'close-window-one', target: other, consolePids: [other.pid] }), { code: 'REQUEST_ID_CONFLICT' });
  assert.equal(env.calls.filter(value => value.operation === 'close-window').length, 1);
  assert.equal(env.calls.some(value => ['close', 'start'].includes(value.operation)), false);
  const info = (await manager.status()).applications[0];
  assert.equal(info.windows, 1); assert.equal(info.canStart, true);
});

test('window close refuses the desktop app, foreign executables and malformed identities, and reports native uncertainty without retrying', async t => {
  const env = await setup(t, [source, codex]), manager = env.make();
  await assert.rejects(manager.closeWindow(codex.id, { requestId: 'close-codex-001', target: codexRoot, consolePids: [codexRoot.pid] }), { code: 'APP_WINDOW_CLOSE_UNSUPPORTED' });
  await assert.rejects(manager.closeWindow(source.id, { requestId: 'close-foreign-01', target: { ...identity, exe: 'C:\\fixture\\moss\\claude.exe' }, consolePids: [identity.pid] }), { code: 'INVALID_CLOSE_TARGET' });
  await assert.rejects(manager.closeWindow(source.id, { requestId: 'close-members-1', target: identity, consolePids: [4000] }), { code: 'INVALID_CLOSE_TARGET' });
  await assert.rejects(manager.closeWindow(source.id, { requestId: 'close-extra-01', target: { ...identity, sessionFile: 'C:\\x.jsonl' }, consolePids: [identity.pid] }), { code: 'LIFECYCLE_IDENTITY_INVALID' });
  assert.equal(env.calls.some(value => value.operation === 'close-window'), false);
  env.state.roots = [identity];
  env.state.closeWindowError = Object.assign(new Error('child refused termination'), { code: 'PROCESS_CLOSE_FAILED', uncertain: true });
  await assert.rejects(manager.closeWindow(source.id, { requestId: 'close-uncertain', target: identity, consolePids: [identity.pid] }),
    failure => failure.code === 'PROCESS_CLOSE_FAILED' && failure.uncertain === true);
  env.state.closeWindowError = null;
  assert.equal((await manager.closeWindow(source.id, { requestId: 'close-uncertain', target: identity, consolePids: [identity.pid] })).deduplicated, true, 'an uncertain request is never replayed');
  assert.equal(env.calls.filter(value => value.operation === 'close-window').length, 1);
  assert.equal((await manager.closeWindow(source.id, { requestId: 'close-retry-new', target: identity, consolePids: [identity.pid] })).code, 'WINDOW_CLOSED', 'a new explicit request may retry');
});

test('status checks every configured application at the same time, keeps their order, and still serializes one application', async t => {
  const env = await setup(t, [source, codex]);
  // Every status helper waits until both applications are inside one; a
  // one-by-one scan can never get the second helper started.
  let inside = 0, opened, hold = true; const all = new Promise(resolve => { opened = resolve; });
  const active = new Map(); let sameApplicationOverlap = false;
  const manager = new AppLifecycleManager({ projectRoot: env.root, sources: [source, codex], verifySource: async () => {}, resolveInstallation: async () => null,
    invokeNative: async request => {
      assert.equal(request.operation, 'status');
      if (active.get(request.executable)) sameApplicationOverlap = true;
      active.set(request.executable, true);
      try {
        if (hold) {
          if (++inside === 2) opened();
          let timer;
          try { await Promise.race([all, new Promise((resolve, reject) => { timer = setTimeout(() => reject(Object.assign(new Error('applications were checked one after another'), { code: 'TEST_SERIAL_STATUS' })), 1500); })]); }
          finally { clearTimeout(timer); }
        } else await new Promise(resolve => setTimeout(resolve, 5));
        return { ok: true, code: 'LIFECYCLE_STATUS', roots: [], launcherAlive: false, launched: [], defaultPrompt: false };
      } finally { active.set(request.executable, false); }
    } });
  const result = await manager.status();
  assert.deepEqual(result.applications.map(app => [app.id, app.state, app.errorCode]), [['pal-cli-lab', 'stopped', undefined], ['codex-desktop', 'stopped', undefined]]);
  hold = false;
  const [left, right, identity] = await Promise.all([manager.status(), manager.status(), manager.connectionIdentity()]);
  assert.deepEqual(left.applications.map(app => app.id), right.applications.map(app => app.id)); assert.equal(identity, null);
  assert.equal(sameApplicationOverlap, false, 'two checks of one application never run at once');
});

test('a cached registration reuses the proof that an older Codex version has exited, and every fresh path checks it again', async t => {
  const installation = { registered: true, executable: codex.executable.replace('1.0.0.0', '1.1.0.0'), packageFamilyName: 'OpenAI.Codex_fixture', packageFullName: 'OpenAI.Codex_1.1.0.0_x64__fixture' };
  let registrations = 0;
  const env = await setup(t, [codex], { resolveInstallation: async () => { registrations++; return installation; } }), manager = env.make();
  const current = { ...codexRoot, exe: installation.executable };
  const checks = executable => env.calls.filter(call => call.operation === 'status' && call.executable === executable).length;
  env.state.roots = [current];
  assert.equal((await manager.status()).applications[0].state, 'running'); assert.equal(checks(codex.executable), 1);
  await manager.status(); assert.deepEqual((await manager.connectionIdentity()).identity, current); await manager.status();
  assert.equal(registrations, 1); assert.equal(checks(codex.executable), 1, 'cached reads start no further helper for the exited version');
  assert.equal(checks(installation.executable), 4, 'the current application is still checked on every read');
  await manager.show(codex.id, { requestId: 'fresh-old-version-check' });
  assert.equal(registrations, 2); assert.equal(checks(codex.executable), 2, 'an explicit operation checks the older version again');
  // The registered path showing no process is never settled from the cache:
  // the fresh pass finds the old window and keeps the restart-pending block.
  env.state.roots = [codexRoot];
  const blocked = (await manager.status()).applications[0];
  assert.equal(blocked.state, 'error'); assert.equal(blocked.errorCode, 'CODEX_UPGRADE_RESTART_PENDING'); assert.equal(checks(codex.executable), 3);
  await assert.rejects(manager.connectionIdentity(), { code: 'CODEX_UPGRADE_RESTART_PENDING' }); assert.equal(checks(codex.executable), 4);
  env.state.roots = [current];
  assert.equal((await manager.status()).applications[0].state, 'running'); assert.equal(checks(codex.executable), 5);
  env.clock.now += 59999; await manager.status(); assert.equal(checks(codex.executable), 5);
  env.clock.now += 1; await manager.status(); assert.equal(checks(codex.executable), 6, 'the proof expires with the registration it was taken under');
  assert.equal(env.calls.some(call => !['status', 'show'].includes(call.operation)), false);
});

test('a packaged desktop start whose launcher exited before identification stops blocking the next start', async t => {
  const env = await setup(t, [codex]), manager = env.make();
  const file = path.join(env.root, '.aimix-local/lifecycle-operations/codex-desktop.json');
  await fs.mkdir(path.dirname(file), { recursive: true });
  // The shell that activates a packaged app exits at once; no launcher identity was recorded.
  await fs.writeFile(file, JSON.stringify({ version: 1, id: codex.id, action: 'start', state: 'starting', requestId: 'packaged-start-1',
    launcher: null, promptAttempted: false, startedAt: env.clock.now }));
  let current = (await manager.status()).applications[0];
  assert.equal(current.state, 'starting'); assert.equal(current.canStart, false);
  env.clock.now += 121000;
  current = (await manager.status()).applications[0];
  assert.equal(current.state, 'stopped'); assert.equal(current.canStart, true); assert.equal(current.errorCode, 'START_UNCONFIRMED');
  assert.equal(JSON.parse(await fs.readFile(file, 'utf8')).state, 'failed');
  assert.equal(env.calls.some(call => call.operation !== 'status'), false, 'settling never starts or closes anything');
});

test('a packaged desktop that appears late is reported running, not failed', async t => {
  const env = await setup(t, [codex]), manager = env.make();
  const file = path.join(env.root, '.aimix-local/lifecycle-operations/codex-desktop.json');
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, JSON.stringify({ version: 1, id: codex.id, action: 'start', state: 'starting', requestId: 'packaged-start-2',
    launcher: null, promptAttempted: false, startedAt: env.clock.now }));
  env.clock.now += 121000; env.state.roots = [codexRoot];
  const current = (await manager.status()).applications[0];
  assert.equal(current.state, 'running');
});
