'use strict';

// Read-only Code sessions of the Claude desktop client (not the CLI). Only the
// client instance recorded by the user's dedicated network launcher is used:
// its PID, package executable, creation time and exact network switches are
// verified, and only Claude Code processes that this instance started are read.
// Nothing here starts, stops, focuses or types into the client, reads its sign-in
// data or changes its launch, proxy or network environment.
const crypto = require('node:crypto');
const path = require('node:path');
const { runHelper, parseOutput } = require('./native-runner.cjs');
const { BridgeError } = require('./errors.cjs');
const { readPrivateJsonSnapshot } = require('./private-config.cjs');
const { metadataAccess } = require('./claude-projects.cjs');
const { PalReadOnlySession, claudeReplStatus } = require('./pal-read-only-session.cjs');

const ACCOUNT = 'claude-desktop';
const DESKTOP_PROFILE = /^claude-desktop--([a-f0-9]{24})$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HELPER = path.join(__dirname, 'native', 'claude_desktop.py');
const FILETIME_UNIX_MS = 11644473600000n;
const fail = (code, message, status = 409) => new BridgeError(code, message, status);
const safeCode = (error, fallback) => /^[A-Z][A-Z0-9_]{0,79}$/.test(error?.code || '') ? error.code : fallback;
const folded = value => path.win32.normalize(value).replace(/[\\/]+$/, '').toLowerCase();
const same = (a, b) => typeof a === 'string' && typeof b === 'string' && folded(a) === folded(b);
const plain = value => value && typeof value === 'object' && !Array.isArray(value);
const escape = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const isClaudeDesktopProfileId = id => typeof id === 'string' && DESKTOP_PROFILE.test(id);
// Helper failures that say nothing about the client itself: keep what is shown.
const TRANSIENT = new Set(['DESKTOP_HELPER_TIMEOUT', 'DESKTOP_HELPER_START_FAILED', 'DESKTOP_HELPER_PROTOCOL', 'DESKTOP_SCAN_LIMIT',
  'PROCESS_SNAPSHOT_FAILED', 'PROCESS_IDENTITY_UNAVAILABLE', 'DESKTOP_IDENTITY_CHANGED', 'DESKTOP_ARGUMENTS_UNAVAILABLE', 'PROJECT_METADATA_CHANGED']);
const CONFIG_FIELDS = ['version', 'enabled', 'pythonPath', 'launchRecord', 'packageFamily', 'dataRoot', 'configDir', 'networkSwitches'];

function filetimeMs(value) {
  if (typeof value !== 'string' || !/^\d{1,20}$/.test(value)) return NaN;
  return Number(BigInt(value) / 10000n - FILETIME_UNIX_MS);
}

// One entry per process and conversation: /clear inside the client starts a
// new conversation in the same process, which then appears as a new entry.
function windowKey(candidate) {
  return crypto.createHash('sha256').update(JSON.stringify([ACCOUNT, candidate.pid, candidate.createdAt,
    folded(candidate.executable), folded(candidate.configDir), candidate.sessionId.toLowerCase()])).digest('hex').slice(0, 24);
}
const desktopProfileId = candidate => ACCOUNT + '--' + windowKey(candidate);

// Claude Code names a project folder after its working directory with every
// character outside [A-Za-z0-9] replaced by "-".
const projectKey = cwd => cwd.replace(/[^a-zA-Z0-9]/g, '-');

