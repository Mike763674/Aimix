'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { createCodexQuestionTracker, canonicalAnswersHash } = require('../bridge/codex-questions.cjs');
const TURN = '11111111-1111-4111-8111-111111111111';
const NEXT = '22222222-2222-4222-8222-222222222222';
const SOURCE = '33333333-3333-4333-8333-333333333333';
const AT = '2026-10-28T09:28:43.342Z';
const hash = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const question = (call = 'call-one', titles = ['Choice']) => ({ timestamp: AT, type: 'response_item', payload: {
  type: 'function_call', name: 'request_user_input_async', call_id: call, arguments: JSON.stringify({ questions: titles.map(title => ({ title })) }) } });
const event = (type, turn_id = TURN) => ({ timestamp: AT, type: 'event_msg', payload: { type, turn_id } });
const envelope = answers => '<send_user_message_question_reply>\n' + JSON.stringify(answers) + '\n</send_user_message_question_reply>';
const response = answers => ({ timestamp: AT, type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: envelope(answers) }] } });
const answer = (request, index, value = 'PRIVATE_ANSWER') => ({ questionItemId: request.questions[index].id, question: request.questions[index].question, answer: value });
function fixture() { const tracker = createCodexQuestionTracker({ delegationSourceThreadId: SOURCE }); tracker.observe(event('task_started')); tracker.observe(question()); return { tracker, request: tracker.snapshot()[0] }; }

test('canonical answer proof ignores key insertion order and keeps exact Unicode and whitespace', () => {
  assert.equal(canonicalAnswersHash({ z: ['中文 😀'], a: [' x '] }), hash({ a: [' x '], z: ['中文 😀'] }));
  assert.equal(canonicalAnswersHash({ z: ['中文 😀'], a: [' x '] }), canonicalAnswersHash({ a: [' x '], z: ['中文 😀'] }));
  assert.notEqual(canonicalAnswersHash({ a: [' x '] }), canonicalAnswersHash({ a: ['x'] }));
  for (const invalid of [null, {}, [], { a: [] }, { a: [''] }, { a: ['  '] }, { a: ['x', 'y'] }, { a: 'x' }]) assert.equal(canonicalAnswersHash(invalid), null);
});

test('source-bound delegated tool output cannot answer a native async question, escaped or unescaped', () => {
  const { tracker, request } = fixture();
  const text = envelope([answer(request, 0)]);
  for (const inner of [text, text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')]) {
    const output = '<codex_delegation>\n  <source_thread_id>' + SOURCE + '</source_thread_id>\n  <input>' + inner + '</input>\n</codex_delegation>';
    tracker.observe({ timestamp: AT, type: 'response_item', payload: { type: 'function_call_output', name: 'send_message_to_thread', namespace: 'codex_app', output } });
    tracker.observe({ timestamp: AT, type: 'event_msg', payload: { type: 'item_completed', item: { type: 'FunctionCallOutput', name: 'send_message_to_thread', namespace: 'codex_app', output } } });
  }
  assert.equal(tracker.snapshot().length, 1); assert.deepEqual(tracker.resolutions(), []);
  tracker.observe({ timestamp: AT, type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'text', text }] } });
  assert.equal(tracker.snapshot().length, 1);
});

test('native user answer generates exact hashes once, while mirrored user records do not duplicate proof', () => {
  const { tracker, request } = fixture(); const values = [answer(request, 0)]; const baseline = tracker.sequence();
  tracker.observe(response(values));
  const [receipt] = tracker.resolutions();
  assert.equal(receipt.status, 'answered'); assert.equal(receipt.complete, true); assert.equal(receipt.requestId, request.requestId);
  assert.equal(receipt.seq, baseline + 1); assert.equal(receipt.at, AT); assert.equal(receipt.sourceTimestamp, AT);
  assert.equal(receipt.answersHash, canonicalAnswersHash({ [values[0].questionItemId]: [values[0].answer] }));
  assert.equal(receipt.legacyAnswersHash, hash({ [values[0].questionItemId]: [values[0].answer] }));
  tracker.observe({ timestamp: AT, type: 'event_msg', payload: { type: 'item_completed', item: { type: 'UserMessage', content: [{ type: 'text', text: envelope(values) }] } } });
  tracker.observe({ timestamp: AT, type: 'event_msg', payload: { type: 'user_message', message: envelope(values) } });
  assert.deepEqual(tracker.snapshot(), []); assert.equal(tracker.resolutions().length, 1);
  assert.equal(JSON.stringify(tracker.resolutions()).includes('PRIVATE_ANSWER'), false);
});

