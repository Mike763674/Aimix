'use strict';

// Explicit setup for the existing Claude process. Only AImix's private binding
// files can be written. Native calls below are identify/probe, never input.
const path = require('node:path');
const { readSourcesFromValue } = require('./read-only-session.cjs');
const { readPrivateJsonSnapshot, assertPrivateDirectory, privateJsonText } = require('./private-config.cjs');
const { validatePalDraft, assertProcessSnapshot } = require('./pal-preflight.cjs');
const { readRegistryFile } = require('./pal-read-only-session.cjs');
const { validateControlSources } = require('./control-sources.cjs');
const { BridgeError } = require('./errors.cjs');
const { bindingStore } = require('./binding-store.cjs');
const { isClaudeProfileId, isIndependentClaudeAccount, accountProfileId, claudeAccountLabel, windowProfileId, isRetiredClaudeProfileId, retiredForWorkspace, isInstalledWorkspace, matchesClaudeInstallation, matchesClaudePreset } = require('./claude-profile.cjs');

const PROJECT = path.resolve(__dirname, '..');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const reject = (code, message) => { throw new BridgeError(code, message, 409); };
const folded = value => path.win32.normalize(value).replace(/[\\/]+$/, '').toLowerCase();

function validateOptions(options) {
  if (!options || !isClaudeProfileId(options.profileId) || isRetiredClaudeProfileId(options.profileId) || !Number.isSafeInteger(options.pid) ||
      options.pid <= 0 || options.pid >= 0xffffffff ||
      ['executable', 'configDir', 'sessionFile'].some(key => typeof options[key] !== 'string' || !options[key])) {
    reject('INVALID_ARGUMENTS', '必须明确指定 CLI 账号、PID、程序、配置目录和会话文件。');
  }
  const members = options.approvedConsolePids;
  if (!Array.isArray(members) || !members.includes(options.pid) || members.length > 128 ||
      new Set(members).size !== members.length ||
      members.some(pid => !Number.isSafeInteger(pid) || pid <= 0 || pid >= 0xffffffff)) {
    reject('INVALID_ARGUMENTS', '必须明确指定全部、不重复的有效控制台成员 PID。');
  }
  if (options.expectedCreatedAt !== undefined && (typeof options.expectedCreatedAt !== 'string' ||
      !/^\d{1,64}$/.test(options.expectedCreatedAt) || BigInt(options.expectedCreatedAt) <= 0n)) reject('INVALID_ARGUMENTS', '原进程创建时间无效。');
  if (options.pythonPath !== undefined && (typeof options.pythonPath !== 'string' || !path.isAbsolute(options.pythonPath) ||
      /[\u0000-\u001f]/.test(options.pythonPath) || !/^python(?:3)?\.exe$/i.test(path.basename(options.pythonPath)))) reject('INVALID_ARGUMENTS', 'Python 必须是明确的本地可执行文件。');
}

function parseArguments(args) {
  const result = { apply: false };
  const names = { '--profile': 'profileId', '--pid': 'pid', '--exe': 'executable',
    '--config-dir': 'configDir', '--session-file': 'sessionFile', '--console-pids': 'approvedConsolePids', '--python': 'pythonPath' };
  for (let index = 0; index < args.length; index++) {
    const flag = args[index];
    if (flag === '--apply' && !result.apply) { result.apply = true; continue; }
    if (!names[flag] || Object.hasOwn(result, names[flag]) || !args[index + 1] || args[index + 1].startsWith('--')) {
      reject('INVALID_ARGUMENTS', '需要全部明确身份参数；仅 --apply 为可选参数。');
    }
    result[names[flag]] = args[++index];
  }
  if (!/^\d+$/.test(result.pid || '') || !/^\d+(?:,\d+)*$/.test(result.approvedConsolePids || '')) {
    reject('INVALID_ARGUMENTS', 'PID 与全部控制台成员必须是数字，不能自动发现或使用 latest。');
  }
  result.pid = Number(result.pid);
  result.approvedConsolePids = result.approvedConsolePids.split(',').map(Number);
  validateOptions(result);
  return result;
}

function assertDistinctTarget(binding, members, sources, controls) {
  for (const source of sources) {
    if (source.id === binding.profileId || source.provider !== 'claude') continue;
    const other = source.binding;
    const sameAccount = accountProfileId(source.id) === accountProfileId(binding.profileId);
    if (!other || other.pid === binding.pid || other.sessionId === binding.sessionId ||
        (typeof other.sessionFile === 'string' && folded(other.sessionFile) === folded(binding.sessionFile)) ||
        (sameAccount ? ['executable', 'configDir'].some(key => typeof other[key] !== 'string' || folded(other[key]) !== folded(binding[key]))
          : typeof other.configDir === 'string' && folded(other.configDir) === folded(binding.configDir))) {
      reject('CLAUDE_BINDING_CONFLICT', '另一 Claude 入口已绑定此进程、配置目录或会话，不能跨账户复用。');
    }
  }
  for (const source of controls) {
    if (source.id !== binding.profileId && Array.isArray(source.approvedConsolePids) &&
        source.approvedConsolePids.some(pid => members.includes(pid))) {
      reject('CLAUDE_BINDING_CONFLICT', '另一 Claude 入口使用同一控制台成员，不能跨账户复用。');
    }
  }
}

