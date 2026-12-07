'use strict';

const path = require('node:path');
const { ClaudeDirectControlSession } = require('./claude-direct-control-session.cjs');
const { validatePendingSelection, assertPendingProcessSnapshot } = require('./pal-preflight.cjs');
const { readRegistryFile } = require('./pal-read-only-session.cjs');
const { loadReadSources } = require('./read-only-session.cjs');
const { bindClaudeControl } = require('./claude-binding.cjs');
const { findResumableConversation } = require('./claude-conversations.cjs');
const { BridgeError } = require('./errors.cjs');
const crypto = require('node:crypto');
const FIELDS = ['profileId', 'phase', 'pid', 'createdAt', 'executable', 'configDir', 'sessionFile', 'sessionId'];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const hash = value => crypto.createHash('sha256').update(value).digest('hex');
const equal = (a, b) => typeof a === 'string' && typeof b === 'string' && path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
const fail = (code, message, status = 409) => new BridgeError(code, message, status);
const codeOf = error => /^[A-Z][A-Z0-9_]{0,63}$/.test(error?.code || '') ? error.code : 'CONTROL_STATE_UNAVAILABLE';

// A blank original CLI is a process/session binding, not a pretend transcript.
// No file is created in Claude's directories. The first actual log is latched
// by the private reader ledger before a normal persistent binding is installed.
class ClaudePendingSession extends ClaudeDirectControlSession {
  constructor(candidate, options = {}) {
    if (candidate?.phase !== 'awaiting-transcript' || candidate.sessionFile !== null || typeof candidate.cwd !== 'string' || !path.isAbsolute(candidate.cwd)) {
      throw fail('INVALID_PENDING_SESSION', '空白 CLI 需要明确的原进程、会话与工作目录。');
    }
    const binding = Object.fromEntries(FIELDS.map(key => [key, candidate[key]]));
    const rawRegistry = options.readRegistry || readRegistryFile;
    let session, reader;
    super(binding, { ...options, allowPendingTranscript: true,
      validateSelection: options.validateSelection || (value => validatePendingSelection(value, { profileId: candidate.profileId })),
      assertProcessSnapshot: assertPendingProcessSnapshot,
      readRegistry: async (file, current) => {
        const value = await rawRegistry(file, current);
        if (current.phase === 'awaiting-transcript' && session && !session.projectSwitchInFlight &&
            !(session.pending?.action === 'select-project' && session.pending.state === 'unknown')) {
          const registered = await session.projectCatalog.registry();
          if (!equal(registered.cwd, session.pendingCwd)) throw fail('PENDING_WORKSPACE_CHANGED', '原 CLI 工作目录已变化，未向未核对的项目输入。');
        }
        return value;
      },
      createReader: () => {
        reader = (options.createFirstReader || require('./claude-first-transcript.cjs').createFirstTranscriptReader)({
          projectRoot: options.projectRoot, profileId: candidate.profileId, configDir: candidate.configDir, sessionId: candidate.sessionId,
          sourceId: candidate.profileId, cwd: session.pendingCwd, onFile: file => session.promote(file) });
        return reader;
      } });
    session = this;
    this.pendingCwd = candidate.cwd; this.projectSwitchInFlight = false; this.originalReader = () => reader;
    this.pythonPath = options.pythonPath;
    this.firstInputRequestId = null;
    this.bindPending = options.bindPending || bindClaudeControl;
    this.loadPendingSources = options.loadPendingSources || loadReadSources;
    this.rawRegistry = rawRegistry;
    this.findResumable = options.findResumable || findResumableConversation;
    // The CLI loads the whole log before it reports the resumed conversation.
    this.resumeAttempts = options.resumeAttempts ?? 75;
    this.resumeRequest = null;
  }

  info() {
    const value = super.info();
    const waiting = this.binding?.phase === 'awaiting-transcript' || (!this.binding && this.initialBinding?.phase === 'awaiting-transcript');
    return { ...value, capabilities: { ...value.capabilities, write: value.capabilities.write && !(waiting && this.firstInputRequestId),
      resume: value.capabilities.command === true && waiting && !this.firstInputRequestId && !this.originalReader?.()?.state?.().seen },
      control: { ...value.control, firstTranscriptPending: waiting, firstInputAwaitingLog: Boolean(waiting && this.firstInputRequestId) } };
  }

  async initializeOnce() {
    const saved = await this.operationStore.read(this.initialBinding.sessionId);
    this.firstInputRequestId = saved.value?.firstInputRequestId || null;
    return super.initializeOnce();
  }

  operationValue() { return { ...super.operationValue(), firstInputRequestId: this.firstInputRequestId || null }; }

  send(text, requestId) {
    if (this.binding?.phase === 'awaiting-transcript' && this.firstInputRequestId && requestId !== this.firstInputRequestId && String(text).trim() !== '/usage') {
      return Promise.reject(fail('FIRST_MESSAGE_AWAITING_LOG', '首条输入已经尝试提交，需等待原会话日志出现，不能再次使用空白会话入口。'));
    }
    return super.send(text, requestId);
  }

