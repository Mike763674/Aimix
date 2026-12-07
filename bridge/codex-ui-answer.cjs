'use strict';

const { submitCodexUi } = require('./codex-ui-submit.cjs');
const { validateCodexTurnControlRequest } = require('./codex-turn-control.cjs');
const { normalizeQuestions, validateAnswers } = require('./codex-questions.cjs');

function invokeCodexUiAnswer(input, { pythonPath = 'python', verifyQuestion, spawnProcess, timeoutMs } = {}) {
  let request;
  try {
    const { operation, kind, questionRequestId, expectedSourceItemId, expectedSourceItemIds, expectedQuestions, answers, ...target } = input;
    validateCodexTurnControlRequest({ ...target, operation: 'stop' });
    const sources = expectedSourceItemIds ?? [expectedSourceItemId];
    if (!Array.isArray(expectedQuestions) || !expectedQuestions.length || expectedQuestions.length > 64) throw new Error();
    const questions = expectedQuestions.map(q => normalizeQuestions([q])?.[0]);
    const duration = Math.min(96000, Math.max(30000, 12000 + questions.length * 1800));
    timeoutMs ??= duration;
    if (operation !== 'answer' || !['async', 'blocking'].includes(kind) || !/^codex-question-[0-9a-f]{40}$/.test(questionRequestId) ||
        !Array.isArray(sources) || sources.length < 1 || sources.length > 8 || new Set(sources).size !== sources.length ||
        sources.some(source => typeof source !== 'string' || !source || source.length > 200 || /[\u0000-\u001f]/.test(source)) ||
        (expectedSourceItemId !== undefined && sources[0] !== expectedSourceItemId) || (kind === 'blocking' && sources.length !== 1) ||
        (kind === 'blocking' && questions.length > 8) || questions.some(q => !q) || new Set(questions.map(q => q.id)).size !== questions.length ||
        JSON.stringify(questions) !== JSON.stringify(expectedQuestions) ||
        typeof verifyQuestion !== 'function' || typeof pythonPath !== 'string' || !pythonPath ||
        !Number.isSafeInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 96000) throw new Error();
    if (kind === 'async') {
      const seen = []; let lastIndex = -1;
      for (const q of questions) {
        const id = JSON.parse(q.id);
        if (!Array.isArray(id) || id.length !== 3 || id[0] !== 'request_user_input_async' || !sources.includes(id[1]) ||
            !Number.isInteger(id[2]) || id[2] < 0 || id[2] >= 8) throw new Error();
        if (seen.at(-1) !== id[1]) { seen.push(id[1]); lastIndex = -1; }
        if (id[2] <= lastIndex) throw new Error();
        lastIndex = id[2];
      }
      if (JSON.stringify(seen) !== JSON.stringify(sources)) throw new Error();
    }
    request = JSON.parse(JSON.stringify({ ...input, answers: validateAnswers(questions, answers) }));
    if (Buffer.byteLength(JSON.stringify(request)) > 8 * 1024 * 1024) throw new Error();
  } catch { return Promise.resolve({ ok: false, code: 'INVALID_UI_ANSWER_REQUEST', submitted: false, uncertain: false }); }
  return submitCodexUi(request, { pythonPath, verify: verifyQuestion, spawnProcess, timeoutMs });
}

module.exports = { invokeCodexUiAnswer };
