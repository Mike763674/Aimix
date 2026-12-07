'use strict';

const { readHistoryEvents, appendHistory, resetHistory } = require('./history-pagination.cjs');
const { publicConversationId } = require('./conversation-identity.cjs');

const fs = require('node:fs/promises');
const path = require('node:path');
const { runHelper, parseOutput } = require('./native-runner.cjs');
const { identityWorker } = require('./identity-worker.cjs');
const { EventEmitter } = require('node:events');
const { validatePalSelection, assertProcessSnapshot } = require('./pal-preflight.cjs');
const { createTranscriptReader } = require('./transcripts.cjs');
const { BridgeError } = require('./errors.cjs');
const { isClaudeProfileId, isSpareClaudeProfile, windowProfileId, claudePathForbiddenFor } = require('./claude-profile.cjs');
const { createPumpScheduler } = require('./pump-scheduler.cjs');

const FIELDS = ['executable', 'configDir', 'sessionFile', 'sessionId', 'pid', 'createdAt'];
const IDENTIFY_INTERVAL_MS = 3000;
const RECOVERY_BASE_MS = 2000;
const RECOVERY_MAX_MS = 30000;
// The registry codes cover the CLI rewriting or briefly removing its own status
// file. A sessionId/path change is never listed: those stay permanent failures.
const RECOVERABLE = new Set(['PAL_IDENTIFY_TIMEOUT', 'PAL_IDENTIFY_START_FAILED', 'PAL_IDENTIFY_PIPE_FAILED',
  'PAL_RECOVERY_HELPER_TIMEOUT', 'PAL_RECOVERY_HELPER_START_FAILED', 'PAL_RECOVERY_HELPER_PIPE_FAILED',
  'PAL_REGISTRY_MISSING', 'PAL_REGISTRY_INVALID', 'PAL_REGISTRY_UNAVAILABLE']);
const MAX_METADATA_BYTES = 65536;
const HELPER = path.join(__dirname, 'native', 'console_bridge.py');
const samePath = (a, b) => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
const safeCode = (error, fallback) => typeof error?.code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(error.code) ? error.code : fallback;
const metadataError = (code, message) => new BridgeError(code, message, 409);
// Claude CLI 2.1.304 writes "shell" only when its REPL state is "idle" and a
// background bash task is still running: the prompt accepts input exactly as
// when idle. Every other unknown value stays unknown.
const claudeReplStatus = status => status === 'shell' ? 'idle' : status;

function identityRequest(binding) {
  return { operation: 'identify', pid: binding.pid, expectedExe: binding.executable, expectedCreatedAt: binding.createdAt };
}

function judgeIdentity(value) {
  if (value?.ok !== true || value.code !== 'IDENTIFY_OK') {
    throw metadataError(safeCode(value, 'PAL_IDENTIFY_FAILED'), '指定进程的身份检查未通过，已停止读取。');
  }
  return { ok: true, pid: value.pid, identity: { exe: value.identity?.exe, createdAt: value.identity?.createdAt } };
}

// The periodic identity check goes to the resident worker (identity-worker.cjs).
// If that worker cannot answer, the same read is asked once of a one-shot
// helper; an injected spawnProcess (tests) always uses the one-shot helper.
async function identifyNative(binding, { spawnProcess, pythonPath = 'python', timeoutMs = 5000, resident = !spawnProcess } = {}) {
  if (resident) {
    try { return judgeIdentity(await identityWorker(pythonPath).identify(identityRequest(binding), timeoutMs)); }
    catch (failure) {
      if (!failure?.transport) throw failure;
      if (failure.reason === 'timeout') throw metadataError('PAL_IDENTIFY_TIMEOUT', '只读身份检查超时，已停止读取。');
    }
  }
  return identifyOnce(binding, { spawnProcess, pythonPath, timeoutMs });
}

