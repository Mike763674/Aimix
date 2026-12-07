'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const os = require('node:os');
const { runHelper, parseOutput } = require('./native-runner.cjs');
const { BridgeError } = require('./errors.cjs');
const { readPrivateJsonSnapshot, assertPrivateDirectory } = require('./private-config.cjs');
const { withConsoleLock } = require('./console-attach-lock.cjs');
const { acquireFileLock } = require('./file-lock.cjs');
const { bindingStore } = require('./binding-store.cjs');
const { startupProjectMode, selection: projectSelection, prepareSelection, listDesktopFolders } = require('./claude-start-project.cjs');
const { resolveInstalledCodex, isRegisteredCodexUpgrade, createCodexInstallationCache } = require('./codex-installation.cjs');
const { ACTIVE_CLAUDE_ACCOUNTS, isIndependentClaudeAccount, claudePathForbiddenFor, retiredForWorkspace, isInstalledWorkspace, matchesClaudeInstallation } = require('./claude-profile.cjs');

const IDS = new Set([...ACTIVE_CLAUDE_ACCOUNTS, 'codex-desktop']);
// Each Claude CLI window is a separate console and session, so an account may
// run several. The desktop app remains a single instance.
const MULTI = new Set(ACTIVE_CLAUDE_ACCOUNTS);
const START_SETTLE_MS = 120000;
const sameProcess = (left, right) => left?.pid === right?.pid && left?.createdAt === right?.createdAt;
const FIELDS =['id', 'label', 'shortcut', 'shortcutSha256', 'executable', 'pythonPath', 'launcherExecutable', 'launchScript', 'launchScriptSha256', 'defaultProject'];
// A launch script that takes its project as a parameter instead of asking with
// Read-Host. Only this exact parameter name is ever appended.
const OPTIONAL_FIELDS = ['projectArgument'];
const PROJECT_ARGUMENTS = new Set(['-ProjectPath']);
const identityFields = ['pid', 'exe', 'createdAt'];
const hash = text => crypto.createHash('sha256').update(text).digest('hex');
const fail = (code, message, status = 409, uncertain = false) => Object.assign(new BridgeError(code, message, status), { uncertain });
const same = (left, right) => path.resolve(left).toLowerCase() === path.resolve(right).toLowerCase();
const plain = value => value && typeof value === 'object' && !Array.isArray(value);
// Processes a close left running, kept for the record only: a PID and file
// name, never a path or command line, and nothing ever acts on them.
const lingeringProcesses = value => Array.isArray(value) && value.length > 0 && value.length <= 16 &&
  value.every(item => plain(item) && Number.isSafeInteger(item.pid) && item.pid > 0 && typeof item.name === 'string' && /^[^\\/:*?"<>|\u0000-\u001f]{1,80}$/.test(item.name))
  ? value.map(item => ({ pid: item.pid, name: item.name })) : null;
const watchedProcesses = value => Array.isArray(value) && value.length <= 256 && new Set(value.map(item => item?.pid)).size === value.length &&
  value.every(item => plain(item) && Number.isSafeInteger(item.pid) && item.pid > 0 && item.pid < 0xffffffff &&
    (item.createdAt === null || (typeof item.createdAt === 'string' && /^[1-9]\d{0,19}$/.test(item.createdAt))))
  ? value.map(item => ({ pid: item.pid, createdAt: item.createdAt })) : null;
const canonical = value => path.win32.normalize(value).toLowerCase();
const requestId = value => { if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{8,80}$/.test(value)) throw fail('INVALID_REQUEST_ID', '需要明确的操作编号。', 400); return value; };

function absolute(value) {
  if (typeof value !== 'string' || !path.isAbsolute(value) || /^[\\/]{2}/.test(value) || /[\u0000-\u001f\u007f]/.test(value) ||
      value.split(/[\\/]/).some(segment => segment === '..') || (process.platform === 'win32' && !/^[a-z]:[\\/]/i.test(value))) throw fail('INVALID_LIFECYCLE_PATH', '应用配置必须使用明确本机路径。', 400);
  return path.resolve(value);
}

function validateSources(value) {
  if (!plain(value) || Object.keys(value).some(key => !['version', 'sources', 'excludedClients'].includes(key)) || value.version !== 1 ||
      !Array.isArray(value.sources) || value.sources.length > IDS.size || new Set(value.sources.map(source => source?.id)).size !== value.sources.length ||
      (value.excludedClients !== undefined && JSON.stringify(value.excludedClients) !== '["claude-desktop"]')) throw fail('INVALID_LIFECYCLE_CONFIG', '应用开关配置无效。', 400);
  const validated = value.sources.map(source => {
    if (!plain(source) || Object.keys(source).some(key => !FIELDS.includes(key) && !OPTIONAL_FIELDS.includes(key)) || FIELDS.some(key => !Object.hasOwn(source, key)) || !IDS.has(source.id) ||
        (Object.hasOwn(source, 'projectArgument') && (!MULTI.has(source.id) || !PROJECT_ARGUMENTS.has(source.projectArgument))) ||
        typeof source.label !== 'string' || !source.label.trim() || source.label.length > 80 ||
        !/^[a-f0-9]{64}$/i.test(source.shortcutSha256 || '') || !/^[a-f0-9]{64}$/i.test(source.launchScriptSha256 || '')) throw fail('INVALID_LIFECYCLE_SOURCE', '需要已登记的 Claude 或 Codex 快捷方式。', 400);
    const normalized = { ...source };
    for (const field of ['shortcut', 'executable', 'pythonPath', 'launcherExecutable', 'launchScript']) normalized[field] = absolute(source[field]);
    normalized.defaultProject = source.defaultProject === null ? null : absolute(source.defaultProject);
    if (path.extname(normalized.shortcut).toLowerCase() !== '.lnk' || path.extname(normalized.launchScript).toLowerCase() !== '.ps1' ||
        !/^(?:pwsh|powershell)\.exe$/i.test(path.basename(normalized.launcherExecutable)) ||
        !/^python(?:3(?:\.\d+)?)?\.exe$/i.test(path.basename(normalized.pythonPath))) throw fail('INVALID_LIFECYCLE_SOURCE', '只允许现有桌面快捷方式和既有解释器。', 400);
    if (source.id === 'codex-desktop') {
      if (!/^ChatGPT\.exe$/i.test(path.basename(normalized.executable)) || !/OpenAI\.Codex_/i.test(normalized.executable) || normalized.defaultProject !== null) throw fail('INVALID_LIFECYCLE_SOURCE', 'Codex 必须是明确安装的原桌面程序。', 400);
    } else if (!/^claude\.exe$/i.test(path.basename(normalized.executable)) || !normalized.defaultProject ||
        ['executable', 'launchScript', 'defaultProject'].some(key => claudePathForbiddenFor(source.id, normalized[key]))) throw fail('INVALID_LIFECYCLE_SOURCE', 'Claude 入口与原 CLI 不匹配。', 400);
    if (isIndependentClaudeAccount(source.id)) {
      const root = path.dirname(normalized.launchScript);
      if (!matchesClaudeInstallation(source.id, normalized.executable) ||
          path.basename(normalized.launchScript).toLowerCase() !== 'start-claudecode.ps1' ||
          !same(normalized.executable, path.join(root, 'bin', 'claude.exe')) || !same(normalized.defaultProject, path.join(root, 'projects'))) {
        throw fail('INVALID_LIFECYCLE_SOURCE', '专线的启动脚本、CLI 与默认项目须属于对应账号的独立安装。', 400);
      }
    }
    return Object.freeze(normalized);
  });
  for (const key of ['shortcut', 'executable']) if (new Set(validated.map(source => canonical(source[key]))).size !== validated.length) throw fail('LIFECYCLE_SOURCE_CONFLICT', '不同应用不能共用快捷方式或程序身份。', 400);
  return validated;
}

async function loadLifecycleSources(projectRoot, retirePal = isInstalledWorkspace(projectRoot)) {
  const snapshot = await readPrivateJsonSnapshot(projectRoot, 'lifecycle-sources.json', { optional: true });
  if (!snapshot) return [];
  const value = snapshot.value;
  return validateSources({ ...value, ...(Array.isArray(value?.sources) ? { sources: value.sources.filter(source => !retiredForWorkspace(source?.id, retirePal)) } : {}) });
}

async function fileHash(file, extension) {
  const resolved = absolute(file), stat = await fs.lstat(resolved, { bigint: true });
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1n || stat.size > 4n * 1024n * 1024n || !same(await fs.realpath(resolved), resolved) ||
      (extension && path.extname(resolved).toLowerCase() !== extension)) throw fail('LIFECYCLE_FILE_UNSAFE', '快捷方式或脚本不是预期普通文件。');
  const handle = await fs.open(resolved, 'r');
  try {
    const opened = await handle.stat({ bigint: true });
    if (opened.ino !== stat.ino || opened.dev !== stat.dev) throw fail('LIFECYCLE_FILE_CHANGED', '快捷方式在读取期间变化。');
    const bytes = await handle.readFile(); const after = await handle.stat({ bigint: true });
    if (opened.size !== after.size || opened.mtimeNs !== after.mtimeNs) throw fail('LIFECYCLE_FILE_CHANGED', '快捷方式在读取期间变化。');
    return hash(bytes);
  } finally { await handle.close(); }
}

