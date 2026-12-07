'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const { invokeCodexUiStop } = require('../bridge/codex-ui-stop.cjs');

const threadId = '11111111-1111-4111-8111-111111111111', turnId = '22222222-2222-4222-8222-222222222222';
const binding = { pid: 41002, executable: 'C:\\Example\\ChatGPT.exe', createdAt: '133777123456789012',
  appToolsPipePath: '\\\\.\\pipe\\codex-app-tools-33333333-3333-4333-8333-333333333333' };
const request = { operation: 'stop', binding, threadId, expectedTurnId: turnId, callerThreadId: '44444444-4444-4444-8444-444444444444' };
const invoked = { ok: true, uncertain: false, stopAttempted: true, code: 'CODEX_UI_STOP_INVOKED', threadId, requestedTurnId: turnId,
  identity: { pid: binding.pid, exe: binding.executable, createdAt: binding.createdAt } };

function fixture({ result = invoked, prepare = '{"ready":true}\n', disconnect = false, warning = null } = {}) {
  const calls = [], spawned = {};
  function spawnProcess(command, args) {
    spawned.args = args;
    const child = new EventEmitter();
    child.stdin = new EventEmitter(); child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
    child.kill = () => calls.push('kill');
    child.stdin.write = raw => {
      assert.deepEqual(JSON.parse(raw), request);
      calls.push('prepare'); queueMicrotask(() => { if (warning) child.stderr.emit('data', Buffer.from(warning)); child.stdout.emit('data', Buffer.from(prepare)); });
    };
    child.stdin.end = raw => {
      assert.deepEqual(JSON.parse(raw), { commit: true }); calls.push('commit');
      queueMicrotask(() => {
        if (!disconnect) child.stdout.emit('data', Buffer.from(JSON.stringify(result) + '\n'));
        child.emit('close', disconnect ? 1 : result.ok ? 0 : 2);
      });
    };
    return child;
  }
  return { calls, spawned, spawnProcess, verifyTurn: async () => { calls.push('verify'); } };
}

test('UI Stop waits for the exact active turn and distinguishes a button invocation from a completed interruption', async () => {
  const f = fixture();
  assert.deepEqual(await invokeCodexUiStop(request, f), invoked);
  assert.deepEqual(f.calls, ['prepare', 'verify', 'commit']);
  const changed = fixture();
  const failed = await invokeCodexUiStop(request, { ...changed, verifyTurn: async () => { throw Object.assign(new Error(), { code: 'CODEX_STATE_CHANGED' }); } });
  assert.deepEqual([failed.code, failed.uncertain, failed.stopAttempted], ['CODEX_STATE_CHANGED', false, false]);
  assert.deepEqual(changed.calls, ['prepare', 'kill']);
});

test('a Python warning on stderr neither stops the helper nor turns a completed stop into an unknown outcome', async () => {
  const f = fixture({ warning: 'DeprecationWarning: an API used by the helper is deprecated\n' });
  assert.deepEqual(await invokeCodexUiStop(request, f), invoked);
  assert.deepEqual(f.calls, ['prepare', 'verify', 'commit']);
  assert.deepEqual(f.spawned.args.slice(0, 4), ['-I', '-B', '-W', 'ignore']);
  // An unbounded error stream still stops it, before anything was committed.
  const flood = fixture({ warning: 'x'.repeat(20000) });
  const stopped = await invokeCodexUiStop(request, flood);
  assert.deepEqual([stopped.ok, stopped.uncertain, stopped.stopAttempted], [false, false, false]);
  assert.deepEqual(flood.calls, ['prepare', 'kill']);
});

test('UI Stop rejects caller protection, a lost commit reply and a mismatched native receipt', async () => {
  const f = fixture();
  assert.equal((await invokeCodexUiStop({ ...request, callerThreadId: threadId }, f)).ok, false);
  assert.deepEqual(f.calls, []);
  for (const options of [{ disconnect: true }, { result: { ...invoked, requestedTurnId: threadId } }]) {
    const result = await invokeCodexUiStop(request, fixture(options));
    assert.equal(result.ok, false); assert.equal(result.uncertain, true);
  }
  const notClicked = { ok: false, stopAttempted: false, uncertain: false, code: 'UI_STOP_THREAD_CHANGED' };
  assert.deepEqual(await invokeCodexUiStop(request, fixture({ result: notClicked })), notClicked);
});

