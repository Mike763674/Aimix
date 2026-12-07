'use strict';

// Claude Code 2.1.322 writes an AskUserQuestion record to the session log only
// after it has been answered. Until then the pending question exists solely in
// the terminal. This module turns the native, read-only recognition of that
// visible wizard into the same bounded question shape the transcript produces.
// It holds no process, path or key logic: answering stays in the session.
const crypto = require('node:crypto');

const REVIEW_CONFIRM = '提交回答';
const clean = (value, max) => typeof value === 'string' && value.trim() && value.length <= max &&
  !/[\u0000-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069]/.test(value) &&
  !Array.from(value).some(char => { const point = char.codePointAt(0); return point >= 0xd800 && point <= 0xdfff; }) ? value : null;
const plain = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

function tabs(value, required) {
  if (value === null || value === undefined) return required ? undefined : null;
  if (!Array.isArray(value) || value.length < 1 || value.length > 4) return undefined;
  const result = [];
  for (const item of value) {
    const header = plain(item) ? clean(item.header, 40) : null;
    if (!header || typeof item.answered !== 'boolean') return undefined;
    result.push({ header, answered: item.answered });
  }
  return result;
}

// Returns null for "no recognizable wizard". Anything malformed is treated the
// same way: an unreadable screen can never become an answerable card.
function sanitizeWizard(value) {
  if (!plain(value)) return null;
  if (value.phase === 'question') {
    const question = clean(value.question, 2000), chips = tabs(value.tabs, true);
    const header = value.header === null || value.header === undefined ? null : clean(value.header, 40);
    if (!question || chips === undefined || (value.header !== null && value.header !== undefined && !header) || typeof value.multiSelect !== 'boolean' ||
        !Array.isArray(value.options) || value.options.length < 1 || value.options.length > 8) return null;
    const options = [];
    for (const item of value.options) {
      const label = plain(item) ? clean(item.label, 300) : null;
      if (!label || (item.description !== undefined && typeof item.description !== 'string')) return null;
      options.push({ label, description: item.description ? clean(item.description, 1000) || '' : '' });
    }
    if (new Set(options.map(item => item.label)).size !== options.length) return null;
    return { phase: 'question', header, question, multiSelect: value.multiSelect, options, tabs: chips };
  }
  if (value.phase === 'review') {
    const chips = tabs(value.tabs, false);
    if (chips === undefined || !Array.isArray(value.entries) || value.entries.length < 1 || value.entries.length > 4) return null;
    const entries = [];
    for (const item of value.entries) {
      const question = plain(item) ? clean(item.question, 2000) : null, answer = plain(item) ? clean(item.answer, 4000) : null;
      if (!question || !answer) return null;
      entries.push({ question, answer });
    }
    return { phase: 'review', entries, tabs: chips };
  }
  return null;
}

// Identity of what is on screen. The tab marks are part of it: answering a
// step changes them, so a wizard returning to the same text is a new state.
function wizardKey(wizard) {
  return crypto.createHash('sha256').update(JSON.stringify(wizard.phase === 'question' ?
    ['question', wizard.header, wizard.question, wizard.multiSelect, wizard.options.map(item => item.label), wizard.tabs] :
    ['review', wizard.entries, wizard.tabs])).digest('hex');
}

function screenRequestId(serial, key) {
  return 'screen-' + serial + '-' + key.slice(0, 24);
}

function isScreenRequestId(value) {
  return typeof value === 'string' && /^screen-[1-9][0-9]{0,8}-[a-f0-9]{24}$/.test(value);
}

// Only carry answers from one confirmed phone action to its immediate successor.
// Missing history (including a bridge restart or an answer on the PC) leaves
// the normal, explicit phone review available.
function answeredInOrder(tabs, count) {
  return tabs.every((tab, index) => tab.answered === (index < count));
}

function phoneReviewEntries(found, answers) {
  const { wizard, phoneEntries = [] } = found;
  const tabs = wizard.tabs;
  if (wizard.phase !== 'question' || tabs.length < 2 || phoneEntries.length >= tabs.length || !answeredInOrder(tabs, phoneEntries.length)) return null;
  // Match Claude's review formatter, also used by answer_text in the native
  // driver. Quotes distinguish a single "A, B" label from separate A and B.
  const answer = wizard.multiSelect ? answers.map(value => value.includes(', ') || value.includes('"') ? JSON.stringify(value) : value).join(', ') : answers[0];
  return [...phoneEntries, { question: wizard.question, answer }];
}

function followsPhoneAnswers(previous, next, entries) {
  if (!entries || !next) return false;
  const tabs = previous.tabs;
  if (next.tabs && (next.tabs.length !== tabs.length || !answeredInOrder(next.tabs, entries.length) ||
      next.tabs.some((tab, index) => tab.header !== tabs[index].header))) return false;
  if (next.phase === 'question') return entries.length < tabs.length;
  return entries.length === tabs.length && next.entries.length === entries.length &&
    entries.every((entry, index) => entry.question === next.entries[index].question && entry.answer === next.entries[index].answer);
}

// The public card. A review is presented as one confirming choice, so every
// client that can render a question can also submit it.
function screenRequest(wizard, serial) {
  const key = wizardKey(wizard), requestId = screenRequestId(serial, key);
  const total = wizard.tabs?.length || 1, answered = wizard.tabs ? wizard.tabs.filter(item => item.answered).length : 0;
  const progress = total > 1 || wizard.phase === 'review' ? { total, answered } : null;
  if (wizard.phase === 'review') {
    return { requestId, kind: 'claude', source: 'screen', phase: 'review', turnId: null, ...(progress ? { progress } : {}),
      review: wizard.entries.map(item => ({ ...item })),
      questions: [{ id: 'question-0', header: '核对回答', question: '请核对原 Claude 终端中已选的回答，确认后提交。',
        options: [{ label: REVIEW_CONFIRM, description: '' }], multiSelect: false, allowCustom: false, isSecret: false }] };
  }
  return { requestId, kind: 'claude', source: 'screen', phase: 'question', turnId: null, ...(progress ? { progress } : {}),
    questions: [{ id: 'question-0', header: wizard.header || '', question: wizard.question,
      options: wizard.options.map(item => ({ ...item })), multiSelect: wizard.multiSelect, allowCustom: true, isSecret: false }] };
}

// The card the native driver matches against the terminal before every key.
function nativeScreenCard(wizard) {
  return { requestId: 'screen', questions: [{ id: 'question-0', header: wizard.header || 'Question', question: wizard.question,
    multiSelect: wizard.multiSelect, options: wizard.options.map(item => ({ label: item.label })) }] };
}

module.exports = { REVIEW_CONFIRM, sanitizeWizard, wizardKey, screenRequest, screenRequestId, isScreenRequestId, nativeScreenCard, phoneReviewEntries, followsPhoneAnswers };