function sameSnapshot(before, after) {
  return Boolean(before) === Boolean(after) && (!before || before.bytes.equals(after.bytes));
}

async function bindClaudeControl(options, dependencies = {}) {
  validateOptions(options);
  const projectRoot = path.resolve(options.projectRoot || PROJECT);
  if (retiredForWorkspace(options.profileId, isInstalledWorkspace(projectRoot))) reject('PROTECTED_PROFILE', '该工作入口已退役，不能登记控制。');
  const privateRoot = await assertPrivateDirectory(projectRoot);
  // Shared with the original Pal command: both commands update these two files.
  const lock = options.apply ? await bindingStore.acquireLock(projectRoot, privateRoot) : null;
  try {
    if (isIndependentClaudeAccount(options.profileId)) {
      if (!matchesClaudeInstallation(options.profileId, options.executable, options.configDir)) reject('CLAUDE_PRESET_MISMATCH', '绑定必须指向已登记的专线 CLI 和配置目录。');
      const presets = await require('./claude-presets.cjs').loadClaudePresets(projectRoot);
      const preset = presets.find(item => item.profileId === accountProfileId(options.profileId));
      if (!matchesClaudePreset(options, preset) || options.pythonPath && folded(options.pythonPath) !== folded(preset.pythonPath)) {
        reject('CLAUDE_PRESET_MISMATCH', '绑定必须匹配已登记的专线预设。');
      }
      options = { ...options, pythonPath: preset.pythonPath };
    }
    const before = await readPrivateJsonSnapshot(projectRoot, 'read-sources.json', { optional: true });
    const controlBefore = await readPrivateJsonSnapshot(projectRoot, 'control-sources.json', { optional: true });
    const installed = isInstalledWorkspace(projectRoot);
    const sources = before ? readSourcesFromValue(before.value, installed) : [];
    const controls = bindingStore.controlSourcesFromSnapshot(controlBefore, installed);
    if (sources.filter(item => item.id === options.profileId).length > 1 ||
        controls.filter(item => item.id === options.profileId).length > 1) {
      reject('CLAUDE_BINDING_CONFLICT', '同一账户存在多个绑定，未自动删除或猜测其中一个。');
    }
    const template = sources.find(source => source.id === options.profileId);
    if (template && (template.provider !== 'claude' || template.mode !== 'read-only')) {
      reject('CLAUDE_BINDING_CONFLICT', '所选入口不是 Claude 本机明确绑定。');
    }
    const extension = path.win32.extname(options.sessionFile);
    const sessionId = path.win32.basename(options.sessionFile, extension).toLowerCase();
    if (extension.toLowerCase() !== '.jsonl' || !UUID.test(sessionId)) {
      reject('INVALID_SESSION_FILE', '需要 UUID 命名的明确会话 JSONL 文件。');
    }
    const selection = { executable: options.executable, configDir: options.configDir,
      sessionFile: options.sessionFile, sessionId, pid: options.pid };
    const draft = await (dependencies.validateDraft || validatePalDraft)(selection, { profileId: options.profileId });
    if (draft?.profileId !== options.profileId || draft.phase !== 'identity-pending') {
      reject('CLAUDE_IDENTITY_REJECTED', '预检返回的账户或阶段不符合明确选择。');
    }
    assertDistinctTarget(draft, options.approvedConsolePids, sources, controls);
    const pythonPath = options.pythonPath || template?.pythonPath || sources.find(source => source.provider === 'claude' && source.pythonPath)?.pythonPath;
    if (options.pythonPath) {
      const filesystem = require('node:fs/promises');
      const metadata = await filesystem.lstat(pythonPath);
      // Existing conda interpreters may be hard-linked to their package cache.
      // The selected path must still be a regular file without link redirects.
      if (!metadata.isFile() || metadata.isSymbolicLink() ||
          folded(await filesystem.realpath(pythonPath)) !== folded(pythonPath)) reject('PYTHON_IDENTITY_REJECTED', '明确的 Python 程序路径无法安全核对。');
    }
    const invoke = dependencies.invokeNative || (request => require('./pal-control-session.cjs').invokeNative(request,
      { ...(pythonPath ? { pythonPath } : {}), profileId: options.profileId }));
    const identified = await invoke({ operation: 'identify', pid: draft.pid, expectedExe: draft.executable });
    if (!identified?.ok || identified.code !== 'IDENTIFY_OK') {
      reject('CLAUDE_IDENTITY_REJECTED', '指定 Claude 原进程身份核对未通过。');
    }
    if (options.expectedCreatedAt !== undefined && identified.identity?.createdAt !== options.expectedCreatedAt) {
      reject('PROCESS_IDENTITY_MISMATCH', '发现后原 PID 的创建时间已变化，未保存其他进程的绑定。');
    }
    const binding = { ...draft, phase: 'read-only', createdAt: identified.identity?.createdAt };
    assertProcessSnapshot(binding, identified);
    if (options.profileId.includes('--') && windowProfileId(binding) !== options.profileId) {
      reject('CLAUDE_WINDOW_ID_MISMATCH', '窗口编号不属于此原进程，未保存绑定。');
    }
    const registryPath = path.join(binding.configDir, 'sessions', String(binding.pid) + '.json');
    const registry = await (dependencies.readRegistry || readRegistryFile)(registryPath, binding);
    if (registry?.pid !== binding.pid || registry.sessionId?.toLowerCase() !== binding.sessionId ||
        !['idle', 'busy', 'waiting'].includes(registry.status)) {
      reject('CLAUDE_REGISTRY_REJECTED', '指定进程、会话登记或运行状态不一致，未保存绑定。');
    }
    const source = { id: options.profileId, mode: 'console-input', binding,
      approvedConsolePids: [...options.approvedConsolePids] };
    const readSource = { ...template, id: options.profileId,
      label: claudeAccountLabel(options.profileId),
      provider: 'claude', mode: 'read-only', ...(pythonPath ? { pythonPath } : {}), binding };
    const nextSources = template ? sources.map(item => item.id === source.id ? readSource : item) : [...sources, readSource];
    const nextControls = [...controls.filter(item => item.id !== source.id), source];
    validateControlSources(nextControls, nextSources);
    const probed = await invoke({ operation: 'probe', pid: binding.pid, expectedExe: binding.executable,
      expectedCreatedAt: binding.createdAt, approvedConsolePids: source.approvedConsolePids });
    if (!probed?.ok || probed.code !== 'PROBE_OK' || !Array.isArray(probed.consolePids) ||
        probed.consolePids.length !== source.approvedConsolePids.length ||
        new Set(probed.consolePids).size !== probed.consolePids.length ||
        probed.consolePids.some(pid => !source.approvedConsolePids.includes(pid))) {
      reject('CLAUDE_CONSOLE_REJECTED', '控制台成员与明确指定列表不一致，未保存绑定。');
    }
    assertProcessSnapshot(binding, probed);
    // Registry is independent of the process identity; check it again after the
    // console probe so switching conversations during setup cannot be accepted.
    const currentRegistry = await (dependencies.readRegistry || readRegistryFile)(registryPath, binding);
    if (currentRegistry?.pid !== binding.pid || currentRegistry.sessionId?.toLowerCase() !== binding.sessionId ||
        !['idle', 'busy', 'waiting'].includes(currentRegistry.status)) {
      reject('CLAUDE_REGISTRY_REJECTED', '预检期间原会话登记发生变化，未保存绑定。');
    }
    if (options.apply) {
      await bindingStore.assertOwnLock(lock);
      const readNow = await readPrivateJsonSnapshot(projectRoot, 'read-sources.json', { optional: true });
      const controlNow = await readPrivateJsonSnapshot(projectRoot, 'control-sources.json', { optional: true });
      if (!sameSnapshot(before, readNow) || !sameSnapshot(controlBefore, controlNow)) {
        reject('CONFIG_CHANGED', '预检期间本地绑定配置发生变化，请重新核对。');
      }
      // A failure between these replacements leaves unmatched identities; the
      // service must refuse control until a complete matching pair is saved.
      // Both files must fit their read ceiling before either is replaced.
      privateJsonText({ version: 1, sources: nextSources }, 'read-sources.json');
      privateJsonText({ version: 1, sources: nextControls }, 'control-sources.json');
      await bindingStore.replaceJson(projectRoot, path.join(privateRoot, 'read-sources.json'), { version: 1, sources: nextSources });
      await bindingStore.assertOwnLock(lock);
      await bindingStore.replaceJson(projectRoot, path.join(privateRoot, 'control-sources.json'), { version: 1, sources: nextControls });
    }
    return { ok: true, code: options.apply ? 'CLAUDE_BINDING_SAVED' : 'CLAUDE_BINDING_CHECKED',
      profileId: options.profileId, pid: binding.pid, sessionId: binding.sessionId,
      executionStatus: currentRegistry.status, written: !!options.apply, restartRequired: !!options.apply,
      inputSent: false, networkChanged: false };
  } finally { if (lock) await bindingStore.releaseLock(lock); }
}


module.exports = { bindClaudeControl, parseArguments };
