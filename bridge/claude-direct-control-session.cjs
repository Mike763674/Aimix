'use strict';
const { isSpareClaudeProfile } = require('./claude-profile.cjs');

const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { PalControlSession, screenSnapshot } = require('./pal-control-session.cjs');
const { PalReadOnlySession } = require('./pal-read-only-session.cjs');
const { parseUsagePanel, isUsagePanel, usagePanelError, isObservedEditorFrame } = require('./claude-local-panel.cjs');
const { EFFORT_LEVELS, parseEffortResult, effortConfirmation } = require('./claude-effort.cjs');
const { validateAnswers } = require('./claude-questions.cjs');
const { REVIEW_CONFIRM, sanitizeWizard, wizardKey, screenRequest, isScreenRequestId, nativeScreenCard, phoneReviewEntries, followsPhoneAnswers } = require('./claude-screen-questions.cjs');
const { performBusySend, observeBusySend } = require('./claude-busy-send.cjs');
const { performCompact, observeCompact } = require('./claude-compact.cjs');
const { ClaudeProjectCatalog, commitMovedBinding } = require('./claude-projects.cjs');
const { assertProcessSnapshot } = require('./pal-preflight.cjs');
const { CodexOperationStore } = require('./codex-operation-store.cjs');
const { BridgeError } = require('./errors.cjs');
const { readPrivateJsonSnapshot } = require('./private-config.cjs');

const hash = value => crypto.createHash('sha256').update(value).digest('hex');
const codeOf = error => /^[A-Z][A-Z0-9_]{0,63}$/.test(error?.code || '') ? error.code : 'CONTROL_STATE_UNAVAILABLE';
const error = (code, message, status = 409) => new BridgeError(code, message, status);

// Uses the same original-process identity, console member checks, immutable
// receipts and transcript confirmation as the lease-based legacy test adapter.
// This application adapter has no lease, token or enable operation. Every send
// verifies the untouched console editor before any input is injected.
class ClaudeDirectControlSession extends PalControlSession {
  constructor(binding, options = {}) {
    const protectedReader = options.createReader || (readerOptions => require('./claude-first-transcript.cjs').createFirstTranscriptReader({
      projectRoot: options.projectRoot || path.join(__dirname, '..'), profileId: binding.profileId, configDir: binding.configDir,
      sessionId: binding.sessionId, sourceId: binding.profileId, expectedFile: readerOptions.file,
      onFile: async file => {
        if (path.resolve(file).toLowerCase() !== path.resolve(readerOptions.file).toLowerCase()) throw error('READ_SOURCE_REPLACED', '日志来源不符合当前明确绑定。');
      }
    }));
    super(binding, { ...options, createReader: protectedReader, allowSpareAccount: isSpareClaudeProfile(binding?.profileId) });
    this.operationStore = options.operationStore || new CodexOperationStore(this.projectRoot, { directory: 'claude-operations/' + this.id, pythonPath: options.pythonPath });
    this.operationLoaded = false;
    this.operationDigest = null;
    this.operationCreatedAt = this.now();
    this.persistenceChain = Promise.resolve();
    this.persistenceFailure = null;
    this.persistenceCount = 0;
    this.panel = null;
    this.panelView = null;
    this.effort = null;
    this.panelAttempts = options.panelAttempts ?? 30;
    this.panelWait = options.panelWait || (() => new Promise(resolve => setTimeout(resolve, 200)));
    this.projectCatalog = options.projectCatalog || new ClaudeProjectCatalog({ binding, ...(options.desktopPath ? { desktopPath: options.desktopPath } : {}) });
    this.commitMovedBinding = options.commitMovedBinding || commitMovedBinding;
    this.currentProject = null;
    this.initialBinding = { ...binding };
    this.pythonPath = options.pythonPath || 'python';
    // The question visible in the terminal when the log does not hold it yet.
    this.screenQuestion = null;
    this.screenSerial = 0;
    this.screenProbeAt = 0;
    this.screenProbes = 0;
    this.waitingSince = null;
  }

  viewState() {
    if (this.closed || this.controlClosing || this.errorCode || this.persistenceFailure) return 'error';
    if (!this.operationLoaded) return 'initializing';
    if (this.unknown || this.controlFault || this.panel?.state === 'unknown') return 'unknown';
    if (this.pending || this.persistenceCount) return 'pending';
    if (this.panel) return 'panel';
    return 'ready';
  }

  info() {
    const base = super.info();
    const healthy = base.capabilities.read;
    const state = this.viewState();
    const ready = healthy && state === 'ready';
    const fault = this.controlFault || this.persistenceFailure;
    const inputReady = ready && !this.questionRequests().length;
    const screenQuestions = this.screenQuestionRequests();
    const waiting = this.waitingView();
    return { ...base, capabilities: { read: healthy, write: inputReady && ['idle', 'busy'].includes(this.executionStatus),
      busySend: inputReady && this.executionStatus === 'busy',
      usageRead: healthy && !this.controlClosing, contextRead: healthy && !this.controlClosing,
      stop: ready && this.executionStatus === 'busy', screen: healthy && !this.controlClosing,
      command: inputReady && this.executionStatus === 'idle', compact: inputReady && this.executionStatus === 'idle' && this.reader?.contextSnapshot?.()?.available === true,
      confirmEffort: healthy && this.effort?.confirmationRequired === true && this.effort?.confirmationAttempted !== true &&
        this.pending?.state === 'unknown' && this.pending.action === 'command' && this.pending.requestId === this.effort.requestId,
      closePanel: healthy && this.panel?.state === 'open' && this.executionStatus === 'waiting' &&
        (!this.pending || (this.pending.state === 'unknown' && ['command', 'close-panel'].includes(this.pending.action))),
      projects: healthy, selectProject: ready && this.executionStatus === 'idle', previewProject: healthy,
      questions: healthy, answer: healthy && state === 'ready' && !this.panel && ['waiting', 'idle'].includes(this.executionStatus) && (this.questionRequests().length > 0 || screenQuestions.length > 0),
      acknowledge: healthy && ['ready', 'unknown'].includes(state), connect: false, renew: false, disconnect: false },
    control: { kind: 'claude-console', mode: 'direct', available: healthy, state,
      ...(this.pending ? { pending: { requestId: this.pending.requestId, action: this.pending.action,
        state: this.pending.state, since: this.pending.since } } : {}),
      ...(this.lastAction ? { lastAction: { ...this.lastAction } } : {}),
      ...(this.panel ? { panel: this.panelPublic() } : {}),
      ...(waiting ? { waiting } : {}),
      effort: { level: null, confirmed: false, updatedAt: null, sessionOnly: false, ...(this.effort || {}), supportedLevels: [...EFFORT_LEVELS] },
      ...(fault ? { errorCode: fault } : {}) }, ...(this.currentProject ? { project: { ...this.currentProject } } : {}) };
  }

