'use strict';

// The current Claude Code installation (ClaudeStrictLocal) keeps a versioned
// CLI under apps\claude-code\<version> and its account under account-main, and
// its launch script takes the project as -ProjectPath instead of Read-Host.
// Everything here is synthetic; no shortcut target, AI or helper is started.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { validateClaudePresets } = require('../bridge/claude-presets.cjs');
const { AppLifecycleManager, validateSources } = require('../bridge/app-lifecycle.cjs');
const { validateCodexDesktopConfig } = require('../bridge/codex-desktop-manager.cjs');
const { workspacePath } = require('../bridge/codex-workspace.cjs');
const { claudePathForbiddenFor } = require('../bridge/claude-profile.cjs');

const digest = text => crypto.createHash('sha256').update(text).digest('hex');

async function temporary(t, prefix) {
  const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), prefix)));
  t.after(async () => {
    const resolved = await fs.realpath(directory);
    assert.equal(path.dirname(resolved), await fs.realpath(os.tmpdir()));
    assert.ok(path.basename(resolved).startsWith(prefix));
    await fs.rm(resolved, { recursive: true, force: true });
  });
  return directory;
}

async function strictInstall(t) {
  const root = await temporary(t, 'aimix-strict-local-');
  const install = path.join(root, 'ClaudeStrictLocal');
  const executable = path.join(install, 'apps', 'claude-code', '2.1.326', 'claude.exe');
  const configDir = path.join(install, 'account-main', 'config');
  const pythonPath = path.join(root, 'python.exe'), defaultPath = path.join(root, 'Desktop');
  for (const directory of [path.dirname(executable), configDir, defaultPath]) await fs.mkdir(directory, { recursive: true });
  await fs.writeFile(executable, 'never execute fixture'); await fs.writeFile(pythonPath, 'never execute fixture');
  return { root, install, executable, configDir, pythonPath, defaultPath,
    preset: { profileId: 'pal-cli-lab', label: 'Claude Pal', executable, configDir, pythonPath, defaultPath, cliOnly: true, autoBind: true } };
}

test('a versioned native install and its account configuration form one Claude preset', async t => {
  const env = await strictInstall(t);
  const [valid] = await validateClaudePresets([env.preset]);
  assert.equal(valid.executable, env.executable); assert.equal(valid.configDir, env.configDir);
  // The CLI and configuration must still belong to the same installation.
  const other = path.join(env.root, 'Elsewhere', 'account-main', 'config'); await fs.mkdir(other, { recursive: true });
  const loose = path.join(env.install, 'apps', 'claude-code', 'latest', 'claude.exe');
  await fs.mkdir(path.dirname(loose), { recursive: true }); await fs.writeFile(loose, 'fixture');
  const flat = path.join(env.install, 'claude-code', '2.1.326', 'claude.exe');
  await fs.mkdir(path.dirname(flat), { recursive: true }); await fs.writeFile(flat, 'fixture');
  const nested = path.join(env.install, 'account-main', 'nested', 'config'); await fs.mkdir(nested, { recursive: true });
  for (const changed of [{ configDir: other }, { executable: loose }, { executable: flat }, { configDir: nested }, { configDir: path.dirname(env.configDir) }]) {
    await assert.rejects(validateClaudePresets([{ ...env.preset, ...changed }]), { code: 'INVALID_CLAUDE_PRESET' });
  }
});

