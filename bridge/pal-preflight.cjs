'use strict';

// Read-only validation of an explicitly selected Pal source. No discovery,
// transcript-content reads, process access, console attachment, or writes.
const fs = require('node:fs/promises');
const { win32: windowsPath } = require('node:path');

const PROFILE_ID = 'pal-cli-lab';
const { isIndependentClaudeAccount, isClaudeProfileId, claudePathForbiddenFor, matchesClaudeInstallation } = require('./claude-profile.cjs');
const PATH_FIELDS = ['executable', 'configDir', 'sessionFile'];
const DRAFT_FIELDS = [...PATH_FIELDS, 'sessionId', 'pid'];
const FINAL_FIELDS = [...DRAFT_FIELDS, 'createdAt'];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

class PalPreflightError extends Error {
  constructor(code, message, { field, causeCode, status = 400 } = {}) {
    super(message);
    this.name = 'PalPreflightError';
    this.code = code;
    this.status = status;
    if (field) this.field = field;
    if (causeCode) this.causeCode = causeCode;
  }
}

function fail(code, message, detail) {
  return new PalPreflightError(code, message, detail);
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function assertFields(value, fields) {
  if (!isObject(value)) throw fail('INVALID_SELECTION', '需要明确选择 Pal 程序、配置目录和会话文件。');
  if (Reflect.ownKeys(value).some(key => typeof key !== 'string' || !fields.includes(key))) {
    throw fail('UNEXPECTED_SELECTION_FIELD', '选择信息包含未允许的字段。');
  }
  if (fields.some(key => !Object.hasOwn(value, key))) {
    throw fail('INVALID_SELECTION', '选择信息缺少必要字段，不会自动猜测或选择会话。');
  }
}

function normalizeWindowsPath(value, field) {
  // Drive-qualified local paths only: do not resolve UNC shares, device paths,
  // rooted-but-drive-relative paths, environment variables, or URI schemes.
  if (typeof value !== 'string' || !/^[a-z]:[\\/]/i.test(value) ||
      /[\u0000-\u001f<>"|?*]/.test(value) || value.slice(2).includes(':')) {
    throw fail('INVALID_WINDOWS_PATH', '需要本地盘符开头的绝对 Windows 路径。', { field });
  }
  const segments = value.slice(3).split(/[\\/]/).filter(Boolean);
  if (segments.some(segment => segment === '..' || segment === '.')) {
    throw fail('PATH_TRAVERSAL', '路径不能包含父目录或当前目录跳转。', { field });
  }
  // Win32 strips trailing dots/spaces and treats these device names specially.
  // Reject those aliases before realpath can touch an unexpected location.
  if (segments.some(segment => /[. ]$/.test(segment) ||
      /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(segment))) {
    throw fail('INVALID_WINDOWS_PATH', '路径包含不允许的 Windows 名称别名。', { field });
  }
  const normalized = windowsPath.normalize(value);
  return normalized.length > 3 ? normalized.replace(/[\\/]+$/, '') : normalized;
}

function folded(value) {
  return value.toLowerCase();
}

function insideOrEqual(file, root) {
  const relative = windowsPath.relative(folded(root), folded(file));
  return relative === '' || (relative !== '..' && !relative.startsWith('..\\') && !windowsPath.isAbsolute(relative));
}

function assertUnprotected(file, field, protectedRoots, profileId = PROFILE_ID) {
  if (claudePathForbiddenFor(profileId, file) ||
      protectedRoots.some(root => insideOrEqual(file, root))) {
    throw fail('PROTECTED_PATH', '该路径属于保护范围，不能用于 Pal 接入。', { field, status: 403 });
  }
}

function normalizePid(value) {
  if (!Number.isSafeInteger(value) || value <= 0 || value > 0xffffffff) {
    throw fail('INVALID_PID', '进程编号必须是有效的正整数。');
  }
  return value;
}

function assertInstallation(profileId, selection) {
  if (!matchesClaudeInstallation(profileId, selection.executable, selection.configDir)) {
    throw fail('PROTECTED_PATH', '目标程序与配置不属于对应账号的独立 CLI 安装。', { status: 403 });
  }
}

function normalizeCreatedAt(value) {
  if (typeof value !== 'string' || value.length > 64 || !/^\d+$/.test(value) || BigInt(value) <= 0n) {
    throw fail('INVALID_CREATED_AT', '进程创建时间必须是真实的正数十进制字符串。');
  }
  return BigInt(value).toString();
}

function assertPathRelationship(paths, sessionId) {
  if (windowsPath.extname(paths.executable).toLowerCase() !== '.exe') {
    throw fail('INVALID_EXECUTABLE_PATH', '需要显式选择 Windows 可执行文件。', { field: 'executable' });
  }
  const sessionExtension = windowsPath.extname(paths.sessionFile);
  const projects = windowsPath.join(paths.configDir, 'projects');
  if (sessionExtension.toLowerCase() !== '.jsonl' || !insideOrEqual(paths.sessionFile, projects)) {
    throw fail('INVALID_SESSION_PATH', '会话必须是所选配置目录 projects 下的显式 JSONL 文件。', { field: 'sessionFile' });
  }
  const basename = windowsPath.basename(paths.sessionFile, sessionExtension);
  if (!UUID.test(basename) || folded(basename) !== sessionId) {
    throw fail('SESSION_ID_MISMATCH', '会话标识必须与所选 JSONL 文件名一致。', { field: 'sessionFile' });
  }
}

function parseSelection(selection, draft) {
  assertFields(selection, draft ? DRAFT_FIELDS : FINAL_FIELDS);
  const pid = normalizePid(selection.pid);
  const createdAt = draft ? undefined : normalizeCreatedAt(selection.createdAt);
  if (typeof selection.sessionId !== 'string' || !UUID.test(selection.sessionId)) {
    throw fail('INVALID_SESSION_ID', '会话标识必须是 36 位 UUID 格式。');
  }
  const sessionId = selection.sessionId.toLowerCase();
  const paths = {};
  for (const field of PATH_FIELDS) paths[field] = normalizeWindowsPath(selection[field], field);
  assertPathRelationship(paths, sessionId);
  return { ...paths, sessionId, pid, ...(draft ? {} : { createdAt }) };
}

function getOptions(options) {
  if (!isObject(options)) throw fail('INVALID_PREFLIGHT_OPTIONS', '预检选项无效。');
  if (options.pathFlavor !== undefined && options.pathFlavor !== 'win32' && options.pathFlavor !== windowsPath) {
    throw fail('INVALID_PREFLIGHT_OPTIONS', '此预检仅使用 Windows 路径规则。');
  }
  const profileId = options.profileId ?? PROFILE_ID;
  if (!isClaudeProfileId(profileId)) throw fail('PROTECTED_PROFILE', '只允许明确指定的 Claude Pal 或备用号 入口。', { status: 403 });
  const protectedRoots = options.protectedRoots ?? [];
  if (!Array.isArray(protectedRoots)) throw fail('INVALID_PREFLIGHT_OPTIONS', '保护根必须是已规范化路径的数组。');
  const roots = protectedRoots.map(root => {
    try { return normalizeWindowsPath(root, 'protectedRoots'); }
    catch { throw fail('INVALID_PREFLIGHT_OPTIONS', '保护根必须是明确的本地绝对 Windows 路径。'); }
  });
  const resolvePath = options.resolvePath ?? fs.realpath;
  const stat = options.stat ?? fs.stat;
  if (typeof resolvePath !== 'function' || typeof stat !== 'function') {
    throw fail('INVALID_PREFLIGHT_OPTIONS', '文件系统校验接口必须是函数。');
  }
  // readFile is deliberately unused, even if an implementation is injected.
  // Tests on other platforms must inject both metadata-only filesystem methods.
  if (process.platform !== 'win32' && (resolvePath === fs.realpath || stat === fs.stat)) {
    throw fail('UNSUPPORTED_PLATFORM', '真实预检仅支持 Windows；测试需要注入文件系统模拟。');
  }
  return { profileId, protectedRoots: roots, resolvePath, stat };
}

function fileError(error, field) {
  return fail(error?.code === 'ENOENT' || error?.code === 'ENOTDIR' ? 'PATH_NOT_FOUND' : 'PATH_UNAVAILABLE',
    '所选路径不存在或无法只读核对，不会创建或自动替换路径。',
    { field, causeCode: typeof error?.code === 'string' ? error.code : undefined, status: 409 });
}

async function validate(selection, options, draft) {
  const selected = parseSelection(selection, draft);
  const dependencies = getOptions(options);

  // Complete all lexical checks before the first filesystem call. Never call
  // realpath/stat on protectedRoots themselves: they are supplied canonical data.
  for (const field of PATH_FIELDS) assertUnprotected(selected[field], field, dependencies.protectedRoots, dependencies.profileId);
  assertInstallation(dependencies.profileId, selected);

  const resolved = {};
  for (const field of PATH_FIELDS) {
    let value;
    try { value = await dependencies.resolvePath(selected[field]); }
    catch (error) { throw fileError(error, field); }
    resolved[field] = normalizeWindowsPath(value, field);
    assertUnprotected(resolved[field], field, dependencies.protectedRoots, dependencies.profileId);
    if (isIndependentClaudeAccount(dependencies.profileId) && folded(resolved[field]) !== folded(selected[field])) throw fail('PROTECTED_PATH', '独立专线绑定不能通过别名跳转。', { status: 403 });
  }
  assertPathRelationship(resolved, selected.sessionId);
  assertInstallation(dependencies.profileId, resolved);

  // Only metadata is inspected after resolving and checking every selected path.
  for (const field of PATH_FIELDS) {
    let metadata;
    try { metadata = await dependencies.stat(resolved[field]); }
    catch (error) { throw fileError(error, field); }
    const expected = field === 'configDir' ? 'isDirectory' : 'isFile';
    if (!metadata || typeof metadata[expected] !== 'function' || metadata[expected]() !== true) {
      throw fail(field === 'configDir' ? 'NOT_A_DIRECTORY' : 'NOT_A_FILE',
        field === 'configDir' ? '所选配置路径必须是目录。' : '所选程序和会话路径必须是普通文件。', { field });
    }
    if (field === 'sessionFile' && metadata.nlink !== undefined && metadata.nlink !== 1 && metadata.nlink !== 1n) {
      throw fail('HARD_LINK_FORBIDDEN', '会话文件不能通过硬链接共享其它来源的数据。', { field, status: 403 });
    }
  }

  return Object.freeze({
    profileId: dependencies.profileId,
    phase: draft ? 'identity-pending' : 'read-only',
    pid: selected.pid,
    ...(draft ? {} : { createdAt: selected.createdAt }),
    executable: resolved.executable,
    configDir: resolved.configDir,
    sessionFile: resolved.sessionFile,
    sessionId: selected.sessionId
  });
}

async function validatePalDraft(selection, options = {}) {
  return validate(selection, options, true);
}

async function validatePalSelection(selection, options = {}) {
  return validate(selection, options, false);
}

// Pure comparison only: the caller supplies the native identity snapshot.
// No process probing, path resolution, file reads, or console operations occur.
function assertProcessSnapshot(binding, snapshot) {
  if (!isObject(binding) || !isClaudeProfileId(binding.profileId)) {
    throw fail('PROTECTED_PROFILE', '只允许核对 Pal 实验入口的绑定。', { status: 403 });
  }
  if (binding.phase !== 'read-only') {
    throw fail('READ_ONLY_BINDING_REQUIRED', '需要完成身份预检的只读绑定。', { status: 403 });
  }
  assertFields(binding, ['profileId', 'phase', ...FINAL_FIELDS]);
  const selected = parseSelection(Object.fromEntries(FINAL_FIELDS.map(field => [field, binding[field]])), false);
  for (const field of PATH_FIELDS) assertUnprotected(selected[field], field, [], binding.profileId);
  assertInstallation(binding.profileId, selected);
  if (!isObject(snapshot) || !isObject(snapshot.identity) || snapshot.alive === false) {
    throw fail('INVALID_PROCESS_SNAPSHOT', '需要有效的原生进程身份快照。', { status: 409 });
  }
  let actualPid;
  let actualCreatedAt;
  let actualExe;
  try {
    actualPid = normalizePid(snapshot.pid);
    actualCreatedAt = normalizeCreatedAt(snapshot.identity.createdAt);
    actualExe = normalizeWindowsPath(snapshot.identity.exe, 'executable');
  } catch {
    throw fail('INVALID_PROCESS_SNAPSHOT', '原生进程身份快照格式无效。', { status: 409 });
  }
  assertUnprotected(actualExe, 'executable', [], binding.profileId);
  if (selected.pid !== actualPid || selected.createdAt !== actualCreatedAt || folded(selected.executable) !== folded(actualExe)) {
    throw fail('PROCESS_IDENTITY_MISMATCH', '进程编号、创建时间或程序路径已变化，不能继续绑定。', { status: 409 });
  }
  return binding;
}

async function validatePendingSelection(selection, options = {}) {
  assertFields(selection, FINAL_FIELDS);
  if (selection.sessionFile !== null || !UUID.test(selection.sessionId || '')) throw fail('INVALID_PENDING_SESSION', '待首日志绑定只能指定确切 UUID，不能指定替代日志。');
  const dependencies = getOptions(options);
  const result = { profileId: dependencies.profileId, phase: 'awaiting-transcript', pid: normalizePid(selection.pid),
    createdAt: normalizeCreatedAt(selection.createdAt), sessionId: selection.sessionId.toLowerCase(), sessionFile: null };
  assertInstallation(dependencies.profileId, selection);
  for (const field of ['executable', 'configDir']) {
    const selected = normalizeWindowsPath(selection[field], field);
    assertUnprotected(selected, field, dependencies.protectedRoots, dependencies.profileId);
    const resolved = normalizeWindowsPath(await dependencies.resolvePath(selected), field);
    assertUnprotected(resolved, field, dependencies.protectedRoots, dependencies.profileId);
    if (isIndependentClaudeAccount(dependencies.profileId) && folded(resolved) !== folded(selected)) throw fail('PROTECTED_PATH', '独立专线绑定不能通过别名跳转。', { status: 403 });
    const metadata = await dependencies.stat(resolved);
    if (!(field === 'configDir' ? metadata.isDirectory() : metadata.isFile())) throw fail('INVALID_PENDING_SESSION', '原程序或配置目录无法核对。');
    result[field] = resolved;
  }
  if (windowsPath.basename(result.executable).toLowerCase() !== 'claude.exe') throw fail('INVALID_PENDING_SESSION', '待首日志入口必须是原 Claude CLI。');
  return Object.freeze(result);
}

function assertPendingProcessSnapshot(binding, snapshot) {
  if (binding?.phase === 'read-only') return assertProcessSnapshot(binding, snapshot);
  if (!isObject(binding) || !isClaudeProfileId(binding.profileId) || binding.phase !== 'awaiting-transcript' || binding.sessionFile !== null ||
      !UUID.test(binding.sessionId || '')) throw fail('INVALID_PENDING_SESSION', '待首日志身份无效。');
  assertFields(binding, ['profileId', 'phase', ...FINAL_FIELDS]);
  const pid = normalizePid(binding.pid), createdAt = normalizeCreatedAt(binding.createdAt);
  const executable = normalizeWindowsPath(binding.executable, 'executable');
  assertUnprotected(executable, 'executable', [], binding.profileId);
  assertUnprotected(normalizeWindowsPath(binding.configDir, 'configDir'), 'configDir', [], binding.profileId);
  assertInstallation(binding.profileId, binding);
  if (!isObject(snapshot) || snapshot.alive === false || snapshot.pid !== pid || !isObject(snapshot.identity) ||
      normalizeCreatedAt(snapshot.identity.createdAt) !== createdAt || folded(normalizeWindowsPath(snapshot.identity.exe, 'executable')) !== folded(executable)) {
    throw fail('PROCESS_IDENTITY_MISMATCH', '待首日志的原进程身份已变化。', { status: 409 });
  }
  return binding;
}

module.exports = Object.freeze({ validatePalDraft, validatePalSelection, validatePendingSelection, assertProcessSnapshot, assertPendingProcessSnapshot, PalPreflightError });