  async initializeOnce() {
    // Recover a proven /cd file move after a service crash without reissuing it.
    // The operation's selected project, original process and exact UUID must all
    // agree before updating AImix's own binding files.
    const preexisting = await this.operationStore.read(this.initialBinding.sessionId);
    if (preexisting.value?.pending?.action === 'select-project' && preexisting.value.pending.projectId && !preexisting.value.pending.awaitingTranscript) {
      if (!preexisting.value.pending.continuity) throw error('PROJECT_CONTINUITY_UNAVAILABLE', '缺少原会话日志连续性证据，未自动读取或修改绑定。');
      let missing = false;
      try { await fs.stat(this.initialBinding.sessionFile); } catch (failure) { if (failure.code === 'ENOENT') missing = true; else throw failure; }
      if (missing) {
        assertProcessSnapshot(this.initialBinding, await this.identify(this.initialBinding));
        const file = await this.projectCatalog.resolveMovedTranscript(preexisting.value.pending.projectId);
        const reader = this.createReader({ root: path.join(this.initialBinding.configDir, 'projects'), file, provider: 'claude', sourceId: this.id });
        try { await reader.verifyRelocation(file, preexisting.value.pending.continuity); await reader.relocate(file); }
        finally { await reader.close(); }
        const moved = await this.commitMovedBinding(this.projectRoot, this.initialBinding, file);
        this.selection = Object.freeze(Object.fromEntries(['executable', 'configDir', 'sessionFile', 'sessionId', 'pid', 'createdAt'].map(key => [key, moved[key]])));
        this.initialBinding = { ...moved };
      } else {
        const reader = this.createReader({ root: path.join(this.initialBinding.configDir, 'projects'), file: this.initialBinding.sessionFile, provider: 'claude', sourceId: this.id });
        try { await reader.verifyRelocation(this.initialBinding.sessionFile, preexisting.value.pending.continuity); }
        finally { await reader.close(); }
      }
    }
    await super.initializeOnce();
    try {
      const saved = await this.operationStore.read(this.binding.sessionId);
      this.operationDigest = saved.digest;
      if (saved.value) {
        const bindingChanged = saved.value.bindingId !== this.bindingFingerprint() || (saved.value.pending && saved.value.pending.bindingHash !== this.bindingFingerprint());
        this.operationCreatedAt = saved.value.createdAt;
        this.lastAction = bindingChanged ? null : saved.value.lastAction;
        this.effort = bindingChanged ? null : saved.value.effort || null;
        this.panel = saved.value.panel ? { ...saved.value.panel, state: 'unknown' } : null;
        if (saved.value.pending) {
          const old = saved.value.pending;
          this.pending = { ...this.descriptor(old.action, '', old.requestId),
            textHash: old.textHash, state: 'unknown', code: bindingChanged ? 'CONTROL_BINDING_CHANGED' : 'CONTROL_RESTARTED',
            since: old.since, baselineSeq: old.baselineSeq, observedBusy: false,
            originBindingHash: old.bindingHash,
            ...(old.projectId ? { projectId: old.projectId } : {}), ...(old.continuity ? { continuity: old.continuity } : {}),
            ...(old.questionRequestId ? { questionRequestId: old.questionRequestId } : {}),
            ...(old.answerSubmitted === true ? { answerSubmitted: true } : {}),
            ...(old.busySend === true ? { busySend: true, baselineQueueSeq: old.baselineQueueSeq } : {}),
            ...(old.compact === true ? { compact: true, baselineCompaction: old.baselineCompaction, baselineCompactResults: old.baselineCompactResults || 0 } : {}),
            ...(old.previousSessionId ? { previousSessionId: old.previousSessionId } : {}), ...(old.awaitingTranscript ? { awaitingTranscript: true } : {}) };
          this.requests.set(old.requestId, this.pending);
          this.unknown = true;
          this.lastAction = this.actionView(this.pending);
        }
        if (this.panel && (!this.pending || (this.pending.state === 'unknown' && ['command', 'close-panel'].includes(this.pending.action)))) await this.reconcilePanel();
        if (!this.panel && this.pending?.state === 'unknown' && this.effort) await this.reconcileEffortWarning();
      }
      this.operationLoaded = true;
      await this.persist();
      this.state();
      return this.info();
    } catch (failure) {
      this.persistenceFailure = codeOf(failure);
      this.state();
      throw failure;
    }
  }

  operationValue() {
    const pending = this.pending;
    return { version: 1, threadId: this.binding.sessionId.toLowerCase(), bindingId: this.bindingFingerprint(),
      cwd: this.projectRoot, title: this.label.slice(0, 160), createdAt: this.operationCreatedAt, updatedAt: this.now(),
      pending: pending ? { requestId: pending.requestId, action: pending.action,
        state: pending.state === 'unknown' ? 'unknown' : 'pending', code: pending.code,
        textHash: pending.textHash, extraHash: hash(''), bindingHash: pending.originBindingHash || this.bindingFingerprint(),
        baselineSeq: pending.baselineSeq || 0, expectedTurnId: null, since: pending.since,
        ...(pending.projectId ? { projectId: pending.projectId } : {}), ...(pending.continuity ? { continuity: pending.continuity } : {}),
        ...(pending.questionRequestId ? { questionRequestId: pending.questionRequestId } : {}),
        ...(pending.answerSubmitted === true ? { answerSubmitted: true } : {}),
        ...(pending.busySend === true ? { busySend: true, baselineQueueSeq: pending.baselineQueueSeq } : {}),
        ...(pending.compact === true ? { compact: true, baselineCompaction: pending.baselineCompaction, baselineCompactResults: pending.baselineCompactResults || 0 } : {}),
        ...(pending.previousSessionId ? { previousSessionId: pending.previousSessionId } : {}), ...(pending.awaitingTranscript ? { awaitingTranscript: true } : {}) } : null,
      unknown: Boolean(pending?.state === 'unknown'),
      lastAction: this.lastAction && ['confirmed', 'unknown'].includes(this.lastAction.state) ? { ...this.lastAction } : null,
      panel: this.panel ? { ...this.panel } : null, effort: this.effort ? { ...this.effort } : null };
  }

  persist() {
    if (!this.operationLoaded) return Promise.resolve();
    const value = this.operationValue();
    this.persistenceCount++;
    const write = this.persistenceChain.then(async () => {
      if (this.persistenceFailure) throw error(this.persistenceFailure, '本地操作状态未能持久保存，已停止控制。');
      const saved = await this.operationStore.transaction(this.binding.sessionId, (_current, before) => {
        if (before.digest !== this.operationDigest) throw error('CONTROL_STATE_CHANGED', '另一个服务已更新此会话状态，已停止当前控制。');
        return value;
      });
      this.operationDigest = saved.digest;
    });
    this.persistenceChain = write.catch(failure => { this.persistenceFailure = codeOf(failure); }).finally(() => {
      this.persistenceCount--;
      this.state();
    });
    return write;
  }

  async flushPersistence() {
    await this.persistenceChain;
    if (this.persistenceFailure) throw error(this.persistenceFailure, '本地操作状态未能持久保存，已停止控制。');
  }

  requireToken() {
    this.requireHealthy();
    if (!this.operationLoaded || this.persistenceFailure) throw error('CONTROL_STATE_UNAVAILABLE', '本地操作状态尚未确认，不能输入。');
  }

  cancellationName(requestId) {
    const directory = path.relative(path.join(this.projectRoot, '.aimix-local'), this.receiptDirectory).split(path.sep).join('/');
    return directory + '/' + hash(requestId) + '.cancelled.json';
  }

  async cancelled(requestId) {
    const snapshot = await readPrivateJsonSnapshot(this.projectRoot, this.cancellationName(requestId), { optional: true, maxBytes: 16384 });
    if (!snapshot) return false;
    const value = snapshot.value;
    if (!value || value.version !== 1 || value.requestId !== requestId || value.bindingFingerprint !== this.bindingFingerprint() ||
        Object.keys(value).some(key => !['version', 'requestId', 'bindingFingerprint'].includes(key))) {
      throw error('REQUEST_ID_CONFLICT', '这个请求编号已在其他绑定中使用，禁止重复输入。');
    }
    return true;
  }

  async cancelRequest(requestId) {
    await this.ensureReceiptRoot();
    if (await this.cancelled(requestId)) return;
    const file = path.join(this.projectRoot, '.aimix-local', this.cancellationName(requestId));
    let handle;
    try {
      handle = await fs.open(file, 'wx', 0o600);
      await handle.writeFile(JSON.stringify({ version: 1, requestId, bindingFingerprint: this.bindingFingerprint() }) + '\n');
      await handle.sync();
    } catch (failure) {
      if (failure.code !== 'EEXIST' || !(await this.cancelled(requestId))) throw failure;
    } finally { await handle?.close(); }
    if (!(await this.cancelled(requestId))) throw error('REQUEST_CANCEL_UNCONFIRMED', '原请求编号取消结果无法确认，已保持操作阻塞。');
  }

  async existing(request) {
    if (await this.cancelled(request.requestId)) throw error('REQUEST_CANCELLED', '这个原请求已核对并关闭，不会再次输入。');
    return super.existing(request);
  }

  async beforeInput(record) {
    if (await this.cancelled(record.requestId)) throw error('REQUEST_CANCELLED', '这个原请求已核对并关闭，未继续输入。');
    const saved = await this.operationStore.read(this.binding.sessionId);
    if (saved.digest !== this.operationDigest || saved.value?.pending?.requestId !== record.requestId || saved.value.unknown) {
      throw error('CONTROL_STATE_CHANGED', '当前未决操作状态发生变化，未继续输入。');
    }
  }

  request(operation, extra = {}) {
    return super.request(operation, { ...(operation === 'send' ? { requireEmptyInput: true,
      editorContext: { configDir: this.binding.configDir, sessionId: this.binding.sessionId } } : {}), ...extra });
  }

  async checkEditorReady() {
    try {
      const probe = await this.native(this.request('probe', { requireEmptyInput: true }));
      this.checkNative(probe, 'PROBE_OK');
    } catch (failure) {
      if (failure.code !== 'INPUT_NOT_EMPTY') throw failure;
      // check-editor may move the caret. The probe that stopped at the editor
      // returned no result to check here, so identity and console members are
      // proven by a plain probe before that helper runs.
      const plain = await this.native(this.request('probe'));
      this.checkNative(plain, 'PROBE_OK');
      const result = await this.native(this.request('check-editor', { editorContext: { configDir: this.binding.configDir, sessionId: this.binding.sessionId } }));
      this.checkNative(result, 'EDITOR_READY');
      if (result.acknowledged !== false || ![0, 2].includes(result.editorEventsWritten)) throw error('EDITOR_CHECK_UNKNOWN', '编辑器准备检查没有返回预期结果。');
    }
    this.requireHealthy();
  }