async function validateDesktopConfig(value) {
  if (!plain(value) || value.version !== 1 || Object.keys(value).some(key => !CONFIG_FIELDS.includes(key)) || CONFIG_FIELDS.some(key => !Object.hasOwn(value, key)) ||
      typeof value.enabled !== 'boolean' || !/^Claude_[a-z0-9]{13}$/.test(value.packageFamily || '') ||
      !Array.isArray(value.networkSwitches) || !value.networkSwitches.length || value.networkSwitches.length > 8 ||
      value.networkSwitches.some(item => typeof item !== 'string' || !/^--[a-z0-9-]{1,64}(?:=[\x21-\x7e]{1,200})?$/.test(item)) ||
      new Set(value.networkSwitches).size !== value.networkSwitches.length ||
      value.networkSwitches.filter(item => item.startsWith('--proxy-server=')).length !== 1) {
    throw fail('INVALID_DESKTOP_CONFIG', '客户端接入配置无效：必须明确专用代理等启动参数。', 400);
  }
  const pythonPath = metadataAccess.localPath(value.pythonPath), launchRecord = metadataAccess.localPath(value.launchRecord);
  if (!/^python(?:3)?\.exe$/i.test(path.basename(pythonPath)) || path.basename(launchRecord).toLowerCase() !== 'last-desktop-launch.json') {
    throw fail('INVALID_DESKTOP_CONFIG', '客户端接入配置只接受固定的 Python 与启动记录文件。', 400);
  }
  return Object.freeze({ enabled: value.enabled, pythonPath, launchRecord, packageFamily: value.packageFamily,
    dataRoot: await metadataAccess.directory(value.dataRoot), configDir: await metadataAccess.directory(value.configDir),
    networkSwitches: Object.freeze([...value.networkSwitches]) });
}

async function loadClaudeDesktopConfig(projectRoot) {
  const snapshot = await readPrivateJsonSnapshot(projectRoot, 'claude-desktop.json', { optional: true });
  if (!snapshot) return null;
  const config = await validateDesktopConfig(snapshot.value);
  return config.enabled ? config : null;
}

// The record the user's launcher writes after its own proxy, egress-policy and
// signature checks. AImix only reads it; a client opened any other way has no
// matching record and is never accessed.
async function readLaunchRecord(config) {
  let value;
  try {
    const snapshot = await metadataAccess.metadata(config.launchRecord, 8192);
    value = JSON.parse(Buffer.concat(snapshot.parts).toString('utf8').replace(/^\uFEFF/, ''));
  } catch (error) {
    throw fail(error.code === 'PROJECT_METADATA_UNAVAILABLE' || error instanceof SyntaxError ? 'DESKTOP_LAUNCH_RECORD_UNAVAILABLE' : safeCode(error, 'DESKTOP_LAUNCH_RECORD_UNAVAILABLE'),
      '没有找到专用网络启动器的客户端启动记录。');
  }
  const startedAt = Date.parse(value?.startedAtUtc);
  if (!plain(value) || !Number.isSafeInteger(value.processId) || value.processId <= 0 || value.networkCheckPassed !== true ||
      value.egressPolicyChecked !== true || !Number.isFinite(startedAt) || !/^\d{1,5}(?:\.\d{1,5}){3}$/.test(value.packageVersion || '') ||
      !Array.isArray(value.arguments) || JSON.stringify(value.arguments) !== JSON.stringify(config.networkSwitches)) {
    throw fail('DESKTOP_LAUNCH_RECORD_MISMATCH', '客户端启动记录与本机专用网络参数不一致，未接入。');
  }
  return Object.freeze({ pid: value.processId, packageVersion: value.packageVersion, startedAt, arguments: Object.freeze([...value.arguments]) });
}

function runNative(request, { pythonPath, timeoutMs = 8000, spawnProcess } = {}) {
  // Only this newly started helper is stopped on timeout, never the client.
  return runHelper({ pythonPath, script: HELPER, input: request, timeoutMs, maxOutput: 65536, spawnProcess }).then(run => {
    if (!run.ok) {
      if (run.reason === 'spawn' || run.reason === 'start') throw fail('DESKTOP_HELPER_START_FAILED', '无法启动客户端只读核对程序。');
      if (run.reason === 'timeout') throw fail('DESKTOP_HELPER_TIMEOUT', '客户端只读核对超时。');
      throw fail('DESKTOP_HELPER_PROTOCOL', run.reason === 'pipe' ? '客户端核对通道不可用。' : '客户端核对返回了无效数据。');
    }
    const value = parseOutput(run);
    if (value === undefined) throw fail('DESKTOP_HELPER_PROTOCOL', '客户端核对返回了无效数据。');
    if (value?.ok !== true || value.code !== 'DESKTOP_INSPECTED') throw fail(safeCode(value, 'DESKTOP_INSPECT_FAILED'), '客户端进程核对未通过。');
    return value;
  });
}

