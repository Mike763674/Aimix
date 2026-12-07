'use strict';

// This module only reads one explicitly selected transcript. It never discovers
// accounts, scans directories, starts an AI process, or writes to the source.
const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { TextDecoder } = require('node:util');
const { normalizeCodexActivity, isOuterBatchCall } = require('./codex-activities.cjs');
const { createClaudeActivityNormalizer } = require('./claude-activities.cjs');
const { createActivityState } = require('./activity-state.cjs');
const { normalizeCodexUserText } = require('./codex-display.cjs');
const { createCodexQuestionTracker } = require('./codex-questions.cjs');
const { createCodexPermissionTracker, createCodexCreationTracker } = require('./codex-permissions.cjs');
const { createClaudeQuestionTracker } = require('./claude-questions.cjs');
const { createClaudeQueueTracker } = require('./claude-busy-send.cjs');
const { createClaudeContextTracker } = require('./claude-readouts.cjs');
const { createCodexWorkspaceTracker } = require('./codex-workspace.cjs');

const DEFAULT_MAX_BYTES = 1024 * 1024;
const MAX_READ_BYTES = 8 * 1024 * 1024;
const MAX_LINE_BYTES = 4 * 1024 * 1024;
const CHECKPOINT_BYTES = 128;
const MAX_SEEN = 10000;
const MAX_MIRROR_KEYS = 2048;
const MAX_CONTINUATIONS = 64;
const ORDINAL_PROBE_BYTES = 4096;
const UUID_TEXT = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const EMPTY = Buffer.alloc(0);

class TranscriptReaderError extends Error {
  constructor(code, message, causeCode) {
    super(message);
    this.name = 'TranscriptReaderError';
    this.code = code;
    if (causeCode) this.causeCode = causeCode;
  }
}

function fail(code, message, cause) {
  return new TranscriptReaderError(code, message, cause?.code);
}

function samePath(left, right) {
  return process.platform === 'win32'
    ? left.toLowerCase() === right.toLowerCase()
    : left === right;
}

function isInside(root, file) {
  const relative = path.relative(root, file);
  return relative !== '' && relative !== '..' &&
    !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function checkFileName(file) {
  if (path.extname(file).toLowerCase() !== '.jsonl') {
    throw fail('INVALID_FILE_TYPE', 'Only an explicitly selected .jsonl transcript is allowed.');
  }
  // Even a renamed configuration/credential file is not a transcript source.
  if (/^\.?(?:credentials?|auth|authentication|config|settings|tokens?|secrets?)(?:[._-]|$)/i.test(path.basename(file))) {
    throw fail('SENSITIVE_FILE_FORBIDDEN', 'Configuration and credential files are not transcript sources.');
  }
}

function getOptions(options) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw fail('INVALID_OPTIONS', 'Transcript reader options are required.');
  }
  const { root, file, sourceId } = options;
  if (typeof root !== 'string' || !root || root.includes('\0') || !path.isAbsolute(root)) {
    throw fail('INVALID_ROOT', 'The allowlisted root must be an absolute directory path.');
  }
  if (typeof file !== 'string' || !file || file.includes('\0') || /[*?]/.test(file)) {
    throw fail('INVALID_FILE_PATH', 'An explicit transcript file path is required.');
  }
  // Check before normalization, including a backslash traversal on POSIX.
  if (file.split(/[\\/]/).includes('..')) {
    throw fail('PATH_OUTSIDE_ROOT', 'Parent-directory traversal is not allowed.');
  }
  // Prevent Windows alternate data streams and drive-relative paths.
  const withoutDrive = file.replace(/^[a-z]:[\\/]/i, '');
  if (withoutDrive.includes(':')) {
    throw fail('INVALID_FILE_PATH', 'Alternate streams and drive-relative paths are not allowed.');
  }
  if (typeof sourceId !== 'string' || !sourceId.trim()) {
    throw fail('INVALID_SOURCE_ID', 'A nonempty source identifier is required.');
  }
  const provider = options.provider === 'claude-code' ? 'claude' : options.provider;
  if (!['claude', 'codex'].includes(provider)) {
    throw fail('INVALID_PROVIDER', 'The transcript provider must be claude or codex.');
  }
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > MAX_READ_BYTES) {
    throw fail('INVALID_MAX_BYTES', 'maxBytes must be between 1 and 8388608.');
  }
  const expectedSession = options.expectedSession;
  if (expectedSession && (provider !== 'codex' || typeof expectedSession.id !== 'string' || !expectedSession.id ||
      typeof expectedSession.cwd !== 'string' || !path.isAbsolute(expectedSession.cwd))) {
    throw fail('INVALID_EXPECTED_SESSION', 'Expected session identity must include an id and absolute workspace.');
  }
  const delegationSourceThreadId = options.delegationSourceThreadId;
  if (delegationSourceThreadId !== undefined && (provider !== 'codex' || !expectedSession ||
      typeof delegationSourceThreadId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(delegationSourceThreadId))) {
    throw fail('INVALID_DELEGATION_SOURCE', 'Desktop forwarded input requires a bound source thread and selected transcript.');
  }
  // Current Codex desktop builds continue a long or edited thread in further
  // files named rollout-<time>-<thread>_<segment>.jsonl. The caller supplies
  // candidate paths; each is validated here and joined only through the exact
  // history_base its own header declares.
  const continuations = options.continuations;
  if (continuations !== undefined && (provider !== 'codex' || !expectedSession || typeof continuations !== 'function' ||
      !new RegExp('^' + UUID_TEXT + '$', 'i').test(expectedSession.id))) {
    throw fail('INVALID_CONTINUATIONS', 'Continuation files require a bound Codex session.');
  }
  const rootPath = path.resolve(root);
  const filePath = path.resolve(rootPath, file);
  checkFileName(filePath);
  if (!isInside(rootPath, filePath)) {
    throw fail('PATH_OUTSIDE_ROOT', 'The transcript must remain inside the allowlisted root.');
  }
  return { rootPath, filePath, sourceId, provider, maxBytes, expectedSession, delegationSourceThreadId, continuations };
}

