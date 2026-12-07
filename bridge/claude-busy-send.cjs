'use strict';

const crypto = require('node:crypto');
const { BridgeError } = require('./errors.cjs');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HASH = /^[a-f0-9]{64}$/;
const digest = text => crypto.createHash('sha256').update(text).digest('hex');
const fail = (code, message, uncertain = false) => Object.assign(new BridgeError(code, message, 409), { uncertain });

// This consumes rows from the already identity-checked transcript reader. It
// retains only queue receipt metadata, never pending message text or tool input.
function createClaudeQueueTracker({ sessionId, limit = 128 } = {}) {
  const bound = typeof sessionId === 'string' && UUID.test(sessionId) ? sessionId.toLowerCase() : null;
  const maximum = Number.isSafeInteger(limit) && limit > 0 && limit <= 512 ? limit : 128;
  let sequence = 0;
  const entries = [];
  return Object.freeze({
    observe(row) {
      if (!bound || row?.type !== 'queue-operation' || typeof row.sessionId !== 'string' || row.sessionId.toLowerCase() !== bound ||
          !['enqueue', 'dequeue', 'remove'].includes(row.operation)) return;
      sequence++;
      if (row.operation !== 'enqueue' || typeof row.content !== 'string' || !row.content.trim() || row.content.length > 4000) return;
      const at = typeof row.timestamp === 'string' ? Date.parse(row.timestamp) : NaN;
      if (!Number.isSafeInteger(at) || at < 0) return;
      entries.push(Object.freeze({ seq: sequence, sessionId: bound, at, textHash: digest(row.content) }));
      if (entries.length > maximum) entries.shift();
    },
    snapshot() { return { sequence, entries: entries.map(entry => ({ ...entry })) }; }
  });
}

function queueBaseline(session) {
  const evidence = session.reader?.queueEvidence?.();
  if (!Number.isSafeInteger(evidence?.sequence) || evidence.sequence < 0 || !Array.isArray(evidence.entries)) {
    throw fail('CLI_QUEUE_OBSERVATION_UNAVAILABLE', '原 Claude 消息队列尚不能核对，请重新同步。');
  }
  return evidence.sequence;
}

function queueReceipt(session, record) {
  if (record?.action !== 'send' || record.busySend !== true || !Number.isSafeInteger(record.baselineQueueSeq) ||
      record.baselineQueueSeq < 0 || !Number.isSafeInteger(record.since) || !HASH.test(record.textHash || '') || record.previousSessionId) return null;
  const sessionId = session.binding?.sessionId?.toLowerCase();
  if (record.originBindingHash && record.originBindingHash !== session.bindingFingerprint()) return null;
  if (!sessionId || !UUID.test(sessionId)) return null;
  const evidence = session.reader?.queueEvidence?.();
  if (!Array.isArray(evidence?.entries)) return null;
  const now = session.now();
  return evidence.entries.find(entry => entry && Number.isSafeInteger(entry.seq) && entry.seq > record.baselineQueueSeq &&
    entry.sessionId === sessionId && entry.textHash === record.textHash && Number.isSafeInteger(entry.at) &&
    entry.at >= record.since && entry.at <= now + 5000) || null;
}

// Called after a read-only pump, before the legacy 30-second send timeout.
// The return value means this pending operation has its own busy queue policy.
function observeBusySend(session) {
  const record = session.pending;
  if (!record || record.action !== 'send' || record.busySend !== true) return false;
  if (session.closed || session.controlClosing || session.errorCode || session.persistenceFailure) return true;
  const receipt = queueReceipt(session, record);
  if (receipt) {
    // A durable original-CLI enqueue proves reception even after bridge restart
    // or lost HTTP response. This never writes keys or repeats a request.
    record.state = 'queued'; session.unknown = false; session.controlFault = null;
    session.confirm('CLI_QUEUE_CONFIRMED');
    return true;
  }
  if (record.state === 'queued') {
    if (session.executionStatus === 'idle') {
      record.queueIdleSince ??= session.now();
      if (session.now() >= record.queueIdleSince && session.now() - record.queueIdleSince >= 30000) session.markUnknown(record, 'CLI_QUEUE_CONFIRMATION_TIMEOUT');
    } else {
      // A long-running tool can legitimately delay the user transcript. Do not
      // mark it unknown just because 30 seconds of the active task elapsed.
      delete record.queueIdleSince;
    }
  }
  return true;
}

