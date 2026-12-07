'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const { invokeCodexUiAnswer } = require('../bridge/codex-ui-answer.cjs');
const { normalizeQuestions, questionRequestId } = require('../bridge/codex-questions.cjs');

const threadId = '11111111-1111-4111-8111-111111111111', turn = '22222222-2222-4222-8222-222222222222';
const source = 'call_fixture', caller = '44444444-4444-4444-8444-444444444444';
const binding = { pid: 41002, executable: 'C:\\Example\\ChatGPT.exe', createdAt: '133777123456789012',
  appToolsPipePath: '\\\\.\\pipe\\codex-app-tools-33333333-3333-4333-8333-333333333333' };
const questions = normalizeQuestions([{ title: '选择颜色', options: ['蓝色', '绿色'] }, { title: '输入代号' }], { async: true, callId: source });
const key = questionRequestId('async', source, turn, questions);
const request = { operation: 'answer', binding, kind: 'async', threadId, expectedTurnId: turn, callerThreadId: caller,
  expectedSourceItemId: source, questionRequestId: key, expectedQuestions: questions,
  answers: { [questions[0].id]: ['绿色'], [questions[1].id]: ['自定义\n代号'] } };

function fixture(change = {}, expected = request) {
  const calls = [];
  const identity = { pid: binding.pid, exe: binding.executable, createdAt: binding.createdAt };
  const spawnProcess = () => {
    const child = new EventEmitter();
    for (const name of ['stdin', 'stdout', 'stderr']) child[name] = new EventEmitter();
    child.kill = () => calls.push('kill');
    child.stdin.write = raw => {
      assert.deepEqual(JSON.parse(raw), expected); calls.push('prepare');
      queueMicrotask(() => child.stdout.emit('data', Buffer.from('{"ready":true}\n')));
    };
    child.stdin.end = raw => {
      assert.deepEqual(JSON.parse(raw), { commit: true }); calls.push('commit');
      const result = { ok: true, code: 'CODEX_UI_ANSWER_SUBMITTED', submitted: true, uncertain: false, identity,
        threadId, requestedTurnId: turn, questionRequestId: key, ...change };
      queueMicrotask(() => { child.stdout.emit('data', Buffer.from(JSON.stringify(result) + '\n')); child.emit('close', result.ok ? 0 : 2); });
    };
    return child;
  };
  return { calls, spawnProcess, verifyQuestion: async () => { calls.push('verify'); } };
}

test('UI answer validates source, caller, question and exact answer keys before spawning', async () => {
  const f = fixture();
  for (const changes of [{ callerThreadId: threadId }, { expectedSourceItemId: 'other' }, { answers: {} }, { questionRequestId: 'unknown' }]) {
    assert.equal((await invokeCodexUiAnswer({ ...request, ...changes }, f)).code, 'INVALID_UI_ANSWER_REQUEST');
  }
  assert.deepEqual(f.calls, []);
});

test('the question is rechecked before the single commit and the native receipt must name the same card', async () => {
  const f = fixture(), result = await invokeCodexUiAnswer(request, f);
  assert.equal(result.code, 'CODEX_UI_ANSWER_SUBMITTED'); assert.deepEqual(f.calls, ['prepare', 'verify', 'commit']);
  assert.equal(result.questionRequestId, key);
  const failure = await invokeCodexUiAnswer(request, fixture({ questionRequestId: 'other' }));
  assert.equal(failure.ok, false); assert.equal(failure.uncertain, true);
  const stale = fixture();
  const refused = await invokeCodexUiAnswer(request, { ...stale, verifyQuestion: async () => { throw Object.assign(new Error(), { code: 'QUESTION_CHANGED' }); } });
  assert.equal(refused.uncertain, false); assert.equal(refused.submitted, false); assert.deepEqual(stale.calls, ['prepare', 'kill']);
});

test('a combined form binds up to 64 ordered questions to their eight original calls', async () => {
  for (const total of [9, 64]) {
    const sources = Array.from({ length: Math.ceil(total / 8) }, (_, i) => 'call_' + i);
    const questions = sources.flatMap((callId, i) => normalizeQuestions(Array.from({ length: Math.min(8, total - i * 8) },
      (_, n) => ({ title: '问题 ' + i + '/' + n, options: [] })), { async: true, callId }));
    const combined = { ...request, expectedSourceItemIds: sources, expectedQuestions: questions,
      answers: Object.fromEntries(questions.map(q => [q.id, ['合并回答']])) };
    delete combined.expectedSourceItemId;
    const f = fixture({}, combined); assert.equal((await invokeCodexUiAnswer(combined, f)).ok, true);
    assert.deepEqual(f.calls, ['prepare', 'verify', 'commit']);
    for (const invalid of [
      { ...combined, expectedSourceItemIds: sources.toReversed() },
      { ...combined, expectedSourceItemIds: [sources[0]] },
      { ...combined, expectedQuestions: [questions[1], questions[0], ...questions.slice(2)] },
      { ...combined, expectedSourceItemIds: Array.from({ length: 9 }, (_, i) => 'call_' + i) }
    ]) assert.equal((await invokeCodexUiAnswer(invalid, fixture())).code, 'INVALID_UI_ANSWER_REQUEST');
  }
});

test('native visible-card selection, custom answers and refusal paths', () => {
  const python = process.platform === 'win32' ? 'python' : 'python3';
  const r = spawnSync(python, ['-I', '-B', path.join(__dirname, 'fixtures', 'codex_ui_answer_cases.py'),
    path.resolve(__dirname, '../bridge/native/codex_answer_ui.py'), JSON.stringify(request)], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
  assert.equal(r.status, 0, r.stderr);
});