function identifyOnce(binding, { spawnProcess, pythonPath, timeoutMs }) {
  // Only this newly spawned metadata helper is ever stopped, never the AI PID.
  return runHelper({ pythonPath, script: HELPER, input: identityRequest(binding), timeoutMs, maxOutput: MAX_METADATA_BYTES, spawnProcess }).then(run => {
    if (!run.ok) {
      if (run.reason === 'spawn' || run.reason === 'start') throw metadataError('PAL_IDENTIFY_START_FAILED', '无法启动只读身份检查程序。');
      if (run.reason === 'timeout') throw metadataError('PAL_IDENTIFY_TIMEOUT', '只读身份检查超时，已停止读取。');
      if (run.reason === 'pipe') throw metadataError('PAL_IDENTIFY_PIPE_FAILED', '身份检查通道不可用。');
      throw metadataError('PAL_IDENTIFY_PROTOCOL', '身份检查返回了无效数据。');
    }
    const value = parseOutput(run);
    if (value === undefined) throw metadataError('PAL_IDENTIFY_PROTOCOL', '身份检查返回了无效数据。');
    if (run.exitCode !== 0) throw metadataError(safeCode(value, 'PAL_IDENTIFY_FAILED'), '指定进程的身份检查未通过，已停止读取。');
    return judgeIdentity(value);
  });
}

async function readRegistrySnapshot(registryPath, binding) {
  const expected = path.join(binding.configDir, 'sessions', String(binding.pid) + '.json');
  const protectedForBinding = value => claudePathForbiddenFor(binding.profileId, value);
  if (!samePath(registryPath, expected) || protectedForBinding(registryPath)) {
    throw metadataError('PAL_REGISTRY_PATH_INVALID', '会话注册文件不在明确指定的位置。');
  }
  let handle;
  try {
    const real = await fs.realpath(registryPath);
    // Reject a junction/symlink redirect before opening or reading its target.
    if (!samePath(real, expected) || protectedForBinding(real)) {
      throw metadataError('PAL_REGISTRY_PATH_CHANGED', '会话注册文件的位置发生变化。');
    }
    const before = await fs.stat(real, { bigint: true });
    if (!before.isFile() || before.size > BigInt(MAX_METADATA_BYTES)) {
      throw metadataError('PAL_REGISTRY_INVALID', '会话注册信息无效或过大。');
    }
    handle = await fs.open(real, 'r');
    const opened = await handle.stat({ bigint: true });
    const after = await fs.realpath(registryPath);
    if (!samePath(after, expected) || protectedForBinding(after)) {
      throw metadataError('PAL_REGISTRY_PATH_CHANGED', '会话注册文件的位置发生变化。');
    }
    const named = await fs.stat(after, { bigint: true });
    if (!opened.isFile()) throw metadataError('PAL_REGISTRY_INVALID', '会话注册文件类型无效。');
    if (before.dev !== opened.dev || before.ino !== opened.ino || named.dev !== opened.dev || named.ino !== opened.ino) {
      throw metadataError('PAL_REGISTRY_TRANSIENT', '会话注册文件正在原位更新。');
    }
    const buffer = Buffer.alloc(MAX_METADATA_BYTES + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead > MAX_METADATA_BYTES) throw metadataError('PAL_REGISTRY_INVALID', '会话注册信息过大。');
    let value;
    try { value = JSON.parse(buffer.subarray(0, bytesRead).toString('utf8')); }
    catch { throw metadataError('PAL_REGISTRY_INCOMPLETE', '会话注册信息尚不完整。'); }
    // Fixed-vocabulary hint only (e.g. "input needed"); never free text.
    const waitingFor = typeof value?.waitingFor === 'string' && /^[a-z][a-z -]{0,39}$/.test(value.waitingFor) ? value.waitingFor : null;
    return { pid: value?.pid, sessionId: value?.sessionId, status: claudeReplStatus(value?.status), waitingFor };
  } catch (error) {
    if (error instanceof BridgeError) throw error;
    throw metadataError(error.code === 'ENOENT' ? 'PAL_REGISTRY_MISSING' : 'PAL_REGISTRY_UNAVAILABLE',
      '指定会话注册信息不可用，等待明确的有效会话后再绑定。');
  } finally {
    if (handle) await handle.close();
  }
}

