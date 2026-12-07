'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { AppLifecycleManager, loadLifecycleSources } = require('../bridge/app-lifecycle.cjs');
const { loadClaudePresets } = require('../bridge/claude-presets.cjs');
const { ClaudeWindowManager } = require('../bridge/claude-window-manager.cjs');
const { ClaudeDirectControlSession } = require('../bridge/claude-direct-control-session.cjs');
const { configureClaudePreset } = require('../tools/configure-claude-preset.cjs');
const { configureAppLifecycle } = require('../tools/configure-app-lifecycle.cjs');

async function until(check, label, timeout = 8000) {
  const deadline = Date.now() + timeout;
  do {
    const value = await check();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 50));
  } while (Date.now() < deadline);
  assert.fail(label);
}
async function readWhenReady(file) {
  try { return JSON.parse(await fs.readFile(file, 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; return null; }
}

test('a real shortcut to the owned XX-layout console is discovered, bound and confirms one message', {
  skip: process.platform !== 'win32', timeout: 30000,
}, async () => {
  const temp = path.join(__dirname, '.tmp'); await fs.mkdir(temp, { recursive: true });
  const projectRoot = await fs.mkdtemp(path.join(temp, 'xx-native-'));
  const install = path.join(projectRoot, 'ClaudeCode-XX-Independent'), profile = path.join(install, 'profile');
  const executable = path.join(install, 'bin', 'claude.exe'), configDir = path.join(profile, 'config');
  const desktop = path.join(projectRoot, 'Desktop'), defaultProject = path.join(install, 'projects');
  const launcher = path.join(process.env.ProgramFiles, 'PowerShell', '7', 'pwsh.exe');
  const script = path.join(install, 'Start-ClaudeCode.ps1'), shortcut = path.join(desktop, 'XX fixture.lnk');
  const sessionId = randomUUID();
  const sessions = new Map(); let windows, lifecycle, started;
  try {
    for (const directory of [desktop, path.dirname(executable), defaultProject, configDir, path.join(projectRoot, '.aimix-local')]) {
      await fs.mkdir(directory, { recursive: true });
    }
    // A virtual environment's python.exe cannot run once copied away from it; its base interpreter can.
    const probe = spawnSync('python', ['-I', '-c', 'import sys; print(getattr(sys, "_base_executable", sys.executable))'], { encoding: 'utf8', windowsHide: true });
    assert.equal(probe.status, 0, probe.stderr);
    const pythonPath = await fs.realpath(probe.stdout.trim());
    // Only the copied interpreter runs under the name claude.exe. Its fixture
    // records text without evaluating it or contacting a model.
    await fs.copyFile(pythonPath, executable);
    await fs.writeFile(path.join(install, 'fixture.json'), JSON.stringify({
      pythonHome: path.dirname(pythonPath), fixture: path.resolve(__dirname, '../bridge/native/fixture_console.py'), sessionId,
    }));
    await fs.writeFile(script, [
      "$ErrorActionPreference = 'Stop'",
      "$config = Get-Content -Raw -LiteralPath (Join-Path $PSScriptRoot 'fixture.json') | ConvertFrom-Json",
      "$start = [Diagnostics.ProcessStartInfo]::new((Join-Path $PSScriptRoot 'bin\\claude.exe'))",
      "$start.UseShellExecute = $false",
      "$start.WorkingDirectory = Join-Path $PSScriptRoot 'projects'",
      "$start.Environment['PYTHONHOME'] = $config.pythonHome",
      "$start.Environment['PATH'] = $config.pythonHome + ';' + $start.Environment['PATH']",
      "foreach ($value in @('-B', $config.fixture, '--run', '--directory', (Join-Path $PSScriptRoot 'profile'), '--session-id', $config.sessionId, '--cli-registration', '--claude-prompt', '--duration', '20')) { $start.ArgumentList.Add($value) }",
      '$child = [Diagnostics.Process]::Start($start)',
      '$child.WaitForExit()',
    ].join('\n'));
    const make = spawnSync(launcher, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command',
      '$s=(New-Object -ComObject WScript.Shell).CreateShortcut($env:AIMIX_FIXTURE_LINK); $s.TargetPath=$env:AIMIX_FIXTURE_LAUNCHER; ' +
      '$s.Arguments=\'-NoLogo -NoProfile -File "\'+$env:AIMIX_FIXTURE_SCRIPT+\'"\'; $s.WorkingDirectory=$env:AIMIX_FIXTURE_PROJECT; $s.Save()'],
      { env: { ...process.env, AIMIX_FIXTURE_LINK: shortcut, AIMIX_FIXTURE_LAUNCHER: launcher, AIMIX_FIXTURE_SCRIPT: script,
        AIMIX_FIXTURE_PROJECT: defaultProject }, encoding: 'utf8', windowsHide: true });
    assert.equal(make.status, 0, make.stderr);
    await configureClaudePreset({ projectRoot, profileId: 'claude-xx', executable, pythonPath, configDir, defaultPath: defaultProject, apply: true });
    await configureAppLifecycle({ projectRoot, id: 'claude-xx', executable, pythonPath, shortcut, defaultProject, apply: true },
      { desktopDirectories: [desktop] });
    lifecycle = new AppLifecycleManager({ projectRoot, sources: await loadLifecycleSources(projectRoot), desktopPath: desktop, launchWindowStyle: 'Hidden' });
    started = true;
    const launch = await lifecycle.start('claude-xx', { requestId: 'owned-xx-native-launch', project: { mode: 'default' } });
    assert.ok(['APP_STARTING', 'APP_STARTED'].includes(launch.code), launch.code);
    const ready = await until(() => readWhenReady(path.join(profile, 'ready.json')), 'owned console did not start');
    assert.equal(ready.expectedExe.toLowerCase(), executable.toLowerCase());
    assert.ok(ready.consolePids.includes(ready.pid));
    assert.ok(ready.consolePids.length >= 2, 'the copied interpreter and the PowerShell launcher share the console');
    const presets = await loadClaudePresets(projectRoot);
    windows = new ClaudeWindowManager({ projectRoot, presets, sessions, controls: new Map(),
      createSession: (binding, options) => new ClaudeDirectControlSession(binding, { ...options, autoPoll: false }) });
    await windows.refresh({ force: true });
    assert.equal(sessions.size, 1, JSON.stringify(windows.infoProfiles()));
    const [id, session] = [...sessions][0];
    assert.match(id, /^claude-xx--[0-9a-f]{24}$/); assert.equal(session.info().capabilities.write, true);
    assert.equal(session.info().control.mode, 'direct');
    await session.send('XX fixture receipt', 'owned-xx-native-send');
    await until(async () => {
      await session.pump(); return session.info().control.lastAction?.code === 'TRANSCRIPT_CONFIRMED';
    }, 'the original XX console did not confirm the write');
    const repeated = await session.send('XX fixture receipt', 'owned-xx-native-send');
    assert.equal(repeated.deduplicated, true);
    const rows = (await fs.readFile(ready.sessionFile, 'utf8')).trim().split('\n').map(row => JSON.parse(row));
    assert.equal(rows.filter(row => row.type === 'user' && row.message.content === 'XX fixture receipt').length, 1);
  } finally {
    await windows?.close(); await Promise.all([...sessions.values()].map(session => session.close()));
    await lifecycle?.shutdown();
    if (started) {
      await fs.writeFile(path.join(profile, 'stop'), 'stop the owned fixture');
      if (await readWhenReady(path.join(profile, 'ready.json'))) {
        await until(() => readWhenReady(path.join(profile, 'stopped.json')), 'owned console did not exit');
      }
    }
    const real = await fs.realpath(projectRoot);
    assert.equal(path.dirname(real), await fs.realpath(temp)); assert.ok(path.basename(real).startsWith('xx-native-'));
    await fs.rm(real, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
