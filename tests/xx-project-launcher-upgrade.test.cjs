'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { promisify } = require('node:util');
const { execFile } = require('node:child_process');
const run = promisify(execFile);
const upgrade = path.resolve(__dirname, '../tools/Upgrade-XXProjectLauncher.ps1');
const original = `#requires -Version 7.4
param()
$ErrorActionPreference = 'Stop'
[string[]]$cliArguments = $args
try {
    $projectDir = Join-Path $PSScriptRoot 'projects'
    $null = [IO.Directory]::CreateDirectory($projectDir)
    $start = [Diagnostics.ProcessStartInfo]::new((Get-Process -Id $PID).Path)
    $start.UseShellExecute = $false
    $start.WorkingDirectory = $projectDir
    $start.Environment['HTTP_PROXY'] = 'fixture-XX-route'
    $start.Environment['HTTPS_PROXY'] = 'fixture-XX-route'
    $start.Environment['CLAUDE_CONFIG_DIR'] = (Join-Path $PSScriptRoot 'fixture-account')
    foreach ($value in @('-NoLogo','-NoProfile','-File',(Join-Path $PSScriptRoot 'fake-cli.ps1')) + $cliArguments) { $start.ArgumentList.Add($value) }
    $localQuery = $cliArguments.Count -eq 1 -and $cliArguments[0] -cin @('--version','-v','--help','-h')
    if (!$localQuery) { & (Join-Path $PSScriptRoot 'Start-Network.ps1') }
    $process = [Diagnostics.Process]::Start($start)
    $process.WaitForExit()
    exit $process.ExitCode
} catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }
`;