// Verifies the running client against the launcher record and returns its
// Claude Code children. Every mismatch refuses access; nothing is repaired.
async function verifyDesktopClient(config, { inspect = request => runNative(request, { pythonPath: config.pythonPath }), readRecord = readLaunchRecord,
  programFiles = process.env.ProgramFiles || 'C:\\Program Files' } = {}) {
  const record = await readRecord(config);
  const appsRoot = path.win32.join(programFiles, 'WindowsApps');
  const childRoot = path.win32.join(config.dataRoot, 'claude-code');
  const [name, publisher] = config.packageFamily.split('_');
  const result = await inspect({ operation: 'inspect', mainPid: record.pid, mainName: 'claude.exe', mainRoot: appsRoot, childName: 'claude.exe', childRoot });
  const main = result?.main;
  if (!main) throw fail('DESKTOP_NOT_RUNNING', 'Claude 客户端未运行，或不是经专用网络启动器打开的实例。');
  const packaged = new RegExp('^' + escape(folded(appsRoot)) + '\\\\' + name.toLowerCase() + '_' + escape(record.packageVersion) +
    '_(?:x64|arm64|x86|neutral)__' + publisher + '\\\\app\\\\claude\\.exe$');
  const created = filetimeMs(main.createdAt);
  if (main.pid !== record.pid || !packaged.test(folded(main.exe || '')) || !Number.isFinite(created) ||
      created > record.startedAt + 5000 || created < record.startedAt - 600000) {
    throw fail('DESKTOP_INSTANCE_MISMATCH', '当前客户端进程与专用网络启动记录不一致，未接入。');
  }
  if (!Array.isArray(main.arguments) || JSON.stringify(main.arguments) !== JSON.stringify(record.arguments)) {
    throw fail('DESKTOP_NETWORK_MISMATCH', '客户端实际启动参数与专用网络设置不一致，未接入。');
  }
  if (!Array.isArray(result.otherMains) || result.otherMains.length) throw fail('DESKTOP_MULTIPLE_INSTANCES', '检测到另一个客户端实例，无法确认网络环境，未接入。');
  const childPattern = new RegExp('^' + escape(folded(childRoot)) + '\\\\\\d{1,5}(?:\\.\\d{1,5}){2,3}\\\\[0-9a-f]{8,64}\\\\claude\\.exe$');
  const children = (Array.isArray(result.children) ? result.children : []).filter(child =>
    Number.isSafeInteger(child?.pid) && child.pid > 0 && /^\d{1,20}$/.test(child.createdAt || '') && childPattern.test(folded(child.exe || '')));
  return Object.freeze({ main: Object.freeze({ pid: main.pid, createdAt: main.createdAt, exe: main.exe }), children: Object.freeze(children) });
}

async function readDesktopRegistry(config, child) {
  const snapshot = await metadataAccess.metadata(path.join(config.configDir, 'sessions', child.pid + '.json'), 65536);
  let value;
  try { value = JSON.parse(Buffer.concat(snapshot.parts).toString('utf8')); } catch { throw fail('DESKTOP_REGISTRY_INCOMPLETE', '客户端会话登记尚不完整。'); }
  if (!plain(value) || value.pid !== child.pid || value.procStart !== child.createdAt || value.entrypoint !== 'claude-desktop' ||
      value.kind !== 'interactive' || !UUID.test(value.sessionId || '')) throw fail('DESKTOP_REGISTRY_MISMATCH', '客户端会话登记与原进程不一致。');
  return { sessionId: value.sessionId.toLowerCase(), cwd: await metadataAccess.directory(value.cwd),
    name: typeof value.name === 'string' ? value.name.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').trim().slice(0, 120) : '',
    executionStatus: claudeReplStatus(value.status) };
}