  // Reopens a closed conversation in this still-blank window with the CLI's own
  // `/resume <id>`. Only a log of this account and project that no running CLI
  // holds qualifies. The window manager then binds this exact process to it
  // afresh; any other session change of this process stays a failure.
  resume({ requestId, sessionId } = {}) {
    return this.lock(async () => {
      this.requireToken(); await this.flushPersistence();
      if (typeof sessionId !== 'string' || !UUID.test(sessionId)) throw fail('RESUME_TARGET_INVALID', '需要明确的会话编号。', 400);
      const target = sessionId.toLowerCase(), text = '/resume ' + target;
      const descriptor = this.descriptor('resume', text, requestId);
      const previous = await this.existing(descriptor);
      if (previous) return { ...this.responseFor(previous, true), sessionId: target, resumed: previous.state === 'confirmed' };
      if (this.binding.phase !== 'awaiting-transcript' || this.firstInputRequestId || this.originalReader()?.state().seen) {
        throw fail('RESUME_REQUIRES_BLANK_WINDOW', '只能在还没有对话的新窗口中恢复会话。');
      }
      if (this.pending || this.unknown || this.controlFault || this.panel) throw fail('CONTROL_ACTION_PENDING', '请先核对当前未确认操作，再恢复会话。');
      if (target === this.binding.sessionId.toLowerCase()) throw fail('RESUME_TARGET_INVALID', '这个窗口已经是所选会话。', 400);
      const candidate = async () => {
        const registered = await this.projectCatalog.registry();
        if (!equal(registered.cwd, this.pendingCwd)) throw fail('PENDING_WORKSPACE_CHANGED', '原 CLI 工作目录已变化，未恢复会话。');
        return this.findResumable({ configDir: this.binding.configDir, sessionId: target, cwd: registered.cwd });
      };
      await candidate();
      await this.prepare('idle');
      // Check again right before reserving the one fixed command.
      await candidate();
      const record = await this.reserve(descriptor);
      if (record.state !== 'reserved') return { ...this.responseFor(record, true), sessionId: target, resumed: record.state === 'confirmed' };
      this.resumeRequest = { requestId, sessionId: target, settled: false };
      try {
        await this.beforeInput(record); this.requireToken();
        const native = await this.native(this.request('send', { text, submit: true }));
        this.checkNative(native, 'INPUT_QUEUED');
        if (native.acknowledged !== false || native.eventsWritten !== (text.length + 1) * 2 || native.submitted !== true) throw fail('NATIVE_INPUT_UNCONFIRMED', '恢复会话命令入队情况未确认。');
        record.state = 'queued'; record.code = 'RESUME_QUEUED'; record.since = this.now();
        this.lastAction = this.actionView(record); await this.persist(); await this.flushPersistence();
        await this.observeResume(target);
        record.state = 'confirmed'; record.code = 'CONVERSATION_RESUMED';
        this.pending = null; this.lastAction = this.actionView(record);
        await this.persist(); await this.flushPersistence();
        this.resumeRequest.settled = true; this.state();
        return { ...this.responseFor(record), sessionId: target, resumed: true };
      } catch (failure) {
        this.markUnknown(record, codeOf(failure)); await this.flushPersistence().catch(() => {});
        this.resumeRequest.settled = true;
        const unknown = fail('CONTROL_OUTCOME_UNKNOWN', '恢复会话的结果尚未确认，请稍后刷新窗口列表核对；不会再次发送 /resume。');
        unknown.uncertain = true; throw unknown;
      }
    });
  }

  // The CLI rewrites its own registry record when it switches conversation.
  // This read ignores the old-session identity check on purpose, and only
  // the requested conversation, settled and idle, confirms the switch.
  async observeResume(target) {
    const original = this.binding.sessionId.toLowerCase();
    for (let attempt = 0; attempt < this.resumeAttempts; attempt++) {
      const registered = await this.rawRegistry(this.registryPath, this.binding);
      const current = typeof registered?.sessionId === 'string' ? registered.sessionId.toLowerCase() : null;
      if (registered?.pid !== this.binding.pid) throw fail('RESUME_REGISTRY_CHANGED', '原 CLI 的会话登记已变化。');
      if (current === target && registered.status === 'idle') return;
      if (current !== target && current !== original) throw fail('RESUME_SESSION_CHANGED', '原 CLI 切换到了其他会话，未接受。');
      if (attempt + 1 < this.resumeAttempts) await this.panelWait();
    }
    throw fail('RESUME_UNCONFIRMED', '尚未读到原 CLI 切换到所选会话。');
  }

  // 'pending' while AImix's own /resume of exactly this conversation is being
  // confirmed, 'accepted' once that request has finished, otherwise null. Only
  // then may the window manager rebind this process to the new conversation.
  resumeState(sessionId) {
    if (typeof sessionId !== 'string' || !UUID.test(sessionId)) return null;
    const target = sessionId.toLowerCase();
    if (this.resumeRequest && !this.resumeRequest.settled) return this.resumeRequest.sessionId === target ? 'pending' : null;
    const record = this.resumeRequest ? this.requests.get(this.resumeRequest.requestId) : this.pending;
    return record?.action === 'resume' && ['confirmed', 'unknown'].includes(record.state) && record.textHash === hash('/resume ' + target) ? 'accepted' : null;
  }