  async prepare(expectedStatus) {
    if (this.panel) throw error('LOCAL_PANEL_OPEN', '请先关闭当前 Claude 用量面板，再发送或停止任务。');
    if (expectedStatus !== 'idle') return super.prepare(expectedStatus);
    // Idle input: the empty-editor probe checks the same identity and console
    // members as the plain probe, so it is this operation's native proof. It
    // stays last, right before the reservation; the input helper repeats it.
    await super.prepare('idle', { nativeProof: false });
    await this.proveNative(() => this.checkEditorReady());
  }

  async prepareBusySend() {
    if (this.panel || this.questionRequests().length) throw error('CLAUDE_INPUT_UNAVAILABLE', '请先处理原 Claude 的面板或问题。');
    await PalControlSession.prototype.prepare.call(this, null);
    const checked = await this.native(this.request('check-editor', {
      editorContext: { configDir: this.binding.configDir, sessionId: this.binding.sessionId }, allowBusyInput: true
    }));
    this.checkNative(checked, 'EDITOR_READY');
    if (checked.acknowledged !== false || ![0, 2].includes(checked.editorEventsWritten)) throw error('EDITOR_CHECK_UNKNOWN', '原输入框状态尚未确认。');
    this.requireHealthy();
  }

  panelPublic() {
    return this.panel ? { ...this.panel, ...(this.panelView || {}) } : null;
  }

  async capturePanel() {
    this.requireHealthy();
    const native = await this.native(this.request('screen'));
    this.checkNative(native, 'SCREEN_CAPTURED');
    if (native.acknowledged !== false) throw error('NATIVE_PROTOCOL_ERROR', '原生面板快照没有返回只读确认。');
    const screen = screenSnapshot(native.screen), capturedAt = this.now();
    const usage = parseUsagePanel(screen);
    const usageError = usagePanelError(screen);
    if (this.panel) this.panelView = { capturedAt, screen, usage, ...(usageError ? { usageError } : {}) };
    return { capturedAt, screen, usage, confirmed: isUsagePanel(screen) };
  }

  async verifyPanelRegistry() {
    this.requireHealthy();
    await PalReadOnlySession.prototype.verify.call(this, true);
    this.requireHealthy();
  }

  async editorReturnedReadOnly() {
    try {
      const checked = await this.native(this.request('probe', { requireEmptyInput: true })); this.checkNative(checked, 'PROBE_OK'); return true;
    } catch (failure) {
      if (failure.code !== 'INPUT_NOT_EMPTY') throw failure;
      const captured = await this.native(this.request('screen')); this.checkNative(captured, 'SCREEN_CAPTURED');
      if (captured.acknowledged !== false) throw error('NATIVE_PROTOCOL_ERROR', '编辑器只读画面未确认。');
      return isObservedEditorFrame(screenSnapshot(captured.screen));
    }
  }

  async reconcilePanel() {
    await this.verifyPanelRegistry();
    try {
      if (this.executionStatus === 'waiting') {
        const captured = await this.capturePanel();
        if (captured.confirmed) { this.panel.state = 'open'; return true; }
      } else if (this.executionStatus === 'idle') {
        if (await this.editorReturnedReadOnly()) { this.panel = null; this.panelView = null; return true; }
      }
    } catch (failure) {
      if (!['INPUT_NOT_EMPTY', 'INPUT_READINESS_UNKNOWN', 'SCREEN_READ_FAILED', 'SCREEN_INFO_UNAVAILABLE', 'SCREEN_CHANGED', 'NATIVE_TIMEOUT'].includes(failure.code)) throw failure;
    }
    if (this.panel) this.panel.state = 'unknown';
    return false;
  }

  async screen() {
    const captured = await super.screen();
    await this.lock(async () => {
      if (!this.panel) {
        if (this.pending?.state === 'unknown' && this.effort) { await this.reconcileEffortWarning(); await this.persist(); await this.flushPersistence(); }
        return;
      }
      const usage = parseUsagePanel(captured.screen);
      const usageError = usagePanelError(captured.screen);
      this.panelView = { capturedAt: captured.capturedAt, screen: captured.screen, usage, ...(usageError ? { usageError } : {}) };
      if (!this.pending || (this.pending.state === 'unknown' && ['command', 'close-panel'].includes(this.pending.action))) {
        await this.reconcilePanel(); await this.persist(); await this.flushPersistence();
      }
    });
    return { ...captured, ...this.info(), ...(this.panel ? { panel: this.panelPublic() } : {}) };
  }

  projects() {
    return this.lock(async () => {
      this.requireHealthy(); await this.verifyPanelRegistry();
      const catalog = await this.projectCatalog.list();
      const selected = catalog.projects.find(project => project.current);
      if (selected) this.currentProject = { id: selected.id, name: selected.name, path: selected.path };
      return { ...catalog, capabilities: this.info().capabilities };
    });
  }

  questionRequests() {
    const requests = this.reader?.questions?.();
    return Array.isArray(requests) ? requests : [];
  }

  questionResolution(requestId) {
    return this.reader?.questionResolutions?.().find(item => item.requestId === requestId) || null;
  }

  nativeQuestion(question) {
    return { requestId: question.requestId, questions: question.questions.map(item => ({ id: item.id, header: item.header,
      question: item.question, multiSelect: item.multiSelect, options: item.options.map(option => ({ label: option.label })) })) };
  }

  questions() {
    return this.lock(async () => {
      this.requireHealthy(); await this.verifyPanelRegistry();
      await PalReadOnlySession.prototype.readTranscript.call(this);
      const requests = this.questionRequests();
      const result = [];
      for (const question of requests) {
        let answerable = false, errorCode = null;
        if (!this.panel && ['idle', 'waiting'].includes(this.executionStatus)) {
          try {
            const observed = await this.native(this.request('question-inspect', { question: this.nativeQuestion(question) }));
            this.checkNative(observed, 'QUESTION_STATUS');
            if (observed.acknowledged !== false) throw error('NATIVE_PROTOCOL_ERROR', '原问题检查没有返回只读确认。');
            answerable = observed.questionReady === true && requests.length === 1 && !this.pending && !this.unknown && !this.controlFault;
            if (!answerable) errorCode = observed.questionReady ? 'CONTROL_ACTION_PENDING' : 'QUESTION_LAYOUT_UNCONFIRMED';
          } catch (failure) { errorCode = codeOf(failure); }
        } else errorCode = this.panel ? 'LOCAL_PANEL_OPEN' : 'QUESTION_STATE_UNCONFIRMED';
        result.push({ ...question, answerable, ...(errorCode ? { errorCode } : {}) });
      }
      if (!result.length && this.screenEligible()) {
        // Read-only. An unrecognized screen leaves no card; the client then
        // shows the plain "waiting on the computer" notice instead. A read
        // that failed mid-redraw keeps the last card: answering re-reads the
        // terminal and refuses anything that is no longer exactly on screen.
        let errorCode = null;
        try { if (await this.discoverScreenQuestion()) this.state(); } catch (failure) { errorCode = codeOf(failure); }
        const found = this.screenQuestion;
        if (found) {
          const answerable = !this.pending && !this.unknown && !this.controlFault;
          result.push({ ...structuredClone(found.request), answerable, ...(answerable ? {} : { errorCode: 'CONTROL_ACTION_PENDING' }) });
        }
        return { profileId: this.id, available: typeof this.reader?.questions === 'function', requests: result,
          ...(this.waitingView() ? { waiting: this.waitingView() } : {}), ...(errorCode && !found ? { screenErrorCode: errorCode } : {}) };
      }
      return { profileId: this.id, available: typeof this.reader?.questions === 'function', requests: result,
        ...(this.waitingView() ? { waiting: this.waitingView() } : {}) };
    });
  }

  // ---- Questions that exist only in the terminal (CLI 2.1.322 and later) ----

  screenEligible() {
    return this.executionStatus === 'waiting' && !this.panel && !this.errorCode && !this.questionRequests().length;
  }

  screenQuestionRequests() {
    return this.screenQuestion && this.screenEligible() ? [structuredClone(this.screenQuestion.request)] : [];
  }

  // Public, fixed-vocabulary description of a CLI that waits for its user.
  waitingView() {
    if (this.executionStatus !== 'waiting' || this.panel || this.errorCode) return null;
    const question = this.questionRequests().length > 0 || Boolean(this.screenQuestion);
    return { reason: this.waitingFor || null, question, since: this.waitingSince };
  }

  applyScreenWizard(value) {
    const before = this.screenQuestion?.request.requestId || null;
    const wizard = sanitizeWizard(value);
    if (!wizard) this.screenQuestion = null;
    else {
      const key = wizardKey(wizard);
      if (this.screenQuestion?.key !== key) {
        const serial = ++this.screenSerial;
        this.screenQuestion = { key, serial, wizard, request: screenRequest(wizard, serial) };
      }
    }
    return (this.screenQuestion?.request.requestId || null) !== before;
  }

