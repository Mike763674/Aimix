'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { validateClaudePresets, loadClaudePresets } = require('../bridge/claude-presets.cjs');
const { AppLifecycleManager, loadLifecycleSources, validateSources } = require('../bridge/app-lifecycle.cjs');
const { configureClaudePreset } = require('../tools/configure-claude-preset.cjs');
const { configureAppLifecycle } = require('../tools/configure-app-lifecycle.cjs');

// Every executable and shortcut in this fixture is an ordinary text file.
async function fixture(t, { projectRoot: sharedRoot, profileId = 'claude-xx' } = {}) {
  const temp = await fs.realpath(os.tmpdir());
  const projectRoot = sharedRoot || await fs.mkdtemp(path.join(temp, 'aimix-xx-shortcut-'));
  if (!sharedRoot) t.after(async () => {
    const real = await fs.realpath(projectRoot);
    assert.equal(path.dirname(real), temp);
    assert.ok(path.basename(real).startsWith('aimix-xx-shortcut-'));
    await fs.rm(real, { recursive: true, force: true });
  });
  const line02 = profileId === 'claude-line02';
  const install = path.join(projectRoot, line02 ? 'ClaudeCode-Line02-Independent' : 'ClaudeCode-XX-Independent');
  const desktop = path.join(projectRoot, 'Desktop');
  const configDir = path.join(install, 'profile', 'config'), defaultProject = path.join(install, 'projects');
  const executable = path.join(install, 'bin', 'claude.exe'), pythonPath = path.join(projectRoot, 'python.exe');
  const launchScript = path.join(install, 'Start-ClaudeCode.ps1'), launcher = path.join(projectRoot, 'pwsh.exe');
  const shortcut = path.join(desktop, line02 ? '专线 02 · Claude Code.lnk' : 'XX 专线 · Claude Code.lnk');
  for (const directory of [path.join(projectRoot, '.aimix-local'), desktop, path.dirname(executable), configDir, defaultProject]) {
    await fs.mkdir(directory, { recursive: true });
  }
  for (const file of [executable, pythonPath, launchScript, launcher, shortcut]) await fs.writeFile(file, 'fixture only');
  const preset = { projectRoot, profileId, executable, configDir, pythonPath, defaultPath: defaultProject };
  const source = { projectRoot, id: profileId, executable, pythonPath, shortcut, defaultProject };
  const metadata = { target: launcher, arguments: '-NoLogo -NoProfile -File "' + launchScript + '"', workingDirectory: defaultProject };
  const dependencies = { desktopDirectories: [desktop], inspectShortcut: async () => metadata };
  return { projectRoot, install, desktop, preset, source, metadata, dependencies };
}

