'use strict';

// Local explicit rebinding only. No thread send/stop, process discovery, router
// creation, AI restart, or modification of AI/network configuration.
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const { PYTHON_FLAGS } = require('./native-runner.cjs');
const { promisify } = require('node:util');
const { BridgeError } = require('./errors.cjs');
const { assertOwnLock, releaseLock, acquireLock: acquireStoreLock } = require('./binding-store.cjs');
const { assertPrivateDirectory, readPrivateJsonSnapshot } = require('./private-config.cjs');
const { readSourcesFromValue } = require('./read-only-session.cjs');
const { validateCodexDesktopConfig } = require('./codex-desktop-manager.cjs');
const { invokeCodexTurnControl, validateCodexTurnControlRequest } = require('./codex-turn-control.cjs');

const PROJECT = path.resolve(__dirname, '..');
const executeFile = promisify(execFile);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PIPE_PREFIX = '\\\\.\\pipe\\codex-app-tools-';
const CONFIG_NAME = 'codex-desktop.json';
const LOCK_NAME = 'codex-desktop-binding.lock';
const reject = (code, message, status = 409) => { throw new BridgeError(code, message, status); };
const samePath = (a, b) => path.win32.normalize(a).toLowerCase() === path.win32.normalize(b).toLowerCase();
const identity = stat => `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
const protectedPath = value => typeof value === 'string' && value.split(/[\\/]/).some(part => /^claude(?:$|[._-]|code|network)/i.test(part));

function parseArguments(args) {
  const options = { apply: false, pythonPath: 'python' };
  const seen = new Set();
  const flags = { '--pid': 'pid', '--exe': 'executable', '--python': 'pythonPath' };
  for (let index = 0; index < args.length; index++) {
    const flag = args[index];
    if (seen.has(flag)) reject('INVALID_ARGUMENTS', '同一参数不能重复。', 400);
    seen.add(flag);
    if (flag === '--apply') { options.apply = true; continue; }
    if (!flags[flag] || !args[index + 1] || args[index + 1].startsWith('--')) {
      reject('INVALID_ARGUMENTS', '必须明确指定 --pid、--exe；可选 --python 和 --apply。', 400);
    }
    options[flags[flag]] = args[++index];
  }
  if (!/^[1-9]\d{0,9}$/.test(options.pid || '') || !options.executable) {
    reject('INVALID_ARGUMENTS', '需要明确的 Codex 桌面 PID 与程序绝对路径。', 400);
  }
  options.pid = Number(options.pid);
  if (!Number.isSafeInteger(options.pid) || options.pid >= 0xffffffff) reject('INVALID_ARGUMENTS', 'PID 无效。', 400);
  return options;
}

function environmentBinding(env, options) {
  const pipePath = env?.CODEX_APP_TOOLS_PIPE_PATH;
  const callerThreadId = env?.CODEX_THREAD_ID;
  if (typeof pipePath !== 'string' || !pipePath.startsWith(PIPE_PREFIX) || !UUID.test(pipePath.slice(PIPE_PREFIX.length)) ||
      typeof callerThreadId !== 'string' || !UUID.test(callerThreadId)) {
    reject('CODEX_ENVIRONMENT_REQUIRED', '请在当前 Codex 执行环境中运行；需要 CODEX_APP_TOOLS_PIPE_PATH 和 CODEX_THREAD_ID，不会猜测管道或扫描进程。', 400);
  }
  const binding = { pid: options.pid, executable: options.executable, appToolsPipePath: pipePath,
    ...(options.expectedCreatedAt !== undefined ? { createdAt: options.expectedCreatedAt } : {}) };
  try { validateCodexTurnControlRequest({ operation: 'identify', binding }); }
  catch { reject('INVALID_CODEX_SELECTION', '只允许明确指定的 Codex 桌面 PID 与程序绝对路径。', 400); }
  return { pipePath, callerThreadId: callerThreadId.toLowerCase(), binding };
}

async function resolvePythonPath(selected = 'python') {
  if (typeof selected !== 'string' || !selected || selected.length > 32760 || /[\u0000-\u001f]/.test(selected) || protectedPath(selected) ||
      (selected !== 'python' && !path.isAbsolute(selected))) {
    reject('INVALID_PYTHON_PATH', 'Python 必须为默认 python 或明确的本机绝对路径。', 400);
  }
  const isPythonName = value => /^python(?:\d+(?:\.\d+)*)?(?:\.exe)?$/i.test(path.basename(value));
  if (path.isAbsolute(selected)) {
    if (selected.startsWith('\\\\') || !isPythonName(selected)) reject('INVALID_PYTHON_PATH', '请指定 Python 解释器程序，不能用其他程序代替。', 400);
    return path.resolve(selected);
  }
  try {
    // Resolves only this selected interpreter, never an AI or its environment.
    const { stdout, stderr } = await executeFile(selected, [...PYTHON_FLAGS, '-c', 'import json, sys; print(json.dumps({"executable": sys.executable}))'], {
      windowsHide: true, shell: false, timeout: 5000, maxBuffer: 32768, encoding: 'utf8', cwd: __dirname
    });
    const value = JSON.parse(stdout);
    if (stderr || typeof value.executable !== 'string' || !path.isAbsolute(value.executable) ||
        value.executable.startsWith('\\\\') || !isPythonName(value.executable) || protectedPath(value.executable) || /[\u0000-\u001f]/.test(value.executable)) throw new Error('invalid interpreter');
    return path.resolve(value.executable);
  } catch { reject('PYTHON_UNAVAILABLE', '无法确定 Python 解释器；请用 --python 指定已有解释器绝对路径。'); }
}

async function snapshot(projectRoot, name, optional = false) {
  const value = await readPrivateJsonSnapshot(projectRoot, name, { optional });
  if (!value) return null;
  const stat = await fs.lstat(value.path, { bigint: true });
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1n) reject('PRIVATE_CONFIG_CHANGED', '配置身份发生变化。');
  return { ...value, fileIdentity: identity(stat), mtimeNs: stat.mtimeNs };
}

function snapshotsEqual(a, b) {
  return a === null ? b === null : b !== null && a.fileIdentity === b.fileIdentity && a.mtimeNs === b.mtimeNs && a.bytes.equals(b.bytes);
}

async function assertUnchanged(projectRoot, before, oldConfig) {
  const sourceNow = await snapshot(projectRoot, 'read-sources.json');
  const configNow = await snapshot(projectRoot, CONFIG_NAME, true);
  if (!snapshotsEqual(before, sourceNow) || !snapshotsEqual(oldConfig, configNow)) {
    reject('CONFIG_CHANGED', '预检期间本地来源或桌面绑定发生变化，请重新核对。');
  }
}

async function saveConfig(projectRoot, privateRoot, config, before, oldConfig, lock, rename = fs.rename) {
  const target = path.join(privateRoot, CONFIG_NAME);
  const temporary = target + '.' + crypto.randomUUID() + '.tmp';
  let handle, temporaryIdentity;
  try {
    await assertOwnLock(lock);
    await assertUnchanged(projectRoot, before, oldConfig);
    handle = await fs.open(temporary, 'wx', 0o600);
    temporaryIdentity = identity(await handle.stat({ bigint: true }));
    await handle.writeFile(JSON.stringify(config, null, 2) + '\n', 'utf8');
    await handle.sync();
    await handle.close(); handle = null;
    await assertOwnLock(lock);
    await assertUnchanged(projectRoot, before, oldConfig);
    const stat = await fs.lstat(temporary, { bigint: true });
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1n || identity(stat) !== temporaryIdentity) {
      reject('CONFIG_TEMP_CHANGED', '临时绑定文件发生变化，未提交。');
    }
    await rename(temporary, target);
  } finally {
    await handle?.close();
    if (temporaryIdentity) {
      await assertPrivateDirectory(projectRoot);
      try {
        const stat = await fs.lstat(temporary, { bigint: true });
        if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1n || identity(stat) !== temporaryIdentity) {
          reject('CONFIG_TEMP_CHANGED', '临时绑定文件不再属于本次操作，未删除。');
        }
        await fs.unlink(temporary);
      } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
  }
}

function assertIdentified(result, binding) {
  if (!result?.ok || typeof result.coordinationAvailable !== 'boolean' ||
      result.code !== (result.coordinationAvailable ? 'CODEX_IDENTITY_VERIFIED' : 'CODEX_READ_IDENTITY_VERIFIED') ||
      result.uncertain !== false || result.acknowledged !== false ||
      result.identity?.pid !== binding.pid || typeof result.identity?.exe !== 'string' || !samePath(result.identity.exe, binding.executable) ||
      typeof result.identity?.createdAt !== 'string' || !/^[1-9]\d{0,19}$/.test(result.identity.createdAt) ||
      (binding.createdAt !== undefined && binding.createdAt !== result.identity.createdAt)) {
    reject('CODEX_IDENTITY_REJECTED', '原桌面进程与管道身份未通过核对，未保存绑定。');
  }
  return result.identity.createdAt;
}

async function bindCodexDesktop(options, dependencies = {}) {
  if (!options || typeof options !== 'object' || Array.isArray(options) ||
      Object.keys(options).some(k => !['pid', 'executable', 'expectedCreatedAt', 'pythonPath', 'apply', 'projectRoot'].includes(k)) ||
      (options.apply !== undefined && typeof options.apply !== 'boolean')) reject('INVALID_ARGUMENTS', '绑定参数无效。', 400);
  const selected = environmentBinding(dependencies.env ?? process.env, options);
  const projectRoot = path.resolve(options.projectRoot || PROJECT);
  const privateRoot = await assertPrivateDirectory(projectRoot);
  const lock = options.apply ? await acquireStoreLock(projectRoot, privateRoot, { name: LOCK_NAME,
    busy: '已有 Codex 绑定事务或遗留锁，不会抢占或删除。', writeFailure: '无法创建项目绑定事务锁。' }) : null;
  try {
    const before = await snapshot(projectRoot, 'read-sources.json');
    const oldConfig = await snapshot(projectRoot, CONFIG_NAME, true);
    if (oldConfig) validateCodexDesktopConfig(oldConfig.value);
    const sources = readSourcesFromValue(before.value).filter(source => source?.id === 'codex-local');
    if (sources.length !== 1 || sources[0].provider !== 'codex' || sources[0].mode !== 'read-only' ||
        typeof sources[0].root !== 'string' || protectedPath(sources[0].root)) {
      reject('CODEX_SOURCE_REQUIRED', '需要已有且唯一明确的 codex-local 只读来源，不会推测会话目录。', 400);
    }
    const pythonPath = await (dependencies.resolvePythonPath || resolvePythonPath)(options.pythonPath || 'python');
    const draft = { version: 1, enabled: true, callerThreadId: selected.callerThreadId, pipePath: selected.pipePath,
      transcriptRoot: sources[0].root, pythonPath, binding: { ...selected.binding, createdAt: '1' },
      unlockedThreadIds: oldConfig?.value.unlockedThreadIds || [], preferredThreadId: oldConfig?.value.preferredThreadId || null };
    // Validate path/platform policy before asking even a read-only native helper.
    validateCodexDesktopConfig(draft);
    const invoke = dependencies.invokeNative || invokeCodexTurnControl;
    const first = await invoke({ operation: 'identifyRead', binding: selected.binding }, { pythonPath });
    const createdAt = assertIdentified(first, selected.binding);
    const config = validateCodexDesktopConfig({ ...draft, binding: { ...selected.binding, createdAt } });
    // Pin the newly obtained creation time before committing the binding.
    const confirmed = await invoke({ operation: 'identifyRead', binding: config.binding }, { pythonPath });
    assertIdentified(confirmed, config.binding);
    await assertUnchanged(projectRoot, before, oldConfig);
    if (options.apply) await saveConfig(projectRoot, privateRoot, config, before, oldConfig, lock, dependencies.rename);
    return { ok: true, code: options.apply ? 'CODEX_BINDING_SAVED' : 'CODEX_BINDING_CHECKED',
      pid: config.binding.pid, createdAt, coordinationAvailable: confirmed.coordinationAvailable,
      configVersion: 1, written: !!options.apply, restartRequired: !!options.apply,
      inputSent: false, stopRequested: false, networkChanged: false };
  } finally { if (lock) await releaseLock(lock); }
}


module.exports = { bindCodexDesktop, parseArguments, resolvePythonPath };