test('the retired spare-account profile and Codex never reach the current Claude installation', () => {
  const strict = 'C:\\Users\\Someone\\AppData\\Local\\ClaudeStrictLocal\\account-main\\config';
  assert.equal(claudePathForbiddenFor('pal-cli-lab', strict), false);
  assert.equal(claudePathForbiddenFor('claude-spare', strict), true);
  assert.equal(workspacePath(strict), null);
  assert.equal(workspacePath('C:\\Users\\Someone\\Desktop\\示例说明目录'), 'C:\\Users\\Someone\\Desktop\\示例说明目录');
  const config = { version: 1, enabled: true, callerThreadId: '11111111-1111-4111-8111-111111111111', pipePath: '\\\\.\\pipe\\codex-app-tools-66666666-6666-4666-8666-666666666666',
    transcriptRoot: 'C:\\Users\\Someone\\AppData\\Local\\ClaudeStrictLocal\\account-main\\config\\projects', pythonPath: 'C:\\python.exe',
    binding: { pid: 1, executable: 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_1_x64__x\\app\\ChatGPT.exe', createdAt: '1', appToolsPipePath: '\\\\.\\pipe\\codex-app-tools-66666666-6666-4666-8666-666666666666' } };
  assert.throws(() => validateCodexDesktopConfig(config), { code: 'PROTECTED_CODEX_PATH' });
});

const lifecycleSource = { id: 'pal-cli-lab', label: 'Claude Pal', shortcut: 'C:\\fixture\\Desktop\\Claude.lnk', shortcutSha256: digest('link'),
  executable: 'C:\\fixture\\ClaudeStrictLocal\\apps\\claude-code\\2.1.326\\claude.exe', pythonPath: 'C:\\fixture\\python.exe',
  launcherExecutable: 'C:\\Program Files\\PowerShell\\7\\pwsh.exe', launchScript: 'C:\\fixture\\Start-ClaudeCode.ps1', launchScriptSha256: digest('script'),
  defaultProject: 'C:\\fixture\\ClaudeStrictLocal\\account-main\\projects', projectArgument: '-ProjectPath' };

test('only the Claude source may declare the one supported project parameter', () => {
  assert.equal(validateSources({ version: 1, sources: [lifecycleSource] })[0].projectArgument, '-ProjectPath');
  const { projectArgument, ...legacy } = lifecycleSource;
  assert.equal(validateSources({ version: 1, sources: [legacy] })[0].projectArgument, undefined);
  for (const changed of [{ projectArgument: '-Path' }, { projectArgument: '-ProjectPath; calc' }, { projectArgument: null }, { projectArgument: '-projectpath' }]) {
    assert.throws(() => validateSources({ version: 1, sources: [{ ...lifecycleSource, ...changed }] }), { code: 'INVALID_LIFECYCLE_SOURCE' });
  }
  const codex = { ...legacy, id: 'codex-desktop', shortcut: 'C:\\fixture\\Desktop\\Codex.lnk', executable: 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_1.0.0.0_x64__fixture\\app\\ChatGPT.exe',
    defaultProject: null, projectArgument: '-ProjectPath' };
  assert.throws(() => validateSources({ version: 1, sources: [codex] }), { code: 'INVALID_LIFECYCLE_SOURCE' });
});

test('a start with a chosen project passes it as the launch parameter and never answers a prompt', async t => {
  const base = path.join(__dirname, '.tmp'); await fs.mkdir(base, { recursive: true });
  const root = await fs.mkdtemp(path.join(base, 'strict-lifecycle-'));
  t.after(async () => { const real = await fs.realpath(root); const relative = path.relative(await fs.realpath(base), real); assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative)); await fs.rm(real, { recursive: true }); });
  await fs.mkdir(path.join(root, '.aimix-local'));
  const desktop = path.join(root, 'Desktop'); await fs.mkdir(path.join(desktop, 'sample'), { recursive: true });
  const target = { pid: 1234, exe: lifecycleSource.executable, createdAt: '134000000000000000' };
  const launcher = { pid: 4321, exe: lifecycleSource.launcherExecutable, createdAt: '134000000000000001' };
  const calls = []; let started = false;
  const invokeNative = async request => {
    calls.push(request);
    if (request.operation === 'status') return { ok: true, code: 'LIFECYCLE_STATUS', roots: started ? [target] : [], launcherAlive: started, launched: started && request.launcher ? [target] : [], defaultPrompt: false };
    if (request.operation === 'start') { started = true; return { ok: true, code: 'SHORTCUT_STARTED', launcher }; }
    assert.fail('unexpected native operation ' + request.operation);
  };
  const manager = new AppLifecycleManager({ projectRoot: root, sources: [lifecycleSource], invokeNative, verifySource: async () => {}, resolveInstallation: async () => null,
    desktopPath: desktop, prepareProject: async (source, plan) => ({ ...plan, created: false }) });
  const result = await manager.start('pal-cli-lab', { requestId: 'strict-start-0001', project: { mode: 'desktop', name: 'sample' } });
  assert.equal(result.code, 'APP_STARTED');
  const start = calls.find(call => call.operation === 'start');
  assert.equal(start.projectArgument, '-ProjectPath'); assert.equal(start.projectPath, path.join(desktop, 'sample'));
  assert.equal(calls.some(call => ['accept-default', 'select-project'].includes(call.operation)), false);
  // A start without a chosen project leaves the script's own default in place.
  started = false; calls.length = 0;
  const second = new AppLifecycleManager({ projectRoot: root, sources: [{ ...lifecycleSource, shortcut: 'C:\\fixture\\Desktop\\Other.lnk' }], invokeNative,
    verifySource: async () => {}, resolveInstallation: async () => null, desktopPath: desktop });
  await second.start('pal-cli-lab', { requestId: 'strict-start-0002' });
  const plain = calls.find(call => call.operation === 'start');
  assert.equal(Object.hasOwn(plain, 'projectArgument'), false); assert.equal(Object.hasOwn(plain, 'projectPath'), false);
});

