'use strict';

const crypto = require('node:crypto');
const hash = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const text = (value, maximum = 2000) => typeof value === 'string' && value.length > 0 && value.length <= maximum &&
  !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value);

function normalizeQuestions(value, { async = false, callId = null } = {}) {
  if (!Array.isArray(value) || value.length < 1 || value.length > 8) return null;
  const result = [];
  for (const [index, question] of value.entries()) {
    if (!object(question)) return null;
    const title = async ? question.title : question.question;
    const id = async ? JSON.stringify(['request_user_input_async', callId, index]) : question.id;
    if (!text(title) || !text(id, 256) || (question.options !== undefined && (!Array.isArray(question.options) || question.options.length > 16))) return null;
    const options = [];
    for (const option of question.options || []) {
      const label = async ? option : option?.label;
      const description = async ? '' : option?.description || '';
      if (!text(label, 300) || typeof description !== 'string' || description.length > 1000) return null;
      options.push({ label, description });
    }
    result.push({ id, header: typeof question.header === 'string' ? question.header.slice(0, 80) : '问题 ' + (index + 1), question: title,
      options, multiSelect: false, allowCustom: true, isSecret: question.isSecret === true });
  }
  return new Set(result.map(q => q.id)).size === result.length ? result : null;
}

function questionRequestId(kind, source, turnId, questions) {
  return 'codex-question-' + hash([kind, source, turnId, questions]).slice(0, 40);
}

function validateAnswers(questions, answers) {
  if (!object(answers) || Object.keys(answers).length !== questions.length) throw Object.assign(new Error('请回答全部问题。'), { code: 'INVALID_QUESTION_ANSWERS', status: 400 });
  const result = Object.create(null);
  for (const question of questions) {
    const values = Object.hasOwn(answers, question.id) ? answers[question.id] : null;
    if (!Array.isArray(values) || values.length !== 1 || !text(values[0], 4000) || !values[0].trim()) {
      throw Object.assign(new Error('请选择选项或填写回答。'), { code: 'INVALID_QUESTION_ANSWERS', status: 400 });
    }
    result[question.id] = [values[0]];
  }
  return result;
}

function canonicalAnswersHash(answers, maximum = 8) {
  if (!object(answers) || !Object.keys(answers).length || Object.keys(answers).length > maximum) return null;
  const sorted = Object.create(null);
  for (const id of Object.keys(answers).sort()) {
    if (!text(id, 256) || !Array.isArray(answers[id]) || answers[id].length !== 1 || !text(answers[id][0], 4000) || !answers[id][0].trim()) return null;
    sorted[id] = [answers[id][0]];
  }
  return hash(sorted);
}

