'use strict';

const { readHistoryEvents, appendHistory, resetHistory } = require('./history-pagination.cjs');
const { publicConversationId } = require('./conversation-identity.cjs');

const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const { BridgeError } = require('./errors.cjs');
const { readPrivateJsonSnapshot, assertPrivateDirectory } = require('./private-config.cjs');
const { sameRegisteredWorktreeFamily } = require('./codex-workspace.cjs');
const { validHistoryCursor } = require('./codex-catalog-query.cjs');
const { createTranscriptReader } = require('./transcripts.cjs');
const { CodexHistoryView } = require('./codex-history-view.cjs');
const { createCodexDesktopClient } = require('./codex-desktop-client.cjs');
const { createCodexOperationStore } = require('./codex-operation-store.cjs');
const { questionRequestId, validateAnswers, canonicalAnswersHash } = require('./codex-questions.cjs');
const { groupDesktopQuestions, questionProofParts, resolvedQuestionParts } = require('./codex-question-groups.cjs');
const { normalizeCodexUserText } = require('./codex-display.cjs');
const { normalizeCodexUsage } = require('./codex-usage.cjs');
const { readCreationPermission, unknownCreationPermission } = require('./codex-create-permission.cjs');
const { createPumpScheduler } = require('./pump-scheduler.cjs');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PIPE = /^\\\\\.\\pipe\\codex-app-tools-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CONFIRM_MS = 60000;
const HASH = value => crypto.createHash('sha256').update(value).digest('hex');
const samePath = (a, b) => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
const { isClaudeInstallationPath: protectedPath } = require('./claude-profile.cjs');
const object = value => value && typeof value === 'object' && !Array.isArray(value);
function fail(code, message = 'Codex 会话状态无法安全核对。', status = 409, uncertain = false) {
  const error = new BridgeError(code, message, status); error.uncertain = uncertain; return error;
}
function codeOf(error, fallback) { return typeof error?.code === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(error.code) ? error.code : fallback; }
function notSubmitted(action, cause) {
  const labels = {
    send: ['CODEX_SEND_NOT_SUBMITTED', '本条尚未发送，草稿已保留。请重新同步会话后再发送。'],
    stop: ['CODEX_STOP_NOT_SUBMITTED', '本次停止尚未执行。请重新同步并核对当前回合。'],
    answer: ['QUESTION_NOT_SUBMITTED', '回答尚未提交，输入已保留。请重新同步问题后再提交。']
  };
  const [code, message] = labels[action];
  const error = fail(codeOf(cause, code), message,
    cause instanceof BridgeError ? cause.status : 409);
  error.submitted = false;
  return error;
}
function fields(value, allowed, code = 'INVALID_CODEX_CONFIG') {
  if (!object(value) || Object.keys(value).some(key => !allowed.includes(key))) throw fail(code, '字段无效。', 400);
}
function id(value) {
  if (typeof value !== 'string' || !UUID.test(value)) throw fail('INVALID_THREAD_ID', '必须明确指定本地 Codex 会话。', 400);
  return value.toLowerCase();
}
function localPath(value) {
  if (typeof value !== 'string' || !path.isAbsolute(value) || value.startsWith('\\\\') || value.includes('\0') ||
      value.split(/[\\/]/).some(part => part === '..') || protectedPath(value)) {
    throw fail('PROTECTED_CODEX_PATH', '只接受明确的本地 Codex 路径。', 403);
  }
  return path.resolve(value);
}
function label(value, fallback, maximum = 160) {
  return typeof value === 'string' && value.trim() ? value.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').slice(0, maximum).trim() : fallback;
}
function validateText(value, maximum = 4000) {
  if (typeof value !== 'string' || !value.trim() || value.length > maximum || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/.test(value)) {
    throw fail('INVALID_TEXT', '请输入不超过 ' + maximum + ' 字符的普通文字，可包含换行。', 400);
  }
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const next = value.charCodeAt(++i);
      if (!(next >= 0xdc00 && next <= 0xdfff)) throw fail('INVALID_TEXT', '输入包含不完整字符。', 400);
    } else if (c >= 0xdc00 && c <= 0xdfff) throw fail('INVALID_TEXT', '输入包含不完整字符。', 400);
  }
  return value;
}

function validateCodexDesktopConfig(value) {
  fields(value, ['version', 'enabled', 'callerThreadId', 'pipePath', 'transcriptRoot', 'pythonPath', 'binding', 'unlockedThreadIds', 'preferredThreadId']);
  if (value.version !== 1 || typeof value.enabled !== 'boolean') throw fail('INVALID_CODEX_CONFIG', 'Codex 配置版本无效。', 400);
  if (!value.enabled) return null;
  const callerThreadId = id(value.callerThreadId);
  const unlockedThreadIds = value.unlockedThreadIds ?? [];
  if (!Array.isArray(unlockedThreadIds) || unlockedThreadIds.length > 16 || unlockedThreadIds.some(value => typeof value !== 'string' || !UUID.test(value)) ||
      new Set(unlockedThreadIds.map(value => value.toLowerCase())).size !== unlockedThreadIds.length) throw fail('INVALID_CODEX_CONFIG', '解锁会话列表无效。', 400);
  const preferredThreadId = value.preferredThreadId === undefined || value.preferredThreadId === null ? null : id(value.preferredThreadId);
  if (typeof value.pipePath !== 'string' || !PIPE.test(value.pipePath)) throw fail('INVALID_PIPE_PATH', 'Codex 应用管道无效。', 400);
  const transcriptRoot = localPath(value.transcriptRoot);
  if (path.basename(transcriptRoot).toLowerCase() !== 'sessions' || path.basename(path.dirname(transcriptRoot)).toLowerCase() !== '.codex') {
    throw fail('INVALID_TRANSCRIPT_ROOT', '只能选择明确的 Codex sessions 目录。', 403);
  }
  const pythonPath = localPath(value.pythonPath);
  fields(value.binding, ['pid', 'executable', 'createdAt', 'appToolsPipePath']);
  const executable = localPath(value.binding.executable);
  const exeName = path.basename(executable).toLowerCase();
  const exeParts = executable.split(/[\\/]/);
  const codexExecutable = (exeName === 'codex.exe' && exeParts.some(part => /^codex$/i.test(part))) ||
    (exeName === 'chatgpt.exe' && exeParts.some(part => /^windowsapps$/i.test(part)) &&
      exeParts.some(part => /^OpenAI\.Codex_[A-Za-z0-9._-]+$/i.test(part)));
  if (!codexExecutable ||
      !Number.isSafeInteger(value.binding.pid) || value.binding.pid < 1 || value.binding.pid > 0xffffffff ||
      typeof value.binding.createdAt !== 'string' || !/^[1-9]\d{0,19}$/.test(value.binding.createdAt) ||
      value.binding.appToolsPipePath !== value.pipePath) throw fail('INVALID_CODEX_BINDING', 'Codex 进程绑定无效。', 403);
  return Object.freeze({ version: 1, enabled: true, callerThreadId, pipePath: value.pipePath, transcriptRoot, pythonPath,
    unlockedThreadIds: Object.freeze(unlockedThreadIds.map(value => value.toLowerCase())), preferredThreadId,
    binding: Object.freeze({ pid: value.binding.pid, executable, createdAt: value.binding.createdAt, appToolsPipePath: value.pipePath }) });
}

async function loadCodexDesktopConfig(projectRoot) {
  const snapshot = await readPrivateJsonSnapshot(projectRoot, 'codex-desktop.json', { optional: true });
  return snapshot ? validateCodexDesktopConfig(snapshot.value) : null;
}

async function plainDirectory(directory) {
  const resolved = localPath(directory);
  const parsed = path.parse(resolved);
  let current = parsed.root;
  for (const segment of resolved.slice(parsed.root.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, segment);
    const metadata = await fs.lstat(current);
    if (!metadata.isDirectory() || metadata.isSymbolicLink()) throw fail('CODEX_DIRECTORY_LINK', 'Codex 来源目录不能包含链接。', 403);
  }
  if (!samePath(await fs.realpath(resolved), resolved)) throw fail('CODEX_DIRECTORY_LINK', 'Codex 来源目录不能通过别名跳转。', 403);
  return resolved;
}

// Current desktop builds keep writing a long or edited thread into further
// files, rollout-<time>-<thread>_<segment>.jsonl. They are returned separately;
// the reader joins them only through the history_base each one declares.
const CONTINUATION_NAME = /_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.jsonl$/;
const SEGMENT_SCAN_MS = 2000;

async function findTranscript(root, threadId) {
  return (await findTranscriptSegments(root, threadId)).file;
}

async function findTranscriptSegments(root, threadId) {
  await plainDirectory(root);
  const pending = [{ directory: root, depth: 0 }];
  const matches = [], continuations = [];
  let inspected = 0;
  while (pending.length) {
    const { directory, depth } = pending.shift();
    await plainDirectory(directory);
    const entries = await fs.readdir(directory, { withFileTypes: true });
    inspected += entries.length;
    if (inspected > 30000 || pending.length > 1500) throw fail('TRANSCRIPT_DISCOVERY_LIMIT', '会话目录超出有限查找范围，未自动选择文件。');
    for (const entry of entries) {
      const name = entry.name.toLowerCase();
      const selected = name === threadId + '.jsonl' || name.endsWith('-' + threadId + '.jsonl');
      const continuation = !selected && name.startsWith('rollout-') && CONTINUATION_NAME.test(name) &&
        name.slice(0, -CONTINUATION_NAME.exec(name)[0].length).endsWith('-' + threadId);
      if (entry.isSymbolicLink()) {
        if (selected || continuation) throw fail('TRANSCRIPT_LINK_FORBIDDEN', '所选会话文件不能是链接。', 403);
        continue;
      }
      const full = path.join(directory, entry.name);
      if (entry.isDirectory() && depth < 4) pending.push({ directory: full, depth: depth + 1 });
      if (!selected && !continuation) continue;
      const metadata = await fs.lstat(full, { bigint: true });
      if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.nlink !== 1n || !samePath(await fs.realpath(full), full)) {
        throw fail('TRANSCRIPT_LINK_FORBIDDEN', '所选会话文件必须是普通单一文件。', 403);
      }
      if (continuation) { continuations.push(full); continue; }
      matches.push(full);
      if (matches.length > 1) throw fail('AMBIGUOUS_TRANSCRIPT', '发现同编号的多个文件，需要明确核对，未选择最新文件。');
    }
  }
  // A continuation without its first file is never read on its own.
  return { file: matches[0] || null, continuations: matches.length ? continuations.sort() : [] };
}

