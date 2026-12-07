'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const path = require('node:path');
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const { invokeCodexTurnControl, validateCodexTurnControlRequest } = require('../bridge/codex-turn-control.cjs');

// Entirely synthetic. No real AI PID, pipe, credentials, or conversation is used.
const threadId = '11111111-1111-4111-8111-111111111111';
const expectedTurnId = '22222222-2222-4222-8222-222222222222';
const callerThreadId = '33333333-3333-4333-8333-333333333333';
const ownerClientId = '44444444-4444-4444-8444-444444444444';
const binding = { pid: 4242, executable: 'C:\\synthetic\\Codex\\ChatGPT.exe', createdAt: '133700000000000001',
  appToolsPipePath: '\\\\.\\pipe\\codex-app-tools-55555555-5555-4555-8555-555555555555' };
const request = operation => ({ operation, binding: { ...binding }, ...(operation === 'identify' ? {} : { threadId }),
  ...(operation === 'stop' ? { expectedTurnId, callerThreadId } : {}) });
const response = operation => ({ ok: true, acknowledged: false, uncertain: false,
  code: operation === 'identify' ? 'CODEX_IDENTITY_VERIFIED' : operation === 'probe' ? 'CODEX_THREAD_OWNER_VERIFIED' : 'TURN_INTERRUPT_CONFIRMED',
  identity: { pid: binding.pid, exe: binding.executable, createdAt: binding.createdAt },
  ...(operation === 'identify' ? {} : { threadId, ownerClientId }),
  ...(operation === 'stop' ? { requestedTurnId: expectedTurnId, interruptedTurnId: expectedTurnId, stopAttempted: true } : {}) });

test('caller stop remains protected unless the local manager supplies an explicit opt-in',()=>{
  const same={...request('stop'),threadId:callerThreadId};
  assert.throws(()=>validateCodexTurnControlRequest(same),{code:'CALLER_THREAD_PROTECTED'});
  assert.equal(validateCodexTurnControlRequest({...same,allowCallerThread:true}).allowCallerThread,true);
  assert.throws(()=>validateCodexTurnControlRequest({...request('probe'),allowCallerThread:true}),{code:'INVALID_REQUEST'});
  assert.throws(()=>validateCodexTurnControlRequest({...same,allowCallerThread:false}),{code:'INVALID_REQUEST'});
});

function fakeSpawn({ result, hang, exitCode, stderr = '', malformed = false, failToSpawn = false } = {}) {
  const state = { launches: 0, kills: 0, input: null, options: null, args: null };
  state.spawn = (command, args, options) => {
    state.launches++;
    state.command = command;
    state.args = args;
    state.options = options;
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdin = new EventEmitter();
    child.kill = () => { state.kills++; return true; };
    child.stdin.end = input => {
      state.input = JSON.parse(input);
      queueMicrotask(() => {
        if (failToSpawn) { child.emit('error', new Error('PRIVATE_CANARY')); return; }
        child.emit('spawn');
        if (hang) return;
        if (stderr) child.stderr.emit('data', Buffer.from(stderr));
        child.stdout.emit('data', Buffer.from(malformed ? 'PRIVATE_CANARY not json' : JSON.stringify(result)));
        child.emit('close', exitCode ?? (result?.ok ? 0 : 2));
      });
    };
    return child;
  };
  return state;
}

test('Codex identify/probe/stop validate only exact desktop bindings', async () => {
  for (const operation of ['identify', 'probe', 'stop']) {
    const fake = fakeSpawn({ result: response(operation) });
    const value = await invokeCodexTurnControl(request(operation), { spawnProcess: fake.spawn });
    assert.equal(value.ok, true);
    assert.equal(fake.launches, 1);
    assert.equal(fake.kills, 0);
    assert.equal(fake.options.windowsHide, true);
    assert.equal(fake.options.shell, false);
    assert.deepEqual(fake.args.slice(0, 4), ['-I', '-B', '-W', 'ignore']);
    assert.match(fake.args[4], /native[\\/]codex_pipe_bridge\.py$/);
    assert.equal(JSON.stringify(value).includes('appToolsPipePath'), false);
    assert.equal(JSON.stringify(fake.args).includes(binding.appToolsPipePath), false);
    if (operation === 'stop') assert.equal(fake.input.expectedTurnId, expectedTurnId);
  }
});