function validateBusyText(text) {
  if (typeof text !== 'string' || !text.trim() || text.length > 4000 || /[\r\n\u2028\u2029\u0000-\u001f\u007f-\u009f]/.test(text)) {
    throw fail('INVALID_TEXT', '请输入不超过 4000 字符的单行补充消息。');
  }
  if (/^\s*[!/]/.test(text)) throw fail('LOCAL_COMMAND_UNSUPPORTED', '工作中发送仅接受普通补充消息，CLI 命令请使用对应按钮。');
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(++index);
      if (!(next >= 0xdc00 && next <= 0xdfff)) throw fail('INVALID_TEXT', '消息包含不完整字符。');
    } else if (code >= 0xdc00 && code <= 0xdfff) throw fail('INVALID_TEXT', '消息包含不完整字符。');
  }
}

async function performBusySend(session, text, requestId) {
  validateBusyText(text);
  await session.flushPersistence();
  return session.lock(async () => {
    session.requireToken(); session.requireHealthy();
    const request = session.descriptor('send', text, requestId), previous = await session.existing(request);
    if (previous) return session.responseFor(previous, true);
    if (session.unknown || session.controlFault || session.pending) throw fail('CONTROL_ACTION_PENDING', '上一项输入仍需确认，请先核对原状态。');
    if (session.panel || session.questionRequests?.().length || !['busy', 'idle'].includes(session.executionStatus)) {
      throw fail('CLAUDE_INPUT_UNAVAILABLE', '原 Claude 正等待面板或问题处理，请先完成该操作。');
    }
    if (typeof session.prepareBusySend !== 'function') throw fail('CLI_BUSY_ADAPTER_UNAVAILABLE', '工作中输入适配器尚未就绪。');
    await session.prepareBusySend();
    session.requireToken(); session.requireHealthy();
    const baselineQueueSeq = queueBaseline(session);
    const record = await session.reserve(request);
    if (record.state !== 'reserved') return session.responseFor(record, true);
    Object.assign(record, { busySend: true, baselineQueueSeq });
    session.pending = record;
    try {
      // The original session, request and queue baseline must survive a crash
      // before any key can be queued. The store's strict schema retains them.
      await session.persist(); await session.flushPersistence();
      await session.beforeInput(record); session.requireHealthy(); session.requireToken();
      if (!['busy', 'idle'].includes(session.executionStatus) || session.panel || session.questionRequests?.().length) throw fail('CLAUDE_INPUT_UNAVAILABLE', '原 Claude 已转入等待确认，未继续输入。');
      const result = await session.native(session.request('send', { text, submit: true, allowBusyInput: true }));
      session.checkNative(result, 'INPUT_QUEUED');
      if (result.acknowledged !== false || result.eventsWritten !== (text.length + 1) * 2 || result.submitted !== true) {
        throw fail('NATIVE_INPUT_UNCONFIRMED', '原生输入的完整入队情况无法确认。', true);
      }
      record.state = 'queued'; record.code = 'INPUT_QUEUED';
      // Preserve the pre-input timestamp for matching the original enqueue.
      session.lastAction = session.actionView(record); session.state();
      observeBusySend(session);
      await session.persist(); await session.flushPersistence();
      return { ...session.responseFor(record), delivery: record.state === 'confirmed' ? 'cli-queue' : 'awaiting-cli' };
    } catch (error) {
      session.markUnknown(record, /^[A-Z][A-Z0-9_]{0,79}$/.test(error.code || '') ? error.code : 'NATIVE_INPUT_UNCONFIRMED');
      await session.persist(); await session.flushPersistence();
      throw fail('CONTROL_OUTCOME_UNKNOWN', '补充消息的接收结果尚未确认，已保留原请求且不会重发。', true);
    }
  });
}

module.exports = { createClaudeQueueTracker, queueBaseline, queueReceipt, observeBusySend, validateBusyText, performBusySend };