class CodexDesktopSession extends EventEmitter {
  constructor(manager, entry) {
    super(); this.manager = manager; this.threadId = entry.id; this.id = 'codex-' + entry.id;
    this.entry = { ...entry }; this.protected = manager.isThreadProtected(entry.id);
    this.reader = null; resetHistory(this); this.cursor = 0; this.executionStatus = 'unknown';
    this.execution = { status: 'unknown', turnId: null, lastCompletedTurnId: null, observedAt: null };
    this.caughtUp = false; this.errorCode = null; this.controlFault = null; this.closed = false;
    this.pending = null; this.lastAction = null; this.unknown = false; this.operationLoaded = false;
    this.readChain = Promise.resolve(); this.timer = null; this.lastSearch = -Infinity; this.lastStateSignature = null;
    this.nativeQuestions = new Map();
    this.lastQuestionStatusAt = -Infinity; this.lastQuestionStatusRequestId = null;
    // Stat-only freshness probe of the bound rollout files; see pump-scheduler.cjs.
    this.transcriptFile = null; this.segmentFiles = []; this.segmentScan = { at: -Infinity, force: false };
    this.scheduler = createPumpScheduler({ pump: () => this.pump(), closed: () => this.closed || manager.closed,
      paths: () => [this.transcriptFile, ...this.segmentFiles], catchingUp: () => Boolean(this.reader) && !this.caughtUp && !this.errorCode,
      ...(manager.changeProbeMs === undefined ? {} : { changeProbeMs: manager.changeProbeMs }) });
  }
  stateName() {
    if (this.controlFault || this.errorCode || this.closed || !this.manager.available) return 'error';
    if (this.unknown) return 'unknown';
    return this.pending ? 'pending' : 'ready';
  }
  workspaceReady() {
    if (!this.entry.transcriptBinding) return true;
    const observed = this.reader?.workspaceSnapshot();
    return observed?.valid === true && observed.complete === true && typeof observed.latestCwd === 'string' && samePath(observed.latestCwd, this.entry.cwd);
  }
  info() {
    const healthy = !this.closed && !this.errorCode && !this.protected && this.manager.available &&
      typeof this.manager.coordinationAvailable === 'boolean' && this.manager.supportsSend &&
      Boolean(this.reader) && this.caughtUp && this.workspaceReady() && ['idle', 'busy'].includes(this.executionStatus);
    const state = this.stateName(); const ready = healthy && state === 'ready';
    const steer = ready && this.executionStatus === 'busy' && Boolean(this.execution.turnId);
    return { id: this.id, threadId: this.threadId, conversationId: publicConversationId(this.threadId), label: this.entry.title, provider: 'codex', kind: 'real', status: this.errorCode ? 'error' : 'read-only',
      source: 'codex-desktop-ipc', protected: this.protected, executionStatus: this.executionStatus,
      ...(this.manager.desktopRunning === false ? { desktop: { running: false } } : {}),
      sourceStatus: this.errorCode ? 'error' : this.reader ? 'ready' : 'pending', errorCode: this.errorCode,
      capabilities: { read: !this.closed && !this.errorCode, write: ready && (this.executionStatus === 'idle' || steer), steer,
        stop: ready && this.executionStatus === 'busy' && Boolean(this.execution.turnId) && this.manager.canTargetThread(),
        answer: ready && this.manager.canTargetThread(),
        connect: false, renew: false, disconnect: false, screen: false,
        acknowledge: healthy && ['ready', 'unknown'].includes(state) },
      control: { kind: 'codex-desktop', mode: 'direct', available: healthy, state,
        permission: this.reader?.permissionSnapshot?.() || null,
        ...(this.controlFault ? { errorCode: this.controlFault } : {}),
        ...(!this.workspaceReady() ? { errorCode: 'CODEX_WORKSPACE_UNVERIFIED' } : {}),
        ...(this.pending ? { pending: { requestId: this.pending.requestId, action: this.pending.action, state: this.pending.state, since: this.pending.since } } : {}),
        ...(this.lastAction ? { lastAction: { ...this.lastAction } } : {}) } };
  }
  emitState() {
    const info = this.info(); this.lastStateSignature = JSON.stringify(info);
    this.emit('state', { status: info.status, threadId: this.threadId, sourceId: this.id, executionStatus: info.executionStatus,
      sourceStatus: info.sourceStatus, capabilities: info.capabilities, control: info.control, code: info.errorCode,
      ...(info.desktop ? { desktop: { ...info.desktop } } : {}) });
  }
  readEvents(after = 0, paging) {
    const info = this.info();
    return { ...readHistoryEvents(this.history, after, paging, this.historyDropped), cursor: this.cursor, status: info.status, threadId: this.threadId,
      executionStatus: info.executionStatus, sourceStatus: info.sourceStatus, capabilities: info.capabilities, control: info.control, errorCode: info.errorCode };
  }
  async initialize({ skipInitialPump = false } = {}) {
    if (!skipInitialPump) await this.pump();
    if (this.entry.cwd && !this.protected) {
      try { await this.manager.restoreOperation(this); } catch { this.controlFault = 'OPERATION_STATE_UNAVAILABLE'; }
    }
    this.operationLoaded = true;
    if (!this.closed) this.timer = this.scheduler.start();
    return this.info();
  }
  async bindReader(force = false) {
    if (this.reader || this.closed || this.errorCode) return;
    if (!force && this.manager.now() - this.lastSearch < 5000) return;
    this.lastSearch = this.manager.now();
    if (!this.entry.cwd) {
      const catalog = await this.manager.catalog(); if (!catalog.available) return;
      const entry = this.manager.entries.get(this.threadId); if (!entry) return;
      this.entry = { ...entry }; await this.manager.ensureSelection(this.entry);
    }
    const { file, continuations } = await findTranscriptSegments(this.manager.config.transcriptRoot, this.threadId);
    if (!file || this.closed || this.manager.closed) return;
    const binding = this.entry.transcriptBinding;
    if (binding && !samePath(binding.file, file)) throw fail('CHECKPOINT_MISMATCH', '原会话日志位置已变化，未读取其他文件。');
    this.segmentFiles = continuations; this.segmentScan = { at: this.manager.now(), force: false };
    this.reader = createTranscriptReader({ root: this.manager.config.transcriptRoot, file, provider: 'codex', sourceId: this.id,
      expectedSession: { id: this.threadId, cwd: binding?.cwd || this.entry.cwd }, delegationSourceThreadId: this.manager.config.callerThreadId,
      continuations: () => this.continuationFiles() });
    this.transcriptFile = file;
    if (binding) await this.reader.verifyContinuity(binding);
  }
  // Rescanned at most every two seconds, and before every control step.
  async continuationFiles() {
    if (!this.segmentScan.force && this.manager.now() - this.segmentScan.at < SEGMENT_SCAN_MS) return this.segmentFiles;
    const { file, continuations } = await findTranscriptSegments(this.manager.config.transcriptRoot, this.threadId);
    if (!file || !samePath(file, this.transcriptFile)) throw fail('CHECKPOINT_MISMATCH', '原会话日志位置已变化，未读取其他文件。');
    this.segmentFiles = continuations; this.segmentScan = { at: this.manager.now(), force: false };
    return continuations;
  }
  // The desktop continued this thread in a new segment that replaces records
  // already shown (an edited message). Clients reload the whole history; an
  // unconfirmed send cannot be matched against replayed text, so it is
  // reported as unknown instead of being confirmed by an older message.
  async rebase() {
    resetHistory(this);
    if (this.pending && this.pending.state === 'queued') await this.markUnknown(this.pending, 'TRANSCRIPT_REBASED');
    this.emit('reset', { code: 'TRANSCRIPT_REBASED', threadId: this.threadId });
  }
  matchesOperation(value) {
    return value && value.bindingId === this.manager.bindingId && value.threadId === this.threadId && this.entry.cwd && samePath(value.cwd, this.entry.cwd);
  }
  applyStoredOperation(value) {
    if (!this.matchesOperation(value)) { this.controlFault = 'OPERATION_BINDING_CHANGED'; return; }
    if (value.pending) {
      if (this.pending?.requestId !== value.pending.requestId) this.pending = this.manager.pendingRecord(value, this.threadId);
      if (value.unknown) { this.pending.state = 'unknown'; this.pending.code = value.pending.code; }
      this.unknown = value.unknown;
      this.lastAction = value.unknown && this.pending.code === 'WORKSPACE_CHANGED' ? this.actionView(this.pending)
        : value.lastAction ? { ...value.lastAction } : this.actionView(this.pending);
    } else {
      if (this.pending && value.lastAction?.requestId === this.pending.requestId) {
        this.pending.state = value.lastAction.action === 'acknowledge' ? 'unknown' : value.lastAction.state;
        this.pending.code = value.lastAction.code;
      }
      this.pending = null; this.unknown = false;
      this.lastAction = value.lastAction ? { ...value.lastAction } : this.lastAction;
    }
    if (['OPERATION_STATE_UNAVAILABLE', 'OPERATION_STATE_MISSING'].includes(this.controlFault)) this.controlFault = null;
  }
  async observeOperation() {
    try {
      const { value } = await this.manager.operationStore.read(this.threadId);
      if (!value) { this.controlFault = 'OPERATION_STATE_MISSING'; return; }
      this.applyStoredOperation(value);
    } catch { this.controlFault = 'OPERATION_STATE_UNAVAILABLE'; }
  }
  async assertOperation(pendingId) {
    let value;
    try { value = (await this.manager.operationStore.read(this.threadId)).value; }
    catch { this.controlFault = 'OPERATION_STATE_UNAVAILABLE'; throw fail('OPERATION_STATE_UNAVAILABLE'); }
    if (!this.matchesOperation(value)) { this.controlFault = 'OPERATION_BINDING_CHANGED'; throw fail('OPERATION_BINDING_CHANGED'); }
    this.applyStoredOperation(value);
    if (pendingId && (value.pending?.requestId !== pendingId || value.unknown)) throw fail('CONTROL_RECONNECT_REQUIRED', '请求状态已变化，未继续输入。');
    return value;
  }
  pump({ drain = false } = {}) {
    const run = this.readChain.then(async () => {
      if (this.closed || this.errorCode) return;
      try {
        if (this.operationLoaded && this.entry.cwd && !this.protected) await this.observeOperation();
        await this.bindReader(drain); if (!this.reader || this.closed) return;
        if (drain) this.segmentScan.force = true;
        for (let attempt = 0; attempt < (drain ? 64 : 1); attempt++) {
          const result = await this.reader.readNew(); if (this.closed) return;
          if (result.reset && !result.rebased) throw fail('READ_SOURCE_REPLACED', '所选会话文件已替换，已停止读取。');
          if (result.reset) await this.rebase();
          this.caughtUp = !result.warnings.some(warning => warning.code === 'READ_LIMIT_REACHED');
          this.execution = this.reader.execution(); this.executionStatus = this.execution.status;
          for (const event of result.events) {
            const exposed = { ...event, threadId: this.threadId };
            appendHistory(this, exposed); this.cursor = event.seq; this.emit('transcript', exposed);
            if (this.pending?.state === 'queued' && this.confirmsMessage(this.pending) && event.seq > this.pending.baselineSeq &&
                event.type === 'message' && event.role === 'user' && HASH(event.text) === (this.pending.confirmationTextHash || this.pending.textHash)) {
              const record = this.pending;
              try { await this.confirm(record, record.action === 'answer' ? 'CODEX_QUESTION_ANSWERED' : 'DESKTOP_MESSAGE_CONFIRMED'); }
              catch (error) { await this.markUnknown(record, codeOf(error, 'OPERATION_CONFIRM_FAILED')); }
            }
          }
          if (this.caughtUp) break;
        }
        if (this.caughtUp) await this.reconcileQuestionAnswer();
        if (this.caughtUp) await this.reconcileLateSend();
        if (this.pending?.state === 'queued' && (this.pending.action !== 'send' || this.pending.code === 'DESKTOP_MESSAGE_QUEUED') &&
            this.manager.now() - (this.pending.answerAcceptedAt ?? this.pending.since) >= CONFIRM_MS) await this.markUnknown(this.pending, 'CONFIRMATION_TIMEOUT');
      } catch (error) { this.errorCode = codeOf(error, 'READ_SOURCE_UNAVAILABLE'); this.caughtUp = false; this.executionStatus = 'unknown'; }
      finally { if (this.lastStateSignature !== JSON.stringify(this.info())) this.emitState(); }
    });
    this.readChain = run.catch(() => {}); return run;
  }
  requireOpen() {
    this.manager.requireOpen();
    if (this.closed || this.errorCode) throw fail(this.errorCode || 'CONTROL_CLOSED', '该会话当前不能控制。');
    if (this.protected) throw fail('PROTECTED_CALLER_THREAD', '当前开发聊天受保护，只允许阅读。', 403);
  }
  async prepare(expectedStatus = null) {
    this.requireOpen();
    if (!this.manager.available || !this.manager.supportsSend) throw fail('CODEX_DESKTOP_UNAVAILABLE');
    const useAppTools = this.manager.coordinationAvailable === false;
    if (!useAppTools) {
      const current = await this.manager.confirmSelectedThread(this.threadId, this.entry.cwd); this.requireOpen();
      if (!current || !this.entry.cwd || !samePath(current.cwd, this.entry.cwd)) throw fail('CODEX_THREAD_IDENTITY_CHANGED');
    }
    await this.pump({ drain: true }); this.requireOpen();
    if (!this.reader || !this.caughtUp) throw fail('TRANSCRIPT_NOT_CAUGHT_UP', '原会话日志尚未完整同步。');
    if (!this.workspaceReady()) throw fail('CODEX_WORKSPACE_UNVERIFIED', '当前工作目录与原会话最新上下文尚未一致，请重新选择对话后核对。');
    if (this.entry.transcriptBinding) {
      try { await plainDirectory(this.entry.cwd); }
      catch { throw fail('CODEX_WORKSPACE_UNAVAILABLE', '当前工作目录暂不可安全输入，历史记录仍可查看。'); }
    }
    const sending = expectedStatus === 'send';
    const matches = () => expectedStatus === null ? ['idle', 'busy'].includes(this.executionStatus) : sending ?
      this.executionStatus === 'idle' || (this.executionStatus === 'busy' && Boolean(this.execution.turnId)) : this.executionStatus === expectedStatus;
    if (!matches()) throw fail(expectedStatus === 'idle' ? 'CODEX_NOT_IDLE' : expectedStatus === 'busy' ? 'CODEX_NOT_BUSY' : 'CODEX_STATE_UNKNOWN');
    const preparedStatus = this.executionStatus, preparedTurnId = this.execution.turnId;
    const verifyOwner = expectedStatus === 'busy' || (sending && preparedStatus === 'busy');
    if (useAppTools) {
      await this.manager.verifyDesktopTurn(this.threadId, this.entry.cwd, preparedStatus === 'busy' ? preparedTurnId : null);
    } else {
      await this.manager.verify(verifyOwner ? 'probe' : 'identify', verifyOwner ? this.threadId : undefined);
    }
    this.requireOpen(); await this.pump({ drain: true }); this.requireOpen();
    if (!this.caughtUp || !this.workspaceReady() || !matches() || (sending && (this.executionStatus !== preparedStatus ||
        (preparedStatus === 'busy' && this.execution.turnId !== preparedTurnId)))) throw fail('CODEX_STATE_CHANGED');
  }
  actionView(record) { return { requestId: record.requestId, action: record.action, state: record.state, code: record.code }; }
  confirmsMessage(record) {
    return record.action === 'send';
  }
  pendingSummary(record, state = 'pending', code = 'REQUEST_RESERVED') {
    return { requestId: record.requestId, action: record.action, state, code, textHash: record.textHash, extraHash: record.extraHash,
      bindingHash: record.bindingHash, baselineSeq: record.baselineSeq ?? this.cursor, expectedTurnId: record.expectedTurnId || null, since: record.since,
      ...(record.questionRequestId ? { questionRequestId: record.questionRequestId } : {}),
      ...Object.fromEntries(['answerProofHash', 'baselineQuestionSeq', 'questionSourceItemId', 'clientMessageId', 'questionKind', 'questionFollowupHash', 'questionProofParts', 'answerAcceptedAt']
        .filter(key => record[key] !== undefined).map(key => [key, record[key]])) };
  }
  async persistPending(record) {
    await this.manager.operationStore.transaction(this.threadId, async value => {
      this.requireOpen(); if (!this.matchesOperation(value)) throw fail('OPERATION_BINDING_CHANGED');
      if (value.pending || value.unknown) throw fail('CONTROL_RECONNECT_REQUIRED', '上一项请求尚未确认。');
      await this.manager.assertNotCancelled(record);
      this.requireOpen();
      return { ...value, pending: this.pendingSummary(record, 'pending', record.action === 'answer' ? 'QUESTION_DISPATCH_RESERVED' : 'REQUEST_RESERVED'),
        unknown: false, lastAction: null, updatedAt: this.manager.now() };
    });
  }
  async persistSendDispatch(record) {
    const baselineSeq = this.cursor;
    await this.manager.operationStore.transaction(this.threadId, async value => {
      this.requireOpen();
      if (!this.matchesOperation(value) || value.unknown || value.pending?.requestId !== record.requestId ||
          value.pending.action !== 'send' || value.pending.textHash !== record.textHash || value.pending.bindingHash !== record.bindingHash) throw fail('CONTROL_PENDING_CHANGED');
      await this.manager.assertNotCancelled(record); this.requireOpen();
      return { ...value, pending: { ...value.pending, baselineSeq, expectedTurnId: record.expectedTurnId,
        code: 'DESKTOP_INPUT_PREPARED' }, updatedAt: this.manager.now() };
    });
    record.baselineSeq = baselineSeq;
    if (this.pending?.requestId === record.requestId) this.pending.baselineSeq = baselineSeq;
  }
  async persistQueued(record) {
    const saved = await this.manager.operationStore.transaction(this.threadId, async value => {
      this.requireOpen(); if (!this.matchesOperation(value)) throw fail('OPERATION_BINDING_CHANGED');
      if (!value.pending && value.lastAction?.requestId === record.requestId && value.lastAction.action === record.action && value.lastAction.state === 'confirmed') return undefined;
      if (value.unknown || value.pending?.requestId !== record.requestId || value.pending.action !== record.action ||
          value.pending.textHash !== record.textHash || value.pending.extraHash !== record.extraHash || value.pending.bindingHash !== record.bindingHash ||
          value.pending.baselineSeq !== record.baselineSeq || value.pending.expectedTurnId !== record.expectedTurnId) throw fail('CONTROL_PENDING_CHANGED');
      await this.manager.assertNotCancelled(record); this.requireOpen();
      return { ...value, pending: this.pendingSummary(record, 'pending', record.code), updatedAt: this.manager.now() };
    });
    if (!saved.value.pending && saved.value.lastAction?.requestId === record.requestId && saved.value.lastAction.action === record.action && saved.value.lastAction.state === 'confirmed') {
      record.state = 'confirmed'; record.code = saved.value.lastAction.code;
    }
    if (!this.closed) { this.pending = record; this.applyStoredOperation(saved.value); }
  }
  async confirmDesktopInterrupt(record) {
    // A button invocation acknowledges a click. Only the bound rollout can
    // confirm which turn actually stopped and distinguish it from completion.
    const deadline = Date.now() + 10000;
    do {
      this.requireOpen();
      await this.pump({ drain: true });
      const done = this.reader?.completion();
      if (done?.id === 'codex:' + record.expectedTurnId) {
        await this.confirm(record, done.reason === 'aborted' ? 'TURN_INTERRUPT_CONFIRMED' : 'TURN_NOT_ACTIVE');
        return;
      }
      await new Promise(resolve => setTimeout(resolve, 150));
    } while (Date.now() < deadline);
    throw fail('TURN_INTERRUPT_UNKNOWN');
  }
  async rejectBeforeDispatch(record) {
    // Persist the exact tombstone first. Neither a delayed HTTP request nor a
    // restarted bridge may later dispatch this rejected operation.
    await this.manager.cancelRequest(this.threadId, record.requestId);
    const saved = await this.manager.operationStore.transaction(this.threadId, value => {
      if (!this.matchesOperation(value)) throw fail('OPERATION_BINDING_CHANGED');
      if (value.pending?.requestId !== record.requestId) return undefined;
      if (value.pending.action !== record.action || value.pending.textHash !== record.textHash || value.pending.bindingHash !== record.bindingHash) throw fail('CONTROL_PENDING_CHANGED');
      return { ...value, pending: null, unknown: false, updatedAt: this.manager.now(),
        lastAction: { requestId: record.requestId, action: 'acknowledge', state: 'confirmed', code: 'INPUT_NOT_SUBMITTED' } };
    });
    record.state = 'cancelled'; record.code = record.action === 'stop' ? 'CODEX_STOP_NOT_SUBMITTED' : 'CODEX_SEND_NOT_SUBMITTED';
    if (!this.closed) { this.applyStoredOperation(saved.value); this.emitState(); }
  }
  async confirm(record, code, { questionProof = false, lateSendProof = false } = {}) {
    const saved = await this.manager.operationStore.transaction(this.threadId, async value => {
      if (!this.matchesOperation(value)) throw fail('OPERATION_BINDING_CHANGED');
      if (!value.pending && value.lastAction?.requestId === record.requestId && value.lastAction.action === record.action && value.lastAction.state === 'confirmed') return undefined;
      if ((value.unknown || value.pending?.state === 'unknown') && !questionProof && !lateSendProof) throw fail('CONTROL_OUTCOME_UNKNOWN');
      if (value.pending?.requestId !== record.requestId) throw fail('CONTROL_PENDING_CHANGED');
      if (questionProof && (record.action !== 'answer' || value.pending.questionRequestId !== record.questionRequestId ||
          value.pending.bindingHash !== this.manager.descriptor('answer', this.threadId, '', record.requestId).bindingHash)) throw fail('OPERATION_BINDING_CHANGED');
      if (lateSendProof) {
        const pending = value.pending;
        if (record.action !== 'send' || record.state !== 'unknown' || record.code !== 'CONFIRMATION_TIMEOUT' ||
            !value.unknown || pending.state !== 'unknown' || pending.action !== 'send' || pending.code !== 'CONFIRMATION_TIMEOUT' ||
            pending.textHash !== record.textHash || pending.extraHash !== record.extraHash || pending.bindingHash !== record.bindingHash ||
            pending.bindingHash !== this.manager.descriptor('send', this.threadId, '', record.requestId).bindingHash ||
            pending.baselineSeq !== record.baselineSeq || !this.lateSendEvidence(record)) throw fail('CONTROL_OUTCOME_UNKNOWN');
        await this.manager.assertNotCancelled(record); this.requireOpen();
      }
      return { ...value, pending: null, unknown: false,
        lastAction: { requestId: record.requestId, action: record.action, state: 'confirmed', code }, updatedAt: this.manager.now() };
    });
    if (this.closed || !this.matchesOperation(saved.value)) return;
    record.state = 'confirmed'; record.code = saved.value.lastAction?.code || code; this.applyStoredOperation(saved.value); this.emitState();
  }
  async reconcileQuestionAnswer() {
    const record = this.pending;
    if (!record || record.action !== 'answer' || !record.questionRequestId || !this.caughtUp || this.errorCode || this.controlFault ||
        !['queued', 'unknown'].includes(record.state) || record.bindingHash !== this.manager.descriptor('answer', this.threadId, '', record.requestId).bindingHash) return;
    if (record.questionFollowupHash) {
      const delivered = this.history.some(event => event.seq > record.baselineSeq && event.type === 'message' &&
        event.role === 'user' && event.sourceId === this.id && event.threadId === this.threadId &&
        event.origin === 'desktop-forwarded-input' && HASH(event.text) === record.questionFollowupHash);
      if (delivered) await this.confirm(record, 'QUESTION_FOLLOWUP_DELIVERED', { questionProof: true });
      return;
    }
    const proofs = this.reader?.questionResolutions?.() || [];
    if (record.questionProofParts) {
      const outcome = resolvedQuestionParts(record.questionProofParts, proofs, record.baselineQuestionSeq);
      if (outcome) await this.confirm(record, outcome.code, { questionProof: true });
      return;
    }
    const proof = [...proofs].reverse().find(item => item.requestId === record.questionRequestId &&
      ['answered', 'cancelled', 'completed'].includes(item.status) && item.complete === true &&
      (!Number.isSafeInteger(record.baselineQuestionSeq) || item.seq > record.baselineQuestionSeq));
    if (proof) {
      const sameAnswer = Number.isSafeInteger(record.baselineQuestionSeq) && Boolean(record.answerProofHash) && proof.answersHash === record.answerProofHash;
      const code = sameAnswer ? 'CODEX_QUESTION_ANSWERED' : proof.status === 'cancelled' ? 'QUESTION_CANCELLED' : 'QUESTION_RESOLVED';
      await this.confirm(record, code, { questionProof: true });
      return;
    }
    // Native accepted steering can precede its JSONL user message by a long
    // tool run. Recheck the exact persisted receipt without sending again.
    if (this.manager.coordinationAvailable === false || record.questionKind !== 'async' || !record.clientMessageId || !record.questionSourceItemId || !record.answerProofHash ||
        !Number.isSafeInteger(record.baselineQuestionSeq) || !UUID.test(record.expectedTurnId || '')) return;
    const now = this.manager.now();
    if (this.lastQuestionStatusRequestId === record.requestId && now >= this.lastQuestionStatusAt && now - this.lastQuestionStatusAt < 2000) return;
    this.lastQuestionStatusRequestId = record.requestId; this.lastQuestionStatusAt = now;
    try {
      const result = await this.manager.questionControl({ operation: 'answer-async-status', binding: this.manager.config.binding,
        threadId: this.threadId, expectedTurnId: record.expectedTurnId, expectedSourceItemId: record.questionSourceItemId,
        clientMessageId: record.clientMessageId, expectedAnswerHash: record.answerProofHash }, { pythonPath: this.manager.config.pythonPath });
      if (this.closed || this.pending?.requestId !== record.requestId || !result.ok || result.code !== 'CODEX_QUESTION_ANSWERED' ||
          result.clientMessageId !== record.clientMessageId || result.threadId !== this.threadId) return;
      this.manager.checkIdentity(result);
      await this.confirm(record, 'CODEX_QUESTION_ANSWERED', { questionProof: true });
    } catch { /* A failed read does not authorise a retry or invalidate a confirmed answer. */ }
    finally { this.lastQuestionStatusAt = this.manager.now(); }
  }
  async finishQuestionRejection(requestId, code) {
    const saved = await this.manager.operationStore.transaction(this.threadId, value => {
      if (!this.matchesOperation(value)) throw fail('OPERATION_BINDING_CHANGED');
      if (!value.pending && value.lastAction?.requestId === requestId && value.lastAction.state === 'rejected') return undefined;
      if (value.pending?.requestId !== requestId && (value.pending || value.lastAction?.requestId !== requestId)) throw fail('CONTROL_PENDING_CHANGED');
      return { ...value, pending: null, unknown: false, updatedAt: this.manager.now(),
        lastAction: { requestId, action: 'answer', state: 'rejected', code } };
    });
    this.applyStoredOperation(saved.value); this.emitState();
    return saved;
  }
  async rejectQuestionBeforeSend(record, code) {
    await this.manager.cancelRequest(this.threadId, record.requestId, code);
    await this.finishQuestionRejection(record.requestId, code);
  }
  async confirmFromHistory(record) {
    if (record.state === 'queued' && this.confirmsMessage(record) && this.history.some(event => event.seq > record.baselineSeq &&
      event.type === 'message' && event.role === 'user' && event.sourceId === this.id && event.threadId === this.threadId && HASH(event.text) === (record.confirmationTextHash || record.textHash))) {
      await this.confirm(record, record.action === 'answer' ? 'CODEX_QUESTION_ANSWERED' : 'DESKTOP_MESSAGE_CONFIRMED');
    }
  }
  lateSendEvidence(record) {
    return this.caughtUp && !this.closed && !this.errorCode && !this.controlFault && this.workspaceReady() &&
      this.history.some(event => event.seq > record.baselineSeq && event.type === 'message' && event.role === 'user' &&
        event.sourceId === this.id && event.threadId === this.threadId && event.origin === 'desktop-forwarded-input' && HASH(event.text) === record.textHash);
  }
  async reconcileLateSend() {
    const record = this.pending;
    if (!record || record.action !== 'send' || record.state !== 'unknown' || record.code !== 'CONFIRMATION_TIMEOUT' ||
        record.bindingHash !== this.manager.descriptor('send', this.threadId, '', record.requestId).bindingHash || !this.lateSendEvidence(record)) return;
    try {
      await this.confirm(record, 'DESKTOP_MESSAGE_CONFIRMED', { lateSendProof: true });
      if (record.state === 'confirmed') this.manager.requests.set(record.requestId, record);
    } catch { await this.observeOperation(); } // Cancellation, a newer request or an unavailable store stays authoritative.
  }
  async markUnknown(record, code) {
    record.state = 'unknown'; record.code = code;
    try {
      const saved = await this.manager.operationStore.transaction(this.threadId, async value => {
        if (!this.matchesOperation(value) || (value.pending && value.pending.requestId !== record.requestId)) return undefined;
        if (!value.pending && value.lastAction?.requestId === record.requestId && value.lastAction.action === record.action && value.lastAction.state === 'confirmed') return undefined;
        try { await this.manager.assertNotCancelled(record); } catch (error) { if (error.code === 'REQUEST_CANCELLED') return undefined; throw error; }
        return { ...value, pending: this.pendingSummary(record, 'unknown', code), unknown: true, lastAction: this.actionView(record), updatedAt: this.manager.now() };
      });
      if (!saved.value.pending && saved.value.lastAction?.requestId === record.requestId && saved.value.lastAction.action === record.action && saved.value.lastAction.state === 'confirmed') {
        record.state = 'confirmed'; record.code = saved.value.lastAction.code;
      }
    } catch { this.controlFault = 'OPERATION_STATE_UNAVAILABLE'; }
    if (!this.closed) { await this.observeOperation(); this.emitState(); }
  }
  response(record, deduplicated = false) {
    if (record.state === 'unknown' || record.state === 'reserved') throw fail('CONTROL_OUTCOME_UNKNOWN', '请求结果未知，禁止重新发送。', 409, true);
    return { ...this.info(), requestId: record.requestId, action: record.action, code: record.code,
      acknowledged: record.state === 'confirmed', ...(deduplicated ? { deduplicated: true } : {}) };
  }
  send(text, requestId) { return this.perform('send', validateText(text), requestId); }
  stop({ requestId } = {}) { return this.perform('stop', '', requestId); }
  async questions() {
    this.requireOpen(); await this.pump({ drain: true }); this.requireOpen();
    return this.currentQuestions();
  }
  async currentQuestions() {
    const tracked = this.reader?.questions?.() || [];
    this.nativeQuestions.clear();
    if (this.manager.coordinationAvailable === false) {
      const available = this.manager.available && this.manager.canTargetThread();
      const answerable = available && this.info().capabilities.answer;
      const completed = this.reader?.completion();
      return { available, requests: groupDesktopQuestions(tracked).map(item => ({ ...item, answerable,
        ...(item.kind === 'async' && this.executionStatus === 'idle' && completed?.id === 'codex:' + item.turnId &&
          completed.reason === 'completed' ? { delivery: 'followup' } : {}) })),
        ...(!available ? { errorCode: 'CODEX_QUESTION_NAVIGATION_UNAVAILABLE' } : {}) };
    }
    const asynchronous = tracked.filter(item => item.kind === 'async');
    const result = await this.manager.questionControl({ operation: 'questions', binding: this.manager.config.binding, threadId: this.threadId }, { pythonPath: this.manager.config.pythonPath });
    this.requireOpen();
    if (!result.ok) return { available: false, requests: asynchronous.map(item => ({ ...item, answerable: false })), errorCode: codeOf(result, 'QUESTION_QUERY_FAILED') };
    this.manager.checkIdentity(result);
    if (result.threadId !== this.threadId || !Array.isArray(result.requests)) throw fail('QUESTION_QUERY_FAILED');
    const requests = result.requests.map(item => {
      const requestId = questionRequestId('blocking', item.nativeRequestId, item.turnId, item.questions);
      this.nativeQuestions.set(requestId, { ...item, kind: 'blocking' });
      return { requestId, kind: 'blocking', turnId: item.turnId, questions: item.questions };
    });
    const asyncRequests = (result.asyncRequests || []).map(item => {
      const requestId = questionRequestId('async', item.sourceItemId, item.turnId, item.allQuestions || item.questions);
      this.nativeQuestions.set(requestId, { ...item, kind: 'async' });
      return { requestId, kind: 'async', turnId: item.turnId, questions: item.questions };
    });
    return { available: true, requests: [...requests, ...asyncRequests] };
  }
  async verifyDesktopQuestion(question, record) {
    this.requireOpen();
    await this.assertOperation(record.requestId);
    await this.manager.assertNotCancelled(record);
    await this.manager.verify('identifyRead');
    const { entry, result } = await this.manager.readDesktopThread(this.threadId);
    if (this.manager.desktopRunning === false || !samePath(entry.cwd, this.entry.cwd)) throw fail('CODEX_THREAD_IDENTITY_CHANGED');
    const turn = result.page?.order === 'newest_first' && result.turns?.[0];
    if (!turn || turn.id !== question.turnId || turn.status !== (question.delivery === 'followup' ? 'completed' : 'inProgress')) throw fail('QUESTION_CHANGED');
    // An async item is represented as an agentMessage with the original
    // tool call ID in read_thread. A waiting blocking tool can still be open.
    if (question.kind === 'async') {
      const sources = question.sourceItemIds || [question.sourceItemId];
      if (!sources.every(id => turn.items?.some(item => item.id === id))) throw fail('QUESTION_CHANGED');
    }
    await this.pump({ drain: true }); this.requireOpen();
    if (!this.workspaceReady() || !this.caughtUp) throw fail('CODEX_WORKSPACE_UNVERIFIED');
    const live = groupDesktopQuestions(this.reader.questions());
    const current = live.find(item => item.requestId === question.requestId && item.sourceItemId === question.sourceItemId);
    if (!current || JSON.stringify(current.questions) !== JSON.stringify(question.questions)) throw fail('QUESTION_CHANGED');
    const first = question.questions[0];
    const labels = q => JSON.stringify(q.options.map(option => option.label));
    const competing = live.some(item => item.requestId !== question.requestId &&
      item.questions.some(q => q.question === first.question && labels(q) === labels(first)));
    if (competing && question.delivery !== 'followup') throw fail('QUESTION_AMBIGUOUS');
  }
  async submitDesktopQuestion(question, answers, record) {
    const verifyQuestion = () => this.verifyDesktopQuestion(question, record);
    try {
      await verifyQuestion();
      await this.manager.client.navigateToThread(this.threadId);
    } catch (error) {
      // Navigation never submits answers. Preserve this distinction even if
      // the desktop did not acknowledge the navigation itself.
      return { ok: false, code: codeOf(error, 'QUESTION_NOT_SUBMITTED'), submitted: false, uncertain: false };
    }
    const result = await this.manager.uiAnswer({ operation: 'answer', binding: this.manager.config.binding,
      threadId: this.threadId, expectedTurnId: question.turnId, expectedSourceItemId: question.sourceItemId,
      ...(question.sourceItemIds ? { expectedSourceItemIds: question.sourceItemIds } : {}),
      kind: question.kind, questionRequestId: question.requestId, expectedQuestions: question.questions, answers,
      callerThreadId: this.manager.config.callerThreadId,
      ...(this.threadId === this.manager.config.callerThreadId && !this.protected ? { allowCallerThread: true } : {}) },
      { pythonPath: this.manager.config.pythonPath, verifyQuestion });
    if (result?.ok !== true) return { ok: false, code: codeOf(result, 'QUESTION_ANSWER_UNKNOWN'),
      uncertain: !(result?.ok === false && result.uncertain === false && result.submitted === false) };
    this.manager.checkIdentity(result);
    if (result.code !== 'CODEX_UI_ANSWER_SUBMITTED' || result.submitted !== true || result.threadId !== this.threadId ||
        result.requestedTurnId !== question.turnId || result.questionRequestId !== question.requestId) throw fail('QUESTION_ANSWER_UNKNOWN');
    return { ...result, code: 'CODEX_QUESTION_ANSWER_QUEUED' };
  }
  async submitQuestionFollowup(question, message, record) {
    try {
      await this.verifyDesktopQuestion(question, record);
      if (this.executionStatus !== 'idle') throw fail('QUESTION_CHANGED');
    } catch (error) {
      return { ok: false, code: codeOf(error, 'QUESTION_NOT_SUBMITTED'), submitted: false, uncertain: false };
    }
    await this.manager.client.sendMessageToThread({ threadId: this.threadId, hostId: 'local', prompt: message });
    // The send RPC acknowledges delivery to the desktop. The source-bound
    // message in the rollout is the independent proof used by reconciliation.
    return { ok: true, code: 'CODEX_QUESTION_ANSWER_QUEUED', threadId: this.threadId };
  }
  answer(input) {
    fields(input, ['requestId', 'questionRequestId', 'answers', 'delivery'], 'INVALID_QUESTION_ANSWERS');
    if (input.delivery !== undefined && input.delivery !== 'followup') throw fail('INVALID_QUESTION_ANSWERS', '回答方式无效。', 400);
    if (!/^codex-question-[a-f0-9]{40}$/.test(input.questionRequestId || '') || !object(input.answers) || JSON.stringify(input.answers).length > 24000) {
      throw fail('INVALID_QUESTION_ANSWERS', '问题或回答格式无效。', 400);
    }
    const answers = JSON.parse(JSON.stringify(input.answers));
    return this.manager.serial(async () => {
      this.requireOpen(); await this.pump({ drain: true }); const state = await this.assertOperation();
      const descriptor = this.manager.descriptor('answer', this.threadId, JSON.stringify(answers), input.requestId, { questionRequestId: input.questionRequestId, ...(input.delivery ? { delivery: input.delivery } : {}) });
      const previous = await this.manager.existing(descriptor);
      if (previous) {
        if (state.lastAction?.requestId === input.requestId && state.lastAction.action === 'answer' && state.lastAction.state === 'confirmed') {
          previous.state = 'confirmed'; previous.code = state.lastAction.code;
        }
        return { ...this.response(previous, true), questionRequestId: input.questionRequestId, sourceId: this.id, applied: previous.state === 'confirmed' && ['CODEX_QUESTION_ANSWERED', 'QUESTION_FOLLOWUP_DELIVERED'].includes(previous.code) };
      }
      if (this.pending || this.unknown || this.controlFault || state.pending || state.unknown) throw fail('CONTROL_RECONNECT_REQUIRED');
      // The first pump in this serialized answer already refreshed the
      // transcript. All potentially mutating paths recheck the live question.
      const current = await this.currentQuestions();
      const question = current.requests.find(item => item.requestId === input.questionRequestId);
      if (!question || question.delivery !== input.delivery) throw fail('QUESTION_CHANGED', '问题或回答方式已经变化，请核对后提交。');
      const followup = input.delivery === 'followup';
      let checked;
      try { checked = validateAnswers(question.questions, answers); }
      catch { throw fail('INVALID_QUESTION_ANSWERS', '请选择选项或填写完整回答。', 400); }
      const desktopForm = this.manager.coordinationAvailable === false;
      if (!current.available || question.answerable === false) throw fail('QUESTION_NOT_SUBMITTED', '当前问题暂不可提交，回答已保留。');
      const native = desktopForm ? question : this.nativeQuestions.get(question.requestId);
      if (!native || !UUID.test(native.turnId || '')) throw fail('QUESTION_CHANGED');
      if (!desktopForm && JSON.stringify(checked).replace(/[^\x00-\x7f]/g, char => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0')).length > 28000) {
        throw fail('INVALID_QUESTION_ANSWERS', '回答内容较长，请缩短后提交。', 400);
      }
      try { await this.prepare(followup ? 'idle' : null); }
      catch (error) { throw notSubmitted('answer', error); }
      const message = followup ? '补答上一轮的问题\n\n' +
        question.questions.map((q, i) => (i + 1) + '. ' + q.question + '\n' + checked[q.id][0]).join('\n\n') : null;
      // The desktop trims each async form answer when building its structured reply.
      // Keep the entered values for the controls and match the desktop's values in the receipt.
      const receiptAnswers = desktopForm && question.kind === 'async' && !followup
        ? Object.fromEntries(Object.entries(checked).map(([id, values]) => [id, [values[0].trim()]])) : checked;
      const record = await this.manager.reserve(descriptor, { ...(followup ? { questionFollowupHash: HASH(message) } : {}), baselineSeq: this.cursor, expectedTurnId: question.turnId, questionRequestId: question.requestId,
        questionKind: question.kind, answerProofHash: canonicalAnswersHash(receiptAnswers, question.parts ? 64 : 8), baselineQuestionSeq: this.reader.questionSequence(),
        ...(question.parts && !followup ? { questionProofParts: questionProofParts(question, receiptAnswers) } : {}),
        ...(desktopForm ? { questionSourceItemId: native.sourceItemId } : question.kind === 'async' ?
          { questionSourceItemId: native.sourceItemId, clientMessageId: crypto.randomUUID() } : {}) });
      if (record.state !== 'reserved') return { ...this.response(record, true), questionRequestId: input.questionRequestId, sourceId: this.id, applied: record.state === 'confirmed' };
      try {
        await this.persistPending(record); this.pending = record;
        await this.assertOperation(input.requestId); await this.manager.assertNotCancelled(record); this.requireOpen();
        const result = followup ? await this.submitQuestionFollowup(question, message, record) :
          desktopForm ? await this.submitDesktopQuestion(question, checked, record) :
          await this.manager.questionControl({ operation: question.kind === 'async' ? 'answer-async' : 'answer',
          binding: this.manager.config.binding, threadId: this.threadId,
          ...(question.kind === 'async' ? { expectedSourceItemId: native.sourceItemId, clientMessageId: record.clientMessageId } : { nativeRequestId: native.nativeRequestId }),
          expectedTurnId: native.turnId, expectedQuestions: native.questions, answers: checked }, { pythonPath: this.manager.config.pythonPath });
        this.requireOpen();
        if (result.ok === false && result.uncertain === false) {
          const code = codeOf(result, 'QUESTION_NOT_SUBMITTED');
          await this.rejectQuestionBeforeSend(record, code);
          const rejected = fail(code, '原问题状态已变化或暂不可提交，答案已保留，请刷新问题后再提交。');
          rejected.questionNotSubmitted = true; rejected.submitted = false; throw rejected;
        }
        if (!followup) this.manager.checkIdentity(result);
        if (result.threadId !== this.threadId || (!desktopForm && question.kind === 'async' && result.clientMessageId !== record.clientMessageId) ||
            !['CODEX_QUESTION_ANSWERED', 'CODEX_QUESTION_ANSWER_QUEUED'].includes(result.code)) throw fail('QUESTION_ANSWER_UNKNOWN');
        if (result.code === 'CODEX_QUESTION_ANSWERED') {
          await this.confirm(record, 'CODEX_QUESTION_ANSWERED'); this.nativeQuestions.delete(question.requestId);
        } else if (record.state !== 'confirmed') {
          record.answerAcceptedAt = Math.max(record.since, this.manager.now());
          record.state = 'queued'; record.code = 'CODEX_QUESTION_ANSWER_QUEUED';
          await this.persistQueued(record);
          this.lastAction = this.actionView(record); this.emitState(); await this.pump({ drain: true });
        }
        return { ...this.response(record), questionRequestId: input.questionRequestId, sourceId: this.id, applied: record.state === 'confirmed' && ['CODEX_QUESTION_ANSWERED', 'QUESTION_FOLLOWUP_DELIVERED'].includes(record.code) };
      } catch (error) {
        if (error.code === 'REQUEST_CANCELLED' || error.questionNotSubmitted) throw error;
        await this.markUnknown(record, codeOf(error, 'QUESTION_ANSWER_UNKNOWN'));
        if (record.state === 'confirmed') return { ...this.response(record), questionRequestId: input.questionRequestId, sourceId: this.id, applied: ['CODEX_QUESTION_ANSWERED', 'QUESTION_FOLLOWUP_DELIVERED'].includes(record.code) };
        throw fail('CONTROL_OUTCOME_UNKNOWN', '回答结果尚未确认，请核对问题状态；不会自动重发。', 409, true);
      }
    });
  }
  perform(action, text, requestId) {
    return this.manager.serial(async () => {
      this.requireOpen(); const state = await this.assertOperation(); this.requireOpen();
      const descriptor = this.manager.descriptor(action, this.threadId, text, requestId);
      const previous = await this.manager.existing(descriptor); this.requireOpen();
      if (previous) {
        if (previous.state === 'unknown' && state.lastAction?.requestId === requestId && state.lastAction.action === action && state.lastAction.state === 'confirmed') {
          previous.state = 'confirmed'; previous.code = state.lastAction.code;
        }
        if (previous.state === 'unknown') await this.markUnknown(previous, previous.code);
        return this.response(previous, true);
      }
      if (this.pending || this.unknown || this.controlFault || state.pending || state.unknown) throw fail('CONTROL_RECONNECT_REQUIRED', '上一项结果尚未确认，请先核对记录。');
      if (action === 'stop' && !this.manager.canTargetThread()) throw fail('CODEX_STOP_UNAVAILABLE', '本版桌面未提供停止所需的会话定位功能。');
      try { await this.prepare(action === 'send' ? 'send' : 'busy'); }
      catch (error) { this.emitState(); throw notSubmitted(action, error); }
      this.requireOpen();
      const expectedStatus = this.executionStatus;
      const expectedTurnId = expectedStatus === 'busy' ? this.execution.turnId : null;
      if (action === 'stop' && !expectedTurnId) throw fail('CODEX_TURN_UNKNOWN');
      const record = await this.manager.reserve(descriptor, { baselineSeq: this.cursor, expectedTurnId });
      if (record.state !== 'reserved') return this.response(record, true);
      let dispatchAttempted = false;
      try {
        await this.persistPending(record); this.pending = record;
        await this.pump({ drain: true }); this.requireOpen(); await this.assertOperation(requestId); this.requireOpen();
        await this.manager.assertNotCancelled(record); this.requireOpen();
        if (!this.caughtUp || this.executionStatus !== expectedStatus ||
            (expectedStatus === 'busy' && this.execution.turnId !== expectedTurnId)) throw fail('CODEX_STATE_CHANGED');
        if (action === 'send') {
          await this.persistSendDispatch(record); this.requireOpen();
          await this.assertOperation(requestId); await this.manager.assertNotCancelled(record); this.requireOpen();
          if (!this.caughtUp || !this.workspaceReady() || this.executionStatus !== expectedStatus ||
              (expectedStatus === 'busy' && this.execution.turnId !== expectedTurnId)) throw fail('CODEX_STATE_CHANGED');
          // The original desktop app's follow-up tool steers an active turn.
          // Do not interrupt, queue a replacement turn, or change its settings.
          record.state = 'queued'; record.code = 'DESKTOP_INPUT_PREPARED'; this.pending = record;
          dispatchAttempted = true;
          await this.manager.client.sendMessageToThread({ threadId: this.threadId, hostId: 'local', prompt: text });
          this.requireOpen(); await this.assertOperation(requestId); this.requireOpen();
          record.state = 'queued'; record.code = 'DESKTOP_MESSAGE_QUEUED'; record.since = this.manager.now();
          await this.persistQueued(record);
          this.lastAction = this.actionView(record); this.emitState(); await this.confirmFromHistory(record); await this.pump({ drain: true });
        } else {
          const request = { operation: 'stop', binding: this.manager.config.binding, threadId: this.threadId,
            expectedTurnId, callerThreadId: this.manager.config.callerThreadId,
            ...(this.threadId === this.manager.config.callerThreadId && !this.protected ? { allowCallerThread: true } : {}) };
          const options = { pythonPath: this.manager.config.pythonPath };
          if (this.manager.coordinationAvailable === false) {
            const verifyTurn = async () => {
              this.requireOpen(); await this.assertOperation(requestId); await this.manager.assertNotCancelled(record);
              await this.manager.verifyDesktopTurn(this.threadId, this.entry.cwd, expectedTurnId);
            };
            await verifyTurn();
            await this.manager.client.navigateToThread(this.threadId);
            dispatchAttempted = true;
            const result = await this.manager.uiStop({ ...request, title: this.entry.title, cwd: this.entry.cwd }, { ...options, verifyTurn });
            if (result?.ok === false && result.uncertain === false && result.stopAttempted === false) {
              dispatchAttempted = false;
              throw fail(codeOf(result, 'CODEX_STOP_NOT_SUBMITTED'));
            }
            this.manager.checkIdentity(result);
            if (result.code !== 'CODEX_UI_STOP_INVOKED' || result.stopAttempted !== true ||
                result.threadId !== this.threadId || result.requestedTurnId !== expectedTurnId) throw fail('TURN_INTERRUPT_UNKNOWN');
            await this.confirmDesktopInterrupt(record);
          } else {
            dispatchAttempted = true;
            const result = await this.manager.turnControl(request, options);
            this.manager.checkIdentity(result);
            if (result.uncertain || result.threadId !== this.threadId || result.requestedTurnId !== expectedTurnId ||
                !['TURN_INTERRUPT_CONFIRMED', 'TURN_NOT_ACTIVE'].includes(result.code) ||
                (result.code === 'TURN_INTERRUPT_CONFIRMED' && result.interruptedTurnId !== expectedTurnId)) throw fail('TURN_INTERRUPT_UNKNOWN');
            this.requireOpen(); await this.confirm(record, result.code);
          }
        }
        return this.response(record);
      } catch (error) {
        if (error.code === 'REQUEST_CANCELLED') throw error;
        if (!dispatchAttempted) {
          try { await this.rejectBeforeDispatch(record); }
          catch (failure) {
            await this.markUnknown(record, codeOf(failure, 'REQUEST_DURABILITY_FAILED'));
            throw fail('CONTROL_OUTCOME_UNKNOWN', '未能持久核对本条请求，请重新同步状态；不会自动重发。', 409, true);
          }
          // Keep the established post-reservation send rejection code.
          throw notSubmitted(action, action === 'stop' ? error : null);
        }
        await this.markUnknown(record, codeOf(error, 'DESKTOP_INPUT_UNCONFIRMED'));
        // A background log read can confirm this exact request before the
        // desktop call returns. Keep the persisted confirmation, as answers do.
        if (record.state === 'confirmed') return this.response(record);
        throw fail('CONTROL_OUTCOME_UNKNOWN', '结果未知，请核对原会话记录后继续；不会重发。', 409, true);
      }
    });
  }
  acknowledge({ requestId } = {}) {
    return this.manager.serial(async () => {
      this.requireOpen(); this.manager.validateRequestId(requestId);
      await this.prepare(); this.requireOpen();
      const saved = await this.manager.operationStore.transaction(this.threadId, async value => {
        this.requireOpen(); if (!this.matchesOperation(value)) throw fail('OPERATION_BINDING_CHANGED');
        if (value.pending && value.pending.requestId !== requestId) throw fail('ACKNOWLEDGE_REQUEST_MISMATCH', '必须核对当前未知请求。');
        if (value.pending && !value.unknown) throw fail('REQUEST_STILL_PENDING', '该请求仍在处理，请等待记录确认。');
        await this.manager.cancelRequest(this.threadId, requestId); this.requireOpen();
        if (!value.pending && value.lastAction?.requestId === requestId && value.lastAction.state === 'confirmed') return undefined;
        return { ...value, pending: null, unknown: false,
          lastAction: { requestId, action: 'acknowledge', state: 'confirmed', code: 'UNKNOWN_REQUEST_ACKNOWLEDGED' }, updatedAt: this.manager.now() };
      });
      this.applyStoredOperation(saved.value); this.controlFault = null; this.emitState();
      return { ...this.info(), requestId, action: 'acknowledge', code: 'UNKNOWN_REQUEST_ACKNOWLEDGED', acknowledged: true };
    });
  }
  async close({ checkpoint = false } = {}) {
    this.closed = true; clearInterval(this.timer); await this.readChain;
    if (checkpoint && !this.closedCheckpoint && this.reader) {
      this.closedCheckpoint = { ...await this.reader.continuity(), file: this.reader.workspaceSnapshot().file };
    }
    await this.reader?.close(); return checkpoint ? this.closedCheckpoint || null : undefined;
  }
}

function catalogEntries(items) {
  const entries = new Map(); const ambiguous = new Set();
  for (const value of items) {
    if (!object(value) || value.kind !== 'codex' || value.hostId !== 'local' || typeof value.id !== 'string' || !UUID.test(value.id) ||
        value.archived === true || value.isArchived === true || value.archivedAt != null || value.status === 'archived') continue;
    let cwd; try { cwd = localPath(value.cwd); } catch { continue; }
    const threadId = value.id.toLowerCase();
    if (ambiguous.has(threadId)) continue;
    if (entries.has(threadId) && !samePath(entries.get(threadId).cwd, cwd)) { entries.delete(threadId); ambiguous.add(threadId); continue; }
    // Desktop currently mixes millisecond timestamps for pinned threads
    // with Unix seconds for the recent list. Normalize before sorting.
    const rawUpdatedAt = value.updatedAt;
    const updatedAt = Number.isSafeInteger(rawUpdatedAt) && rawUpdatedAt >= 0 && rawUpdatedAt <= 8640000000000000
      ? (rawUpdatedAt < 100000000000 ? rawUpdatedAt * 1000 : rawUpdatedAt) : null;
    entries.set(threadId, { id: threadId, cwd, title: label(value.title, 'Codex · ' + threadId.slice(0, 8)), updatedAt,
      status: label(value.status, 'notLoaded', 64) });
  }
  return entries;
}

class CodexDesktopManager {
  constructor({ projectRoot, config, client, turnControl, uiStop, uiAnswer, questionControl, creationControl, readCreationPermissions, creationAttempts = 24,
    creationWait = () => new Promise(resolve => setTimeout(resolve, 500)), now = Date.now, changeProbeMs } = {}) {
    this.projectRoot = localPath(projectRoot); this.changeProbeMs = changeProbeMs;
    this.config = config ? validateCodexDesktopConfig(config) : null;
    const canonical = value => process.platform === 'win32' ? value.toLowerCase() : value;
    this.bindingId = this.config ? HASH(JSON.stringify([this.config.callerThreadId,
      { pid: this.config.binding.pid, executable: canonical(this.config.binding.executable), createdAt: this.config.binding.createdAt,
        appToolsPipePath: this.config.binding.appToolsPipePath.toLowerCase() }, canonical(this.config.transcriptRoot), canonical(this.projectRoot)])) : null;
    this.operationStore = createCodexOperationStore(this.projectRoot, { pythonPath: this.config?.pythonPath });
    this.now = now; this.client = client || (this.config ? createCodexDesktopClient({ pipePath: this.config.pipePath, callerThreadId: this.config.callerThreadId, unlockedThreadIds: this.config.unlockedThreadIds }) : null);
    this.turnControl = turnControl || ((request, options) => require('./codex-turn-control.cjs').invokeCodexTurnControl(request, options));
    this.uiStop = uiStop || ((request, options) => require('./codex-ui-stop.cjs').invokeCodexUiStop(request, options));
    this.uiAnswer = uiAnswer || ((request, options) => require('./codex-ui-answer.cjs').invokeCodexUiAnswer(request, options));
    this.questionControl = questionControl || ((request, options) => require('./codex-question-control.cjs').invokeCodexQuestionControl(request, options));
    this.creationControl = creationControl || ((request, options) => require('./codex-create-control.cjs').invokeCodexCreateControl(request, options));
    this.readCreationPermissions = readCreationPermissions || (() => readCreationPermission(this.config, { now: this.now }));
    this.creationPermission = unknownCreationPermission(); this.creationAttempts = creationAttempts; this.creationWait = creationWait;
    this.sessions = new Map(); this.entries = new Map(); this.projects = new Map(); this.requests = new Map();
    this.entryRevisions = new Map();
    this.historyEntries = new Map();
    this.restoreFailures = new Map();
    this.historyViews = new Map();
    this.chain = Promise.resolve(); this.catalogChain = Promise.resolve(); this.closed = false; this.available = false;
    this.supportsSend = false; this.supportsCreate = false; this.errorCode = null; this.initialized = false;
    this.toolsKnown = false;
    this.supportsThreadNavigation = false;
    this.coordinationAvailable = null;
    this.hasMoreHint = false;
    this.desktopRunning = true;
  }
  // Called only when the lifecycle check finds no original desktop process.
  // Records and operation states stay; a restarted desktop gets a new manager.
  markDesktopStopped() {
    if (this.closed || this.desktopRunning === false) return;
    this.desktopRunning = false; this.available = false; this.errorCode = 'CODEX_DESKTOP_NOT_RUNNING';
    this.historyEntries.clear();
    for (const session of this.sessions.values()) session.emitState();
  }
  requireOpen() { if (this.closed) throw fail('CONTROL_CLOSED', 'Codex 连接正在关闭。'); }
  serial(fn) { const run = this.chain.then(() => { this.requireOpen(); return fn(); }); this.chain = run.catch(() => {}); return run; }
  get(profileId) { return this.historyViews.get(profileId) || this.sessions.get(profileId); }
  infoProfiles() {
    return [...new Set([...this.sessions.keys(), ...this.historyViews.keys()])].map(id => this.get(id).info());
  }
  removeHistoryView(id) {
    const view = this.historyViews.get(id);
    if (!view) return;
    this.historyViews.delete(id);
    view.close();
  }
  canTargetThread() { return this.coordinationAvailable === true || (this.coordinationAvailable === false && this.supportsThreadNavigation); }
  isThreadProtected(threadId) { return threadId === this.config.callerThreadId && !this.config.unlockedThreadIds.includes(threadId); }
  checkIdentity(result) {
    if (!result || result.ok !== true || result.uncertain === true || !object(result.identity) ||
        result.identity.pid !== this.config.binding.pid || result.identity.createdAt !== this.config.binding.createdAt ||
        typeof result.identity.exe !== 'string' || !samePath(path.resolve(result.identity.exe), this.config.binding.executable)) {
      throw fail(codeOf(result, 'CODEX_IDENTITY_CHANGED'), 'Codex 原进程身份无法确认。');
    }
  }
  async verify(operation = 'identify', threadId) {
    this.requireOpen();
    const result = await this.turnControl({ operation, binding: this.config.binding, ...(threadId ? { threadId } : {}) }, { pythonPath: this.config.pythonPath });
    this.requireOpen(); this.checkIdentity(result);
    if (operation === 'identifyRead') {
      const coordinated = result.code === 'CODEX_IDENTITY_VERIFIED' && result.coordinationAvailable === true;
      if (!coordinated && !(result.code === 'CODEX_READ_IDENTITY_VERIFIED' && result.coordinationAvailable === false)) throw fail('CODEX_IDENTITY_CHANGED');
      if (this.coordinationAvailable !== coordinated) {
        this.coordinationAvailable = coordinated;
        for (const session of this.sessions.values()) session.emitState();
      }
    }
    if (operation === 'identify' && result.code !== 'CODEX_IDENTITY_VERIFIED') throw fail('CODEX_IDENTITY_CHANGED');
    if (operation === 'probe' && (result.code !== 'CODEX_THREAD_OWNER_VERIFIED' || result.threadId !== threadId || typeof result.ownerClientId !== 'string' || !result.ownerClientId)) throw fail('CODEX_THREAD_OWNER_CHANGED');
    return result;
  }
  usage() {
    if (this.usageRequest) return this.usageRequest;
    const request = (async () => {
      try {
        this.requireOpen();
        if (!this.config || typeof this.client?.getUsageLimits !== 'function') throw fail('CODEX_USAGE_UNAVAILABLE');
        await this.verify('identifyRead');
        const tools = typeof this.client.listTools === 'function' ? (await this.client.listTools()).tools : null;
        if (tools && !tools.some(tool => tool.name === 'get_usage_limits')) throw fail('CODEX_USAGE_UNSUPPORTED');
        this.requireOpen();
        const result = await this.client.getUsageLimits();
        this.requireOpen(); await this.verify('identifyRead');
        return normalizeCodexUsage(result, this.now());
      } catch (error) {
        return { available: false, windows: [], checkedAt: this.now(), source: 'codex-account', errorCode: codeOf(error, 'CODEX_USAGE_UNAVAILABLE') };
      }
    })();
    this.usageRequest = request;
    void request.finally(() => { if (this.usageRequest === request) this.usageRequest = null; });
    return request;
  }
  async initialize() {
    if (this.initialized || !this.config || this.closed) return this.catalogView();
    this.initialized = true;
    await this.catalog();
    if (this.available) {
      // Stored selections and their control receipts are independent of the
      // desktop's live directory. A stale local record cannot hide other chats.
      try { await this.restoreSelectedSessions(); }
      catch (error) { this.restoreFailures.set('stored-selections', codeOf(error, 'CODEX_RESTORE_UNAVAILABLE')); }
      const preferred = this.entries.get(this.config.preferredThreadId);
      if (preferred) {
        try { await this.selectEntry(preferred); }
        catch (error) { this.restoreFailures.set(preferred.id, codeOf(error, 'CODEX_RESTORE_UNAVAILABLE')); }
      }
    }
    return this.catalogView();
  }
  publicCatalogEntry(entry) {
    return { id: entry.id, title: entry.title, status: entry.status, updatedAt: entry.updatedAt ?? null,
      workspaceLabel: path.basename(entry.cwd), protected: this.isThreadProtected(entry.id) };
  }
  catalogView() {
    return { available: this.available && !this.closed, canCreate: this.available && !this.closed && this.supportsCreate && this.creationPermission.available && this.creationPermission.verified,
      creationPermission: { ...this.creationPermission },
      limit: 50, hasMoreHint: this.hasMoreHint,
      conversations: [...this.entries.values()].sort((left, right) => (right.updatedAt ?? -1) - (left.updatedAt ?? -1))
        .map(entry => this.publicCatalogEntry(entry)),
      projects: [...this.projects.values()].map(project => ({ id: project.id, name: project.name })), ...(this.errorCode ? { errorCode: this.errorCode } : {}),
      ...(this.desktopRunning === false ? { desktopRunning: false } : {}) };
  }
  async historyCatalogPage(cursor = null) {
    this.requireOpen();
    if (!this.config || !this.initialized || this.desktopRunning === false) throw fail('CODEX_DESKTOP_UNAVAILABLE');
    if (cursor !== null && !validHistoryCursor(cursor)) throw fail('INVALID_QUERY', '对话目录的分页参数无效。', 400);
    await this.verify('identifyRead');
    let page;
    try {
      page = await this.client.listThreads({ mode: 'history', source: 'codex', hostId: 'local', limit: 50,
        ...(cursor === null ? {} : { cursor }) });
    } catch { throw fail('CODEX_CATALOG_UNAVAILABLE', '桌面历史目录暂时不可用。', 503); }
    this.requireOpen();
    if (this.desktopRunning === false) throw fail('CODEX_DESKTOP_UNAVAILABLE');
    if (!object(page) || !Array.isArray(page.threads) || page.threads.length > 50 ||
        (page.nextCursor !== null && (!validHistoryCursor(page.nextCursor) || page.nextCursor === cursor))) {
      throw fail('CODEX_CATALOG_INVALID');
    }
    const entries = catalogEntries(page.threads);
    for (const [threadId, entry] of entries) {
      this.historyEntries.delete(threadId);
      this.historyEntries.set(threadId, entry);
    }
    while (this.historyEntries.size > 1000) this.historyEntries.delete(this.historyEntries.keys().next().value);
    return { conversations: [...entries.values()].map(entry => this.publicCatalogEntry(entry)), nextCursor: page.nextCursor };
  }
  pendingRecord(value, threadId) {
    if (!value.pending) return null;
    return { version: 1, ...value.pending, targetThreadId: threadId,
      state: value.unknown ? 'unknown' :
        (value.pending.action === 'send' && value.pending.code === 'REQUEST_RESERVED' ||
         value.pending.action === 'answer' && value.pending.code === 'QUESTION_DISPATCH_RESERVED') ? 'reserved' : 'queued' };
  }
  async confirmThreadMetadata(threadId, expectedWorkspace, allowStored = false) {
    const current = this.entries.get(threadId); if (current) return current;
    if (!allowStored || typeof this.client.readThread !== 'function') return null;
    const entry = await this.readThreadMetadata(threadId);
    if (!expectedWorkspace || !samePath(entry.cwd, expectedWorkspace)) throw fail('CODEX_THREAD_IDENTITY_CHANGED');
    return entry;
  }
  // An operation on an already selected thread needs that thread's current
  // desktop metadata, not the 50-row directory, project list and creation
  // permission. This is the single read select() uses for a known target and the
  // one prepare() already relied on for a thread outside that list. A verdict
  // about the thread or its path is final. Only an unanswered read takes the
  // full directory path, which also records that the desktop is unavailable.
  // The caller still verifies the desktop process identity before any input.
  async confirmSelectedThread(threadId, expectedWorkspace) {
    if (this.available && this.desktopRunning !== false && typeof this.client.readThread === 'function') {
      try {
        const entry = await this.readThreadMetadata(threadId);
        if (this.desktopRunning === false) throw fail('CODEX_DESKTOP_UNAVAILABLE', '原桌面已退出，未继续操作。');
        return entry;
      } catch (error) {
        this.requireOpen();
        if (error instanceof BridgeError) throw error;
      }
    }
    const catalog = await this.catalog(); this.requireOpen();
    const current = await this.confirmThreadMetadata(threadId, expectedWorkspace, true);
    if (!catalog.available || !current) throw fail('CODEX_THREAD_IDENTITY_CHANGED');
    return current;
  }
  async verifyDesktopTurn(threadId, cwd, expectedTurnId) {
    await this.verify('identifyRead');
    if (typeof this.client.readThread !== 'function') throw fail('CODEX_THREAD_IDENTITY_CHANGED');
    const { result, entry } = await this.readDesktopThread(threadId);
    if (this.desktopRunning === false || !samePath(entry.cwd, cwd)) throw fail('CODEX_THREAD_IDENTITY_CHANGED');
    if (result.page?.order !== 'newest_first' || !Array.isArray(result.turns) || result.turns.length !== 1) throw fail('CODEX_STATE_UNKNOWN');
    const [turn] = result.turns;
    const matches = expectedTurnId
      ? entry.status === 'active' && turn?.id === expectedTurnId && turn.status === 'inProgress'
      : ['idle', 'notLoaded'].includes(entry.status) && UUID.test(turn?.id || '') && ['completed', 'interrupted', 'failed'].includes(turn.status);
    if (!matches) throw fail('CODEX_STATE_CHANGED');
  }
  async readThreadMetadata(threadId) { return (await this.readDesktopThread(threadId)).entry; }
  async readDesktopThread(threadId) {
    const result = await this.client.readThread({ threadId, hostId: 'local', includeOutputs: false, turnLimit: 1, maxOutputCharsPerItem: 1 });
    this.requireOpen(); const metadata = result?.thread;
    if (!metadata || (metadata.kind !== undefined && metadata.kind !== 'codex') || metadata.id !== threadId || metadata.hostId !== 'local') throw fail('CODEX_THREAD_IDENTITY_CHANGED');
    const cwd = localPath(metadata.cwd);
    if (cwd.startsWith('\\\\')) throw fail('PROTECTED_CODEX_PATH', '只接受明确的本地 Codex 路径。', 403);
    return { result, entry: { id: threadId, cwd, title: label(metadata.title, 'Codex · ' + threadId.slice(0, 8)),
      status: typeof metadata.status === 'string' ? metadata.status : metadata.status?.type || 'notLoaded' } };
  }
  async ensureSelection(entry) {
    if (!entry.cwd) return;
    return this.operationStore.transaction(entry.id, value => {
      this.requireOpen();
      if (value && !samePath(value.cwd, entry.cwd)) throw fail('CODEX_THREAD_IDENTITY_CHANGED');
      if (value) {
        if (value.bindingId !== this.bindingId && value.pending) {
          return { ...value, bindingId: this.bindingId, title: entry.title, unknown: true,
            pending: { ...value.pending, state: 'unknown', code: 'DESKTOP_BINDING_CHANGED' }, updatedAt: this.now() };
        }
        return { ...value, bindingId: this.bindingId, title: entry.title, updatedAt: this.now() };
      }
      return { version: 1, threadId: entry.id, bindingId: this.bindingId, cwd: entry.cwd, title: entry.title,
        createdAt: this.now(), updatedAt: this.now(), pending: null, unknown: false, lastAction: null };
    });
  }
  async restoreOperation(session) {
    if (session.protected) return;
    let snapshot = await this.operationStore.read(session.threadId);
    if (!snapshot.value || snapshot.value.bindingId !== this.bindingId || !samePath(snapshot.value.cwd, session.entry.cwd)) throw fail('OPERATION_BINDING_CHANGED');
    if (snapshot.value.pending?.action === 'answer') {
      const record = this.pendingRecord(snapshot.value, session.threadId);
      const cancelled = await this.cancellation(record);
      if (cancelled?.answerRejection) {
        await this.checkAnswerRejection(record, cancelled);
        snapshot = await session.finishQuestionRejection(record.requestId, cancelled.answerRejection);
      }
    }
    if (snapshot.value.pending && !snapshot.value.unknown) {
      snapshot = await this.operationStore.transaction(session.threadId, value => {
        if (!value || value.bindingId !== this.bindingId || !samePath(value.cwd, session.entry.cwd)) throw fail('OPERATION_BINDING_CHANGED');
        if (!value.pending || value.unknown) return undefined;
        const pending = { ...value.pending, state: 'unknown', code: 'CONTROL_RESTARTED' };
        return { ...value, pending, unknown: true, lastAction: { requestId: pending.requestId, action: pending.action, state: 'unknown', code: pending.code }, updatedAt: this.now() };
      });
    }
    if (session.closed || this.closed) return;
    session.applyStoredOperation(snapshot.value);
    if (session.pending) this.requests.set(session.pending.requestId, session.pending);
    session.emitState();
  }
  async restoreSelectedSessions() {
    for (const snapshot of await this.operationStore.list()) {
      this.requireOpen(); const value = snapshot.value;
      if (value.bindingId !== this.bindingId) continue;
      try {
        const entry = await this.confirmThreadMetadata(value.threadId, value.cwd, true);
        if (!entry) continue;
        await this.selectEntry(entry); this.restoreFailures.delete(value.threadId);
      } catch (failure) {
        this.requireOpen();
        // One deleted or temporarily unreadable selection must not hide every
        // healthy conversation. Retain its operation record, including pending
        // input, so a later explicit selection still has to reconcile it.
        this.restoreFailures.set(value.threadId, codeOf(failure, 'CODEX_RESTORE_UNAVAILABLE'));
      }
    }
  }
  catalog() {
    const run = this.catalogChain.then(async () => {
      if (!this.config || this.closed || !this.initialized || this.desktopRunning === false) return this.catalogView();
      const startedRevisions = new Map(this.entryRevisions);
      try {
        await this.verify('identifyRead');
        if (!this.toolsKnown) {
          try {
            const tools = typeof this.client.listTools === 'function' ? (await this.client.listTools()).tools : null;
            if (typeof this.client.listTools === 'function' && !Array.isArray(tools)) throw fail('CODEX_TOOLS_INVALID');
            this.supportsSend = tools ? tools.some(tool => tool?.name === 'send_message_to_thread') : typeof this.client.sendMessageToThread === 'function';
            this.supportsThreadNavigation = typeof this.client.navigateToThread === 'function' &&
              (!tools || tools.some(tool => tool?.name === 'navigate_to_codex_page'));
            this.supportsCreate = typeof this.creationControl === 'function';
            this.toolsKnown = true;
          } catch {
            this.supportsSend = false; this.supportsCreate = false; this.supportsThreadNavigation = false;
          }
        }
        const [threads, projects, permission] = await Promise.all([this.client.listThreads({ limit: 50 }),
          Promise.resolve().then(() => this.client.listProjects()).catch(() => null),
          Promise.resolve().then(() => this.readCreationPermissions()).catch(() => null)]);
        this.requireOpen();
        if (!object(threads) || !Array.isArray(threads.threads) || (threads.pinnedThreads !== undefined && !Array.isArray(threads.pinnedThreads))) {
          throw fail('CODEX_CATALOG_INVALID');
        }
        const entries = catalogEntries([...(threads.pinnedThreads || []), ...threads.threads]);
        const selectedProjects = new Map();
        const hasProjects = Array.isArray(projects?.projects);
        for (const value of hasProjects ? projects.projects : []) {
          if (!object(value) || value.hostId !== 'local' || typeof value.projectId !== 'string' || !value.projectId || value.projectId.length > 512) continue;
          let cwd; try { cwd = localPath(value.path); } catch { continue; }
          selectedProjects.set(value.projectId, { id: value.projectId, cwd, name: label(value.label || value.name, path.basename(cwd)) });
        }
        // An exact thread read may finish while this older, broader directory
        // request waits for projects or creation permissions. Keep that newer
        // identity rather than reverting its workspace from the old snapshot.
        for (const [threadId, current] of this.entries) {
          if ((this.entryRevisions.get(threadId) || 0) > (startedRevisions.get(threadId) || 0)) entries.set(threadId, current);
        }
        this.entries = entries; this.projects = selectedProjects; this.errorCode = null; this.available = true;
        this.creationPermission = this.toolsKnown && hasProjects && permission?.source === 'codex-desktop-selection' && permission.verified === true &&
          permission.available === true && ['full-access', 'default', 'read-only'].includes(permission.mode) ? { ...permission } : unknownCreationPermission();
        this.hasMoreHint = threads.threads.length >= 50;
      } catch (error) { this.available = false; this.errorCode = codeOf(error, 'CODEX_CATALOG_UNAVAILABLE'); }
      return this.catalogView();
    });
    this.catalogChain = run.catch(() => {}); return run;
  }
  select(threadId) {
    return this.serial(async () => {
      const target = id(threadId), known = this.entries.get(target) || this.historyEntries.get(target) || this.sessions.get('codex-' + target)?.entry;
      if (this.available && this.desktopRunning !== false && known && typeof this.client.readThread === 'function') {
        await this.verify('identifyRead');
        const entry = { ...await this.readThreadMetadata(target), updatedAt: known.updatedAt ?? null };
        this.requireOpen();
        if (this.desktopRunning === false) throw fail('CODEX_DESKTOP_UNAVAILABLE', '原桌面已退出，未切换会话。');
        if (this.entries.has(target)) {
          this.entryRevisions.set(target, (this.entryRevisions.get(target) || 0) + 1);
          this.entries.set(target, entry);
        }
        return this.openConversation(entry);
      }
      const catalog = await this.catalog(); this.requireOpen();
      if (!catalog.available) throw fail('CODEX_DESKTOP_UNAVAILABLE', '原应用会话目录不可用。');
      let entry = this.entries.get(target);
      if (!entry && typeof this.client.readThread === 'function') {
        // A saved link can outlive both catalog caches. Only the original
        // desktop can confirm that the UUID still exists on this host.
        await this.verify('identifyRead');
        try { entry = await this.readThreadMetadata(target); }
        catch (error) { if (error.code !== 'THREAD_NOT_FOUND') throw error; }
        this.requireOpen();
        if (this.desktopRunning === false) throw fail('CODEX_DESKTOP_UNAVAILABLE');
      }
      if (!entry) throw fail('CODEX_THREAD_NOT_LISTED', '桌面没有这个本机会话。', 404);
      return this.openConversation(entry);
    });
  }

