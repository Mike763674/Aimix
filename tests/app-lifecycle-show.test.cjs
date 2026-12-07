'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

test('native show pins original process and window identities, reads visibility, and never sends input', { skip: process.platform !== 'win32' }, () => {
  const script = String.raw`
import importlib.util, ctypes, sys
spec=importlib.util.spec_from_file_location('life',sys.argv[1]); m=importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
EXE=r'C:\fixture\claude.exe'; OWNER=r'C:\Windows\System32\conhost.exe'
expected={'pid':123,'exe':EXE,'createdAt':'10000'}
owner={'pid':900,'exe':OWNER,'createdAt':'9000'}
effects=[]; visible=False; foreground=0
class Fn:
    def __init__(self,call): self.call=call
    def __call__(self,*a): return self.call(*a)
class Obj: pass
user=Obj(); api=Obj(); win=Obj(); native=Obj()
def show(hwnd, mode):
    global visible
    assert hwnd==999; effects.append(('show',mode)); visible=True; return True
def focus(hwnd):
    global foreground
    assert hwnd==999; effects.append(('focus',hwnd)); foreground=hwnd; return True
def pid(hwnd,out):
    assert hwnd==999; ctypes.cast(out,ctypes.POINTER(m.DWORD)).contents.value=900; return 1
def rect(hwnd,out):
    r=ctypes.cast(out,ctypes.POINTER(m.Rect)).contents; r.left=0;r.top=0;r.right=800;r.bottom=600;return True
def classname(hwnd,out,length): out.value='ConsoleWindowClass';return 18
for name,fn in {'IsWindow':lambda w:w==999,'IsWindowVisible':lambda w:visible,'IsIconic':lambda w:False,
 'ShowWindow':show,'SetForegroundWindow':focus,'GetForegroundWindow':lambda:foreground,'GetWindowThreadProcessId':pid,
 'GetWindowRect':rect,'GetWindowTextLengthW':lambda w:1,'GetWindowTextW':lambda *a:1,'GetClassNameW':classname,'GetWindow':lambda *a:0}.items(): setattr(user,name,Fn(fn))
api.GetConsoleWindow=Fn(lambda:999);api.FreeConsole=Fn(lambda:True);api.AttachConsole=Fn(lambda pid:pid==123);api.CloseHandle=Fn(lambda h:None)
win.console_pids=lambda:[123];win.identity=lambda h: {k:v for k,v in (expected if h==11 else owner).items() if k!='pid'}
native.api=api;native.win=win;native.open=lambda pid:(11,dict(expected)) if pid==123 else (22,dict(owner)) if pid==900 else None
m.ctypes.WinDLL=lambda *a,**kw:user
request={'operation':'show','executable':EXE,'target':dict(expected)}
before=m.window_operation(native,request,False);assert before['visible'] is False and effects==[]
result=m.window_operation(native,request,True);assert result['visible'] is True and result['foreground'] is True
assert effects==[('show',9),('show',5),('focus',999)]
effects.clear()
try: m.window_operation(native,dict(request,target={**expected,'createdAt':'99999'}),True)
except m.BridgeError as e: assert e.code=='PROCESS_IDENTITY_CHANGED'
else: raise AssertionError('stale target accepted')
assert effects==[]
try: m.window_operation(native,dict(request,target={**expected,'exe':r'C:\other\claude.exe'}),True)
except m.BridgeError as e: assert e.code=='INVALID_WINDOW_TARGET'
else: raise AssertionError('other account accepted')
assert effects==[]
print('show identity and no-input checks passed')
`;
  const result = spawnSync((process.env.AIMIX_TEST_PYTHON || require('node:path').join(require('node:os').homedir(), 'miniconda3', 'python.exe')), ['-I', '-B', '-c', script, path.join(__dirname, '../bridge/native/lifecycle_bridge.py')], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
  assert.equal(result.status, 0, result.stderr || result.stdout);
});

test('ConPTY show follows the exact proxy owner to a verified Terminal host and refuses foreign or changed owners', { skip: process.platform !== 'win32' }, () => {
  const script = String.raw`
import importlib.util,ctypes,sys
spec=importlib.util.spec_from_file_location('life',sys.argv[1]);m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
EXE=r'C:\fixture\pal\claude.exe'
identities={11:{'pid':123,'exe':EXE,'createdAt':'10000'},22:{'pid':900,'exe':r'C:\Program Files\PowerShell\7\pwsh.exe','createdAt':'9000'},
33:{'pid':901,'exe':r'C:\Program Files\WindowsApps\Microsoft.WindowsTerminal_1.24_x64__test\WindowsTerminal.exe','createdAt':'9001'}}
effects=[];visible={999:True,888:False};foreground=0;owner_calls=0;change_owner=False;wrong_class=False
class Fn:
 def __init__(self,call):self.call=call
 def __call__(self,*a):return self.call(*a)
class Obj:pass
u=Obj();api=Obj();win=Obj();n=Obj()
def get_owner(w,kind):
 global owner_calls
 assert w==999 and kind==4
 owner_calls+=1
 return 777 if change_owner and owner_calls>1 else 888
def pid(w,out):ctypes.cast(out,ctypes.POINTER(m.DWORD)).contents.value=900 if w==999 else 901;return 1
def rect(w,out):
 r=ctypes.cast(out,ctypes.POINTER(m.Rect)).contents;r.left=0;r.top=0;r.right=0 if w==999 else 900;r.bottom=0 if w==999 else 700;return True
def classname(w,out,size):out.value='PseudoConsoleWindow' if w==999 else ('OtherHost' if wrong_class else 'CASCADIA_HOSTING_WINDOW_CLASS');return len(out.value)
def show(w,mode):assert w==888;effects.append(('show',w,mode));visible[w]=True;return True
def focus(w):
 global foreground
 assert w==888;effects.append(('focus',w));foreground=w;return True
for name,fn in {'IsWindow':lambda w:w in (999,888),'IsWindowVisible':lambda w:visible[w],'IsIconic':lambda w:False,
'ShowWindow':show,'SetForegroundWindow':focus,'GetForegroundWindow':lambda:foreground,'GetWindowThreadProcessId':pid,
'GetWindowRect':rect,'GetWindowTextLengthW':lambda w:1,'GetWindowTextW':lambda *a:1,'GetClassNameW':classname,'GetWindow':get_owner}.items():setattr(u,name,Fn(fn))
api.GetConsoleWindow=Fn(lambda:999);api.FreeConsole=Fn(lambda:True);api.AttachConsole=Fn(lambda p:p==123);api.CloseHandle=Fn(lambda h:None)
win.console_pids=lambda:[123,900];win.identity=lambda h:{k:v for k,v in identities[h].items() if k!='pid'}
n.api=api;n.win=win;n.open=lambda pid:next(((h,dict(i)) for h,i in identities.items() if i['pid']==pid),None)
m.ctypes.WinDLL=lambda *a,**kw:u
request={'executable':EXE,'target':dict(identities[11])}
r=m.window_operation(n,request,False);assert r['host']=='windows-terminal' and r['window']==888 and not r['visible'] and effects==[]
owner_calls=0;r=m.window_operation(n,request,True);assert r['visible'] and r['foreground'] and r['consoleWindow']==999
assert effects==[('show',888,9),('show',888,5),('focus',888)]
effects.clear();owner_calls=0;change_owner=True
try:m.window_operation(n,request,True)
except m.BridgeError as e:assert e.code=='APP_WINDOW_IDENTITY_CHANGED'
else:raise AssertionError('changed owner accepted')
assert effects==[]
change_owner=False;owner_calls=0;original=identities[33]['exe'];identities[33]['exe']=r'C:\foreign\WindowsTerminal.exe'
try:m.window_operation(n,request,True)
except m.BridgeError as e:assert e.code=='APP_WINDOW_HOST_UNSUPPORTED'
else:raise AssertionError('foreign terminal image accepted')
assert effects==[]
identities[33]['exe']=original;owner_calls=0;wrong_class=True
try:m.window_operation(n,request,True)
except m.BridgeError as e:assert e.code=='APP_WINDOW_HOST_UNSUPPORTED'
else:raise AssertionError('unverified host accepted')
assert effects==[]
print('exact ConPTY owner relation verified without input/close')
`;
  const result = spawnSync((process.env.AIMIX_TEST_PYTHON || require('node:path').join(require('node:os').homedir(), 'miniconda3', 'python.exe')), ['-I', '-B', '-c', script, path.join(__dirname, '../bridge/native/lifecycle_bridge.py')], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
  assert.equal(result.status, 0, result.stderr || result.stdout);
});