test('XX and Line02 coexist with separate launchers, project preflight and binding boundaries', async t => {
  const xx = await fixture(t);
  const line = await fixture(t, { projectRoot: xx.projectRoot, profileId: 'claude-line02' });
  const { bindClaudeControl } = require('../tools/bind-claude-control.cjs');
  const { claudePathForbiddenFor, claudeAccountLabel, isProtectedClaudePath } = require('../bridge/claude-profile.cjs');
  const expectedHash = require('node:crypto').createHash('sha256').update('fixture only').digest('hex');
  await configureClaudePreset({ ...xx.preset, apply: true });
  await configureClaudePreset({ ...line.preset, apply: true });
  await configureAppLifecycle({ ...xx.source, apply: true }, xx.dependencies);
  const lineSource = { ...line.source, apply: true, projectArgument: '-ProjectPath' };
  await assert.rejects(configureAppLifecycle(lineSource, { ...line.dependencies, xxProjectLauncherHash: expectedHash }),
    { code: 'INVALID_LIFECYCLE_ARGUMENTS' });
  await configureAppLifecycle(lineSource, { ...line.dependencies, line02ProjectLauncherHash: expectedHash });
  assert.deepEqual((await loadClaudePresets(xx.projectRoot)).map(preset => preset.profileId), ['claude-xx', 'claude-line02']);
  const sources = await loadLifecycleSources(xx.projectRoot);
  assert.deepEqual(sources.map(source => source.label), ['XX 专线', '专线 02']);
  const requests = [];
  const manager = new AppLifecycleManager({ projectRoot: xx.projectRoot, desktopPath: xx.desktop, sources, invokeNative: async request => {
    if (request.operation === 'status') return { ok: true, roots: [], launched: [], launcherAlive: false };
    assert.equal(request.operation, 'start');
    requests.push(request);
    return { ok: true, launcher: { pid: 101, exe: line.metadata.target, createdAt: '1000' } };
  } });
  const selected = path.join(xx.desktop, '项目 A');
  await fs.mkdir(selected);
  assert.equal((await manager.startOptions(xx.source.id)).projectSelection, 'fixed');
  const options = await manager.startOptions(lineSource.id);
  assert.deepEqual(options.desktopFolders, ['项目 A']);
  assert.equal(options.defaultProjectPath, lineSource.defaultProject);
  await manager.start(lineSource.id, { requestId: 'line02-existing-folder', project: { mode: 'existing-desktop', name: '项目 A' } });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].executable, line.preset.executable);
  assert.equal(requests[0].shortcut, lineSource.shortcut);
  assert.equal(requests[0].launchScript, path.join(line.install, 'Start-ClaudeCode.ps1'));
  assert.equal(requests[0].projectPath, selected);
  for (const [own, other] of [[xx, line], [line, xx]]) {
    const id = own.preset.profileId + '--' + 'a'.repeat(24);
    assert.equal(claudeAccountLabel(id), sources.find(source => source.id === own.preset.profileId).label);
    assert.equal(isProtectedClaudePath(own.preset.configDir), true);
    assert.equal(claudePathForbiddenFor(id, other.preset.configDir), true);
    const sessionFile = path.join(other.preset.configDir, 'projects', 'fixture', 'deb66049-0000-4000-8000-000000000011.jsonl');
    await assert.rejects(bindClaudeControl({ projectRoot: xx.projectRoot, profileId: id, executable: other.preset.executable,
      configDir: other.preset.configDir, sessionFile, pid: 301, approvedConsolePids: [301] },
      { validateDraft: () => assert.fail('foreign installation was inspected') }), { code: 'CLAUDE_PRESET_MISMATCH' });
    assert.throws(() => validateSources({ version: 1, sources: [{ ...sources.find(source => source.id === own.source.id),
      defaultProject: other.source.defaultProject }] }), { code: 'INVALID_LIFECYCLE_SOURCE' });
  }
});

test('both preset managers can load three fixture accounts while production ignores retired Pal', async () => {
  const { ClaudePresetManager } = require('../bridge/claude-preset-manager.cjs');
  const { ClaudeWindowManager } = require('../bridge/claude-window-manager.cjs');
  const accounts = ['pal-cli-lab', 'claude-xx', 'claude-line02'];
  const presets = accounts.map(profileId => ({ profileId, cliOnly: true, autoBind: true, label: profileId }));
  for (const Manager of [ClaudePresetManager, ClaudeWindowManager]) {
    for (const [projectRoot, expected] of [[path.join(__dirname, 'fixtures'), accounts], [path.join(__dirname, '..'), accounts.slice(1)]]) {
      const manager = new Manager({ projectRoot, presets, sessions: new Map(), controls: new Map(),
        createSession: () => assert.fail('loading preset metadata started a session') });
      assert.deepEqual([...manager.entries.keys()], expected);
      await manager.close();
    }
  }
});

