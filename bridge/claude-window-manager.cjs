'use strict';

const path = require('node:path');
const { BridgeError } = require('./errors.cjs');
const { loadReadSources } = require('./read-only-session.cjs');
const { loadControlSources } = require('./control-sources.cjs');
const { ACTIVE_CLAUDE_ACCOUNTS, isActiveClaudeAccount, accountProfileId, windowId, windowProfileId, retiredForWorkspace, isInstalledWorkspace } = require('./claude-profile.cjs');
const { listConversations } = require('./claude-conversations.cjs');
const FIELDS = ['profileId', 'phase', 'pid', 'createdAt', 'executable', 'configDir', 'sessionFile', 'sessionId'];
const samePath = (a, b) => typeof a === 'string' && typeof b === 'string' && path.win32.normalize(a).toLowerCase() === path.win32.normalize(b).toLowerCase();
const bindingOf = session => session?.binding || session?.initialBinding || session?.selection;
const sameProcess = (a, b) => a?.pid === b?.pid && a?.createdAt === b?.createdAt && samePath(a?.executable, b?.executable) && samePath(a?.configDir, b?.configDir);
const fail = (code, message) => new BridgeError(code, message, 409);
const codeOf = value => /^[A-Z][A-Z0-9_]{0,79}$/.test(value?.code || '') ? value.code : 'CLAUDE_PRESET_UNAVAILABLE';
const GONE = new Set(['TARGET_UNAVAILABLE', 'TARGET_EXITED', 'IDENTITY_MISMATCH', 'PROCESS_IDENTITY_MISMATCH']);

