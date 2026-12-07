'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { normalizeQuestions, canonicalAnswersHash } = require('../bridge/codex-questions.cjs');
const { validateQuestionRequest, invokeCodexQuestionControl } = require('../bridge/codex-question-control.cjs');
const threadId = '22222222-2222-4222-8222-222222222222';
const expectedTurnId = '33333333-3333-4333-8333-333333333333';
const clientMessageId = '77777777-7777-4777-8777-777777777777';
const expectedSourceItemId = 'call-native-async';
const binding = { pid: 4242, executable: 'C:\\Programs\\Codex\\Codex.exe', createdAt: '134374099725817461',
  appToolsPipePath: '\\\\.\\pipe\\codex-app-tools-44444444-4444-4444-8444-444444444444' };
const expectedQuestions = normalizeQuestions([{ title: '原问题？', options: ['继续'] }], { async: true, callId: expectedSourceItemId });
const answers = { [expectedQuestions[0].id]: ['继续'] };
const request = { operation: 'answer-async', binding, threadId, expectedTurnId, expectedSourceItemId, clientMessageId, expectedQuestions, answers };

test('native async answer uses exact question identity and separates read-only status from writes', () => {
  assert.deepEqual(validateQuestionRequest(request), request);
  assert.equal(validateQuestionRequest({ ...request, operation: 'answer-async-status' }).operation, 'answer-async-status');
  for (const body of [{ ...request, nativeRequestId: 73 }, { ...request, clientMessageId: 'missing-id' },
    { ...request, expectedSourceItemId: 'other-call' }, { ...request, operation: 'questions' }, { ...request, operation: 'answer' }]) {
    assert.throws(() => validateQuestionRequest(body), { code: 'INVALID_REQUEST' });
  }
});

test('persistent hash status is strictly read-only and excludes retained answers', () => {
  const body = { operation: 'answer-async-status', binding, threadId, expectedTurnId, expectedSourceItemId,
    clientMessageId, expectedAnswerHash: canonicalAnswersHash(answers) };
  assert.deepEqual(validateQuestionRequest(body), body);
  for (const update of [{ answers }, { expectedQuestions }, { operation: 'answer-async' }, { operation: 'questions' }, { expectedAnswerHash: 'invalid' }]) {
    assert.throws(() => validateQuestionRequest({ ...body, ...update }), { code: 'INVALID_REQUEST' });
  }
});

test('Python recovery digest matches JS canonical UTF-8 answer hashing', () => {
  const supplied = { '["request_user_input_async","call-😀",1]': ['第二个："好"，继续😀'],
    '["request_user_input_async","call-😀",0]': ['第一个\n保留原文'] };
  const script = 'import importlib.util,json,sys; s=importlib.util.spec_from_file_location("q",sys.argv[1]); m=importlib.util.module_from_spec(s); s.loader.exec_module(m); print(m.canonical_answers_hash(json.loads(sys.argv[2])))';
  const run = spawnSync('python', ['-I', '-B', '-c', script, path.join(__dirname, '../bridge/native/codex_question_bridge.py'), JSON.stringify(supplied)],
    { encoding: 'utf8', windowsHide: true, timeout: 5000 });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout.trim(), canonicalAnswersHash(supplied));
});

function spawnResult(value) {
  return () => {
    const child = new EventEmitter(); child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
    child.kill = () => {};
    child.stdin.on('finish', () => { child.stdout.write(JSON.stringify(value)); child.emit('close', value.ok ? 0 : 2); });
    return child;
  };
}

test('native queued and confirmed responses retain the precise client receipt and reject mismatches', async () => {
  const value = { ok: true, code: 'CODEX_QUESTION_ANSWER_QUEUED', uncertain: false, threadId, clientMessageId, deliveryTurnId: expectedTurnId,
    identity: { pid: binding.pid, exe: binding.executable, createdAt: binding.createdAt } };
  for (const code of ['CODEX_QUESTION_ANSWER_QUEUED', 'CODEX_QUESTION_ANSWERED']) {
    const result = await invokeCodexQuestionControl(request, { spawnProcess: spawnResult({ ...value, code }) });
    assert.equal(result.code, code); assert.equal(result.clientMessageId, clientMessageId); assert.equal(result.deliveryTurnId, expectedTurnId);
  }
  const result = await invokeCodexQuestionControl(request, { spawnProcess: spawnResult({ ...value, clientMessageId: threadId }) });
  assert.equal(result.ok, false);
});