async function checkLaunchFile(file, extension, expectedHash) {
  let digest;
  try { digest = await fileHash(file, extension); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    if (extension === '.lnk') throw fail('LIFECYCLE_SHORTCUT_MISSING', '已绑定的桌面快捷方式不存在。请在电脑上重新绑定当前使用的桌面快捷方式。');
    throw fail('LIFECYCLE_SCRIPT_MISSING', '已绑定的启动脚本不存在。请在电脑上核对脚本位置，再重新绑定可用的桌面快捷方式。');
  }
  if (digest !== expectedHash.toLowerCase()) throw fail('LIFECYCLE_FILE_CHANGED', '原桌面快捷方式或启动脚本已变化，需重新核对。');
}

async function checkSource(source) {
  await checkLaunchFile(source.shortcut, '.lnk', source.shortcutSha256);
  await checkLaunchFile(source.launchScript, '.ps1', source.launchScriptSha256);
  for (const file of [source.executable, source.pythonPath, source.launcherExecutable]) {
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.isSymbolicLink() || !same(await fs.realpath(file), file)) throw fail('LIFECYCLE_EXECUTABLE_CHANGED', '原程序身份不可核对。');
  }
  if (source.defaultProject) {
    const stat = await fs.lstat(source.defaultProject);
    if (!stat.isDirectory() || stat.isSymbolicLink() || !same(await fs.realpath(source.defaultProject), source.defaultProject)) throw fail('LIFECYCLE_PROJECT_CHANGED', '原启动脚本默认目录不可核对。');
  }
}