test('the XX shortcut and its separate preset can be checked, applied and loaded alongside Pal', async t => {
  const { projectRoot, install, desktop, preset, source, metadata, dependencies } = await fixture(t);
  const pal = path.join(projectRoot, 'ClaudeCodeCLI-AccountX');
  const palExe = path.join(pal, 'bin', 'claude.exe'), palConfig = path.join(pal, 'config');
  await fs.mkdir(path.dirname(palExe), { recursive: true }); await fs.mkdir(palConfig);
  await fs.writeFile(palExe, 'fixture only');
  await configureClaudePreset({ ...preset, profileId: 'pal-cli-lab', executable: palExe, configDir: palConfig, defaultPath: desktop, apply: true });
  assert.equal((await configureClaudePreset(preset)).written, false);
  assert.equal((await configureAppLifecycle(source, dependencies)).written, false);
  assert.equal((await loadClaudePresets(projectRoot)).length, 1);
  assert.deepEqual(await loadLifecycleSources(projectRoot), []);
  await configureClaudePreset({ ...preset, apply: true });
  await configureAppLifecycle({ ...source, apply: true }, dependencies);
  const [existing, xx] = await loadClaudePresets(projectRoot);
  assert.equal(existing.executable, palExe);
  assert.equal(xx.profileId, 'claude-xx'); assert.equal(xx.configDir, preset.configDir);
  const [saved] = await loadLifecycleSources(projectRoot);
  assert.equal(saved.shortcut, source.shortcut); assert.equal(saved.label, 'XX 专线');
  assert.equal(saved.projectArgument, undefined);
  for (const changed of [{ defaultPath: desktop }, { configDir: palConfig }, { executable: palExe }]) {
    await assert.rejects(validateClaudePresets([{ ...xx, ...changed }]), { code: 'INVALID_CLAUDE_PRESET' });
  }
  for (const changed of [{ projectArgument: '-Other' }, { launchScript: path.join(install, 'Other.ps1') }, { defaultProject: desktop }]) {
    assert.throws(() => validateSources({ version: 1, sources: [{ ...saved, ...changed }] }), { code: 'INVALID_LIFECYCLE_SOURCE' });
  }
  for (const changed of [{ workingDirectory: desktop }, { arguments: metadata.arguments + ' --resume' }]) {
    await assert.rejects(configureAppLifecycle(source, { ...dependencies, inspectShortcut: async () => ({ ...metadata, ...changed }) }),
      { code: 'INVALID_LIFECYCLE_ARGUMENTS' });
  }
});

test('a XX window starts through the unchanged shortcut and never receives a project prompt response', async t => {
  const { projectRoot, desktop, source, dependencies } = await fixture(t);
  await configureAppLifecycle({ ...source, apply: true }, dependencies);
  const sources = await loadLifecycleSources(projectRoot), calls = [];
  const launcher = { pid: 101, exe: sources[0].launcherExecutable, createdAt: '1000' };
  const target = { pid: 102, exe: source.executable, createdAt: '1001' };
  let ready = false;
  const manager = new AppLifecycleManager({ projectRoot, desktopPath: desktop, sources, invokeNative: async request => {
    calls.push(request);
    if (request.operation === 'start') return { ok: true, launcher };
    if (request.operation === 'status') {
      return { ok: true, roots: ready ? [target] : [], launched: ready ? [target] : [], launcherAlive: !!request.launcher, defaultPrompt: true };
    }
    if (request.operation === 'project-trust' && request.apply === false) return { editorReady: true };
    assert.fail('unexpected native action ' + request.operation);
  } });
  assert.deepEqual(await manager.startOptions('claude-xx'), { id: 'claude-xx', projectSelection: 'fixed',
    defaultProjectPath: source.defaultProject, defaultProjectName: 'projects', canCreate: false });
  assert.throws(() => manager.start('claude-xx', { requestId: 'xx-arbitrary-path', project: { mode: 'desktop', name: 'Elsewhere' } }), { code: 'APP_PROJECT_FIXED' });
  assert.equal(calls.length, 0);
  assert.throws(() => manager.start('claude-xx', { requestId: 'xx-existing-name', project: { mode: 'existing-desktop', name: 'Elsewhere' } }), { code: 'APP_PROJECT_FIXED' });
  const result = await manager.start('claude-xx', { requestId: 'xx-fixed-default', project: { mode: 'default' }, trustSelectedProject: true });
  assert.equal(result.code, 'APP_STARTING');
  const start = calls.find(request => request.operation === 'start');
  assert.equal(start.shortcut, source.shortcut); assert.equal(start.additional, true);
  assert.equal(start.projectArgument, undefined); assert.equal(start.projectPath, undefined);
  assert.equal(calls.some(request => request.operation === 'status' && request.defaultProject), false);
  ready = true;
  const { applications } = await manager.status();
  assert.equal(applications[0].state, 'running'); assert.equal(applications[0].canStart, true);
  assert.equal(applications[0].trustState, 'not-required');
});

