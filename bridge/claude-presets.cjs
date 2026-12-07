'use strict';

// Account-specific CLI installation metadata. This never opens auth files,
// starts Claude, changes its environment, or injects console input.
const fs = require('node:fs/promises');
const path = require('node:path');
const { readPrivateJsonSnapshot } = require('./private-config.cjs');
const { metadataAccess } = require('./claude-projects.cjs');
const { validatePalSelection, assertProcessSnapshot } = require('./pal-preflight.cjs');
const { BridgeError } = require('./errors.cjs');
const { hasSeenTranscript } = require('./claude-first-transcript.cjs');
const { ACTIVE_CLAUDE_ACCOUNTS, claudePathForbiddenFor, isActiveClaudeAccount, isIndependentClaudeAccount, retiredForWorkspace, isInstalledWorkspace, matchesClaudeInstallation } = require('./claude-profile.cjs');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FIELDS = ['profileId', 'label', 'executable', 'configDir', 'pythonPath', 'defaultPath', 'cliOnly', 'autoBind'];
const canonical = value => process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value);
const equal = (a, b) => canonical(a) === canonical(b);
const fail = (code, message, status = 409) => new BridgeError(code, message, status);
const validPid = value => Number.isSafeInteger(value) && value > 0 && value < 0xffffffff;
const goneCodes = new Set(['TARGET_UNAVAILABLE', 'TARGET_EXITED', 'IDENTITY_MISMATCH', 'PROCESS_IDENTITY_MISMATCH']);
const waiting = code => ({ state: 'waiting', errorCode: code });
const DISCOVERY_CONCURRENCY = 4;

// Bounded so a directory of stale registrations cannot start a helper for
// every entry at once. Results keep the order of their inputs.
async function mapBounded(items, limit, task) {
  const results = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) { const index = next++; results[index] = await task(items[index]); }
  }));
  return results;
}

async function ordinaryFile(value, basename, { allowHardLinks = false } = {}) {
  const file = metadataAccess.localPath(value);
  if (basename && !basename.test(path.basename(file))) throw fail('INVALID_CLAUDE_PRESET', '预配置只接受固定的 Claude CLI 与 Python 程序。', 400);
  await metadataAccess.directory(path.dirname(file));
  const stat = await fs.lstat(file);
  if (!stat.isFile() || stat.isSymbolicLink() || (!allowHardLinks && stat.nlink !== 1) || !equal(await fs.realpath(file), file)) throw fail('PRESET_PATH_UNSAFE', '预配置程序必须是原位置的普通文件。');
  return file;
}

// The one installation that owns both the CLI and its configuration:
// <root>\bin\claude.exe with <root>\config, or a versioned native install
// <root>\apps\claude-code\<version>\claude.exe with <root>\<account>\config.
function installationRoot(executable, configDir) {
  const name = value => path.basename(value).toLowerCase();
  if (name(configDir) !== 'config') return null;
  const directory = path.dirname(executable);
  if (name(directory) === 'bin' && equal(path.dirname(directory), path.dirname(configDir))) return path.dirname(directory);
  const product = path.dirname(directory), apps = path.dirname(product), installed = path.dirname(apps);
  if (name(product) === 'claude-code' && name(apps) === 'apps' && /^\d+(?:\.\d+){1,3}$/.test(path.basename(directory)) &&
      !equal(installed, apps) && equal(path.dirname(path.dirname(configDir)), installed)) return installed;
  return null;
}