async function desktopSessionFile(config, registered) {
  const root = path.join(config.configDir, 'projects');
  const check = async file => {
    const snapshot = await metadataAccess.metadata(file, 32768, { optional: true, edges: true });
    if (!snapshot) return null;
    const observed = metadataAccess.recordMetadata(snapshot);
    if (observed.sessionIds.size && (observed.sessionIds.size !== 1 || !observed.sessionIds.has(registered.sessionId))) {
      throw fail('DESKTOP_SESSION_UNCONFIRMED', '客户端会话日志身份无法确认。');
    }
    return file;
  };
  const direct = await check(path.join(root, projectKey(registered.cwd), registered.sessionId + '.jsonl'));
  if (direct) return direct;
  const children = await metadataAccess.listBounded(await metadataAccess.directory(root), 256);
  if (children.truncated) throw fail('DESKTOP_SCAN_LIMIT', '项目目录超出扫描上限，未自动选择。');
  const matches = [];
  for (const entry of children.entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    const file = await check(path.join(root, entry.name, registered.sessionId + '.jsonl'));
    if (file) matches.push(file);
  }
  if (matches.length > 1) throw fail('DESKTOP_SESSION_AMBIGUOUS', '同一会话存在多个日志位置，未自动挑选。');
  return matches[0] || null;
}

// Children whose registry or first transcript is not ready yet are counted, not
// listed: a session becomes readable once Claude Code has written its log. A
// child whose registry cannot be read right now (it is rewritten in place) is
// reported as uncertain so an already shown session is kept, not dropped.
async function discoverDesktopSessions(config, verified, { readRegistry = readDesktopRegistry, findSessionFile = desktopSessionFile } = {}) {
  const sessions = [], uncertain = [];
  let pending = 0;
  for (const child of verified.children) {
    let registered, sessionFile;
    try { registered = await readRegistry(config, child); sessionFile = await findSessionFile(config, registered); }
    catch { pending++; uncertain.push(child); continue; }
    if (!sessionFile) { pending++; continue; }
    sessions.push(Object.freeze({ pid: child.pid, createdAt: child.createdAt, executable: child.exe, configDir: config.configDir,
      sessionId: registered.sessionId, sessionFile, cwd: registered.cwd, name: registered.name, executionStatus: registered.executionStatus }));
  }
  return { sessions, pending, uncertain };
}

function assertSameProcess(binding, snapshot) {
  if (!plain(snapshot) || snapshot.pid !== binding.pid || snapshot.identity?.createdAt !== binding.createdAt || !same(snapshot.identity?.exe, binding.executable)) {
    throw fail('PROCESS_IDENTITY_MISMATCH', '客户端会话进程已变化，已停止读取。');
  }
  return binding;
}

class ClaudeDesktopSession extends PalReadOnlySession {
  constructor(candidate, { manager, pythonPath, ...options } = {}) {
    super({ executable: candidate.executable, configDir: candidate.configDir, sessionFile: candidate.sessionFile,
      sessionId: candidate.sessionId, pid: candidate.pid, createdAt: candidate.createdAt }, { ...options, pythonPath, assertProcessSnapshot: assertSameProcess });
    this.id = desktopProfileId(candidate);
    this.windowId = this.id.slice(ACCOUNT.length + 2);
    this.manager = manager;
    this.meta = { cwd: candidate.cwd, name: candidate.name };
    this.validateSelection = selection => this.confirmSelection(selection);
  }

  async confirmSelection(selection) {
    // Each (re)connection re-verifies the client instance and its child.
    if (!await this.manager.confirms(selection)) throw fail('DESKTOP_SESSION_CHANGED', '客户端会话已结束或无法再核对。');
    return Object.freeze({ profileId: this.id, phase: 'read-only', ...selection });
  }

  update(candidate) { this.meta = { cwd: candidate.cwd, name: candidate.name }; }

  info() {
    const base = super.info();
    const projectName = path.win32.basename(this.meta.cwd.replace(/[\\/]+$/, '')) || this.meta.cwd;
    return { ...base, id: this.id, label: 'Claude 客户端 · ' + (this.meta.name || projectName), client: ACCOUNT, accountProfileId: ACCOUNT,
      source: 'claude-desktop-code', windowId: this.windowId, projectName, projectPath: this.meta.cwd, sessionName: this.meta.name,
      window: { id: this.windowId, running: !this.closed }, capabilities: { read: base.capabilities.read, write: false, stop: false },
      control: { available: false, kind: 'claude-desktop', mode: 'read-only' } };
  }
}