test('XX project selection needs an explicitly registered upgraded launcher and uses the original shortcut arguments', async t => {
  const { projectRoot, source, desktop, metadata, dependencies } = await fixture(t);
  const input = { ...source, projectArgument: '-ProjectPath', apply: true };
  await assert.rejects(configureAppLifecycle(input, dependencies), { code: 'INVALID_LIFECYCLE_ARGUMENTS' });
  assert.deepEqual(await loadLifecycleSources(projectRoot), []);
  const expectedHash = require('node:crypto').createHash('sha256').update('fixture only').digest('hex');
  await configureAppLifecycle(input, { ...dependencies, xxProjectLauncherHash: expectedHash });
  const sources = await loadLifecycleSources(projectRoot);
  assert.equal(sources[0].projectArgument, '-ProjectPath');
  const calls = [];
  const manager = new AppLifecycleManager({ projectRoot, desktopPath: desktop, sources, invokeNative: async request => {
    calls.push(request);
    if (request.operation === 'status') return { ok: true, roots: [], launched: [], launcherAlive: !!request.launcher };
    assert.equal(request.operation, 'start');
    return { ok: true, launcher: { pid: 101, exe: metadata.target, createdAt: '1000' } };
  } });
  const dir = path.join(desktop, '项目 A');
  await fs.mkdir(path.join(dir, '子目录'), { recursive: true });
  assert.deepEqual(await manager.startOptions(source.id), { id: source.id, projectSelection: 'existing-desktop',
    desktopPath: desktop + path.sep, desktopFolders: ['项目 A'], defaultProjectPath: source.defaultProject, defaultProjectName: 'projects', canCreate: false });
  assert.throws(() => manager.start(source.id, { requestId: 'xx-manual-blocked', project: { mode: 'desktop', name: '新项目' } }), { code: 'START_PROJECT_INVALID' });
  assert.throws(() => manager.start(source.id, { requestId: 'xx-nested-blocked', project: { mode: 'existing-desktop', name: '项目 A/子目录' } }), { code: 'START_PROJECT_INVALID' });
  await assert.rejects(manager.start(source.id, { requestId: 'xx-missing-folder', project: { mode: 'existing-desktop', name: '不存在' } }), { code: 'START_PROJECT_MISSING' });
  await assert.rejects(fs.stat(path.join(desktop, '不存在')), { code: 'ENOENT' });
  await manager.start(source.id, { requestId: 'xx-existing-folder', project: { mode: 'existing-desktop', name: '项目 A' } });
  const start = calls.filter(request => request.operation === 'start');
  assert.equal(start.length, 1);
  assert.equal(start[0].shortcut, source.shortcut);
  assert.equal(start[0].launchScript, sources[0].launchScript);
  assert.equal(start[0].projectArgument, '-ProjectPath');
  assert.equal(start[0].projectPath, dir);
});

