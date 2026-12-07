'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs/promises'),path=require('node:path');
const {spawnSync}=require('node:child_process');
const {AppLifecycleManager}=require('../bridge/app-lifecycle.cjs');
const {selection,prepareSelection}=require('../bridge/claude-start-project.cjs');
async function fixture(t, sourceOptions = {}){
 const base=path.join(__dirname,'.tmp');await fs.mkdir(base,{recursive:true});const root=await fs.mkdtemp(path.join(base,'start-project-'));await fs.mkdir(path.join(root,'.aimix-local'));const desktop=path.join(root,'Desktop'),original=path.join(root,'Default');await fs.mkdir(desktop);await fs.mkdir(original);
 t.after(async()=>{const real=await fs.realpath(root),within=path.relative(await fs.realpath(base),real);assert.ok(within&&!within.startsWith('..')&&!path.isAbsolute(within));await fs.rm(real,{recursive:true,force:true});});
 const source={id:'pal-cli-lab',label:'Pal fixture',shortcut:path.join(root,'Pal.lnk'),shortcutSha256:'a'.repeat(64),executable:path.join(root,'claude.exe'),pythonPath:path.join(root,'python.exe'),launcherExecutable:path.join(root,'pwsh.exe'),launchScript:path.join(root,'Start.ps1'),launchScriptSha256:'b'.repeat(64),defaultProject:original,...sourceOptions};
 const identity={pid:90001,exe:source.executable,createdAt:'134300000000000000'},launcher={pid:90002,exe:source.launcherExecutable,createdAt:'134300000000000001'},calls=[];const live={roots:[],launcherAlive:false,defaultPrompt:false,trust:true};
 const invokeNative=async request=>{calls.push(request);if(request.operation==='status')return {ok:true,code:'LIFECYCLE_STATUS',...live,launched:request.launcher&&live.launcherAlive?live.roots:[]};if(request.operation==='start'){live.launcherAlive=true;return{ok:true,launcher,code:'SHORTCUT_STARTED'};}if(['select-project','accept-default'].includes(request.operation)){live.defaultPrompt=false;live.roots=[identity];return{ok:true,submitted:true,code:'START_PROJECT_SELECTED'};}if(request.operation==='project-trust'){if(!request.apply)return{ok:true,trustPrompt:live.trust,editorReady:!live.trust};live.trust=false;return{ok:true,code:'PROJECT_TRUST_CONFIRMED',editorReady:true,submitted:true};}throw Error('Unexpected operation '+request.operation);};
 const manager=new AppLifecycleManager({projectRoot:root,sources:[source],desktopPath:desktop,invokeNative,verifySource:async()=>{},prepareProject:(s,p)=>prepareSelection(s,p,{scopeBoundary:root})});
 return {root,desktop,original,source,manager,calls,live};
}
test('desktop startup creates only the explicit project and trusts its observed prompt once',async t=>{
 const env=await fixture(t),m=env.manager;const options=await m.startOptions('pal-cli-lab');assert.equal(options.desktopPath,env.desktop+path.sep);assert.equal(options.defaultProjectPath,env.original);
 await m.start('pal-cli-lab',{requestId:'start-project-once',project:{mode:'desktop',name:'新项目'},trustSelectedProject:true});assert.ok((await fs.stat(path.join(env.desktop,'新项目'))).isDirectory());
 env.live.defaultPrompt=true;await m.status();await m.status();await m.status();
 assert.equal(env.calls.filter(c=>c.operation==='start').length,1);assert.equal(env.calls.filter(c=>c.operation==='select-project').length,1);assert.equal(env.calls.find(c=>c.operation==='select-project').projectPath,path.join(env.desktop,'新项目'));
 assert.equal(env.calls.filter(c=>c.operation==='project-trust'&&c.apply).length,1);assert.equal((await m.status()).applications[0].state,'running');
 await assert.rejects(m.start('pal-cli-lab',{requestId:'start-project-once',project:{mode:'desktop',name:'另一个项目'},trustSelectedProject:true}),{code:'REQUEST_ID_CONFLICT'});await assert.rejects(fs.stat(path.join(env.desktop,'另一个项目')),{code:'ENOENT'});
});
test('default button keeps the registered default and skips input when already trusted',async t=>{
 const env=await fixture(t);env.live.trust=false;
 await env.manager.start('pal-cli-lab',{requestId:'default-project-once',project:{mode:'default'},trustSelectedProject:true});env.live.defaultPrompt=true;await env.manager.status();await env.manager.status();
 assert.equal(env.calls.filter(c=>c.operation==='accept-default').length,1);assert.equal(env.calls.filter(c=>c.operation==='select-project').length,0);assert.equal(env.calls.filter(c=>c.operation==='project-trust'&&c.apply).length,0);
 assert.equal((await env.manager.status()).applications[0].trustState,'not-required');
});

