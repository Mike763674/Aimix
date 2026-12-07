'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { AppLifecycleManager, callNative, fileHash } = require('../bridge/app-lifecycle.cjs');
const python = (process.env.AIMIX_TEST_PYTHON || require('node:path').join(require('node:os').homedir(), 'miniconda3', 'python.exe'));
const shell = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
const root = path.join(__dirname, '.tmp');
const quote = text => "'" + text.replace(/'/g, "''") + "'";
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check, label, milliseconds = 15000) {
  const deadline = Date.now() + milliseconds;
  while (Date.now() < deadline) { const value = await check(); if (value) return value; await delay(100); }
  assert.fail('Timed out: ' + label);
}

function invokeOwnedNative(directory, request) {
  const trace = String.raw`
import importlib.util,json,sys
from pathlib import Path
spec=importlib.util.spec_from_file_location('lifecycle',sys.argv[1]);m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
original=m.subprocess.run
def observed(*args,**kwargs):
 try:
  result=original(*args,**kwargs)
  try:payload=json.loads(result.stdout.lstrip('\ufeff'))
  except Exception:payload={'rawOutput':str(result.stdout)[:4096]}
  with Path(sys.argv[2]).open('a',encoding='utf-8') as log:log.write(json.dumps({'returncode':result.returncode,'result':payload,'stderr':str(result.stderr)[:4096]})+'\n')
  return result
 except Exception as error:
  with Path(sys.argv[2]).open('a',encoding='utf-8') as log:log.write(json.dumps({'exception':type(error).__name__,'message':str(error)[:4096]})+'\n')
  raise
m.subprocess.run=observed
sys.exit(m.main())
`;
  return callNative(request, { pythonPath: python, timeoutMs: 12000,
    ...(request.operation === 'start' ? { spawnProcess: (file, args, options) => spawn(file,
      ['-I', '-B', '-c', trace, path.join(__dirname, '../bridge/native/lifecycle_bridge.py'), path.join(directory, 'start-helper.jsonl')], options) } : {}) });
}

async function cleanOwnedFixture(fixture, manager, primaryError, calls) {
  const { directory, exe, source } = fixture;
  const real = await fs.realpath(directory), relative = path.relative(await fs.realpath(root), real);
  assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative));
  const read = async file => fs.readFile(path.join(directory, file), 'utf8').catch(error => error.code === 'ENOENT' ? null : Promise.reject(error));
  const before = { error: primaryError ? { code: primaryError.code, message: primaryError.message } : null, calls,
    state: await read('.aimix-local/lifecycle-operations/pal-cli-lab.json'), helper: await read('start-helper.jsonl') };
  try {
    await manager.shutdown();
    // The script records its own original identity before Read-Host. This is
    // independent of the API receipt: a failed start can still own a live shell.
    let files = (await fs.readdir(directory)).filter(name => /^launcher-\d+\.json$/.test(name));
    if (!files.length && before.helper) {
      const attempts = before.helper.trim().split('\n').map(JSON.parse);
      if (attempts.some(item => item.result?.ok || item.result?.stage !== 'validate')) {
        files = await until(async () => { const found = (await fs.readdir(directory)).filter(name => /^launcher-\d+\.json$/.test(name)); return found.length ? found : null; }, 'owned launcher cleanup identity', 5000);
      }
    }
    for (const file of files) {
      const identity = JSON.parse(await read(file));
      assert.equal(file, 'launcher-' + identity.pid + '.json');
      assert.equal(identity.exe.toLowerCase(), source.launcherExecutable.toLowerCase());
      assert.match(identity.createdAt, /^[1-9]\d{0,19}$/);
      const verify = String.raw`
import importlib.util,json,sys
spec=importlib.util.spec_from_file_location('facts',sys.argv[1]);m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
expected=json.loads(sys.argv[2]);native=m.lifecycle.Native();opened=native.open(expected['pid'])
if not opened:print('null');sys.exit(0)
handle,actual=opened
try:
 if not m.lifecycle.same_identity(expected,actual):print('null');sys.exit(0)
 args=m.arguments(handle)
 assert args[:4]==['-NoLogo','-NoProfile','-NoExit','-File'] and len(args)==5 and m.folded(args[4])==m.folded(sys.argv[3]),'owned launcher arguments changed'
 assert m.lifecycle.same_identity(actual,{'pid':expected['pid'],**native.win.identity(handle)})
 print(json.dumps(actual))
finally:native.api.CloseHandle(handle)
`;
      const checked = spawnSync(python, ['-I', '-B', '-c', verify, path.join(__dirname, '../bridge/native/claude_desktop.py'), JSON.stringify(identity), source.launchScript], { windowsHide: true, encoding: 'utf8', timeout: 5000 });
      assert.equal(checked.status, 0, checked.stderr || checked.stdout);
      const target = JSON.parse(checked.stdout);
      if (target) await callNative({ operation: 'close', executable: exe, launcherExecutable: source.launcherExecutable,
        roots: [target], preservePids: [process.pid], preserveExecutables: [] }, { pythonPath: python });
    }
    if (!primaryError) await fs.rm(real, { recursive: true, maxRetries: 20, retryDelay: 100 });
  } catch (error) {
    before.cleanupError = { code: error.code, message: error.message };
    if (!primaryError) throw error;
    primaryError.message += '\nOwned fixture cleanup also failed: ' + error.message;
  } finally {
    if (primaryError || before.cleanupError) {
      const diagnostics = path.join(root, 'lifecycle-diagnostics');
      await fs.mkdir(diagnostics, { recursive: true });
      const file = path.join(diagnostics, path.basename(directory) + '.json');
      await fs.writeFile(file, JSON.stringify(before, null, 2) + '\n');
      if (primaryError) primaryError.message += '\nOwned fixture diagnostic: ' + file;
    }
  }
}

