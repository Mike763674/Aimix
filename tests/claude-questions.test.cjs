'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { createClaudeQuestionTracker, parseQuestion, validateAnswers } = require('../bridge/claude-questions.cjs');
const { ClaudeDirectControlSession } = require('../bridge/claude-direct-control-session.cjs');
const { invokeNative } = require('../bridge/pal-control-session.cjs');

test('native wizard handles installed CLI custom hints, multi-select submission, scrolling and wrapped review', () => {
  const result = spawnSync('python', ['-I', '-B', path.join(__dirname, 'fixtures/claude_question_cases.py'),
    path.join(__dirname, '../bridge/native/claude_questions.py')], { encoding: 'utf8', windowsHide: true, timeout: 15000 });
  assert.equal(result.status, 0, result.stderr);
});

const tool = () => ({ type: 'tool_use', id: 'toolu_question_fixture', name: 'AskUserQuestion', input: { questions: [
  { header: 'Color', question: 'Which color should the fixture use?', options: [{ label: 'Red', description: 'First color' }, { label: 'Green', description: 'Second color' }], multiSelect: false }
] } });
const row = block => ({ type: 'assistant', message: { id: 'assistant-fixture', role: 'assistant', content: [block] } });
const binding = { profileId: 'pal-cli-lab', phase: 'read-only', pid: 321, createdAt: '134000000000000321',
  executable: 'D:\\SyntheticPal\\bin\\claude.exe', configDir: 'D:\\SyntheticPal\\config',
  sessionFile: 'D:\\SyntheticPal\\config\\projects\\fixture\\00000000-0000-4000-8000-000000000321.jsonl',
  sessionId: '00000000-0000-4000-8000-000000000321' };
const identity = () => ({ ok: true, pid: binding.pid, identity: { exe: binding.executable, createdAt: binding.createdAt }, consolePids: [321] });

async function temporary(t) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'aimix-question-test-')));
  t.after(async () => {
    const relative = path.relative(await fs.realpath(os.tmpdir()), root);
    assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative));
    await fs.rm(root, { recursive: true, force: true });
  });
  return root;
}

function harness(root, state = { status: 'waiting', unknown: false, matching: true }) {
  const tracker = createClaudeQuestionTracker(); tracker.observe(row(tool()));
  const calls = [];
  const session = new ClaudeDirectControlSession(binding, { projectRoot: root, autoPoll: false, panelAttempts: 1,
    control: { approvedConsolePids: [321], receiptDirectory: path.join(root, '.aimix-local', 'control-receipts') },
    validateSelection: async () => binding, identify: async () => identity(),
    readRegistry: async () => ({ pid: 321, sessionId: binding.sessionId, status: state.status }),
    createReader: () => ({ readNew: async () => ({ events: [], warnings: [], reset: false }), close: async () => {}, questions: () => tracker.snapshot(), questionResolutions: () => tracker.resolutions() }),
    invokeNative: async request => {
      calls.push(request);
      if (request.operation === 'probe') return { ...identity(), code: 'PROBE_OK' };
      if (request.operation === 'question-inspect') return { ...identity(), code: 'QUESTION_STATUS', acknowledged: false, questionReady: state.matching, activeQuestionId: 'question-0' };
      assert.equal(request.operation, 'answer-question');
      assert.equal(request.question.requestId, tool().id);
      if (!state.unknown) {
        tracker.observe({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: tool().id, content: 'fixture answered' }] } });
        state.status = 'busy';
      }
      return { ...identity(), code: 'QUESTION_ANSWER_SUBMITTED', submitted: true, acknowledged: false, eventsWritten: 4 };
    } });
  return { session, state, tracker, calls, writes: () => calls.filter(call => call.operation === 'answer-question') };
}