test('existing desktop choices list selectable top-level directories and reuse the registered launcher', async t => {
  const { manager, source, desktop, original, calls } = await fixture(t, { projectArgument: '-ProjectPath' });
  const safe = path.join(desktop, '项目 2');
  await fs.mkdir(path.join(safe, '子目录'), { recursive: true });
  await fs.mkdir(path.join(desktop, '项目 10'));
  await fs.writeFile(path.join(desktop, '单个文件'), 'fixture');
  await fs.symlink(original, path.join(desktop, '链接'), 'junction');
  await fs.mkdir(path.join(desktop, '有钩子的项目', '.claude', 'hooks'), { recursive: true });
  const options = await manager.startOptions(source.id);
  assert.deepEqual(options.desktopFolders, ['项目 2', '项目 10']);
  assert.equal(calls.length, 0);
  await manager.start(source.id, { requestId: 'start-existing-project', project: { mode: 'existing-desktop', name: '项目 2' } });
  const launch = calls.find(call => call.operation === 'start');
  assert.equal(launch.shortcut, source.shortcut);
  assert.equal(launch.projectArgument, '-ProjectPath');
  assert.equal(launch.projectPath, safe);
});

test('existing choice is rechecked after listing and never creates missing folders', async t => {
  const { manager, source, desktop, original, calls } = await fixture(t);
  const name = '待选项目';
  const dir = path.join(desktop, name);
  await fs.mkdir(dir);
  assert.deepEqual((await manager.startOptions(source.id)).desktopFolders, [name]);
  await fs.rmdir(dir);
  const project = { mode: 'existing-desktop', name };
  await assert.rejects(manager.start(source.id, { requestId: 'start-missing-existing', project }), { code: 'START_PROJECT_MISSING' });
  await assert.rejects(fs.stat(dir), { code: 'ENOENT' });
  await fs.symlink(original, dir, 'junction');
  await assert.rejects(manager.start(source.id, { requestId: 'start-aliased-existing', project }), { code: 'PROJECT_PATH_UNSAFE' });
  await fs.unlink(dir);
  await fs.mkdir(path.join(dir, '.claude'), { recursive: true });
  await fs.writeFile(path.join(dir, '.claude', 'settings.local.json'), JSON.stringify({ env: { HTTPS_PROXY: 'fixture' } }));
  await assert.rejects(manager.start(source.id, { requestId: 'start-changed-existing', project }), { code: 'PROJECT_ENVIRONMENT_CHANGE' });
  for (const nested of ['待选项目/子目录', '待选项目\\子目录', '..']) {
    assert.throws(() => selection(source, { mode: 'existing-desktop', name: nested }, { desktopPath: desktop }), { code: 'START_PROJECT_INVALID' });
  }
  assert.equal(calls.some(call => call.operation === 'start'), false);
});

test('start options distinguish an empty desktop from an unavailable desktop and preserve the default', async t => {
  const { manager, source, desktop, original } = await fixture(t);
  assert.deepEqual((await manager.startOptions(source.id)).desktopFolders, []);
  await fs.rmdir(desktop);
  const options = await manager.startOptions(source.id);
  assert.equal(options.desktopFolders, null);
  assert.equal(options.defaultProjectPath, original);
});
test('startup rejects escaped, aliased, file and network-changing project targets',async t=>{
 const env=await fixture(t);for(const name of ['..','../outside','C:\\other','/other','name.','CON','a//b','a\nscript'])assert.throws(()=>selection(env.source,{mode:'desktop',name},{desktopPath:env.desktop}),{code:'START_PROJECT_INVALID'});
 await fs.writeFile(path.join(env.desktop,'file'),'plain');await assert.rejects(prepareSelection(env.source,selection(env.source,{mode:'desktop',name:'file'},{desktopPath:env.desktop}),{scopeBoundary:env.root}));
 const bad=path.join(env.desktop,'network');await fs.mkdir(path.join(bad,'.claude'),{recursive:true});await fs.writeFile(path.join(bad,'.claude/settings.json'),JSON.stringify({env:{HTTP_PROXY:'http://example.invalid'}}));
 await assert.rejects(env.manager.start('pal-cli-lab',{requestId:'unsafe-network-start',project:{mode:'desktop',name:'network'},trustSelectedProject:true}),{code:'PROJECT_ENVIRONMENT_CHANGE'});assert.equal(env.calls.some(c=>c.operation==='start'),false);
});
test('native Trust recognizer handles default No and exact selected directory without accepting a history imitation',()=>{
 const code=String.raw`import importlib.util,sys
spec=importlib.util.spec_from_file_location('life',sys.argv[1]);m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
p='C:\\Users\\fixture\\Desktop\\My Project'
rows=[' '+p,'',' Quick safety check: Is this a project you created or one you trust?','',' > No, exit','   Yes, I trust this folder','',' Enter to confirm · Esc to cancel']
s={'text':'\n'.join(rows),'clipped':False,'cursor':{'x':1,'y':4}}
assert m.project_trust_choice(s,p)['selected']=='no'
assert not m.project_trust_prompt(s,p+'2')
rows[4]='   No, exit';rows[5]=' > Yes, I trust this folder';s['text']='\n'.join(rows);s['cursor']['y']=5
assert m.project_trust_choice(s,p)['selected']=='yes'
s['cursor']['y']=7;assert not m.project_trust_prompt(s,p)
s['cursor']['y']=5;s['clipped']=True;assert not m.project_trust_prompt(s,p)
print('trust guards passed')`;
 const result=spawnSync((process.env.AIMIX_TEST_PYTHON || require('node:path').join(require('node:os').homedir(), 'miniconda3', 'python.exe')),['-I','-B','-c',code,path.join(__dirname,'../bridge/native/lifecycle_bridge.py')],{encoding:'utf8',windowsHide:true,timeout:5000});assert.equal(result.status,0,result.stderr);
});