  async discoverScreenQuestion() {
    const native = await this.native(this.request('question-discover'));
    this.checkNative(native, 'QUESTION_DISCOVERED');
    if (native.acknowledged !== false) throw error('NATIVE_PROTOCOL_ERROR', '画面问题读取没有返回只读确认。');
    return this.applyScreenWizard(native.wizard);
  }

  async followingScreenQuestion(expectWizard) {
    this.screenQuestion = null; this.screenProbeAt = 0; this.screenProbes = 0;
    // The CLI can redraw between the driver's transition check and this read.
    // Give the next card a bounded chance to appear within the same operation.
    const attempts = expectWizard ? Math.min(this.panelAttempts, 4) : 1;
    for (let attempt = 0; attempt < attempts; attempt++) {
      if (attempt) await this.panelWait();
      await this.verifyPanelRegistry();
      if (!this.screenEligible()) break;
      await this.discoverScreenQuestion();
      if (this.screenQuestion) break;
    }
    return this.screenQuestion;
  }

  async writeScreenAnswer(operation, fields, record) {
    await this.beforeInput(record); this.requireToken();
    const editorContext = { configDir: this.binding.configDir, sessionId: this.binding.sessionId };
    const result = await this.native(this.request(operation, { ...fields, editorContext }));
    const review = operation === 'submit-question-review';
    this.checkNative(result, review ? 'QUESTION_REVIEW_SUBMITTED' : 'QUESTION_STEP_SUBMITTED');
    if (result.submitted !== true || result.acknowledged !== false || !Number.isSafeInteger(result.eventsWritten) || result.eventsWritten < 2 ||
        !(review ? result.next === 'gone' : ['question', 'review', 'gone'].includes(result.next))) {
      throw error('QUESTION_ANSWER_UNCONFIRMED', '答题按键结果无法确认。');
    }
    return result.next;
  }

  // Called from the poll. Reads the terminal only while the CLI reports that
  // it waits, never during an operation, and backs off while nothing changes.
  async observeScreenQuestion() {
    if (this.executionStatus !== 'waiting') this.waitingSince = null;
    else if (this.waitingSince === null) this.waitingSince = this.now();
    if (!this.screenEligible()) {
      this.screenProbeAt = 0; this.screenProbes = 0;
      if (this.screenQuestion) { this.screenQuestion = null; this.state(); }
      return;
    }
    if (this.pending || this.unknown || this.controlFault || this.persistenceFailure || !this.operationLoaded) return;
    const now = this.now();
    if (now < this.screenProbeAt) return;
    this.screenProbeAt = now + (this.screenProbes < 3 ? 1000 : this.screenProbes < 8 ? 4000 : 15000);
    this.screenProbes++;
    let changed = false;
    try { changed = await this.discoverScreenQuestion(); }
    catch { return; }
    if (changed) this.state();
  }

  answerScreenQuestion(requestId, questionRequestId, answers, descriptor) {
    // Runs inside answer()'s lock, after its common checks.
    return (async () => {
      await this.verifyPanelRegistry(); await PalReadOnlySession.prototype.readTranscript.call(this);
      if (this.questionRequests().length || !this.screenEligible()) throw error('QUESTION_CHANGED', '原问题已变化或已结束，请重新同步。');
      // Re-read the terminal now: the card must still be exactly what the
      // phone showed. A changed or vanished wizard never receives a key.
      await this.discoverScreenQuestion();
      const found = this.screenQuestion;
      if (!found || found.request.requestId !== questionRequestId) throw error('QUESTION_CHANGED', '原终端的问题已变化，请重新同步后再回答。');
      const normalized = validateAnswers(found.request, answers);
      const review = found.wizard.phase === 'review';
      if (review && (normalized['question-0'].length !== 1 || normalized['question-0'][0] !== REVIEW_CONFIRM)) throw error('INVALID_QUESTION_ANSWERS', '核对页只能确认提交。', 400);
      const record = await this.reserve({ ...descriptor, questionRequestId });
      if (record.state !== 'reserved') return { ...this.responseFor(record, true), profileId: this.id, questionRequestId, applied: record.state === 'confirmed' };
      try {
        let next = review ? await this.writeScreenAnswer('submit-question-review', { review: found.wizard.entries }, record) :
          await this.writeScreenAnswer('answer-screen-question', { question: nativeScreenCard(found.wizard), answers: normalized }, record);
        const multi = !review && found.wizard.tabs.length > 1;
        let finished = !multi && next === 'gone';
        const following = await this.followingScreenQuestion(multi).catch(() => null);
        if (following?.key === found.key) throw error('QUESTION_TRANSITION_UNCONFIRMED', '原终端仍显示同一步，提交结果待核对。');
        if (following) next = following.wizard.phase;
        if (multi && following) {
          const entries = phoneReviewEntries(found, normalized['question-0']);
          if (followsPhoneAnswers(found.wizard, following.wizard, entries)) {
            if (following.wizard.phase === 'question') {
              following.phoneEntries = entries;
              if (entries.length + 1 === found.wizard.tabs.length) following.request.finishOnReview = true;
            } else {
              // Keep both inputs under the final answer's durable reservation.
              // The native review driver rechecks these exact entries and focus.
              await PalReadOnlySession.prototype.readTranscript.call(this);
              if (this.screenEligible()) {
                next = await this.writeScreenAnswer('submit-question-review', { review: entries }, record);
                finished = true;
                const afterReview = await this.followingScreenQuestion(false).catch(() => null);
                if (afterReview?.key === following.key) throw error('QUESTION_TRANSITION_UNCONFIRMED', '原终端仍显示同一核对页，提交结果待核对。');
              }
            }
          }
        }
        record.state = 'confirmed'; record.code = finished ? 'QUESTION_ANSWER_CONFIRMED' : 'QUESTION_STEP_ANSWERED';
        record.answerSubmitted = true; this.pending = null; this.lastAction = this.actionView(record);
        await this.persist(); await this.flushPersistence();
        this.state();
        return { ...this.responseFor(record), profileId: this.id, questionRequestId, applied: true, confirmed: true, next };
      } catch (failure) {
        this.screenQuestion = null; this.screenProbeAt = 0; this.screenProbes = 0;
        this.markUnknown(record, codeOf(failure)); await this.flushPersistence();
        const unknown = error('CONTROL_OUTCOME_UNKNOWN', '回答结果尚未确认，请同步并核对原问题；不会自动重发。');
        unknown.uncertain = true; throw unknown;
      }
    })();
  }

