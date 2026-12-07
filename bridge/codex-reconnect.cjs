'use strict';

const path = require('node:path');
const { runHelper } = require('./native-runner.cjs');
const { BridgeError } = require('./errors.cjs');
const { validateCodexTurnControlRequest } = require('./codex-turn-control.cjs');
const { loadCodexDesktopConfig } = require('./codex-desktop-manager.cjs');
const { isRegisteredCodexUpgrade } = require('./codex-installation.cjs');
const PREFIX = '\\\\.\\pipe\\codex-app-tools-';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const same = (a, b) => typeof a === 'string' && typeof b === 'string' && path.win32.normalize(a).toLowerCase() === path.win32.normalize(b).toLowerCase();
const fail = code => new BridgeError(code, '原 Codex 桌面连接尚未通过身份核验，未发送或重放请求。', 409);
const codeOf = failure => /^[A-Z][A-Z0-9_]{0,79}$/.test(failure?.code || '') ? failure.code : 'CODEX_RECONNECT_UNAVAILABLE';

function discoverCodexPipes(identity, { pythonPath, spawnProcess, timeoutMs = 10000 } = {}) {
  const binding = { pid: identity.pid, executable: identity.exe, createdAt: identity.createdAt, appToolsPipePath: PREFIX + '00000000-0000-4000-8000-000000000000' };
  validateCodexTurnControlRequest({ operation: 'identify', binding });
  if (typeof binding.createdAt !== 'string' || !/^[1-9]\d{0,19}$/.test(binding.createdAt)) throw fail('INVALID_CODEX_SELECTION');
  return runHelper({ pythonPath, script: path.join(__dirname, 'native', 'codex_pipe_discovery.py'),
    input: { pid: binding.pid, executable: binding.executable, createdAt: binding.createdAt }, timeoutMs, maxOutput: 32768, spawnProcess }).then(run => {
    if (!run.ok) throw fail({ timeout: 'CODEX_DISCOVERY_TIMEOUT', pipe: 'CODEX_DISCOVERY_IO_FAILED', output: 'CODEX_DISCOVERY_TOO_LARGE' }[run.reason] || 'CODEX_DISCOVERY_UNAVAILABLE');
    try {
      const value = JSON.parse(run.output.toString('utf8'));
      if (run.exitCode !== 0 || value.ok !== true) throw fail(codeOf(value));
      if (value.code !== 'CODEX_PIPE_CANDIDATES' || value.acknowledged !== false || value.uncertain !== false ||
          value.identity?.pid !== identity.pid || value.identity.createdAt !== identity.createdAt || !same(value.identity.exe, identity.exe) ||
          !Array.isArray(value.pipePaths) || value.pipePaths.length > 64 || new Set(value.pipePaths).size !== value.pipePaths.length ||
          value.pipePaths.some(pipe => typeof pipe !== 'string' || !pipe.startsWith(PREFIX) || !UUID.test(pipe.slice(PREFIX.length)))) throw fail('CODEX_DISCOVERY_INVALID');
      return { identity: { ...value.identity }, pipePaths: [...value.pipePaths] };
    } catch (failure) { throw failure instanceof BridgeError ? failure : fail('CODEX_DISCOVERY_INVALID'); }
  });
}