// Each original console gets a stable, server-derived key. Account presets only
// authorize discovery inside their existing installation; they never launch a
// process, choose a different network or feed a command into a console.
class ClaudeWindowManager {
  constructor({ projectRoot, presets = [], sessions, controls, createSession, discover,
    bind, createPendingSession, loadSources = loadReadSources, loadControls = loadControlSources,
    retireBinding = require('./claude-retired-windows.cjs').retireClaudeBinding,
    now = Date.now, minimumRefreshMs = 3000, coordinateBinding = task => task() } = {}) {
    const retired = id => retiredForWorkspace(id, isInstalledWorkspace(projectRoot));
    if (Array.isArray(presets)) presets = presets.filter(value => !retired(value?.profileId));
    if (!Array.isArray(presets) || presets.length > ACTIVE_CLAUDE_ACCOUNTS.length || new Set(presets.map(value => value?.profileId)).size !== presets.length ||
        presets.some(value => !isActiveClaudeAccount(value?.profileId) || value.cliOnly !== true || value.autoBind !== true) ||
        !(sessions instanceof Map) || !(controls instanceof Map) || typeof createSession !== 'function') {
      throw fail('INVALID_CLAUDE_PRESET_MANAGER', 'Claude 预配置必须限定明确的 CLI 入口。');
    }
    this.projectRoot = projectRoot; this.sessions = sessions; this.controls = controls; this.createSession = createSession;
    this.discover = discover || ((preset, options = {}) => require('./claude-presets.cjs').discoverClaudeWindows(preset, { projectRoot, ...options }));
    this.bind = bind || (options => require('./claude-binding.cjs').bindClaudeControl(options));
    this.createPendingSession = createPendingSession || ((candidate, options) => new (require('./claude-pending-session.cjs').ClaudePendingSession)(candidate, options));
    this.loadSources = loadSources; this.loadControls = loadControls; this.now = now; this.minimumRefreshMs = minimumRefreshMs;
    this.retireBinding = retireBinding;
    this.coordinateBinding = coordinateBinding;
    this.entries = new Map(presets.map(preset => [preset.profileId, { preset: Object.freeze({ ...preset,
      label: preset.profileId === 'claude-spare' ? 'Claude 备用号' : preset.label }), state: 'waiting', errorCode: null }]));
    this.windows = new Map(); this.closed = false; this.lastRefresh = null; this.refreshing = null;
    for (const [id, session] of sessions) {
      const preset = this.entries.get(accountProfileId(id))?.preset, bound = bindingOf(session);
      if (preset && bound && samePath(bound.executable, preset.executable) && samePath(bound.configDir, preset.configDir)) {
        this.windows.set(id, { id, binding: { ...bound, profileId: id }, running: false, cwd: null });
      } else if (preset || retired(id)) {
        // A saved window key never authorizes a different install/config after
        // an account was replaced. Remove it from the published live maps.
        this.sessions.delete(id); this.controls.delete(id);
        void Promise.resolve().then(() => session.close?.()).catch(() => {});
      }
    }
  }
  has(id) { return this.entries.has(id) || this.windows.has(id); }
  // A blank window's first transcript (promote) and a project move (/cd)
  // replace the session's binding. The session's own binding is the current
  // one; the cached copies follow it so conflict and retirement checks compare
  // the exact saved record instead of the one seen at activation.
  liveBinding(id) {
    return bindingOf(this.sessions.get(id)) || this.controls.get(id)?.binding || this.windows.get(id)?.binding || null;
  }
  // The approved members of a bound, running and healthy window with exactly
  // this process identity; discovery reuses them instead of attaching again.
  knownMembers(binding) {
    for (const selected of this.windows.values()) {
      if (selected.revoked || !selected.running || !sameProcess(selected.binding, binding)) continue;
      const control = this.controls.get(selected.id), info = this.sessions.get(selected.id)?.info();
      if (!Array.isArray(control?.approvedConsolePids) || info?.capabilities?.read !== true || info?.errorCode || info?.connectionRecovery) return null;
      return [...control.approvedConsolePids];
    }
    return null;
  }
  syncBinding(id) {
    const selected = this.windows.get(id), live = bindingOf(this.sessions.get(id));
    if (!selected || !live || !sameProcess(selected.binding, live)) return;
    selected.binding = { ...live, profileId: id };
    const control = this.controls.get(id);
    // Control sources loaded from disk are frozen: replace the entry, never mutate it. A thrown
    // TypeError here used to abort the whole discovery of every account.
    if (control?.binding) this.controls.set(id, Object.freeze({ ...control,
      binding: Object.freeze(Object.fromEntries(FIELDS.map(key => [key, key === 'profileId' ? id : live[key]]))) }));
  }
  isActive(id) {
    const info = this.sessions.get(id)?.info();
    return this.windows.get(id)?.running !== false && this.controls.has(id) && info?.capabilities?.read === true && info.control?.mode === 'direct';
  }
  profile(id) {
    const selected = this.windows.get(id), entry = this.entries.get(accountProfileId(id));
    if (!entry) return null;
    if (selected) {
      const info = this.sessions.get(id)?.info();
      const cwd = selected.cwd || info?.project?.path || null;
      const identity = windowId(selected.binding);
      return { ...info, ...(!selected.running ? { capabilities: Object.fromEntries(Object.keys(info?.capabilities || {}).map(key => [key, false])) } : {}), id, accountProfileId: accountProfileId(id), windowId: identity,
        projectName: cwd ? path.win32.basename(cwd.replace(/[\\/]+$/, '')) || cwd : '项目窗口', projectPath: cwd,
        window: { id: identity, running: selected.running, ...(selected.revoked ? { revoked: true } : {}) },
        preset: { configured: true, cliOnly: true, state: this.isActive(id) ? 'ready' : 'blocked' } };
    }
    return { id, accountProfileId: id, label: entry.preset.label, provider: 'claude', kind: 'real', status: 'unbound', source: 'configured-local-cli',
      preset: { configured: true, cliOnly: true, state: entry.state }, capabilities: { read: false, write: false, stop: false, screen: false,
        command: false, closePanel: false, projects: false, selectProject: false, previewProject: false, acknowledge: false,
        connect: false, renew: false, disconnect: false }, ...(entry.errorCode ? { errorCode: entry.errorCode } : {}) };
  }
  infoProfiles() {
    const ids = new Set([...this.entries.keys(), ...this.windows.keys()]);
    return [...ids].map(id => this.profile(id));
  }
  // The exact identity bound to one window, for closing that window alone. It
  // never resolves an account, a newest process or a retired route.
  windowTarget(id) {
    const selected = this.windows.get(id), control = this.controls.get(id);
    if (!selected || selected.revoked || !control || !Array.isArray(control.approvedConsolePids)) throw new BridgeError('CLAUDE_WINDOW_NOT_FOUND', '没有找到这个原窗口的绑定，未关闭任何进程。', 404);
    this.syncBinding(id);
    return { target: { pid: selected.binding.pid, exe: selected.binding.executable, createdAt: selected.binding.createdAt },
      consolePids: [...control.approvedConsolePids], sessionId: selected.binding.sessionId };
  }
  // The project folder a running bound window works in, for read-only views.
  windowProject(id) {
    const selected = this.windows.get(id);
    if (!selected || selected.revoked || !selected.running) throw new BridgeError('CLAUDE_WINDOW_NOT_FOUND', '没有找到正在运行的这个原窗口。', 404);
    const cwd = selected.cwd || this.sessions.get(id)?.info()?.project?.path || null;
    if (!cwd) throw new BridgeError('PROJECT_UNAVAILABLE', '这个窗口的项目目录暂不可用。', 409);
    return cwd;
  }
  hasAccount(account) { return this.entries.has(account); }
  // The running window of one account that is exactly this process, e.g. the
  // one a start just created. Never a newest window or another process.
  findWindow(account, identity) {
    if (!this.entries.has(account) || !Number.isSafeInteger(identity?.pid) || typeof identity.createdAt !== 'string' || typeof identity.exe !== 'string' || !identity.exe) return null;
    for (const selected of this.windows.values()) {
      if (accountProfileId(selected.id) === account && !selected.revoked && selected.running &&
          selected.binding.pid === identity.pid && selected.binding.createdAt === identity.createdAt &&
          samePath(selected.binding.executable, identity.exe)) return selected.id;
    }
    return null;
  }
  assertAvailable(id) {
    if (!this.has(id) || this.isActive(id)) return;
    const selected = this.windows.get(id), entry = this.entries.get(accountProfileId(id));
    throw fail(this.sessions.get(id)?.info()?.errorCode || entry?.errorCode || 'CLAUDE_PRESET_WAITING',
      selected ? '该 Claude 原窗口当前不可控制，请核对窗口状态；不会转发到同账号其他窗口。' : '请在侧边栏选择一个已打开的 Claude 项目窗口。');
  }
  refresh({ force = false } = {}) {
    if (this.closed) return Promise.resolve();
    if (this.refreshing) return this.refreshing;
    const now = this.now();
    if (!force && this.lastRefresh !== null && now >= this.lastRefresh && now - this.lastRefresh < this.minimumRefreshMs) return Promise.resolve();
    this.lastRefresh = now;
    this.refreshing = this.refreshOnce().finally(() => { this.refreshing = null; });
    return this.refreshing;
  }
  validateCandidate(candidate, state, preset) {
    if (!candidate || candidate.profileId !== preset.profileId || candidate.phase !== (state === 'pending' ? 'awaiting-transcript' : 'read-only') ||
        !samePath(candidate.executable, preset.executable) || !samePath(candidate.configDir, preset.configDir) ||
        !Array.isArray(candidate.approvedConsolePids) || !candidate.approvedConsolePids.includes(candidate.pid) ||
        new Set(candidate.approvedConsolePids).size !== candidate.approvedConsolePids.length || candidate.approvedConsolePids.length > 128 ||
        candidate.approvedConsolePids.some(pid => !Number.isSafeInteger(pid) || pid <= 0 || pid >= 0xffffffff) ||
        typeof candidate.cwd !== 'string' || !path.isAbsolute(candidate.cwd)) throw fail('CLAUDE_PRESET_CANDIDATE_CHANGED', '原窗口候选身份无法确认。');
  }
  async refreshOnce() {
    // Accounts are separate installations, so their read-only discovery
    // overlaps. Each result is still applied one account at a time, in
    // configured order; binding and retirement keep their existing lane.
    const knownMembers = binding => this.knownMembers(binding);
    const observe = preset => { try { return Promise.resolve(this.discover(preset, { knownMembers })).then(value => ({ value }), error => ({ error })); } catch (error) { return Promise.resolve({ error }); } };
    const discoveries = new Map([...this.entries].map(([account, entry]) => [account, observe(entry.preset)]));
    // A closing manager stops applying results, but refresh() and close() still
    // settle only after every started discovery has finished.
    try { await this.applyDiscoveries(discoveries); } finally { await Promise.all(discoveries.values()); }
  }
  async applyDiscoveries(discoveries) {
    for (const [account, entry] of this.entries) {
      if (this.closed) return;
      try {
        const discovered = await discoveries.get(account);
        if (discovered.error) throw discovered.error;
        const result = discovered.value;
        if (this.closed) return;
        if (!result || !['windows', 'waiting'].includes(result.state) || (result.state === 'windows' && !Array.isArray(result.windows))) throw fail('CLAUDE_PRESET_DISCOVERY_INVALID', '窗口发现未返回明确结果。');
        const found = result.windows || [];
        const candidates = found.filter(value => ['ready', 'pending'].includes(value.state));
        candidates.forEach(value => this.validateCandidate(value.candidate, value.state, entry.preset));
        // Do not accept one of two windows sharing a transcript or console. Both
        // would otherwise be able to target the same underlying user session.
        const conflicts = new Set();
        for (let i = 0; i < candidates.length; i++) for (let j = i + 1; j < candidates.length; j++) {
          const left = candidates[i].candidate, right = candidates[j].candidate;
          if (left.pid === right.pid || left.sessionId === right.sessionId || (left.sessionFile && samePath(left.sessionFile, right.sessionFile)) ||
              left.approvedConsolePids.some(pid => right.approvedConsolePids.includes(pid))) { conflicts.add(left); conflicts.add(right); }
        }
        const exited = [];
        for (const selected of this.windows.values()) {
          if (accountProfileId(selected.id) !== account) continue;
          if (selected.revoked) { selected.running = false; continue; }
          this.syncBinding(selected.id);
          const observed = candidates.find(value => sameProcess(selected.binding, value.candidate));
          selected.running = Boolean(observed);
          if (!observed) {
            const session = this.sessions.get(selected.id);
            try {
              if (session?.info()?.connectionRecovery) {
                // The session owns its retry backoff and retained checkpoint.
                // Discovery must not bypass that schedule or rebuild it.
                await session.pump(); selected.running = session.info()?.capabilities?.read === true || Boolean(session.info()?.connectionRecovery);
              } else if (session?.verify) { await session.verify(true); selected.running = session.info()?.capabilities?.read === true; }
            }
            catch (error) { session?.fail?.(error); }
          }
          if (observed) selected.cwd = observed.candidate.cwd;
          else if (!selected.running) exited.push(selected);
        }
        // Each opened window adds one saved binding. A window whose process is
        // proven gone and whose operation ledger is empty is retired here, so
        // the saved bindings stay bounded. Anything uncertain keeps its route.
        for (const selected of exited) {
          if (this.closed) return;
          await this.retireIfGone(selected.id, this.liveBinding(selected.id)).catch(() => false);
        }
        entry.state = candidates.length ? 'ready' : 'waiting'; entry.errorCode = result.errorCode || found.find(value => value.errorCode)?.errorCode || null;
        for (const foundWindow of candidates) {
          const candidate = foundWindow.candidate;
          const previous = [...this.windows.values()].find(value => sameProcess(value.binding, candidate));
          if (conflicts.has(candidate)) {
            const error = fail('CLAUDE_WINDOW_CONFLICT', '多个窗口共享会话或控制台，未启用输入。');
            if (previous) this.sessions.get(previous.id)?.fail?.(error);
            entry.state = 'blocked'; entry.errorCode = error.code; continue;
          }
          if (previous) {
            // A failed original source stays failed; discovery cannot erase an
            // unknown receipt or bless a replacement log/session for that PID.
            // The one exception is a blank window that AImix itself asked to
            // /resume exactly this conversation: it is then bound afresh.
            const session = this.sessions.get(previous.id);
            if (previous.binding.sessionId !== candidate.sessionId) {
              const resume = session?.resumeState?.(candidate.sessionId);
              if (resume === 'accepted' && foundWindow.state === 'ready') {
                try { await this.switchWindow(previous, candidate, entry.preset); }
                catch (error) { entry.state = 'blocked'; entry.errorCode = codeOf(error); }
              } else if (resume !== 'pending') session?.fail?.(fail('PAL_REGISTRY_IDENTITY_MISMATCH', '原窗口的会话已变化，未自动接受其他会话。'));
            } else if (session?.info()?.connectionRecovery) await session.pump();
            continue;
          }
          try { await this.activate(candidate, foundWindow.state, entry.preset); }
          catch (error) { entry.state = 'blocked'; entry.errorCode = codeOf(error); }
        }
      } catch (error) { entry.state = 'blocked'; entry.errorCode = codeOf(error); }
    }
  }
  async activate(candidate, state, preset) {
    const id = windowProfileId(candidate), binding = { ...candidate, profileId: id };
    if (this.sessions.has(id) || this.windows.has(id)) throw fail('CLAUDE_WINDOW_ID_CONFLICT', '该原窗口已有绑定，未覆盖。');
    for (const [otherId, other] of this.controls) {
      const existing = bindingOf(this.sessions.get(otherId)) || other.binding;
      if (existing && (existing.pid === binding.pid || existing.sessionId === binding.sessionId || (binding.sessionFile && samePath(existing.sessionFile, binding.sessionFile))) ||
          other.approvedConsolePids?.some(pid => binding.approvedConsolePids.includes(pid))) {
        if (!await this.retireIfGone(otherId, existing)) throw fail('CLAUDE_WINDOW_CONFLICT', '该原窗口与其他绑定共享进程、会话或控制台。');
      }
    }
    let source = null, control = null, created = null;
    if (state === 'ready') {
      const result = await this.coordinateBinding(() => {
        if (this.closed) throw fail('CLAUDE_MANAGER_CLOSED', '窗口发现已关闭，未保存新的绑定。');
        return this.bind({ projectRoot: this.projectRoot, profileId: id, executable: preset.executable, configDir: preset.configDir,
          pythonPath: preset.pythonPath, pid: binding.pid, expectedCreatedAt: binding.createdAt, sessionFile: binding.sessionFile,
          approvedConsolePids: [...binding.approvedConsolePids], apply: true });
      });
      if (!result?.ok || result.written !== true || result.inputSent !== false || result.profileId !== id) throw fail('CLAUDE_PRESET_BINDING_UNCONFIRMED', '原窗口绑定保存未确认。');
      const sources = await this.loadSources(this.projectRoot), controls = await this.loadControls(this.projectRoot, sources);
      source = sources.find(value => value.id === id); control = controls.find(value => value.id === id);
      if (!source || !control || FIELDS.some(key => source.binding?.[key] !== binding[key] || control.binding?.[key] !== binding[key]) ||
          !samePath(source.pythonPath, preset.pythonPath) || control.approvedConsolePids.length !== binding.approvedConsolePids.length ||
          control.approvedConsolePids.some(pid => !binding.approvedConsolePids.includes(pid))) throw fail('CLAUDE_PRESET_BINDING_CHANGED', '保存后的窗口绑定与已核对原实例不同。');
    } else {
      if (binding.sessionFile !== null) throw fail('CLAUDE_PRESET_CANDIDATE_CHANGED', '空白窗口不能指定替代日志。');
      control = { id, mode: 'console-input', binding: Object.fromEntries(FIELDS.map(key => [key, binding[key]])), approvedConsolePids: [...binding.approvedConsolePids] };
    }
    const options = { projectRoot: this.projectRoot, label: preset.label + ' · 原进程控制', pythonPath: preset.pythonPath, desktopPath: preset.defaultPath,
      allowSpareAccount: accountProfileId(id) === 'claude-spare', control: { approvedConsolePids: [...binding.approvedConsolePids], receiptDirectory: path.join(this.projectRoot, '.aimix-local', 'control-receipts') } };
    try {
      created = state === 'pending' ? this.createPendingSession(binding, options) : this.createSession(source.binding, options);
      await created.initialize();
      if (created.info()?.capabilities?.read !== true || created.info()?.control?.mode !== 'direct') throw fail('CLAUDE_PRESET_INITIALIZATION_FAILED', '原窗口初始化未通过。');
      if (this.closed) { await created.close(); return; }
      this.sessions.set(id, created); this.controls.set(id, control);
      this.windows.set(id, { id, binding: { ...binding }, running: true, cwd: candidate.cwd }); created = null;
    } finally { await created?.close(); }
  }
  // The resumed conversation's old binding (the window it was closed in) must
  // be provably retired first; otherwise the blank window keeps its binding.
  async switchWindow(previous, candidate, preset) {
    for (const [otherId, other] of this.controls) {
      if (otherId === previous.id) continue;
      const existing = bindingOf(this.sessions.get(otherId)) || other.binding;
      if (existing && (existing.sessionId === candidate.sessionId || (candidate.sessionFile && samePath(existing.sessionFile, candidate.sessionFile))) &&
          !await this.retireIfGone(otherId, existing)) throw fail('CLAUDE_WINDOW_CONFLICT', '所恢复的会话仍绑定在另一个窗口，暂未切换。');
    }
    const session = this.sessions.get(previous.id);
    this.sessions.delete(previous.id); this.controls.delete(previous.id); this.windows.delete(previous.id);
    // Open phone streams follow the window to its new conversation.
    session?.emit?.('replaced');
    await session?.close();
    await this.activate(candidate, 'ready', preset);
  }
  // Closed conversations of one account that a new window can reopen with
  // the CLI's own /resume. Read-only; conversations open in a window are left out.
  async conversations(account, { desktopPath, defaultProject, projectSelection } = {}) {
    const entry = this.entries.get(account);
    if (!entry) throw new BridgeError('CLAUDE_ACCOUNT_UNAVAILABLE', '没有这个 Claude 账号的预配置。', 404);
    const open = new Set([...this.windows.values()].filter(item => accountProfileId(item.id) === account && item.running && !item.revoked)
      .map(item => String(item.binding.sessionId).toLowerCase()));
    return listConversations({ account, configDir: entry.preset.configDir, desktopPath, defaultProject, projectSelection, exclude: open });
  }
  async retireIfGone(id, binding) {
    const selected = this.windows.get(id), session = this.sessions.get(id);
    const verifyRetirable = async () => {
      const info = session?.info();
      if (!selected || selected.running || !session?.operationStore || !info?.errorCode || info.connectionRecovery || session.pending || session.unknown || session.persistenceCount) return false;
      if (!await this.exited(session, binding, info.errorCode)) return false;
      const saved = await session.operationStore.read(binding.sessionId);
      return !saved.value?.pending && !saved.value?.panel && !saved.value?.effort?.confirmationRequired;
    };
    if (!await verifyRetirable()) return false;
    await this.coordinateBinding(() => {
      if (this.closed) throw fail('CLAUDE_MANAGER_CLOSED', '窗口发现已关闭，未变更原有绑定。');
      return this.retireBinding(this.projectRoot, binding, verifyRetirable);
    });
    // The old route remains known and disabled for this server lifetime. No
    // request ID or operation record is deleted or migrated to the new window.
    this.controls.delete(id); selected.revoked = true; selected.running = false;
    await session.close();
    return true;
  }
  async exited(session, binding, code) {
    // The first failure can predate the exit (a helper timeout, or the registry
    // removed while the CLI quits). Only a fresh identity check of the exact old
    // process may prove it gone; a timeout or live match keeps the old route.
    if (!GONE.has(code)) {
      if (typeof session.identify !== 'function') return false;
      try { await session.identify(binding); return false; } catch (error) { code = error?.code; }
      if (!GONE.has(code)) return false;
    }
    // OpenProcess can also fail because access was denied. Only ESRCH proves
    // absence; other failures retain the original route and its safeguards.
    if (code === 'TARGET_UNAVAILABLE') {
      try { process.kill(binding.pid, 0); return false; } catch (error) { if (error.code !== 'ESRCH') return false; }
    }
    return true;
  }
  async close() { this.closed = true; await this.refreshing; }
}
module.exports = { ClaudeWindowManager };
