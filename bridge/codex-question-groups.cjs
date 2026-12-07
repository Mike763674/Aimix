'use strict';

const { canonicalAnswersHash, questionRequestId, validateAnswers } = require('./codex-questions.cjs');

const requestPattern = /^codex-question-[a-f0-9]{40}$/;
const digestPattern = /^[a-f0-9]{64}$/;

function invalidGroup() {
  return Object.assign(new Error('同一回合的问题来源无法完整核对。'), { code: 'INVALID_QUESTION_GROUP' });
}

function combine(requests) {
  if (requests.length > 8) throw invalidGroup();
  const parts = requests.map(({ requestId, sourceItemId, questions }) => {
    if (!requestPattern.test(requestId) || typeof sourceItemId !== 'string' || !sourceItemId ||
        !Array.isArray(questions) || questions.length < 1 || questions.length > 8) throw invalidGroup();
    return { requestId, sourceItemId, questionIds: questions.map(question => question.id) };
  });
  const sourceItemIds = parts.map(part => part.sourceItemId);
  const partIds = parts.map(part => part.requestId);
  const questions = requests.flatMap(request => request.questions);
  const questionIds = new Set(questions.map(question => question.id));
  if (new Set(sourceItemIds).size !== parts.length || new Set(partIds).size !== parts.length ||
      questionIds.size !== questions.length) throw invalidGroup();
  const { turnId, sourceItemId } = requests[0];
  // The original per-call IDs include the original question definitions. Partial
  // answers can shrink the current questions array without changing the group's ID.
  const requestId = questionRequestId('async-group', sourceItemIds, turnId, partIds);
  return { requestId, kind: 'async', turnId, sourceItemId, sourceItemIds, parts, questions };
}

function groupDesktopQuestions(tracked) {
  const ordered = [];
  const byTurn = new Map();
  for (const request of tracked) {
    if (request.kind !== 'async' || !request.turnId) {
      ordered.push([request]);
      continue;
    }
    let requests = byTurn.get(request.turnId);
    if (!requests) {
      requests = [];
      byTurn.set(request.turnId, requests);
      ordered.push(requests);
    }
    requests.push(request);
  }
  return ordered.map(requests => requests.length === 1 ? requests[0] : combine(requests));
}

function questionProofParts(question, answers) {
  if (!question.parts) return null;
  if (question.parts.length < 2 || question.parts.length > 8) throw invalidGroup();
  const checked = validateAnswers(question.questions, answers);
  return question.parts.map(({ requestId, questionIds }) => {
    const subset = Object.fromEntries(questionIds.map(id => [id, checked[id]]));
    const answersHash = canonicalAnswersHash(subset);
    if (!answersHash) throw invalidGroup();
    return { requestId, answersHash };
  });
}

function resolvedQuestionParts(parts, resolutions, baseline) {
  if (!Number.isSafeInteger(baseline) || baseline < 0 || !Array.isArray(parts) || parts.length < 2 || parts.length > 8 ||
      !parts.every(part => part && requestPattern.test(part.requestId) && digestPattern.test(part.answersHash)) ||
      new Set(parts.map(part => part.requestId)).size !== parts.length) return null;
  let code = 'CODEX_QUESTION_ANSWERED';
  for (const part of parts) {
    const receipt = resolutions.findLast(item => item.requestId === part.requestId && item.complete === true &&
      Number.isSafeInteger(item.seq) && item.seq > baseline && ['answered', 'completed', 'cancelled'].includes(item.status));
    if (!receipt || (receipt.status === 'answered' && !digestPattern.test(receipt.answersHash))) return null;
    if (receipt.status === 'cancelled') code = 'QUESTION_CANCELLED';
    else if (code === 'CODEX_QUESTION_ANSWERED' && (receipt.status !== 'answered' || receipt.answersHash !== part.answersHash)) {
      code = 'QUESTION_RESOLVED';
    }
  }
  return { code };
}

module.exports = { groupDesktopQuestions, questionProofParts, resolvedQuestionParts };
