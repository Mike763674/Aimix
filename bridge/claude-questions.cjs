'use strict';

const { BridgeError } = require('./errors.cjs');
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;
const clean = (value, max) => typeof value === 'string' && value.trim() && value.length <= max &&
  !/[\u0000-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069]/.test(value) &&
  !Array.from(value).some(char => { const point = char.codePointAt(0); return point >= 0xd800 && point <= 0xdfff; }) ? value : null;

function parseQuestion(block, turnId) {
  if (block?.type !== 'tool_use' || block.name !== 'AskUserQuestion' || !ID.test(block.id || '') ||
      !Array.isArray(block.input?.questions) || !block.input.questions.length || block.input.questions.length > 4) return null;
  const questions = [];
  for (const [index, raw] of block.input.questions.entries()) {
    const question = clean(raw?.question, 2000), header = clean(raw?.header, 40);
    if (!question || !header || !Array.isArray(raw.options) || raw.options.length < 1 || raw.options.length > 8) return null;
    const options = raw.options.map(item => ({ label: clean(item?.label, 300), description: typeof item?.description === 'string' ? clean(item.description, 1000) || '' : '' }));
    if (options.some(item => !item.label) || new Set(options.map(item => item.label)).size !== options.length ||
        (raw.multiSelect !== undefined && typeof raw.multiSelect !== 'boolean') || raw.isSecret === true) return null;
    questions.push({ id: 'question-' + index, header, question, options, multiSelect: raw.multiSelect === true, allowCustom: true, isSecret: false });
  }
  return { requestId: block.id, kind: 'claude', turnId: clean(turnId, 200), questions };
}

function createClaudeQuestionTracker() {
  const pending = new Map(), completed = new Map();
  return {
    observe(row) {
      if (!row || !['assistant', 'user'].includes(row.type) || !Array.isArray(row.message?.content)) return;
      if (row.type === 'assistant') for (const block of row.message.content) {
        const request = parseQuestion(block, row.message.id || row.uuid);
        if (request && !completed.has(request.requestId)) {
          pending.set(request.requestId, request);
          if (pending.size > 8) pending.delete(pending.keys().next().value);
        }
      }
      if (row.type === 'user') for (const block of row.message.content) {
        if (block.type === 'tool_result' && ID.test(block.tool_use_id || '')) {
          pending.delete(block.tool_use_id);
          // A cancelled/failed tool result closes the wizard, but does not
          // prove the requested answer was applied. Keep only this bounded
          // outcome marker, never a copy of the tool-result body.
          completed.set(block.tool_use_id, { requestId: block.tool_use_id, failed: block.is_error === true });
          if (completed.size > 1024) completed.delete(completed.keys().next().value);
        }
      }
    },
    snapshot() { return structuredClone([...pending.values()]); },
    resolutions() { return structuredClone([...completed.values()]); }
  };
}

function validateAnswers(request, answers) {
  if (!answers || typeof answers !== 'object' || Array.isArray(answers) ||
      Object.keys(answers).length !== request.questions.length || Object.keys(answers).some(id => !request.questions.some(q => q.id === id))) {
    throw new BridgeError('INVALID_QUESTION_ANSWERS', '请明确回答本次全部问题。', 400);
  }
  const result = {};
  for (const question of request.questions) {
    const values = answers[question.id];
    if (!Array.isArray(values) || values.length < 1 || values.length > (question.multiSelect ? 8 : 1) ||
        values.some(value => !clean(value, 1000)) || new Set(values).size !== values.length) {
      throw new BridgeError('INVALID_QUESTION_ANSWERS', '请选择选项或填写单行回答。', 400);
    }
    const custom = values.filter(value => !question.options.some(option => option.label === value));
    if (custom.length > 1) {
      throw new BridgeError('INVALID_QUESTION_ANSWERS', '每道题最多接受一条自定义回答。', 400);
    }
    // A custom answer is typed into the original terminal and read back before
    // it is submitted. The console keeps one 16-bit cell per character, so an
    // emoji or other character outside the BMP cannot be read back as typed.
    if (custom.some(value => /[\uD800-\uDFFF]/.test(value))) {
      throw new BridgeError('INVALID_QUESTION_ANSWERS', '自定义回答里有表情或终端无法确认的特殊字符，请改用文字后再发送。', 400);
    }
    result[question.id] = [...question.options.map(option => option.label).filter(label => values.includes(label)),
      ...values.filter(value => !question.options.some(option => option.label === value))];
  }
  return result;
}

module.exports = { createClaudeQuestionTracker, parseQuestion, validateAnswers };