async function readRegistryFile(registryPath, binding, { readSnapshot = readRegistrySnapshot,
  wait = () => new Promise(resolve => setTimeout(resolve, 25)) } = {}) {
  const expected = path.join(binding.configDir, 'sessions', String(binding.pid) + '.json');
  if (!samePath(registryPath, expected) || claudePathForbiddenFor(binding.profileId, registryPath)) {
    throw metadataError('PAL_REGISTRY_PATH_INVALID', '会话注册文件不在明确指定的位置。');
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      // Every attempt starts over with strict realpath validation of this exact
      // derived path. No alternate PID, filename, directory or link is followed.
      return await readSnapshot(registryPath, binding);
    } catch (error) {
      const transient = ['PAL_REGISTRY_TRANSIENT', 'PAL_REGISTRY_INCOMPLETE', 'PAL_REGISTRY_MISSING'].includes(error.code);
      if (attempt === 0 && transient) { await wait(); continue; }
      if (error.code === 'PAL_REGISTRY_INCOMPLETE') throw metadataError('PAL_REGISTRY_INVALID', '会话注册信息仍不完整或无效。');
      if (error.code === 'PAL_REGISTRY_TRANSIENT') throw metadataError('PAL_REGISTRY_UNAVAILABLE', '会话注册信息持续变化，已停止读取。');
      throw error;
    }
  }
}

class PalReadOnlySession extends EventEmitter {
  constructor(bindingData, options = {}) {
    super();
    if (!bindingData || typeof bindingData !== 'object' || Array.isArray(bindingData) ||
        Object.keys(bindingData).some(key => ![...FIELDS, 'profileId', 'phase'].includes(key)) ||
        (bindingData.profileId !== undefined && (!isClaudeProfileId(bindingData.profileId) || (isSpareClaudeProfile(bindingData.profileId) && options.allowSpareAccount !== true))) ||
        (bindingData.phase !== undefined && bindingData.phase !== 'read-only' && !(options.allowPendingTranscript === true && bindingData.phase === 'awaiting-transcript' && bindingData.sessionFile === null)) ||
        FIELDS.some(key => !Object.hasOwn(bindingData, key))) {
      throw new BridgeError('INVALID_PAL_BINDING', '仅接受明确指定的 Pal 只读绑定。', 403);
    }
    if (['executable', 'configDir', 'sessionFile'].some(key => claudePathForbiddenFor(bindingData.profileId, bindingData[key]))) {
      throw new BridgeError('PROTECTED_PATH', '保护环境不能用于 Pal 只读接入。', 403);
    }
    if (bindingData.profileId?.includes('--') && windowProfileId(bindingData) !== bindingData.profileId) {
      throw new BridgeError('CLAUDE_WINDOW_ID_MISMATCH', '窗口编号与原进程身份不一致。', 403);
    }
    this.selection = Object.freeze(Object.fromEntries(FIELDS.map(key => [key, bindingData[key]])));
    this.expectedPhase = bindingData.phase || 'read-only';
    this.assertProcessSnapshot = options.assertProcessSnapshot || assertProcessSnapshot;
    this.id = bindingData.profileId || 'pal-cli-lab';
    this.label = options.label || 'Pal CLI · 只读';
    this.provider = 'claude';
    this.status = 'initializing';
    this.executionStatus = 'unknown';
    this.waitingFor = null;
    this.errorCode = null;
    this.connectionRecovery = null;
    this.recoveryClockAt = null;
    resetHistory(this);
    this.cursor = 0;
    this.binding = null;
    this.registryPath = null;
    this.reader = null;
    this.timer = null;
    this.initializeTimer = null;
    this.initializeRecovery = null;
    this.closed = false;
    this.initialized = false;
    this.initializing = null;
    this.chain = Promise.resolve();
    this.lastIdentityCheck = null;
    this.now = options.now || Date.now;
    this.autoPoll = options.autoPoll !== false;
    this.readLimitReached = false;
    this.readCount = 0;
    let continuedFrom = 0;
    // Stat-only freshness probe of the bound log and this process's own
    // registry record; see pump-scheduler.cjs. Paths follow a moved binding.
    this.scheduler = createPumpScheduler({ pump: () => this.pump(), closed: () => this.closed,
      paths: () => [this.binding?.sessionFile, this.registryPath],
      // Only a pump that really read a chunk may ask for the next one: a cycle
      // that returned early (recovery wait, pending project move) never does.
      catchingUp: () => {
        const read = this.readCount !== continuedFrom; continuedFrom = this.readCount;
        return read && this.readLimitReached && this.initialized && !this.errorCode;
      },
      ...(options.changeProbeMs === undefined ? {} : { changeProbeMs: options.changeProbeMs }) });
    this.validateSelection = options.validateSelection || (data => validatePalSelection(data, { profileId: this.id, protectedRoots: options.protectedRoots || [] }));
    this.identify = options.identify || (binding => identifyNative(binding, { pythonPath: options.pythonPath || 'python', spawnProcess: options.spawnProcess }));
    this.readRegistry = options.readRegistry || readRegistryFile;
    this.createReader = options.createReader || createTranscriptReader;
  }

