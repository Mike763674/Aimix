'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { createCodexQuestionTracker, normalizeQuestions, validateAnswers } = require('../bridge/codex-questions.cjs');
const { invokeCodexQuestionControl } = require('../bridge/codex-question-control.cjs');
const caller = '11111111-1111-4111-8111-111111111111';
const thread = '22222222-2222-4222-8222-222222222222';
const turn = '33333333-3333-4333-8333-333333333333';
const questions = normalizeQuestions([{ id: 'direction', header: '方向', question: '接下来做什么？', options: [{ label: '继续', description: '沿原方向' }] }]);
const row = (name, callId, args) => ({ type: 'response_item', payload: { type: 'function_call', name, call_id: callId, arguments: JSON.stringify(args) } });

test('Codex question tracker exposes only explicit public questions and clears the exact async replies', () => {
  const tracker = createCodexQuestionTracker({ delegationSourceThreadId: caller });
  tracker.observe({ type: 'event_msg', payload: { type: 'task_started', turn_id: turn } });
  tracker.observe(row('request_user_input_async', 'call_question', { questions: [{ title: '选择方向', options: ['继续', '调整'] }] }));
  tracker.observe(row('request_user_input_async', 'call_question', { questions: [{ title: '选择方向', options: ['继续', '调整'] }] }));
  tracker.observe(row('exec', 'call_private', { cmd: 'PRIVATE_CANARY' }));
  const [request] = tracker.snapshot();
  assert.equal(tracker.snapshot().length, 1); assert.equal(request.turnId, turn); assert.equal(request.kind, 'async');
  assert.equal(request.questions[0].id, '["request_user_input_async","call_question",0]');
  assert.equal(JSON.stringify(tracker.snapshot()).includes('PRIVATE_CANARY'), false);
  const reply = '<send_user_message_question_reply>\n' + JSON.stringify([{ questionItemId: request.questions[0].id, question: '选择方向', answer: '调整' }]) + '\n</send_user_message_question_reply>';
  tracker.observe({ type: 'response_item', payload: { type: 'function_call_output', name: 'exec', output: reply } });
  assert.equal(tracker.snapshot().length, 1);
  tracker.observe({ type: 'response_item', payload: { type: 'function_call_output', name: 'send_message_to_thread', namespace: 'codex_app',
    output: '<codex_delegation><source_thread_id>' + caller + '</source_thread_id><input>' + reply + '</input></codex_delegation>' } });
  assert.equal(tracker.snapshot().length, 1);
  tracker.observe({ type: 'response_item', payload: { type: 'message', role: 'user',
    content: [{ type: 'input_text', text: reply }] } });
  assert.deepEqual(tracker.snapshot(), []);
  tracker.observe(row('request_user_input_async', 'call_question', { questions: [{ title: '选择方向', options: ['继续', '调整'] }] }));
  assert.deepEqual(tracker.snapshot(), []);
});

test('questions from an old completed turn do not leak into a new task', () => {
  const tracker = createCodexQuestionTracker();
  tracker.observe({ type: 'event_msg', payload: { type: 'task_started', turn_id: turn } });
  tracker.observe(row('request_user_input_async', 'old_q', { questions: [{ title: '旧问题' }] }));
  assert.equal(tracker.snapshot().length, 1);
  tracker.observe({ type: 'event_msg', payload: { type: 'task_started', turn_id: caller } });
  assert.deepEqual(tracker.snapshot(), []);
});

test('blocking question hints stop at their exact tool result and malformed or excessive inputs stay hidden', () => {
  const tracker = createCodexQuestionTracker();
  tracker.observe(row('request_user_input', 'blocking_call', { questions }));
  assert.equal(tracker.snapshot()[0].kind, 'blocking');
  tracker.observe({ type: 'response_item', payload: { type: 'function_call_output', call_id: 'other_call', output: '{}' } });
  assert.equal(tracker.snapshot().length, 1);
  tracker.observe({ type: 'response_item', payload: { type: 'function_call_output', call_id: 'blocking_call', output: '{}' } });
  assert.deepEqual(tracker.snapshot(), []);
  tracker.observe(row('request_user_input_async', 'bad', { questions: [{ title: 'x', options: [{}] }] }));
  assert.deepEqual(tracker.snapshot(), []);
  assert.equal(normalizeQuestions(Array.from({ length: 9 }, () => ({ id: 'x', question: 'q' }))), null);
  assert.throws(() => validateAnswers(questions, { direction: ['继续'], arbitrary: ['yes'] }), { code: 'INVALID_QUESTION_ANSWERS' });
  assert.throws(() => validateAnswers(questions, { direction: [' '] }));
  assert.deepEqual({ ...validateAnswers(questions, { direction: ['自己填写的方向'] }) }, { direction: ['自己填写的方向'] });
});

test('invalid native question operations never launch a helper or generic approval method', async () => {
  let launches = 0;
  const options = { spawnProcess() { launches++; throw new Error(); } };
  for (const request of [{ operation: 'approve' }, { operation: 'answer', method: 'arbitrary' }, { operation: 'questions', binding: {}, threadId: thread, answers: {} }]) {
    assert.equal((await invokeCodexQuestionControl(request, options)).ok, false);
  }
  assert.equal(launches, 0);
});

