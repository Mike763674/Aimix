'use strict';

const { BridgeError } = require('./errors.cjs');
const failure = (code, message) => new BridgeError(code, message, 409);

function compactEvidence(session) {
  const evidence = session.reader?.contextSnapshot?.()?.compaction;
  if (!Number.isSafeInteger(evidence?.count) || evidence.count < 0) throw failure('CONTEXT_OBSERVATION_UNAVAILABLE', '原会话上下文尚未同步，请刷新后再压缩。');
  return evidence;
}

// A new boundary in the same verified transcript is the acknowledgement. The
// original command is never replayed after a timeout, reload or lost response.
function observeCompact(session) {
  const record = session.pending;
  if (!record?.compact) return false;
  if (session.closed || session.controlClosing || session.errorCode || session.persistenceFailure || !session.caughtUp || record.previousSessionId) return true;
  if (record.originBindingHash && record.originBindingHash !== session.bindingFingerprint()) return true;
  const evidence = compactEvidence(session);
  const at = typeof evidence.latestAt === 'number' ? evidence.latestAt : Date.parse(evidence.latestAt);
  const failedAt = Date.parse(evidence.lastResult?.at);
  if (evidence.count > record.baselineCompaction && Number.isFinite(at) && at >= record.since && at <= session.now() + 5000) {
    record.state = 'queued'; session.unknown = false; session.controlFault = null;
    session.confirm('CONTEXT_COMPACTED');
  } else if (evidence.resultCount > (record.baselineCompactResults || 0) && evidence.lastResult?.kind === 'failed' &&
      Number.isFinite(failedAt) && failedAt >= record.since && failedAt <= session.now() + 5000) {
    record.state = 'queued'; session.unknown = false; session.controlFault = null;
    session.confirm('CONTEXT_COMPACTION_FAILED');
  } else if (record.state === 'queued' && session.now() - record.since >= 300000) {
    session.markUnknown(record, 'CONTEXT_COMPACTION_UNCONFIRMED');
  }
  return true;
}

async function performCompact(session, requestId) {
  await session.flushPersistence();
  return session.lock(async () => {
    session.requireToken();
    const descriptor = session.descriptor('command', '/compact', requestId);
    const previous = await session.existing(descriptor);
    if (previous) return { ...session.responseFor(previous, true), command: 'compact', applied: previous.state === 'confirmed' && previous.code === 'CONTEXT_COMPACTED' };
    if (session.pending || session.unknown || session.controlFault || session.panel || session.questionRequests().length) throw failure('CONTROL_ACTION_PENDING', '请先完成当前操作或回答问题，再压缩上下文。');
    await session.prepare('idle');
    if (session.reader?.contextSnapshot?.()?.available !== true) throw failure('CONTEXT_OBSERVATION_UNAVAILABLE', '当前没有可核对的上下文用量，未发送压缩命令。');
    const baseline = compactEvidence(session), baselineCompaction = baseline.count, baselineCompactResults = baseline.resultCount || 0;
    const record = await session.reserve({ ...descriptor, compact: true, baselineCompaction, baselineCompactResults });
    if (record.state !== 'reserved') return { ...session.responseFor(record, true), command: 'compact', applied: record.state === 'confirmed' && record.code === 'CONTEXT_COMPACTED' };
    try {
      await session.beforeInput(record); session.requireToken();
      const native = await session.native(session.request('send', { text: '/compact', submit: true }));
      session.checkNative(native, 'INPUT_QUEUED');
      if (native.acknowledged !== false || native.submitted !== true || native.eventsWritten !== 18) throw failure('NATIVE_INPUT_UNCONFIRMED', '上下文压缩命令的接收情况未确认。');
      record.state = 'queued'; record.code = 'CONTEXT_COMPACTION_QUEUED';
      session.lastAction = session.actionView(record);
      observeCompact(session);
      await session.persist(); await session.flushPersistence(); session.state();
      return { ...session.responseFor(record), command: 'compact', applied: record.state === 'confirmed' && record.code === 'CONTEXT_COMPACTED' };
    } catch (error) {
      session.markUnknown(record, /^[A-Z][A-Z0-9_]{0,79}$/.test(error.code || '') ? error.code : 'CONTEXT_COMPACTION_UNCONFIRMED');
      await session.persist(); await session.flushPersistence();
      throw Object.assign(failure('CONTROL_OUTCOME_UNKNOWN', '压缩结果尚未确认，请刷新上下文核对；不会重复执行命令。'), { uncertain: true });
    }
  });
}

module.exports = { compactEvidence, observeCompact, performCompact };