async function finishOwnedFixture(fixture, manager, primaryError, calls) {
  try { await cleanOwnedFixture(fixture, manager, primaryError, calls); }
  catch (error) {
    if (!primaryError) throw error;
    primaryError.message += '\nOwned fixture cleanup diagnostic failed: ' + error.message;
  }
}

test('native guard preserves exact wrapped Read-Host prompt and refuses user input or wrong focus', { skip: process.platform !== 'win32' }, () => {
  const script = String.raw`
import importlib.util, sys, unicodedata
spec = importlib.util.spec_from_file_location('lifecycle', sys.argv[1]); m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
default = 'C:\\Users\\fixture\\Desktop\\Very long folder with spaces\\Another long project name'
prompt = '项目文件夹完整路径（回车使用 ' + default + '）:'
rows = []; line = ''; width = 0
for c in prompt:
    size = 2 if unicodedata.east_asian_width(c) in ('W', 'F') else 1
    if width + size > 80: rows.append(line); line = ''; width = 0
    line += c; width += size
rows.append(line)
screen = {'text': '\n'.join(rows), 'cursor': {'x': width+1, 'y': len(rows)-1}, 'clipped': False}
assert len(rows) > 1 and m.empty_default_prompt(screen, default)
screen['text'] += 'do not submit my draft'; assert not m.empty_default_prompt(screen, default)
screen['text'] = '\n'.join(rows); screen['cursor']['x'] = 2; assert not m.empty_default_prompt(screen, default)
screen['cursor']['x'] = width+1; screen['clipped'] = True; assert not m.empty_default_prompt(screen, default)
print('wrapped guard verified')
`;
  const result = spawnSync(python, ['-I', '-B', '-c', script, path.join(__dirname, '../bridge/native/lifecycle_bridge.py')], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
  assert.equal(result.status, 0, result.stderr);
});

test('native status attributes only its own launcher\'s CLI, and only Claude may launch beside an existing window', { skip: process.platform !== 'win32' }, () => {
  const script = String.raw`
import importlib.util, sys
spec = importlib.util.spec_from_file_location('lifecycle', sys.argv[1]); m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
claude, pwsh = 'C:\\fixture\\bin\\claude.exe', 'C:\\fixture\\pwsh.exe'
table = {10: {'pid': 10, 'parentPid': 1, 'name': 'pwsh.exe'}, 11: {'pid': 11, 'parentPid': 10, 'name': 'claude.exe'},
         20: {'pid': 20, 'parentPid': 1, 'name': 'pwsh.exe'}, 21: {'pid': 21, 'parentPid': 20, 'name': 'claude.exe'},
         40: {'pid': 40, 'parentPid': 41, 'name': 'claude.exe'}, 41: {'pid': 41, 'parentPid': 40, 'name': 'node.exe'}}
alive = {10: (pwsh, '100'), 11: (claude, '101'), 20: (pwsh, '200'), 21: (claude, '201'), 40: (claude, '300'), 41: (pwsh, '301')}
class Api:
    def CloseHandle(self, handle): pass
class Native:
    def __init__(self): self.api = Api()
    def table(self): return table
    def open(self, pid, terminate=False):
        return (pid, {'pid': pid, 'exe': alive[pid][0], 'createdAt': alive[pid][1]}) if pid in alive else None
m.Native = Native
launcher = {'pid': 20, 'exe': pwsh, 'createdAt': '200'}
assert m.launched_by(table, {'pid': 21, 'exe': claude, 'createdAt': '201'}, launcher)
assert not m.launched_by(table, {'pid': 11, 'exe': claude, 'createdAt': '201'}, launcher), 'another window of the account'
assert not m.launched_by(table, {'pid': 21, 'exe': claude, 'createdAt': '199'}, launcher), 'older than its launcher: PID reuse'
assert not m.launched_by(table, {'pid': 40, 'exe': claude, 'createdAt': '300'}, launcher), 'parent cycle terminates'
status = m.execute({'operation': 'status', 'executable': claude, 'launcher': launcher})
assert [root['pid'] for root in status['roots']] == [11, 21, 40] and [root['pid'] for root in status['launched']] == [21] and status['launcherAlive'] is True
del alive[20]
status = m.execute({'operation': 'status', 'executable': claude, 'launcher': launcher})
assert status['launcherAlive'] is False and status['launched'] == [], 'a dead launcher no longer vouches for children with its old PID'
calls = []
class Done:
    returncode = 0
    stdout = '{"ok": true, "code": "SHORTCUT_STARTED", "launcher": null}'
m.verify_file = lambda *args, **kwargs: None
m.matching_roots = lambda native, executable, table=None: [{'pid': 11}]
m.subprocess.run = lambda *args, **kwargs: (calls.append(args), Done())[1]
request = {'shortcut': 'C:\\fixture\\a.lnk', 'shortcutSha256': '0' * 64, 'launchScript': 'C:\\fixture\\s.ps1', 'launchScriptSha256': '0' * 64, 'executable': claude}
assert m.launch_shortcut(None, dict(request))['code'] == 'APP_ALREADY_RUNNING' and not calls
assert m.launch_shortcut(None, dict(request, additional=True))['code'] == 'SHORTCUT_STARTED' and len(calls) == 1
desktop = dict(request, executable='C:\\Program Files\\WindowsApps\\OpenAI.Codex_1\\app\\ChatGPT.exe', additional=True)
assert m.launch_shortcut(None, desktop)['code'] == 'APP_ALREADY_RUNNING' and len(calls) == 1, 'the desktop app stays single-instance'
try: m.launch_shortcut(None, dict(request, additional='yes')); raise AssertionError('invalid flag accepted')
except m.BridgeError as failure: assert failure.code == 'INVALID_START_REQUEST'
assert len(calls) == 1
print('launcher ancestry verified')
`;
  const result = spawnSync(python, ['-I', '-B', '-c', script, path.join(__dirname, '../bridge/native/lifecycle_bridge.py')], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
  assert.equal(result.status, 0, result.stderr);
});

test('native window close ends only the exact bound CLI, adds its launcher shell only when that console holds just the two, and never touches a reused PID', { skip: process.platform !== 'win32' }, () => {
  const script = String.raw`
import importlib.util, sys
spec = importlib.util.spec_from_file_location('lifecycle', sys.argv[1]); m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
claude, pwsh = 'C:\\fixture\\bin\\claude.exe', 'C:\\fixture\\pwsh.exe'
table = {10: {'pid': 10, 'parentPid': 1, 'name': 'pwsh.exe'}, 11: {'pid': 11, 'parentPid': 10, 'name': 'claude.exe'}}
alive = {10: (pwsh, '100'), 11: (claude, '101')}
members = {'value': [10, 11]}
class Api:
    def CloseHandle(self, handle): pass
    def FreeConsole(self): return 1
    def AttachConsole(self, pid): return 1
class Win:
    def console_pids(self): return list(members['value'])
class Native:
    def __init__(self): self.api = Api(); self.win = Win()
    def table(self): return table
    def open(self, pid, terminate=False):
        return (pid, {'pid': pid, 'exe': alive[pid][0], 'createdAt': alive[pid][1]}) if pid in alive else None
closed = []
m.close_tree = lambda native, request: (closed.append([root['pid'] for root in request['roots']]), {'ok': True, 'code': 'APP_CLOSED', 'closedCount': len(request['roots']), 'preservedCount': 0})[1]
def close(**extra):
    request = {'target': {'pid': 11, 'exe': claude, 'createdAt': '101'}, 'executable': claude, 'launcherExecutable': pwsh, 'consolePids': [10, 11]}
    request.update(extra); return m.close_window(Native(), request)
result = close()
assert result['code'] == 'WINDOW_CLOSED' and result['launcherClosed'] is True and closed[-1] == [11, 10]
members['value'] = [10, 11, 77]
assert close()['launcherClosed'] is False and closed[-1] == [11], 'another program in that console keeps its shell'
members['value'] = [10, 11]
assert close(consolePids=[11, 99])['launcherClosed'] is False and closed[-1] == [11], 'the shell must belong to the bound console'
alive[10] = ('C:\\fixture\\other.exe', '100')
assert close()['launcherClosed'] is False and closed[-1] == [11], 'only the configured launcher program'
alive[10] = (pwsh, '102')
assert close()['launcherClosed'] is False and closed[-1] == [11], 'a shell newer than the CLI is not its launcher'
count = len(closed)
assert close(target={'pid': 11, 'exe': claude, 'createdAt': '999'})['code'] == 'WINDOW_ALREADY_CLOSED' and len(closed) == count, 'reused PID is never touched'
del alive[11]
assert close()['code'] == 'WINDOW_ALREADY_CLOSED' and len(closed) == count
for bad in [dict(executable='C:\\fixture\\ChatGPT.exe', target={'pid': 11, 'exe': 'C:\\fixture\\ChatGPT.exe', 'createdAt': '101'}), dict(consolePids=[10]), dict(consolePids=[]), dict(consolePids=[11, 'x'])]:
    try: close(**bad); raise AssertionError('invalid target accepted: ' + repr(bad))
    except m.BridgeError as failure: assert failure.code == 'INVALID_CLOSE_TARGET', failure.code
assert len(closed) == count
print('window close boundaries verified')
`;
  const result = spawnSync(python, ['-I', '-B', '-c', script, path.join(__dirname, '../bridge/native/lifecycle_bridge.py')], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
  assert.equal(result.status, 0, result.stderr);
});

// A compiled stand-in named claude.exe behind a real hidden LNK and Read-Host
// launcher. Only these owned processes are ever started or closed.
async function ownedLnkFixture() {
  await fs.mkdir(root, { recursive: true });
  const directory = await fs.mkdtemp(path.join(root, 'lifecycle-native-'));
  await fs.mkdir(path.join(directory, '.aimix-local'));
  const desktop = path.join(directory, 'Desktop'); await fs.mkdir(desktop);
  const project = path.join(directory, 'long project folder with spaces'); await fs.mkdir(project);
  const exe = path.join(directory, 'claude.exe'), shortcut = path.join(desktop, 'Owned Pal.lnk');
  const launchScript = path.join(directory, 'Start-Owned.ps1'), prepare = path.join(directory, 'prepare.ps1');
  const cs = `using System; using System.IO; using System.Diagnostics; using System.Reflection; using System.Threading;
public class OwnedFixture { public static void Main(string[] a) { string d=a[0]; string stage=a.Length>1?a[1]:"root";
File.WriteAllText(Path.Combine(d,stage+".pid"),Process.GetCurrentProcess().Id.ToString());
if(stage!="leaf"){ var p=new ProcessStartInfo(Assembly.GetExecutingAssembly().Location,"\\\""+d+"\\\" "+(stage=="root"?"child":"leaf")); p.UseShellExecute=false; p.CreateNoWindow=true; Process.Start(p); }
Thread.Sleep(60000); } }`;
  const launch = `$ErrorActionPreference='Stop'\n[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)\n$ownedProcess=Get-Process -Id $PID\n$ownedIdentity=@{pid=$PID;exe=$ownedProcess.Path;createdAt=$ownedProcess.StartTime.ToUniversalTime().ToFileTimeUtc().ToString()}|ConvertTo-Json -Compress\n$ownedRecord=Join-Path ${quote(directory)} ('launcher-'+$PID+'.json')\n[IO.File]::WriteAllText(($ownedRecord+'.tmp'),$ownedIdentity)\n[IO.File]::Move(($ownedRecord+'.tmp'),$ownedRecord)\ntry { [Console]::SetWindowSize(80,25); [Console]::SetBufferSize(80,300) } catch {}\n[IO.File]::WriteAllText(${quote(path.join(directory, 'prompt-width.txt'))},[string][Console]::WindowWidth)\n$answer=Read-Host ${quote('项目文件夹完整路径（回车使用 ' + project + '）')}\n[IO.File]::WriteAllText(${quote(path.join(directory, 'answer.txt'))},$answer)\n& ${quote(exe)} ${quote(directory)}\n`;
  await fs.writeFile(launchScript, '\ufeff' + launch.replace(/\\n/g, '\n'), 'utf8');
  const preparation = `$ErrorActionPreference='Stop'\nAdd-Type -TypeDefinition @'\n${cs}\n'@ -OutputAssembly ${quote(exe)} -OutputType ConsoleApplication\n$s=(New-Object -ComObject WScript.Shell).CreateShortcut(${quote(shortcut)})\n$s.TargetPath=${quote(shell)}\n$s.Arguments=${quote('-NoLogo -NoProfile -NoExit -File "' + launchScript + '"')}\n$s.WorkingDirectory=${quote(directory)}\n$s.WindowStyle=7\n$s.Save()\n`;
  await fs.writeFile(prepare, '\ufeff' + preparation.replace(/\\n/g, '\n'), 'utf8');
  const compiled = spawnSync(shell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-File', prepare], { encoding: 'utf8', windowsHide: true, timeout: 15000 });
  assert.equal(compiled.status, 0, compiled.stderr);
  const source = { id: 'pal-cli-lab', label: 'Owned fixture only', shortcut, shortcutSha256: await fileHash(shortcut), executable: exe, pythonPath: python,
    launcherExecutable: shell, launchScript, launchScriptSha256: await fileHash(launchScript), defaultProject: project };
  return { directory, exe, source };
}

test('an uncertain owned start is cleaned by its script identity without overwriting the original failure or state', {
  skip: process.platform !== 'win32', timeout: 30000,
}, async () => {
  const fixture = await ownedLnkFixture(), { directory, exe, source } = fixture;
  const calls = []; let primaryError = null, launcher = null, cleaned = false;
  const manager = new AppLifecycleManager({ projectRoot: directory, sources: [source], launchWindowStyle: 'Hidden', invokeNative: async request => {
    assert.equal(request.executable, exe); calls.push(request.operation);
    const result = await invokeOwnedNative(directory, request);
    if (request.operation === 'start') {
      launcher = result.launcher;
      throw Object.assign(new Error('Synthetic lost receipt after the original shortcut started'), { code: 'OWNED_START_RECEIPT_LOST', uncertain: true });
    }
    return result;
  } });
  try {
    await assert.rejects(manager.start(source.id, { requestId: 'owned-lost-start-receipt' }), error => {
      primaryError = error; return error.code === 'OWNED_START_RECEIPT_LOST';
    });
    assert.ok(launcher);
    const stateFile = path.join(directory, '.aimix-local/lifecycle-operations/pal-cli-lab.json');
    const before = await fs.readFile(stateFile, 'utf8');
    assert.equal(JSON.parse(before).state, 'unknown'); assert.equal(JSON.parse(before).launcher, null);
    const originalMessage = primaryError.message;
    await cleanOwnedFixture(fixture, manager, primaryError, calls); cleaned = true;
    assert.equal(primaryError.code, 'OWNED_START_RECEIPT_LOST');
    assert.ok(primaryError.message.startsWith(originalMessage));
    assert.equal(await fs.readFile(stateFile, 'utf8'), before, 'cleanup never rewrites an unknown application receipt');
    assert.throws(() => process.kill(launcher.pid, 0), { code: 'ESRCH' });
    assert.equal(calls.filter(operation => operation === 'start').length, 1);
    assert.equal(calls.includes('close'), false, 'cleanup uses exact owned roots, not the unconfirmed manager state');
    const diagnostic = path.join(root, 'lifecycle-diagnostics', path.basename(directory) + '.json');
    const captured = JSON.parse(await fs.readFile(diagnostic, 'utf8'));
    assert.equal(captured.error.code, 'OWNED_START_RECEIPT_LOST'); assert.match(captured.helper, /SHORTCUT_STARTED/);
    const real = await fs.realpath(directory), relative = path.relative(await fs.realpath(root), real);
    assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative));
    await fs.rm(real, { recursive: true }); await fs.unlink(diagnostic);
  } catch (error) { primaryError = error; throw error; }
  finally { if (!cleaned) await finishOwnedFixture(fixture, manager, primaryError, calls); }
});

test('owned hidden LNK -> wrapped default-directory Enter -> fake AI and descendants -> exact complete close', {
  skip: process.platform !== 'win32', timeout: 45000,
}, async () => {
  const fixture = await ownedLnkFixture(), { directory, exe, source } = fixture;
  const calls = [];
  const manager = new AppLifecycleManager({ projectRoot: directory, sources: [source], launchWindowStyle: 'Hidden', invokeNative: async request => {
    assert.equal(request.executable, exe, 'only this fixture may be operated'); calls.push(request.operation);
    return invokeOwnedNative(directory, request);
  } });
  let primaryError = null;
  try {
    const began = await manager.start(source.id, { requestId: 'owned-lnk-start-001' });
    assert.ok(['APP_STARTING', 'APP_STARTED'].includes(began.code));
    await until(async () => (await manager.status()).applications[0].state === 'running', 'fake target appeared');
    await until(async () => { try { await fs.access(path.join(directory, 'leaf.pid')); return true; } catch { return false; } }, 'owned descendants ready');
    assert.equal(await fs.readFile(path.join(directory, 'answer.txt'), 'utf8'), '');
    assert.equal(calls.filter(operation => operation === 'start').length, 1);
    assert.equal(calls.filter(operation => operation === 'accept-default').length, 1);
    assert.equal(Number(await fs.readFile(path.join(directory, 'prompt-width.txt'), 'utf8')), 80);
    const pids = await Promise.all(['root', 'child', 'leaf'].map(async stage => Number(await fs.readFile(path.join(directory, stage + '.pid'), 'utf8'))));
    const exact = await manager.connectionIdentity(source.id);
    const window = await callNative({ operation: 'window-status', executable: exe, launcherExecutable: shell, target: exact.identity }, { pythonPath: python });
    assert.equal(window.code, 'APP_WINDOW_STATUS'); assert.equal(window.visible, false);
    assert.equal(window.windowClass, 'ConsoleWindowClass');
    const result = await manager.close(source.id, { requestId: 'owned-tree-close-001' });
    assert.equal(result.code, 'APP_CLOSED');
    assert.equal((await manager.status()).applications[0].state, 'stopped');
    for (const pid of pids) assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
    const state = JSON.parse(await fs.readFile(path.join(directory, '.aimix-local/lifecycle-operations/pal-cli-lab.json')));
    assert.equal(state.launcher, null);
  } catch (error) { primaryError = error; throw error; }
  finally { await finishOwnedFixture(fixture, manager, primaryError, calls); }
});

test('owned second LNK window launches beside the first, is attributed only through its own launcher, and one window closes alone', {
  skip: process.platform !== 'win32', timeout: 90000,
}, async () => {
  const fixture = await ownedLnkFixture(), { directory, exe, source } = fixture;
  const calls = [], trees = [];
  const manager = new AppLifecycleManager({ projectRoot: directory, sources: [source], launchWindowStyle: 'Hidden', invokeNative: async request => {
    assert.equal(request.executable, exe, 'only this fixture may be operated'); calls.push(request);
    return invokeOwnedNative(directory, request);
  } });
  const saved = async () => JSON.parse(await fs.readFile(path.join(directory, '.aimix-local/lifecycle-operations/pal-cli-lab.json'), 'utf8'));
  const own = async launcher => (await callNative({ operation: 'status', executable: exe, launcher }, { pythonPath: python })).launched;
  let primaryError = null;
  try {
    await manager.start(source.id, { requestId: 'owned-first-window-01' });
    // Register each owned launcher for cleanup as soon as it is known: closing
    // a launcher tree also ends its CLI even if attribution fails.
    const first = (await saved()).launcher; assert.ok(first); trees.push([null, first]);
    await until(async () => (await manager.status()).applications[0].state === 'running', 'first owned window');
    const [firstRoot] = await own(first);
    assert.ok(firstRoot); trees[0][0] = firstRoot;
    const before = (await manager.status()).applications[0];
    assert.equal(before.windows, 1); assert.equal(before.canStart, true);
    const second = await manager.start(source.id, { requestId: 'owned-second-window-01' });
    assert.ok(['APP_STARTING', 'APP_STARTED'].includes(second.code));
    assert.equal(calls.filter(call => call.operation === 'start').at(-1).additional, true);
    const launcher = (await saved()).launcher;
    assert.ok(launcher && launcher.pid !== first.pid);
    trees.push([null, launcher]);
    await until(async () => { const info = (await manager.status()).applications[0]; return info.state === 'running' && info.windows === 2; }, 'second owned window');
    const [secondRoot] = await own(launcher);
    assert.ok(secondRoot && secondRoot.pid !== firstRoot.pid); trees[1][0] = secondRoot;
    assert.deepEqual(await own(first), [firstRoot], 'each launcher vouches only for its own CLI');
    assert.equal(calls.filter(call => call.operation === 'accept-default').length, 2);
    await assert.rejects(manager.close(source.id, { requestId: 'owned-ambiguous-close' }), { code: 'APP_AMBIGUOUS' });
    assert.equal(calls.filter(call => call.operation === 'close').length, 0);
    // Closing one window ends exactly that CLI and its own launcher shell.
    const closed = await manager.closeWindow(source.id, { requestId: 'owned-close-first-window', target: firstRoot, consolePids: [first.pid, firstRoot.pid] });
    assert.equal(closed.code, 'WINDOW_CLOSED'); assert.equal(closed.launcherClosed, true);
    for (const pid of [firstRoot.pid, first.pid]) assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
    for (const pid of [secondRoot.pid, launcher.pid]) assert.doesNotThrow(() => process.kill(pid, 0), 'the other window keeps running');
    const after = (await manager.status()).applications[0];
    assert.equal(after.windows, 1); assert.equal(after.canStart, true); assert.equal(after.canClose, true);
    assert.equal((await manager.closeWindow(source.id, { requestId: 'owned-close-first-again', target: firstRoot, consolePids: [first.pid, firstRoot.pid] })).code, 'WINDOW_ALREADY_CLOSED');
  } catch (error) { primaryError = error; throw error; }
  finally { await finishOwnedFixture(fixture, manager, primaryError, calls); }
});