test('native question bridge filters snapshots and confirms exact replies without retries or tool approvals', () => {
  const binding = { pid: 4242, executable: 'C:\\Programs\\Codex\\Codex.exe', createdAt: '134374099725817461', appToolsPipePath: '\\\\.\\pipe\\codex-app-tools-44444444-4444-4444-8444-444444444444' };
  const request = { operation: 'answer', binding, threadId: thread, nativeRequestId: 73, expectedTurnId: turn, expectedQuestions: questions, answers: { direction: ['继续'] } };
  const script = String.raw`
import copy,importlib.util,json,struct,sys
spec=importlib.util.spec_from_file_location('questions',sys.argv[1]);m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
request=json.loads(sys.argv[2]);thread=request['threadId'];turn=request['expectedTurnId'];binding=request['binding'];client='55555555-5555-4555-8555-555555555555';owner='66666666-6666-4666-8666-666666666666'
class Fake:
 def __init__(self,mode='ok'):self.mode=mode;self.incoming=bytearray();self.next=0;self.answers=0;self.closed=[];self.following=[];self.answered=False
 def open_process(self,pid):self.next+=1;return self.next
 def identity(self,h):return {'exe':binding['executable'],'createdAt':binding['createdAt']}
 def open_pipe(self,name):self.next+=1;return self.next
 def pipe_server_pid(self,h):return binding['pid']
 def close(self,h):self.closed.append(h)
 def frame(self,v):b=json.dumps(v).encode();self.incoming+=struct.pack('<I',len(b))+b
 def state(self):
  q={'id':73,'method':'item/tool/requestUserInput','params':{'threadId':thread,'turnId':turn,'questions':request['expectedQuestions']}}
  if self.mode=='approval':q['method']='item/commandExecution/requestApproval'
  qs=[] if self.answered or self.mode=='missing' else [q]
  item={'type':'userInputResponse','requestId':73,'turnId':turn,'questions':request['expectedQuestions'],'answers':request['answers'],'completed':True}
  return {'id':thread,'requests':qs,'turns':[{'turnId':turn,'items':[item] if self.answered else []}]}
 def transfer(self,h,data,deadline,writing=False):
  if writing:
   msg=json.loads(bytes(data)[4:].decode());method=msg.get('method');params=msg.get('params',{})
   if msg.get('type')=='client-discovery-response':return len(data)
   if method=='thread-stream-following-changed':
    self.following.append(params['following'])
    if params['following']:self.frame({'type':'broadcast','method':'thread-stream-state-changed','version':11,'sourceClientId':client if self.mode=='spoof' else owner,'params':{'conversationId':thread,'hostId':'local','change':{'type':'snapshot','revision':1,'conversationState':self.state()}}})
    return len(data)
   if method=='initialize':result={'clientId':client};by=client
   elif method=='thread-owner-discovery':result={};by=owner
   elif method=='thread-follower-submit-user-input':
    assert params=={'conversationId':thread,'requestId':73,'response':{'answers':{'direction':{'answers':['继续']}}}},params
    self.answers+=1;self.answered=self.mode!='ignored';result={'ok':True};by=owner
    if self.mode=='disconnect':return len(data)
   else:raise AssertionError(method)
   self.frame({'type':'response','requestId':msg['requestId'],'resultType':'success','method':method,'handledByClientId':by,'result':result});return len(data)
  if not self.incoming:raise m.base.PipeError('PIPE_TIMEOUT','PRIVATE_CANARY')
  amount=min(data,17,len(self.incoming));out=bytes(self.incoming[:amount]);del self.incoming[:amount];return out
query={k:v for k,v in request.items() if k in ('operation','binding','threadId')};query['operation']='questions'
f=Fake();r=m.run_request(query,f);assert r['ok'] and len(r['requests'])==1 and f.answers==0,r;assert f.closed==[3,2,1] and f.following[-1] is False
f=Fake();r=m.run_request(request,f);assert r['ok'] and r['code']=='CODEX_QUESTION_ANSWERED' and f.answers==1,r;assert f.closed==[3,2,1];assert '继续' not in json.dumps(r,ensure_ascii=False)
for mode in ('missing','approval','spoof'):
 f=Fake(mode);r=m.run_request(request,f);assert not r['ok'] and not r['uncertain'] and f.answers==0,(mode,r)
for mode in ('ignored','disconnect'):
 f=Fake(mode);r=m.run_request(request,f);assert not r['ok'] and r['uncertain'] and f.answers==1,(mode,r);assert 'PRIVATE_CANARY' not in json.dumps(r)
f=Fake();changed=copy.deepcopy(request);changed['expectedTurnId']=client;r=m.run_request(changed,f);assert not r['ok'] and f.answers==0
f=Fake();changed=copy.deepcopy(request);changed['answers']['extra']=['unsafe'];r=m.run_request(changed,f);assert not r['ok'] and f.answers==0
print(json.dumps({'passed':True,'cases':9}))
`;
  const run = spawnSync('python', ['-I', '-B', '-c', script, path.resolve(__dirname, '../bridge/native/codex_question_bridge.py'), JSON.stringify(request)],
    { windowsHide: true, shell: false, encoding: 'utf8', timeout: 10000 });
  assert.equal(run.status, 0, run.stderr); assert.equal(JSON.parse(run.stdout).passed, true);
});
