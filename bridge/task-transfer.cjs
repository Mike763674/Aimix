'use strict';

// Task transfer: on the user's own request, one conversation's task is handed
// to another configured Claude or Codex entry. Nothing here is new control
// over an AI: it strings together the existing, separately verified operations
// (stop, close one window, start through the original shortcut, /effort, send,
// Codex "new conversation") and records how far it got.
//
// Boundaries that never move:
// - Only an explicit request starts a transfer. Nothing here watches quota,
//   retries on its own or picks another entry when one is unavailable.
// - The target is that entry's own new conversation. No log is copied between
//   accounts, no /resume across accounts, no credential or network setting is
//   read or changed.
// - An input whose outcome is unknown is never sent again. The transfer stops,
//   says where, and leaves the summary and the message for the user.
// - Where the target continues ("workspace") is one of three fixed choices the
//   bridge itself resolves: the source's own project, the desktop project the
//   conversation's records point to, or the target entry's own default place
//   (a Claude entry's default project, a Codex conversation without a project).
//   The phone names the choice, never a path; every launch still goes through
//   the entry's original shortcut and its existing project options.
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { BridgeError } = require('./errors.cjs');
const { readPrivateJsonSnapshot, assertPrivateDirectory } = require('./private-config.cjs');
const { bindingStore } = require('./binding-store.cjs');
const { accountProfileId, isClaudeProfileId, isRetiredClaudeProfileId, isPalProfileId, isInstalledWorkspace, isIndependentClaudeAccount } = require('./claude-profile.cjs');
const { EFFORT_LEVELS } = require('./claude-effort.cjs');
const { buildSummary, writeSummary, verifySummary, userPrompt } = require('./transfer-summary.cjs');
// A long session keeps only its newest events in memory; the first user prompt
// it dropped is kept aside so the summary still quotes the original task.
const hasUserPrompt = session => Boolean(session?.historyDropped?.firstUserPrompt) || session?.history?.some(userPrompt) === true;
const summaryEvents = session => session.historyDropped?.firstUserPrompt
  ? [session.historyDropped.firstUserPrompt, ...session.history] : session.history;
const { relayMessage, validateNote, conversationTitle } = require('./transfer-message.cjs');
const { readProjectChanges } = require('./project-changes.cjs');
const { detectProject, desktopFolder } = require('./transfer-workspace.cjs');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const REQUEST = /^[A-Za-z0-9_-]{8,80}$/;
const TARGETS = Object.freeze(['pal-cli-lab', 'claude-xx', 'claude-line02', 'codex']);
const LABELS = Object.freeze({ 'pal-cli-lab': 'Claude Pal', 'claude-xx': 'XX 专线', 'claude-line02': '专线 02', codex: 'Codex' });
const STEP_LABELS = Object.freeze({ stop: '请求原窗口停止', summary: '写交接摘要', close: '关闭原窗口', start: '在目标入口开窗口',
  effort: '设置思考强度', send: '发送接力消息', create: '在 Codex 新建对话并发送' });
// Refusals that mean "the CLI is not ready for input yet". Each is raised
// before any key is written, so the same request may be offered again.
const NOT_READY = new Set(['PAL_NOT_IDLE', 'TRANSCRIPT_NOT_CAUGHT_UP', 'INPUT_READINESS_UNKNOWN', 'EDITOR_QUEUE_NOT_EMPTY', 'EDITOR_STATUS_NOT_IDLE']);
const MAX_COMPLETED = 60;
// How many of the newest commits the summary lists next to the git status.
const SUMMARY_COMMITS = 5;
const hash = value => crypto.createHash('sha256').update(value).digest('hex');
const samePath = (left, right) => typeof left === 'string' && typeof right === 'string' && path.resolve(left).toLowerCase() === path.resolve(right).toLowerCase();
const codeOf = (error, fallback) => /^[A-Z][A-Z0-9_]{0,79}$/.test(error?.code || '') ? error.code : fallback;
const fail = (code, message, status = 409) => new BridgeError(code, message, status);
const projectName = value => String(value || '').split(/[\\/]/).filter(Boolean).at(-1) || '项目';
// The three places a target can continue, in the order they are recommended.
const WORKSPACES = Object.freeze(['source', 'detected', 'default']);
const PROJECT_REFUSALS = Object.freeze({ PROJECT_MISSING: '项目文件夹已经不存在。', PROJECT_OUTSIDE_DESKTOP: '这个入口只能打开桌面目录下的项目，这个项目不在桌面下。',
  PROJECT_FIXED: '这个入口的原快捷方式只支持它的默认项目。', PROJECT_NOT_TOP_LEVEL: '这个入口只支持桌面第一层已有文件夹。', PROJECT_NAME_UNSUPPORTED: '项目文件夹的名称不能用原启动方式打开。' });
// The folder a transfer's target opens in; records from before workspaces
// existed always opened the source's own project.
const workdirOf = record => record.target?.workspace ? record.target.workspace.path : record.source.projectPath;
// The project the summary describes: where the work is, as far as is known.
const projectOf = record => typeof record.project?.path === 'string' ? record.project.path : record.source.projectPath;

// A step that did not finish. `uncertain` means an input may have reached an
// AI or a process: it is reported and never repeated.
class StepFailure extends Error {
  constructor(code, message, { uncertain = false, interrupted = false } = {}) {
    super(message); this.code = code; this.uncertain = uncertain; this.interrupted = interrupted;
  }
}

class TransferManager {
  constructor({ projectRoot, attachmentsRoot, getSession, windows, lifecycle = null, getCodex = () => null, refreshCodex = null, retirePal = isInstalledWorkspace(projectRoot),
    readChanges = projectPath => readProjectChanges(projectPath, { commits: SUMMARY_COMMITS }), usage = () => null, describeProject = null, checkProject = null, now = Date.now,
    desktopPath = typeof lifecycle?.desktopPath === 'string' ? lifecycle.desktopPath : path.join(os.homedir(), 'Desktop'), detect = detectProject,
    wait = ms => new Promise(resolve => { const timer = setTimeout(resolve, ms); timer.unref?.(); }),
    pollMs = 1500, stopWaitMs = 45000, startWaitMs = 150000, inputWaitMs = 40000, confirmWaitMs = 45000 } = {}) {
    if (typeof projectRoot !== 'string' || !path.isAbsolute(projectRoot) || typeof attachmentsRoot !== 'string' || !path.isAbsolute(attachmentsRoot) ||
        typeof getSession !== 'function' || !windows || typeof windows.profile !== 'function') {
      throw fail('INVALID_TRANSFER_MANAGER', '任务转交需要明确的项目目录、摘要目录和窗口管理器。', 400);
    }
    this.projectRoot = path.resolve(projectRoot); this.attachmentsRoot = path.resolve(attachmentsRoot);
    this.retirePal = retirePal;
    this.accounts = retirePal ? TARGETS.filter(id => !isPalProfileId(id)) : TARGETS;
    this.getSession = getSession; this.windows = windows; this.lifecycle = lifecycle; this.getCodex = getCodex; this.refreshCodex = refreshCodex;
    this.readChanges = readChanges; this.usage = usage; this.now = now; this.wait = wait;
    this.desktopPath = typeof desktopPath === 'string' && path.isAbsolute(desktopPath) ? path.resolve(desktopPath) : null; this.detect = detect;
    this.describeProject = describeProject || ((cwd, options) => require('./claude-conversations.cjs').startProject(cwd, options));
    // The same read-only comparison the original start performs before it
    // launches: a project whose own settings would change the target CLI's
    // environment is refused there. Asking first keeps that refusal ahead of
    // closing the original window.
    this.checkProject = checkProject || ((projectPath, defaultProject) => require('./claude-projects.cjs').preflightProject(projectPath, defaultProject));
    this.pollMs = pollMs; this.stopWaitMs = stopWaitMs; this.startWaitMs = startWaitMs; this.inputWaitMs = inputWaitMs; this.confirmWaitMs = confirmWaitMs;
    this.records = new Map(); this.completed = []; this.latest = null; this.active = null; this.running = null;
    this.chain = Promise.resolve(); this.closed = false; this.initialized = false; this.initializing = null; this.storageError = null;
  }

  // ---- Durable records ----