  async openConversation(entry) {
    const profileId = 'codex-' + entry.id;
    let session, localFailure;
    try { session = await this.selectEntry(entry); }
    catch (error) { localFailure = error; }
    this.requireOpen();
    if (session?.reader && session.info().capabilities.read && (session.history.length || !session.caughtUp)) {
      this.removeHistoryView(profileId);
      return session;
    }
    // The fallback only reads this exact UUID from the verified desktop. It
    // never uses another rollout, changes a receipt, or supplies input rights.
    if (this.available && this.desktopRunning !== false && typeof this.client.readThread === 'function') {
      try {
        await this.verify('identifyRead');
        const { readCodexDesktopHistory } = require('./codex-desktop-history.cjs');
        const history = await readCodexDesktopHistory(this.client, entry.id);
        this.requireOpen();
        if (this.desktopRunning === false) throw fail('CODEX_DESKTOP_UNAVAILABLE');
        if (session?.reader && !session.closed && !session.errorCode && !history.events.length && !history.truncated && !history.noPublicText) {
          this.removeHistoryView(profileId);
          return session;
        }
        const primary = this.sessions.get(profileId);
        const view = new CodexHistoryView(entry, history, this.isThreadProtected(entry.id));
        this.removeHistoryView(profileId);
        this.historyViews.set(profileId, view);
        primary?.emit('reset', { code: 'CODEX_HISTORY_SOURCE_CHANGED', threadId: entry.id });
        primary?.emit('replaced');
        if (primary && !primary.closed) {
          const resume = () => {
            if (primary.reader && primary.history.length && primary.info().capabilities.read && this.historyViews.get(profileId) === view) {
              this.removeHistoryView(profileId);
            }
          };
          primary.on('state', resume);
          primary.on('transcript', resume);
          view.once('close', () => { primary.off('state', resume); primary.off('transcript', resume); });
        }
        return view;
      } catch (error) {
        this.requireOpen();
        if (error.code !== 'CODEX_DESKTOP_HISTORY_UNAVAILABLE') throw error;
        if (this.historyViews.has(profileId)) return this.historyViews.get(profileId);
        // A missing rollout plus a failed desktop read is not an empty chat.
        if (session && !session.reader && !session.errorCode) throw error;
        if (!session && !localFailure) throw error;
      }
    }
    if (localFailure) throw localFailure;
    return session;
  }