// The PowerShell starter itself: Start-Process is shadowed, so the fixture
// shortcut's target can never run.
const shell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const helper = path.join(__dirname, '../bridge/native/start_shortcut.ps1');
const launcherExe = 'C:\\AImix-Owned-Mock\\pwsh.exe';
const wrapper = String.raw`
param([string]$Helper,[string]$Trace)
$ErrorActionPreference='Stop'
$global:AImixStarts=@()
function global:Start-Process {
    param([string]$FilePath,[string]$ArgumentList,[string]$WorkingDirectory,[string]$WindowStyle,[switch]$PassThru)
    $global:AImixStarts += ,@{file=$FilePath;arguments=$ArgumentList;directory=$WorkingDirectory;style=$WindowStyle}
    $fake=[pscustomobject]@{Id=123456;StartTime=[datetime]'2026-11-18T00:00:00Z';HasExited=$false}
    $fake|Add-Member ScriptMethod Refresh { }
    $fake|Add-Member ScriptMethod get_MainModule { [pscustomobject]@{FileName='C:\AImix-Owned-Mock\pwsh.exe'} }
    return $fake
}
try { & $Helper }
finally { [IO.File]::WriteAllText($Trace, (ConvertTo-Json -Compress -Depth 4 @{starts=$global:AImixStarts})) }
`;

async function shortcutCase(t, { target = launcherExe, scriptArgument, project, projectArgument = '-ProjectPath' } = {}) {
  const directory = await temporary(t, 'aimix-strict-shortcut-');
  const shortcut = path.join(directory, 'Claude Code.lnk'), launchScript = path.join(directory, 'Start-ClaudeCode.ps1');
  const projectDirectory = path.join(directory, 'Desktop', '示例 项目'); await fs.mkdir(projectDirectory, { recursive: true });
  await fs.writeFile(launchScript, "throw 'fixture must never run'\n");
  const argumentsText = scriptArgument ?? ('-NoLogo -NoProfile -NoExit -File "' + launchScript + '"');
  const make = spawnSync(shell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command',
    '$s=(New-Object -ComObject WScript.Shell).CreateShortcut($env:AIMIX_LNK);$s.TargetPath=$env:AIMIX_TARGET;$s.Arguments=$env:AIMIX_ARGS;$s.WorkingDirectory=$env:AIMIX_DIR;$s.Save()'],
    { env: { ...process.env, AIMIX_LNK: shortcut, AIMIX_TARGET: target, AIMIX_ARGS: argumentsText, AIMIX_DIR: directory }, encoding: 'utf8', windowsHide: true, timeout: 15000 });
  assert.equal(make.status, 0, make.stderr);
  const wrapperPath = path.join(directory, 'probe.ps1'), tracePath = path.join(directory, 'trace.json');
  await fs.writeFile(wrapperPath, '\ufeff' + wrapper);
  const request = { shortcut, shortcutSha256: digest(await fs.readFile(shortcut)), launchScript, launchScriptSha256: digest(await fs.readFile(launchScript)),
    launcherExecutable: launcherExe, windowStyle: 'Hidden', projectArgument, projectPath: project ?? projectDirectory };
  const result = spawnSync(shell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-File', wrapperPath, helper, tracePath],
    { input: JSON.stringify(request), encoding: 'utf8', windowsHide: true, timeout: 15000 });
  assert.ifError(result.error);
  const value = JSON.parse(result.stdout.trim().replace(/^\ufeff/, ''));
  const trace = JSON.parse(await fs.readFile(tracePath, 'utf8'));
  return { value, starts: [].concat(trace.starts || []), launchScript, projectDirectory, directory };
}