test('partial and cross-request replies retain remaining original question identities and separate receipts', () => {
  const tracker = createCodexQuestionTracker(); tracker.observe(event('task_started')); tracker.observe(question('call-many', ['First', 'Second']));
  const first = tracker.snapshot()[0]; tracker.observe(question('call-other', ['Other'])); const other = tracker.snapshot()[1];
  tracker.observe(response([answer(first, 0, 'first answer')]));
  assert.equal(tracker.snapshot()[0].requestId, first.requestId); assert.equal(tracker.snapshot()[0].questions[0].id, first.questions[1].id);
  assert.equal(tracker.resolutions()[0].status, 'partial'); assert.equal(tracker.resolutions()[0].complete, false);
  const remaining = answer(first, 1, 'remaining answer'), second = answer(other, 0, 'other answer');
  tracker.observe(response([second, remaining]));
  assert.deepEqual(tracker.snapshot(), []);
  const settled = tracker.resolutions().filter(value => value.status === 'answered'); assert.equal(settled.length, 2);
  assert.equal(settled.find(value => value.requestId === first.requestId).answersHash, canonicalAnswersHash({ [remaining.questionItemId]: [remaining.answer] }));
  assert.equal(settled.find(value => value.requestId === other.requestId).answersHash, canonicalAnswersHash({ [second.questionItemId]: [second.answer] }));
});

test('a new turn hides an old card without proving an answer and retains identity for the ensuing real reply', () => {
  const { tracker, request } = fixture(); tracker.observe(event('task_started', NEXT));
  assert.deepEqual(tracker.snapshot(), []);
  const stale = tracker.resolutions()[0]; assert.equal(stale.status, 'superseded'); assert.equal(stale.answersHash, null);
  tracker.observe(response([answer(request, 0)]));
  const receipt = tracker.resolutions().at(-1); assert.equal(receipt.status, 'answered'); assert.equal(receipt.turnId, TURN);
  assert.equal(receipt.requestId, request.requestId); assert.ok(receipt.seq > stale.seq); assert.deepEqual(tracker.snapshot(), []);
});

test('turn completion preserves async questions, while exact abort is cancellation without answer proof', () => {
  const { tracker, request } = fixture(); tracker.observe(event('task_complete')); assert.equal(tracker.snapshot().length, 1); assert.deepEqual(tracker.resolutions(), []);
  tracker.observe(event('turn_aborted', NEXT)); assert.equal(tracker.snapshot().length, 1);
  tracker.observe(event('turn_aborted')); assert.deepEqual(tracker.snapshot(), []);
  assert.equal(tracker.resolutions()[0].status, 'cancelled'); assert.equal(tracker.resolutions()[0].answersHash, null);
  tracker.observe(response([answer(request, 0)])); assert.equal(tracker.resolutions().length, 1);
  const hidden = fixture(); hidden.tracker.observe(event('task_started', NEXT)); hidden.tracker.observe(event('turn_aborted', TURN));
  hidden.tracker.observe(response([answer(hidden.request, 0)]));
  assert.deepEqual(hidden.tracker.resolutions().map(receipt => receipt.status), ['superseded', 'cancelled']);
});

test('blocking tool completion is not an answer unless every exact question has validated result data', () => {
  for (const [output, status] of [[{}, 'completed'], [{ cancelled: true }, 'cancelled'], [{ answers: { wrong: { answers: ['A'] } } }, 'completed'], [{ answers: { choice: { answers: ['A'] } } }, 'answered']]) {
    const tracker = createCodexQuestionTracker(); tracker.observe(event('task_started'));
    tracker.observe({ timestamp: AT, type: 'response_item', payload: { type: 'function_call', name: 'request_user_input', call_id: 'blocking', arguments: JSON.stringify({ questions: [{ id: 'choice', question: 'Choose' }] }) } });
    tracker.observe({ timestamp: AT, type: 'response_item', payload: { type: 'function_call_output', call_id: 'wrong', output: JSON.stringify(output) } }); assert.equal(tracker.snapshot().length, 1);
    tracker.observe({ timestamp: AT, type: 'response_item', payload: { type: 'function_call_output', call_id: 'blocking', output: JSON.stringify(output) } });
    assert.deepEqual(tracker.snapshot(), []); assert.equal(tracker.resolutions()[0].status, status);
    assert.equal(Boolean(tracker.resolutions()[0].answersHash), status === 'answered');
  }
});