  async directory() {
    const root = await assertPrivateDirectory(this.projectRoot);
    await fs.mkdir(path.join(root, 'transfer-operations'), { recursive: true });
    return assertPrivateDirectory(this.projectRoot, 'transfer-operations');
  }
  async read(requestId, { markRetired = false } = {}) {
    if (this.records.has(requestId)) return this.records.get(requestId);
    await this.directory();
    const saved = await readPrivateJsonSnapshot(this.projectRoot, 'transfer-operations/' + hash(requestId) + '.json', { optional: true });
    const value = saved?.value;
    if (!value) return null;
    if (value.version !== 1 || value.requestId !== requestId || !Array.isArray(value.steps) || !value.source || !value.target) {
      throw fail('TRANSFER_RECORD_INVALID', '这次转交的记录无法核对。');
    }
    if (this.retirePal && [value.source.account, value.source.profileId, value.target.id, value.target.profileId].some(isPalProfileId)) {
      return markRetired ? { retired: true } : null;
    }
    this.records.set(requestId, value);
    return value;
  }
  // A record still marked as running that this process is not running was left
  // by a bridge that stopped. It is closed as interrupted and never continued:
  // the user decides what happens next.
  async load(requestId) {
    const record = await this.read(requestId);
    if (!record || record.state !== 'running' || this.active === record.requestId) return record;
    const step = record.steps.find(item => item.state === 'running');
    if (step) { step.state = 'unknown'; step.code = 'TRANSFER_INTERRUPTED'; }
    record.state = 'interrupted';
    const detail = '电脑上的 AImix 服务在转交进行到“' + (STEP_LABELS[step?.id] || '准备') + '”时重新启动了，这次转交已中断，不会自动接着做。' +
      (step ? '这一步是否已经生效需要你核对。' : '');
    record.error = { step: step?.id || record.step || null, code: 'TRANSFER_INTERRUPTED', uncertain: true, detail, message: detail + this.remedy(record) };
    await this.save(record);
    return record;
  }
  async save(record) {
    record.updatedAt = this.now();
    const directory = await this.directory();
    await bindingStore.replaceJson(this.projectRoot, path.join(directory, hash(record.requestId) + '.json'), record);
    this.records.set(record.requestId, record);
    // The running and the latest transfer stay cached: a reconnecting phone
    // reads the latest one from here.
    if (this.records.size > 64) for (const key of this.records.keys()) { if (this.records.size <= 64) break; if (key !== this.active && key !== this.latest) this.records.delete(key); }
  }
  async saveIndex() {
    const directory = await this.directory();
    const index = { version: 1, latest: this.latest, completed: this.completed };
    // Private JSON readers have a 32 KiB limit. Long Unicode project names can
    // reach it before the count limit; discard oldest display badges only.
    while (index.completed.length && Buffer.byteLength(JSON.stringify(index), 'utf8') > 30 * 1024) index.completed.shift();
    await bindingStore.replaceJson(this.projectRoot, path.join(directory, 'index.json'), index);
  }

  sourceReservationName(source) {
    if (!TARGETS.includes(source?.account) || !UUID.test(source?.conversationId || '')) throw fail('TRANSFER_SOURCE_UNAVAILABLE', '来源对话身份无法核对。');
    return 'source-' + hash(JSON.stringify([source.account, source.conversationId.toLowerCase()])) + '.json';
  }

  // A new request ID (including one from another phone) cannot replay a task
  // whose earlier transfer may already have sent input. Keep one durable
  // pointer per source conversation; display-history pruning never drops it.
  async blockingTransfer(source) {
    await this.directory();
    const saved = await readPrivateJsonSnapshot(this.projectRoot, 'transfer-operations/' + this.sourceReservationName(source), { optional: true });
    if (!saved) return null;
    const value = saved.value;
    if (value?.version !== 1 || value.account !== source.account || value.conversationId !== source.conversationId.toLowerCase() || !REQUEST.test(value.requestId || '')) {
      throw fail('TRANSFER_SOURCE_RESERVATION_INVALID', '原对话的转交登记无法核对，没有开始新的转交。');
    }
    // Read directly: an operation owned by another live manager must not be
    // rewritten as interrupted merely by checking its reservation.
    const previous = await this.read(value.requestId, { markRetired: true });
    if (previous?.retired) return null;
    // Finished conclusively, or its unknown outcome was checked by the user.
    if (previous && previous.state !== 'running' && !this.unresolved(previous)) return null;
    return { blockedRequestId: value.requestId,
      blockedReason: '这个原对话上次转交（' + value.requestId + '）的结果还未核对，不能再次转交。请查看原转交记录并到目标入口核对，核对后可以在那条记录里解除；其他对话仍可正常转交。' };
  }

  // Removes the source reservation only while it still names this request.
  async withdrawReservation(record) {
    const name = this.sourceReservationName(record.source);
    const saved = await readPrivateJsonSnapshot(this.projectRoot, 'transfer-operations/' + name, { optional: true });
    if (!saved || saved.value?.requestId !== record.requestId) return;
    await fs.unlink(saved.path);
  }
  async reserveSource(record) {
    const blocked = await this.blockingTransfer(record.source);
    if (blocked) throw fail('TRANSFER_SOURCE_PENDING', blocked.blockedReason);
    const directory = await this.directory();
    await bindingStore.replaceJson(this.projectRoot, path.join(directory, this.sourceReservationName(record.source)),
      { version: 1, account: record.source.account, conversationId: record.source.conversationId.toLowerCase(), requestId: record.requestId });
  }
  async initialize() {
    // A storage failure (a transient Windows file lock, for example) is not
    // kept for the bridge's lifetime: the next transfer reads the folder again.
    if (this.initializing && this.storageError && this.initialized) { this.initializing = null; this.storageError = null; this.initialized = false; }
    if (this.initializing) return this.initializing;
    this.initializing = this.initializeOnce();
    return this.initializing;
  }
  async initializeOnce() {
    try {
      await this.directory();
      const saved = await readPrivateJsonSnapshot(this.projectRoot, 'transfer-operations/index.json', { optional: true });
      const value = saved?.value;
      if (value?.version === 1) {
        this.completed = (Array.isArray(value.completed) ? value.completed : []).filter(item => item && REQUEST.test(item.requestId || '') &&
          this.accounts.includes(item.targetId) && !(this.retirePal && item.sourceLabel === LABELS['pal-cli-lab']) &&
          UUID.test(item.conversationId || '') && typeof item.sourceLabel === 'string' && Number.isSafeInteger(item.completedAt))
          .slice(-MAX_COMPLETED).map(item => ({ requestId: item.requestId, targetId: item.targetId, conversationId: item.conversationId.toLowerCase(),
            sourceLabel: item.sourceLabel.slice(0, 80), projectName: String(item.projectName || '').slice(0, 120), completedAt: item.completedAt }));
        this.latest = REQUEST.test(value.latest || '') ? value.latest : null;
      }
      if (this.latest && !await this.load(this.latest).catch(() => null)) this.latest = null;
    } catch (error) { this.storageError = codeOf(error, 'TRANSFER_STORAGE_UNAVAILABLE'); }
    this.initialized = true;
  }

  // ---- Reading the source and the possible targets ----

  source(profileId) {
    if (typeof profileId !== 'string') throw fail('TRANSFER_SOURCE_UNSUPPORTED', '请选择一个可以转交的对话。', 400);
    if (isRetiredClaudeProfileId(profileId) || (this.retirePal && isPalProfileId(profileId))) throw fail('TRANSFER_SOURCE_RETIRED', '这个 Claude 入口已退役，不能读取或转交。', 403);
    if (isClaudeProfileId(profileId)) {
      const account = accountProfileId(profileId);
      if (isIndependentClaudeAccount(account) && !this.windows.hasAccount?.(account)) throw fail('TRANSFER_SOURCE_UNAVAILABLE', LABELS[account] + '未登记，不能转交。');
      const profile = this.windows.profile(profileId), session = this.getSession(profileId);
      if (!profile || profile.window?.running !== true || !session) throw fail('TRANSFER_SOURCE_UNAVAILABLE', '这个 Claude 窗口没有在运行，不能转交。');
      const info = session.info();
      if (info.capabilities?.read !== true || info.control?.mode !== 'direct') throw fail('TRANSFER_SOURCE_UNAVAILABLE', '这个 Claude 窗口当前无法核对，暂时不能转交。');
      const conversationId = typeof info.conversationId === 'string' && UUID.test(info.conversationId) ? info.conversationId.toLowerCase() : null;
      if (!conversationId) throw fail('TRANSFER_SOURCE_UNAVAILABLE', '这个 Claude 窗口的会话身份无法核对，暂时不能转交。');
      return { kind: 'claude', account, profileId, session, info, conversationId, label: LABELS[account], projectPath: info.project?.path || this.windows.windowProject(profileId),
        window: String(profile.windowId || '').slice(-6) || null, blank: info.control.firstTranscriptPending === true,
        effortLevel: info.control.effort?.confirmed === true && EFFORT_LEVELS.includes(info.control.effort.level) ? info.control.effort.level : null };
    }
    const codex = /^codex-([0-9a-f-]{36})$/.exec(profileId);
    if (codex && UUID.test(codex[1])) {
      const session = this.getCodex()?.get(profileId);
      if (!session) throw fail('TRANSFER_SOURCE_UNAVAILABLE', '这个 Codex 对话没有连接到工作台，不能转交。');
      if (session.protected) throw fail('TRANSFER_SOURCE_PROTECTED', '这个 Codex 对话受保护，只能阅读，不能转交。', 403);
      const info = session.info();
      if (info.capabilities?.read !== true || !session.entry?.cwd) throw fail('TRANSFER_SOURCE_UNAVAILABLE', '这个 Codex 对话的记录或项目目录暂时无法核对，不能转交。');
      return { kind: 'codex', account: 'codex', profileId, session, info, conversationId: codex[1].toLowerCase(), label: LABELS.codex,
        projectPath: session.entry.cwd, window: null, blank: false, effortLevel: null };
    }
    throw fail('TRANSFER_SOURCE_UNSUPPORTED', '这个入口的对话不能转交。', 400);
  }