  answer({ requestId, questionRequestId, answers } = {}) {
    return this.lock(async () => {
      this.requireToken(); await this.flushPersistence();
      if (typeof questionRequestId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(questionRequestId) ||
          !answers || typeof answers !== 'object' || Array.isArray(answers) || Object.keys(answers).length > 4 ||
          Object.entries(answers).some(([key, values]) => !/^question-[0-3]$/.test(key) || !Array.isArray(values) || values.length > 8 || values.some(v => typeof v !== 'string' || v.length > 1000))) {
        throw error('INVALID_QUESTION_ANSWERS', '问题身份或回答格式无效。', 400);
      }
      const canonical = Object.fromEntries(Object.entries(answers).sort(([a], [b]) => a.localeCompare(b)).map(([key, values]) => [key, [...values].sort()]));
      const descriptor = this.descriptor('answer', JSON.stringify({ questionRequestId, answers: canonical }), requestId);
      const prior = await this.existing(descriptor);
      if (prior) return { ...this.responseFor(prior, true), profileId: this.id, questionRequestId, applied: prior.state === 'confirmed' && ['QUESTION_ANSWER_CONFIRMED', 'QUESTION_STEP_ANSWERED'].includes(prior.code) };
      if (this.pending || this.unknown || this.controlFault || this.panel) throw error('CONTROL_ACTION_PENDING', '请先核对未确认操作或关闭额度面板，再回答问题。');
      if (isScreenRequestId(questionRequestId)) return this.answerScreenQuestion(requestId, questionRequestId, answers, descriptor);
      await this.verifyPanelRegistry(); await PalReadOnlySession.prototype.readTranscript.call(this);
      const requests = this.questionRequests(), question = requests.find(item => item.requestId === questionRequestId);
      if (!question || requests.length !== 1) throw error('QUESTION_CHANGED', '原问题已变化或无法唯一定位，请重新同步。');
      if (!['waiting', 'idle'].includes(this.executionStatus)) throw error('QUESTION_STATE_UNCONFIRMED', '原 Claude 尚未确认等待回答。');
      const normalized = validateAnswers(question, answers);
      const observed = await this.native(this.request('question-inspect', { question: this.nativeQuestion(question) }));
      this.checkNative(observed, 'QUESTION_STATUS');
      if (observed.questionReady !== true || observed.acknowledged !== false) throw error('QUESTION_LAYOUT_UNCONFIRMED', '原终端题目或焦点尚未精确匹配，未发送回答。');
      const record = await this.reserve({ ...descriptor, questionRequestId });
      if (record.state !== 'reserved') return { ...this.responseFor(record, true), profileId: this.id, questionRequestId, applied: record.state === 'confirmed' };
      try {
        await this.beforeInput(record); this.requireToken();
        const result = await this.native(this.request('answer-question', { question: this.nativeQuestion(question), answers: normalized,
          editorContext: { configDir: this.binding.configDir, sessionId: this.binding.sessionId } }));
        this.checkNative(result, 'QUESTION_ANSWER_SUBMITTED');
        if (result.submitted !== true || result.acknowledged !== false || !Number.isSafeInteger(result.eventsWritten) || result.eventsWritten < 2) throw error('QUESTION_ANSWER_UNCONFIRMED', '答题按键结果无法确认。');
        record.state = 'queued'; record.code = 'QUESTION_ANSWER_QUEUED'; record.since = this.now(); record.answerSubmitted = true;
        this.lastAction = this.actionView(record); await this.persist(); await this.flushPersistence();
        let resolution = null;
        for (let attempt = 0; attempt < this.panelAttempts; attempt++) {
          await this.verifyPanelRegistry(); await PalReadOnlySession.prototype.readTranscript.call(this);
          resolution = this.questionResolution(questionRequestId);
          if (resolution && !this.questionRequests().some(item => item.requestId === questionRequestId)) break;
          if (attempt + 1 < this.panelAttempts) await this.panelWait();
        }
        if (!resolution) return { ...this.responseFor(record), profileId: this.id, questionRequestId, applied: false, confirmed: false };
        record.state = 'confirmed'; record.code = resolution.failed ? 'QUESTION_CANCELLED' : 'QUESTION_ANSWER_CONFIRMED'; this.pending = null; this.lastAction = this.actionView(record);
        await this.persist(); await this.flushPersistence(); this.state();
        return { ...this.responseFor(record), profileId: this.id, questionRequestId, applied: !resolution.failed, confirmed: !resolution.failed };
      } catch (failure) {
        this.markUnknown(record, codeOf(failure)); await this.flushPersistence();
        const unknown = error('CONTROL_OUTCOME_UNKNOWN', '回答结果尚未确认，请同步并核对原问题；不会自动重发。');
        unknown.uncertain = true; throw unknown;
      }
    });
  }

  ['preview-project']({ path: selectedPath } = {}) {
    return this.lock(async () => {
      this.requireHealthy(); await this.verifyPanelRegistry();
      return { profileId: this.id, project: await this.projectCatalog.preview(selectedPath) };
    });
  }

  ['select-project']({ projectId, requestId, trustSelectedProject = false } = {}) {
    return this.lock(async () => {
      this.requireToken(); await this.flushPersistence();
      if (typeof projectId !== 'string' || !/^project-[a-f0-9]{32}$/.test(projectId)) throw error('INVALID_PROJECT_ID', '请从当前账户目录中选择明确项目。', 400);
      if (typeof trustSelectedProject !== 'boolean') throw error('PROJECT_TRUST_INVALID', '项目信任选择无效。', 400);
      const cached = this.requests.get(requestId);
      if (cached?.action === 'select-project' && cached.state === 'confirmed' && cached.textHash === hash(projectId) &&
          cached.completedBindingFingerprint === this.bindingFingerprint()) return { ...this.responseFor(cached, true), currentPath: this.currentProject?.path };
      const descriptor = this.descriptor('select-project', projectId, requestId);
      const previous = await this.existing(descriptor);
      if (previous) return this.responseFor(previous, true);
      if (this.pending || this.unknown || this.controlFault || this.panel) throw error('CONTROL_ACTION_PENDING', '请先结束面板或核对未确认操作，再切换项目。');
      if (typeof this.reader.relocate !== 'function') throw error('PROJECT_READER_UNAVAILABLE', '当前日志读取器不能安全跟随项目移动。');
      const selected = await this.projectCatalog.resolve(projectId);
      await this.prepare('idle');
      // Repeat the project configuration check immediately before reserving the
      // fixed /cd action; HTTP never supplies an arbitrary CLI command/path.
      const verified = await this.projectCatalog.resolve(projectId);
      if (verified.path !== selected.path) throw error('PROJECT_CHANGED', '所选项目身份发生变化，未切换。');
      const record = await this.reserve({ ...descriptor, projectId, continuity: await this.reader.continuity() });
      if (record.state !== 'reserved') return this.responseFor(record, true);
      try {
        if (!selected.current) {
          await this.beforeInput(record); this.requireToken();
          const text = '/cd ' + selected.path;
          const native = await this.native(this.request('send', { text, submit: true }));
          this.checkNative(native, 'INPUT_QUEUED');
          if (native.acknowledged !== false || native.eventsWritten !== (text.length + 1) * 2 || native.submitted !== true) throw error('NATIVE_INPUT_UNCONFIRMED', '项目切换输入入队情况未确认。');
          record.state = 'queued'; record.code = 'PROJECT_SWITCH_QUEUED'; record.since = this.now();
          this.lastAction = this.actionView(record); await this.persist(); await this.flushPersistence();
          let file = null;
          for (let attempt = 0; attempt < this.panelAttempts; attempt++) {
            if (trustSelectedProject && !record.trustAttempted) {
              const trust = await this.native(this.request('project-trust', { expectedProject: selected.path, apply: false }));
              this.checkNative(trust, 'PROJECT_TRUST_STATUS');
              if (trust.trustPrompt === true) {
                record.trustAttempted = true; record.code = 'PROJECT_TRUST_CONFIRMING'; await this.persist(); await this.flushPersistence();
                const accepted = await this.native(this.request('project-trust', { expectedProject: selected.path, apply: true }));
                this.checkNative(accepted, 'PROJECT_TRUST_CONFIRMED');
                if (accepted.editorReady !== true || accepted.acknowledged !== false) throw error('PROJECT_TRUST_OUTCOME_UNKNOWN', '项目已提交信任，尚未确认原输入框。');
              }
            }
            await this.verifyPanelRegistry();
            // Claude reports busy briefly while its local /cd command moves
            // the transcript. Observe that transition without adding input.
            if (this.executionStatus === 'idle') {
              try {
                const candidate = await this.resolveProjectMove(projectId);
                await this.checkEditorReady();
                await this.verifyPanelRegistry();
                if (this.executionStatus === 'idle' && candidate === await this.resolveProjectMove(projectId)) { file = candidate; break; }
              } catch (failure) {
                if (!['PROJECT_MOVE_UNCONFIRMED', 'PROJECT_METADATA_UNAVAILABLE', 'INPUT_NOT_EMPTY', 'INPUT_READINESS_UNKNOWN'].includes(failure.code)) throw failure;
              }
            }
            if (attempt + 1 < this.panelAttempts) await this.panelWait();
          }
          if (!file) throw error('PROJECT_MOVE_UNCONFIRMED', '原 Claude 未确认移动到所选项目。');
          await this.applyProjectMove(file, record);
        }
        this.currentProject = { id: selected.id, name: selected.name, path: selected.path };
        record.state = 'confirmed'; record.code = 'PROJECT_SELECTED'; record.completedBindingFingerprint = this.bindingFingerprint();
        this.pending = null; this.lastAction = this.actionView(record);
        await this.persist(); await this.flushPersistence(); this.state();
        return { ...this.responseFor(record), currentPath: selected.path };
      } catch (failure) {
        this.markUnknown(record, codeOf(failure)); await this.flushPersistence();
        const unknown = error('CONTROL_OUTCOME_UNKNOWN', '项目切换结果尚未确认，请核对原 Claude；不会重新执行 /cd。');
        unknown.uncertain = true; throw unknown;
      } finally {
        this.endProjectSwitch?.();
      }
    });
  }

  resolveProjectMove(projectId) { return this.projectCatalog.resolveMovedTranscript(projectId); }

  async applyProjectMove(file) {
    const oldBinding = this.binding;
    // Validate original inode/checkpoints before saving a moved binding.
    await this.reader.relocate(file);
    const moved = await this.commitMovedBinding(this.projectRoot, oldBinding, file);
    this.binding = Object.freeze({ ...moved });
    this.selection = Object.freeze(Object.fromEntries(['executable', 'configDir', 'sessionFile', 'sessionId', 'pid', 'createdAt'].map(key => [key, moved[key]])));
    this.projectCatalog.binding = Object.freeze({ ...moved });
    await PalReadOnlySession.prototype.readTranscript.call(this);
  }