test('Claude tracker exposes only bounded AskUserQuestion fields and removes the exact answered request', () => {
  const tracker = createClaudeQuestionTracker(), block = tool();
  block.input.secret = 'never expose'; block.input.questions[0].private = 'never expose';
  tracker.observe(row(block)); tracker.observe({ ...row(tool()), type: 'api-request-blob' });
  assert.equal(tracker.snapshot().length, 1);
  assert.equal(JSON.stringify(tracker.snapshot()).includes('never expose'), false);
  tracker.observe(row({ ...tool(), id: 'toolu_bash', name: 'Bash' }));
  assert.equal(tracker.snapshot().length, 1);
  tracker.observe({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'different', content: 'unrelated' }] } });
  assert.equal(tracker.snapshot().length, 1);
  tracker.observe({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: block.id, is_error: true, content: 'cancelled' }] } });
  assert.deepEqual(tracker.snapshot(), []); tracker.observe(row(block)); assert.deepEqual(tracker.snapshot(), []);
  assert.deepEqual(tracker.resolutions().find(item => item.requestId === block.id), { requestId: block.id, failed: true });
  assert.equal(JSON.stringify(tracker.resolutions()).includes('cancelled'), false);
  const bad = tool(); bad.input.questions[0].options[1].label = 'Red'; assert.equal(parseQuestion(bad, 'turn'), null);
});

test('question outcome metadata distinguishes answered from failed, is bounded and retains no result body', () => {
  const tracker = createClaudeQuestionTracker(); tracker.observe(row(tool()));
  tracker.observe({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: tool().id,
    content: 'A private answer that must not be retained' }] } });
  assert.deepEqual(tracker.resolutions(), [{ requestId: tool().id, failed: false }]);
  const exposed = tracker.resolutions(); exposed[0].failed = true;
  assert.equal(tracker.resolutions()[0].failed, false);
  for (let index = 0; index < 1050; index++) tracker.observe({ type: 'user', message: { content: [{ type: 'tool_result',
    tool_use_id: 'other-result-' + index, is_error: index % 2 === 0, content: 'private-' + index }] } });
  assert.equal(tracker.resolutions().length, 1024);
  assert.equal(JSON.stringify(tracker.resolutions()).includes('private'), false);
});

test('explicit answer validation does not infer defaults and rejects extra questions, multiple single choices and control text', () => {
  const request = parseQuestion(tool(), 'turn');
  for (const answers of [{}, { 'question-0': [] }, { 'question-0': ['Red', 'Green'] }, { 'question-0': ['text\nreturn'] }, { 'question-0': ['Red'], extra: ['Green'] }]) {
    assert.throws(() => validateAnswers(request, answers), { code: 'INVALID_QUESTION_ANSWERS' });
  }
  assert.deepEqual(validateAnswers(request, { 'question-0': ['A custom answer'] }), { 'question-0': ['A custom answer'] });
  assert.deepEqual(validateAnswers(request, { 'question-0': ['中文回答，含全角标点'] }), { 'question-0': ['中文回答，含全角标点'] });
});

test('a custom answer the terminal cannot read back is refused before any input', () => {
  const request = parseQuestion(tool(), 'turn');
  assert.throws(() => validateAnswers(request, { 'question-0': ['好的😀'] }), { code: 'INVALID_QUESTION_ANSWERS', message: /表情/ });
  for (const value of ['pair \uD83D', 'tail \uDE00']) {
    assert.throws(() => validateAnswers(request, { 'question-0': [value] }), { code: 'INVALID_QUESTION_ANSWERS' });
  }
});

test('native read-only question transport retains only validated readiness fields and input still needs explicit enable', async () => {
  const request = { operation: 'question-inspect', pid: binding.pid, expectedExe: binding.executable, expectedCreatedAt: binding.createdAt,
    approvedConsolePids: [321], question: parseQuestion(tool(), 'turn') };
  const spawnProcess = () => {
    const child = new EventEmitter(); child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
    child.kill = () => {};
    child.stdin.on('finish', () => { child.stdout.write(JSON.stringify({ ...identity(), code: 'QUESTION_STATUS', acknowledged: false,
      questionReady: true, activeQuestionId: 'question-0', secret: 'not exposed' })); child.emit('close', 0); });
    return child;
  };
  const result = await invokeNative(request, { spawnProcess });
  assert.equal(result.questionReady, true); assert.equal(result.activeQuestionId, 'question-0'); assert.equal(result.secret, undefined);
  assert.throws(() => invokeNative({ ...request, operation: 'answer-question', answers: { 'question-0': ['Red'] },
    editorContext: { configDir: binding.configDir, sessionId: binding.sessionId } }, { spawnProcess }), { code: 'NATIVE_INPUT_DISABLED' });
});