test('upgraded XX opens its default folder using the original shortcut with zero additional arguments', async t => {
  const { projectRoot, source, desktop, metadata, dependencies } = await fixture(t);
  await configureAppLifecycle({ ...source, apply: true }, dependencies);
  const [registered] = await loadLifecycleSources(projectRoot);
  const calls = [];
  const manager = new AppLifecycleManager({ projectRoot, desktopPath: desktop, sources: [{ ...registered, projectArgument: '-ProjectPath' }], invokeNative: async request => {
    if (request.operation === 'status') return { ok: true, roots: [], launched: [], launcherAlive: !!request.launcher };
    calls.push(request);
    return { ok: true, launcher: { pid: 101, exe: metadata.target, createdAt: '1000' } };
  } });
  await manager.start(source.id, { requestId: 'xx-upgraded-default', project: { mode: 'default' } });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].shortcut, source.shortcut);
  assert.equal(calls[0].projectArgument, undefined);
  assert.equal(calls[0].projectPath, undefined);
});

test('XX manual binding, restoration and native I/O stay inside the registered installation', async t => {
  const { projectRoot, install, preset } = await fixture(t);
  await configureClaudePreset({ ...preset, apply: true });
  const configured = (await loadClaudePresets(projectRoot))[0];
  const sessionId = 'deb66049-0000-4000-8000-000000000011';
  const other = path.join(projectRoot, 'elsewhere', path.basename(install));
  const sibling = { executable: path.join(other, 'bin', 'claude.exe'), configDir: path.join(other, 'profile', 'config') };
  const log = configDir => path.join(configDir, 'projects', 'fixture', sessionId + '.jsonl');
  const { bindClaudeControl } = require('../tools/bind-claude-control.cjs');
  const { validatePalSelection, validatePendingSelection } = require('../bridge/pal-preflight.cjs');
  const { invokeNative } = require('../bridge/pal-control-session.cjs');
  const { createBridgeServer } = require('../bridge/server.cjs');
  const noTargetAccess = () => assert.fail('foreign target was inspected');
  for (const profileId of ['claude-xx', 'claude-xx--' + '9'.repeat(24)]) {
    for (const paths of [
      { executable: path.join(install, 'projects', 'bin', 'claude.exe'), configDir: preset.configDir },
      { executable: preset.executable, configDir: sibling.configDir },
      { executable: path.join(install, path.basename(install), 'bin', 'claude.exe'),
        configDir: path.join(install, path.basename(install), 'profile', 'config') },
    ]) {
      const selection = { ...paths, pid: 301, createdAt: '1001', sessionId, sessionFile: log(paths.configDir) };
      const options = { profileId, resolvePath: noTargetAccess, stat: noTargetAccess };
      await assert.rejects(validatePalSelection(selection, options), { code: 'PROTECTED_PATH' });
      await assert.rejects(validatePendingSelection({ ...selection, sessionFile: null }, options), { code: 'PROTECTED_PATH' });
      assert.throws(() => invokeNative({ operation: 'check-editor', pid: 301, expectedExe: paths.executable,
        editorContext: { configDir: paths.configDir, sessionId } }, { profileId, allowInput: true, spawnProcess: noTargetAccess }),
      { code: paths.executable === preset.executable ? 'INVALID_EDITOR_CONTEXT' : 'PROTECTED_NATIVE_TARGET' });
    }
    const saved = { profileId, phase: 'read-only', pid: 301, createdAt: '1001', sessionId, sessionFile: log(sibling.configDir), ...sibling };
    await assert.rejects(bindClaudeControl({ projectRoot, profileId, pid: saved.pid, sessionFile: saved.sessionFile,
      ...sibling, approvedConsolePids: [saved.pid] }, { validateDraft: noTargetAccess }), { code: 'CLAUDE_PRESET_MISMATCH' });
    for (const claudePresets of [[], [configured]]) {
      const readSources = [{ id: profileId, mode: 'read-only', provider: 'claude', pythonPath: preset.pythonPath, binding: saved }];
      const app = createBridgeServer({ projectRoot, directory: path.join(projectRoot, '.aimix-lab', 'run'), claudePresets, readSources,
        controlSources: [{ id: profileId, mode: 'console-input', binding: saved, approvedConsolePids: [saved.pid] }], createControlSession: noTargetAccess });
      assert.equal(app.readOnlySessions.has(profileId), false);
      await app.close();
    }
  }
});
