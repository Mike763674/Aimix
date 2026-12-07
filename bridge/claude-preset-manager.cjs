'use strict';

const path = require('node:path');
const { BridgeError } = require('./errors.cjs');
const { loadReadSources } = require('./read-only-session.cjs');
const { loadControlSources } = require('./control-sources.cjs');
const { ACTIVE_CLAUDE_ACCOUNTS, retiredForWorkspace, isInstalledWorkspace, isActiveClaudeAccount, claudeAccountLabel } = require('./claude-profile.cjs');

const FIELDS = ['profileId', 'phase', 'pid', 'createdAt', 'executable', 'configDir', 'sessionFile', 'sessionId'];
const fail = (code, message) => new BridgeError(code, message, 409);
const codeOf = failure => /^[A-Z][A-Z0-9_]{0,79}$/.test(failure?.code || '') ? failure.code : 'CLAUDE_PRESET_UNAVAILABLE';
const samePath = (a, b) => typeof a === 'string' && typeof b === 'string' && path.win32.normalize(a).toLowerCase() === path.win32.normalize(b).toLowerCase();
const matches = (left, right) => FIELDS.every(key => left?.[key] === right?.[key]);

// A preset authorizes discovery only inside one fixed CLI configuration root.
// Activation never launches Claude and never sends text or keys. The ordinary
// direct controller is created only after the existing binding tool completes
// its full, fresh identity/registry/console checks and saves the matching pair.
class ClaudePresetManager {
  constructor({ projectRoot, presets = [], sessions, controls, createSession, discover,
    bind, createPendingSession, loadSources = loadReadSources, loadControls = loadControlSources, now = Date.now, minimumRefreshMs = 1000 } = {}) {
    if (Array.isArray(presets)) presets = presets.filter(value => !retiredForWorkspace(value?.profileId, isInstalledWorkspace(projectRoot)));
    if (!Array.isArray(presets) || presets.length > ACTIVE_CLAUDE_ACCOUNTS.length || new Set(presets.map(value => value?.profileId)).size !== presets.length ||
        presets.some(value => !isActiveClaudeAccount(value?.profileId) || value.cliOnly !== true || value.autoBind !== true) ||
        !(sessions instanceof Map) || !(controls instanceof Map) || typeof createSession !== 'function') {
      throw fail('INVALID_CLAUDE_PRESET_MANAGER', 'Claude 预配置必须限定明确的 CLI 入口。');
    }
    this.projectRoot = projectRoot;
    this.sessions = sessions; this.controls = controls; this.createSession = createSession;
    this.discover = discover || (preset => require('./claude-presets.cjs').discoverClaudePreset(preset, { projectRoot: this.projectRoot }));
    this.createPendingSession = createPendingSession || ((candidate, options) => new (require('./claude-pending-session.cjs').ClaudePendingSession)(candidate, options));
    this.bind = bind || (options => require('./claude-binding.cjs').bindClaudeControl(options));
    this.loadSources = loadSources; this.loadControls = loadControls; this.now = now; this.minimumRefreshMs = minimumRefreshMs;
    this.entries = new Map(presets.map(preset => [preset.profileId, { preset: Object.freeze({ ...preset }), state: 'waiting', errorCode: null }]));
    this.lastRefresh = null; this.refreshing = null; this.closed = false;
  }

  has(id) { return this.entries.has(id); }

  isActive(id) {
    const session = this.sessions.get(id);
    const info = session?.info();
    return Boolean(session && this.controls.has(id) && info?.capabilities?.read === true && info.control?.mode === 'direct');
  }

  profile(id) {
    const entry = this.entries.get(id);
    if (!entry) return null;
    if (this.isActive(id)) return { ...this.sessions.get(id).info(), preset: { configured: true, cliOnly: true, state: 'ready' } };
    return { id, label: id === 'claude-spare' ? 'Claude 备用号' : entry.preset.label || 'Claude Pal', provider: 'claude', kind: 'real',
      status: 'unbound', source: 'configured-local-cli', preset: { configured: true, cliOnly: true, state: entry.state },
      capabilities: { read: false, write: false, stop: false, screen: false, command: false, closePanel: false,
        projects: false, selectProject: false, previewProject: false, acknowledge: false, connect: false, renew: false, disconnect: false },
      ...(entry.errorCode ? { errorCode: entry.errorCode } : {}) };
  }

  infoProfiles() { return [...this.entries.keys()].map(id => this.profile(id)); }

