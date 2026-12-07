'use strict';

// The one message a transfer sends to the next AI. It is a fixed template: it
// names the previous entry, points at the summary file and carries the user's
// own one-line note. An original Claude console accepts a single line of at
// most 4000 UTF-16 units, so every target receives the same single line.
const path = require('node:path');
const { BridgeError } = require('./errors.cjs');

const MAX_MESSAGE = 4000;
const MAX_NOTE = 300;
const fail = (code, message) => new BridgeError(code, message, 400);

function wellFormed(text) {
  for (let index = 0; index < text.length; index++) {
    const unit = text.charCodeAt(index);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = text.charCodeAt(++index);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) return false;
  }
  return true;
}

// Never flattened silently: a note with a line break or control character is
// refused, and the user corrects it in the dialog.
function validateNote(value) {
  if (value === undefined || value === null || value === '') return '';
  if (typeof value !== 'string') throw fail('TRANSFER_NOTE_INVALID', '补充说明必须是文字。');
  const note = value.trim();
  if (note.length > MAX_NOTE) throw fail('TRANSFER_NOTE_INVALID', '补充说明最多 ' + MAX_NOTE + ' 个字符。');
  if (/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(note)) throw fail('TRANSFER_NOTE_INVALID', '补充说明只能是一行普通文字，不能换行。');
  if (!wellFormed(note)) throw fail('TRANSFER_NOTE_INVALID', '补充说明含有不完整的字符。');
  return note;
}

// The same rules the original Claude console input applies.
function validateMessage(text) {
  if (typeof text !== 'string' || !text.trim()) throw fail('TRANSFER_MESSAGE_INVALID', '接力消息为空，未发送。');
  if (text.length > MAX_MESSAGE) throw fail('TRANSFER_MESSAGE_TOO_LONG', '接力消息超过 ' + MAX_MESSAGE + ' 个字符，未发送；请缩短补充说明。');
  if (/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(text)) throw fail('TRANSFER_MESSAGE_INVALID', '接力消息只能是一行普通文字，未发送。');
  if (!wellFormed(text)) throw fail('TRANSFER_MESSAGE_INVALID', '接力消息含有不完整的字符，未发送。');
  return text;
}

const sameFolder = (left, right) => path.resolve(left).replace(/[\\/]+$/, '').toLowerCase() === path.resolve(right).replace(/[\\/]+$/, '').toLowerCase();

// sourceOpen: the previous AI's window or conversation was not closed.
// projectPath: the project the task is in. workdir: the folder the new
// conversation opens in (null: a Codex conversation without a project). When
// they differ, the message names the project so the next AI works there.
function relayMessage({ sourceLabel, summaryPath, note = '', sourceOpen = false, projectPath = null, workdir } = {}) {
  if (typeof sourceLabel !== 'string' || !sourceLabel.trim() || typeof summaryPath !== 'string' || !path.isAbsolute(summaryPath) || summaryPath.includes('"')) {
    throw fail('TRANSFER_MESSAGE_INVALID', '接力消息缺少来源或摘要位置，未发送。');
  }
  if (projectPath !== null && (typeof projectPath !== 'string' || !path.isAbsolute(projectPath) || projectPath.includes('"'))) {
    throw fail('TRANSFER_MESSAGE_INVALID', '接力消息的项目位置无效，未发送。');
  }
  const elsewhere = typeof projectPath === 'string' && workdir !== undefined && (workdir === null || typeof workdir !== 'string' || !sameFolder(workdir, projectPath));
  const extra = validateNote(note);
  // The wording does not say the previous AI was interrupted: a task is also
  // handed over when the previous AI had stopped on its own or had finished a
  // part. The note is what the user asked for with this very transfer, so it
  // wins over anything older in the summary.
  return validateMessage('【AImix 转交】这个项目之前由另一个 AI（' + sourceLabel.trim() + '）在做，现在交给你接手。' +
    '交接摘要文件是 "' + summaryPath + '" 。' +
    (elsewhere ? '这个任务的项目在 "' + projectPath + '" ，你的窗口不是在这个文件夹里打开的，请按完整路径读写项目里的文件。' : '') +
    '请先完整阅读这份摘要，再用 git status 核对项目现状，然后接着往下做；' +
    '已经完成的部分不要重做，拿不准的地方先问我。' +
    (sourceOpen ? '注意：上一个 AI 的窗口没有关闭，它可能还在改这个项目，动手前先核对。' : '') +
    (extra ? '我的补充说明（和摘要里更早的要求不一致时以这句为准）：' + extra : ''));
}

function conversationTitle(projectPath) {
  const name = String(projectPath || '').split(/[\\/]/).filter(Boolean).at(-1) || '项目';
  return ('转交：' + name.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').trim()).slice(0, 80);
}

module.exports = { relayMessage, validateNote, validateMessage, conversationTitle, MAX_MESSAGE, MAX_NOTE };