test('duplicate, malformed and unknown answer IDs cannot clear questions', () => {
  const { tracker, request } = fixture(), valid = answer(request, 0);
  for (const answers of [[valid, { ...valid, answer: 'different' }], [{ ...valid, answer: '' }], [{ ...valid, answer: ['bad'] }], [{ ...valid, questionItemId: 'unknown' }]]) tracker.observe(response(answers));
  tracker.observe({ timestamp: AT, type: 'event_msg', payload: { type: 'user_message', message: 'quoted ' + envelope([valid]) } });
  assert.equal(tracker.snapshot().length, 1); assert.deepEqual(tracker.resolutions(), []);
});

test('only accepted native steering input provides answer proof', () => {
  const { tracker, request } = fixture(), input = [{ type: 'text', text: envelope([answer(request, 0)]), text_elements: [] }];
  for (const status of ['pending', 'rejected', undefined]) tracker.observe({ timestamp: AT, type: 'event_msg', payload: { type: 'item_completed', item: { type: 'steeringUserMessage', targetTurnId: TURN, status, input } } });
  assert.equal(tracker.snapshot().length, 1); assert.equal(tracker.resolutions().length, 0);
  tracker.observe({ timestamp: AT, type: 'event_msg', payload: { type: 'item_completed', item: { type: 'steeringUserMessage', targetTurnId: TURN, status: 'accepted', input } } });
  assert.deepEqual(tracker.snapshot(), []); assert.equal(tracker.resolutions()[0].status, 'answered');
});

test('legacy proof follows original question order even if native reply entries are reordered', () => {
  const tracker = createCodexQuestionTracker(); tracker.observe(question('call-order', ['First', 'Second'])); const request = tracker.snapshot()[0];
  const a = answer(request, 0, 'A'), b = answer(request, 1, 'B'); tracker.observe(response([b, a]));
  assert.equal(tracker.resolutions()[0].legacyAnswersHash, hash({ [a.questionItemId]: ['A'], [b.questionItemId]: ['B'] }));
  assert.equal(tracker.resolutions()[0].answersHash, canonicalAnswersHash({ [b.questionItemId]: ['B'], [a.questionItemId]: ['A'] }));
});

test('receipt storage is bounded and its source sequence is independent from visible timeline events', () => {
  const tracker = createCodexQuestionTracker(); tracker.observe({ type: 'session_meta', payload: { id: SOURCE } });
  for (let i = 0; i < 270; i++) { tracker.observe(question('call-' + i)); const request = tracker.snapshot().at(-1); tracker.observe(response([answer(request, 0)])); }
  assert.equal(tracker.sequence(), 541); assert.equal(tracker.resolutions().length, 256); assert.equal(tracker.resolutions().at(-1).seq, 541);
  const before = tracker.resolutions(); before[0].status = 'modified'; assert.notEqual(tracker.resolutions()[0].status, 'modified');
});

test('merged native replies can repeat long original question titles across calls', () => {
  const tracker = createCodexQuestionTracker();
  tracker.observe(event('task_started'));
  for (let call = 0; call < 4; call++) {
    tracker.observe(question('long-' + call, Array.from({ length: 8 }, (_, index) => String(index) + 'q'.repeat(1650))));
  }
  const entries = tracker.snapshot().flatMap(request => request.questions.map((_, i) => answer(request, i, 'yes')));
  const reply = envelope(entries);
  assert.ok(reply.length > 50000);
  tracker.observe({ type: 'event_msg', payload: { type: 'user_message', message: reply } });
  assert.deepEqual(tracker.snapshot(), []);
  assert.equal(tracker.resolutions().filter(p => p.status === 'answered' && p.complete).length, 4);
});