async function validateClaudePresets(presets) {
  if (!Array.isArray(presets) || presets.length > ACTIVE_CLAUDE_ACCOUNTS.length || new Set(presets.map(item => item?.profileId)).size !== presets.length) throw fail('INVALID_CLAUDE_PRESET', 'Claude CLI 预配置必须按账户唯一。', 400);
  const results = [];
  for (const preset of presets) {
    if (!preset || typeof preset !== 'object' || Array.isArray(preset) || Object.keys(preset).some(key => !FIELDS.includes(key)) ||
        FIELDS.some(key => !Object.hasOwn(preset, key)) || !isActiveClaudeAccount(preset.profileId) || preset.cliOnly !== true || preset.autoBind !== true ||
        typeof preset.label !== 'string' || !preset.label.trim() || preset.label.length > 100 || /[\u0000-\u001f\u007f-\u009f]/.test(preset.label)) {
      throw fail('INVALID_CLAUDE_PRESET', '预配置只保存 CLI 安装路径，不接受 PID、会话、环境变量或凭据。', 400);
    }
    if (isIndependentClaudeAccount(preset.profileId) && (!matchesClaudeInstallation(preset.profileId, preset.executable, preset.configDir) ||
        typeof preset.defaultPath !== 'string' || !equal(preset.defaultPath, path.join(path.dirname(path.dirname(preset.executable)), 'projects')))) {
      throw fail('INVALID_CLAUDE_PRESET', '专线程序、配置和项目须属于对应账号的独立 CLI 安装。', 400);
    }
    const executable = await ordinaryFile(preset.executable, /^claude\.exe$/i);
    const configDir = await metadataAccess.directory(preset.configDir);
    // Conda installs its fixed interpreter as a hard link to its package cache.
    // This exception applies only to Python, not Claude or account metadata.
    const pythonPath = await ordinaryFile(preset.pythonPath, /^python(?:3)?\.exe$/i, { allowHardLinks: true });
    const defaultPath = await metadataAccess.directory(preset.defaultPath);
    if (!isIndependentClaudeAccount(preset.profileId) && !installationRoot(executable, configDir)) throw fail('INVALID_CLAUDE_PRESET', 'CLI 程序与配置目录必须属于同一明确的独立安装目录。', 400);
    if ([executable, configDir].some(value => claudePathForbiddenFor(preset.profileId, value))) {
      throw fail('INVALID_CLAUDE_PRESET', '预配置不能复用其他账号或已退役的 CLI 环境。', 403);
    }
    if (results.some(item => equal(item.executable, executable) || equal(item.configDir, configDir))) throw fail('INVALID_CLAUDE_PRESET', '不同账户不能复用同一 CLI 安装或配置目录。', 403);
    results.push(Object.freeze({ profileId: preset.profileId, label: preset.label.trim(), executable, configDir,
      pythonPath, defaultPath: defaultPath.replace(/[\\/]+$/, '') + path.sep, cliOnly: true, autoBind: true }));
  }
  return results;
}

async function loadClaudePresets(projectRoot, retirePal = isInstalledWorkspace(projectRoot)) {
  const snapshot = await readPrivateJsonSnapshot(projectRoot, 'claude-presets.json', { optional: true });
  if (!snapshot) return [];
  const value = snapshot.value;
  if (!value || value.version !== 1 || Object.keys(value).some(key => !['version', 'presets'].includes(key))) throw fail('INVALID_CLAUDE_PRESET', '本地 CLI 预配置无效。', 400);
  if (!Array.isArray(value.presets)) throw fail('INVALID_CLAUDE_PRESET', '本地 CLI 预配置无效。', 400);
  return validateClaudePresets(value.presets.filter(preset => !retiredForWorkspace(preset?.profileId, retirePal)));
}

async function registry(preset, pid) {
  const snapshot = await metadataAccess.metadata(path.join(preset.configDir, 'sessions', pid + '.json'), 65536);
  let value;
  try { value = JSON.parse(snapshot.parts[0].toString('utf8')); } catch { throw fail('PRESET_REGISTRY_UNCONFIRMED', 'CLI 登记尚不完整。'); }
  if (value?.pid !== pid || !UUID.test(value.sessionId || '') || typeof value.procStart !== 'string' ||
      !/^\d{1,64}$/.test(value.procStart) || BigInt(value.procStart) <= 0n || value.kind !== 'interactive' || value.entrypoint !== 'cli') {
    throw fail('PRESET_REGISTRY_UNCONFIRMED', 'CLI 原进程登记无法确认。');
  }
  return { pid, sessionId: value.sessionId.toLowerCase(), createdAt: BigInt(value.procStart).toString(),
    cwd: await metadataAccess.directory(value.cwd), executionStatus: require('./pal-read-only-session.cjs').claudeReplStatus(value.status) };
}