  async promote(file) {
    if (this.binding.phase === 'read-only') {
      if (!equal(file, this.binding.sessionFile)) throw fail('READ_SOURCE_REPLACED', '原会话日志位置与绑定不一致。');
      return;
    }
    const original = this.binding;
    this.assertProcessSnapshot(original, await this.identify(original));
    const registered = await this.projectCatalog.registry();
    if (!equal(registered.cwd, this.pendingCwd)) throw fail('PENDING_WORKSPACE_CHANGED', '首条日志出现时原 CLI 工作目录已变化。');
    const result = await this.bindPending({ projectRoot: this.projectRoot, profileId: this.id, pid: original.pid, expectedCreatedAt: original.createdAt,
      executable: original.executable, configDir: original.configDir, sessionFile: file,
      pythonPath: this.pythonPath, approvedConsolePids: [...this.approvedConsolePids], apply: true });
    if (!result?.ok || result.written !== true || result.inputSent !== false) throw fail('PENDING_BINDING_UNCONFIRMED', '首条真实日志绑定未确认，不会重复输入。');
    const source = (await this.loadPendingSources(this.projectRoot)).find(value => value.id === this.id);
    if (!source || source.binding?.pid !== original.pid || source.binding.createdAt !== original.createdAt ||
        source.binding.sessionId !== original.sessionId || !equal(source.binding.sessionFile, file)) throw fail('PENDING_BINDING_CHANGED', '首条日志保存后的原进程绑定不一致。');
    this.binding = Object.freeze({ ...source.binding }); this.expectedPhase = 'read-only';
    this.selection = Object.freeze(Object.fromEntries(['executable', 'configDir', 'sessionFile', 'sessionId', 'pid', 'createdAt'].map(key => [key, source.binding[key]])));
    this.projectCatalog.binding = Object.freeze({ ...source.binding });
    const first = this.requests.get(this.firstInputRequestId);
    if (first?.action === 'send') first.completedBindingFingerprint = this.bindingFingerprint();
  }

  async existing(request) {
    const first = this.requests.get(request.requestId);
    if (request.requestId === this.firstInputRequestId && first?.action === 'send' && request.action === 'send' &&
        first.textHash === request.textHash && first.completedBindingFingerprint === request.bindingFingerprint) {
      if (await this.cancelled(request.requestId)) throw fail('REQUEST_CANCELLED', '首条原请求已核对关闭，不会再次输入。');
      return first;
    }
    return super.existing(request);
  }

  reserve(request) { return super.reserve(this.binding.phase === 'awaiting-transcript' ? { ...request, awaitingTranscript: true } : request); }

  async beforeInput(record) {
    await super.beforeInput(record);
    if (this.binding.phase === 'awaiting-transcript' && record.action === 'send') {
      if (this.firstInputRequestId && this.firstInputRequestId !== record.requestId) throw fail('FIRST_MESSAGE_AWAITING_LOG', '首条输入尚未得到原日志确认。');
      this.firstInputRequestId = record.requestId;
      await this.persist(); await this.flushPersistence();
    }
    if (record.action === 'select-project') this.projectSwitchInFlight = true;
  }
  endProjectSwitch() { this.projectSwitchInFlight = false; }

  async resolveProjectMove(projectId) {
    if (this.binding.phase !== 'awaiting-transcript' || this.originalReader()?.state().seen) return super.resolveProjectMove(projectId);
    const project = await this.projectCatalog.resolve(projectId), registered = await this.projectCatalog.registry();
    if (!project.current || !equal(project.path, registered.cwd)) throw fail('PROJECT_MOVE_UNCONFIRMED', '空白 CLI 尚未确认切换到所选项目。');
    return projectId; // An opaque transition identity, never a file path.
  }

  async applyProjectMove(transition, record) {
    if (this.binding.phase !== 'awaiting-transcript' || !transition.startsWith('project-')) return super.applyProjectMove(transition, record);
    const project = await this.projectCatalog.resolve(transition);
    if (!project.current) throw fail('PROJECT_MOVE_UNCONFIRMED', '空白 CLI 目录切换尚未确认。');
    await this.originalReader().setCwd(project.path); this.pendingCwd = project.path;
  }

  async reconcileProject(record) {
    if (this.binding.phase !== 'awaiting-transcript') return super.reconcileProject(record);
    this.projectSwitchInFlight = true;
    try {
      await this.verifyPanelRegistry();
      if (this.executionStatus !== 'idle') throw fail('PROJECT_MOVE_UNCONFIRMED', '原 CLI 尚未空闲。');
      const checked = await this.native(this.request('probe', { requireEmptyInput: true })); this.checkNative(checked, 'PROBE_OK');
      const project = await this.projectCatalog.resolve(record.projectId);
      if (project.current) { await this.originalReader().setCwd(project.path); this.pendingCwd = project.path; }
    } finally { this.projectSwitchInFlight = false; }
  }
}

module.exports = { ClaudePendingSession };