test('running native Trust queues only one exact-menu selection and Enter, rejecting a different path',async t=>{
 const env=await fixture(t);
 const code=String.raw`import ctypes,importlib.util,sys
spec=importlib.util.spec_from_file_location('native',sys.argv[1]);m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
p=sys.argv[2];other=sys.argv[3];events=[];stage=[0];checks=[]
def screen(*args):
 if stage[0]==2:return {'text':'────────────\n> \n────────────','clipped':False,'cursor':{'x':2,'y':1}}
 rows=[' '+p,'',' Quick safety check: Is this a project you created or one you trust?','',' > No, exit' if stage[0]==0 else '   No, exit','   Yes, I trust this folder' if stage[0]==0 else ' > Yes, I trust this folder','',' Enter to confirm · Esc to cancel']
 return {'text':'\n'.join(rows),'clipped':False,'cursor':{'x':1,'y':4 if stage[0]==0 else 5}}
class API:
 def GetNumberOfConsoleInputEvents(self,h,count):ctypes.cast(count,ctypes.POINTER(m.DWORD))[0]=0;return True
 def WriteConsoleInputW(self,h,records,n,count):
  assert n==2 and records[0].event.key.down and not records[1].event.key.down
  key=records[0].event.key.virtual_key;assert key==(0x28 if stage[0]==0 else m.VK_RETURN)
  events.append(key);stage[0]+=1;ctypes.cast(count,ctypes.POINTER(m.DWORD))[0]=n;return True
class Win:
 api=API()
 def map_virtual_key(self,key):return key
win=Win()
def identity(win,h,exe,created):assert exe=='owned.exe' and created=='134000000000000001';checks.append('identity')
def members(win,pid,approved):assert pid==123 and approved=={123};checks.append('members')
m.capture_screen=screen;m.check_identity=identity;m.check_console=members
request={'pid':123,'expectedExe':'owned.exe','expectedCreatedAt':'134000000000000001','expectedProject':p,'apply':False}
assert m.inspect_project_trust(win,None,None,None,request,{123})['trustPrompt'] is True and events==[]
request['expectedProject']=other;request['apply']=True
try:m.inspect_project_trust(win,None,None,None,request,{123});raise AssertionError('wrong path accepted')
except m.BridgeError as e:assert e.code=='PROJECT_TRUST_PROMPT_MISMATCH'
assert events==[]
request['expectedProject']=p
result=m.inspect_project_trust(win,None,None,None,request,{123})
assert result['code']=='PROJECT_TRUST_CONFIRMED' and result['editorReady'] is True and result['acknowledged'] is False
assert events==[0x28,m.VK_RETURN] and len(checks)>=10
try:m.inspect_project_trust(win,None,None,None,request,{123});raise AssertionError('second acceptance')
except m.BridgeError as e:assert e.code=='PROJECT_TRUST_PROMPT_MISMATCH'
assert events==[0x28,m.VK_RETURN]
print('native trust checks passed')`;
 const result=spawnSync((process.env.AIMIX_TEST_PYTHON || require('node:path').join(require('node:os').homedir(), 'miniconda3', 'python.exe')),['-I','-B','-c',code,path.join(__dirname,'../bridge/native/console_bridge.py'),env.desktop,env.original],{encoding:'utf8',windowsHide:true,timeout:5000});assert.equal(result.status,0,result.stderr);
});