test('the starter runs the shortcut command line with only -ProjectPath added', { skip: process.platform !== 'win32' }, async t => {
  const { value, starts, launchScript, projectDirectory, directory } = await shortcutCase(t);
  assert.equal(value.ok, true, JSON.stringify(value)); assert.equal(value.code, 'SHORTCUT_STARTED');
  assert.equal(starts.length, 1);
  assert.equal(starts[0].file, launcherExe);
  assert.equal(starts[0].arguments, '-NoLogo -NoProfile -NoExit -File "' + launchScript + '" -ProjectPath "' + projectDirectory + '"');
  assert.equal(starts[0].directory, directory); assert.equal(starts[0].style, 'Hidden');
});

for (const [name, options] of [
  ['a different shortcut target', { target: 'C:\\AImix-Owned-Mock\\other.exe' }],
  ['arguments that do not end with the launch script', { scriptArgument: '-NoExit -File "C:\\elsewhere\\Start.ps1"' }],
  ['a project path ending in a backslash', { project: 'C:\\Users\\' }],
  ['a missing project folder', { project: 'C:\\AImix-Owned-Mock\\missing-project' }],
  ['another parameter name', { projectArgument: '-Command' }],
]) test('the starter refuses ' + name + ' before starting anything', { skip: process.platform !== 'win32' }, async t => {
  const { value, starts } = await shortcutCase(t, options);
  assert.equal(value.ok, false); assert.equal(value.code, 'LIFECYCLE_FILE_CHANGED'); assert.equal(value.uncertain, false);
  assert.equal(starts.length, 0);
});

test('the native helper rejects an unusable start project before launching', { skip: process.platform !== 'win32' }, async t => {
  const directory = await temporary(t, 'aimix-strict-native-');
  const base = { operation: 'start', executable: 'C:\\AImix-Owned-Mock\\claude.exe', shortcut: path.join(directory, 'missing.lnk'), shortcutSha256: '0'.repeat(64),
    launcherExecutable: launcherExe, launchScript: path.join(directory, 'missing.ps1'), launchScriptSha256: '0'.repeat(64) };
  for (const changed of [{ projectArgument: '-ProjectPath', projectPath: path.join(directory, 'absent') }, { projectArgument: '-ProjectPath', projectPath: directory + '\\' },
    { projectArgument: '-Command', projectPath: directory }, { projectPath: directory }]) {
    const result = spawnSync('python', ['-I', '-B', path.join(__dirname, '../bridge/native/lifecycle_bridge.py')],
      { input: JSON.stringify({ ...base, ...changed }) + '\n', encoding: 'utf8', windowsHide: true, timeout: 15000 });
    assert.deepEqual(JSON.parse(result.stdout), { ok: false, code: 'INVALID_START_REQUEST' });
  }
});

test('reconfiguring the Claude preset replaces an entry whose old installation is gone', async t => {
  const { configureClaudePreset } = require('../tools/configure-claude-preset.cjs');
  const env = await strictInstall(t);
  const project = path.join(env.root, 'project'); await fs.mkdir(path.join(project, '.aimix-local'), { recursive: true });
  const removed = path.join(env.root, 'ClaudeCodeCLI-AccountX');
  const stale = { profileId: 'pal-cli-lab', label: 'Claude Pal', executable: path.join(removed, 'bin', 'claude.exe'), configDir: path.join(removed, 'config'),
    pythonPath: env.pythonPath, defaultPath: env.defaultPath + path.sep, cliOnly: true, autoBind: true };
  const file = path.join(project, '.aimix-local', 'claude-presets.json');
  await fs.writeFile(file, JSON.stringify({ version: 1, presets: [stale] }));
  const options = { projectRoot: project, profileId: 'pal-cli-lab', executable: env.executable, configDir: env.configDir, pythonPath: env.pythonPath, defaultPath: env.defaultPath };
  assert.equal((await configureClaudePreset(options)).written, false);
  assert.deepEqual(JSON.parse(await fs.readFile(file, 'utf8')).presets, [stale]);
  assert.equal((await configureClaudePreset({ ...options, apply: true })).code, 'CLAUDE_PRESET_SAVED');
  const saved = JSON.parse(await fs.readFile(file, 'utf8')).presets;
  assert.equal(saved.length, 1); assert.equal(saved[0].executable, env.executable); assert.equal(saved[0].configDir, env.configDir);
  await fs.writeFile(file, JSON.stringify({ version: 1, presets: [stale], extra: true }));
  await assert.rejects(configureClaudePreset(options), { code: 'INVALID_ARGUMENTS' });
});