  async reconcileProject(record) {
    const selected = await this.projectCatalog.resolve(record.projectId);
    if (!selected.current) return;
    await this.verifyPanelRegistry();
    if (this.executionStatus !== 'idle') throw error('PROJECT_MOVE_UNCONFIRMED', '原 Claude 尚未回到空闲输入状态。');
    const ready = await this.native(this.request('probe', { requireEmptyInput: true }));
    this.checkNative(ready, 'PROBE_OK');
    if (!record.continuity && !record.awaitingTranscript) throw error('PROJECT_CONTINUITY_UNAVAILABLE', '缺少原日志连续性证据，未继续操作。');
    const file = await this.projectCatalog.resolveMovedTranscript(record.projectId);
    if (record.continuity) await this.reader.verifyRelocation(file, record.continuity);
    await this.reader.relocate(file);
    if (this.binding.sessionFile !== file) {
      const moved = await this.commitMovedBinding(this.projectRoot, this.binding, file);
      this.binding = Object.freeze({ ...moved });
      this.selection = Object.freeze(Object.fromEntries(['executable', 'configDir', 'sessionFile', 'sessionId', 'pid', 'createdAt'].map(key => [key, moved[key]])));
      this.projectCatalog.binding = Object.freeze({ ...moved });
    }
    this.currentProject = { id: selected.id, name: selected.name, path: selected.path };
  }

  send(text, requestId) {
    if (typeof text === 'string' && text.trim() === '/usage') return this.command({ command: 'usage', requestId });
    if (typeof text === 'string' && text.trim() === '/compact') return this.command({ command: 'compact', requestId });
    const effort = typeof text === 'string' && /^\s*\/effort\s+(low|medium|high|xhigh|max|auto)\s*$/.exec(text);
    if (effort) return this.command({ command: 'effort', level: effort[1], requestId });
    if (typeof text === 'string' && /^\s*\/[a-z]/i.test(text)) throw error('LOCAL_COMMAND_UNSUPPORTED', '此输入是 CLI 本地命令；请使用 /usage、/effort 强度或项目选择入口。', 400);
    return super.send(text, requestId);
  }

  // Only a still-blank window may /resume another conversation (see the
  // pending session); a window with its own conversation never switches.
  resume() { return Promise.reject(error('RESUME_REQUIRES_BLANK_WINDOW', '只能在还没有对话的新窗口中恢复会话。')); }
  resumeState() { return null; }

  async observePanel(opening) {
    for (let attempt = 0; attempt < this.panelAttempts; attempt++) {
      await this.verifyPanelRegistry();
      if (opening && this.executionStatus === 'waiting') {
        const captured = await this.capturePanel();
        if (captured.confirmed) return true;
      } else if (!opening && this.executionStatus === 'idle') {
        try {
          if (await this.editorReturnedReadOnly()) return true;
        } catch (failure) {
          if (!['INPUT_NOT_EMPTY', 'INPUT_READINESS_UNKNOWN'].includes(failure.code)) throw failure;
        }
      } else if (this.executionStatus === 'busy') throw error('LOCAL_PANEL_STATE_CHANGED', 'Claude 已进入任务状态，不能确认本地面板操作。');
      if (attempt + 1 < this.panelAttempts) await this.panelWait();
    }
    throw error('LOCAL_PANEL_UNCONFIRMED', '未能确认本地用量面板状态；不会自动重发命令。');
  }

  localResult(record, deduplicated = false) {
    return { ...this.responseFor(record, deduplicated), ...(this.panel ? { panel: this.panelPublic() } : {}) };
  }

  command({ command, level, requestId } = {}) {
    if (command === 'compact') {
      if (level !== undefined) throw error('LOCAL_COMMAND_UNSUPPORTED', '上下文压缩不接受思考强度参数。', 400);
      return performCompact(this, requestId);
    }
    if (command === 'effort') return this.setEffort({ level, requestId });
    if (level !== undefined) throw error('LOCAL_COMMAND_UNSUPPORTED', '额度查询不接受思考强度参数。', 400);
    return this.localPanelAction('command', { command, requestId });
  }

  async reconcileEffortWarning() {
    if (!this.effort || this.effort.confirmationAttempted === true || this.pending?.action !== 'command' ||
        this.pending.textHash !== hash('/effort ' + this.effort.requestedLevel)) return false;
    await this.verifyPanelRegistry();
    const captured = await this.capturePanel();
    const found = this.executionStatus === 'waiting' && effortConfirmation(captured.screen, this.effort.requestedLevel);
    this.effort = { ...this.effort, requestId: this.pending.requestId, confirmationRequired: Boolean(found), confirmationAttempted: false };
    return Boolean(found);
  }

  async observeEffort(level, beforeText, allowConfirmation = true) {
    for (let attempt = 0; attempt < this.panelAttempts; attempt++) {
      await this.verifyPanelRegistry();
      const captured = await this.capturePanel();
      const observed = parseEffortResult(captured.screen, level, beforeText);
      if (this.executionStatus === 'idle' && observed && await this.editorReturnedReadOnly()) return observed;
      if (allowConfirmation && this.executionStatus === 'waiting' && effortConfirmation(captured.screen, level) && this.effort?.confirmationAttempted !== true) {
        this.effort = { ...this.effort, confirmationAttempted: true, confirmationRequired: false };
        await this.persist(); await this.flushPersistence();
        await this.beforeInput(this.pending); this.requireToken();
        const accepted = await this.native(this.request('effort-confirm', { level, editorContext: { configDir: this.binding.configDir, sessionId: this.binding.sessionId } }));
        this.checkNative(accepted, 'EFFORT_CONFIRM_QUEUED');
        if (accepted.acknowledged !== false || accepted.submitted !== true || ![2, 4].includes(accepted.eventsWritten)) throw error('EFFORT_CONFIRMATION_UNKNOWN', '原强度确认的按键结果未确认。');
      }
      if (this.executionStatus === 'busy') throw error('EFFORT_STATE_CHANGED', '原 Claude 已开始工作，思考强度结果待确认。');
      if (attempt + 1 < this.panelAttempts) await this.panelWait();
    }
    throw error('EFFORT_UNCONFIRMED', '尚未读到原 CLI 的思考强度确认，不会自动重发命令。');
  }

  ['confirm-effort']({ requestId, effortRequestId } = {}) {
    return this.lock(async () => {
      this.requireToken(); await this.flushPersistence();
      if (typeof effortRequestId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(effortRequestId)) throw error('EFFORT_CONFIRMATION_INVALID', '需要原强度请求编号。', 400);
      const descriptor = this.descriptor('confirm-effort', effortRequestId, requestId);
      const previous = await this.existing(descriptor);
      if (previous) return { ...this.responseFor(previous, true), applied: previous.state === 'confirmed', effortRequestId, effort: this.info().control.effort };
      if (this.panel || this.pending?.requestId !== effortRequestId || this.pending?.state !== 'unknown' || !await this.reconcileEffortWarning()) {
        throw error('EFFORT_CONFIRMATION_UNAVAILABLE', '原强度请求或对应缓存提示已变化，不会重发命令或重复确认。');
      }
      const level = this.effort.requestedLevel, before = await this.capturePanel();
      if (!effortConfirmation(before.screen, level)) throw error('EFFORT_CONFIRMATION_MISMATCH', '当前不是原请求所选强度的确认提示。');
      await this.cancelRequest(effortRequestId);
      this.pending = null; this.unknown = false; this.controlFault = null;
      this.effort = { ...this.effort, requestId, confirmationRequired: false, confirmationAttempted: true };
      await this.persist(); await this.flushPersistence();
      const record = await this.reserve(descriptor);
      if (record.state !== 'reserved') return { ...this.responseFor(record, true), applied: record.state === 'confirmed', effortRequestId };
      try {
        await this.beforeInput(record); this.requireToken();
        const accepted = await this.native(this.request('effort-confirm', { level, editorContext: { configDir: this.binding.configDir, sessionId: this.binding.sessionId } }));
        this.checkNative(accepted, 'EFFORT_CONFIRM_QUEUED');
        if (accepted.acknowledged !== false || accepted.submitted !== true || ![2, 4].includes(accepted.eventsWritten)) throw error('EFFORT_CONFIRMATION_UNKNOWN', '原强度确认的按键结果未确认。');
        record.state = 'queued'; record.code = 'EFFORT_CONFIRM_QUEUED'; record.since = this.now();
        this.lastAction = this.actionView(record); await this.persist(); await this.flushPersistence();
        const result = await this.observeEffort(level, before.screen.text, false);
        if (!result.confirmed) throw error('EFFORT_UNCONFIRMED', '原 CLI 未确认应用该思考强度。');
        this.effort = { level: result.level, requestedLevel: level, confirmed: true, limited: result.limited, updatedAt: this.now(), sessionOnly: result.level === 'max' };
        record.state = 'confirmed'; record.code = result.limited ? 'EFFORT_LIMITED' : 'EFFORT_CHANGED';
        this.pending = null; this.lastAction = this.actionView(record);
        await this.persist(); await this.flushPersistence(); this.state();
        return { ...this.responseFor(record), applied: true, confirmed: true, effortRequestId, effort: this.info().control.effort };
      } catch (failure) {
        this.markUnknown(record, codeOf(failure)); await this.flushPersistence();
        const unknown = error('CONTROL_OUTCOME_UNKNOWN', '思考强度确认结果未明，请读取原 CLI 核对；不会重复确认。');
        unknown.uncertain = true; throw unknown;
      }
    });
  }