test('XX project launcher preserves passthrough, verifies picked directories and restores exact original bytes', {
  skip: process.platform !== 'win32', timeout: 90000,
}, async t => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'aimix-xx-upgrade-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const target = path.join(root, 'Start-ClaudeCode.ps1'), backup = path.join(root, 'original.ps1');
  const desktop = path.join(root, 'Desktop'), folder = '中文项目 & 特殊', picked = path.join(desktop, folder);
  const blocked = path.join(desktop, 'unsafe'), linked = path.join(desktop, 'junction');
  const other = path.join(root, 'outside'), lobby = path.join(root, 'projects'), log = path.join(root, 'network.log');
  const pwsh = path.join(process.env.ProgramFiles, 'PowerShell', '7', 'pwsh.exe');
  const optionsPath = path.join(root, 'options.json');
  const environment = { ...process.env, XX_FIXTURE_UPGRADE: upgrade, XX_FIXTURE_SCRIPT: target, XX_FIXTURE_BACKUP: backup,
    XX_FIXTURE_DESKTOP: desktop, XX_FIXTURE_OPTIONS: optionsPath, XX_FIXTURE_HASHES: path.join(root, 'hashes.json') };
  const options = { id: 'claude-xx', projectSelection: 'existing-desktop', defaultProjectPath: lobby, desktopPath: desktop + '\\',
    desktopFolders: [folder, 'junction', 'already moved'] };
  await Promise.all([fs.mkdir(picked, { recursive: true }), fs.mkdir(blocked, { recursive: true }), fs.mkdir(other)]);
  await fs.symlink(other, linked, 'junction');
  await Promise.all([
    fs.writeFile(target, original),
    fs.writeFile(path.join(root, 'fake-cli.ps1'), [
      'param()', '[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)',
      '[pscustomobject]@{cwd = [Environment]::CurrentDirectory; argv = @($args); http = $env:HTTP_PROXY;',
      'https = $env:HTTPS_PROXY; config = $env:CLAUDE_CONFIG_DIR} | ConvertTo-Json -Compress', '',
    ].join('\n')),
    fs.writeFile(path.join(root, 'Start-Network.ps1'), "[IO.File]::AppendAllText((Join-Path $PSScriptRoot 'network.log'), 'N')\n"),
    fs.writeFile(optionsPath, JSON.stringify(options)),
  ]);
  const ps = (args, extraEnv) => run(pwsh, ['-NoLogo', '-NoProfile', '-NonInteractive', ...args],
    { cwd: root, env: { ...environment, ...extraEnv }, encoding: 'utf8', windowsHide: true, timeout: 15000 });
  const generate = [
    '. $env:XX_FIXTURE_UPGRADE',
    '$original = Read-XXLaunchBytes $env:XX_FIXTURE_SCRIPT',
    '$candidate = New-XXProjectLauncherBytes $original',
    '@{original = Get-XXLaunchDigest $original; upgraded = Get-XXLaunchDigest $candidate} | ConvertTo-Json | Set-Content -LiteralPath $env:XX_FIXTURE_HASHES',
  ].join('\n');
  await ps(['-Command', generate]);
  const apply = async mode => {
    const result = await ps(['-Command', [
      '. $env:XX_FIXTURE_UPGRADE',
      '$hashes = Get-Content -LiteralPath $env:XX_FIXTURE_HASHES -Raw | ConvertFrom-Json',
      'Invoke-XXProjectUpgrade $env:XX_FIXTURE_MODE $env:XX_FIXTURE_SCRIPT $env:XX_FIXTURE_BACKUP $hashes | ConvertTo-Json -Compress',
    ].join('\n')], { XX_FIXTURE_MODE: mode });
    return JSON.parse(result.stdout);
  };
  const launch = async (args, script = target) => JSON.parse((await ps(['-File', script, ...args])).stdout);
  assert.equal((await apply('inspect')).current, (await apply('Inspect')).original);
  await assert.rejects(fs.stat(backup), { code: 'ENOENT' });
  const baseline = await launch(['--model', 'two words', '-v', '-Debug', '-ProjectPath', 'as CLI data']);
  assert.equal((await apply('Apply')).status, 'Apply');
  assert.equal((await apply('Apply')).status, 'AlreadyApplied');
  assert.deepEqual(await fs.readFile(backup), Buffer.from(original));
  assert.deepEqual(await launch(baseline.argv), baseline);
  assert.deepEqual((await launch([])).argv, []);
  const beforeVersion = await fs.readFile(log, 'utf8');
  assert.deepEqual((await launch(['-v'])).argv, ['-v']);
  assert.equal(await fs.readFile(log, 'utf8'), beforeVersion);
  assert.deepEqual(await launch(['-ProjectPath', lobby, ...baseline.argv]), baseline);

  // Only this disposable copy gets a virtual Desktop and a local API substitute.
  // The fake network and CLI stay intact to observe blocking and child state.
  const scoped = path.join(root, 'fixture-launcher.ps1');
  const upgraded = await fs.readFile(target, 'utf8');
  const mock = `function Invoke-RestMethod {
    param($Uri,[switch]$NoProxy,$MaximumRedirection,$MaximumRetryCount,$TimeoutSec,$ErrorAction)
    if ($Uri -cne 'http://127.0.0.1:43180/api/apps/claude-xx/start-options' -or !$NoProxy -or $MaximumRedirection -ne 0 -or $MaximumRetryCount -ne 0) { throw 'incorrect preflight route' }
    return (Get-Content -LiteralPath $env:XX_FIXTURE_OPTIONS -Raw | ConvertFrom-Json)
}
`;
  await fs.writeFile(scoped, upgraded.replace('$ErrorActionPreference', mock + '$ErrorActionPreference')
    .replace("[Environment]::GetFolderPath('DesktopDirectory')", '$env:XX_FIXTURE_DESKTOP'));
  const selected = await launch(['-ProjectPath', picked, ...baseline.argv], scoped);
  assert.deepEqual(selected, { ...baseline, cwd: picked });
  const stable = await fs.readFile(log, 'utf8');
  for (const args of [['-ProjectPath'], ['-ProjectPath', other], ['-ProjectPath', blocked],
    ['-ProjectPath', linked], ['-ProjectPath', path.join(desktop, 'already moved')], ['-ProjectPath', picked + '\\..\\unsafe']]) {
    await assert.rejects(launch(args, scoped));
  }
  await fs.writeFile(optionsPath, JSON.stringify({ ...options, defaultProjectPath: other }));
  await assert.rejects(launch(['-ProjectPath', picked], scoped));
  await fs.unlink(optionsPath);
  await assert.rejects(launch(['-ProjectPath', picked], scoped));
  assert.equal(await fs.readFile(log, 'utf8'), stable);
  assert.equal((await apply('Rollback')).status, 'Rollback');
  assert.deepEqual(await fs.readFile(target), Buffer.from(original));
  assert.equal((await apply('Rollback')).status, 'AlreadyOriginal');
  await fs.appendFile(target, '# external change\n');
  await assert.rejects(apply('Apply'));
  assert.equal(await fs.readFile(target, 'utf8'), original + '# external change\n');
});