  quota(account) {
    let value; try { value = this.usage(account); } catch { value = null; }
    if (!value || !Array.isArray(value.windows)) return null;
    return { capturedAt: Number.isSafeInteger(value.capturedAt) ? value.capturedAt : null, stale: value.stale === true,
      windows: value.windows.slice(0, 8).map(item => ({ label: String([item.groupLabel, item.label].filter(Boolean).join(' · ') || '额度').slice(0, 80),
        remainingPercent: typeof item.remainingPercent === 'number' && Number.isFinite(item.remainingPercent) ? item.remainingPercent : null,
        resetAt: typeof item.resetsAt === 'number' ? item.resetsAt : typeof item.resetAt === 'string' && Number.isFinite(Date.parse(item.resetAt)) ? Date.parse(item.resetAt) : null })) };
  }

  // The desktop project this conversation's records point to, when it was not
  // opened in one. Read-only; a failure only means nothing is suggested.
  async detected(source) {
    if (!this.desktopPath || typeof this.detect !== 'function') return null;
    try {
      const found = await this.detect({ events: source.session?.history, sourcePath: source.projectPath, desktopPath: this.desktopPath });
      return found && typeof found.path === 'string' && path.isAbsolute(found.path) && !samePath(found.path, source.projectPath) ?
        { path: found.path, name: typeof found.name === 'string' && found.name ? found.name : projectName(found.path) } : null;
    } catch { return null; }
  }
  // A project detected for an earlier transfer, while it is still a plain desktop folder.
  async keptDetection(saved) {
    if (typeof saved !== 'string' || !this.desktopPath) return null;
    try { return await desktopFolder(saved, this.desktopPath); } catch { return null; }
  }

  // Each target with whether it can take this task now, where it would
  // continue, and why not. `only` checks one target, so starting a transfer
  // reads nothing it does not need.
  async targets({ sourceAccount, projectPath, detected = null, only = null }) {
    const refuse = (id, kind, reasonCode, reason) => ({ id, kind, label: LABELS[id], available: false, reasonCode, reason, quota: this.quota(id) });
    const no = (space, reasonCode, reason) => ({ ...space, available: false, reasonCode, reason });
    // The source's own project first, then the desktop project the records
    // point to. The target's own default place is offered only when it cannot
    // take the source's project, so transfers that already worked look the same.
    const places = async (evaluate, defaultPath) => {
      const list = [await evaluate({ id: 'source', path: projectPath })];
      if (detected?.path && !samePath(detected.path, projectPath)) list.push(await evaluate({ id: 'detected', path: detected.path }));
      if (!list[0].available && defaultPath !== undefined && !list.some(item => samePath(item.path, defaultPath))) list.push(await evaluate({ id: 'default', path: defaultPath }));
      return list;
    };
    const settle = (id, kind, workspaces) => {
      const usable = workspaces.find(item => item.available);
      if (!usable) return { ...refuse(id, kind, workspaces[0].reasonCode, workspaces[0].reason), workspaces };
      return { id, kind, label: LABELS[id], available: true, quota: this.quota(id), workspace: usable.id, workspaces };
    };
    let applications = null;
    const claude = async account => {
      if (sourceAccount === account) return refuse(account, 'claude', 'TRANSFER_SAME_ACCOUNT', '和来源是同一个账号，额度是同一份。');
      if (!this.lifecycle || typeof this.lifecycle.startOptions !== 'function' || typeof this.lifecycle.startedWindow !== 'function' || this.windows.hasAccount?.(account) !== true) {
        return refuse(account, 'claude', 'TRANSFER_TARGET_NOT_CONFIGURED', '这个入口还没有在电脑上配置好启动方式。');
      }
      let options;
      try { options = await this.lifecycle.startOptions(account, { includeDesktopFolders: false }); }
      catch { return refuse(account, 'claude', 'TRANSFER_TARGET_NOT_CONFIGURED', '这个入口的启动方式暂时无法核对。'); }
      // The same checks the original start performs: the launcher can enter
      // this folder, and its own settings would not change the CLI's environment.
      const evaluate = async space => {
        let project;
        try { project = await this.describeProject(space.path, { account, desktopPath: options.desktopPath, defaultProject: options.defaultProjectPath, projectSelection: options.projectSelection }); }
        catch { return no(space, 'TRANSFER_TARGET_NOT_CONFIGURED', '这个入口的启动方式暂时无法核对。'); }
        if (!project?.resumable) return no(space, 'TRANSFER_' + (project?.reason || 'PROJECT_UNSUPPORTED'), PROJECT_REFUSALS[project?.reason] || '这个入口不能打开这个项目。');
        if (project.project?.mode !== 'default') {
          let verdict;
          try { verdict = await this.checkProject(space.path, options.defaultProjectPath); } catch { verdict = null; }
          if (verdict?.selectable !== true) {
            return no(space, 'TRANSFER_PROJECT_ENVIRONMENT_CHANGE', typeof verdict?.blockedReason === 'string' && verdict.blockedReason ?
              verdict.blockedReason.slice(0, 200) : '这个项目的配置无法核对，原启动方式不会进入它。');
          }
        }
        return { ...space, available: true, project: project.project };
      };
      const workspaces = await places(evaluate, typeof options.defaultProjectPath === 'string' && path.isAbsolute(options.defaultProjectPath) ? options.defaultProjectPath : undefined);
      if (!workspaces.some(item => item.available)) return settle(account, 'claude', workspaces);
      try { applications ||= (await this.lifecycle.status()).applications; }
      catch { return refuse(account, 'claude', 'TRANSFER_TARGET_UNAVAILABLE', '这个入口的状态暂时无法核对。'); }
      const application = applications.find(item => item.id === account);
      if (!application || application.canStart !== true) {
        return ['starting', 'unknown'].includes(application?.state) ?
          refuse(account, 'claude', 'TRANSFER_TARGET_START_PENDING', '这个入口上一次启动还没有确认完，暂时不能再开窗口。') :
          refuse(account, 'claude', 'TRANSFER_TARGET_UNAVAILABLE', '这个入口当前不能开新窗口，请先在应用开关里核对它的状态。');
      }
      return settle(account, 'claude', workspaces);
    };
    const codexTarget = async () => {
      if (sourceAccount === 'codex') return refuse('codex', 'codex', 'TRANSFER_SAME_ACCOUNT', '和来源是同一个账号，额度是同一份。');
      try { await this.refreshCodex?.(); } catch { /* The catalog below reports what is available. */ }
      const codex = this.getCodex();
      if (!codex || typeof codex.catalog !== 'function' || typeof codex.create !== 'function') return refuse('codex', 'codex', 'TRANSFER_CODEX_UNAVAILABLE', 'Codex 没有运行，或者还没有连接到工作台。');
      let catalog;
      try { catalog = await codex.catalog(); } catch { catalog = null; }
      if (!catalog?.available) return refuse('codex', 'codex', 'TRANSFER_CODEX_UNAVAILABLE', 'Codex 没有运行，或者还没有连接到工作台。');
      if (!catalog.canCreate) return refuse('codex', 'codex', 'TRANSFER_CODEX_CREATE_UNAVAILABLE', 'Codex 当前不能新建对话（新会话的权限选择还没有确认）。');
      const projects = [...(codex.projects?.values?.() || [])];
      // Codex's own "no project" conversation is its default place. Only
      // projects already in its list are used; nothing is added to it.
      const evaluate = async space => {
        if (space.id === 'default') return { ...space, available: true, projectId: null };
        const project = projects.find(item => samePath(item.cwd, space.path));
        return project ? { ...space, available: true, projectId: project.id } :
          no(space, 'TRANSFER_CODEX_PROJECT_UNKNOWN', 'Codex 的项目列表里没有这个项目，请先在 Codex 里打开或添加它。');
      };
      return settle('codex', 'codex', await places(evaluate, null));
    };
    const result = [];
    const accounts = only ? this.accounts.filter(id => id === only) : this.accounts.filter(id => !isIndependentClaudeAccount(id) || this.windows.hasAccount?.(id) === true);
    for (const id of accounts) result.push(id === 'codex' ? await codexTarget() : await claude(id));
    return result;
  }
  // The requested target at the requested place. A request without a place
  // keeps the meaning it always had: the source's own project.
  async target(request, sourceAccount, projectPath, detected = null) {
    const [target] = await this.targets({ sourceAccount, projectPath, detected, only: request.target });
    const space = target.workspaces?.find(item => item.id === (request.workspace || 'source'));
    if (!space) {
      if (!target.available) throw fail(target.reasonCode, target.label + ' 现在不能接手：' + target.reason);
      throw fail('TRANSFER_WORKSPACE_UNAVAILABLE', target.label + ' 现在没有这个接手位置可选，请重新打开转交核对。');
    }
    if (!space.available) throw fail(space.reasonCode, target.label + ' 现在不能接手：' + space.reason);
    if (!target.available) throw fail(target.reasonCode, target.label + ' 现在不能接手：' + target.reason);
    return { ...target, workspace: space, project: space.project || null, projectId: space.projectId ?? null };
  }
  workspaceLabel(kind, space) {
    if (space.id === 'default') return kind === 'codex' ? '不挂项目的新对话' : '它自己的默认文件夹 · ' + projectName(space.path);
    return (space.id === 'detected' ? '对话里用到的项目 · ' : '原项目 · ') + projectName(space.path);
  }
  // The original window no longer exists, whether this transfer closed it or not.
  sourceGone(record) {
    if (record.source.kind !== 'claude') return false;
    if (record.source.closed === true) return true;
    let profile = null; try { profile = this.windows.profile(record.source.profileId); } catch { profile = null; }
    return profile?.window?.running !== true;
  }