async function sessionFile(preset, sessionId) {
  let root;
  try { root = await metadataAccess.directory(path.join(preset.configDir, 'projects')); }
  catch (error) { if (error.code === 'ENOENT') throw fail('PRESET_SESSION_PENDING', '原会话日志尚未就绪。'); throw error; }
  const children = await metadataAccess.listBounded(root, 128);
  if (children.truncated) throw fail('PRESET_SCAN_LIMIT', '账户项目目录超出扫描上限，未自动选择。');
  const matches = [];
  for (const child of children.entries) {
    if (!child.isDirectory() || child.isSymbolicLink()) continue;
    const file = path.join(root, child.name, sessionId + '.jsonl');
    const snapshot = await metadataAccess.metadata(file, 32768, { optional: true, edges: true });
    if (!snapshot) continue;
    const observed = metadataAccess.recordMetadata(snapshot);
    if (observed.sessionIds.size && (observed.sessionIds.size !== 1 || !observed.sessionIds.has(sessionId))) throw fail('PRESET_SESSION_UNCONFIRMED', '指定 UUID 的日志身份无法确认。');
    matches.push(file);
  }
  if (matches.length > 1) throw fail('PRESET_SESSION_AMBIGUOUS', '原 UUID 存在多个日志位置，未自动挑选。');
  if (!matches.length) throw fail('PRESET_SESSION_PENDING', '原会话日志尚未就绪。');
  return matches[0];
}

async function discoverClaudePreset(preset, { invokeNative, projectRoot = path.join(__dirname, '..'), multiple = false, knownMembers } = {}) {
  const selected = (await validateClaudePresets([preset]))[0];
  const invoke = invokeNative || (request => require('./pal-control-session.cjs').invokeNative(request,
    { pythonPath: selected.pythonPath, profileId: selected.profileId }));
  const sessionRoot = path.join(selected.configDir, 'sessions');
  try { await metadataAccess.directory(sessionRoot); }
  catch (error) { if (error.code === 'ENOENT') return waiting('CLAUDE_NOT_RUNNING'); throw error; }
  const files = await metadataAccess.listBounded(sessionRoot, 128);
  if (files.truncated) return waiting('PRESET_SCAN_LIMIT');
  const candidates = [];
  let uncertainty = null;
  // Each registered PID is a separate original process, and these checks only
  // read. A few PIDs are inspected at once; the steps for one PID keep their
  // order, and results are folded in directory order so the outcome never
  // depends on which helper answered first.
  const observations = await mapBounded(files.entries, DISCOVERY_CONCURRENCY, async file => {
    if (!/^\d+\.json$/.test(file.name)) return null;
    const pid = Number(file.name.slice(0, -5));
    if (!validPid(pid)) return null;
    let registered;
    try { registered = await registry(selected, pid); }
    catch (failure) {
      // A stale malformed record must not hide a second live CLI. Identity-only
      // inspection can dismiss a dead/reused PID; an alive match blocks guessing.
      try {
        const observed = await invoke({ operation: 'identify', pid, expectedExe: selected.executable });
        if (observed?.ok) return { uncertainty: 'PRESET_REGISTRY_UNCONFIRMED' };
      } catch (error) { if (!goneCodes.has(error.code)) return { uncertainty: 'PRESET_IDENTITY_UNCONFIRMED' }; }
      return null;
    }
    let identified;
    try { identified = await invoke({ operation: 'identify', pid, expectedExe: selected.executable, expectedCreatedAt: registered.createdAt }); }
    catch (failure) { return goneCodes.has(failure.code) ? null : { uncertainty: 'PRESET_IDENTITY_UNCONFIRMED' }; }
    if (!identified?.ok || identified.code !== 'IDENTIFY_OK' || identified.pid !== pid ||
        identified.identity?.createdAt !== registered.createdAt || !equal(identified.identity?.exe || '', selected.executable)) {
      return { uncertainty: 'PRESET_IDENTITY_UNCONFIRMED' };
    }
    return { registered };
  });
  for (const observation of observations) {
    if (observation?.uncertainty) uncertainty = observation.uncertainty;
    if (observation?.registered) candidates.push(observation.registered);
  }
  if (multiple) {
    if (uncertainty) return { state: 'windows', windows: [], errorCode: uncertainty };
    const windows = await mapBounded(candidates, DISCOVERY_CONCURRENCY, async candidate => {
      try { return await inspectCandidate(selected, candidate, invoke, projectRoot, knownMembers); }
      catch (error) { return waiting(/^[A-Z][A-Z0-9_]{0,79}$/.test(error?.code || '') ? error.code : 'PRESET_IDENTITY_UNCONFIRMED'); }
    });
    return { state: 'windows', windows };
  }
  if (candidates.length > 1) return { state: 'ambiguous', errorCode: 'MULTIPLE_CLAUDE_INSTANCES', count: candidates.length };
  if (uncertainty) return waiting(uncertainty);
  if (!candidates.length) return waiting('CLAUDE_NOT_RUNNING');
  return inspectCandidate(selected, candidates[0], invoke, projectRoot);
}