test('native async snapshot keeps all question identities while returning only remaining questions', async () => {
  const allQuestions = normalizeQuestions([{ title: 'first' }, { title: 'second' }], { async: true, callId: expectedSourceItemId });
  const value = { ok: true, code: 'CODEX_QUESTIONS_READ', uncertain: false, threadId,
    identity: { pid: binding.pid, exe: binding.executable, createdAt: binding.createdAt }, requests: [],
    asyncRequests: [{ sourceItemId: expectedSourceItemId, turnId: expectedTurnId, allQuestions, questions: allQuestions.slice(1) }] };
  const result = await invokeCodexQuestionControl({ operation: 'questions', binding, threadId }, { spawnProcess: spawnResult(value) });
  assert.deepEqual(result.asyncRequests[0].allQuestions, allQuestions);
  assert.deepEqual(result.asyncRequests[0].questions, allQuestions.slice(1));
  value.asyncRequests[0].questions = expectedQuestions;
  assert.equal((await invokeCodexQuestionControl({ operation: 'questions', binding, threadId }, { spawnProcess: spawnResult(value) })).ok, false);
});

test('native async protocol covers active, idle, queued, partial, stale, and disconnected delivery', () => {
  const run = spawnSync('python', ['-I', '-B', path.join(__dirname, 'fixtures/codex_question_native_cases.py'),
    path.join(__dirname, '../bridge/native/codex_question_bridge.py')], { encoding: 'utf8', windowsHide: true, timeout: 15000 });
  assert.equal(run.status, 0, run.stderr);
});

test('a pipe request refused for its size is never written and never marks the answer as attempted', () => {
  const script = `
import importlib.util, json, sys, time
spec = importlib.util.spec_from_file_location('base', sys.argv[1]); base = importlib.util.module_from_spec(spec); spec.loader.exec_module(base)
class Win:
  def __init__(self): self.sent = []
  def transfer(self, handle, data, deadline, writing):
    if writing: self.sent.append(bytes(data)); return len(data)
    raise base.PipeError('PIPE_TIMEOUT', 'no response in this test')
win = Win(); attempted = []
protocol = base.PipeProtocol(win, 1, time.monotonic() + 5, lambda: None)
try:
  protocol.request('thread-follower-start-turn', {'text': '答' * 400000}, before_write=lambda: attempted.append(True))
  raise AssertionError('oversized request was accepted')
except base.PipeError as error:
  assert error.code == 'INVALID_REQUEST', error.code
assert attempted == [] and win.sent == [], (attempted, len(win.sent))
# Three copies of a long Chinese answer fit once sent as UTF-8, like the original UI.
try:
  protocol.request('thread-follower-start-turn', {'a': '答' * 6000, 'b': '答' * 6000, 'c': '答' * 6000}, before_write=lambda: attempted.append(True))
except base.PipeError as error:
  assert error.code == 'PIPE_TIMEOUT', error.code
assert attempted == [True] and len(win.sent) == 1
frame = win.sent[0]; size = int.from_bytes(frame[:4], 'little'); body = frame[4:]
assert size == len(body) and '答'.encode('utf-8') in body and b'\\u7b54' not in body
message = json.loads(body.decode('utf-8')); assert 1000 <= message['timeoutMs'] <= 5000
print(json.dumps({'passed': True}))
`;
  const run = spawnSync(process.env.AIMIX_TEST_PYTHON || 'python', ['-I', '-B', '-c', script, path.resolve(__dirname, '../bridge/native/codex_pipe_bridge.py')],
    { windowsHide: true, shell: false, encoding: 'utf8', timeout: 20000 });
  assert.equal(run.status, 0, run.stderr); assert.equal(JSON.parse(run.stdout).passed, true);
});