  async selectEntry(entry) {
    this.requireOpen();
    const previous = this.sessions.get('codex-' + entry.id);
    if (previous && !previous.closed && previous.entry.cwd && entry.cwd && samePath(previous.entry.cwd, entry.cwd)) {
      if (!['SESSION_IDENTITY_MISMATCH', 'CODEX_WORKSPACE_UNVERIFIED'].includes(previous.errorCode)) {
        previous.entry = { ...previous.entry, ...entry };
        await previous.pump(); return previous;
      }
      await previous.close();
    }
    const existing = await this.operationStore.read(entry.id);
    if ((previous?.entry.cwd && !samePath(previous.entry.cwd, entry.cwd)) || (existing.value && !samePath(existing.value.cwd, entry.cwd))) {
      return this.migrateWorkspace(entry, previous, { allowInitialOrigin: !existing.value });
    }
    let session, preloaded = false;
    if (!existing.value) {
      session = new CodexDesktopSession(this, entry);
      await session.pump(); this.requireOpen();
      for (let attempt = 0; attempt < 4 && session.reader && !session.errorCode && !session.caughtUp && !session.reader.workspaceSnapshot().threadId; attempt++) await session.pump();
      preloaded = true;
      if (session.errorCode === 'SESSION_IDENTITY_MISMATCH') {
        this.sessions.set(session.id, session);
        return session;
      }
      if (session.errorCode === 'CODEX_WORKSPACE_UNVERIFIED') {
        // Do not persist the current cwd as a legacy origin before checking an
        // already-moved thread. A transient proof failure must remain retryable.
        this.sessions.set(session.id, session);
        try { return await this.migrateWorkspace(entry, session, { allowInitialOrigin: true }); }
        catch (error) { if (error.code !== 'CODEX_WORKSPACE_UNVERIFIED') throw error; return session; }
      }
      if (session.reader && !session.reader.workspaceSnapshot().threadId) {
        await session.close(); throw fail('CODEX_WORKSPACE_UNVERIFIED');
      }
    }
    const selected = await this.ensureSelection(entry);
    if (session && selected?.value.transcriptBinding) { await session.close(); session = null; preloaded = false; }
    session ||= new CodexDesktopSession(this, { ...entry, ...(selected?.value.transcriptBinding ? { transcriptBinding: selected.value.transcriptBinding } : {}) });
    this.sessions.set(session.id, session);
    await session.initialize({ skipInitialPump: preloaded });
    if (session.entry.transcriptBinding) await session.pump({ drain: true });
    this.requireOpen();
    if (session.errorCode === 'CODEX_WORKSPACE_UNVERIFIED' && !session.entry.transcriptBinding) {
      // A first selection can happen after the desktop has already moved. The
      // ordinary reader stays strict; only full workspace evidence can recover.
      try { return await this.migrateWorkspace(entry, session); }
      catch (error) { if (error.code !== 'CODEX_WORKSPACE_UNVERIFIED') throw error; }
    }
    return session;
  }