// The helper may attach to the launcher's or the target window's console (the
// launch prompt, project trust, closing a window); it holds the same console
// lock as the console helper so discovery and input never overlap with it.
function lifecycleConsolePids(request) {
  const pids = [request?.target?.pid, request?.launcher?.pid];
  for (const list of [request?.approvedConsolePids, request?.consolePids]) if (Array.isArray(list)) pids.push(...list);
  return pids;
}
function callNative(request, options = {}) {
  return withConsoleLock(lifecycleConsolePids(request), () => callNativeHelper(request, options));
}
function callNativeHelper(request, { pythonPath, spawnProcess, timeoutMs = 12000 } = {}) {
  const uncertain = request.operation !== 'status';
  // The helper keeps the bridge's working directory, which the applications
  // it starts have always inherited.
  return runHelper({ pythonPath, script: path.join(__dirname, 'native/lifecycle_bridge.py'), input: request, timeoutMs,
    maxOutput: 262144, cwd: process.cwd(), spawnProcess }).then(run => {
    if (!run.ok) {
      if (run.reason === 'spawn' || run.reason === 'start') throw fail('LIFECYCLE_HELPER_UNAVAILABLE', '应用状态助手不可用。');
      if (run.reason === 'output') throw fail('LIFECYCLE_PROTOCOL', '应用助手数据超过上限。', 502, uncertain);
      if (run.reason === 'pipe') throw fail('LIFECYCLE_OUTCOME_UNKNOWN', '应用助手通道中断。', 503, uncertain);
      throw fail('LIFECYCLE_OUTCOME_UNKNOWN', '应用开关结果未确认，不会自动重试。', 503, uncertain);
    }
    const result = parseOutput(run);
    if (result === undefined) throw fail('LIFECYCLE_PROTOCOL', '应用助手响应无效。', 502, uncertain);
    if (run.exitCode !== 0 || result?.ok !== true) {
      const failure = fail(/^[A-Z0-9_]{1,80}$/.test(result?.code) ? result.code : 'LIFECYCLE_NATIVE_FAILED', '应用开关操作未完成，请核对状态。', 409, result?.uncertain === true);
      const lingering = lingeringProcesses(result?.lingering);
      if (lingering) failure.lingering = lingering;
      if (result?.closeWatch !== undefined) {
        const watch = watchedProcesses(result.closeWatch);
        if (watch) failure.closeWatch = watch;
        else failure.closeWatchIncomplete = true;
      }
      if (result?.closeWatchIncomplete === true) failure.closeWatchIncomplete = true;
      if (typeof result?.terminationAttempted === 'boolean') failure.terminationAttempted = result.terminationAttempted;
      throw failure;
    }
    return result;
  });
}

function processIdentity(value) {
  if (!plain(value) || Object.keys(value).some(key => !identityFields.includes(key)) || !Number.isSafeInteger(value.pid) || value.pid < 1 ||
      typeof value.createdAt !== 'string' || !/^[1-9]\d{0,19}$/.test(value.createdAt)) throw fail('LIFECYCLE_IDENTITY_INVALID', '应用身份响应无效。');
  return { pid: value.pid, exe: absolute(value.exe), createdAt: value.createdAt };
}