test('only identify may obtain the initial FILETIME binding', async () => {
  const initial = request('identify');
  delete initial.binding.createdAt;
  assert.equal(validateCodexTurnControlRequest(initial).binding.createdAt, undefined);
  const fake = fakeSpawn({ result: response('identify') });
  assert.equal((await invokeCodexTurnControl(initial, { spawnProcess: fake.spawn })).identity.createdAt, binding.createdAt);
  for (const operation of ['probe', 'stop']) {
    const invalid = request(operation); delete invalid.binding.createdAt;
    assert.throws(() => validateCodexTurnControlRequest(invalid), { code: 'INVALID_BINDING' });
  }
});

test('read identity distinguishes an absent coordination pipe from a verified control binding', async () => {
  const query = { operation: 'identifyRead', binding };
  const base = response('identify');
  for (const available of [false, true]) {
    const reply = { ...base, coordinationAvailable: available, code: available ? base.code : 'CODEX_READ_IDENTITY_VERIFIED' };
    const result = await invokeCodexTurnControl(query, { spawnProcess: fakeSpawn({ result: reply }).spawn });
    assert.equal(result.ok, true); assert.equal(result.coordinationAvailable, available);
    const malformed = await invokeCodexTurnControl(query, { spawnProcess: fakeSpawn({ result: { ...reply, coordinationAvailable: !available } }).spawn });
    assert.equal(malformed.ok, false);
  }
  assert.throws(() => validateCodexTurnControlRequest({ ...query, threadId }), { code: 'INVALID_REQUEST' });
  const result = await invokeCodexTurnControl(request('identify'), {
    spawnProcess: fakeSpawn({ result: { ...base, coordinationAvailable: false, code: 'CODEX_READ_IDENTITY_VERIFIED' } }).spawn
  });
  assert.equal(result.ok, false);
});

test('invalid PID/exe/pipe/current caller/turn must fail before spawning', async () => {
  const invalid = [];
  for (const mutate of [
    x => { x.binding.pid = 0; },
    x => { x.binding.executable = 'C:\\synthetic\\claude.exe'; },
    x => { x.binding.executable = 'C:\\ClaudeCodeCLI-Isolated\\ChatGPT.exe'; },
    x => { x.binding.executable = 'C:\\ClaudeCode-Line02-Independent\\bin\\ChatGPT.exe'; },
    x => { x.binding.executable = '\\\\server\\Codex.exe'; },
    x => { x.binding.appToolsPipePath = '\\\\.\\pipe\\other'; },
    x => { x.threadId = callerThreadId.toUpperCase(); },
    x => { delete x.expectedTurnId; },
    x => { delete x.callerThreadId; },
    x => { x.expectedTurnId = 'latest'; },
    x => { x.prompt = 'PRIVATE_CANARY'; },
    x => { x.operation = 'send'; }
  ]) { const x = request('stop'); mutate(x); invalid.push(x); }
  const fake = fakeSpawn({ result: response('stop') });
  for (const value of invalid) assert.equal((await invokeCodexTurnControl(value, { spawnProcess: fake.spawn })).ok, false);
  assert.equal(fake.launches, 0);
});

test('stop accepts only the expected turn from the original owner response', async () => {
  const result = { ...response('stop'), interruptedTurnId: callerThreadId };
  const fake = fakeSpawn({ result });
  const value = await invokeCodexTurnControl(request('stop'), { spawnProcess: fake.spawn });
  assert.equal(value.code, 'TURN_INTERRUPT_UNKNOWN');
  assert.equal(value.uncertain, true);
  assert.equal(fake.launches, 1);
  const inactive = fakeSpawn({ result: { ...response('stop'), code: 'TURN_NOT_ACTIVE', interruptedTurnId: null } });
  assert.equal((await invokeCodexTurnControl(request('stop'), { spawnProcess: inactive.spawn })).code, 'TURN_NOT_ACTIVE');
});

