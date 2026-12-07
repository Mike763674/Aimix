'use strict';

const path = require('node:path');
const { runHelper, parseOutput } = require('./native-runner.cjs');
const { validateCodexTurnControlRequest } = require('./codex-turn-control.cjs');
const { normalizeQuestions, validateAnswers } = require('./codex-questions.cjs');
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const code = value => typeof value === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(value);
const nativeId = value => Number.isSafeInteger(value) && value >= 0 || typeof value === 'string' && value.length > 0 && value.length <= 200;
const fail = (name, uncertain = false) => ({ ok: false, code: uncertain ? 'QUESTION_ANSWER_UNKNOWN' : name, uncertain });

function validateQuestionRequest(value) {
  if (!object(value) || Object.keys(value).some(key => !['operation', 'binding', 'threadId', 'nativeRequestId', 'expectedTurnId', 'expectedQuestions', 'answers', 'expectedSourceItemId', 'clientMessageId', 'expectedAnswerHash'].includes(key)) ||
      !['questions', 'answer', 'answer-async', 'answer-async-status'].includes(value.operation)) throw Object.assign(new Error('问题请求字段无效。'), { code: 'INVALID_REQUEST' });
  validateCodexTurnControlRequest({ operation: 'probe', binding: value.binding, threadId: value.threadId });
  const writeFields = ['nativeRequestId', 'expectedTurnId', 'expectedQuestions', 'answers', 'expectedSourceItemId', 'clientMessageId', 'expectedAnswerHash'];
  if (value.operation === 'questions' && writeFields.some(key => Object.hasOwn(value, key))) throw Object.assign(new Error('只读问题请求不接受回答。'), { code: 'INVALID_REQUEST' });
  if (value.operation !== 'questions') {
    const hashStatus = Object.hasOwn(value, 'expectedAnswerHash');
    if (hashStatus && (value.operation !== 'answer-async-status' || !/^[a-f0-9]{64}$/.test(value.expectedAnswerHash || '') ||
        Object.hasOwn(value, 'expectedQuestions') || Object.hasOwn(value, 'answers'))) throw Object.assign(new Error('只读回答摘要字段无效。'), { code: 'INVALID_REQUEST' });
    const questions = normalizeQuestions(value.expectedQuestions);
    const asynchronous = value.operation !== 'answer';
    const validSource = asynchronous ? !Object.hasOwn(value, 'nativeRequestId') && typeof value.expectedSourceItemId === 'string' && nativeId(value.expectedSourceItemId) &&
      !/[\u0000-\u001f\u007f]/.test(value.expectedSourceItemId) && UUID.test(value.clientMessageId || '') :
      nativeId(value.nativeRequestId) && !Object.hasOwn(value, 'expectedSourceItemId') && !Object.hasOwn(value, 'clientMessageId');
    if (!validSource || !UUID.test(value.expectedTurnId || '') || !hashStatus && (!questions || JSON.stringify(questions) !== JSON.stringify(value.expectedQuestions))) {
      throw Object.assign(new Error('问题身份无效。'), { code: 'INVALID_REQUEST' });
    }
    if (!hashStatus && asynchronous && questions.some(question => {
      let id; try { id = JSON.parse(question.id); } catch { return true; }
      return !Array.isArray(id) || id.length !== 3 || id[0] !== 'request_user_input_async' || id[1] !== value.expectedSourceItemId ||
        !Number.isInteger(id[2]) || id[2] < 0 || id[2] > 7 || JSON.stringify(id) !== question.id;
    })) throw Object.assign(new Error('异步问题身份不匹配。'), { code: 'INVALID_REQUEST' });
    if (!hashStatus) {
      validateAnswers(questions, value.answers);
      if (JSON.stringify(value.answers).length > 24000) throw Object.assign(new Error('回答过长。'), { code: 'INVALID_QUESTION_ANSWERS' });
    }
  }
  const encoded = JSON.stringify(value);
  if (Buffer.byteLength(encoded) > 63000) throw Object.assign(new Error('问题请求过大。'), { code: 'INVALID_REQUEST' });
  return JSON.parse(encoded);
}