  publicTargets(targets) {
    return targets.map(item => ({ id: item.id, kind: item.kind, label: item.label, available: item.available, quota: item.quota,
      ...(item.available ? { workspace: item.workspace } : { reasonCode: item.reasonCode, reason: item.reason }),
      ...(Array.isArray(item.workspaces) ? { workspaces: item.workspaces.map(space => ({ id: space.id, label: this.workspaceLabel(item.kind, space),
        path: typeof space.path === 'string' ? space.path : null, available: space.available === true,
        ...(space.available ? {} : { reasonCode: space.reasonCode, reason: space.reason }) })) } : {}) }));
  }

  // Why the source window itself cannot be closed now, or null.
  sourceBlock(source) {
    if (source.kind !== 'claude') return null;
    if (source.info.control?.state !== 'ready' || source.info.control?.pending) return { code: 'TRANSFER_SOURCE_UNCONFIRMED',
      message: '原窗口有尚未核对的操作，转交不会关闭它。请先核对，或者选择“保留原窗口”。' };
    const status = source.info.executionStatus;
    if (status === 'idle') return null;
    if (status === 'busy') {
      return source.info.capabilities?.stop === true ? null : { code: 'TRANSFER_SOURCE_NOT_STOPPABLE',
        message: '原窗口正在工作，但现在不能请求它停止（它有还没核对的操作）。请先核对，或者选择“保留原窗口”。' };
    }
    return { code: 'TRANSFER_SOURCE_NOT_IDLE', message: status === 'waiting' ?
      '原窗口正在等你在终端里处理（提问、确认或面板），不是空闲状态，转交不会关闭它。请先处理，或者选择“保留原窗口”。' :
      '原窗口的状态还没有确认，转交不会关闭它。请稍后再试，或者选择“保留原窗口”。' };
  }

  async options(profileId) {
    await this.initialize();
    const source = this.source(profileId);
    if (source.blank || !hasUserPrompt(source.session)) throw fail('TRANSFER_SOURCE_EMPTY', '这个对话里还没有用户消息，没有可以转交的任务。');
    const detected = await this.detected(source);
    const targets = await this.targets({ sourceAccount: source.account, projectPath: source.projectPath, detected });
    const block = this.sourceBlock(source), reservation = await this.blockingTransfer(source);
    return { source: { profileId, kind: source.kind, label: source.label, conversationId: source.conversationId, projectPath: source.projectPath,
      projectName: projectName(source.projectPath), executionStatus: source.info.executionStatus, effortLevel: source.effortLevel, detected,
      canClose: source.kind === 'claude', ...(block ? { closeBlockedCode: block.code, closeBlocked: block.message } : {}) },
    targets: this.publicTargets(targets), effortLevels: [...EFFORT_LEVELS],
    defaults: { effort: source.effortLevel ? 'inherit' : 'none', keepSource: false },
    active: this.active, ...(reservation || {}) };
  }

  // projectPath: the project the work is in, when the records point somewhere
  // other than the folder the source runs in. Its git state is the one read.
  async compose(source, { targetLabel, note, stopRequested = false, createdAt = this.now(), projectPath = null }) {
    const project = typeof projectPath === 'string' && path.isAbsolute(projectPath) ? projectPath : source.projectPath;
    let changes = null;
    try { changes = await this.readChanges(project); } catch { changes = null; }
    return buildSummary({ source: { label: source.label, window: source.window, projectPath: source.projectPath,
      statusAtTransfer: source.session.info().executionStatus, stopRequested, effortLevel: source.effortLevel },
    project: { path: project, inferred: !samePath(project, source.projectPath) },
    target: { label: targetLabel }, events: summaryEvents(source.session), droppedEvents: source.session.historyDropped?.events || 0, changes, note, createdAt });
  }

  // What the summary would contain now. Read-only: nothing is written or sent.
  async preview(profileId) {
    await this.initialize();
    const source = this.source(profileId);
    if (source.blank) throw fail('TRANSFER_SOURCE_EMPTY', '这个对话里还没有用户消息，没有可以转交的任务。');
    try { await source.session.pump?.(); } catch { /* The retained history is still shown. */ }
    const detected = await this.detected(source);
    const built = await this.compose(source, { targetLabel: '（转交时选择的入口）', note: '', projectPath: detected?.path || null });
    return { profileId, conversationId: source.conversationId, markdown: built.markdown, bytes: built.bytes, truncated: built.truncated, counts: built.counts, generatedAt: this.now() };
  }

  // ---- Starting a transfer ----