async function inspectCandidate(selected, candidate, invoke, projectRoot, knownMembers) {
  if (!['idle', 'busy', 'waiting'].includes(candidate.executionStatus)) return waiting('PRESET_TARGET_NOT_READY');
  let binding, awaitingTranscript = false;
  try {
    const file = await sessionFile(selected, candidate.sessionId);
    binding = await validatePalSelection({ pid: candidate.pid, createdAt: candidate.createdAt, sessionId: candidate.sessionId,
      executable: selected.executable, configDir: selected.configDir, sessionFile: file }, { profileId: selected.profileId });
  } catch (failure) {
    if (failure.code === 'PRESET_SESSION_PENDING') {
      if (await hasSeenTranscript(projectRoot, selected.profileId, candidate.sessionId) ||
          await hasSeenTranscript(projectRoot, require('./claude-profile.cjs').windowProfileId({ ...candidate, profileId: selected.profileId, executable: selected.executable, configDir: selected.configDir }), candidate.sessionId)) return waiting('PRESET_TRANSCRIPT_LOST');
      awaitingTranscript = true;
      binding = Object.freeze({ profileId: selected.profileId, phase: 'awaiting-transcript', pid: candidate.pid,
        createdAt: candidate.createdAt, executable: selected.executable, configDir: selected.configDir,
        sessionId: candidate.sessionId, sessionFile: null });
    } else return { state: failure.code === 'PRESET_SESSION_AMBIGUOUS' ? 'ambiguous' : 'waiting', errorCode: failure.code || 'PRESET_SESSION_UNCONFIRMED' };
  }
  // A window that is already bound and healthy keeps its verified members; it
  // is not attached again on every refresh. Each input re-verifies the console
  // members before its first batch, so a later change is still refused there.
  const known = typeof knownMembers === 'function' ? knownMembers(binding) : null;
  const members = Array.isArray(known) && known.includes(binding.pid)
    ? { ok: true, code: 'MEMBERS_OBSERVED', acknowledged: false, pid: binding.pid, consolePids: [...known],
      identity: { exe: binding.executable, createdAt: binding.createdAt } }
    : await invoke({ operation: 'members', pid: binding.pid, expectedExe: binding.executable, expectedCreatedAt: binding.createdAt });
  if (!members?.ok || members.code !== 'MEMBERS_OBSERVED' || members.acknowledged !== false ||
      !Array.isArray(members.consolePids) || !members.consolePids.includes(binding.pid) || members.consolePids.length > 128 ||
      new Set(members.consolePids).size !== members.consolePids.length || members.consolePids.some(value => !validPid(value))) {
    return waiting('PRESET_CONSOLE_UNCONFIRMED');
  }
  if (awaitingTranscript) {
    if (members.pid !== binding.pid || members.identity?.createdAt !== binding.createdAt || !equal(members.identity?.exe || '', binding.executable)) return waiting('PRESET_IDENTITY_UNCONFIRMED');
  } else assertProcessSnapshot(binding, members);
  const current = await registry(selected, binding.pid);
  if (current.sessionId !== candidate.sessionId || current.createdAt !== candidate.createdAt || !equal(current.cwd, candidate.cwd)) return waiting('PRESET_REGISTRY_CHANGED');
  return { state: awaitingTranscript ? 'pending' : 'ready', candidate: { ...binding, approvedConsolePids: [...members.consolePids].sort((a, b) => a - b),
    cwd: current.cwd, executionStatus: current.executionStatus } };
}

const discoverClaudeWindows = (preset, options = {}) => discoverClaudePreset(preset, { ...options, multiple: true });
module.exports = { validateClaudePresets, loadClaudePresets, discoverClaudePreset, discoverClaudeWindows };
