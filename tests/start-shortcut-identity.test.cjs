'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');

const shell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const helper = path.join(__dirname, '../bridge/native/start_shortcut.ps1');
const expectedExecutable = 'C:\\AImix-Owned-Mock\\powershell.exe';

// Only the PowerShell interpreter runs. Start-Process is shadowed in that
// isolated interpreter, so even the fixture shortcut can never start a target.
const wrapper = String.raw`
param([string]$Scenario,[string]$Helper,[string]$Trace,[string]$ExpectedExecutable,[string]$ExpectedShortcut)
$ErrorActionPreference='Stop'
$global:AImixIdentityScenario=$Scenario
$global:AImixIdentityReads=0
$global:AImixIdentityStarts=0
$global:AImixIdentityRefreshes=0
$global:AImixExpectedExecutable=$ExpectedExecutable
$global:AImixExpectedShortcut=$ExpectedShortcut
function global:Start-Process {
    param([string]$FilePath,[string]$WindowStyle,[switch]$PassThru)
    if ($FilePath -ne $global:AImixExpectedShortcut -or $WindowStyle -ne 'Hidden' -or -not $PassThru) { throw 'UNEXPECTED_FIXTURE_LAUNCH' }
    $global:AImixIdentityStarts++
    $fake=[pscustomobject]@{Id=123456;StartTime=[datetime]'2026-11-07T00:00:00Z';HasExited=($global:AImixIdentityScenario -eq 'exited')}
    $fake|Add-Member ScriptMethod Refresh { $global:AImixIdentityRefreshes++ }
    $getter={
        $global:AImixIdentityReads++
        if ($global:AImixIdentityScenario -eq 'always-null' -or ($global:AImixIdentityScenario -eq 'null-first' -and $global:AImixIdentityReads -eq 1)) { return $null }
        if ($global:AImixIdentityScenario -eq 'empty-first' -and $global:AImixIdentityReads -eq 1) { return [pscustomobject]@{FileName=''} }
        if ($global:AImixIdentityScenario -eq 'partial-first' -and $global:AImixIdentityReads -eq 1) { throw [ComponentModel.Win32Exception]::new(299,'Synthetic module load race') }
        if ($global:AImixIdentityScenario -eq 'access-denied') { throw [ComponentModel.Win32Exception]::new(5,'Synthetic access denied') }
        if ($global:AImixIdentityScenario -eq 'wrong-executable') { return [pscustomobject]@{FileName='C:\AImix-Owned-Mock\unrelated.exe'} }
        return [pscustomobject]@{FileName=$global:AImixExpectedExecutable}
    }
    $fake|Add-Member ScriptProperty MainModule $getter
    $fake|Add-Member ScriptMethod get_MainModule $getter
    return $fake
}
try { & $Helper }
finally {
    $facts=@{starts=$global:AImixIdentityStarts;reads=$global:AImixIdentityReads;refreshes=$global:AImixIdentityRefreshes}|ConvertTo-Json -Compress
    [IO.File]::WriteAllText($Trace,$facts)
}
`;

async function runIdentityCase(t, scenario) {
  const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'aimix-shortcut-identity-')));
  t.after(async () => {
    const resolved = await fs.realpath(directory);
    assert.equal(path.dirname(resolved), await fs.realpath(os.tmpdir()));
    assert.ok(path.basename(resolved).startsWith('aimix-shortcut-identity-'));
    await fs.rm(resolved, { recursive: true, force: true });
  });
  const shortcut = path.join(directory, 'Owned Mock.lnk'), launchScript = path.join(directory, 'Start-Owned-Mock.ps1');
  const wrapperPath = path.join(directory, 'probe.ps1'), tracePath = path.join(directory, 'trace.json');
  // Real SHA verification stays active, but neither fixture file is executable
  // through this test's mocked launcher.
  const shortcutBytes = Buffer.from('AImix inert shortcut fixture\n'), scriptBytes = Buffer.from("throw 'fixture must never run'\n");
  await Promise.all([fs.writeFile(shortcut, shortcutBytes), fs.writeFile(launchScript, scriptBytes), fs.writeFile(wrapperPath, '\ufeff' + wrapper)]);
  const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
  const request = { shortcut, shortcutSha256: hash(shortcutBytes), launchScript, launchScriptSha256: hash(scriptBytes), launcherExecutable: expectedExecutable, windowStyle: 'Hidden' };
  const result = spawnSync(shell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-File', wrapperPath, scenario, helper, tracePath, expectedExecutable, shortcut],
    { input: JSON.stringify(request), encoding: 'utf8', windowsHide: true, timeout: 8000 });
  assert.ifError(result.error); assert.equal(result.signal, null, 'the original helper must finish within a bounded time');
  const value = JSON.parse(result.stdout.trim().replace(/^\ufeff/, ''));
  const trace = JSON.parse(await fs.readFile(tracePath, 'utf8'));
  assert.equal(trace.starts, 1, 'identity recovery must never invoke the shortcut twice');
  return { value, trace };
}

for (const scenario of ['null-first', 'empty-first', 'partial-first']) test('shortcut identity retries the same process after ' + scenario + ' without starting another target', { skip: process.platform !== 'win32' }, async t => {
  const { value, trace } = await runIdentityCase(t, scenario);
  assert.equal(value.ok, true, JSON.stringify(value)); assert.equal(value.code, 'SHORTCUT_STARTED');
  assert.equal(value.launcher.pid, 123456); assert.equal(value.launcher.exe, expectedExecutable); assert.match(value.launcher.createdAt, /^[1-9]\d{0,19}$/);
  assert.equal(trace.reads, 2); assert.ok(trace.refreshes >= 2);
});

for (const scenario of ['wrong-executable', 'access-denied']) test('shortcut identity immediately rejects ' + scenario, { skip: process.platform !== 'win32' }, async t => {
  const { value, trace } = await runIdentityCase(t, scenario);
  assert.equal(value.ok, false); assert.equal(value.code, 'SHORTCUT_START_UNKNOWN'); assert.equal(value.uncertain, true); assert.equal(value.stage, 'identify');
  assert.equal(trace.reads, 1, 'a wrong executable or denied access is not a transient loader state');
});

test('shortcut identity remains unknown after bounded reads of a permanently absent main module', { skip: process.platform !== 'win32' }, async t => {
  const { value, trace } = await runIdentityCase(t, 'always-null');
  assert.equal(value.ok, false); assert.equal(value.code, 'SHORTCUT_START_UNKNOWN'); assert.equal(value.uncertain, true);
  assert.ok(trace.reads > 1 && trace.reads <= 80, 'identity polling must be finite');
});

test('an already-exited shortcut launcher keeps the successful null-launcher contract', { skip: process.platform !== 'win32' }, async t => {
  const { value, trace } = await runIdentityCase(t, 'exited');
  assert.equal(value.ok, true); assert.equal(value.code, 'SHORTCUT_STARTED'); assert.equal(value.launcher, null); assert.equal(trace.reads, 0);
});