class ClaudeDesktopManager {
  constructor({ config, verify = verifyDesktopClient, discover = discoverDesktopSessions, createSession, now = Date.now, minimumRefreshMs = 3000, confirmMaxAgeMs = 2000 } = {}) {
    this.config = config; this.verify = verify; this.discover = discover; this.now = now;
    this.minimumRefreshMs = minimumRefreshMs; this.confirmMaxAgeMs = confirmMaxAgeMs;
    this.createSession = createSession || ((candidate, options) => new ClaudeDesktopSession(candidate, options));
    this.sessions = new Map(); this.closed = false; this.refreshing = null; this.lastRefresh = null; this.verified = null; this.verifiedAt = null;
    this.state = { state: 'checking', errorCode: null, pending: 0 };
  }
  has(id) { return this.sessions.has(id); }
  get(id) { return this.sessions.get(id) || null; }
  infoProfiles() { return [...this.sessions.values()].map(session => session.info()); }
  status() { return { enabled: true, state: this.state.state, errorCode: this.state.errorCode, sessions: this.sessions.size, pending: this.state.pending }; }

  async confirms(selection) {
    if (this.closed) return false;
    if (!this.verified || this.verifiedAt === null || this.now() - this.verifiedAt > this.confirmMaxAgeMs) {
      this.verified = await this.verify(this.config); this.verifiedAt = this.now();
    }
    return this.verified.children.some(child => child.pid === selection.pid && child.createdAt === selection.createdAt && same(child.exe, selection.executable));
  }

  refresh({ force = false } = {}) {
    if (this.closed) return Promise.resolve();
    if (this.refreshing) return this.refreshing;
    if (!force && this.lastRefresh !== null && this.now() - this.lastRefresh < this.minimumRefreshMs) return Promise.resolve();
    this.refreshing = (async () => {
      try {
        const verified = await this.verify(this.config);
        this.verified = verified; this.verifiedAt = this.now();
        const { sessions, pending, uncertain = [] } = await this.discover(this.config, verified);
        const seen = new Set();
        for (const [id, session] of this.sessions) {
          if (uncertain.some(child => child.pid === session.selection.pid && child.createdAt === session.selection.createdAt)) seen.add(id);
        }
        for (const candidate of sessions) {
          const id = desktopProfileId(candidate); seen.add(id);
          const existing = this.sessions.get(id);
          if (existing) { existing.update(candidate); continue; }
          const session = this.createSession(candidate, { manager: this, pythonPath: this.config.pythonPath });
          this.sessions.set(id, session);
          void session.initialize().catch(() => {});
        }
        for (const [id, session] of this.sessions) if (!seen.has(id)) { this.sessions.delete(id); void session.close(); }
        this.state = { state: 'ready', errorCode: null, pending };
      } catch (error) {
        const code = safeCode(error, 'DESKTOP_UNVERIFIED');
        if (TRANSIENT.has(code)) { this.state = { ...this.state, errorCode: code }; return; }
        // The instance is gone or no longer provably the dedicated-network one.
        for (const session of this.sessions.values()) void session.close();
        this.sessions.clear(); this.verified = null;
        this.state = { state: code === 'DESKTOP_NOT_RUNNING' ? 'not-running' : 'unverified', errorCode: code, pending: 0 };
      } finally { this.lastRefresh = this.now(); this.refreshing = null; }
    })();
    return this.refreshing;
  }

  async close() {
    this.closed = true;
    await this.refreshing?.catch(() => {});
    await Promise.all([...this.sessions.values()].map(session => session.close().catch(() => {})));
    this.sessions.clear();
  }
}

module.exports = { ACCOUNT, isClaudeDesktopProfileId, desktopProfileId, projectKey, filetimeMs, validateDesktopConfig, loadClaudeDesktopConfig,
  readLaunchRecord, runNative, verifyDesktopClient, readDesktopRegistry, desktopSessionFile, discoverDesktopSessions,
  ClaudeDesktopSession, ClaudeDesktopManager };
