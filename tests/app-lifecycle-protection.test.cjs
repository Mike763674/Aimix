'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const python = (process.env.AIMIX_TEST_PYTHON || require('node:path').join(require('node:os').homedir(), 'miniconda3', 'python.exe'));
const helper = path.join(__dirname, '../bridge/native/lifecycle_bridge.py');

test('native lifecycle distinguishes denied termination from exited processes and preserves protected subtrees', { skip: process.platform !== 'win32' }, () => {
  const script = String.raw`
import importlib.util, sys, ctypes, os
spec = importlib.util.spec_from_file_location('life', sys.argv[1]); m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)

class DeniedApi:
    def OpenProcess(self, flags, inherit, pid):
        if flags & 1: ctypes.set_last_error(5); return None
        return 1
    def WaitForSingleObject(self, handle, wait): return 258
    def CloseHandle(self, handle): pass
denied = object.__new__(m.Native); denied.api = DeniedApi(); denied.win = None
try: denied.open(222, True)
except m.BridgeError as e: assert e.code == 'PROCESS_CLOSE_DENIED'
else: raise AssertionError('a live process without termination rights was treated as gone')
class MissingApi(DeniedApi):
    def OpenProcess(self, flags, inherit, pid): ctypes.set_last_error(87); return None
missing = object.__new__(m.Native); missing.api = MissingApi(); missing.win = None
assert missing.open(222, True) is None
class QueryDeniedApi(DeniedApi):
    def OpenProcess(self, flags, inherit, pid): ctypes.set_last_error(5); return None
query = object.__new__(m.Native); query.api = QueryDeniedApi(); query.win = None
try: query.open(222)
except m.BridgeError as e: assert e.code == 'PROCESS_IDENTITY_UNAVAILABLE'
else: raise AssertionError('query denied was treated as stopped')

EXE = r'C:\fixture\pal\claude.exe'; OTHER = r'C:\fixture\moss\claude.exe'
def ident(pid, exe, created=None): return {'pid':pid,'exe':exe,'createdAt':str(created if created is not None else 10000+pid)}
world = {
 100:(ident(100, EXE), 1),
 101:(ident(101, r'C:\fixture\worker.exe'),100),
 102:(ident(102, r'C:\fixture\mihomo.exe'),100),
 103:(ident(103, r'C:\fixture\proxy-worker.exe'),102),
 104:(ident(104, OTHER),100),
 105:(ident(105, r'C:\fixture\max-worker.exe'),104),
 106:(ident(106, r'C:\fixture\node.exe'),100),
 107:(ident(107, r'C:\fixture\bridge-helper.exe'),106),
 108:(ident(108, r'C:\fixture\ordinary-leaf.exe'),101),
 109:(ident(109, r'C:\fixture\unrelated.exe',1),100),
 110:(ident(110, r'C:\fixture\ClaudeCode-XX-Independent\bin\sing-box.exe'),100),
 111:(ident(111, r'C:\fixture\sidecar.exe'),110),
 112:(ident(112, r'C:\fixture\ClaudeCode-XX-Independent\network\tunnel-helper.exe'),100),
 113:(ident(113, r'C:\fixture\ClaudeCode-Line02-Independent\network\tunnel-helper.exe'),100),
 os.getpid():(ident(os.getpid(), r'C:\fixture\python.exe'),100),
}
killed = []; closed = []
class TreeApi:
    def WaitForSingleObject(self, handle, wait): return 0 if handle in killed else 258
    def TerminateProcess(self, handle, code): killed.append(handle); return True
    def CloseHandle(self, handle): closed.append(handle)
class Tree:
    api = TreeApi()
    def open(self,pid,terminate=False): return (pid,dict(world[pid][0])) if pid in world and pid not in killed else None
    def table(self): return {pid:{'pid':pid,'parentPid':parent,'name':os.path.basename(value['exe'])} for pid,(value,parent) in world.items() if pid not in killed}
request = {'executable':EXE,'roots':[world[100][0]],'preservePids':[106],'preserveExecutables':[OTHER]}
result = m.close_tree(Tree(), request)
assert result['code'] == 'APP_CLOSED'
assert set(killed) == {100,101,108}, killed
assert not ({102,103,104,105,106,107,109,os.getpid()} & set(killed))
assert result['preservedCount'] == 11, result

killed.clear(); closed.clear()
class WrongGeneration(Tree):
    def open(self,pid,terminate=False):
        pair = super().open(pid,terminate)
        if pair and pid == 100: pair[1]['createdAt'] = '99999'
        return pair
try: m.close_tree(WrongGeneration(), request)
except m.BridgeError as e: assert e.code == 'PROCESS_IDENTITY_CHANGED'
else: raise AssertionError('reused PID was targeted')
assert killed == []

try: m.close_tree(Tree(),dict(request,roots=[world[104][0]]))
except m.BridgeError as e: assert e.code == 'INVALID_CLOSE_TARGET'
else: raise AssertionError('a different account was accepted as root')
assert killed == []

class DeniedTree(Tree):
    def open(self,pid,terminate=False):
        if pid == 101: raise m.BridgeError('PROCESS_CLOSE_DENIED','synthetic denial')
        return super().open(pid,terminate)
try: m.close_tree(DeniedTree(),request)
except m.BridgeError as e: assert e.code == 'PROCESS_CLOSE_DENIED'
else: raise AssertionError('incomplete close was reported as success')
assert killed == []
print('native denial, exact identity, other-account, proxy and bridge preservation passed')
`;
  const result = spawnSync(python, ['-I', '-B', '-c', script, helper], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
  assert.equal(result.error, undefined);
  assert.equal(result.status, 0, result.stderr || result.stdout);
});

test('close preflight failures remain unattempted and late inaccessible descendants are all watched', { skip: process.platform !== 'win32' }, () => {
  const script = String.raw`
import importlib.util, sys, os
spec = importlib.util.spec_from_file_location('life', sys.argv[1]); m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
EXE = r'C:\fixture\claude.exe'
def ident(pid): return {'pid':pid,'exe':EXE if pid==100 else r'C:\fixture\worker.exe','createdAt':str(10000+pid)}
class Clock:
    now=0
    def monotonic(self): self.now += 0.01; return self.now
    def sleep(self, _): pass
m.time = Clock()
class Api:
    def __init__(self): self.killed=[]
    def CloseHandle(self, _): pass
    def WaitForSingleObject(self, handle, _): return 0 if handle in self.killed else 258
    def TerminateProcess(self, handle, _): self.killed.append(handle); return True
class Tree:
    def __init__(self, mode): self.mode=mode; self.api=Api()
    def table(self):
        if self.mode=='large': return {pid:{'pid':pid,'parentPid':1 if pid==100 else 100,'name':'worker.exe'} for pid in range(100,358)}
        if self.api.killed: return {102:{'pid':102,'parentPid':100,'name':'late.exe'},103:{'pid':103,'parentPid':102,'name':'child.exe'}}
        return {100:{'pid':100,'parentPid':1,'name':'claude.exe'},101:{'pid':101,'parentPid':100,'name':'worker.exe'}}
    def open(self,pid,terminate=False):
        if self.mode=='denied' or (self.mode=='late' and pid==102): raise m.BridgeError('PROCESS_CLOSE_DENIED','synthetic denial')
        return None if pid in self.api.killed else (pid,ident(pid))
for mode in ('denied','large','late'):
    tree=Tree(mode)
    try:m.close_tree(tree,{'executable':EXE,'roots':[ident(100)]})
    except m.BridgeError as error:
        if mode in ('denied','large'):
            assert tree.api.killed==[], (mode,tree.api.killed)
            assert error.details['terminationAttempted'] is False
            assert not error.details.get('closeWatchIncomplete'), error.details
        else:
            assert error.details['terminationAttempted'] is True and tree.api.killed==[100,101]
            assert error.details['closeWatch']==[{'pid':102,'createdAt':None},{'pid':103,'createdAt':None}], error.details
            assert not error.details.get('closeWatchIncomplete'), error.details
    else:raise AssertionError(mode+' unexpectedly succeeded')
print('preflight did not terminate; late parent and child retained for read-only checks')
`;
  const result = spawnSync(python, ['-I', '-B', '-c', script, helper], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
  assert.equal(result.status, 0, result.stderr || result.stdout);
});

test('a process still exiting is awaited instead of being terminated twice and reported as refusing', { skip: process.platform !== 'win32' }, () => {
  const script = String.raw`
import importlib.util, sys, ctypes, os
spec = importlib.util.spec_from_file_location('life', sys.argv[1]); m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
EXE = r'C:\fixture\codex\Codex.exe'
def ident(pid, exe): return {'pid': pid, 'exe': exe, 'createdAt': str(10000 + pid)}
world = {100: (ident(100, EXE), 1), 101: (ident(101, r'C:\fixture\codex\gpu.exe'), 100), 102: (ident(102, r'C:\fixture\codex\crashpad.exe'), 100)}
clock = [0.0]
m.time.monotonic = lambda: clock[0]
m.time.sleep = lambda seconds: clock.__setitem__(0, clock[0] + seconds)
def run(gone_at, refuse=()):
    # gone_at: when a process is fully gone. Windows refuses TerminateProcess
    # with access denied for a process that is already exiting.
    clock[0] = 0.0; attempts = []
    class Api:
        def WaitForSingleObject(self, handle, wait): return 0 if handle in gone_at and clock[0] >= gone_at[handle] else 258
        def TerminateProcess(self, handle, code):
            attempts.append(handle)
            if handle in refuse: ctypes.set_last_error(6); return False
            if handle in gone_at: ctypes.set_last_error(5); return False
            gone_at[handle] = clock[0] + 0.3; return True
        def CloseHandle(self, handle): pass
    class Tree:
        api = Api()
        def gone(self, pid): return pid in gone_at and clock[0] >= gone_at[pid]
        def open(self, pid, terminate=False): return (pid, dict(world[pid][0])) if pid in world and not self.gone(pid) else None
        def table(self): return {pid: {'pid': pid, 'parentPid': parent, 'name': os.path.basename(value['exe'])} for pid, (value, parent) in world.items() if not self.gone(pid)}
    try: return m.close_tree(Tree(), {'executable': EXE, 'roots': [world[100][0]]}), attempts
    except m.BridgeError as failure: return failure, attempts
# 100 and 101 take 0.3 s to finish exiting after termination; 102 is already
# exiting by itself because its parent is going away.
result, attempts = run({102: 0.2})
assert isinstance(result, dict) and result['code'] == 'APP_CLOSED', getattr(result, 'code', result)
assert sorted(attempts) == [100, 101, 102], attempts
result, attempts = run({102: 10 ** 9})
assert result.code == 'PROCESS_CLOSE_TIMEOUT' and result.details['uncertain'] is True, result.code
assert result.details['lingering'] == [{'pid': 102, 'name': 'crashpad.exe'}], result.details
assert result.details['closeWatch'] == [{'pid': 102, 'createdAt': '10102'}], result.details
assert sorted(attempts) == [100, 101, 102], attempts
result, attempts = run({}, refuse={101})
assert result.code == 'PROCESS_CLOSE_FAILED' and result.details['lingering'] == [{'pid': 101, 'name': 'gpu.exe'}], (result.code, result.details)
print('exiting processes awaited; lingering ones named')
`;
  const result = spawnSync(python, ['-I', '-B', '-c', script, helper], { encoding: 'utf8', windowsHide: true, timeout: 10000 });
  assert.equal(result.error, undefined);
  assert.equal(result.status, 0, result.stderr || result.stdout);
});

test('native residual checks read exact process identities, retain legacy PIDs, and never terminate anything', { skip: process.platform !== 'win32' }, () => {
  const script = String.raw`
import importlib.util, sys
spec = importlib.util.spec_from_file_location('life', sys.argv[1]); m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
class Api:
    def CloseHandle(self, handle): pass
    def TerminateProcess(self, *args): raise AssertionError('a status check terminated a process')
class Native:
    api = Api()
    def open(self, pid, terminate=False):
        assert terminate is False
        if pid == 100: return (pid, {'pid':pid,'exe':r'C:\fixture\worker.exe','createdAt':'10100'})
        if pid == 101: return (pid, {'pid':pid,'exe':r'C:\unrelated\reused.exe','createdAt':'99999'})
        return None
watch = [{'pid':100,'createdAt':'10100'},{'pid':101,'createdAt':'10101'},{'pid':102,'createdAt':'10102'}]
assert m.remaining_close_processes(Native(), watch) == [watch[0]]
assert m.remaining_close_processes(Native(), [{'pid':101,'createdAt':None}]) == [{'pid':101,'createdAt':None}]
class Denied(Native):
    def open(self, pid, terminate=False): raise m.BridgeError('PROCESS_IDENTITY_UNAVAILABLE','denied')
try: m.remaining_close_processes(Denied(), watch)
except m.BridgeError as error: assert error.code == 'PROCESS_IDENTITY_UNAVAILABLE'
else: raise AssertionError('access denied was treated as exited')
print('residual identity and legacy-PID checks passed')
`;
  const result = spawnSync(python, ['-I', '-B', '-c', script, helper], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
  assert.equal(result.status, 0, result.stderr || result.stdout);
});

test('independent Node processes sharing the workspace reserve one shortcut and do not replay it after restart', { skip: process.platform !== 'win32', timeout: 10000 }, async t => {
  const base = path.join(__dirname, '.tmp'); await fs.mkdir(base, { recursive: true });
  const root = await fs.mkdtemp(path.join(base, 'lifecycle-process-lock-')); await fs.mkdir(path.join(root, '.aimix-local'));
  t.after(async () => {
    const real = await fs.realpath(root), relative = path.relative(await fs.realpath(base), real);
    assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative));
    await fs.rm(real, { recursive: true, force: true });
  });
  const runner = path.join(root, 'runner.cjs');
  await fs.writeFile(runner, String.raw`
const fs=require('node:fs/promises'), path=require('node:path');
const {AppLifecycleManager}=require(process.argv[2]);
const projectRoot=process.argv[3], requestId=process.argv[4];
const source={id:'pal-cli-lab',label:'Synthetic process fixture',shortcut:'C:\\fixture\\Pal.lnk',shortcutSha256:'a'.repeat(64),
executable:'C:\\fixture\\claude.exe',pythonPath:'C:\\fixture\\python.exe',launcherExecutable:'C:\\fixture\\powershell.exe',
launchScript:'C:\\fixture\\Start.ps1',launchScriptSha256:'b'.repeat(64),defaultProject:'C:\\fixture\\project'};
const manager=new AppLifecycleManager({projectRoot,sources:[source],verifySource:async()=>{},invokeNative:async request=>{
if(request.operation==='status')return {ok:true,roots:[],launcherAlive:Boolean(request.launcher),defaultPrompt:false};
if(request.operation!=='start')throw new Error('unexpected input or native action');
await fs.appendFile(path.join(projectRoot,'starts.log'),String(process.pid)+'\n');
await new Promise(resolve=>setTimeout(resolve,100));
return {ok:true,code:'SHORTCUT_STARTED',launcher:{pid:100001,exe:source.launcherExecutable,createdAt:'134000000000000001'}};
}});
(async()=>{let value;try{value=await manager.start(source.id,{requestId});}catch(error){value={code:error.code};}await manager.shutdown();process.stdout.write(JSON.stringify({requestId,...value}));})().catch(error=>{process.stderr.write(error.stack);process.exitCode=1;});
`);
  const run = requestId => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [runner, path.join(__dirname, '../bridge/app-lifecycle.cjs'), root, requestId], { windowsHide: true, shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '', errors = '';
    child.stdout.on('data', chunk => { output += chunk; }); child.stderr.on('data', chunk => { errors += chunk; });
    child.once('error', reject); child.once('close', code => {
      if (code !== 0) return reject(new Error(errors || 'fixture child failed'));
      try { resolve(JSON.parse(output)); } catch (error) { reject(error); }
    });
  });
  const results = await Promise.all([run('independent-left-001'), run('independent-right-001')]);
  // Under load the loser may outwait the 2.5 s lock deadline; that refusal is
  // as safe as seeing the pending start. Anything else (e.g. ENOENT) fails.
  const loser = results.find(item => item.code !== 'APP_STARTING');
  assert.equal(results.filter(item => item.code === 'APP_STARTING').length, 1, JSON.stringify(results));
  assert.ok(['APP_START_PENDING', 'LIFECYCLE_BUSY'].includes(loser.code), JSON.stringify(results));
  assert.equal((await fs.readFile(path.join(root, 'starts.log'), 'utf8')).trim().split('\n').length, 1);
  const original = results.find(item => item.code === 'APP_STARTING');
  const repeated = await run(original.requestId);
  assert.equal(repeated.deduplicated, true);
  assert.equal((await fs.readFile(path.join(root, 'starts.log'), 'utf8')).trim().split('\n').length, 1);
});