test('timeout kills only the launched helper and never retries stop', async () => {
  const fake = fakeSpawn({ hang: true });
  const value = await invokeCodexTurnControl(request('stop'), { spawnProcess: fake.spawn, timeoutMs: 100 });
  assert.equal(value.code, 'TURN_INTERRUPT_UNKNOWN');
  assert.equal(value.uncertain, true);
  assert.deepEqual([fake.launches, fake.kills], [1, 1]);
});

test('cancelled operations do not silently continue or retry', async () => {
  const controller = new AbortController(); controller.abort();
  const fake = fakeSpawn({ hang: true });
  const result = await invokeCodexTurnControl(request('stop'), { spawnProcess: fake.spawn, signal: controller.signal });
  assert.equal(result.uncertain, false);
  assert.equal(fake.launches, 0);
  const active = new AbortController();
  const pending = invokeCodexTurnControl(request('stop'), { spawnProcess: fake.spawn, signal: active.signal });
  await Promise.resolve(); active.abort();
  assert.equal((await pending).uncertain, true);
  assert.deepEqual([fake.launches, fake.kills], [1, 1]);
});

test('native errors and invalid output do not disclose raw source/pipe/stderr', async () => {
  for (const options of [
    { malformed: true }, { result: response('stop'), stderr: 'PRIVATE_CANARY' },
    { result: { ok: false, code: 'PIPE_REQUEST_FAILED', reason: 'PRIVATE_CANARY', uncertain: false, acknowledged: false } },
    { failToSpawn: true }
  ]) {
    const fake = fakeSpawn(options);
    const result = await invokeCodexTurnControl(request('stop'), { spawnProcess: fake.spawn });
    assert.equal(result.ok, false);
    assert.equal(JSON.stringify(result).includes('PRIVATE_CANARY'), false);
    assert.equal(fake.launches, 1);
  }
});