function normalize(result, request) {
  if (!object(result) || typeof result.ok !== 'boolean' || !code(result.code) || typeof result.uncertain !== 'boolean') throw new Error();
  if (!result.ok) return fail(result.code, result.uncertain);
  const identity = result.identity, binding = request.binding;
  if (result.uncertain || !object(identity) || identity.pid !== binding.pid || identity.createdAt !== binding.createdAt ||
      typeof identity.exe !== 'string' || path.win32.normalize(identity.exe).toLowerCase() !== path.win32.normalize(binding.executable).toLowerCase() || result.threadId !== request.threadId) throw new Error();
  if (request.operation !== 'questions') {
    if (request.operation === 'answer') {
      if (result.code !== 'CODEX_QUESTION_ANSWERED') throw new Error();
      return { ok: true, code: result.code, uncertain: false, identity, threadId: request.threadId };
    }
    if (!['CODEX_QUESTION_ANSWERED', 'CODEX_QUESTION_ANSWER_QUEUED'].includes(result.code) || result.clientMessageId !== request.clientMessageId ||
        !(result.deliveryTurnId === null || UUID.test(result.deliveryTurnId || '')) || result.code === 'CODEX_QUESTION_ANSWERED' && result.deliveryTurnId === null) throw new Error();
    return { ok: true, code: result.code, uncertain: false, identity, threadId: request.threadId,
      clientMessageId: result.clientMessageId, deliveryTurnId: result.deliveryTurnId };
  }
  if (result.code !== 'CODEX_QUESTIONS_READ' || !Array.isArray(result.requests) || result.requests.length > 8) throw new Error();
  const requests = result.requests.map(item => {
    const questions = normalizeQuestions(item.questions);
    if (!nativeId(item.nativeRequestId) || !UUID.test(item.turnId || '') || !questions) throw new Error();
    return { nativeRequestId: item.nativeRequestId, turnId: item.turnId, questions };
  });
  if (!Array.isArray(result.asyncRequests) || result.asyncRequests.length > 8) throw new Error();
  const asyncRequests = result.asyncRequests.map(item => {
    const allQuestions = normalizeQuestions(item.allQuestions), questions = normalizeQuestions(item.questions);
    if (typeof item.sourceItemId !== 'string' || !nativeId(item.sourceItemId) || !UUID.test(item.turnId || '') || !allQuestions || !questions ||
        questions.some(q => !allQuestions.some(all => JSON.stringify(q) === JSON.stringify(all))) ||
        allQuestions.some((q, index) => q.id !== JSON.stringify(['request_user_input_async', item.sourceItemId, index]))) throw new Error();
    return { sourceItemId: item.sourceItemId, turnId: item.turnId, allQuestions, questions };
  });
  return { ok: true, code: result.code, uncertain: false, identity, threadId: request.threadId, requests, asyncRequests };
}

async function invokeCodexQuestionControl(value, { pythonPath = 'python', spawnProcess, timeoutMs = 10000 } = {}) {
  let request;
  try { request = validateQuestionRequest(value); } catch (error) { return fail(code(error.code) ? error.code : 'INVALID_REQUEST'); }
  if (typeof pythonPath !== 'string' || !pythonPath || pythonPath.includes('\0') || !Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 20000) return fail('INVALID_OPTIONS');
  const run = await runHelper({ pythonPath, script: path.join(__dirname, 'native', 'codex_question_bridge.py'),
    input: { ...request, timeoutMs: Math.max(100, Math.min(15000, timeoutMs - 1000)) }, timeoutMs, maxOutput: 262144, maxErrorOutput: 16384, spawnProcess });
  const uncertain = run.spawned && ['answer', 'answer-async'].includes(request.operation);
  if (!run.ok) {
    if (run.reason === 'spawn') return fail('QUESTION_HELPER_UNAVAILABLE');
    return fail({ start: 'QUESTION_HELPER_UNAVAILABLE', pipe: 'QUESTION_HELPER_IO_FAILED', output: 'QUESTION_RESPONSE_TOO_LARGE',
      'error-output': 'QUESTION_RESPONSE_TOO_LARGE', timeout: 'QUESTION_CONTROL_TIMEOUT' }[run.reason], uncertain);
  }
  try {
    const result = parseOutput(run);
    if (result === undefined || run.errorBytes || run.exitCode !== (result.ok ? 0 : 2)) throw new Error();
    return normalize(result, request);
  } catch { return fail('INVALID_NATIVE_RESPONSE', uncertain); }
}

module.exports = Object.freeze({ invokeCodexQuestionControl, validateQuestionRequest });