  assertAvailable(id) {
    if (!this.has(id) || this.isActive(id)) return;
    const entry = this.entries.get(id);
    throw fail(entry.errorCode || 'CLAUDE_PRESET_WAITING', entry.state === 'ambiguous'
      ? '该 Claude 账户有多个有效 CLI 实例，未自动选择。'
      : entry.state === 'blocked' ? 'Claude 原实例尚未通过核验，请刷新工作台重新检查。' : '该 Claude CLI 已配置，等待按原方式打开后刷新工作台。');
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

  async refreshOnce() {
    for (const [id, entry] of this.entries) {
      if (this.closed) return;
      if (this.isActive(id)) { entry.state = 'ready'; entry.errorCode = null; continue; }
      let created = null;
      try {
        const found = await this.discover(entry.preset);
        if (this.closed) return;
        if (!found || !['waiting', 'ambiguous', 'ready', 'pending'].includes(found.state)) throw fail('CLAUDE_PRESET_DISCOVERY_INVALID', 'CLI 候选核验没有返回明确结果。');
        if (!['ready', 'pending'].includes(found.state)) { entry.state = found.state; entry.errorCode = found.errorCode ? codeOf({ code: found.errorCode }) : null; continue; }
        const candidate = found.candidate;
        if (!candidate || candidate.profileId !== id || candidate.phase !== (found.state === 'pending' ? 'awaiting-transcript' : 'read-only') ||
            !samePath(candidate.executable, entry.preset.executable) || !samePath(candidate.configDir, entry.preset.configDir) ||
            !Array.isArray(candidate.approvedConsolePids) || !candidate.approvedConsolePids.includes(candidate.pid)) {
          throw fail('CLAUDE_PRESET_CANDIDATE_CHANGED', '候选不属于此预配置 CLI，未保存绑定。');
        }
        const previous = this.sessions.get(id);
        const priorBinding = previous?.binding || previous?.initialBinding || previous?.selection;
        if (previous && previous.info()?.capabilities?.read !== true && priorBinding &&
            priorBinding.pid === candidate.pid && priorBinding.createdAt === candidate.createdAt) {
          throw fail('CLAUDE_PRESET_SOURCE_REVIEW_REQUIRED', '原进程仍是同一实例，但来源核验失败；未自动重建或接受替换日志。');
        }
        entry.state = 'binding'; entry.errorCode = null;
        if (found.state === 'pending') {
          if (candidate.sessionFile !== null) throw fail('CLAUDE_PRESET_CANDIDATE_CHANGED', '待首日志候选不能指定替代文件。');
          if (previous) { previous.emit?.('reset', { code: 'CLAUDE_INSTANCE_CHANGED', profileId: id }); await previous.close(); this.sessions.delete(id); }
          created = this.createPendingSession(candidate, { projectRoot: this.projectRoot,
            label: claudeAccountLabel(id) + ' · 原进程控制',
            pythonPath: entry.preset.pythonPath, desktopPath: entry.preset.defaultPath,
            control: { approvedConsolePids: [...candidate.approvedConsolePids], receiptDirectory: path.join(this.projectRoot, '.aimix-local', 'control-receipts') } });
          await created.initialize();
          if (priorBinding?.sessionId && priorBinding.sessionId !== candidate.sessionId) await created.inheritUnresolved(priorBinding.sessionId);
          if (this.closed) { await created.close(); created = null; return; }
          if (created.info()?.capabilities?.read !== true) throw fail('CLAUDE_PRESET_INITIALIZATION_FAILED', '待首日志实例尚未通过核验。');
          this.sessions.set(id, created); this.controls.set(id, { id, mode: 'console-input', binding: Object.fromEntries(FIELDS.map(key => [key, candidate[key]])), approvedConsolePids: [...candidate.approvedConsolePids] });
          created = null; entry.state = 'ready'; entry.errorCode = null; continue;
        }
        const result = await this.bind({ projectRoot: this.projectRoot, profileId: id, executable: entry.preset.executable,
          configDir: entry.preset.configDir, pythonPath: entry.preset.pythonPath, pid: candidate.pid, expectedCreatedAt: candidate.createdAt,
          sessionFile: candidate.sessionFile, approvedConsolePids: [...candidate.approvedConsolePids], apply: true });
        if (!result?.ok || result.written !== true || result.inputSent !== false || result.profileId !== id) {
          throw fail('CLAUDE_PRESET_BINDING_UNCONFIRMED', '本机绑定保存结果未确认，未启用控制。');
        }
        const sources = await this.loadSources(this.projectRoot);
        const controls = await this.loadControls(this.projectRoot, sources);
        const source = sources.find(item => item.id === id), control = controls.find(item => item.id === id);
        if (!source || !control || !matches(source.binding, candidate) || !matches(control.binding, candidate) || !samePath(source.pythonPath, entry.preset.pythonPath) ||
            control.approvedConsolePids.length !== candidate.approvedConsolePids.length ||
            control.approvedConsolePids.some(pid => !candidate.approvedConsolePids.includes(pid))) {
          throw fail('CLAUDE_PRESET_BINDING_CHANGED', '保存后的绑定与唯一候选不一致，未启用控制。');
        }
        if (this.closed) return;
        if (previous) {
          previous.emit?.('reset', { code: 'CLAUDE_INSTANCE_CHANGED', profileId: id });
          await previous.close();
          this.sessions.delete(id);
        }
        created = this.createSession(source.binding, { projectRoot: this.projectRoot,
          label: claudeAccountLabel(id) + ' · 原进程控制',
          pythonPath: source.pythonPath || entry.preset.pythonPath, desktopPath: entry.preset.defaultPath, allowSpareAccount: id === 'claude-spare',
          control: { approvedConsolePids: [...control.approvedConsolePids], receiptDirectory: path.join(this.projectRoot, '.aimix-local', 'control-receipts') } });
        await created.initialize();
        if (priorBinding?.sessionId && priorBinding.sessionId !== source.binding.sessionId && typeof created.inheritUnresolved === 'function') {
          await created.inheritUnresolved(priorBinding.sessionId);
        }
        if (created.info()?.capabilities?.read !== true || created.info()?.control?.mode !== 'direct') throw fail('CLAUDE_PRESET_INITIALIZATION_FAILED', '新绑定尚未通过控制器初始化。');
        if (this.closed) { await created.close(); created = null; return; }
        this.sessions.set(id, created); this.controls.set(id, control); created = null;
        entry.state = 'ready'; entry.errorCode = null;
      } catch (failure) {
        await created?.close().catch(() => {});
        entry.state = 'blocked'; entry.errorCode = codeOf(failure);
      }
    }
  }

  async close() { this.closed = true; await this.refreshing; }
}

module.exports = { ClaudePresetManager };