const python = process.platform === 'win32' ? (process.env.AIMIX_TEST_PYTHON || require('node:path').join(require('node:os').homedir(), 'miniconda3', 'python.exe')) : 'python3';
test('Python helper synthetic Win32/pipe model enforces identity and one exact stop', {
  skip: process.platform === 'win32' && !fs.existsSync(python) ? 'Bundled test Python unavailable' : false
}, () => {
  const script = String.raw`
import importlib.util, json, struct, sys, copy
spec=importlib.util.spec_from_file_location('bridge',sys.argv[1]); bridge=importlib.util.module_from_spec(spec);spec.loader.exec_module(bridge)
request=json.loads(sys.argv[2]); client='66666666-6666-4666-8666-666666666666';owner='44444444-4444-4444-8444-444444444444'
class Fake:
 def __init__(self,mode='normal'): self.mode=mode;self.calls=[];self.handles=[];self.incoming=bytearray();self.pending=bytearray();self.messages=[];self.interrupts=0
 def open_process(self,pid): self.calls.append('process');self.handles.append(1);return 1
 def identity(self,h):
  if self.mode=='exited': raise bridge.PipeError('TARGET_EXITED','gone')
  return {'exe':request['binding']['executable'] if self.mode!='wrong-exe' else 'C:\\other\\ChatGPT.exe','createdAt':request['binding']['createdAt'] if self.mode!='wrong-time' else '1'}
 def open_pipe(self,p):
  self.calls.append(('pipe',p))
  if self.mode=='missing-pipe': raise bridge.PipeError('PIPE_UNAVAILABLE','absent')
  h=len(self.handles)+1;self.handles.append(h);return h
 def pipe_server_pid(self,h):return 999 if self.mode=='wrong-peer' and h==3 else request['binding']['pid']
 def close(self,h):self.calls.append(('close',h))
 def transfer(self,h,data,deadline,writing=False):
  assert h==3,'all protocol traffic stays on the exact coordination handle'
  if writing:
   amount=min(7,len(data));self.pending.extend(data[:amount])
   if len(self.pending)>=4:
    length=struct.unpack('<I',self.pending[:4])[0]
    if len(self.pending)==length+4:
     m=json.loads(self.pending[4:]);self.pending.clear();self.messages.append(m)
     if m['method']=='initialize': assert m['params']=={'clientType':'aimix'};result={'clientId':client};who=client
     elif m['method']=='thread-owner-discovery':assert m['version']==1 and m['params']=={'hostId':'local','conversationId':request['threadId']};result={'supportsUntrustedAppInput':True};who=owner
     else:
      assert m['method']=='thread-follower-interrupt-turn' and m['version']==4 and m['targetClientId']==owner and 'hostId' not in m
      assert m['params']=={'conversationId':request['threadId'],'mode':'user-stop','expectedTurnId':request['expectedTurnId']}
      self.interrupts+=1;who=owner;result={'ok':True,'interruptedTurnId':None if self.mode=='inactive' else request['expectedTurnId']}
      if self.mode=='wrong-turn':result['interruptedTurnId']=client
      if self.mode=='wrong-owner':who=client
     response={'type':'response','requestId':m['requestId'],'method':m['method'],'resultType':'success','handledByClientId':who,'result':result}
     if self.mode=='owner-missing' and m['method']=='thread-owner-discovery':response={'type':'response','requestId':m['requestId'],'resultType':'error','error':'no-client-found'}
     encoded=json.dumps(response).encode();self.incoming.extend(struct.pack('<I',len(encoded))+encoded)
   return amount
  if self.mode=='disconnect' and self.interrupts:raise bridge.PipeError('PIPE_IO_FAILED','PRIVATE_CANARY')
  if not self.incoming:raise bridge.PipeError('PIPE_TIMEOUT','PRIVATE_CANARY')
  count=min(data,5,len(self.incoming));out=bytes(self.incoming[:count]);del self.incoming[:count];return out
results=[]
for op in ('identify','probe','stop'):
 r=copy.deepcopy(request);r['operation']=op
 if op=='identify':r={k:v for k,v in r.items() if k in ('operation','binding')};del r['binding']['createdAt']
 if op=='probe':del r['expectedTurnId'];del r['callerThreadId']
 f=Fake();o=bridge.run_request(r,f);assert o['ok'],o;assert f.interrupts==(1 if op=='stop' else 0);assert [x for x in f.calls if isinstance(x,tuple) and x[0]=='close']==[('close',3),('close',2),('close',1)];results.append(o['code'])
for mode in ('wrong-exe','wrong-time','exited','wrong-peer','missing-pipe','owner-missing'):
 f=Fake(mode);o=bridge.run_request(request,f);assert not o['ok'] and not o['uncertain'],o;assert f.interrupts==0;assert sum(1 for x in f.calls if isinstance(x,tuple) and x[0]=='close')==len(f.handles);results.append(o['code'])
for mode in ('disconnect','wrong-turn','wrong-owner'):
 f=Fake(mode);o=bridge.run_request(request,f);assert o['code']=='TURN_INTERRUPT_UNKNOWN' and o['uncertain'];assert f.interrupts==1;assert 'PRIVATE_CANARY' not in json.dumps(o);results.append(o['code'])
f=Fake('inactive');o=bridge.run_request(request,f);assert o['code']=='TURN_NOT_ACTIVE' and f.interrupts==1
for mutate in ('turn','caller','self','path','pipe'):
 r=copy.deepcopy(request)
 if mutate=='turn':r.pop('expectedTurnId')
 if mutate=='caller':r.pop('callerThreadId')
 if mutate=='self':r['threadId']=r['callerThreadId']
 if mutate=='path':r['binding']['executable']='C:\\ClaudeCodeCLI-Isolated\\claude.exe'
 if mutate=='pipe':r['binding']['appToolsPipePath']='\\\\.\\pipe\\unrelated'
 f=Fake();o=bridge.run_request(r,f);assert not o['ok'] and not f.calls,o
chunks=[];bridge.write_all(1,b'abcdef',lambda fd,data:(chunks.append(data[:2]) or min(2,len(data))));assert b''.join(chunks)==b'abcdef'
try:bridge.write_all(1,b'abc',lambda fd,data:0);raise AssertionError('zero write accepted')
except OSError:pass
print(json.dumps({'ok':True,'cases':len(results)+8}))
`;
  const run = spawnSync(python, ['-I', '-B', '-c', script,
    path.resolve(__dirname, '../bridge/native/codex_pipe_bridge.py'), JSON.stringify(request('stop'))], {
    windowsHide: true, shell: false, encoding: 'utf8', timeout: 10000
  });
  assert.equal(run.error, undefined, run.error?.message);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(JSON.parse(run.stdout).ok, true);
});
