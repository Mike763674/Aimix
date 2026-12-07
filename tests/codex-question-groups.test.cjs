'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { canonicalAnswersHash, createCodexQuestionTracker } = require('../bridge/codex-questions.cjs');
const { groupDesktopQuestions, questionProofParts, resolvedQuestionParts } = require('../bridge/codex-question-groups.cjs');

const turn = '11111111-1111-4111-8111-111111111111';
const start = { type: 'event_msg', payload: { type: 'task_started', turn_id: turn } };
const ask = (id, questions) => ({ type: 'response_item', payload: {
  type: 'function_call', name: 'request_user_input_async', call_id: id, arguments: JSON.stringify({ questions })
} });
const first = ask('call-colour', [{ title: 'Colour', options: ['Blue', 'Green'] }]);
const second = ask('call-code', [{ title: 'Code' }]);
function fixture(rows = [first, second]) {
  const tracker = createCodexQuestionTracker();
  tracker.observe(start);
  for (const row of rows) tracker.observe(row);
  const cards = tracker.snapshot();
  const [group] = groupDesktopQuestions(cards);
  return { tracker, cards, group };
}
function answerRow(values) {
  return { type: 'event_msg', payload: { type: 'user_message',
    message: '<send_user_message_question_reply>\n' + JSON.stringify(values) + '\n</send_user_message_question_reply>' } };
}

test('grouping follows the original call and question order and leaves other cards untouched', () => {
  const {cards, group} = fixture();
  const otherTurn = { ...cards[1], turnId:'22222222-2222-4222-8222-222222222222' };
  const blocking = { ...cards[0], kind:'blocking' };
  const all = groupDesktopQuestions([cards[0], blocking, otherTurn, cards[1]]);
  assert.deepEqual(all[0],group); assert.equal(all[1],blocking); assert.equal(all[2],otherTurn);
  assert.equal(group.sourceItemId,cards[0].sourceItemId);
  assert.deepEqual(group.sourceItemIds, ['call-colour','call-code']);
  assert.deepEqual(group.questions,cards.flatMap(card=>card.questions));
  assert.deepEqual(group.parts,cards.map(card=>({requestId:card.requestId,sourceItemId:card.sourceItemId,questionIds:card.questions.map(q=>q.id)})));
  assert.match(group.requestId,/^codex-question-[a-f0-9]{40}$/);
  assert.notEqual(group.requestId,cards[0].requestId);
  assert.equal(questionProofParts(cards[0],{}),null);
  assert.deepEqual(groupDesktopQuestions([]),[]);
});

test('each original call must provide fresh proof for that same grouped submission', () => {
  const {tracker,group,cards} = fixture(), baseline = tracker.sequence();
  const answers = {[group.questions[0].id]:['Blue'],[group.questions[1].id]:['code-123']};
  const parts = questionProofParts(group,answers);
  assert.deepEqual(parts,cards.map(card=>({requestId:card.requestId,answersHash:canonicalAnswersHash({[card.questions[0].id]:answers[card.questions[0].id]})})));
  const replies = group.questions.map(q=>({questionItemId:q.id,question:q.question,answer:answers[q.id][0]}));
  tracker.observe(answerRow(replies.slice(0,1)));
  assert.equal(resolvedQuestionParts(parts,tracker.resolutions(),baseline),null);
  tracker.observe(answerRow(replies.slice(1)));
  const final = tracker.resolutions();
  assert.deepEqual(resolvedQuestionParts(parts,final,baseline),{code:'CODEX_QUESTION_ANSWERED'});
  assert.equal(resolvedQuestionParts(parts,final,final[0].seq),null);
  assert.equal(resolvedQuestionParts(parts,[...final.slice(0,1),{...final[1],status:'superseded'}],baseline),null);
  assert.equal(resolvedQuestionParts(parts,[...final.slice(0,1),{...final[1],complete:false}],baseline),null);
  assert.equal(resolvedQuestionParts(parts,[...final.slice(0,1),{...final[1],answersHash:null}],baseline),null);
  assert.deepEqual(resolvedQuestionParts(parts,[{...final[0],answersHash:'f'.repeat(64)},final[1]],baseline),{code:'QUESTION_RESOLVED'});
  assert.deepEqual(resolvedQuestionParts(parts,[final[0],{...final[1],status:'cancelled',answersHash:null}],baseline),{code:'QUESTION_CANCELLED'});
  assert.deepEqual(resolvedQuestionParts(parts,[{...final[0],status:'completed',answersHash:null},final[1]],baseline),{code:'QUESTION_RESOLVED'});
  assert.equal(resolvedQuestionParts([parts[0],parts[0]],final,baseline),null);
});

test('64 questions from eight calls fit exactly and an invalid or ambiguous grouping is refused', () => {
  const calls=Array.from({length:8},(_,s)=>ask('call-'+s,Array.from({length:8},(_,i)=>({title:'Q'+i}))));
  const {group,cards}=fixture(calls);
  assert.equal(group.questions.length,64);
  const answers = Object.fromEntries(group.questions.map(q=>[q.id,['value']]));
  assert.equal(questionProofParts(group,answers).length,8);
  assert.throws(()=>questionProofParts(group,{}),{code:'INVALID_QUESTION_ANSWERS'});
  assert.throws(()=>groupDesktopQuestions([...cards, cards[0]]),{code:'INVALID_QUESTION_GROUP'});
  assert.throws(()=>groupDesktopQuestions([cards[0],{...cards[1],questions:cards[0].questions}]),{code:'INVALID_QUESTION_GROUP'});
});