  async verifyWorkspaceMetadata(entry) {
    if (typeof this.client.readThread !== 'function') throw fail('CODEX_WORKSPACE_UNVERIFIED');
    const result = await this.client.readThread({ threadId: entry.id, hostId: 'local', includeOutputs: false, turnLimit: 1, maxOutputCharsPerItem: 1 });
    this.requireOpen(); const metadata = result?.thread;
    if (!metadata || metadata.id !== entry.id || metadata.hostId !== 'local' ||
        !samePath(localPath(metadata.cwd), entry.cwd)) throw fail('CODEX_WORKSPACE_UNVERIFIED');
    const listed = this.entries.get(entry.id);
    if (listed && !samePath(listed.cwd, entry.cwd)) throw fail('CODEX_WORKSPACE_CHANGED');
  }

  async migrateWorkspace(entry, previous, { allowInitialOrigin = false } = {}) {
    // Stop and drain only this old reader before any durable migration. A late
    // pump must not replace the new workspace's operation state or receipts.
    const observedOrigin = previous?.reader?.workspaceSnapshot().originCwd;
    const previousCheckpoint = previous ? await previous.close({ checkpoint: true }) : null;
    previous?.emit('replaced');
    const saved = await this.operationStore.read(entry.id);
    if (allowInitialOrigin ? Boolean(saved.value) : !saved.value) throw fail('CODEX_WORKSPACE_CHANGED');
    await this.verify('identifyRead'); await this.verifyWorkspaceMetadata(entry);
    const { file, continuations } = await findTranscriptSegments(this.config.transcriptRoot, entry.id);
    if (!file) throw fail('CODEX_WORKSPACE_UNVERIFIED');
    const original = saved.value?.transcriptBinding;
    if ((original && !samePath(original.file, file)) || (previousCheckpoint && !samePath(previousCheckpoint.file, file))) throw fail('CHECKPOINT_MISMATCH');
    const origin = original?.cwd || saved.value?.cwd || observedOrigin;
    if (!origin) throw fail('CODEX_WORKSPACE_UNVERIFIED');
    const reader = createTranscriptReader({ root: this.config.transcriptRoot, file, provider: 'codex', sourceId: 'codex-' + entry.id,
      expectedSession: { id: entry.id, cwd: origin }, continuations: async () => continuations });
    const drain = async () => {
      for (let attempt = 0; attempt < 64; attempt++) {
        const result = await reader.readNew();
        if (result.reset) throw fail('CHECKPOINT_MISMATCH');
        if (result.warnings.some(item => item.code !== 'READ_LIMIT_REACHED')) throw fail('CODEX_WORKSPACE_UNVERIFIED');
        if (!result.warnings.some(item => item.code === 'READ_LIMIT_REACHED')) {
          const evidence = reader.workspaceSnapshot();
          if (!evidence.valid || !evidence.complete || evidence.threadId !== entry.id ||
              !samePath(evidence.originCwd, origin)) throw fail('CODEX_WORKSPACE_UNVERIFIED');
          if (saved.value && !evidence.history.some(cwd => samePath(cwd, saved.value.cwd)) &&
              !(original && await sameRegisteredWorktreeFamily(origin, saved.value.cwd))) throw fail('CODEX_WORKSPACE_UNVERIFIED');
          // The desktop can attach a registered worktree before the next turn
          // records it. Its existing history may open now. workspaceReady()
          // still requires the new turn context before enabling any input.
          const recordedWorkspace = evidence.latestCwd || origin;
          if (!samePath(recordedWorkspace, entry.cwd) && !await sameRegisteredWorktreeFamily(recordedWorkspace, entry.cwd)) {
            throw fail('CODEX_WORKSPACE_UNVERIFIED');
          }
          return evidence;
        }
      }
      throw fail('CODEX_WORKSPACE_UNVERIFIED');
    };
    let selected;
    try {
      if (original) await reader.verifyContinuity(original);
      if (previousCheckpoint) await reader.verifyContinuity(previousCheckpoint);
      await drain();
      selected = await this.operationStore.transaction(entry.id, async (value, { digest }) => {
        this.requireOpen();
        if (digest !== saved.digest || (allowInitialOrigin ? Boolean(value) : !value)) throw fail('CODEX_WORKSPACE_CHANGED');
        await this.verify('identifyRead'); await this.verifyWorkspaceMetadata(entry);
        const current = await findTranscriptSegments(this.config.transcriptRoot, entry.id);
        if (!current.file || !samePath(current.file, file)) throw fail('CHECKPOINT_MISMATCH');
        if (current.continuations.length !== continuations.length ||
            current.continuations.some((item, index) => !samePath(item, continuations[index]))) throw fail('CODEX_WORKSPACE_CHANGED');
        const evidence = await drain();
        const transcriptBinding = { ...await reader.continuity(), cwd: evidence.originCwd, file };
        const base = value || { version: 1, threadId: entry.id, createdAt: this.now(), pending: null, unknown: false, lastAction: null };
        const pending = base.pending && !base.unknown ? { ...base.pending, state: 'unknown', code: 'WORKSPACE_CHANGED' } : base.pending;
        return { ...base, cwd: entry.cwd, transcriptBinding, bindingId: this.bindingId, title: entry.title,
          pending, unknown: base.unknown || Boolean(pending?.state === 'unknown'), updatedAt: this.now() };
      });
    } finally { await reader.close(); }
    this.requireOpen();
    const session = new CodexDesktopSession(this, { ...entry, transcriptBinding: selected.value.transcriptBinding });
    this.sessions.set(session.id, session);
    await session.initialize(); await session.pump({ drain: true }); this.requireOpen(); return session;
  }
  validateRequestId(requestId) {
    if (typeof requestId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(requestId)) throw fail('INVALID_REQUEST_ID', '需要有效请求编号。', 400);
  }
  descriptor(action, targetThreadId, text, requestId, extra = {}) {
    this.validateRequestId(requestId);
    return { version: 1, requestId, action, targetThreadId, textHash: HASH(text), extraHash: HASH(JSON.stringify(extra)),
      bindingHash: HASH(JSON.stringify([this.config.callerThreadId, this.config.binding, this.config.transcriptRoot])) };
  }
  sameRequest(a, b) {
    for (const key of ['version', 'requestId', 'action', 'targetThreadId', 'textHash', 'extraHash', 'bindingHash']) {
      if (a?.[key] !== b[key]) throw fail('REQUEST_ID_CONFLICT', '请求编号已用于不同内容、动作或目标。');
    }
  }
  async ensureReceiptRoot() {
    await plainDirectory(this.projectRoot);
    let directory = this.projectRoot;
    for (const segment of ['.aimix-local', 'codex-receipts']) {
      directory = path.join(directory, segment);
      try { await fs.mkdir(directory, { mode: 0o700 }); } catch (error) { if (error.code !== 'EEXIST') throw error; }
      const metadata = await fs.lstat(directory);
      if (!metadata.isDirectory() || metadata.isSymbolicLink() || !samePath(await fs.realpath(directory), directory)) throw fail('RECEIPT_PATH_UNSAFE', '请求凭据目录不能包含链接。');
    }
    return assertPrivateDirectory(this.projectRoot, 'codex-receipts');
  }
  async existing(descriptor) {
    await this.assertNotCancelled(descriptor, { reportAnswerRejection: true });
    const cached = this.requests.get(descriptor.requestId);
    if (cached) { this.sameRequest(cached, descriptor); return cached; }
    await this.ensureReceiptRoot();
    let snapshot;
    try { snapshot = await readPrivateJsonSnapshot(this.projectRoot, 'codex-receipts/' + HASH(descriptor.requestId) + '.json', { optional: true, maxBytes: 16384 }); }
    catch { throw fail('CONTROL_OUTCOME_UNKNOWN', '已有请求记录无法安全核对，禁止重发。', 409, true); }
    if (!snapshot) return null;
    this.sameRequest(snapshot.value, descriptor);
    const value = { ...descriptor, state: 'unknown', code: 'REQUEST_ALREADY_RECORDED', since: this.now() };
    this.requests.set(descriptor.requestId, value); return value;
  }
  async cancellation(descriptor) {
    await this.ensureReceiptRoot();
    const cancelled = await readPrivateJsonSnapshot(this.projectRoot, 'codex-receipts/' + HASH(descriptor.requestId) + '.cancelled.json', { optional: true, maxBytes: 4096 });
    if (!cancelled) return null;
    const value = cancelled.value;
    if (value?.version !== 1 || value.state !== 'cancelled' || value.requestId !== descriptor.requestId || value.targetThreadId !== descriptor.targetThreadId) {
      throw fail('REQUEST_ID_CONFLICT', '请求编号已被其他目标使用。');
    }
    return value;
  }
  async checkAnswerRejection(descriptor, value) {
    if (descriptor.action !== 'answer' || typeof value.answerRejection !== 'string' || !/^[A-Z][A-Z0-9_]{0,79}$/.test(value.answerRejection)) throw fail('REQUEST_ID_CONFLICT');
    const original = await readPrivateJsonSnapshot(this.projectRoot, 'codex-receipts/' + HASH(descriptor.requestId) + '.json', { maxBytes: 16384 });
    this.sameRequest(original.value, descriptor);
  }
  async assertNotCancelled(descriptor, { reportAnswerRejection = false } = {}) {
    const value = await this.cancellation(descriptor);
    if (!value) return;
    if (reportAnswerRejection && value.answerRejection) {
      await this.checkAnswerRejection(descriptor, value);
      throw notSubmitted('answer', { code: value.answerRejection });
    }
    throw fail('REQUEST_CANCELLED', '该请求编号已核对并封存，迟到的请求不会执行。');
  }
  async cancelRequest(threadId, requestId, answerRejection) {
    this.validateRequestId(requestId);
    const root = await this.ensureReceiptRoot();
    const existing = await readPrivateJsonSnapshot(this.projectRoot, 'codex-receipts/' + HASH(requestId) + '.json', { optional: true, maxBytes: 16384 });
    if (answerRejection !== undefined && (existing?.value.action !== 'answer' || typeof answerRejection !== 'string' || !/^[A-Z][A-Z0-9_]{0,79}$/.test(answerRejection))) throw fail('REQUEST_ID_CONFLICT');
    if ((threadId === null && !existing) || existing && (existing.value?.requestId !== requestId || existing.value.targetThreadId !== threadId ||
        !(threadId === null ? existing.value.action === 'create' : ['send', 'stop', 'answer'].includes(existing.value.action)))) {
      throw fail('REQUEST_ID_CONFLICT', '请求编号属于其他目标或动作。');
    }
    const relative = 'codex-receipts/' + HASH(requestId) + '.cancelled.json';
    const file = path.join(root, HASH(requestId) + '.cancelled.json');
    let handle;
    try {
      handle = await fs.open(file, 'wx', 0o600);
      await handle.writeFile(JSON.stringify({ version: 1, requestId, targetThreadId: threadId,
        bindingId: this.bindingId, state: 'cancelled', ...(answerRejection ? { answerRejection } : {}), registeredAt: this.now() }) + '\n', 'utf8');
      await handle.sync();
    } catch (error) {
      if (error.code !== 'EEXIST') throw fail('REQUEST_DURABILITY_FAILED', '请求编号尚未持久封存，未恢复输入。');
      const previous = await readPrivateJsonSnapshot(this.projectRoot, relative, { maxBytes: 4096 });
      if (previous.value?.version !== 1 || previous.value.state !== 'cancelled' || previous.value.requestId !== requestId || previous.value.targetThreadId !== threadId) throw fail('REQUEST_ID_CONFLICT');
    } finally { await handle?.close(); }
  }
  async reserve(descriptor, extra = {}) {
    const root = await this.ensureReceiptRoot(); this.requireOpen();
    const file = path.join(root, HASH(descriptor.requestId) + '.json');
    let handle;
    try {
      handle = await fs.open(file, 'wx', 0o600);
      await handle.writeFile(JSON.stringify({ ...descriptor, state: 'reserved', registeredAt: this.now(),
        ...(extra.expectedTurnId ? { expectedTurnId: extra.expectedTurnId } : {}) }) + '\n', 'utf8');
      await handle.sync();
    } catch (error) {
      if (error.code === 'EEXIST') { const existing = await this.existing(descriptor); if (existing) return existing; }
      throw fail('REQUEST_DURABILITY_FAILED', '请求没有得到持久登记，未继续发送。', 409, true);
    } finally { await handle?.close(); }
    const result = { ...descriptor, ...extra, state: 'reserved', code: 'REQUEST_RESERVED', since: this.now() };
    this.requests.set(descriptor.requestId, result); return result;
  }
  async inspectCreatedConversation(entry, { prompt, permission, project, startedAt }) {
    if (project && !samePath(entry.cwd, project.cwd)) return null;
    const file = await findTranscript(this.config.transcriptRoot, entry.id);
    if (!file) return null;
    const stat = await fs.stat(file);
    // A formerly hidden old chat becoming visible is not proof of creation.
    if (stat.birthtimeMs + 2000 < startedAt) return null;
    const reader = createTranscriptReader({ root: this.config.transcriptRoot, file, provider: 'codex', sourceId: 'codex-' + entry.id,
      expectedSession: { id: entry.id, cwd: entry.cwd }, delegationSourceThreadId: this.config.callerThreadId });
    try {
      for (let n = 0; n < 8; n++) {
        const batch = await reader.readNew();
        if (batch.reset) throw fail('READ_SOURCE_REPLACED');
        if (!batch.warnings.some(warning => warning.code === 'READ_LIMIT_REACHED')) break;
      }
      const evidence = reader.creationSnapshot();
      if (evidence.source !== 'codex-native-creation' || evidence.firstPromptHash !== HASH((normalizeCodexUserText(prompt) || '').trim())) return null;
      const actual = evidence.permission;
      if (!actual.available || !actual.verified) return null;
      if (actual.mode !== permission.mode) throw fail('CODEX_PERMISSION_MISMATCH', '新会话首回合实际权限与所选权限不一致。');
      return { entry, permission: actual };
    } finally { await reader.close(); }
  }
  create({ requestId, prompt, title, projectId } = {}) {
    return this.serial(async () => {
      validateText(prompt);
      if (title !== undefined && (typeof title !== 'string' || !title.trim() || title.length > 160 || /[\u0000-\u001f]/.test(title))) throw fail('INVALID_TITLE', '对话名称无效。', 400);
      if (projectId !== undefined && (typeof projectId !== 'string' || !projectId || projectId.length > 512)) throw fail('INVALID_PROJECT', '需要明确选择本地项目。', 400);
      const descriptor = this.descriptor('create', null, prompt, requestId, { title: title ?? null, projectId: projectId ?? null });
      const existing = await this.existing(descriptor); this.requireOpen();
      if (existing) {
        if (existing.state === 'confirmed' && existing.resolvedThreadId) return { session: this.sessions.get('codex-' + existing.resolvedThreadId), threadId: existing.resolvedThreadId, deduplicated: true };
        throw fail('CONTROL_OUTCOME_UNKNOWN', '该新建请求结果未知，禁止再次创建。', 409, true);
      }
      const catalog = await this.catalog(); this.requireOpen();
      if (!catalog.canCreate) throw fail('CODEX_CREATE_UNAVAILABLE', '原桌面应用当前不能创建对话。');
      if (projectId !== undefined && !this.projects.has(projectId)) throw fail('INVALID_PROJECT', '只能使用目录中明确列出的本地项目。', 400);
      await this.verify('identifyRead'); this.requireOpen();
      const permission = { ...this.creationPermission };
      const project = projectId === undefined ? null : this.projects.get(projectId);
      const receipt = await this.reserve(descriptor);
      if (receipt.state !== 'reserved') throw fail('CONTROL_OUTCOME_UNKNOWN', '新建请求已登记，禁止重复。', 409, true);
      try {
        this.requireOpen();
        const threadsBeforeCreate = new Set(this.entries.keys());
        const startedAt = Date.now();
        const result = await this.creationControl({ operation: 'create', binding: this.config.binding, requestId, prompt,
          expectedPromptHash: HASH(prompt), expectedPermission: permission.mode,
          project: project ? { id: project.id, name: project.name, path: project.cwd } : null }, { pythonPath: this.config.pythonPath });
        this.requireOpen();
        if (result?.ok === false && result.uncertain === false && result.submitted === false) {
          await this.cancelRequest(null, requestId);
          receipt.state = 'cancelled'; receipt.code = codeOf(result, 'DESKTOP_CREATE_NOT_SUBMITTED');
          const message = ({ CREATE_EXISTING_DRAFT: '原 Codex 窗口有未发送草稿，已保留；请先处理该草稿后再新建。',
            CREATE_PERMISSION_MISMATCH: '原 Codex 新建页权限与保存的选择不一致，未发送首条任务。',
            CREATE_PERMISSION_UNCONFIRMED: '原 Codex 新建页权限尚未确认，未发送首条任务。',
            CREATE_URI_TOO_LONG: '首条消息编码后过长，请缩短后再新建；原文已保留。' })[receipt.code] || '原 Codex 新建页面暂未准备好，首条任务未发送，草稿已保留。';
          const rejected = fail(receipt.code, message); rejected.notSubmitted = true; throw rejected;
        }
        this.checkIdentity(result);
        if (result.code !== 'CODEX_UI_CREATE_SUBMITTED' || result.submitted !== true || result.expectedPromptHash !== HASH(prompt) ||
            result.permission?.verified !== true || result.permission.mode !== permission.mode ||
            (project && (result.project?.id !== project.id || result.project.verified !== true || !samePath(result.project.path, project.cwd))) ||
            (!project && result.project !== null)) throw fail('DESKTOP_CREATE_UNKNOWN');
        let matched = null;
        for (let attempt = 0; attempt < this.creationAttempts; attempt++) {
          await this.catalog(); this.requireOpen();
          const candidates = [...this.entries.values()].filter(entry => entry.id !== this.config.callerThreadId && !threadsBeforeCreate.has(entry.id));
          if (candidates.length > 12) throw fail('CREATED_THREAD_IDENTITY_INVALID');
          const matches = [];
          for (const candidate of candidates) {
            const checked = await this.inspectCreatedConversation(candidate, { prompt, permission, project, startedAt });
            if (checked) matches.push(checked);
          }
          if (matches.length > 1) throw fail('CREATED_THREAD_IDENTITY_INVALID');
          if (matches.length === 1) { matched = matches[0]; break; }
          if (attempt + 1 < this.creationAttempts) await this.creationWait();
        }
        if (!matched) throw fail('CREATED_THREAD_UNCONFIRMED');
        const threadId = matched.entry.id;
        let entry = matched.entry;
        if (title?.trim()) {
          await this.client.setThreadTitle({ threadId, title: title.trim() });
          this.requireOpen(); entry = { ...entry, title: title.trim() }; this.entries.set(threadId, entry);
        }
        const session = await this.selectEntry(entry);
        await session.pump({ drain: true });
        if (session.info().control.permission?.mode !== permission.mode || !session.info().control.permission?.verified) throw fail('CODEX_PERMISSION_MISMATCH');
        receipt.state = 'confirmed'; receipt.code = 'DESKTOP_CONVERSATION_CREATED'; receipt.resolvedThreadId = threadId;
        return { session, threadId, requestId, code: receipt.code };
      } catch (error) {
        if (error.notSubmitted) throw error;
        receipt.state = 'unknown'; receipt.code = codeOf(error, 'DESKTOP_CREATE_UNKNOWN');
        throw fail('CONTROL_OUTCOME_UNKNOWN', '新建结果未知，禁止重复新建；请核对原应用会话目录。', 409, true);
      }
    });
  }
  async close() {
    if (this.closePromise) return this.closePromise;
    this.closed = true; this.available = false; this.historyEntries.clear();
    const sessions = [...this.sessions.values()];
    for (const session of sessions) { session.closed = true; clearInterval(session.timer); }
    for (const key of this.historyViews.keys()) this.removeHistoryView(key);
    this.client?.close();
    this.closePromise = (async () => { await this.chain; await this.catalogChain; await Promise.all(sessions.map(session => session.close())); })();
    return this.closePromise;
  }
}

module.exports = { findTranscriptSegments, CodexDesktopManager, CodexDesktopSession, loadCodexDesktopConfig, validateCodexDesktopConfig };