test('the native stop helper checks the selected chat twice and invokes only the same composer button once', () => {
  const script = String.raw`
import importlib.util, json, sys
s=importlib.util.spec_from_file_location("stop",sys.argv[1]); m=importlib.util.module_from_spec(s); s.loader.exec_module(m)
r=json.loads(sys.argv[2]); target=r["threadId"]; other=r["callerThreadId"]
class Desktop:
    def __init__(self, ids=(target,target), buttons=(1,1), fails=False):
        self.ids=iter(ids); self.buttons=iter(buttons); self.fails=fails; self.count=0; self.closed=False; self.com=self
    def probe(self): pass
    def foreground(self): pass
    def selected_chat(self,expected): assert expected==target; return next(self.ids)
    def button(self): return next(self.buttons)
    def same_element(self,a,b): return a==b
    def pattern(self,p,n): assert n==10000; return p
    def input_stamp(self): return 42
    def verify_focus(self,s): assert s==42
    def verify(self): return {"pid":r["binding"]["pid"],"exe":r["binding"]["executable"],"createdAt":r["binding"]["createdAt"]}
    def invoke(self,p):
        self.count+=1
        if self.fails: raise ValueError()
    def close(self): self.closed=True
for desktop,commit,code,count,unknown in [
    (Desktop(),True,"CODEX_UI_STOP_INVOKED",1,False), (Desktop((other,)),True,"UI_STOP_THREAD_CHANGED",0,False),
    (Desktop((target,other)),True,"UI_STOP_THREAD_CHANGED",0,False), (Desktop(),False,"CODEX_STATE_CHANGED",0,False),
    (Desktop(buttons=(1,2)),True,"UI_STOP_BUTTON_CHANGED",0,False), (Desktop(fails=True),True,"TURN_INTERRUPT_UNKNOWN",1,True)]:
    answer=m.run(r,lambda:commit,desktop)
    assert answer["code"]==code and answer["uncertain"] is unknown and desktop.count==count and desktop.closed,(code,answer)
class FailedRelease(Desktop):
    def close(self): self.closed=True; raise OSError("synthetic cleanup failure")
for fails,permit,code,uncertain in [(False,True,"CODEX_UI_STOP_INVOKED",False), (True,True,"TURN_INTERRUPT_UNKNOWN",True),
                                    (False,False,"CODEX_STATE_CHANGED",False)]:
    desktop=FailedRelease(fails=fails); answer=m.run(r,lambda:permit,desktop)
    assert answer["code"]==code and answer["uncertain"] is uncertain and answer["stopAttempted"] is permit
    assert desktop.closed and desktop.count==int(permit)
`;
  const python = process.platform === 'win32' ? 'python' : 'python3';
  const r = spawnSync(python, ['-I', '-B', '-c', script, path.resolve(__dirname, '../bridge/native/codex_stop_ui.py'), JSON.stringify(request)],
    { encoding: 'utf8', windowsHide: true, timeout: 5000 });
  assert.equal(r.status, 0, r.stderr);
});

test('the chat-link check restores every original format, preserves a concurrent copy and declines unknown storage formats', () => {
  const python = process.platform === 'win32' ? 'python' : 'python3';
  const r = spawnSync(python, ['-I', '-B', path.join(__dirname, 'fixtures/codex_ui_stop_clipboard.py'),
    path.resolve(__dirname, '../bridge/native/codex_chat_link.py')], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
  assert.equal(r.status, 0, r.stderr);
});

test('Win32 isolated station refuses browser provenance and preserves supported data and competing writes', {skip:process.platform !== 'win32'}, () => {
  const r = spawnSync('python', ['-I', '-B', path.join(__dirname, 'fixtures/codex_clipboard_station.py'),
    path.resolve(__dirname, '../bridge/native/codex_chat_link.py')], {encoding:'utf8', windowsHide:true, timeout:15000});
  assert.equal(r.status,0,r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), {refusedFormatsPreserved:7,refusedSequenceUnchanged:true,
    restoredFormats:5,bytesAndOrderMatch:true,unknownFormatPreserved:true,competingWriterPreserved:true,
    answerReplacedOnlyWithFreshLinks:true,answerGuardCases:3});
});