  info() {
    return { id: this.id, label: this.label, provider: this.provider, kind: 'real', status: this.status,
      conversationId: publicConversationId(this.binding?.sessionId),
      capabilities: { read: this.initialized && !this.closed && !this.errorCode, write: false },
      source: 'explicit-local-transcript', executionStatus: this.executionStatus, sourceStatus: this.executionStatus, errorCode: this.errorCode,
      connectionRecovery: this.connectionRecovery ? { ...this.connectionRecovery } : null };
  }

  state() {
    this.emit('state', { status: this.status, sourceStatus: this.executionStatus, executionStatus: this.executionStatus,
      code: this.errorCode, capabilities: this.info().capabilities, connectionRecovery: this.info().connectionRecovery });
  }

  fail(error, fallback = 'PAL_READ_SOURCE_UNAVAILABLE') {
    if (this.closed || (this.errorCode && !this.connectionRecovery)) return;
    this.errorCode = error?.code === 'PATH_NOT_FOUND' && error.field === 'sessionFile' ? 'PAL_TRANSCRIPT_MISSING' : safeCode(error, fallback);
    this.status = 'error';
    this.executionStatus = 'unknown';
    // Keep the exact reader and its consumed-byte checkpoint during a temporary
    // helper outage. Closing it would erase the evidence needed for recovery.
    if (RECOVERABLE.has(this.errorCode) && this.initialized && this.binding?.phase === 'read-only' &&
        this.reader && typeof this.reader.continuity === 'function' && typeof this.reader.verifyRelocation === 'function') {
      if (!this.connectionRecovery) this.recoveryClockAt = this.now();
      this.connectionRecovery = { state: 'retrying', code: this.errorCode,
        retryAt: this.connectionRecovery?.retryAt ?? this.now() + RECOVERY_BASE_MS,
        attempts: this.connectionRecovery?.attempts ?? 0 };
    } else {
      this.connectionRecovery = null;
      this.recoveryClockAt = null;
      clearInterval(this.timer); this.timer = null;
    }
    this.state();
  }

  async verify(force = false, { updateState = true } = {}) {
    const now = this.now();
    if (force || this.lastIdentityCheck === null || now < this.lastIdentityCheck || now - this.lastIdentityCheck >= IDENTIFY_INTERVAL_MS) {
      let snapshot;
      try { snapshot = await this.identify(this.binding); }
      catch (error) { throw metadataError(safeCode(error, 'PAL_IDENTIFY_FAILED'), '指定 Pal 进程无法核对，已停止读取。'); }
      if (!snapshot || snapshot.ok === false) throw metadataError(safeCode(snapshot, 'PAL_IDENTIFY_FAILED'), '指定 Pal 进程无法核对，已停止读取。');
      this.assertProcessSnapshot(this.binding, snapshot);
      this.lastIdentityCheck = this.now();
    }
    if (this.closed) return;
    return this.verifyRegistry({ updateState });
  }

  // The registry, session and execution-state half of verify(), without the
  // identity helper. Only a caller that proves the same process natively in the
  // same operation (a console probe) may use it on its own.
  async verifyRegistry({ updateState = true } = {}) {
    let registry;
    try { registry = await this.readRegistry(this.registryPath, this.binding); }
    catch (error) { throw metadataError(safeCode(error, 'PAL_REGISTRY_UNAVAILABLE'), '指定会话注册信息无法核对。'); }
    if (!registry || registry.pid !== this.binding.pid || typeof registry.sessionId !== 'string' ||
        registry.sessionId.toLowerCase() !== this.binding.sessionId.toLowerCase()) {
      throw metadataError('PAL_REGISTRY_IDENTITY_MISMATCH', '进程与会话注册标识已变化，已停止读取。');
    }
    const executionStatus = ['busy', 'idle', 'waiting'].includes(registry.status) ? registry.status : 'unknown';
    if (updateState && !this.connectionRecovery) this.waitingFor = executionStatus === 'waiting' && typeof registry.waitingFor === 'string' ? registry.waitingFor : null;
    if (updateState && !this.connectionRecovery && executionStatus !== this.executionStatus) {
      this.executionStatus = executionStatus;
      if (this.initialized && !this.closed) this.state();
    }
    return executionStatus;
  }