test('a matching explicit question answer confirms from the original tool result and deduplicates', async t => {
  const env = harness(await temporary(t));
  try {
    await env.session.initialize();
    const found = await env.session.questions(); assert.equal(found.requests[0].answerable, true);
    assert.equal(env.writes().length, 0);
    const body = { requestId: 'answer-001', questionRequestId: tool().id, answers: { 'question-0': ['Green'] } };
    const result = await env.session.answer(body);
    assert.equal(result.action, 'answer'); assert.equal(result.applied, true); assert.equal(result.confirmed, true);
    assert.equal(result.questionRequestId, tool().id); assert.equal(result.code, 'QUESTION_ANSWER_CONFIRMED');
    assert.equal((await env.session.answer(body)).deduplicated, true); assert.equal(env.writes().length, 1);
    assert.deepEqual((await env.session.questions()).requests, []);
  } finally { await env.session.close(); }
});

test('unknown layout, changed question and invalid text fail before native writes', async t => {
  const env = harness(await temporary(t));
  try {
    await env.session.initialize();
    const body = { requestId: 'answer-no-write', questionRequestId: tool().id, answers: { 'question-0': ['Green'] } };
    await assert.rejects(env.session.answer({ ...body, questionRequestId: 'missing' }), { code: 'QUESTION_CHANGED' });
    await assert.rejects(env.session.answer({ ...body, answers: { 'question-0': ['bad\ntext'] } }), { code: 'INVALID_QUESTION_ANSWERS' });
    env.state.matching = false;
    assert.equal((await env.session.questions()).requests[0].answerable, false);
    await assert.rejects(env.session.answer(body), { code: 'QUESTION_LAYOUT_UNCONFIRMED' });
    assert.equal(env.writes().length, 0);
  } finally { await env.session.close(); }
});

test('unconfirmed answer survives restart, forbids replay, and exact review performs no input', async t => {
  const root = await temporary(t), env = harness(root);
  await env.session.initialize(); env.state.unknown = true;
  const body = { requestId: 'answer-unknown', questionRequestId: tool().id, answers: { 'question-0': ['Green'] } };
  const queued = await env.session.answer(body);
  assert.equal(queued.applied, false); assert.equal(queued.confirmed, false);
  assert.equal(queued.code, 'QUESTION_ANSWER_QUEUED');
  assert.equal(env.writes().length, 1); await env.session.close();
  const next = harness(root, env.state);
  try {
    await next.session.initialize(); assert.equal(next.session.info().control.state, 'unknown');
    await assert.rejects(next.session.answer(body), { code: 'CONTROL_OUTCOME_UNKNOWN' });
    await assert.rejects(next.session.answer({ ...body, requestId: 'new-id' }), { code: 'CONTROL_ACTION_PENDING' });
    await next.session.acknowledge({ requestId: 'answer-unknown' });
    assert.equal(next.session.info().control.state, 'ready'); assert.equal(next.writes().length, 0);
  } finally { await next.session.close(); }
});