class AppLifecycleManager {
  constructor({ projectRoot, sources = [], invokeNative, now = Date.now, verifySource = checkSource, resolveInstallation = resolveInstalledCodex, preservePids = [process.pid], launchWindowStyle = 'Normal', desktopPath = path.join(os.homedir(), 'Desktop'), prepareProject = prepareSelection } = {}) {
    this.projectRoot = path.resolve(projectRoot || path.join(__dirname, '..'));
    const activeSources = isInstalledWorkspace(projectRoot) ? sources.filter(source => !retiredForWorkspace(source?.id, true)) : sources;
    this.sources = new Map(validateSources({ version: 1, sources: activeSources }).map(source => [source.id, source]));
    this.invoke = invokeNative || ((request, source) => callNative(request, { pythonPath: source.pythonPath }));
    this.now = now; this.verifySource = verifySource; this.preservePids = preservePids; this.chains = new Map(); this.states = new Map();
    this.resolveInstallation = resolveInstallation;
    this.installations = createCodexInstallationCache({ resolve: resolveInstallation, now });
    this.absentVersions = new Set();
    if (!['Normal', 'Hidden'].includes(launchWindowStyle)) throw fail('INVALID_WINDOW_STYLE', '启动窗口模式无效。', 400);
    // Test-only dependency injection. HTTP and saved account configuration
    // cannot request hidden production windows.
    this.launchWindowStyle = launchWindowStyle;
    this.desktopPath = absolute(desktopPath); this.prepareProject = prepareProject;
  }
  source(id) { const source = this.sources.get(id); if (!source) throw fail('APP_NOT_CONFIGURED', '此应用未配置原桌面快捷方式。', 404); return source; }
  async resolvedSource(id, { allowCachedInstallation = false } = {}) {
    const source = this.source(id);
    if (id !== 'codex-desktop') return { source };
    const { installation, cached } = await this.installations.lookup(source.executable, { fresh: !allowCachedInstallation });
    // A null resolver is useful only for isolated fixtures. The production
    // resolver either verifies registered metadata or rejects the operation.
    if (!installation) return { source };
    if (!isRegisteredCodexUpgrade(source.executable, installation.executable, installation)) throw fail('CODEX_INSTALLATION_IDENTITY_INVALID', 'Codex 安装包身份与原入口不一致。');
    const state = await this.state(id);
    const desktop = await readPrivateJsonSnapshot(this.projectRoot, 'codex-desktop.json', { optional: true });
    const known = new Set([source.executable, state.observedExecutable,
      ...(desktop?.value.enabled === true ? [desktop.value.binding?.executable] : []),
      ...(Array.isArray(state.closeTargets) ? state.closeTargets.map(target => target?.exe) : [])].filter(value => value !== undefined));
    // A read that reuses the cached registration may also reuse the native
    // proof, taken under that same registration, that an older version had no
    // process left. Fresh lookups, explicit operations and every invalidation
    // start over; a cached read still defers each absent result to a fresh one.
    const reuseProof = allowCachedInstallation && cached === true;
    if (!reuseProof) this.absentVersions.clear();
    for (const executable of known) {
      if (!isRegisteredCodexUpgrade(executable, installation.executable, installation)) throw fail('CODEX_INSTALLATION_IDENTITY_INVALID', 'Codex 安装包身份与上次已核对的应用不一致。');
      if (same(executable, installation.executable)) continue;
      const proof = path.resolve(executable).toLowerCase() + '\n' + path.resolve(installation.executable).toLowerCase();
      if (reuseProof && this.absentVersions.has(proof)) continue;
      const previous = await this.invoke({ operation: 'status', executable }, source);
      if (!Array.isArray(previous.roots) || previous.roots.length > 100 || previous.roots.map(processIdentity).some(root => !same(root.exe, executable))) throw fail('LIFECYCLE_PROTOCOL', '原版本应用进程列表无效。');
      // A Store registration can change before the old GUI exits. Absence in
      // the new path is never evidence that the original process has stopped.
      if (previous.roots.length) throw fail('CODEX_UPGRADE_RESTART_PENDING', 'Codex 已更新安装包，但旧版本仍在运行，请先从电脑正常退出旧窗口。');
      this.absentVersions.add(proof);
    }
    return { source: { ...source, executable: installation.executable }, installation, installationCached: cached };
  }
  lock(id, task) {
    const run = (this.chains.get(id) || Promise.resolve()).then(async () => {
      const release = await this.acquire(id);
      // Another bridge instance may have completed or reserved an operation.
      // Always read its durable state after taking the cross-process lock.
      this.states.delete(id);
      try { return await task(); } finally { await release(); }
    });
    this.chains.set(id, run.catch(() => {})); return run;
  }
  // The cross-process lock of one application. A lock left by a bridge that
  // stopped mid-operation (its PID gone, a reused PID that no longer refreshes
  // the lock, or a lock never completed) is recovered; see file-lock.cjs.
  async acquire(id) {
    this.source(id);
    const directory = await this.directory(), file = path.join(directory, id + '.lock');
    const lock = await acquireFileLock(file, { deadlineMs: 2500,
      busy: () => fail('LIFECYCLE_BUSY', '另一应用开关操作仍在执行，请稍后核对状态。'),
      unsafe: () => fail('LIFECYCLE_LOCK_UNSAFE', '应用开关事务锁无法安全核对。'),
      changed: () => fail('LIFECYCLE_LOCK_CHANGED', '不会删除已被替换的应用事务锁。') });
    return () => lock.release();
  }
  async directory() {
    const root = await assertPrivateDirectory(this.projectRoot);
    await fs.mkdir(path.join(root, 'lifecycle-operations'), { recursive: true });
    return assertPrivateDirectory(this.projectRoot, 'lifecycle-operations');
  }
  async state(id) {
    if (this.states.has(id)) return this.states.get(id);
    await this.directory();
    const saved = await readPrivateJsonSnapshot(this.projectRoot, `lifecycle-operations/${id}.json`, { optional: true });
    const state = saved?.value || { version: 1, id, action: null, requestId: null, state: 'idle', launcher: null, promptAttempted: false };
    if (!plain(state) || state.version !== 1 || state.id !== id || !['idle', 'starting', 'running', 'closed', 'unknown', 'failed'].includes(state.state)) throw fail('LIFECYCLE_STATE_INVALID', '应用开关记录无法核对。');
    if (state.launcher) state.launcher = processIdentity(state.launcher);
    if (state.closeWatch !== undefined && !watchedProcesses(state.closeWatch)) throw fail('LIFECYCLE_STATE_INVALID', '遗留进程身份记录无法核对。');
    this.states.set(id, state); return state;
  }
  async save(id, state) {
    const directory = await this.directory();
    await bindingStore.replaceJson(this.projectRoot, path.join(directory, id + '.json'), state);
    this.states.set(id, state);
  }
  baseRequest(source, state, operation) {
    const watch = operation === 'status' ? this.closeWatch(state) : [];
    const checkPrompt = !isIndependentClaudeAccount(source.id) || operation !== 'status';
    return { operation, executable: source.executable, ...(state.launcher ? { launcher: state.launcher } : {}), ...(source.defaultProject && checkPrompt ? { defaultProject: source.defaultProject } : {}),
      ...(state.projectPath ? { projectPath: state.projectPath } : {}), ...(watch.length ? { closeWatch: watch } : {}) };
  }
  closeWatch(state) {
    if (state?.action !== 'close' || state.state !== 'unknown') return [];
    if (state.closeWatch !== undefined) return watchedProcesses(state.closeWatch) || [];
    // Old releases saved only diagnostic PIDs. A reused legacy PID cannot be
    // called exited until that PID is absent; it is never a termination target.
    return (lingeringProcesses(state.lingering) || []).map(item => ({ pid: item.pid, createdAt: null }));
  }
  // The instance a start created: for Claude, only a CLI descended from that
  // start's own launcher; never another window of the account or a newest PID.
  own(source, result) { return MULTI.has(source.id) ? result.launched || [] : result.roots; }
  windowTrees(source, state, observed) {
    const roots = observed?.roots || [];
    if (!MULTI.has(source.id)) return roots.length;
    const launched = observed?.launched || [];
    return roots.filter(root => !launched.some(value => sameProcess(value, root))).length + (state?.launcher && observed?.launcherAlive ? 1 : 0);
  }
  async inspect(source, state, assist = true, { deferAbsent = false } = {}) {
    await this.verifySource(source);
    let result = await this.invoke(this.baseRequest(source, state, 'status'), source);
    if (!Array.isArray(result.roots) || result.roots.length > 100) throw fail('LIFECYCLE_PROTOCOL', '应用进程列表无效。');
    result.roots = result.roots.map(processIdentity);
    if (result.roots.some(root => !same(root.exe, source.executable))) throw fail('LIFECYCLE_IDENTITY_INVALID', '应用响应来自不同程序。');
    const watch = this.closeWatch(state);
    if (watch.length && (!watchedProcesses(result.closeWatchRemaining) || result.closeWatchRemaining.some(item =>
        !watch.some(expected => expected.pid === item.pid && expected.createdAt === item.createdAt)))) throw fail('LIFECYCLE_PROTOCOL', '遗留进程核对响应无效。');
    if (result.launched !== undefined) {
      if (!Array.isArray(result.launched) || result.launched.length > result.roots.length) throw fail('LIFECYCLE_PROTOCOL', '启动实例列表无效。');
      result.launched = result.launched.map(processIdentity);
      if (result.launched.some(value => !result.roots.some(root => sameProcess(root, value)))) throw fail('LIFECYCLE_PROTOCOL', '启动实例不在应用进程列表中。');
    }
    // An empty result for a cached Store path might mean an upgrade, not an
    // exited desktop. Refresh registration before settling any durable state.
    if (deferAbsent && !result.roots.length) return null;
    const own = this.own(source, result);
    if (assist && !isIndependentClaudeAccount(source.id) && state.state === 'starting' && own.length === 0 && result.defaultPrompt === true && state.launcher && !state.promptAttempted) {
      state.promptAttempted = true; await this.save(source.id, state);
      try {
        await this.invoke(this.baseRequest(source, state, state.projectPath && !same(state.projectPath, source.defaultProject) ? 'select-project' : 'accept-default'), source);
      } catch (failure) { state.state = 'unknown'; state.errorCode = failure.code; await this.save(source.id, state); throw failure; }
    }
    if (own.length === 1 && state.state === 'starting') {
      if (assist && state.trustSelectedProject === true && !state.trustAttempted) {
        const target = own[0];
        const trust = await this.invoke({ ...this.baseRequest(source, state, 'project-trust'), target, apply: false }, source);
        if (trust.trustPrompt === true) {
          state.trustAttempted = true; await this.save(source.id, state);
          try {
            const accepted = await this.invoke({ ...this.baseRequest(source, state, 'project-trust'), target, apply: true }, source);
            if (accepted.code !== 'PROJECT_TRUST_CONFIRMED' || accepted.editorReady !== true) throw fail('PROJECT_TRUST_OUTCOME_UNKNOWN', '所选项目信任结果未确认。', 409, true);
            state.trustState = 'confirmed'; await this.save(source.id, state);
          } catch (failure) { state.state = 'unknown'; state.trustState = 'unknown'; state.errorCode = failure.code; await this.save(source.id, state); throw failure; }
        } else if (trust.editorReady === true) state.trustState = 'not-required';
        else return result;
      }
      state.state = 'running'; await this.save(source.id, state);
    }
    if (state.state === 'starting' && own.length === 0 && state.launcher && result.launcherAlive === false) { state.state = 'failed'; state.errorCode = 'LAUNCHER_EXITED'; await this.save(source.id, state); }
    if (source.id === 'codex-desktop' && state.observedExecutable !== source.executable) {
      // Retain the last verified version even before a pipe can be rebound.
      // A later update must not hide that still-running GUI after a restart.
      state.observedExecutable = source.executable; await this.save(source.id, state);
    }
    await this.settle(source, state, result, own);
    return result;
  }
  // An uncertain result is settled only by conclusive evidence, so a refresh
  // can clear it without replaying anything. A Claude start that made no
  // window and cannot progress stops blocking the next explicit start.
  async settle(source, state, result, own) {
    const launcherAlive = Boolean(state.launcher && result.launcherAlive);
    let next = null;
    if (state.state === 'unknown' && state.action === 'close') {
      const targets = Array.isArray(state.closeTargets) ? state.closeTargets : null;
      const remaining = targets ? targets.some(target => result.roots.some(root => sameProcess(root, target))) : result.roots.length > 0;
      const watchedAlive = this.closeWatch(state).length > 0 && result.closeWatchRemaining?.length !== 0;
      if (!remaining && !launcherAlive && !watchedAlive && !state.closeWatchIncomplete) next = { state: 'closed', launcher: null };
    } else if (state.state === 'unknown' && state.action === 'start') {
      if (own.length === 1 && (MULTI.has(source.id) || result.roots.length === 1)) next = { state: 'running' };
      else if (own.length === 0 && state.launcher && result.launcherAlive === false) next = { state: 'failed', errorCode: 'LAUNCHER_EXITED' };
    }
    if (!next && MULTI.has(source.id) && state.action === 'start' && ['starting', 'unknown'].includes(state.state) && own.length === 0 &&
        !(!isIndependentClaudeAccount(source.id) && launcherAlive && result.defaultPrompt === true && !state.promptAttempted) &&
        Number.isFinite(state.startedAt) && this.now() - state.startedAt >= START_SETTLE_MS) next = { state: 'failed', errorCode: 'START_UNCONFIRMED' };
    // A single-window application whose launcher exited before its identity
    // could be read (a packaged app's shell does) has no launcher to watch.
    // If no window of it appeared within the settle time, the start failed
    // and the next explicit start is allowed again.
    if (!next && !MULTI.has(source.id) && state.action === 'start' && state.state === 'starting' && own.length === 0 &&
        result.roots.length === 0 && !launcherAlive && Number.isFinite(state.startedAt) && this.now() - state.startedAt >= START_SETTLE_MS) {
      next = { state: 'failed', errorCode: 'START_UNCONFIRMED' };
    }
    if (!next) return;
    Object.assign(state, { errorCode: null }, next); delete state.lingering; delete state.closeWatch; delete state.closeWatchIncomplete;
    await this.save(source.id, state);
  }
  public(source, state, observed, failure) {
    const roots = observed?.roots || [];
    const multi = MULTI.has(source.id);
    const pending = state?.state === 'starting';
    const uncertain = state?.state === 'unknown';
    const residualClose = uncertain && state?.action === 'close' && (this.closeWatch(state).length > 0 || state.closeWatchIncomplete);
    const status = failure ? 'error' : roots.length > 1 && !multi ? 'ambiguous' : uncertain ? 'unknown' : pending ? 'starting' : roots.length ? 'running' : 'stopped';
    // Account-wide show/close act on exactly one window tree; with several
    // Claude windows, each one is operated from its own conversation instead.
    const trees = this.windowTrees(source, state, observed);
    return { id: source.id, label: source.id === 'claude-spare' ? 'Claude 备用号' : source.label, state: status, canStart: !failure && (status === 'stopped' || (multi && status === 'running')),
      canClose: !failure && !residualClose && (multi ? trees === 1 || (uncertain && trees === 0) : roots.length < 2 && (roots.length === 1 || Boolean(state?.launcher && observed?.launcherAlive) || uncertain)),
      canShow: !failure && (multi ? trees === 1 : roots.length < 2 && (roots.length === 1 || Boolean(state?.launcher && observed?.launcherAlive))),
      shortcutName: path.basename(source.shortcut), ...(multi ? { windows: roots.length } : {}),
      ...(state?.projectPath ? { projectPath: state.projectPath, trustState: state.trustState || null } : {}),
      ...(failure || state?.errorCode ? { errorCode: failure?.code || state.errorCode } : {}),
      ...(!failure && uncertain && lingeringProcesses(state.lingering) ? { lingering: lingeringProcesses(state.lingering) } : {}) };
  }
  async status() {
    // Each application has its own lock, state file and process tree, so the
    // read-only checks overlap. Results keep the configured order.
    const applications = await Promise.all([...this.sources.values()].map(source => this.lock(source.id, async () => {
      let state; try { state = await this.state(source.id); const { source: resolved, observed } = await this.inspectForRead(source.id, state); return this.public(resolved, state, observed); }
      catch (failure) { return this.public(source, state, null, failure); }
    })));
    return { applications, excludedClients: ['claude-desktop'] };
  }
  async shutdown() { await Promise.allSettled([...this.chains.values()]); }
  forgetInstallation(id) { this.installations.invalidate(this.source(id).executable); this.absentVersions.clear(); }
  async inspectForRead(id, state, assist = true) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const resolved = await this.resolvedSource(id, { allowCachedInstallation: attempt === 0 });
        const observed = await this.inspect(resolved.source, state, assist, { deferAbsent: resolved.installationCached === true });
        if (observed) return { ...resolved, observed };
        this.forgetInstallation(id);
      } catch (failure) {
        if (id !== 'codex-desktop') throw failure;
        this.forgetInstallation(id);
        if (attempt || !['ENOENT', 'LIFECYCLE_EXECUTABLE_CHANGED', 'LIFECYCLE_IDENTITY_INVALID', 'CODEX_INSTALLATION_IDENTITY_INVALID'].includes(failure.code)) throw failure;
      }
    }
    throw fail('CODEX_INSTALLATION_UNAVAILABLE', '无法重新核对原 Codex 安装位置。');
  }
  connectionIdentity(id = 'codex-desktop') {
    return this.lock(id, async () => {
      const state = await this.state(id);
      const { source, installation, observed } = await this.inspectForRead(id, state, false);
      if (observed.roots.length > 1) throw fail('APP_AMBIGUOUS', '存在多个原桌面实例，未自动选择。');
      return observed.roots.length ? { source: { executable: source.executable, pythonPath: source.pythonPath }, identity: { ...observed.roots[0] }, ...(installation ? { installation } : {}) } : null;
    });
  }
  async receipt(source, action, id, plan = null, selection = null) {
    const directory = await this.directory(), file = path.join(directory, 'request-' + hash(id) + '.json');
    const value = { version: 1, id: source.id, action, requestId: id, sourceHash: hash(JSON.stringify(source)), createdAt: this.now(),
      selectionHash: plan ? hash(JSON.stringify({ mode: plan.mode, path: plan.path, trustSelectedProject: plan.trustSelectedProject })) :
        selection ? hash(JSON.stringify(selection)) : null };
    let handle;
    try { handle = await fs.open(file, 'wx', 0o600); await handle.writeFile(JSON.stringify(value) + '\n'); await handle.sync(); return { duplicate: false }; }
    catch (failure) {
      if (failure.code !== 'EEXIST') throw fail('LIFECYCLE_DURABILITY_FAILED', '未能保存操作编号，未执行应用开关。');
      const old = await readPrivateJsonSnapshot(this.projectRoot, 'lifecycle-operations/' + path.basename(file));
      if (['id', 'action', 'requestId', 'sourceHash'].some(key => old.value[key] !== value[key])) throw fail('REQUEST_ID_CONFLICT', '该请求编号已用于其他动作或应用。');
      if ((old.value.selectionHash ?? null) !== value.selectionHash) throw fail('REQUEST_ID_CONFLICT', '该请求编号已用于另一个启动项目。');
      return { duplicate: true };
    } finally { await handle?.close(); }
  }
  async startOptions(id, { includeDesktopFolders = true } = {}) {
    const source = this.source(id);
    if (id === 'codex-desktop') throw fail('APP_PROJECT_UNAVAILABLE', 'Codex 使用自己的项目选择器。', 400);
    const mode = startupProjectMode(source);
    return { id, ...(mode !== 'desktop' ? { projectSelection: mode } : {}),
      ...(mode !== 'fixed' ? { desktopPath: this.desktopPath.replace(/[\\/]+$/, '') + path.sep } : {}),
      ...(mode !== 'fixed' && includeDesktopFolders ? { desktopFolders: await listDesktopFolders(source, this.desktopPath) } : {}),
      defaultProjectPath: source.defaultProject, defaultProjectName: path.basename(source.defaultProject), canCreate: mode === 'desktop' };
  }
  start(id, { requestId: selected, project, trustSelectedProject = false } = {}) {
    const source = this.source(id);
    const plan = project === undefined ? null : projectSelection(source, project, { desktopPath: this.desktopPath, trustSelectedProject });
    if (project === undefined && trustSelectedProject !== false) throw fail('START_PROJECT_REQUIRED', '请先明确选择要信任的启动项目。', 400);
    return this.act(id, 'start', requestId(selected), plan);
  }
  close(id, { requestId: selected } = {}) { return this.act(id, 'close', requestId(selected)); }
  // Closes one bound Claude window: its exact CLI process tree, plus its own
  // dedicated launcher shell when that console holds nothing else. Other
  // windows, the account's lifecycle record and all receipts stay untouched.
  async closeWindow(id, { requestId: selected, target, consolePids } = {}) {
    requestId(selected);
    if (!MULTI.has(id)) throw fail('APP_WINDOW_CLOSE_UNSUPPORTED', '只能单独关闭 Claude 的项目窗口。', 400);
    const identity = processIdentity(target);
    if (!Array.isArray(consolePids) || !consolePids.length || consolePids.length > 128 || !consolePids.includes(identity.pid) ||
        consolePids.some(pid => !Number.isSafeInteger(pid) || pid <= 0 || pid >= 0xffffffff)) throw fail('INVALID_CLOSE_TARGET', '窗口控制台成员无效。', 400);
    return this.lock(id, async () => {
      const source = this.source(id);
      if (!same(identity.exe, source.executable)) throw fail('INVALID_CLOSE_TARGET', '窗口不属于此账号的原 CLI。', 400);
      const record = await this.receipt(source, 'close-window', selected, null, { pid: identity.pid, createdAt: identity.createdAt });
      if (record.duplicate) return { requestId: selected, action: 'close-window', code: 'LIFECYCLE_REQUEST_RECORDED', deduplicated: true };
      let result;
      try {
        result = await this.invoke({ operation: 'close-window', executable: source.executable, launcherExecutable: source.launcherExecutable,
          target: identity, consolePids: [...consolePids], preservePids: [...new Set([process.pid, ...this.preservePids])],
          preserveExecutables: [...this.sources.values()].filter(other => other.id !== id).map(other => other.executable) }, source);
      } catch (failure) {
        throw fail(failure.code || 'APP_WINDOW_CLOSE_UNCONFIRMED', failure.uncertain === true ? '窗口关闭结果未确认，请刷新窗口列表核对；不会自动重试。' : '未能关闭该窗口，请核对后重试。', 409, failure.uncertain === true);
      }
      if (!['WINDOW_CLOSED', 'WINDOW_ALREADY_CLOSED'].includes(result.code)) throw fail('APP_WINDOW_CLOSE_UNCONFIRMED', '窗口关闭结果未确认，请刷新窗口列表核对。', 409, true);
      return { requestId: selected, action: 'close-window', code: result.code, launcherClosed: result.launcherClosed === true };
    });
  }
  // The one CLI window a recorded start of this account created, for a caller
  // that must address exactly that new window. Reading it advances the start
  // the same way a status check does (project prompt, first trust); it never
  // starts, selects or closes anything else.
  startedWindow(id, { requestId: selected } = {}) {
    requestId(selected);
    if (!MULTI.has(id)) throw fail('APP_WINDOW_UNSUPPORTED', '只有 Claude 的项目窗口可以按启动编号查找。', 400);
    return this.lock(id, async () => {
      const { source } = await this.resolvedSource(id), state = await this.state(id);
      // A later start of this account replaced the record: this start's window
      // can no longer be told apart here, and no other window is offered instead.
      if (state.action !== 'start' || state.requestId !== selected) throw fail('APP_START_SUPERSEDED', '这次启动的记录已被后来的操作替换，无法再确认它的窗口。', 409, true);
      const observed = await this.inspect(source, state);
      const own = this.own(source, observed);
      return { requestId: selected, state: state.state, errorCode: state.errorCode || null, trustState: state.trustState || null,
        window: state.state === 'running' && own.length === 1 ? { ...own[0] } : null };
    });
  }
  show(id, { requestId: selected } = {}) {
    requestId(selected);
    return this.lock(id, async () => {
      const { source } = await this.resolvedSource(id), state = await this.state(id), observed = await this.inspect(source, state, false);
      if (this.windowTrees(source, state, observed) > 1) throw fail('APP_AMBIGUOUS', '存在多个原应用实例，未自动选择窗口。');
      const target = this.own(source, observed)[0] || observed.roots[0] || (observed.launcherAlive ? state.launcher : null);
      if (!target) throw fail('APP_NOT_RUNNING', '原应用未运行，没有可显示的窗口。');
      const record = await this.receipt(source, 'show', selected);
      if (record.duplicate) return { application: this.public(source, state, observed), requestId: selected, action: 'show', code: 'LIFECYCLE_REQUEST_RECORDED', deduplicated: true };
      const result = await this.invoke({ operation: 'show', executable: source.executable, launcherExecutable: source.launcherExecutable, target }, source);
      if (result.code !== 'APP_WINDOW_SHOWN' || result.visible !== true || typeof result.foreground !== 'boolean') throw fail('APP_WINDOW_UNCONFIRMED', '原窗口显示结果未确认。');
      return { application: this.public(source, state, observed), requestId: selected, action: 'show', code: result.code, visible: true, foreground: result.foreground };
    });
  }
  act(id, action, selected, plan = null) {
    return this.lock(id, async () => {
      const { source } = await this.resolvedSource(id), state = await this.state(id);
      let observed = await this.inspect(source, state, false);
      const existing = await this.receipt(source, action, selected, plan);
      if (existing.duplicate) return { application: this.public(source, state, observed), requestId: selected, action, code: 'LIFECYCLE_REQUEST_RECORDED', deduplicated: true };
      const multi = MULTI.has(id);
      if (action === 'close' ? this.windowTrees(source, state, observed) > 1 : !multi && observed.roots.length > 1) throw fail('APP_AMBIGUOUS', '存在多个同账号实例，未自动选择。');
      if (action === 'start' && !multi && observed.roots.length === 1) return { application: this.public(source, state, observed), requestId: selected, action, code: 'APP_ALREADY_RUNNING' };
      if (action === 'start' && ['starting', 'unknown'].includes(state.state)) throw fail('APP_START_PENDING', '原启动结果尚未确认，不会重复启动。');
      if (action === 'close' && state.state === 'unknown' && (this.closeWatch(state).length || state.closeWatchIncomplete)) throw fail('APP_CLOSE_UNCONFIRMED', '上次关闭仍有后台进程待核对，请刷新状态；不会重复结束进程。', 409, true);
      if (action === 'start' && plan) plan = await this.prepareProject(source, plan);
      if (action === 'close' && !observed.roots.length && !(state.launcher && observed.launcherAlive)) {
        state.state = 'closed'; state.launcher = null; state.errorCode = null; await this.save(id, state);
        return { application: this.public(source, state, observed), requestId: selected, action, code: 'APP_ALREADY_CLOSED' };
      }
      const next = { version: 1, id, action, requestId: selected, state: action === 'start' ? 'starting' : 'unknown',
        // A new Claude window is tracked only through the launcher of this start.
        launcher: action === 'start' && multi ? null : state.launcher,
        promptAttempted: action === 'start' ? false : state.promptAttempted, startedAt: this.now(),
        ...(state.observedExecutable ? { observedExecutable: state.observedExecutable } : {}),
        ...(plan ? { projectPath: plan.path, trustSelectedProject: plan.trustSelectedProject, trustAttempted: false, projectCreated: plan.created === true } : {}) };
      if (action === 'close') next.closeTargets = observed.roots.map(root => ({ ...root }));
      await this.save(id, next);
      try {
        let result;
        if (action === 'start') {
          result = await this.invoke({ operation: 'start', windowStyle: this.launchWindowStyle, ...(multi ? { additional: true } : {}),
            ...(source.projectArgument && plan && !(isIndependentClaudeAccount(source.id) && plan.mode === 'default') ? { projectArgument: source.projectArgument, projectPath: plan.path } : {}),
            ...Object.fromEntries(['shortcut', 'shortcutSha256', 'executable', 'launcherExecutable', 'launchScript', 'launchScriptSha256'].map(key => [key, source[key]])) }, source);
          if (result.launcher) next.launcher = processIdentity(result.launcher);
          if (next.launcher && !same(next.launcher.exe, source.launcherExecutable)) throw fail('LAUNCHER_IDENTITY_UNKNOWN', '启动进程不符合原快捷方式。', 409, true);
          if (multi && !next.launcher) throw fail('LAUNCHER_IDENTITY_UNKNOWN', '无法确认本次启动的原启动窗口。', 409, true);
          next.state = 'starting'; await this.save(id, next);
          observed = await this.inspect(source, next);
        } else {
          const roots = [...observed.roots];
          if (next.launcher && observed.launcherAlive && !roots.some(root => root.pid === next.launcher.pid)) roots.push(next.launcher);
          result = await this.invoke({ operation: 'close', executable: source.executable, launcherExecutable: source.launcherExecutable, roots,
            preservePids: [...new Set([process.pid, ...this.preservePids])], preserveExecutables: [...this.sources.values()].filter(other => other.id !== id).map(other => other.executable) }, source);
          next.state = 'closed'; next.launcher = null; next.errorCode = null; await this.save(id, next);
          observed = await this.inspect(source, next, false);
          if (observed.roots.length) throw fail('APP_CLOSE_UNCONFIRMED', '仍检测到后台进程，关闭尚未完成。', 409, true);
        }
        return { application: this.public(source, next, observed), requestId: selected, action, code: action === 'start' ? (this.own(source, observed).length ? 'APP_STARTED' : 'APP_STARTING') : 'APP_CLOSED' };
      } catch (failure) {
        const definitelyNotStarted = action === 'start' && failure.uncertain !== true &&
          ['SHORTCUT_START_FAILED', 'LIFECYCLE_FILE_CHANGED', 'LIFECYCLE_FILE_UNSAFE', 'LIFECYCLE_HELPER_UNAVAILABLE'].includes(failure.code);
        const definitelyNotClosed = action === 'close' && failure.terminationAttempted === false;
        next.state = definitelyNotStarted || definitelyNotClosed ? 'failed' : 'unknown'; next.errorCode = failure.code || 'LIFECYCLE_OUTCOME_UNKNOWN';
        if (!definitelyNotClosed) {
          if (failure.lingering) next.lingering = failure.lingering;
          if (failure.closeWatch) next.closeWatch = failure.closeWatch;
          if (failure.closeWatchIncomplete) next.closeWatchIncomplete = true;
        }
        await this.save(id, next);
        throw fail(next.errorCode, definitelyNotStarted ? '原快捷方式未启动，可核对后重新点击启动。' : definitelyNotClosed ? '未执行进程终止，可核对后重新点击关闭。' : '应用开关结果未确认；只核对状态，不会重放请求。', 409, !definitelyNotStarted && !definitelyNotClosed);
      }
    });
  }
}

module.exports = { AppLifecycleManager, loadLifecycleSources, validateSources, callNative, fileHash, checkSource };