function createCodexQuestionTracker({ delegationSourceThreadId = null } = {}) {
  let turnId = null;
  let sequence = 0;
  const requests = new Map();
  // Native replies submitted while idle can start a new turn before their
  // userMessage is written. Hide old cards separately from their proof index.
  const knownRequests = new Map();
  const seen = new Set();
  const resolutions = [];
  const observedAt = row => typeof row?.timestamp === 'string' && Number.isFinite(Date.parse(row.timestamp)) ? new Date(row.timestamp).toISOString() : null;
  function resolve(request, status, row, answers = null, complete = true) {
    const ordered = Object.create(null);
    if (answers) for (const question of request.allQuestions) if (Object.hasOwn(answers, question.id)) ordered[question.id] = answers[question.id];
    const at = observedAt(row);
    resolutions.push({ requestId: request.requestId, kind: request.kind, sourceItemId: request.sourceItemId, turnId: request.turnId,
      status, complete, seq: sequence, at, sourceTimestamp: at, questionIds: answers ? Object.keys(ordered) : [],
      answersHash: answers ? canonicalAnswersHash(ordered) : null, legacyAnswersHash: answers ? hash(ordered) : null });
    if (resolutions.length > 256) resolutions.shift();
  }
  function closeWhere(status, row, matches, includeHidden = false) {
    for (const [key, request] of includeHidden ? knownRequests : requests) if (matches(request) &&
        (!request.closedStatus || request.closedStatus === 'superseded')) {
      resolve(request, status, row); request.closedStatus = status; requests.delete(key);
    }
  }
  function accept(request, answers, row) {
    const ids = new Set(Object.keys(answers));
    request.questions = request.questions.filter(question => !ids.has(question.id));
    const complete = request.questions.length === 0;
    resolve(request, complete ? 'answered' : 'partial', row, answers, complete);
    if (complete) { request.closedStatus = 'answered'; requests.delete(request.requestId); }
  }
  function reply(value, row) {
    // A merged native reply repeats the full titles of up to 64 questions.
    if (typeof value !== 'string' || value.length > 2 * 1024 * 1024 ||
        !value.trimStart().startsWith('<send_user_message_question_reply>')) return;
    const match = /^\s*<send_user_message_question_reply>\s*([\s\S]*?)\s*<\/send_user_message_question_reply>\s*$/.exec(value);
    if (!match) return;
    let answers; try { answers = JSON.parse(match[1]); } catch { return; }
    if (!Array.isArray(answers)) answers = [answers];
    if (!answers.length || answers.length > 64) return;
    const byQuestion = new Map();
    for (const answer of answers) {
      if (!object(answer) || !text(answer.questionItemId, 256) || !text(answer.question) || !text(answer.answer, 4000) || !answer.answer.trim() || byQuestion.has(answer.questionItemId)) return;
      byQuestion.set(answer.questionItemId, answer);
    }
    // One original desktop reply can contain answers from several asynchronous
    // calls. Match each exact question ID, retaining partial answers separately.
    for (const request of [...knownRequests.values()]) {
      if (request.kind !== 'async' || (request.closedStatus && request.closedStatus !== 'superseded')) continue;
      const selected = Object.create(null);
      for (const question of request.questions) {
        const entry = byQuestion.get(question.id);
        if (entry?.question === question.question) selected[question.id] = [entry.answer];
      }
      if (Object.keys(selected).length) accept(request, selected, row);
    }
  }
  function userText(content) {
    if (typeof content === 'string') return content;
    if (!Array.isArray(content)) return null;
    return content.filter(item => ['input_text', 'text'].includes(item?.type) && typeof item.text === 'string').map(item => item.text).join('\n');
  }
  function blockingResult(request, item, row) {
    let result = item.output;
    if (typeof result === 'string' && result.length <= 50000) {
      try { result = JSON.parse(result); } catch { result = null; }
    }
    if (object(result?.answers)) {
      const answers = Object.create(null);
      for (const [id, value] of Object.entries(result.answers)) answers[id] = object(value) ? value.answers : value;
      try {
        const checked = validateAnswers(request.questions, answers);
        accept(request, checked, row); return;
      } catch { /* A completed/cancelled tool result is not an answer receipt. */ }
    }
    const cancelled = result?.cancelled === true || result?.canceled === true || result?.status === 'cancelled' || result?.status === 'canceled';
    request.closedStatus = cancelled ? 'cancelled' : 'completed';
    resolve(request, request.closedStatus, row);
    requests.delete(request.requestId);
  }
  return Object.freeze({
    observe(row) {
      if (!object(row)) return;
      // Independent source-record sequence, not the visible timeline event seq.
      // It is rebuilt deterministically by replaying the same checked JSONL.
      sequence++;
      if (!object(row.payload)) return;
      const p = row.payload;
      if (row.type === 'event_msg' && p.type === 'task_started') {
        const nextTurnId = typeof p.turn_id === 'string' ? p.turn_id : null;
        if (turnId && nextTurnId && nextTurnId !== turnId) closeWhere('superseded', row, () => true);
        turnId = nextTurnId;
      }
      if (row.type === 'event_msg' && p.type === 'turn_aborted' && typeof p.turn_id === 'string') {
        closeWhere('cancelled', row, request => request.turnId === p.turn_id, true);
      }
      if (row.type === 'event_msg' && p.type === 'task_complete' && typeof p.turn_id === 'string') {
        // Asynchronous questions can still be answered after the model goes
        // idle. A turn completing does not itself answer or cancel those cards.
        closeWhere('completed', row, request => request.kind === 'blocking' && request.turnId === p.turn_id);
      }
      if (row.type === 'event_msg' && p.type === 'user_message') reply(p.message, row);
      const item = row.type === 'response_item' ? p : row.type === 'event_msg' && ['item_completed', 'item_started'].includes(p.type) ? p.item : null;
      if (!object(item)) return;
      if ((item.type === 'message' && item.role === 'user') || ['userMessage', 'UserMessage'].includes(item.type)) {
        reply(userText(item.content), row);
      }
      if (item.type === 'steeringUserMessage' && item.status === 'accepted') {
        reply(userText(item.input), row);
      }
      // Desktop app-tool output (including a source-bound codex_delegation)
      // is not native user input and cannot close a question or prove an answer.
      if (['function_call_output', 'FunctionCallOutput'].includes(item.type)) {
        const call = item.call_id || item.callId;
        for (const request of [...requests.values()]) if (request.kind === 'blocking' && request.sourceItemId === call) blockingResult(request, item, row);
        return;
      }
      if (!['function_call', 'FunctionCall'].includes(item.type)) return;
      const name = item.name?.replace(/^functions\./, '');
      if (!['request_user_input', 'request_user_input_async'].includes(name)) return;
      const callId = item.call_id || item.callId || item.id;
      if (!text(callId, 160) || seen.has(callId)) return;
      let args = item.arguments;
      if (typeof args === 'string') { if (args.length > 50000) return; try { args = JSON.parse(args); } catch { return; } }
      const async = name === 'request_user_input_async';
      const questions = normalizeQuestions(args?.questions, { async, callId });
      if (!questions) return;
      const kind = async ? 'async' : 'blocking', sourceTurnId = typeof p.turn_id === 'string' ? p.turn_id : turnId;
      const requestId = questionRequestId(kind, callId, sourceTurnId, questions);
      const request = { requestId, kind, turnId: sourceTurnId, sourceItemId: callId, questions, allQuestions: questions };
      requests.set(requestId, request); knownRequests.set(requestId, request);
      if (knownRequests.size > 256) knownRequests.delete(knownRequests.keys().next().value);
      seen.add(callId);
      if (seen.size > 256) seen.delete(seen.values().next().value);
      if (requests.size > 8) { const oldest = requests.values().next().value; resolve(oldest, 'expired', row); oldest.closedStatus = 'expired'; requests.delete(oldest.requestId); }
    },
    snapshot() { return structuredClone([...requests.values()].map(({ allQuestions, closedStatus, ...request }) => request)); },
    resolutions() { return structuredClone(resolutions); },
    sequence() { return sequence; }
  });
}

module.exports = Object.freeze({ createCodexQuestionTracker, normalizeQuestions, questionRequestId, validateAnswers, canonicalAnswersHash });