  async verifyRecoveryBinding() { /* Read-only sessions have no console writer. */ }

  async recoverReadConnection() {
    const recovery = this.connectionRecovery, binding = this.binding, reader = this.reader;
    if (!recovery || this.closed || this.controlClosing) return false;
    const now = this.now();
    if (this.recoveryClockAt !== null && now < this.recoveryClockAt) {
      this.recoveryClockAt = now;
      recovery.retryAt = now + Math.min(RECOVERY_MAX_MS, RECOVERY_BASE_MS * 2 ** Math.min(recovery.attempts, 5));
      this.state(); return false;
    }
    if (now < recovery.retryAt) return false;
    recovery.attempts++;
    try {
      const checked = await this.validateSelection(this.selection);
      if (!checked || ['profileId', 'phase', ...FIELDS].some(key => checked[key] !== binding[key])) {
        throw metadataError('PAL_RECOVERY_BINDING_CHANGED', '原窗口或日志绑定发生变化，未恢复连接。');
      }
      await this.verify(true, { updateState: false });
      await this.verifyRecoveryBinding();
      const evidence = await reader.continuity();
      if (!evidence) throw metadataError('PAL_RECOVERY_CONTINUITY_UNAVAILABLE', '缺少原日志连续性证据，未恢复连接。');
      const verified = await reader.verifyRelocation(binding.sessionFile, evidence);
      if (verified?.verified !== true) throw metadataError('PAL_RECOVERY_CONTINUITY_UNAVAILABLE', '原日志连续性尚未核对。');
      const executionStatus = await this.verify(true, { updateState: false });
      if (this.closed || this.controlClosing) return false;
      if (this.binding !== binding || this.reader !== reader || this.connectionRecovery !== recovery) {
        throw metadataError('PAL_RECOVERY_BINDING_CHANGED', '核对期间原连接发生变化，未恢复连接。');
      }
      this.errorCode = null; this.connectionRecovery = null; this.recoveryClockAt = null;
      this.status = 'read-only'; this.executionStatus = executionStatus;
      this.state();
      return true;
    } catch (error) {
      if (this.closed || this.controlClosing) return false;
      if (this.connectionRecovery !== recovery) return false;
      if (RECOVERABLE.has(error?.code)) {
        this.errorCode = error.code; recovery.code = error.code;
        this.recoveryClockAt = this.now();
        recovery.retryAt = this.now() + Math.min(RECOVERY_MAX_MS, RECOVERY_BASE_MS * 2 ** Math.min(recovery.attempts, 5));
        this.status = 'error'; this.executionStatus = 'unknown'; this.state();
        return false;
      }
      this.fail(error);
      await reader.close().catch(() => {});
      return false;
    }
  }

  initialize() {
    if (this.closed) return Promise.reject(metadataError('PAL_SESSION_CLOSED', '只读会话已关闭。'));
    if (this.initializing) return this.initializing;
    // Captured before any subclass step runs: a retried start must not erase
    // a failure reported meanwhile (e.g. a window conflict); that stays final.
    this.initializeRecovery = this.connectionRecovery?.phase === 'initialize' ? this.connectionRecovery : null;
    this.initializing = this.initializeOnce();
    return this.initializing;
  }

  async initializeOnce() {
    const recovery = this.initializeRecovery ?? null;
    const unchanged = () => {
      if (this.connectionRecovery !== recovery) throw metadataError(this.errorCode || 'PAL_SESSION_CLOSED', '核对期间原连接发生变化，未启用会话读取。');
    };
    try {
      const binding = await this.validateSelection(this.selection);
      if (!binding || binding.profileId !== this.id || binding.phase !== this.expectedPhase) {
        throw new BridgeError('INVALID_PAL_BINDING', '预检没有返回有效的 Pal 只读绑定。', 403);
      }
      this.binding = Object.freeze({ ...binding });
      this.registryPath = path.join(this.binding.configDir, 'sessions', String(this.binding.pid) + '.json');
      if (this.closed) throw metadataError('PAL_SESSION_CLOSED', '只读会话已关闭。');
      const executionStatus = await this.verify(true);
      if (this.closed) throw metadataError('PAL_SESSION_CLOSED', '只读会话已关闭。');
      unchanged();
      this.reader = this.createReader({ root: path.join(this.binding.configDir, 'projects'), file: this.binding.sessionFile,
        provider: 'claude', sourceId: this.id });
      await this.readTranscript();
      if (this.closed) throw metadataError('PAL_SESSION_CLOSED', '只读会话已关闭。');
      unchanged();
      if (recovery) { this.errorCode = null; this.connectionRecovery = null; this.recoveryClockAt = null; this.executionStatus = executionStatus; }
      this.initialized = true;
      this.status = 'read-only';
      this.state();
      if (this.autoPoll) {
        // A backlog larger than the first chunk continues from the first
        // regular tick, after a subclass has finished its own start-up.
        this.timer = this.scheduler.start();
      }
      return this.info();
    } catch (error) {
      const previous = this.connectionRecovery?.phase === 'initialize' ? this.connectionRecovery : null;
      this.fail(error);
      if (this.reader) await this.reader.close().catch(() => {});
      this.reader = null;
      this.retryInitialize(previous);
      throw metadataError(this.errorCode || 'PAL_SESSION_CLOSED',
        this.errorCode === 'PAL_TRANSCRIPT_MISSING' ? '指定会话日志尚未出现，等待日志就绪后重新绑定。' : 'Pal 只读验证未通过，未启用会话读取。');
    }
  }