function identity(stat) {
  return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
}

function hash(value) {
  return createHash('sha256').update(value).digest('hex');
}

function nonemptyId(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value) return value;
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  }
  return null;
}

function timestamp(value) {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function textBlocks(content, acceptedTypes) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter(block => block && acceptedTypes.includes(block.type) && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n\n');
}

function normalize(record, provider) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return null;
  let role;
  let text;
  let kind;
  let nativeId;
  let turnId = null;
  let time = record.timestamp;

  if (provider === 'claude') {
    if (!['user', 'assistant'].includes(record.type) || record.isMeta === true || record.isSidechain === true) return null;
    const message = record.message;
    if (!message || typeof message !== 'object' || Array.isArray(message)) return null;
    role = record.type;
    if (message.role && message.role !== role) return null;
    text = textBlocks(message.content, ['text']);
    kind = 'claude:message';
    nativeId = nonemptyId(record.uuid, record.id, message.id);
    time ??= message.timestamp;
  } else {
    const payload = record.payload;
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
    if (record.type === 'response_item' && payload.type === 'message' && ['user', 'assistant'].includes(payload.role)) {
      // Reasoning, function calls and tool output never become assistant prose.
      if (payload.channel === 'analysis' || payload.phase === 'analysis') return null;
      role = payload.role;
      text = textBlocks(payload.content, role === 'user' ? ['input_text', 'text'] : ['output_text', 'text']);
      kind = 'codex:response_item';
    } else if (record.type === 'event_msg' && ['user_message', 'agent_message'].includes(payload.type)) {
      if (payload.channel === 'analysis' || payload.phase === 'analysis') return null;
      role = payload.type === 'user_message' ? 'user' : 'assistant';
      text = typeof payload.message === 'string' ? payload.message : '';
      kind = 'codex:event_msg';
    } else {
      return null;
    }
    nativeId = nonemptyId(record.uuid, record.id, payload.id, payload.message_id);
    turnId = nonemptyId(payload.turn_id, payload.turnId, record.turn_id, record.turnId);
    time ??= payload.timestamp;
    if (role === 'user') text = normalizeCodexUserText(text);
  }
  if (!text || !text.trim()) return null;
  return { role, text, kind, nativeId, turnId, timestamp: timestamp(time) };
}

// The installed desktop app records app-tool input as a codex_delegation
// envelope in a FunctionCallOutput, not a user_message. Opt in only for the
// explicitly bound AImix caller; ordinary tool outputs remain hidden.
function normalizeDesktopInput(record, expectedSource) {
  if (!expectedSource) return null;
  let item, kind;
  if (record?.type === 'response_item' && record.payload?.type === 'function_call_output') {
    item = record.payload; kind = 'codex:response_item';
  } else if (record?.type === 'event_msg' && record.payload?.type === 'item_completed' && record.payload.item?.type === 'FunctionCallOutput') {
    item = record.payload.item; kind = 'codex:event_msg';
  } else return null;
  if (item.namespace !== 'codex_app' || !['create_thread', 'send_message_to_thread'].includes(item.name) || typeof item.output !== 'string') return null;
  const matched = /^<codex_delegation>\r?\n {2}<source_thread_id>([0-9a-f-]{36})<\/source_thread_id>\r?\n {2}<input>([\s\S]*)<\/input>\r?\n<\/codex_delegation>$/i.exec(item.output);
  if (!matched || matched[1].toLowerCase() !== expectedSource.toLowerCase() || !matched[2].trim()) return null;
  // The desktop escapes these three characters in the forwarded XML text.
  // Decode ampersands last so a user's literal "&lt;" still reads as "&lt;".
  const text = matched[2].replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&');
  return { role: 'user', text, kind, nativeId: nonemptyId(item.id),
    turnId: nonemptyId(record.payload?.turn_id, item.internal_chat_message_metadata_passthrough?.turn_id),
    timestamp: timestamp(record.timestamp), origin: 'desktop-forwarded-input' };
}

/**
 * Create a read-only, explicitly scoped JSONL reader.
 *
 * readNew() returns { events, cursor, reset, warnings }. cursor counts bytes
 * already read, including an unfinished trailing line. Only newline-terminated
 * records are emitted. seq is monotonic for this reader, including after reset.
 * warnings contain only { code, count }; neither source paths nor raw rows leak.
 * No file handle is kept open between polls. close() prevents subsequent polls.
 */