class CodexReconnectManager {
  constructor({ projectRoot, lifecycleManager, getManager, setManager, createManager, discover = discoverCodexPipes,
    bind = (...args) => require('./codex-binding.cjs').bindCodexDesktop(...args), loadConfig = loadCodexDesktopConfig,
    now = Date.now, minimumRefreshMs = 1000, coordinateBinding = task => task() } = {}) {
    this.projectRoot = projectRoot; this.lifecycle = lifecycleManager; this.getManager = getManager; this.setManager = setManager;
    this.createManager = createManager; this.discover = discover; this.bind = bind; this.loadConfig = loadConfig;
    this.coordinateBinding = coordinateBinding;
    this.now = now; this.minimumRefreshMs = minimumRefreshMs; this.lastRefresh = null; this.refreshing = null; this.closed = false;
    this.state = 'waiting'; this.errorCode = null;
    // Set from the moment the old manager starts closing until its replacement
    // is installed (or the swap failed). Requests for a Codex conversation wait
    // for it instead of reaching the closed manager.
    this.swap = null;
  }
  info() { return { state: this.state, ...(this.errorCode ? { errorCode: this.errorCode } : {}) }; }
  // Resolves once no manager swap is in progress, or after timeoutMs, so a
  // request is delayed by a reconnect but never held indefinitely by one.
  async settled(timeoutMs = 20000) {
    const pending = this.swap;
    if (!pending) return;
    let timer;
    await Promise.race([pending, new Promise(resolve => { timer = setTimeout(resolve, timeoutMs); })]);
    clearTimeout(timer);
  }
  refresh({ force = false } = {}) {
    if (this.closed || typeof this.lifecycle?.connectionIdentity !== 'function') return Promise.resolve();
    if (this.refreshing) return this.refreshing;
    const now = this.now();
    if (!force && this.lastRefresh !== null && now >= this.lastRefresh && now - this.lastRefresh < this.minimumRefreshMs) return Promise.resolve();
    this.lastRefresh = now; this.refreshing = this.run().finally(() => { this.refreshing = null; }); return this.refreshing;
  }
  async run() {
    let replacement, replacementOwnsDesktop = false, swapped;
    try {
      const current = this.getManager(), config = current?.config || await this.loadConfig(this.projectRoot);
      if (!config) { this.state = 'blocked'; this.errorCode = 'CODEX_RECONNECT_SOURCE_REQUIRED'; return; }
      const selected = await this.lifecycle.connectionIdentity('codex-desktop');
      if (this.closed) return;
      // The original desktop has exited. Keep the manager so its selections can
      // be restored after a restart, but stop presenting it as connected.
      if (!selected) { this.state = 'waiting'; this.errorCode = null; current?.markDesktopStopped?.(); return; }
      const identity = selected.identity;
      // Store updates move the registered application to a versioned path.
      // Accept that move only after lifecycle verified the same current-user
      // package family. Discovery also verifies ownership of the app tools pipe.
      if (!identity || !same(identity.exe, selected.source?.executable) ||
          (!same(identity.exe, config.binding.executable) &&
            !isRegisteredCodexUpgrade(config.binding.executable, identity.exe, selected.installation))) throw fail('CODEX_RECONNECT_TARGET_MISMATCH');
      if (current && current.config.binding.pid === identity.pid && current.config.binding.createdAt === identity.createdAt) {
        try {
          await current.verify('identifyRead');
          // A transient empty lifecycle scan can precede this exact instance being verified again.
          current.desktopRunning = true;
          if (!current.available) { await current.catalog(); if (current.available) await current.restoreSelectedSessions(); }
          this.state = current.available ? 'ready' : 'blocked'; this.errorCode = current.errorCode || null; return;
        } catch { /* A stale pipe may be rediscovered only for this exact GUI. */ }
      }
      const discovered = await this.discover(identity, { pythonPath: selected.source.pythonPath || config.pythonPath });
      if (this.closed) return;
      if (discovered.identity?.pid !== identity.pid || discovered.identity.createdAt !== identity.createdAt || !same(discovered.identity.exe, identity.exe)) throw fail('CODEX_RECONNECT_IDENTITY_CHANGED');
      if (discovered.pipePaths.length !== 1) { this.state = discovered.pipePaths.length ? 'ambiguous' : 'waiting'; this.errorCode = discovered.pipePaths.length ? 'MULTIPLE_CODEX_APP_PIPES' : 'CODEX_APP_PIPE_UNAVAILABLE'; return; }
      this.state = 'binding';
      const result = await this.coordinateBinding(() => {
        if (this.closed) throw fail('CODEX_RECONNECT_CLOSED');
        return this.bind({ projectRoot: this.projectRoot, pid: identity.pid, executable: identity.exe,
          expectedCreatedAt: identity.createdAt, pythonPath: selected.source.pythonPath || config.pythonPath, apply: true },
        { env: { CODEX_APP_TOOLS_PIPE_PATH: discovered.pipePaths[0], CODEX_THREAD_ID: config.callerThreadId } });
      });
      if (!result?.ok || result.written !== true || result.inputSent !== false || result.stopRequested !== false) throw fail('CODEX_RECONNECT_SAVE_UNCONFIRMED');
      const next = await this.loadConfig(this.projectRoot);
      if (!next || next.binding.pid !== identity.pid || next.binding.createdAt !== identity.createdAt || next.pipePath !== discovered.pipePaths[0] ||
          next.callerThreadId !== config.callerThreadId || !same(next.binding.executable, identity.exe)) throw fail('CODEX_RECONNECT_CONFIG_CHANGED');
      if (this.closed) return;
      const oldBindingId = current?.bindingId;
      // The old manager is closed first: two managers must never hold sessions
      // and operation state of the same conversations at once. From here until
      // the replacement is installed, conversation requests wait (settled()).
      this.swap = new Promise(resolve => { swapped = resolve; });
      for (const session of current?.sessions.values() || []) session.emit?.('reset', { code: 'CODEX_INSTANCE_CHANGED' });
      await current?.close();
      replacement = this.createManager({ projectRoot: this.projectRoot, config: next });
      replacementOwnsDesktop = true;
      await replacement.initialize();
      if (replacement.available && oldBindingId) {
        for (const snapshot of await replacement.operationStore.list()) {
          if (snapshot.value.bindingId !== oldBindingId) continue;
          const value = snapshot.value;
          try {
            const entry = await replacement.confirmThreadMetadata(value.threadId, value.cwd, true);
            if (entry) await replacement.selectEntry(entry);
            replacement.restoreFailures?.delete(value.threadId);
          } catch (failure) {
            if (replacement.closed || this.closed) throw failure;
            replacement.restoreFailures?.set(value.threadId, codeOf(failure));
          }
        }
      }
      if (this.closed) { await replacement.close(); replacement = null; return; }
      this.setManager(replacement); this.state = replacement.available ? 'ready' : 'blocked'; this.errorCode = replacement.errorCode || null; replacement = null;
    } catch (failure) {
      // Once the old manager is closed it is never served again. A replacement
      // that failed while initializing or restoring is still installed: it
      // reports itself unavailable, and the next refresh recovers it in place
      // instead of every request failing on the closed manager.
      if (replacement && replacementOwnsDesktop && !this.closed && !replacement.closed) { this.setManager(replacement); replacement = null; }
      await replacement?.close().catch(() => {});
      this.state = 'blocked'; this.errorCode = codeOf(failure);
    } finally {
      if (swapped) { this.swap = null; swapped(); }
    }
  }
  async close() { this.closed = true; await this.refreshing; }
}

module.exports = { CodexReconnectManager, discoverCodexPipes };