test('native question driver checks each transition and handles single, multiple and custom answers with exact review', () => {
  const script = String.raw`
import importlib.util, sys
spec = importlib.util.spec_from_file_location('questions', sys.argv[1]); m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
qs = [dict(id='question-0', header='Color', question='Choose a fixture color?', options=[dict(label='Red'),dict(label='Green')], multiSelect=False),
      dict(id='question-1', header='Features', question='Choose fixture features?', options=[dict(label='One'),dict(label='Two'),dict(label='Three')], multiSelect=True),
      dict(id='question-2', header='Note', question='Which fixture note?', options=[dict(label='Default')], multiSelect=False)]
card = dict(requestId='toolu_fixture', questions=qs)
answers = {'question-0':['Green'], 'question-1':['One','Three'], 'question-2':['A custom note']}
state = dict(step=0, selected=0, checked=set(), custom=None, done=False)
keys=[]
def capture():
    if state['done']: return dict(text='Task resumed', columns=100, rows=1, clipped=False, cursor=dict(x=0,y=0))
    if state['step']==3:
        lines=['Review your answers','']
        for q in qs: lines += [' ● '+q['question'], '   → '+', '.join(answers[q['id']])]
        lines += ['', 'Ready to submit your answers?', '❯ 1. Submit answers', '  2. Cancel']
        return dict(text='\n'.join(lines), columns=100, rows=len(lines), clipped=False,cursor=dict(x=0,y=len(lines)-2))
    q=qs[state['step']]; lines=['← ☐ '+q['header']+' ✔ Submit →', q['question'], '']; pointed=0; x=0
    labels=[o['label'] for o in q['options']]+[state['custom'] or 'Type something.']
    for i,label in enumerate(labels):
        line=('❯ ' if state['selected']==i else '  ')+str(i+1)+'. '+(('[x] ' if i in state['checked'] else '[ ] ') if q['multiSelect'] else '')+label
        if state['selected']==i: pointed=len(lines); x=line.index(label) if i==len(labels)-1 else 0
        lines.append(line)
    if q['multiSelect']:
        if state['selected']==len(labels): pointed=len(lines); x=0
        lines.append(('❯ ' if state['selected']==len(labels) else '  ')+'Next')
    lines += ['Enter to select · ↑/↓ to navigate · Esc to cancel']
    return dict(text='\n'.join(lines), columns=100, rows=len(lines),clipped=False,cursor=dict(x=x,y=pointed))
def key(code,char):
    keys.append(code)
    if code==0x28: state['selected']+=1
    elif code==0x26: state['selected']-=1
    elif code==0x20: state['checked'].symmetric_difference_update([state['selected']])
    elif code==0x0d:
        if state['step']==3: state['done']=True
        else: state.update(step=state['step']+1,selected=0,checked=set(),custom=None)
    else: raise AssertionError('unexpected key')
def text(value): state['custom']=value; return len(value)*2
result=m.run(card,answers,capture,key,text,lambda:None)
assert result['submitted'] is True and state['done']
assert keys.count(0x0d)==4 and keys.count(0x20)==2
state.update(done=False,step=3)
assert m.inspect(capture(),card)['phase']=='review'
wrong=dict(answers, **{'question-0':['Red']})
assert m.inspect(capture(),card,wrong) is None
before_review=len(keys)
assert m.run(card,answers,capture,key,text,lambda:None)['submitted'] is True
assert len(keys)==before_review+1
bad=capture(); state.update(done=False,step=0,selected=0)
bad=capture(); bad['text']=bad['text'].replace('Choose a fixture color?', 'Permission required?')
assert m.inspect(bad,card) is None
assert m.inspect(dict(bad,text=bad['text'].replace('Enter to select','Enter to confirm')),card) is None
state.update(step=2,selected=1,custom='Existing unrelated draft'); count=len(keys)
try: m.run(card,answers,capture,key,text,lambda:None)
except m.QuestionError as e: assert e.code=='QUESTION_CUSTOM_NOT_EMPTY'
else: raise AssertionError('overwrote existing custom answer')
assert len(keys)==count
print('native question transitions verified')
`;
  const result = spawnSync('python', ['-I','-B','-c',script,path.join(__dirname,'../bridge/native/claude_questions.py')], { encoding: 'utf8', windowsHide: true, timeout: 10000 });
  assert.equal(result.status, 0, result.stderr);
});