function createTranscriptReader(options) {
  const config = getOptions(options);
  let rootReal = null;
  let fileIdentity = null;
  // Logical byte ranges currently read, in order: the selected file first and
  // then any continuation segments. Only the selected file's own bytes ever
  // serve as continuity evidence; see continuity().
  let pieces = null;
  let baseEvidence = null;
  let offset = 0;
  let seq = 0;
  let lineNumber = 0;
  let pending = EMPTY;
  let prefix = EMPTY;
  let checkpoint = EMPTY;
  let droppingOversizeLine = false;
  let closed = false;
  let expectedIdentityValidated = !config.expectedSession;
  let workspaceTracker = createCodexWorkspaceTracker();
  const requiredContinuity = [];
  // Public lifecycle metadata only. Never retain reasoning, tool payloads or
  // use an assistant message as evidence that a turn has finished.
  let execution = { status: 'unknown', turnId: null, lastCompletedTurnId: null, observedAt: null };
  let completion = null;
  const newQuestionTracker = () => config.provider === 'codex' ? createCodexQuestionTracker({ delegationSourceThreadId: config.delegationSourceThreadId }) : createClaudeQuestionTracker();
  let questionTracker = newQuestionTracker();
  let permissionTracker = createCodexPermissionTracker();
  let creationTracker = createCodexCreationTracker();
  const claudeSessionId = config.provider === 'claude' ? path.basename(config.filePath, '.jsonl') : null;
  let queueTracker = createClaudeQueueTracker({ sessionId: claudeSessionId });
  let contextTracker = createClaudeContextTracker({ sessionId: claudeSessionId });
  let queue = Promise.resolve();
  const seen = new Map();
  const mirrors = new Map();
  const activities = createActivityState(config.sourceId);
  const claudeActivities = createClaudeActivityNormalizer();
  const ignoredCalls = new Set();
  const decoder = new TextDecoder('utf-8', { fatal: true });

  async function checkedRoot() {
    let current;
    try {
      current = await fs.realpath(config.rootPath);
      const stat = await fs.stat(current);
      if (!stat.isDirectory()) throw fail('ROOT_NOT_DIRECTORY', 'The allowlisted root must be a directory.');
    } catch (error) {
      if (error instanceof TranscriptReaderError) throw error;
      throw fail(error.code === 'ENOENT' ? 'ROOT_NOT_FOUND' : 'ROOT_UNAVAILABLE', 'The allowlisted root is unavailable.', error);
    }
    if (rootReal && !samePath(rootReal, current)) {
      throw fail('ROOT_CHANGED', 'The allowlisted root resolved to a different location.');
    }
    rootReal ??= current;
    return current;
  }

  async function checkedFile(selectedPath = config.filePath) {
    const base = await checkedRoot();
    let real;
    try {
      real = await fs.realpath(selectedPath);
    } catch (error) {
      throw fail(error.code === 'ENOENT' ? 'FILE_NOT_FOUND' : 'FILE_UNAVAILABLE', 'The selected transcript is unavailable.', error);
    }
    if (!isInside(base, real)) {
      throw fail('PATH_OUTSIDE_ROOT', 'The selected transcript resolves outside the allowlisted root.');
    }
    checkFileName(real);
    let handle;
    try {
      // Reject directories and special files before open(), which could block on
      // a FIFO on POSIX. Recheck after opening to handle replacement races.
      const before = await fs.stat(real, { bigint: true });
      if (!before.isFile()) throw fail('NOT_REGULAR_FILE', 'The selected transcript must be a regular file.');
      if (before.nlink !== 1n) throw fail('HARD_LINK_FORBIDDEN', 'A transcript cannot share its file identity through hard links.');
      handle = await fs.open(real, 'r');
      const stat = await handle.stat({ bigint: true });
      if (!stat.isFile()) throw fail('NOT_REGULAR_FILE', 'The selected transcript must be a regular file.');
      if (stat.nlink !== 1n) throw fail('HARD_LINK_FORBIDDEN', 'A transcript cannot share its file identity through hard links.');
      if (identity(before) !== identity(stat)) {
        throw fail('FILE_CHANGED_DURING_OPEN', 'The selected transcript changed during validation; retry the read.');
      }
      if (stat.size > BigInt(Number.MAX_SAFE_INTEGER)) throw fail('FILE_TOO_LARGE', 'The transcript is too large for safe byte offsets.');

      // Validate again before reading any data: a path or symlink may have been
      // replaced between realpath() and open(). Compare the opened identity too.
      await checkedRoot();
      const after = await fs.realpath(selectedPath);
      if (!isInside(rootReal, after)) throw fail('PATH_OUTSIDE_ROOT', 'The selected transcript resolves outside the allowlisted root.');
      checkFileName(after);
      const namedStat = await fs.stat(after, { bigint: true });
      if (namedStat.nlink !== 1n) throw fail('HARD_LINK_FORBIDDEN', 'The transcript became a shared file during validation.');
      if (!samePath(real, after) || identity(stat) !== identity(namedStat)) {
        throw fail('FILE_CHANGED_DURING_OPEN', 'The selected transcript changed during validation; retry the read.');
      }
      return { handle, stat };
    } catch (error) {
      if (handle) await handle.close().catch(() => {});
      if (error instanceof TranscriptReaderError) throw error;
      throw fail(error.code === 'ENOENT' ? 'FILE_NOT_FOUND' : 'FILE_UNAVAILABLE', 'The selected transcript could not be opened read-only.', error);
    }
  }

  function resetState() {
    offset = 0;
    lineNumber = 0;
    pending = EMPTY;
    prefix = EMPTY;
    checkpoint = EMPTY;
    droppingOversizeLine = false;
    seen.clear();
    mirrors.clear();
    activities.clear();
    claudeActivities.clear();
    ignoredCalls.clear();
    expectedIdentityValidated = !config.expectedSession;
    workspaceTracker = createCodexWorkspaceTracker();
    execution = { status: 'unknown', turnId: null, lastCompletedTurnId: null, observedAt: null };
    completion = null;
    questionTracker = newQuestionTracker();
    permissionTracker = createCodexPermissionTracker();
    creationTracker = createCodexCreationTracker();
    queueTracker = createClaudeQueueTracker({ sessionId: claudeSessionId });
    contextTracker = createClaudeContextTracker({ sessionId: claudeSessionId });
  }

  async function matches(handle, expected, position) {
    if (!expected.length) return true;
    const actual = Buffer.alloc(expected.length);
    const { bytesRead } = await handle.read(actual, 0, actual.length, position);
    return bytesRead === expected.length && actual.equals(expected);
  }

  function remember(key) {
    seen.set(key, true);
    if (seen.size > MAX_SEEN) seen.delete(seen.keys().next().value);
  }

  function isDuplicate(message, key) {
    if (seen.has(key)) return true;
    remember(key);
    if (config.provider !== 'codex') return false;

    // Codex commonly writes both event_msg and response_item for one message.
    // Pair only opposite representations nearby, preserving repeated prompts
    // within the same representation and across explicit different turn IDs.
    const contentKey = hash(`${message.role}\0${message.text}`);
    const candidates = (mirrors.get(contentKey) || []).filter(item => lineNumber - item.line <= 32);
    const stamp = message.timestamp ? Date.parse(message.timestamp) : null;
    const match = candidates.findIndex(item => item.kind !== message.kind &&
      !(item.turnId && message.turnId && item.turnId !== message.turnId) &&
      !(item.stamp !== null && stamp !== null && Math.abs(item.stamp - stamp) > 10000));
    if (match >= 0) {
      candidates.splice(match, 1);
      if (candidates.length) mirrors.set(contentKey, candidates);
      else mirrors.delete(contentKey);
      return true;
    }
    candidates.push({ kind: message.kind, turnId: message.turnId, stamp, line: lineNumber });
    mirrors.delete(contentKey);
    mirrors.set(contentKey, candidates.slice(-4));
    if (mirrors.size > MAX_MIRROR_KEYS) mirrors.delete(mirrors.keys().next().value);
    return false;
  }

  function parseLine(bytes, events, warn) {
    lineNumber += 1;
    if (!bytes.length) return;
    if (bytes.length > MAX_LINE_BYTES) {
      warn('LINE_TOO_LARGE');
      return;
    }
    let value;
    try {
      value = decoder.decode(bytes);
    } catch {
      warn('INVALID_UTF8');
      return;
    }
    if (!value.trim()) return;
    let record;
    try {
      record = JSON.parse(value);
    } catch {
      warn('MALFORMED_JSON');
      return;
    }
    if (config.provider === 'codex') workspaceTracker.observe(record);
    if (!expectedIdentityValidated && config.expectedSession) {
      if (record.type !== 'session_meta' || record.payload?.id !== config.expectedSession.id) {
        throw fail('SESSION_IDENTITY_MISMATCH', 'The transcript is not the explicitly selected session.');
      }
      if (typeof record.payload.cwd !== 'string' || !path.isAbsolute(record.payload.cwd) ||
          !samePath(path.resolve(record.payload.cwd), path.resolve(config.expectedSession.cwd))) {
        throw fail('CODEX_WORKSPACE_UNVERIFIED', 'The transcript and selected workspace have not been matched.');
      }
      expectedIdentityValidated = true;
    }
    questionTracker.observe(record);
    if (config.provider === 'codex') { permissionTracker.observe(record); creationTracker.observe(record); }
    if (config.provider === 'claude') { queueTracker.observe(record); contextTracker.observe(record); }
    const desktopInput = normalizeDesktopInput(record, config.delegationSourceThreadId);
    if (config.provider === 'claude' && record.type === 'assistant' && record.message?.stop_reason === 'end_turn' &&
        Array.isArray(record.message.content) && record.message.content.some(block => block?.type === 'text' && typeof block.text === 'string' && block.text.trim())) {
      const id = nonemptyId(record.message.id, record.uuid);
      if (id) completion = { id: 'claude:' + id, reason: 'completed', observedAt: timestamp(record.timestamp) };
    }
    if (config.provider === 'codex') {
      const lifecycle = record.type === 'event_msg' ? record.payload : null;
      const lifecycleId = lifecycle?.turn_id;
      if (typeof lifecycleId === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(lifecycleId)) {
        if (lifecycle.type === 'task_started') {
          execution = { ...execution, status: 'busy', turnId: lifecycleId, observedAt: timestamp(record.timestamp) };
        } else if (['task_complete', 'turn_aborted'].includes(lifecycle.type) &&
                   (execution.turnId === lifecycleId || execution.status === 'unknown')) {
          execution = { status: 'idle', turnId: null, lastCompletedTurnId: lifecycleId, observedAt: timestamp(record.timestamp) };
          completion = { id: 'codex:' + lifecycleId, reason: lifecycle.type === 'task_complete' ? 'completed' : 'aborted', observedAt: timestamp(record.timestamp) };
        }
      }
      const callId = record.payload?.call_id || record.payload?.callId;
      if (isOuterBatchCall(record)) {
        if (callId) ignoredCalls.add(callId);
        if (ignoredCalls.size > MAX_SEEN) ignoredCalls.delete(ignoredCalls.values().next().value);
        return;
      }
      if (callId && ignoredCalls.has(callId)) return;
      const candidate = desktopInput ? null : normalizeCodexActivity(record);
      if (candidate) {
        const activity = activities.merge(candidate);
        const key = 'activity:' + hash(JSON.stringify(activity));
        if (seen.has(key)) return;
        remember(key);
        events.push({ seq: ++seq, id: 'ac_' + key.slice(-32), role: 'system', text: activity.summary,
          timestamp: candidate.timestamp || timestamp(record.timestamp), type: 'activity', sourceId: config.sourceId, activity });
        return;
      }
    }
    const message = desktopInput || normalize(record, config.provider);
    if (message) {
      const key = hash(JSON.stringify([config.sourceId, message.kind, message.nativeId, message.turnId,
        message.role, message.timestamp, message.text]));
      if (!isDuplicate(message, key)) events.push({
        seq: ++seq,
        id: `tr_${key.slice(0, 32)}`,
        role: message.role,
        text: message.text,
        timestamp: message.timestamp,
        type: 'message',
        sourceId: config.sourceId,
        ...(message.origin ? { origin: message.origin } : {})
      });
    }
    // A Claude record can contain prose and several tools/thinking blocks.
    // Message deduplication must not discard the record's additional activities.
    if (config.provider === 'claude') {
      for (const candidate of claudeActivities.normalize(record)) {
        const activity = activities.merge(candidate);
        const key = 'activity:' + hash(JSON.stringify(activity));
        if (seen.has(key)) continue;
        remember(key);
        events.push({ seq: ++seq, id: 'ac_' + key.slice(-32), role: 'system', text: activity.summary,
          timestamp: candidate.timestamp || timestamp(record.timestamp), type: 'activity', sourceId: config.sourceId, activity });
      }
    }
  }

  function consume(chunk, events, warn) {
    let start = 0;
    let end;
    while ((end = chunk.indexOf(10, start)) !== -1) {
      const part = chunk.subarray(start, end);
      if (droppingOversizeLine) {
        droppingOversizeLine = false;
        lineNumber += 1;
      } else {
        parseLine(pending.length ? Buffer.concat([pending, part]) : part, events, warn);
      }
      pending = EMPTY;
      start = end + 1;
    }
    const tail = chunk.subarray(start);
    if (!tail.length || droppingOversizeLine) return;
    if (pending.length + tail.length > MAX_LINE_BYTES) {
      pending = EMPTY;
      droppingOversizeLine = true;
      warn('LINE_TOO_LARGE');
    } else {
      pending = pending.length ? Buffer.concat([pending, tail]) : Buffer.from(tail);
    }
  }

  async function readFirstLine(handle, size) {
    const limit = Math.min(size, MAX_LINE_BYTES);
    let collected = EMPTY;
    for (let position = 0; position < limit;) {
      const chunk = Buffer.allocUnsafe(Math.min(65536, limit - position));
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, position);
      if (!bytesRead) break;
      const part = chunk.subarray(0, bytesRead);
      const newline = part.indexOf(10);
      if (newline !== -1) return Buffer.concat([collected, part.subarray(0, newline)]);
      collected = Buffer.concat([collected, part]);
      position += bytesRead;
    }
    return null;
  }

  // A continuation is used only once its whole header is on disk and names the
  // same thread, the base ordinal and the byte offset where that base ends.
  async function continuationHeader(handle, size) {
    const line = await readFirstLine(handle, size);
    if (!line) return null;
    let record;
    try { record = JSON.parse(decoder.decode(line)); } catch { throw fail('SEGMENT_HEADER_INVALID', 'A continuation segment header is unreadable.'); }
    const payload = record?.payload, base = payload?.history_base;
    const thread = config.expectedSession.id.toLowerCase();
    if (record?.type !== 'session_meta' || typeof payload?.id !== 'string' || payload.id.toLowerCase() !== thread ||
        !base || typeof base.thread_id !== 'string' || base.thread_id.toLowerCase() !== thread ||
        !Number.isSafeInteger(base.end_ordinal_exclusive) || base.end_ordinal_exclusive < 1 ||
        !Number.isSafeInteger(base.end_byte_offset) || base.end_byte_offset < 1 || record.ordinal !== base.end_ordinal_exclusive) {
      throw fail('SEGMENT_HEADER_INVALID', 'A continuation segment does not continue the selected session.');
    }
    const created = Date.parse(payload.timestamp ?? record.timestamp);
    return { ordinal: base.end_ordinal_exclusive, byteOffset: base.end_byte_offset, created: Number.isFinite(created) ? created : 0 };
  }

  async function ordinalAt(handle, position) {
    const bytes = Buffer.allocUnsafe(ORDINAL_PROBE_BYTES);
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, position);
    const head = bytes.subarray(0, bytesRead);
    const newline = head.indexOf(10);
    const text = head.subarray(0, newline === -1 ? head.length : newline).toString('latin1');
    // Codex writes the top-level ordinal before the payload object.
    const matched = /^\{[^{]*?"ordinal":(\d{1,15})[,}]/.exec(text);
    return matched ? Number(matched[1]) : null;
  }

  async function precededByNewline(handle, position) {
    const byte = Buffer.alloc(1);
    const { bytesRead } = await handle.read(byte, 0, 1, position - 1);
    return bytesRead === 1 && byte[0] === 10;
  }

  async function continuationFiles() {
    let listed;
    try { listed = await config.continuations(); } catch { throw fail('SEGMENT_DISCOVERY_FAILED', 'Continuation segments could not be listed.'); }
    if (!Array.isArray(listed) || listed.length > MAX_CONTINUATIONS) throw fail('SEGMENT_DISCOVERY_FAILED', 'Continuation segments could not be listed.');
    const name = new RegExp('^rollout-[^\\\\/]*-' + config.expectedSession.id + '_' + UUID_TEXT + '\\.jsonl$', 'i');
    const files = [];
    for (const file of listed) {
      if (typeof file !== 'string' || !path.isAbsolute(file)) throw fail('SEGMENT_DISCOVERY_FAILED', 'Continuation segments could not be listed.');
      const selected = getOptions({ root: config.rootPath, file, sourceId: config.sourceId, provider: config.provider });
      if (!name.test(path.basename(selected.filePath)) || samePath(selected.filePath, config.filePath)) {
        throw fail('SEGMENT_NAME_INVALID', 'A continuation segment does not belong to the selected session.');
      }
      if (!files.some(other => samePath(other, selected.filePath))) files.push(selected.filePath);
    }
    return files;
  }

  // Joins the selected file and its continuations into one logical stream:
  // each continuation replaces everything from its declared base offset on.
  async function composeView(handle, stat, opened) {
    let list = [{ handle, identity: identity(stat), size: Number(stat.size), ordinal: 0, start: 0, end: Number(stat.size) }];
    if (!config.continuations) return list;
    const segments = [];
    for (const file of await continuationFiles()) {
      const current = await checkedFile(file);
      opened.push(current.handle);
      const size = Number(current.stat.size);
      const header = await continuationHeader(current.handle, size);
      if (header) segments.push({ handle: current.handle, identity: identity(current.stat), size, file, ...header });
    }
    segments.sort((left, right) => left.created - right.created || left.ordinal - right.ordinal ||
      (left.file < right.file ? -1 : left.file > right.file ? 1 : 0));
    for (const segment of segments) {
      let index = -1;
      for (let at = list.length - 1; at >= 0; at--) if (list[at].ordinal < segment.ordinal) { index = at; break; }
      const base = list[index];
      if (!base || segment.byteOffset <= base.start || segment.byteOffset > base.end ||
          !(await precededByNewline(base.handle, segment.byteOffset)) ||
          (segment.byteOffset < base.size && await ordinalAt(base.handle, segment.byteOffset) !== segment.ordinal)) {
        throw fail('SEGMENT_BASE_MISMATCH', 'A continuation segment does not match the history it claims to continue.');
      }
      list = list.slice(0, index + 1);
      list[index] = { ...base, end: segment.byteOffset };
      list.push({ handle: segment.handle, identity: segment.identity, size: segment.size, ordinal: segment.ordinal, start: 0, end: segment.size });
    }
    return list;
  }

  function viewSize(list) { return list.reduce((total, piece) => total + piece.end - piece.start, 0); }

  // The file ranges behind logical bytes [0, limit). Only the last piece can
  // grow; equal ranges therefore mean the bytes already read are unchanged.
  function ranges(list, limit) {
    const result = [];
    let logical = 0;
    for (const piece of list) {
      if (logical >= limit) break;
      result.push([piece.identity, piece.start, Math.min(piece.end - piece.start, limit - logical)]);
      logical += piece.end - piece.start;
    }
    return JSON.stringify(result);
  }

  async function readView(list, buffer, length, position) {
    let logical = 0, filled = 0;
    for (const piece of list) {
      const span = piece.end - piece.start;
      if (filled < length && position + filled < logical + span) {
        const within = position + filled - logical;
        const wanted = Math.min(length - filled, span - within);
        const { bytesRead } = await piece.handle.read(buffer, filled, wanted, piece.start + within);
        filled += bytesRead;
        if (bytesRead < wanted) break;
      }
      logical += span;
      if (filled >= length) break;
    }
    return filled;
  }

  async function viewMatches(list, expected, position) {
    if (!expected.length) return true;
    const actual = Buffer.alloc(expected.length);
    return await readView(list, actual, actual.length, position) === expected.length && actual.equals(expected);
  }

  async function poll() {
    if (closed) throw fail('READER_CLOSED', 'The transcript reader is closed.');
    const { handle, stat } = await checkedFile();
    const opened = [];
    try {
      for (const evidence of requiredContinuity) await checkContinuity(handle, stat, evidence);
      const currentIdentity = identity(stat);
      const view = await composeView(handle, stat, opened);
      const size = viewSize(view);
      // Rebased: the selected file is unchanged, but a continuation now
      // replaces part of what was already read from it.
      const rebased = fileIdentity !== null && fileIdentity === currentIdentity && pieces !== null &&
        ranges(pieces, offset) !== ranges(view, offset);
      let reset = rebased || (fileIdentity !== null && (fileIdentity !== currentIdentity || size < offset));
      if (!reset && offset) {
        reset = !(await viewMatches(view, prefix, 0)) ||
          !(await viewMatches(view, checkpoint, offset - checkpoint.length));
      }
      if (reset) resetState();
      fileIdentity = currentIdentity;
      pieces = view.map(piece => ({ identity: piece.identity, start: piece.start, end: piece.end }));
      baseEvidence = null;
      if (view.length > 1) {
        const end = view[0].end;
        const head = Buffer.alloc(Math.min(CHECKPOINT_BYTES, end)), tail = Buffer.alloc(Math.min(CHECKPOINT_BYTES, end));
        if ((await handle.read(head, 0, head.length, 0)).bytesRead !== head.length ||
            (await handle.read(tail, 0, tail.length, end - tail.length)).bytesRead !== tail.length) throw fail('READ_FAILED', 'The transcript could not be read.');
        baseEvidence = { offset: end, prefix: head, checkpoint: tail };
      }
      const events = [];
      const warningCounts = new Map();
      const warn = code => {
        warningCounts.set(code, (warningCounts.get(code) || 0) + 1);
        if (code !== 'READ_LIMIT_REACHED') workspaceTracker.invalidate();
      };
      const length = Math.min(config.maxBytes, Math.max(0, size - offset));
      if (length) {
        const buffer = Buffer.allocUnsafe(length);
        const bytesRead = await readView(view, buffer, length, offset);
        const chunk = buffer.subarray(0, bytesRead);
        // The bytes count as read only after they were parsed: a chunk whose
        // validation fails (for example the session identity on its first
        // line) is read again, and refused again, by the next poll.
        consume(chunk, events, warn);
        if (prefix.length < CHECKPOINT_BYTES) {
          prefix = Buffer.concat([prefix, chunk.subarray(0, CHECKPOINT_BYTES - prefix.length)]);
        }
        checkpoint = Buffer.from(Buffer.concat([checkpoint, chunk]).subarray(-CHECKPOINT_BYTES));
        offset += bytesRead;
      }
      if (size > offset) warn('READ_LIMIT_REACHED');
      return {
        events,
        cursor: offset,
        reset,
        ...(rebased ? { rebased: true } : {}),
        warnings: Array.from(warningCounts, ([code, count]) => ({ code, count }))
      };
    } catch (error) {
      if (error instanceof TranscriptReaderError) throw error;
      throw fail('READ_FAILED', 'The transcript could not be read.', error);
    } finally {
      await handle.close();
      for (const other of opened) await other.close().catch(() => {});
    }
  }

  // Evidence always describes the selected file itself. Once reading passed
  // into a continuation, that is the selected file up to its declared end.
  function continuity() {
    if (baseEvidence && offset > baseEvidence.offset) {
      return { fileName: path.basename(config.filePath), identity: fileIdentity, offset: baseEvidence.offset,
        prefixLength: baseEvidence.prefix.length, prefixHash: hash(baseEvidence.prefix),
        checkpointLength: baseEvidence.checkpoint.length, checkpointHash: hash(baseEvidence.checkpoint) };
    }
    return { fileName: path.basename(config.filePath), identity: fileIdentity, offset,
      prefixLength: prefix.length, prefixHash: hash(prefix), checkpointLength: checkpoint.length, checkpointHash: hash(checkpoint) };
  }

  async function checkContinuity(handle, stat, evidence) {
    if (!evidence || evidence.fileName !== path.basename(config.filePath) ||
        !/^\d+:\d+:\d+$/.test(evidence.identity || '') || !Number.isSafeInteger(evidence.offset) || evidence.offset < 0 ||
        evidence.prefixLength !== Math.min(CHECKPOINT_BYTES, evidence.offset) || evidence.checkpointLength !== Math.min(CHECKPOINT_BYTES, evidence.offset) ||
        !/^[a-f0-9]{64}$/.test(evidence.prefixHash || '') || !/^[a-f0-9]{64}$/.test(evidence.checkpointHash || '') ||
        identity(stat) !== evidence.identity || Number(stat.size) < evidence.offset) throw fail('CHECKPOINT_MISMATCH', 'The selected transcript no longer matches its fixed identity.');
    for (const [length, position, expected] of [[evidence.prefixLength, 0, evidence.prefixHash],
      [evidence.checkpointLength, evidence.offset - evidence.checkpointLength, evidence.checkpointHash]]) {
      const bytes = Buffer.alloc(length), read = await handle.read(bytes, 0, length, position);
      if (read.bytesRead !== length || hash(bytes) !== expected) throw fail('CHECKPOINT_MISMATCH', 'The selected transcript no longer matches its saved checkpoints.');
    }
  }

  async function relocateFile(file, evidence, commit) {
    if (closed) throw fail('READER_CLOSED', 'The transcript reader is closed.');
    if (config.provider !== 'claude' || !evidence || !/^[0-9a-f-]{36}\.jsonl$/i.test(evidence.fileName || '') ||
        typeof evidence.identity !== 'string' || !/^\d+:\d+:\d+$/.test(evidence.identity) ||
        !Number.isSafeInteger(evidence.offset) || evidence.offset < 0 ||
        evidence.prefixLength !== Math.min(CHECKPOINT_BYTES, evidence.offset) || evidence.checkpointLength !== Math.min(CHECKPOINT_BYTES, evidence.offset) ||
        !/^[a-f0-9]{64}$/.test(evidence.prefixHash || '') || !/^[a-f0-9]{64}$/.test(evidence.checkpointHash || '')) {
      throw fail('RELOCATION_UNSUPPORTED', 'Only a recorded Claude file identity and read checkpoint may relocate.');
    }
    const selected = getOptions({ root: config.rootPath, file, sourceId: config.sourceId, provider: config.provider, maxBytes: config.maxBytes });
    if (path.basename(selected.filePath).toLowerCase() !== evidence.fileName.toLowerCase() ||
        path.basename(config.filePath).toLowerCase() !== evidence.fileName.toLowerCase()) throw fail('RELOCATION_SESSION_MISMATCH', 'A relocation must retain the exact session UUID.');
    const previous = config.filePath;
    let handle, success = false;
    try {
      config.filePath = selected.filePath;
      const opened = await checkedFile(); handle = opened.handle;
      if (identity(opened.stat) !== evidence.identity || Number(opened.stat.size) < evidence.offset) throw fail('RELOCATION_IDENTITY_MISMATCH', 'The relocated transcript must retain its original file identity.');
      for (const [length, offset, expected] of [[evidence.prefixLength, 0, evidence.prefixHash],
        [evidence.checkpointLength, evidence.offset - evidence.checkpointLength, evidence.checkpointHash]]) {
        const bytes = Buffer.alloc(length);
        const read = await handle.read(bytes, 0, length, offset);
        if (read.bytesRead !== length || hash(bytes) !== expected) throw fail('RELOCATION_IDENTITY_MISMATCH', 'The relocated transcript must retain its read checkpoints.');
      }
      success = true;
      return { relocated: commit, verified: true, cursor: evidence.offset };
    } finally {
      if (!success || !commit) config.filePath = previous;
      await handle?.close();
    }
  }

  return Object.freeze({
    execution() { return { ...execution }; },
    readNew() {
      if (closed) return Promise.reject(fail('READER_CLOSED', 'The transcript reader is closed.'));
      const operation = queue.then(poll);
      queue = operation.catch(() => {});
      return operation;
    },
    completion() { return completion ? { ...completion } : null; },
    questions() { return questionTracker.snapshot(); },
    questionResolutions() { return questionTracker.resolutions?.() || []; },
    questionSequence() { return questionTracker.sequence?.() || 0; },
    permissionSnapshot() { return permissionTracker.snapshot(); },
    creationSnapshot() { return creationTracker.snapshot(); },
    queueEvidence() { return queueTracker.snapshot(); },
    contextSnapshot() { return contextTracker.snapshot(); },
    workspaceSnapshot() { return { ...workspaceTracker.snapshot(), file: config.filePath, complete: !pending.length && !droppingOversizeLine }; },
    segmentCount() { return pieces ? pieces.length : 1; },
    continuity() { return queue.then(() => continuity()); },
    verifyContinuity(evidence) {
      const operation = queue.then(async () => {
        if (closed) throw fail('READER_CLOSED', 'The transcript reader is closed.');
        const { handle, stat } = await checkedFile();
        try {
          await checkContinuity(handle, stat, evidence);
          if (!requiredContinuity.some(value => JSON.stringify(value) === JSON.stringify(evidence))) {
            if (requiredContinuity.length >= 4) throw fail('CHECKPOINT_MISMATCH', 'Too many unrelated transcript checkpoints.');
            requiredContinuity.push({ ...evidence });
          }
          return { verified: true };
        }
        finally { await handle.close(); }
      });
      queue = operation.catch(() => {}); return operation;
    },
    verifyRelocation(file, evidence) {
      const operation = queue.then(() => relocateFile(file, evidence, false));
      queue = operation.catch(() => {});
      return operation;
    },
    relocate(file) {
      const operation = queue.then(() => relocateFile(file, continuity(), true));
      queue = operation.catch(() => {});
      return operation;
    },
    async close() {
      closed = true;
      await queue;
      pending = EMPTY;
      prefix = EMPTY;
      checkpoint = EMPTY;
      seen.clear();
      mirrors.clear();
      activities.clear();
      claudeActivities.clear();
      ignoredCalls.clear();
    }
  });
}

module.exports = Object.freeze({ createTranscriptReader, TranscriptReaderError });