  // A helper timeout or a registry rewrite while starting (e.g. the bridge
  // restarting under load) is retried from scratch on the read-recovery
  // backoff. Nothing was read yet, so no checkpoint is needed; any other
  // failure stays final, and a session closed by its owner never retries.
  retryInitialize(previous) {
    if (this.closed || this.initialized || this.history.length || !RECOVERABLE.has(this.errorCode)) return;
    const attempts = previous ? previous.attempts + 1 : 0;
    const delay = Math.min(RECOVERY_MAX_MS, RECOVERY_BASE_MS * 2 ** Math.min(attempts, 5));
    this.connectionRecovery = { state: 'retrying', phase: 'initialize', code: this.errorCode, retryAt: this.now() + delay, attempts };
    clearTimeout(this.initializeTimer);
    this.initializeTimer = setTimeout(() => {
      this.initializeTimer = null;
      if (this.closed || this.initialized) return;
      this.initializing = null;
      this.initialize().catch(() => {});
    }, delay);
    this.initializeTimer.unref?.();
    this.state();
  }

  async readTranscript() {
    this.readLimitReached = false; this.readCount++;
    const result = await this.reader.readNew();
    if (this.closed) return;
    if (result.reset) throw metadataError('READ_SOURCE_REPLACED', '会话日志被替换或截断，需要重新核对绑定。');
    for (const event of result.events) {
      if (event.sourceId !== this.id) throw metadataError('PAL_EVENT_SOURCE_MISMATCH', '记录来源不符合指定会话。');
    }
    for (const event of result.events) {
      appendHistory(this, event);
      this.cursor = event.seq;
      this.emit('transcript', event);
    }
    // More bytes were already waiting: the scheduler reads on without a tick.
    this.readLimitReached = result.warnings?.some(warning => warning.code === 'READ_LIMIT_REACHED') === true;
    if (result.warnings?.length) this.emit('warning', { code: 'TRANSCRIPT_WARNING', count: result.warnings.length });
  }

  pump() {
    this.chain = this.chain.then(async () => {
      if (!this.initialized || this.closed || !this.reader) return;
      if (this.errorCode && !(await this.recoverReadConnection())) return;
      await this.verify();
      if (!this.closed) await this.readTranscript();
    }).catch(async error => {
      this.fail(error);
      if (this.reader && !this.connectionRecovery) await this.reader.close().catch(() => {});
    });
    return this.chain;
  }

  readEvents(after = 0, paging) {
    return { ...readHistoryEvents(this.history, after, paging, this.historyDropped), status: this.status, cursor: this.cursor,
      sourceStatus: this.executionStatus, executionStatus: this.executionStatus, errorCode: this.errorCode,
      connectionRecovery: this.connectionRecovery ? { ...this.connectionRecovery } : null };
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    this.connectionRecovery = null;
    this.recoveryClockAt = null;
    clearInterval(this.timer);
    this.timer = null;
    clearTimeout(this.initializeTimer);
    this.initializeTimer = null;
    await this.initializing?.catch(() => {});
    await this.chain;
    if (this.reader) await this.reader.close();
    this.status = 'closed';
  }
}

module.exports = { PalReadOnlySession, readRegistryFile, claudeReplStatus, identifyNative };