  validate(input) {
    const allowed = ['requestId', 'sourceProfileId', 'sourceConversationId', 'target', 'workspace', 'effort', 'keepSource', 'trustSelectedProject', 'note', 'retryOf'];
    if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(key => !allowed.includes(key))) {
      throw fail('INVALID_FIELDS', '转交请求只能包含来源对话、目标入口和转交选项，不能指定路径、进程或命令。', 400);
    }
    if (typeof input.requestId !== 'string' || !REQUEST.test(input.requestId)) throw fail('INVALID_REQUEST_ID', '需要有效的请求编号。', 400);
    if (!this.accounts.includes(input.target)) throw fail('TRANSFER_TARGET_INVALID', '请选择列表中的转交目标。', 400);
    // A fixed choice, never a path: the bridge resolves where it is.
    const workspace = input.workspace === undefined ? 'source' : input.workspace;
    if (!WORKSPACES.includes(workspace)) throw fail('TRANSFER_WORKSPACE_INVALID', '接手位置只能从列表里选择，不能指定路径。', 400);
    const effort = input.effort === undefined ? 'inherit' : input.effort;
    if (!['inherit', 'none', ...EFFORT_LEVELS].includes(effort)) throw fail('INVALID_EFFORT_LEVEL', '思考强度选项无效。', 400);
    for (const key of ['keepSource', 'trustSelectedProject']) if (input[key] !== undefined && typeof input[key] !== 'boolean') throw fail('INVALID_FIELDS', '转交选项无效。', 400);
    const retry = input.retryOf !== undefined;
    if (retry ? (typeof input.retryOf !== 'string' || !REQUEST.test(input.retryOf) || input.retryOf === input.requestId || input.sourceProfileId !== undefined ||
        input.sourceConversationId !== undefined || input.keepSource !== undefined) :
      (typeof input.sourceProfileId !== 'string' || typeof input.sourceConversationId !== 'string' || !UUID.test(input.sourceConversationId))) {
      throw fail('INVALID_FIELDS', retry ? '用原摘要重试时只需要原转交编号、目标入口和强度。' : '需要明确的来源对话。', 400);
    }
    // The source's own project is left implicit, so a request names exactly
    // what it did before workspaces existed and keeps its fingerprint.
    return { requestId: input.requestId, target: input.target, ...(workspace === 'source' ? {} : { workspace }), effort, keepSource: input.keepSource === true,
      trustSelectedProject: input.trustSelectedProject === true, note: validateNote(input.note),
      ...(retry ? { retryOf: input.retryOf } : { sourceProfileId: input.sourceProfileId, sourceConversationId: input.sourceConversationId.toLowerCase() }) };
  }

  start(input) {
    const run = this.chain.then(() => this.begin(input));
    this.chain = run.catch(() => {});
    return run;
  }

  async begin(input) {
    if (this.closed) throw fail('TRANSFER_UNAVAILABLE', '工作台正在关闭，没有开始转交。', 503);
    await this.initialize();
    if (this.storageError) throw fail('TRANSFER_STORAGE_UNAVAILABLE', '转交记录目录不可用，没有开始转交。', 503);
    const request = this.validate(input), fingerprint = hash(JSON.stringify(request));
    const existing = await this.load(request.requestId);
    if (existing) {
      if (existing.fingerprint !== fingerprint) throw fail('REQUEST_ID_CONFLICT', '这个请求编号已经用于另一次转交。');
      return { ...this.view(existing), deduplicated: true };
    }
    if (this.active) throw fail('TRANSFER_BUSY', '另一次转交还在进行，请等它结束。');
    const context = request.retryOf ? await this.planRetry(request) : await this.planFresh(request);
    const blocked = await this.blockingTransfer(context.source);
    if (blocked) throw fail('TRANSFER_SOURCE_PENDING', blocked.blockedReason);
    const createdAt = this.now();
    const steps = [...(context.stop ? ['stop'] : []), ...(context.previous ? [] : ['summary']), ...(context.close ? ['close'] : []),
      ...(context.target.kind === 'codex' ? ['create'] : ['start', ...(context.effortLevel ? ['effort'] : []), 'send'])];
    const record = { version: 1, requestId: request.requestId, fingerprint, createdAt, updatedAt: createdAt, state: 'running', step: null,
      ...(request.retryOf ? { retryOf: request.retryOf } : {}), keepSource: context.keepSource,
      source: { profileId: context.source.profileId, kind: context.source.kind, account: context.source.account, label: context.source.label,
        conversationId: context.source.conversationId, projectPath: context.source.projectPath, window: context.source.window || null,
        statusAtStart: context.source.statusAtStart, closed: context.source.closed === true,
        effortLevel: EFFORT_LEVELS.includes(context.source.effortLevel) ? context.source.effortLevel : null,
        detectedPath: typeof context.detected?.path === 'string' ? context.detected.path : null },
      // The project the summary describes, and where the target opens.
      project: { path: context.projectPath },
      target: { id: context.target.id, kind: context.target.kind, label: context.target.label, profileId: null, conversationId: null,
        workspace: { id: context.target.workspace.id, path: typeof context.target.workspace.path === 'string' ? context.target.workspace.path : null } },
      effort: { requested: request.effort, level: context.effortLevel, applied: null, note: context.effortNote || null },
      trustSelectedProject: request.trustSelectedProject, note: context.note ?? request.note,
      summary: context.previous ? { ...context.previous.summary } : null, message: context.previous ? context.message : null,
      steps: steps.map(id => ({ id, state: 'pending', code: null })), error: null };
    // Claimed before the first write, so no reader takes this record for one
    // that a stopped bridge left behind.
    this.active = record.requestId;
    try { await this.save(record); }
    catch { this.active = null; this.records.delete(record.requestId); throw fail('TRANSFER_STORAGE_UNAVAILABLE', '转交记录没有保存成功，没有开始转交。', 503); }
    this.latest = record.requestId;
    let reserved = false;
    try { await this.reserveSource(record); reserved = true; await this.saveIndex(); }
    catch (failure) {
      // Nothing was executed. A source that another transfer still holds is
      // reported as such, not as a storage failure.
      const pending = failure?.code === 'TRANSFER_SOURCE_PENDING';
      record.state = 'failed';
      record.error = { step: null, code: pending ? 'TRANSFER_SOURCE_PENDING' : 'TRANSFER_STORAGE_UNAVAILABLE', uncertain: false,
        message: pending ? failure.message : '转交索引没有保存成功，没有开始执行。' };
      const saved = await this.save(record).then(() => true, () => false);
      // If even the failed state could not be saved, the record on disk still
      // reads "running"; the reservation made for it is withdrawn so the
      // source is not held by a transfer that never started.
      if (reserved && !saved) await this.withdrawReservation(record).catch(() => {});
      this.active = null;
      if (pending) throw failure;
      throw fail('TRANSFER_STORAGE_UNAVAILABLE', record.error.message, 503);
    }
    this.running = this.run(record, context).finally(() => { if (this.active === record.requestId) this.active = null; this.running = null; });
    return this.view(record);
  }

  resolveEffort(request, target, sourceLevel) {
    if (target.kind !== 'claude' || request.effort === 'none') return { level: null, note: null };
    if (request.effort !== 'inherit') return { level: request.effort, note: null };
    return sourceLevel ? { level: sourceLevel, note: null } : { level: null, note: 'EFFORT_SOURCE_UNKNOWN' };
  }

  async planFresh(request) {
    const source = this.source(request.sourceProfileId);
    if (source.conversationId !== request.sourceConversationId) throw fail('CONVERSATION_CHANGED', '原窗口的会话已经变化，没有开始转交。请重新打开转交。');
    if (source.blank) throw fail('TRANSFER_SOURCE_EMPTY', '这个对话里还没有用户消息，没有可以转交的任务。');
    try { await source.session.pump?.(); } catch { /* Checked again below from the retained state. */ }
    const current = this.source(request.sourceProfileId);
    if (current.conversationId !== request.sourceConversationId || current.session !== source.session || !samePath(current.projectPath, source.projectPath)) {
      throw fail('CONVERSATION_CHANGED', '原窗口的会话或项目已经变化，没有开始转交。请重新打开转交。');
    }
    if (!hasUserPrompt(current.session)) throw fail('TRANSFER_SOURCE_EMPTY', '这个对话里还没有用户消息，没有可以转交的任务。');
    const close = current.kind === 'claude' && !request.keepSource;
    if (close) {
      const block = this.sourceBlock(current);
      if (block) throw fail(block.code, block.message);
      if (typeof this.lifecycle?.closeWindow !== 'function' || typeof this.windows.windowTarget !== 'function') throw fail('WINDOW_CLOSE_UNAVAILABLE', '这个入口不支持单独关闭窗口；可以选择“保留原窗口”后转交。');
    }
    const detected = await this.detected(current);
    const target = await this.target(request, current.account, current.projectPath, detected);
    const effort = this.resolveEffort(request, target, current.effortLevel);
    return { source: { ...current, statusAtStart: current.info.executionStatus, closed: false }, detected, projectPath: detected?.path || current.projectPath,
      target, close, keepSource: !close, stop: close && current.info.executionStatus === 'busy', effortLevel: effort.level, effortNote: effort.note };
  }

  // The original window is gone, so its summary is the only source left. The
  // new request names the earlier transfer whose summary it reuses.
  async planRetry(request) {
    const previous = await this.load(request.retryOf);
    if (!previous) throw fail('TRANSFER_NOT_FOUND', '没有找到要沿用摘要的那次转交。', 404);
    if (isRetiredClaudeProfileId(previous.source.account)) throw fail('TRANSFER_SOURCE_RETIRED', '来源入口已退役；保留旧转交记录，不继续读取或重试。', 403);
    if (['running', 'completed'].includes(previous.state)) throw fail('TRANSFER_RETRY_UNAVAILABLE', previous.state === 'running' ? '那次转交还在进行。' : '那次转交已经完成，不需要重试。');
    if (this.unresolved(previous)) throw fail('TRANSFER_RETRY_UNAVAILABLE', '上次转交有尚未核对的输入，不能重新开窗口或发送接力消息。请先打开目标入口核对，核对后在那条转交记录里解除。');
    if (!this.sourceGone(previous)) throw fail('TRANSFER_RETRY_UNAVAILABLE', '原对话还在，请直接在原对话里重新转交。');
    if (!previous.summary || !await verifySummary(previous.summary)) throw fail('TRANSFER_SUMMARY_MISSING', '那次转交的摘要文件已经不在或被改动，不能沿用。可以用“恢复已关闭的会话”找回原对话后重新转交。');
    // The project detected when the summary was written, while it is still there.
    const detected = await this.keptDetection(previous.source.detectedPath);
    const target = await this.target(request, previous.source.account, previous.source.projectPath, detected);
    // The original window is gone; its strength is the one read when it was transferred.
    const effort = this.resolveEffort(request, target, EFFORT_LEVELS.includes(previous.source.effortLevel) ? previous.source.effortLevel : null);
    // Composed again: the same summary file, and the original window is gone now.
    // The retry dialog shows the earlier note and sends what the user left in
    // it; an emptied note stays empty instead of bringing the old one back.
    const note = request.note, projectPath = projectOf(previous);
    const message = relayMessage({ sourceLabel: previous.source.label, summaryPath: previous.summary.path, note, sourceOpen: false,
      projectPath, workdir: typeof target.workspace.path === 'string' ? target.workspace.path : null });
    return { previous, message, note, source: { ...previous.source, closed: true }, detected, projectPath, target, close: false, keepSource: false,
      stop: false, effortLevel: effort.level, effortNote: effort.note };
  }

  // ---- Running ----

  sub(record, step) { return 'tr-' + hash(record.requestId + '\n' + step).slice(0, 40); }
  alive() { if (this.closed) throw new StepFailure('TRANSFER_INTERRUPTED', '工作台正在关闭，这次转交已中断。', { uncertain: true, interrupted: true }); }
  async pause() { await this.wait(this.pollMs); this.alive(); }

  // What the user can still do once a transfer has stopped.
  remedy(record) {
    const summary = record.summary ? '摘要文件已经保留。' : '';
    if (this.acknowledged(record)) {
      return ' 你已经核对并解除了这次转交的未决状态，没有重新发送任何内容。' + (isRetiredClaudeProfileId(record.source.account) ? '' :
        this.retryable(record) ? summary + '需要的话可以用同一份摘要重新转交。' : '需要的话可以回到原对话重新转交。');
    }
    if (this.unresolved(record)) return ' ' + summary + '请先在原窗口和目标入口核对结果；不要再次发送接力消息或重新转交。核对清楚后，可以在这条记录里点“我已核对，解除未决”。';
    if (record.source.closed) return ' 原窗口已经关闭：' + summary + '可以用同一份摘要重新转交（可以换目标），也可以用“恢复已关闭的会话”找回原对话。';
    if (record.source.kind === 'codex') return ' 原 Codex 对话没有变化。' + summary;
    return ' 原窗口没有关闭。' + summary;
  }

  async step(record, id, action) {
    const entry = record.steps.find(item => item.id === id);
    this.alive();
    entry.state = 'running'; record.step = id; await this.save(record);
    let actionFinished = false;
    try {
      const result = await action();
      actionFinished = true;
      entry.state = 'done'; entry.code = result?.code || null;
      await this.save(record);
    } catch (error) {
      const failure = error instanceof StepFailure ? error : new StepFailure(codeOf(error, 'TRANSFER_STEP_FAILED'), '这一步没有完成或未能保存结果。',
        { uncertain: error?.uncertain === true || (actionFinished && id !== 'summary') });
      entry.state = failure.uncertain ? 'unknown' : 'failed'; entry.code = failure.code;
      failure.step = id; throw failure;
    }
  }

  async run(record, context) {
    try {
      if (context.stop) await this.step(record, 'stop', () => this.stopSource(record, context));
      if (!context.previous) await this.step(record, 'summary', () => this.summarize(record, context));
      if (context.close) await this.step(record, 'close', () => this.closeSource(record, context));
      if (record.target.kind === 'codex') await this.step(record, 'create', () => this.createCodex(record, context));
      else {
        await this.step(record, 'start', () => this.startTarget(record, context));
        if (record.effort.level) await this.step(record, 'effort', () => this.applyEffort(record));
        await this.step(record, 'send', () => this.sendRelay(record));
      }
      record.state = 'completed'; record.step = null; record.completedAt = this.now();
      await this.save(record);
      if (UUID.test(record.target.conversationId || '')) {
        this.completed = [...this.completed.filter(item => item.conversationId !== record.target.conversationId || item.targetId !== record.target.id),
          { requestId: record.requestId, targetId: record.target.id, conversationId: record.target.conversationId, sourceLabel: record.source.label,
            projectName: projectName(projectOf(record)), completedAt: record.completedAt }].slice(-MAX_COMPLETED);
        await this.saveIndex().catch(() => {});
      }
    } catch (error) {
      const failure = error instanceof StepFailure ? error : new StepFailure(codeOf(error, 'TRANSFER_FAILED'), '转交没有完成。', { uncertain: true });
      record.state = failure.interrupted ? 'interrupted' : failure.uncertain ? 'unknown' : 'failed';
      // `detail` is what happened; what the user can do next is added when the
      // record is shown, because it changes once the user has checked the outcome.
      record.error = { step: failure.step || record.step || null, code: failure.code, uncertain: failure.uncertain === true, detail: failure.message,
        message: failure.message + this.remedy(record) };
      await this.save(record).catch(() => {});
    }
  }

  async stopSource(record, context) {
    const session = context.source.session, status = () => session.info().executionStatus;
    try { await session.pump?.(); } catch { /* The stop below verifies the window itself. */ }
    this.checkSource(record, context);
    if (status() === 'idle') return { code: 'SOURCE_ALREADY_IDLE' };
    try { await session.stop({ requestId: this.sub(record, 'stop') }); }
    catch (error) {
      try { await session.pump?.(); } catch { /* Keep the original refusal. */ }
      if (error?.uncertain !== true && status() === 'idle') return { code: 'SOURCE_ALREADY_IDLE' };
      throw error?.uncertain === true ?
        new StepFailure('TRANSFER_STOP_UNKNOWN', '向原窗口请求停止的结果未知，已中止转交，不会再发一次。请到原窗口核对；没有关闭它，也没有启动目标。', { uncertain: true }) :
        new StepFailure(codeOf(error, 'TRANSFER_STOP_REFUSED'), '没有能请求原窗口停止（没有发送按键），已中止转交。没有关闭它，也没有启动目标。');
    }
    const deadline = this.now() + this.stopWaitMs;
    while (this.now() < deadline) {
      await this.pause();
      try { await session.pump?.(); } catch { /* Read again on the next round. */ }
      if (status() === 'idle') return { code: 'SOURCE_STOPPED' };
    }
    throw new StepFailure('TRANSFER_SOURCE_STILL_BUSY', '已经向原窗口发出一次停止请求，但它没有在限定时间内停下来，已中止转交。没有关闭它，也没有启动目标。');
  }

  async summarize(record, context) {
    const source = context.source;
    try { await source.session.pump?.(); } catch { /* The retained history is summarized. */ }
    this.checkSource(record, context);
    let built, saved;
    try {
      built = await this.compose(source, { targetLabel: record.target.label, note: record.note,
        stopRequested: record.steps.some(item => item.id === 'stop' && item.code === 'SOURCE_STOPPED'), createdAt: record.createdAt, projectPath: projectOf(record) });
      saved = await writeSummary({ root: this.attachmentsRoot, markdown: built.markdown, createdAt: record.createdAt, conversationId: record.source.conversationId });
      record.summary = { path: saved.path, name: saved.name, bytes: saved.bytes, sha256: saved.sha256, truncated: built.truncated };
      record.message = relayMessage({ sourceLabel: record.source.label, summaryPath: saved.path, note: record.note, sourceOpen: !context.close,
        projectPath: projectOf(record), workdir: workdirOf(record) });
    } catch (error) {
      throw new StepFailure(codeOf(error, 'TRANSFER_SUMMARY_FAILED'), (error instanceof BridgeError ? error.message : '交接摘要没有写成。') + ' 已中止转交，没有关闭原窗口，也没有启动目标。');
    }
    return { code: built.truncated ? 'SUMMARY_WRITTEN_TRUNCATED' : 'SUMMARY_WRITTEN' };
  }

  async closeSource(record, context) {
    const session = context.source.session, id = record.source.profileId;
    try { await session.pump?.(); } catch { /* Checked from the state below. */ }
    this.checkSource(record, context);
    const info = session.info();
    if (info.capabilities?.read !== true || info.executionStatus !== 'idle' || info.control?.state !== 'ready' || info.control?.pending) {
      throw new StepFailure('TRANSFER_SOURCE_NOT_IDLE', '原窗口现在不是可以确认的空闲状态，没有关闭它，也没有启动目标。');
    }
    let selected;
    try { selected = this.windows.windowTarget(id); }
    catch { throw new StepFailure('TRANSFER_SOURCE_GONE', '原窗口的绑定已经不在，没有执行关闭，也没有启动目标。请在窗口列表核对。'); }
    if (String(selected.sessionId).toLowerCase() !== record.source.conversationId) {
      throw new StepFailure('CONVERSATION_CHANGED', '原窗口的会话已经变化，没有关闭任何窗口，也没有启动目标。');
    }
    let result;
    try { result = await this.lifecycle.closeWindow(record.source.account, { requestId: this.sub(record, 'close'), target: selected.target, consolePids: selected.consolePids }); }
    catch (error) {
      throw error?.uncertain === true ?
        new StepFailure(codeOf(error, 'APP_WINDOW_CLOSE_UNCONFIRMED'), '关闭原窗口的结果未知，没有启动目标，也不会再关一次。请在窗口列表核对原窗口是否还在。', { uncertain: true }) :
        new StepFailure(codeOf(error, 'APP_WINDOW_CLOSE_FAILED'), '没有能关闭原窗口，也没有启动目标。请在窗口列表核对。');
    }
    if (!['WINDOW_CLOSED', 'WINDOW_ALREADY_CLOSED'].includes(result?.code)) {
      throw new StepFailure('APP_WINDOW_CLOSE_UNCONFIRMED', '关闭原窗口的结果未知，没有启动目标，也不会再关一次。请在窗口列表核对原窗口是否还在。', { uncertain: true });
    }
    record.source.closed = true;
    try { await this.windows.refresh({ force: true }); } catch { /* The next discovery updates the list. */ }
    return { code: result.code };
  }

  async startTarget(record, context) {
    const account = record.target.id, requestId = this.sub(record, 'start');
    let started;
    try { started = await this.lifecycle.start(account, { requestId, project: context.target.project, trustSelectedProject: record.trustSelectedProject }); }
    catch (error) {
      throw error?.uncertain === true ?
        new StepFailure(codeOf(error, 'TRANSFER_START_UNKNOWN'), record.target.label + ' 的启动结果未知，不会重复启动，接力消息没有发送。请在应用开关里核对。', { uncertain: true }) :
        new StepFailure(codeOf(error, 'TRANSFER_START_FAILED'), record.target.label + ' 没有启动（' + codeOf(error, 'TRANSFER_START_FAILED') + '），接力消息没有发送。');
    }
    if (started?.deduplicated === true || !['APP_STARTED', 'APP_STARTING'].includes(started?.code)) {
      throw new StepFailure('TRANSFER_START_UNKNOWN', record.target.label + ' 的启动结果未知，不会重复启动，接力消息没有发送。请在应用开关里核对。', { uncertain: true });
    }
    const deadline = this.now() + this.startWaitMs;
    let identity = null;
    for (;;) {
      if (!identity) {
        let observed = null;
        try { observed = await this.lifecycle.startedWindow(account, { requestId }); }
        catch (error) {
          if (error?.uncertain === true) throw new StepFailure(codeOf(error, 'TRANSFER_START_UNKNOWN'), record.target.label + ' 的启动结果未知，不会重复启动，接力消息没有发送。请在应用开关里核对。', { uncertain: true });
        }
        if (observed?.state === 'failed') throw new StepFailure(codeOf({ code: observed.errorCode }, 'TRANSFER_START_FAILED'), record.target.label + ' 的新窗口没有开成，接力消息没有发送。');
        if (observed?.state === 'unknown') throw new StepFailure(codeOf({ code: observed.errorCode }, 'TRANSFER_START_UNKNOWN'), record.target.label + ' 的启动结果未知，不会重复启动，接力消息没有发送。请在应用开关里核对。', { uncertain: true });
        if (observed?.state === 'running' && observed.window) identity = observed.window;
      }
      if (identity) {
        try { await this.windows.refresh({ force: true }); } catch { /* Tried again on the next round. */ }
        const profileId = this.windows.findWindow?.(account, identity) || null;
        const session = profileId ? this.getSession(profileId) : null;
        let info = null; try { info = session?.info() || null; } catch { info = null; }
        // Known as soon as the window is listed, so a transfer that stops here
        // can still point the user at exactly this window.
        if (profileId && record.target.profileId !== profileId) { record.target.profileId = profileId; await this.save(record).catch(() => {}); }
        if (info?.capabilities?.read === true && info.control?.mode === 'direct' && info.control.state === 'ready' && info.executionStatus === 'idle' && info.capabilities.write === true) {
          record.target.conversationId = typeof info.conversationId === 'string' && UUID.test(info.conversationId) ? info.conversationId.toLowerCase() : null;
          if (!record.target.conversationId || info.control.firstTranscriptPending !== true || hasUserPrompt(session)) {
            throw new StepFailure('TRANSFER_TARGET_NOT_EMPTY', '目标窗口已经有别的对话，接力消息没有发送。请打开目标窗口核对。');
          }
          const opened = this.windows.profile(profileId)?.projectPath;
          if (!samePath(opened, workdirOf(record))) {
            throw new StepFailure('TRANSFER_TARGET_PROJECT_MISMATCH', record.target.label + ' 的新窗口已经打开，但它没有进入选定的接手位置，接力消息没有发送。');
          }
          return { code: 'TARGET_WINDOW_READY' };
        }
      }
      if (this.now() >= deadline) {
        if (identity) throw new StepFailure('TRANSFER_TARGET_NOT_READY', record.target.label + ' 的新窗口已经打开，但没有在限定时间内就绪，接力消息没有发送。可以打开它查看，再手动发送接力消息。');
        throw new StepFailure('TRANSFER_START_UNKNOWN', record.target.label + ' 的新窗口没有在限定时间内出现，启动结果未确认，不会重复启动。请在应用开关里核对。', { uncertain: true });
      }
      await this.pause();
    }
  }

  // Offers one fixed request until the CLI accepts it or says something final.
  // A refusal in NOT_READY is raised before any key is written.
  async offer(action) {
    const deadline = this.now() + this.inputWaitMs;
    for (;;) {
      try { return await action(); }
      catch (error) {
        if (error?.uncertain === true || !NOT_READY.has(error?.code) || this.now() >= deadline) throw error;
      }
      await this.pause();
    }
  }

  checkSource(record, context) {
    let source;
    try { source = this.source(record.source.profileId); } catch { source = null; }
    if (!source || source.session !== context.source.session || source.conversationId !== record.source.conversationId || !samePath(source.projectPath, record.source.projectPath)) {
      throw new StepFailure('CONVERSATION_CHANGED', '原窗口的会话或项目已经变化，已中止转交，没有继续输入或关闭窗口。');
    }
    return source;
  }

  async targetSession(record) {
    const session = this.getSession(record.target.profileId);
    if (!session) throw new StepFailure('TRANSFER_TARGET_GONE', record.target.label + ' 的新窗口已经不在列表里，没有输入任何内容。');
    try { await session.pump?.(); } catch { /* The same control performs the native identity check. */ }
    const info = session.info();
    const project = info.project?.path || this.windows.profile(record.target.profileId)?.projectPath;
    if (typeof info.conversationId !== 'string' || info.conversationId.toLowerCase() !== record.target.conversationId || !samePath(project, workdirOf(record))) {
      throw new StepFailure('TRANSFER_TARGET_CHANGED', '目标窗口的会话或项目已经变化，没有输入接力消息。请打开目标窗口核对。');
    }
    if (hasUserPrompt(session) || info.control?.firstInputAwaitingLog === true) {
      throw new StepFailure('TRANSFER_TARGET_NOT_EMPTY', '目标窗口已经有别的输入，接力消息没有发送。请打开目标窗口核对。');
    }
    return session;
  }

  async applyEffort(record) {
    const level = record.effort.level;
    let result;
    try { result = await this.offer(async () => (await this.targetSession(record)).command({ command: 'effort', level, requestId: this.sub(record, 'effort') })); }
    catch (error) {
      throw error?.uncertain === true ?
        new StepFailure('TRANSFER_EFFORT_UNKNOWN', record.target.label + ' 的新窗口已经打开，但思考强度的设置结果未知，接力消息没有发送，也不会重发命令。请打开目标窗口核对，之后可以手动发送接力消息。', { uncertain: true }) :
        new StepFailure(codeOf(error, 'TRANSFER_EFFORT_FAILED'), record.target.label + ' 的新窗口已经打开，但没有能设置思考强度（没有输入任何内容），接力消息没有发送。可以打开目标窗口手动设置，再手动发送接力消息。');
    }
    if (result?.deduplicated === true && result.applied !== true) {
      throw new StepFailure('TRANSFER_EFFORT_UNKNOWN', record.target.label + ' 的思考强度设置结果未知，接力消息没有发送。请打开目标窗口核对。', { uncertain: true });
    }
    if (result?.applied === true && result.acknowledged === true && result.requestId === this.sub(record, 'effort')) {
      const applied = result.effort?.level;
      record.effort.applied = EFFORT_LEVELS.includes(applied) ? applied : level;
      if (result.effort?.limited === true) record.effort.note = 'EFFORT_LIMITED';
      return { code: result.effort?.limited === true ? 'EFFORT_LIMITED' : 'EFFORT_CHANGED' };
    }
    // The CLI refused this level and kept its own: the task is still handed over.
    if (result?.code === 'EFFORT_NOT_SUPPORTED' && result.acknowledged === true) {
      record.effort.note = 'EFFORT_NOT_SUPPORTED';
      return { code: 'EFFORT_NOT_SUPPORTED' };
    }
    throw new StepFailure('TRANSFER_EFFORT_UNKNOWN', '目标窗口的强度设置没有得到确认，接力消息没有发送。请打开目标窗口核对。', { uncertain: true });
  }

  async sendRelay(record) {
    const requestId = this.sub(record, 'send');
    let session;
    const unknown = () => new StepFailure('TRANSFER_SEND_UNKNOWN', '接力消息可能已经进入 ' + record.target.label + ' 的新窗口，结果未知，不会重发。请打开目标窗口核对。', { uncertain: true });
    let result;
    try { result = await this.offer(async () => { session = await this.targetSession(record); return session.send(record.message, requestId); }); }
    catch (error) {
      if (error?.uncertain === true) throw unknown();
      throw new StepFailure(codeOf(error, 'TRANSFER_SEND_FAILED'), record.target.label + ' 的新窗口已经打开，但接力消息没有发出去（没有输入任何内容）。可以打开目标窗口，手动发送接力消息。');
    }
    const settled = () => {
      const control = session.info().control, last = control?.lastAction;
      if (last?.requestId !== requestId) return null;
      return last.state === 'confirmed' ? true : last.state === 'unknown' ? false : null;
    };
    if (!result || result.requestId !== requestId || result.action !== 'send') throw unknown();
    if (result.acknowledged !== true) {
      const deadline = this.now() + this.confirmWaitMs;
      for (;;) {
        let verdict = null; try { verdict = settled(); } catch { verdict = null; }
        if (verdict === true) break;
        if (verdict === false || this.now() >= deadline) throw unknown();
        await this.pause();
        try { await session.pump?.(); } catch { /* Read again on the next round. */ }
      }
    }
    try {
      const identity = session.info().conversationId;
      if (typeof identity === 'string' && UUID.test(identity)) record.target.conversationId = identity.toLowerCase();
    } catch { /* The identity read when the window became ready is kept. */ }
    return { code: 'RELAY_CONFIRMED' };
  }

  async createCodex(record, context) {
    const codex = this.getCodex();
    if (!codex || typeof codex.create !== 'function') throw new StepFailure('TRANSFER_CODEX_UNAVAILABLE', 'Codex 已经不可用，没有新建对话，接力消息没有发送。');
    // Codex's own "no project" conversation, or a project already in its list.
    const projectless = record.target.workspace?.id === 'default';
    if (!projectless) {
      const project = codex.projects?.get(context.target.projectId);
      if (!project || !samePath(project.cwd, workdirOf(record))) throw new StepFailure('TRANSFER_TARGET_PROJECT_MISMATCH', 'Codex 的目标项目已经变化，没有新建对话，接力消息没有发送。');
    }
    let created;
    try {
      created = await codex.create({ requestId: this.sub(record, 'create'), prompt: record.message, title: conversationTitle(projectOf(record)),
        ...(projectless ? {} : { projectId: context.target.projectId }) });
    }
    catch (error) {
      throw error?.uncertain === true ?
        new StepFailure('TRANSFER_CODEX_CREATE_UNKNOWN', 'Codex 的新建结果未知，对话可能已经建好，不会重建。请到 Codex 对话列表核对。', { uncertain: true }) :
        new StepFailure(codeOf(error, 'TRANSFER_CODEX_CREATE_FAILED'), 'Codex 没有新建对话，接力消息没有发送：' + (error instanceof BridgeError ? error.message : '原因未知。'));
    }
    const threadId = typeof created?.threadId === 'string' && UUID.test(created.threadId) ? created.threadId.toLowerCase() : null;
    if (!threadId) throw new StepFailure('TRANSFER_CODEX_CREATE_UNKNOWN', 'Codex 的新建结果未知，对话可能已经建好，不会重建。请到 Codex 对话列表核对。', { uncertain: true });
    record.target.profileId = 'codex-' + threadId; record.target.conversationId = threadId;
    return { code: 'CODEX_CONVERSATION_CREATED' };
  }

  // ---- Views ----

  // The user has said they checked an outcome this transfer could not confirm.
  acknowledged(record) { return Number.isSafeInteger(record.acknowledgedAt); }
  // An input of this transfer may or may not have taken effect, and nobody has
  // checked it yet.
  uncertain(record) {
    return record.state === 'unknown' || record.state === 'interrupted' || record.error?.uncertain === true || record.steps.some(step => step.state === 'unknown');
  }
  unresolved(record) { return !this.acknowledged(record) && this.uncertain(record); }
  // A stopped transfer whose summary exists can be offered to another target
  // once its original window is gone.
  retryable(record) {
    return ['failed', 'unknown', 'interrupted'].includes(record.state) && !isRetiredClaudeProfileId(record.source.account) && !this.unresolved(record) &&
      Boolean(record.summary) && this.sourceGone(record);
  }

  // The user has looked at the original and the target after a transfer whose
  // outcome was unknown, and takes it from here. Nothing is sent, repeated or
  // changed in any window: only the user's decision is recorded. It releases
  // the original conversation for a new transfer the user starts explicitly.
  acknowledge(requestId) {
    const run = this.chain.then(() => this.acknowledgeOnce(requestId));
    this.chain = run.catch(() => {});
    return run;
  }
  async acknowledgeOnce(requestId) {
    if (this.closed) throw fail('TRANSFER_UNAVAILABLE', '工作台正在关闭，没有解除。', 503);
    await this.initialize();
    if (this.storageError) throw fail('TRANSFER_STORAGE_UNAVAILABLE', '转交记录目录不可用，没有解除。', 503);
    if (typeof requestId !== 'string' || !REQUEST.test(requestId)) throw fail('INVALID_REQUEST_ID', '需要有效的请求编号。', 400);
    const record = await this.load(requestId);
    if (!record) throw fail('TRANSFER_NOT_FOUND', '没有找到这次转交。', 404);
    if (isRetiredClaudeProfileId(record.source.account)) throw fail('TRANSFER_SOURCE_RETIRED', '来源入口已退役；保留旧转交记录，不再处理。', 403);
    if (record.state === 'running') throw fail('TRANSFER_ACKNOWLEDGE_UNAVAILABLE', '这次转交还在进行，不能解除。');
    // Its outcome is set but this process may still be saving it: let that
    // final save finish first, so it cannot overwrite the acknowledgement.
    if (this.active === requestId) await this.running?.catch(() => {});
    if (this.closed) throw fail('TRANSFER_UNAVAILABLE', '工作台正在关闭，没有解除。', 503);
    if (this.acknowledged(record)) return { ...this.view(record), deduplicated: true };
    if (!this.uncertain(record)) throw fail('TRANSFER_ACKNOWLEDGE_UNAVAILABLE', '这次转交没有待核对的结果，不需要解除。');
    record.acknowledgedAt = this.now();
    try { await this.save(record); }
    catch { delete record.acknowledgedAt; throw fail('TRANSFER_STORAGE_UNAVAILABLE', '核对结果没有保存成功，没有解除。', 503); }
    return this.view(record);
  }

  view(record) {
    let error = null;
    if (record.error) {
      const { detail, ...rest } = record.error;
      // Older records only hold the message written when they stopped.
      error = { ...rest, message: typeof detail === 'string' ? detail + this.remedy(record) : record.error.message };
    }
    return { requestId: record.requestId, state: record.state, step: record.step, createdAt: record.createdAt, updatedAt: record.updatedAt,
      ...(record.completedAt ? { completedAt: record.completedAt } : {}), ...(record.retryOf ? { retryOf: record.retryOf } : {}), keepSource: record.keepSource === true,
      ...(this.acknowledged(record) ? { acknowledgedAt: record.acknowledgedAt } : {}),
      canAcknowledge: record.state !== 'running' && !isRetiredClaudeProfileId(record.source.account) && this.unresolved(record),
      source: { profileId: record.source.profileId, kind: record.source.kind, account: record.source.account, label: record.source.label,
        conversationId: record.source.conversationId, projectName: projectName(record.source.projectPath), projectPath: record.source.projectPath,
        window: record.source.window, closed: record.source.closed === true },
      project: { path: projectOf(record), name: projectName(projectOf(record)) },
      target: { ...record.target, ...(record.target.workspace ? { workspace: { ...record.target.workspace } } : {}) },
      effort: { ...record.effort },
      steps: record.steps.map(item => ({ id: item.id, label: STEP_LABELS[item.id], state: item.state, code: item.code || null })),
      summary: record.summary ? { path: record.summary.path, name: record.summary.name, bytes: record.summary.bytes, truncated: record.summary.truncated === true } : null,
      message: record.message || null, error, canRetry: this.retryable(record) };
  }

  async status(requestId) {
    await this.initialize();
    if (typeof requestId !== 'string' || !REQUEST.test(requestId)) throw fail('INVALID_REQUEST_ID', '需要有效的请求编号。', 400);
    const record = await this.load(requestId);
    if (!record) throw fail('TRANSFER_NOT_FOUND', '没有找到这次转交。', 404);
    return this.view(record);
  }

  async retryOptions(requestId) {
    const view = await this.status(requestId), record = await this.read(requestId);
    if (!view.canRetry) throw fail('TRANSFER_RETRY_UNAVAILABLE', view.state === 'running' ? '这次转交还在进行。' : view.state === 'completed' ? '这次转交已经完成，不需要重试。' :
      view.canAcknowledge ? '这次转交的结果还没有核对，请先核对并在这条记录里解除。' :
      !view.summary ? '这次转交没有写出摘要，请在原对话里重新转交。' : '原对话还在，请直接在原对话里重新转交。');
    if (!await verifySummary(record.summary)) throw fail('TRANSFER_SUMMARY_MISSING', '摘要文件已经不在或被改动，不能沿用。');
    const detected = await this.keptDetection(record.source.detectedPath);
    const targets = await this.targets({ sourceAccount: record.source.account, projectPath: record.source.projectPath, detected });
    const reservation = await this.blockingTransfer(record.source);
    const level = EFFORT_LEVELS.includes(record.source.effortLevel) ? record.source.effortLevel : null;
    return { retryOf: requestId, source: { ...view.source, effortLevel: level, canClose: false, detected }, targets: this.publicTargets(targets), effortLevels: [...EFFORT_LEVELS],
      defaults: { effort: level ? 'inherit' : 'none', keepSource: false }, note: record.note || '', active: this.active, ...(reservation || {}) };
  }

  // The latest transfer, so a reconnecting phone can show where it stands.
  activity() {
    const record = this.latest ? this.records.get(this.latest) : null;
    return record ? { requestId: record.requestId, state: record.state, updatedAt: record.updatedAt } : null;
  }

  // Marks a conversation that a transfer created, by its own identity.
  origin(profile) {
    const conversationId = typeof profile?.conversationId === 'string' ? profile.conversationId.toLowerCase() : null;
    if (!conversationId || typeof profile.id !== 'string') return null;
    const targetId = profile.id.startsWith('codex-') ? 'codex' : accountProfileId(profile.id);
    const found = targetId ? this.completed.findLast(item => item.targetId === targetId && item.conversationId === conversationId) : null;
    return found ? { requestId: found.requestId, from: found.sourceLabel, projectName: found.projectName, at: found.completedAt } : null;
  }

  async close() {
    this.closed = true;
    await this.chain.catch(() => {});
    await this.running?.catch(() => {});
  }
}

module.exports = { TransferManager, StepFailure, STEP_LABELS, TARGETS };