  setEffort({ level, requestId } = {}) {
    return this.lock(async () => {
      this.requireToken(); await this.flushPersistence();
      if (!EFFORT_LEVELS.includes(level)) throw error('INVALID_EFFORT_LEVEL', '请选择明确的 Claude 思考强度。', 400);
      const text = '/effort ' + level, descriptor = this.descriptor('command', text, requestId);
      const previous = await this.existing(descriptor);
      if (previous) return { ...this.responseFor(previous, true), command: 'effort', applied: previous.state === 'confirmed' && previous.code !== 'EFFORT_NOT_SUPPORTED', effort: this.info().control.effort };
      if (this.pending || this.unknown || this.controlFault || this.panel) throw error('CONTROL_ACTION_PENDING', '请先关闭额度面板或核对未确认操作，再调整思考强度。');
      await this.prepare('idle');
      const before = await this.capturePanel();
      const record = await this.reserve(descriptor);
      if (record.state !== 'reserved') return { ...this.responseFor(record, true), command: 'effort' };
      const previousEffort = this.effort;
      this.effort = { level: null, confirmed: false, requestedLevel: level, requestId, confirmationRequired: false,
        confirmationAttempted: false, updatedAt: this.now(), sessionOnly: level === 'max' };
      await this.persist(); await this.flushPersistence();
      try {
        await this.beforeInput(record); this.requireToken();
        const native = await this.native(this.request('send', { text, submit: true }));
        this.checkNative(native, 'INPUT_QUEUED');
        if (native.acknowledged !== false || native.eventsWritten !== (text.length + 1) * 2 || native.submitted !== true) throw error('NATIVE_INPUT_UNCONFIRMED', '思考强度命令入队情况未确认。');
        record.state = 'queued'; record.code = 'EFFORT_COMMAND_QUEUED'; record.since = this.now();
        this.lastAction = this.actionView(record); await this.persist(); await this.flushPersistence();
        const result = await this.observeEffort(level, before.screen.text);
        this.effort = result.rejected ? previousEffort : { level: result.level, requestedLevel: level, confirmed: true,
          limited: result.limited, updatedAt: this.now(), sessionOnly: result.level === 'max' };
        record.state = 'confirmed'; record.code = result.rejected ? 'EFFORT_NOT_SUPPORTED' : result.limited ? 'EFFORT_LIMITED' : 'EFFORT_CHANGED';
        this.pending = null; this.lastAction = this.actionView(record);
        await this.persist(); await this.flushPersistence(); this.state();
        return { ...this.responseFor(record), command: 'effort', applied: !result.rejected,
          ...(result.rejected ? { effortError: '当前原 CLI 或模型不接受所选强度；原强度未改。' } : {}), effort: this.info().control.effort };
      } catch (failure) {
        this.markUnknown(record, codeOf(failure)); await this.flushPersistence();
        const unknown = error('CONTROL_OUTCOME_UNKNOWN', '思考强度设置结果未确认，请同步并核对原 CLI；不会重发命令。');
        unknown.uncertain = true; throw unknown;
      }
    });
  }

  ['close-panel']({ requestId, panelRequestId } = {}) {
    return this.localPanelAction('close-panel', { requestId, panelRequestId });
  }

  localPanelAction(action, { command, requestId, panelRequestId }) {
    return this.lock(async () => {
      this.requireToken(); await this.flushPersistence();
      const opening = action === 'command';
      if (opening && command !== 'usage') throw error('LOCAL_COMMAND_UNSUPPORTED', '只允许固定的 /usage 额度查询命令。', 400);
      if (!opening && (typeof panelRequestId !== 'string' || !panelRequestId)) throw error('INVALID_PANEL_ID', '关闭面板需要原打开请求编号。', 400);
      const text = opening ? '/usage' : panelRequestId;
      const descriptor = this.descriptor(action, text, requestId);
      const previous = await this.existing(descriptor);
      if (previous) return this.localResult(previous, true);
      if (opening) {
        if (this.unknown || this.controlFault || this.pending || this.panel?.state === 'unknown') throw error('CONTROL_ACTION_PENDING', '请先核对未确认的操作，不会重复输入。');
        if (this.panel) throw error('LOCAL_PANEL_OPEN', '额度面板已经打开，请先关闭。');
        await this.prepare('idle');
      } else {
        if (!this.panel || this.panel.requestId !== panelRequestId) throw error('PANEL_IDENTITY_MISMATCH', '当前面板已变化，未发送 Escape。');
        if (this.pending && !(this.pending.state === 'unknown' && ['command', 'close-panel'].includes(this.pending.action))) {
          throw error('CONTROL_ACTION_PENDING', '另一项操作仍在等待确认，未发送面板关闭按键。');
        }
        await this.verifyPanelRegistry();
        if (this.executionStatus !== 'waiting' || !(await this.capturePanel()).confirmed) throw error('LOCAL_PANEL_UNCONFIRMED', '当前画面不是可确认的用量面板，未发送 Escape。');
        // Explicit close also recovers an older unconfirmed /usage observation.
        // Cancel the old request ID, never replay it; native Escape rechecks the
        // exact panel and an empty input queue immediately before one key pair.
        if (this.pending) await this.cancelRequest(this.pending.requestId);
        this.pending = null; this.unknown = false; this.controlFault = null;
        this.panel.state = 'open';
        await this.persist(); await this.flushPersistence();
      }
      if (opening) { this.panel = { command: 'usage', requestId, state: 'opening', since: this.now() }; this.panelView = null; }
      else this.panel.state = 'closing';
      const record = await this.reserve(descriptor);
      if (record.state !== 'reserved') return this.localResult(record, true);
      try {
        await this.beforeInput(record); this.requireToken();
        const native = await this.native(this.request(opening ? 'send' : 'stop', opening ? { text: '/usage', submit: true } : { requireUsagePanel: true }));
        this.checkNative(native, opening ? 'INPUT_QUEUED' : 'STOP_QUEUED');
        if (native.acknowledged !== false || native.eventsWritten !== (opening ? 14 : 2) || (opening && native.submitted !== true)) throw error('NATIVE_INPUT_UNCONFIRMED', '本地面板输入入队情况未确认。');
        record.state = 'queued'; record.code = opening ? 'LOCAL_COMMAND_QUEUED' : 'LOCAL_PANEL_CLOSE_QUEUED'; record.since = this.now();
        this.lastAction = this.actionView(record); await this.persist(); await this.flushPersistence();
        await this.observePanel(opening);
        record.state = 'confirmed'; record.code = opening ? 'LOCAL_COMMAND_PANEL_CONFIRMED' : 'LOCAL_PANEL_CLOSED';
        this.pending = null; this.lastAction = this.actionView(record);
        if (opening) this.panel.state = 'open'; else { this.panel = null; this.panelView = null; }
        await this.persist(); await this.flushPersistence(); this.state();
        return { ...this.localResult(record), ...(!opening ? { panelRequestId } : {}) };
      } catch (failure) {
        if (this.panel) this.panel.state = 'unknown';
        this.markUnknown(record, codeOf(failure)); await this.flushPersistence();
        const unknown = error('CONTROL_OUTCOME_UNKNOWN', '本地面板操作结果未确认，请读取原画面后核对；不会重新输入。');
        unknown.uncertain = true; throw unknown;
      }
    });
  }

  async reserve(request) {
    const record = await super.reserve(request);
    if (record.state === 'reserved') {
      this.pending = record;
      try { await this.persist(); await this.flushPersistence(); }
      catch (failure) {
        this.unknown = true; record.state = 'unknown'; record.code = codeOf(failure);
        this.lastAction = this.actionView(record); this.state();
        throw error('CONTROL_STATE_UNAVAILABLE', '操作状态未能持久确认，未发送输入。');
      }
    }
    return record;
  }

  markUnknown(record, code) {
    super.markUnknown(record, code);
    void this.persist().catch(() => {});
  }

  confirm(code, emit = true) {
    super.confirm(code, emit);
    void this.persist().catch(() => {});
  }

