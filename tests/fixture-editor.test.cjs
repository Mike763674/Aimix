'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const python = (process.env.AIMIX_TEST_PYTHON || require('node:path').join(require('node:os').homedir(), 'miniconda3', 'python.exe'));
const workspace = path.resolve(__dirname, '..');
const fixtureScript = path.join(workspace, 'bridge/native/fixture_console.py');
const consoleHelper = path.join(workspace, 'bridge/native/console_bridge.py');
const temporaryRoot = path.join(__dirname, '.tmp');
const placeholder = 'Try "refactor <filepath>"';
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check, label) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) { const value = await check(); if (value) return value; await delay(20); }
  assert.fail('Timed out: ' + label);
}

async function startFixture(t, mode, flags = []) {
  await fs.mkdir(temporaryRoot, { recursive: true });
  const directory = await fs.mkdtemp(path.join(temporaryRoot, 'fixture-editor-'));
  const launched = spawnSync(python, ['-B', fixtureScript, '--launch', '--directory', directory,
    '--session-id', crypto.randomUUID(), '--editor-' + mode, ...flags], { windowsHide: true, encoding: 'utf8', timeout: 5000 });
  assert.equal(launched.status, 0, launched.stderr);
  const ready = await until(async () => {
    try { return JSON.parse(await fs.readFile(path.join(directory, 'ready.json'), 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  }, 'owned editor fixture ready');
  assert.equal(ready.pid, JSON.parse(launched.stdout).pid);
  t.after(async () => {
    await fs.writeFile(path.join(directory, 'stop'), 'stop owned editor fixture');
    await until(async () => { try { await fs.access(path.join(directory, 'stopped.json')); return true; } catch { return false; } }, 'owned editor fixture stopped');
    const real = await fs.realpath(directory), relative = path.relative(await fs.realpath(temporaryRoot), real);
    assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative));
    await fs.rm(real, { recursive: true });
  });
  const readState = async () => JSON.parse(await fs.readFile(path.join(directory, 'editor-state.json'), 'utf8'));
  return { ...ready, directory, readState };
}

function fixtureNative(fixture, operation) {
  const script = String.raw`
import importlib.util,sys,json,ctypes,os
spec=importlib.util.spec_from_file_location('bridge',sys.argv[1]); b=importlib.util.module_from_spec(spec);spec.loader.exec_module(b)
r=json.loads(sys.argv[2]);fd=os.dup(sys.stdout.fileno());win=b.Win32();handle=win.open_process(r['pid']);out=None;inp=None;attached=False
try:
 b.check_identity(win,handle,r['expectedExe'],r['expectedCreatedAt']);win.api.FreeConsole()
 if not win.api.AttachConsole(r['pid']): raise Exception('owned fixture console unavailable')
 attached=True;b.check_console(win,r['pid'],set(r['consolePids']))
 inp=win.open_console_input()
 if r['operation'] in ('end','home'):
  vk,unit=(69,5) if r['operation']=='end' else (65,1)
  records=b.input_records(chr(unit))
  for record in records: record.event.key.virtual_key=vk;record.event.key.scan=win.map_virtual_key(vk);record.event.key.control=8
  written=b.DWORD()
  assert win.api.WriteConsoleInputW(inp,records,len(records),ctypes.byref(written)) and written.value==2
  result={'written':2}
 else:
  out=win.open_console_output();screen=b.capture_screen(win,out)
  info=b.ScreenBufferInfo();assert win.api.GetConsoleScreenBufferInfo(out,ctypes.byref(info))
  width=int(info.size.x);cells=(b.CharInfo*width)();region=b.SmallRect(0,2,width-1,2)
  assert win.api.ReadConsoleOutputW(out,cells,b.Coord(width,1),b.Coord(0,0),ctypes.byref(region))
  count=b.DWORD();assert win.api.GetNumberOfConsoleInputEvents(inp,ctypes.byref(count))
  result={'screen':screen,'attributes':list(sorted(set(int(c.attributes) for c in cells))),'queued':count.value}
 b.check_identity(win,handle,r['expectedExe'],r['expectedCreatedAt']);b.check_console(win,r['pid'],set(r['consolePids']))
 b.write_all(fd,(json.dumps(result,ensure_ascii=True)+'\n').encode())
finally:
 if out:win.api.CloseHandle(out)
 if inp:win.api.CloseHandle(inp)
 if attached:win.api.FreeConsole()
 win.api.CloseHandle(handle);os.close(fd)
`;
  const result = spawnSync(python, ['-I', '-B', '-c', script, consoleHelper, JSON.stringify({ pid: fixture.pid, expectedExe: fixture.expectedExe,
    expectedCreatedAt: fixture.expectedCreatedAt, consolePids: fixture.consolePids, operation })], { windowsHide: true, encoding: 'utf8', timeout: 5000 });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return JSON.parse(result.stdout);
}

test('same-colour placeholder stays at empty editor origin under Ctrl+E and Ctrl+A, with no transcript', { skip: process.platform !== 'win32' }, async t => {
  const fixture = await startFixture(t, 'placeholder');
  const before = fixtureNative(fixture, 'snapshot');
  assert.deepEqual(before.attributes, [7]); assert.equal(before.screen.text.split('\n')[2], '>\u00a0' + placeholder);
  assert.deepEqual(before.screen.cursor, { x: 2, y: 2 });
  fixtureNative(fixture, 'end'); fixtureNative(fixture, 'home');
  // The empty editor has the same caret before and after both keys. Wait for
  // the owned fixture to consume all four events instead of treating an
  // unchanged screenshot as proof that its input queue has already drained.
  const events = await until(async () => {
    const text = await fs.readFile(path.join(fixture.directory, 'events.jsonl'), 'utf8');
    if (!text.endsWith('\n')) return null;
    const rows = text.trim().split('\n').filter(Boolean).map(JSON.parse);
    return rows.length >= 4 ? rows : null;
  }, 'placeholder consumed end and home key pairs');
  const after = fixtureNative(fixture, 'snapshot'); assert.equal(after.screen.text, before.screen.text);
  assert.deepEqual(after.screen.cursor, { x: 2, y: 2 });
  assert.equal((await fixture.readState()).draft, '');
  assert.equal(await fs.readFile(fixture.sessionFile, 'utf8'), '');
  const registry = JSON.parse(await fs.readFile(fixture.registryPath, 'utf8'));
  assert.equal(registry.procStart, fixture.expectedCreatedAt); assert.equal(registry.entrypoint, 'fixture');
  assert.equal(events.length, 4); assert.ok(events.every(event => event.controlKeyState === 8));
});

test('identical visible text is a real draft: Ctrl+E reaches its end and Ctrl+A restores head without modifying text', { skip: process.platform !== 'win32' }, async t => {
  const fixture = await startFixture(t, 'draft');
  const before = fixtureNative(fixture, 'snapshot');
  assert.deepEqual(before.attributes, [7]); assert.equal(before.screen.text.split('\n')[2], '>\u00a0' + placeholder);
  assert.deepEqual(before.screen.cursor, { x: 2, y: 2 });
  fixtureNative(fixture, 'end'); await until(async () => (await fixture.readState()).caret === placeholder.length, 'draft caret end');
  const end = fixtureNative(fixture, 'snapshot'); assert.deepEqual(end.screen.cursor, { x: 2 + placeholder.length, y: 2 });
  assert.equal(end.screen.text, before.screen.text);
  fixtureNative(fixture, 'home'); await until(async () => (await fixture.readState()).caret === 0, 'draft caret head');
  const after = fixtureNative(fixture, 'snapshot'); assert.deepEqual(after.screen.cursor, before.screen.cursor); assert.equal(after.screen.text, before.screen.text);
  assert.equal((await fixture.readState()).draft, placeholder); assert.equal(await fs.readFile(fixture.sessionFile, 'utf8'), '');
});

test('editor rejection fixtures expose unconsumed keys and concurrent display changes', { skip: process.platform !== 'win32' }, async t => {
  const blocked = await startFixture(t, 'draft', ['--editor-no-consume']);
  fixtureNative(blocked, 'end');
  const queue = fixtureNative(blocked, 'snapshot'); assert.ok(queue.queued >= 2); assert.equal((await blocked.readState()).caret, 0);
  assert.equal(await fs.readFile(path.join(blocked.directory, 'events.jsonl'), 'utf8'), '');
  const changing = await startFixture(t, 'placeholder', ['--editor-change-on-end']);
  const before = fixtureNative(changing, 'snapshot'); fixtureNative(changing, 'end');
  await until(async () => (await changing.readState()).draft === ' changed', 'induced concurrent change');
  assert.notEqual(fixtureNative(changing, 'snapshot').screen.text, before.screen.text);
  assert.equal(await fs.readFile(changing.sessionFile, 'utf8'), '');
});

test('every observable fixture repaint step retains the framed editor during busy input', { skip: process.platform !== 'win32' }, () => {
  // A busy send checks the screen again between text and Return. Observe every
  // native rendering call deterministically instead of racing a timed sampler.
  const script = String.raw`
import ctypes, importlib.util, sys
from pathlib import Path
sys.path.insert(0,str(Path(sys.argv[1]).parent))
spec=importlib.util.spec_from_file_location('fixture',sys.argv[1]); f=importlib.util.module_from_spec(spec);spec.loader.exec_module(f)
import claude_busy_input as busy
width=80; cells=[[' ']*width for _ in range(5)]; cursor=[2,2]; observing=False; observations=[]
def screen():
 return {'text':'\n'.join(''.join(row).rstrip() for row in cells),'cursor':{'x':cursor[0],'y':cursor[1]},'columns':width,'rows':len(cells),'clipped':False}
class Call:
 def __init__(self,name,fn):self.name=name;self.fn=fn
 def __call__(self,*args):
  result=self.fn(*args)
  if observing:observations.append((self.name,screen()))
  return result
def info(handle,pointer):pointer._obj.size=f.Coord(width,len(cells));pointer._obj.cursor=f.Coord(*cursor);return 1
def position(handle,value):cursor[:]=[value.x,value.y];return 1
def fill(handle,char,count,point,written):
 cells[point.y][point.x:point.x+count]=[char]*count;written._obj.value=count;return 1
def attr(handle,value,count,point,written):written._obj.value=count;return 1
def write(handle,units,count,written,reserved):
 text=bytes(units)[:count*2].decode('utf-16-le');x,y=cursor
 cells[y][x:x+len(text)]=list(text);cursor[0]+=len(text);written._obj.value=count;return 1
def write_at(handle,units,count,point,written):
 text=bytes(units)[:count*2].decode('utf-16-le');cells[point.y][point.x:point.x+len(text)]=list(text);written._obj.value=count;return 1
class Api:pass
api=Api()
for name,fn in {'CreateFileW':lambda *a:1,'CloseHandle':lambda *a:1,'GetConsoleScreenBufferInfo':info,
 'SetConsoleTextAttribute':lambda *a:1,'SetConsoleCursorPosition':position,'FillConsoleOutputCharacterW':fill,
 'FillConsoleOutputAttribute':attr,'WriteConsoleW':write,'WriteConsoleOutputCharacterW':write_at}.items():setattr(api,name,Call(name,fn))
class Win:
 def __init__(self):self.api=api
 def failure(self,code,message):return RuntimeError(code+': '+message)
win=Win();f.render_editor(win,[],0,True);assert busy.has_editor(screen())
observing=True
for text in ['b','busy fixture correction','', 'x']:
 state=f.render_editor(win,[ord(char) for char in text],len(text),True)
 assert state['draft']==text and state['caret']==len(text)
assert observations
for operation,value in observations:assert busy.has_editor(value),(operation,value)
print('Every fixture repaint step preserves the original busy-write guard')
`;
  const result = spawnSync(python, ['-I', '-B', '-c', script, fixtureScript], { windowsHide: true, encoding: 'utf8', timeout: 5000 });
  assert.equal(result.status, 0, result.stderr || result.stdout);
});