  async perform(action, text, requestId) {
    if (action === 'send' && (this.executionStatus === 'busy' || this.pending?.busySend === true)) return performBusySend(this, text, requestId);
    await this.flushPersistence();
    try { return await super.perform(action, text, requestId); }
    catch (failure) {
      if (this.controlFault && !this.pending && this.operationLoaded && !this.persistenceFailure) {
        this.markUnknown({ ...this.descriptor(action, text, requestId), state: 'unknown',
          since: this.now(), baselineSeq: this.cursor, observedBusy: false }, this.controlFault);
      }
      if (['CONTROL_OUTCOME_UNKNOWN', 'CONTROL_RECONNECT_REQUIRED'].includes(failure.code)) {
        failure.message = '操作结果未确认，请核对原会话记录后继续操作；不会重新发送。';
      }
      throw failure;
    }
    finally {
      // Queued/unknown state must survive a service restart; never replay input.
      if (this.operationLoaded && !this.persistenceFailure) await this.persist();
      await this.flushPersistence();
    }
  }

  connect() { throw error('DIRECT_CONTROL_ONLY', '此会话可以直接发送，无需启用控制。', 405); }
  renew() { throw error('DIRECT_CONTROL_ONLY', '此会话没有控制租期。', 405); }
  disconnect() { throw error('DIRECT_CONTROL_ONLY', '直接控制无需解除；关闭页面不会停止 Claude。', 405); }

  inheritUnresolved(previousSessionId) {
    return this.lock(async () => {
      if (previousSessionId === this.binding.sessionId) return;
      this.requireToken(); await this.flushPersistence();
      const prior = (await this.operationStore.read(previousSessionId)).value;
      if (!prior?.pending) return;
      if (this.pending || this.unknown || this.panel) throw error('CLAUDE_UNRESOLVED_CONFLICT', '新旧会话均有未核对操作，未自动覆盖任一记录。');
      const previous = prior.pending;
      const record = { ...this.descriptor(previous.action, '', previous.requestId), textHash: previous.textHash,
        state: 'unknown', code: 'PREVIOUS_CLAUDE_SESSION_UNKNOWN', since: previous.since, baselineSeq: this.cursor,
        observedBusy: false, previousSessionId };
      this.pending = record; this.unknown = true; this.requests.set(record.requestId, record); this.lastAction = this.actionView(record);
      await this.persist(); await this.flushPersistence();
      await this.operationStore.transaction(previousSessionId, value => {
        if (value?.pending?.requestId !== previous.requestId) throw error('CLAUDE_UNRESOLVED_CHANGED', '旧会话的未决记录已变化，未自动覆盖。');
        return { ...value, pending: { ...value.pending, state: 'unknown', code: 'PREVIOUS_CLAUDE_SESSION_UNKNOWN' },
          unknown: true, lastAction: this.actionView(record), updatedAt: this.now() };
      });
      this.state();
    });
  }

  acknowledge({ requestId } = {}) {
    return this.lock(async () => {
      this.requireToken();
      await this.flushPersistence();
      this.descriptor('acknowledge', '', requestId);
      if (this.pending && this.pending.state !== 'unknown') throw error('CONTROL_ACTION_PENDING', '上一项操作仍在等待确认。');
      if (this.pending && this.pending.requestId !== requestId) throw error('ACKNOWLEDGEMENT_STALE', '当前未确认操作已变化，请重新读取记录后核对。');
      if (!this.pending && this.panel && this.panel.requestId !== requestId) throw error('ACKNOWLEDGEMENT_STALE', '必须核对当前面板的原请求编号。');
      if (this.pending?.action === 'select-project' && !this.pending.previousSessionId) await this.reconcileProject(this.pending);
      if (this.panel) {
        if (!(await this.reconcilePanel())) throw error('LOCAL_PANEL_UNCONFIRMED', '当前面板或输入框仍无法确认，请核对原 Claude。');
      } else if (this.pending?.action === 'answer' && isScreenRequestId(this.pending.questionRequestId)) {
        // Either the wizard is readable again (it is then shown as a fresh
        // card), or the CLI has left it. Nothing is typed in either case.
        await this.verifyPanelRegistry();
        if (this.executionStatus === 'waiting') {
          await this.discoverScreenQuestion();
          if (!this.screenQuestion) throw error('QUESTION_LAYOUT_UNCONFIRMED', '原终端的问题界面仍无法核对，未恢复操作；请在电脑上查看。');
        } else if (!['idle', 'busy'].includes(this.executionStatus)) throw error('QUESTION_STATE_UNCONFIRMED', '原问题结果尚未确认。');
      } else if (this.pending?.action === 'answer') {
        await this.verifyPanelRegistry(); await PalReadOnlySession.prototype.readTranscript.call(this);
        const question = this.questionRequests().find(item => item.requestId === this.pending.questionRequestId);
        if (question) {
          const observed = await this.native(this.request('question-inspect', { question: this.nativeQuestion(question) })); this.checkNative(observed, 'QUESTION_STATUS');
          if (observed.acknowledged !== false || observed.questionReady !== true) throw error('QUESTION_LAYOUT_UNCONFIRMED', '原问题或部分回答状态仍无法核对，未恢复操作。');
        } else if (!['idle', 'busy'].includes(this.executionStatus)) throw error('QUESTION_STATE_UNCONFIRMED', '原问题结果尚未确认。');
      } else await super.prepare(null);
      await this.cancelRequest(requestId);
      if (this.pending?.previousSessionId) {
        await this.operationStore.transaction(this.pending.previousSessionId, value => {
          if (!value?.pending && value?.lastAction?.requestId === requestId && value.lastAction.action === 'acknowledge') return undefined;
          if (value?.pending?.requestId !== requestId) throw error('ACKNOWLEDGEMENT_STALE', '旧会话的未决记录已变化，未清除当前阻塞。');
          return { ...value, pending: null, unknown: false, updatedAt: this.now(),
            lastAction: { requestId, action: 'acknowledge', state: 'confirmed', code: 'PREVIOUS_SESSION_REVIEW_ACKNOWLEDGED' } };
        });
      }
      this.pending = null; this.unknown = false; this.controlFault = null;
      this.lastAction = { requestId, action: 'acknowledge', state: 'confirmed', code: 'CONTROL_REVIEW_ACKNOWLEDGED' };
      await this.persist(); await this.flushPersistence();
      this.state();
      return { ...this.info(), requestId, action: 'acknowledge', code: 'CONTROL_REVIEW_ACKNOWLEDGED', acknowledged: true,
        ...(this.panel ? { panel: this.panelPublic() } : {}) };
    });
  }

  async pump() {
    return this.lock(async () => {
      if (!this.initialized || this.closed || this.controlClosing) return;
      // Recheck only after acquiring the same lock as /cd. A timer queued
      // while /cd was running must not later read the old, already moved path.
      if (this.pending?.action === 'select-project' && this.pending.state === 'unknown' && !this.pending.previousSessionId) {
        await this.verifyPanelRegistry(); await this.persistenceChain; return;
      }
      await PalReadOnlySession.prototype.pump.call(this);
      if (this.errorCode) { await this.persistenceChain; return; }
      if (this.pending?.action === 'answer' && typeof this.pending.questionRequestId === 'string' && !isScreenRequestId(this.pending.questionRequestId) && !this.pending.previousSessionId && this.caughtUp && !this.errorCode && !this.persistenceFailure &&
          (!this.pending.originBindingHash || this.pending.originBindingHash === this.bindingFingerprint()) &&
          this.questionResolution(this.pending.questionRequestId) &&
          !this.questionRequests().some(item => item.requestId === this.pending.questionRequestId)) {
        const code = this.questionResolution(this.pending.questionRequestId).failed ? 'QUESTION_CANCELLED' : this.pending.answerSubmitted ? 'QUESTION_ANSWER_CONFIRMED' : 'QUESTION_RESOLVED';
        this.pending.state = 'queued'; this.unknown = false; this.controlFault = null; this.confirm(code);
      }
      await this.observeScreenQuestion();
      if (observeBusySend(this) || observeCompact(this)) { /* Original receipts have their own timeout policy. */ }
      else if (this.pending?.state === 'queued' && this.now() - this.pending.since >= 30000) this.markUnknown(this.pending, 'CONFIRMATION_TIMEOUT');
      else if (this.viewState() !== this.previousViewState) this.state();
      await this.persistenceChain;
      if (this.panel?.state === 'open' && !this.pending && !this.unknown && this.executionStatus !== 'waiting') {
        try { await this.reconcilePanel(); }
        catch { if (this.panel) this.panel.state = 'unknown'; }
        await this.persist(); await this.flushPersistence();
      }
    }).catch(failure => { if (!this.closed && !this.controlClosing) super.fail(failure, 'CLAUDE_POLL_UNAVAILABLE'); });
  }

  async close() {
    // Revoke immediately, then persist any queued operation before the base
    // closes the read handle and clears its in-memory pending record.
    this.controlClosing = true;
    await this.controlChain;
    if (this.operationLoaded && !this.persistenceFailure) await this.persist().catch(() => {});
    await this.persistenceChain;
    await super.close();
  }
}

module.exports = { ClaudeDirectControlSession };
