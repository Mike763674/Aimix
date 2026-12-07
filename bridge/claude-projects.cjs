'use strict';
const { isClaudeProfileId, isInstalledWorkspace } = require('./claude-profile.cjs');

// Project metadata only: no credential files, prompts, model calls, AI launches,
// shell execution, or writes outside AImix's two explicit binding files.
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const os = require('node:os');
const { BridgeError } = require('./errors.cjs');
const { readPrivateJsonSnapshot } = require('./private-config.cjs');
const { validateControlSources } = require('./control-sources.cjs');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HASH = value => crypto.createHash('sha256').update(value).digest('hex');
const canonical = value => process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value);
const equal = (a, b) => canonical(a) === canonical(b);
const identity = stat => `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
const fail = (code, message, status = 409) => new BridgeError(code, message, status);
const plain = value => value && typeof value === 'object' && !Array.isArray(value);
const LIMITS = Object.freeze({ directories: 128, transcripts: 256, chunk: 32768, settings: 32768, scopes: 64 });
const SAFE_SETTINGS = new Set(['$schema', 'permissions', 'model', 'effortLevel', 'alwaysThinkingEnabled', 'language',
  'outputStyle', 'cleanupPeriodDays', 'plansDirectory', 'agent', 'spinnerTipsEnabled', 'spinnerVerbs',
  'showTurnDuration', 'theme', 'includeCoAuthoredBy', 'attribution', 'autoCompactWindow', 'includeGitInstructions']);
const unsafe = reason => ({ unsafe: true, reason });

function localPath(value) {
  if (typeof value !== 'string' || !value || !path.isAbsolute(value) || /^[\\/]{2}/.test(value) ||
      /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(value) || value.length > 2048 ||
      (process.platform === 'win32' && (!/^[a-z]:[\\/]/i.test(value) || /[<>"|?*]/.test(value) || value.slice(2).includes(':')))) {
    throw fail('PROJECT_PATH_INVALID', '项目必须是明确的本地目录。', 400);
  }
  return path.normalize(value);
}

async function directory(value) {
  const selected = localPath(value);
  const stat = await fs.lstat(selected);
  if (!stat.isDirectory() || stat.isSymbolicLink() || !equal(await fs.realpath(selected), selected)) {
    throw fail('PROJECT_PATH_UNSAFE', '项目目录不能经链接或别名跳转。');
  }
  return selected;
}

async function metadata(file, maxBytes, { optional = false, edges = false } = {}) {
  let handle;
  try {
    await directory(path.dirname(file));
    const before = await fs.lstat(file, { bigint: true });
    if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1n || !equal(await fs.realpath(file), file)) {
      throw fail('PROJECT_METADATA_UNSAFE', '项目元数据不能通过链接读取。');
    }
    if (!edges && before.size > BigInt(maxBytes)) throw fail('PROJECT_METADATA_TOO_LARGE', '项目元数据超过读取上限。');
    handle = await fs.open(file, 'r');
    const opened = await handle.stat({ bigint: true });
    if (identity(opened) !== identity(before) || !opened.isFile() || opened.nlink !== 1n) throw fail('PROJECT_METADATA_CHANGED', '项目元数据在读取期间发生变化。');
    const size = Number(opened.size);
    const head = Buffer.alloc(Math.min(size, maxBytes));
    const first = await handle.read(head, 0, head.length, 0);
    const parts = [head.subarray(0, first.bytesRead)];
    let tailOffset = 0;
    if (edges && size > maxBytes) {
      tailOffset = Math.max(maxBytes, size - maxBytes);
      const tail = Buffer.alloc(size - tailOffset);
      const last = await handle.read(tail, 0, tail.length, tailOffset);
      parts.push(tail.subarray(0, last.bytesRead));
    }
    const after = await fs.lstat(file, { bigint: true });
    if (identity(after) !== identity(opened) || after.size !== opened.size || after.mtimeNs !== opened.mtimeNs ||
        after.isSymbolicLink() || !equal(await fs.realpath(file), file)) throw fail('PROJECT_METADATA_CHANGED', '项目元数据在读取期间发生变化。');
    return { parts, tailOffset, size, mtimeMs: Number(opened.mtimeMs), digest: HASH(Buffer.concat(parts)) };
  } catch (error) {
    if (optional && ['ENOENT', 'ENOTDIR'].includes(error.code)) return null;
    if (error instanceof BridgeError) throw error;
    throw fail('PROJECT_METADATA_UNAVAILABLE', '项目元数据无法安全读取。');
  } finally { await handle?.close(); }
}

function recordMetadata(snapshot) {
  const result = { cwd: null, sessionIds: new Set() };
  for (let index = 0; index < snapshot.parts.length; index++) {
    let text = snapshot.parts[index].toString('utf8');
    if (index > 0 && snapshot.tailOffset > 0) text = text.slice(text.indexOf('\n') + 1);
    const rows = text.split('\n');
    if (index === 0 && snapshot.size > snapshot.parts[0].length) rows.pop();
    for (const row of rows) {
      if (!row.trim()) continue;
      let value;
      try { value = JSON.parse(row); } catch { continue; }
      if (!plain(value)) continue;
      if (typeof value.sessionId === 'string' && UUID.test(value.sessionId)) result.sessionIds.add(value.sessionId.toLowerCase());
      if (typeof value.cwd === 'string') {
        try { result.cwd = localPath(value.cwd); } catch { /* Do not return invalid metadata. */ }
      }
    }
  }
  return result;
}

async function listBounded(directoryPath, maximum) {
  const result = [];
  const reader = await fs.opendir(directoryPath);
  let truncated = false;
  try {
    for await (const entry of reader) {
      if (result.length >= maximum) { truncated = true; break; }
      result.push(entry);
    }
  } finally { await reader.close().catch(error => { if (error.code !== 'ERR_DIR_CLOSED') throw error; }); }
  return { entries: result, truncated };
}

function ancestors(target, boundary) {
  const values = [];
  let next = target;
  while (values.length < LIMITS.scopes) {
    values.push(next);
    if (boundary && equal(next, boundary)) return values;
    const parent = path.dirname(next);
    if (equal(parent, next)) return values;
    next = parent;
  }
  throw fail('PROJECT_SCOPE_LIMIT', '项目祖先目录过多，未自动切换。');
}

async function scopesFor(target, boundary) {
  if (boundary) {
    const relative = path.relative(boundary, target);
    if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) throw fail('PROJECT_SCOPE_LIMIT', '项目超出测试配置范围。');
  }
  const scopes = new Set(ancestors(await directory(target), boundary));
  // A linked worktree can load local project settings from the main checkout.
  // Resolve only its standard gitdir/commondir metadata; never run Git or hooks.
  for (const scope of [...scopes]) {
    const gitFile = path.join(scope, '.git');
    let stat;
    try { stat = await fs.lstat(gitFile); } catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    if (stat.isSymbolicLink()) throw fail('PROJECT_GIT_METADATA_UNSAFE', '项目 Git 元数据通过链接跳转，未自动切换。');
    if (stat.isDirectory()) { await directory(gitFile); continue; }
    const pointer = await metadata(gitFile, 8192);
    const match = /^gitdir:\s*([^\r\n]+)\s*$/i.exec(pointer.parts[0].toString('utf8').trim());
    if (!match) throw fail('PROJECT_GIT_METADATA_UNSAFE', '项目 Git 工作树来源无法核对。');
    const gitDir = await directory(path.resolve(scope, match[1]));
    const common = await metadata(path.join(gitDir, 'commondir'), 8192, { optional: true });
    const commonText = common?.parts[0].toString('utf8').trim();
    if (commonText && /[\r\n\u0000]/.test(commonText)) throw fail('PROJECT_GIT_METADATA_UNSAFE', '项目 Git 共同目录无效。');
    const commonDir = commonText ? await directory(path.resolve(gitDir, commonText)) : gitDir;
    if (path.basename(commonDir).toLowerCase() !== '.git') throw fail('PROJECT_GIT_METADATA_UNSAFE', '非标准 Git 共同目录无法确认项目配置范围。');
    for (const item of ancestors(path.dirname(commonDir), boundary)) scopes.add(item);
  }
  if (scopes.size > LIMITS.scopes) throw fail('PROJECT_SCOPE_LIMIT', '项目配置范围超过读取上限。');
  return [...scopes];
}

function settingsRisk(value) {
  if (!plain(value)) return unsafe('项目设置不是有效对象');
  if (Object.keys(value).some(key => !SAFE_SETTINGS.has(key))) return unsafe('项目设置包含环境变量、钩子、插件或其他运行配置');
  const permissions = value.permissions;
  if (permissions && (!plain(permissions) || (permissions.additionalDirectories !== undefined &&
      (!Array.isArray(permissions.additionalDirectories) || permissions.additionalDirectories.some(item => typeof item !== 'string' || /^[\\/]{2}/.test(item)))))) {
    return unsafe('项目附加目录配置无法确认');
  }
  return { unsafe: false, reason: null };
}

async function configuration(target, boundary) {
  const facts = new Map();
  for (const scope of await scopesFor(target, boundary)) {
    const claude = path.join(scope, '.claude');
    let claudeExists = false;
    try { await directory(claude); claudeExists = true; }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    for (const [file, kind] of [[path.join(scope, '.mcp.json'), 'mcp'],
      ...(claudeExists ? [[path.join(claude, 'settings.json'), 'settings'], [path.join(claude, 'settings.local.json'), 'settings']] : [])]) {
      const snapshot = await metadata(file, LIMITS.settings, { optional: true });
      if (!snapshot) continue;
      let value, risk;
      try { value = JSON.parse(snapshot.parts[0].toString('utf8')); }
      catch { risk = unsafe('项目配置不完整或无法解析'); }
      risk ||= kind === 'settings' ? settingsRisk(value) : (!plain(value) || Object.keys(value).some(key => key !== 'mcpServers') ||
        !plain(value.mcpServers || {}) || Object.keys(value.mcpServers || {}).length ? unsafe('项目会加载或移除 MCP 服务') : { unsafe: false });
      facts.set(canonical(file), { digest: snapshot.digest, ...risk });
    }
    for (const feature of [...(claudeExists ? [path.join(claude, 'hooks'), path.join(claude, 'plugins')] : []), path.join(scope, '.claude-plugin')]) {
      let stat;
      try { stat = await fs.lstat(feature, { bigint: true }); } catch (error) { if (error.code === 'ENOENT') continue; throw error; }
      if (!stat.isDirectory() || stat.isSymbolicLink() || !equal(await fs.realpath(feature), feature)) throw fail('PROJECT_CONFIG_UNSAFE', '项目插件或钩子目录无法安全核对。');
      facts.set(canonical(feature), { digest: HASH(identity(stat) + ':' + stat.mtimeNs), ...unsafe('项目包含插件或钩子目录') });
    }
  }
  return facts;
}

async function preflightProject(target, currentPath, { scopeBoundary } = {}) {
  const selected = await directory(target);
  const current = await directory(currentPath);
  if (equal(selected, current)) return { selectable: true, blockedReason: null };
  const [before, after] = await Promise.all([configuration(current, scopeBoundary), configuration(selected, scopeBoundary)]);
  for (const key of new Set([...before.keys(), ...after.keys()])) {
    const left = before.get(key), right = after.get(key);
    // Shared files with identical bytes do not newly alter the process. In
    // particular, a shared home ancestor must not disable all project choices.
    if (left?.digest === right?.digest) continue;
    if (left?.unsafe || right?.unsafe) return { selectable: false, blockedReason: (right?.reason || left?.reason) + '，为保持原 Claude 环境未自动切换。' };
  }
  return { selectable: true, blockedReason: null };
}

class ClaudeProjectCatalog {
  constructor({ binding, readRegistry, scopeBoundary, desktopPath } = {}) {
    if (!binding || !isClaudeProfileId(binding.profileId) || !UUID.test(binding.sessionId || '') ||
        !Number.isSafeInteger(binding.pid) || binding.pid <= 0) throw fail('PROJECT_BINDING_REQUIRED', '需要明确的 Claude 原进程绑定。', 403);
    this.binding = Object.freeze({ ...binding });
    this.root = path.join(localPath(binding.configDir), 'projects');
    this.readRegistry = readRegistry;
    // A dependency-injection seam for synthetic tests, never an HTTP field.
    this.scopeBoundary = scopeBoundary;
    this.previews = new Map();
    // Hosts with a redirected Desktop can supply their Known Folder path. The
    // ordinary local Desktop fallback does not read account or network state.
    this.desktopPath = localPath(desktopPath || path.join(os.homedir(), 'Desktop'));
  }

  projectId(cwd) { return 'project-' + HASH(this.binding.profileId + '\n' + canonical(this.binding.configDir) + '\n' + canonical(cwd)).slice(0, 32); }

  async registry() {
    let value;
    if (this.readRegistry) value = await this.readRegistry(this.binding);
    else {
      const snapshot = await metadata(path.join(this.binding.configDir, 'sessions', this.binding.pid + '.json'), LIMITS.settings);
      try { value = JSON.parse(snapshot.parts[0].toString('utf8')); } catch { throw fail('PROJECT_REGISTRY_INVALID', '原进程登记尚不完整。'); }
    }
    if (value?.pid !== this.binding.pid || value.sessionId?.toLowerCase() !== this.binding.sessionId.toLowerCase()) throw fail('PROJECT_REGISTRY_CHANGED', '原进程的会话登记已变化。');
    return { cwd: await directory(value.cwd), sessionId: this.binding.sessionId.toLowerCase() };
  }

  async entries() {
    await directory(this.root);
    const current = await this.registry();
    const directories = await listBounded(this.root, LIMITS.directories);
    let truncated = directories.truncated, scanned = 0;
    const currentDirectories = new Set();
    const projects = new Map();
    const add = (cwd, recordDirectory, lastUsedAt) => {
      const key = canonical(cwd), old = projects.get(key);
      if (!old || lastUsedAt >= old.lastUsedAt) projects.set(key, { id: this.projectId(cwd), name: path.basename(cwd) || cwd,
        path: cwd, current: equal(cwd, current.cwd), lastUsedAt, transcriptDirectory: recordDirectory });
    };
    add(current.cwd, null, 0);
    for (const entry of directories.entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      const recordDirectory = path.join(this.root, entry.name);
      try { await directory(recordDirectory); } catch { continue; }
      const files = await listBounded(recordDirectory, Math.max(1, LIMITS.transcripts - scanned));
      truncated ||= files.truncated;
      for (const file of files.entries) {
        if (!file.isFile() || file.isSymbolicLink() || !file.name.endsWith('.jsonl') || !UUID.test(file.name.slice(0, -6))) continue;
        if (++scanned > LIMITS.transcripts) { truncated = true; break; }
        try {
          const snapshot = await metadata(path.join(recordDirectory, file.name), LIMITS.chunk, { edges: true });
          const observed = recordMetadata(snapshot);
          const sessionId = file.name.slice(0, -6).toLowerCase();
          if (observed.sessionIds.size && (observed.sessionIds.size !== 1 || !observed.sessionIds.has(sessionId))) continue;
          const cwd = sessionId === current.sessionId ? current.cwd : observed.cwd;
          if (sessionId === current.sessionId) currentDirectories.add(canonical(recordDirectory));
          if (cwd) add(await directory(cwd), recordDirectory, Math.round(snapshot.mtimeMs));
        } catch { /* Invalid or unavailable history does not broaden scope. */ }
      }
      if (scanned >= LIMITS.transcripts) { truncated = true; break; }
    }
    for (const cwd of this.previews.values()) {
      if (projects.has(canonical(cwd))) continue;
      try { add(await directory(cwd), null, 0); } catch { /* Removed previews no longer authorize a target. */ }
    }
    const values = [...projects.values()].sort((a, b) => Number(b.current) - Number(a.current) || b.lastUsedAt - a.lastUsedAt || a.name.localeCompare(b.name));
    return { profileId: this.binding.profileId, currentPath: current.cwd,
      defaultPath: this.desktopPath.replace(/[\\/]+$/, '') + path.sep, projects: values, truncated,
      currentAmbiguous: currentDirectories.size > 1 };
  }

  async list() {
    const result = await this.entries();
    result.projects = await Promise.all(result.projects.map(async ({ transcriptDirectory, ...project }) => {
      let verdict;
      try { verdict = await preflightProject(project.path, result.currentPath, { scopeBoundary: this.scopeBoundary }); }
      catch { verdict = { selectable: false, blockedReason: '项目目录或配置无法安全核对，未自动切换。' }; }
      return { ...project, ...verdict };
    }));
    delete result.currentAmbiguous;
    return result;
  }

  async resolve(projectId) {
    if (typeof projectId !== 'string' || !/^project-[a-f0-9]{32}$/.test(projectId)) throw fail('INVALID_PROJECT_ID', '需要项目目录中的明确项目编号。', 400);
    const result = await this.entries();
    const selected = result.projects.find(item => item.id === projectId);
    if (!selected) throw fail('PROJECT_NOT_FOUND', '所选项目不在当前账户目录中。', 404);
    const verdict = await preflightProject(selected.path, result.currentPath, { scopeBoundary: this.scopeBoundary });
    if (!verdict.selectable) throw fail('PROJECT_ENVIRONMENT_CHANGE', verdict.blockedReason, 403);
    return { ...selected, ...verdict };
  }

  async preview(projectPath) {
    const selected = await directory(projectPath);
    const current = await this.registry();
    const verdict = await preflightProject(selected, current.cwd, { scopeBoundary: this.scopeBoundary });
    if (!verdict.selectable) throw fail('PROJECT_ENVIRONMENT_CHANGE', verdict.blockedReason, 403);
    const id = this.projectId(selected);
    if (!this.previews.has(id) && this.previews.size >= 64) throw fail('PROJECT_PREVIEW_LIMIT', '本次连接已添加过多项目，请重新选择近期项目。');
    this.previews.set(id, selected);
    return { id, name: path.basename(selected) || selected, path: selected, current: equal(selected, current.cwd),
      lastUsedAt: 0, selectable: true, blockedReason: null };
  }

  async resolveMovedTranscript(projectId, sessionId = this.binding.sessionId) {
    if (sessionId?.toLowerCase() !== this.binding.sessionId.toLowerCase()) throw fail('PROJECT_SESSION_MISMATCH', '只允许核对原进程当前会话。', 403);
    const selected = await this.resolve(projectId);
    if ((await this.entries()).currentAmbiguous) throw fail('PROJECT_SESSION_AMBIGUOUS', '原会话存在多个日志位置，未自动选择最新文件。');
    const registered = await this.registry();
    if (!equal(registered.cwd, selected.path) || !selected.transcriptDirectory) throw fail('PROJECT_MOVE_UNCONFIRMED', '原进程尚未确认切换到所选项目。');
    const file = path.join(selected.transcriptDirectory, sessionId.toLowerCase() + '.jsonl');
    const observed = recordMetadata(await metadata(file, LIMITS.chunk, { edges: true }));
    if (observed.sessionIds.size !== 1 || !observed.sessionIds.has(sessionId.toLowerCase())) throw fail('PROJECT_SESSION_MISMATCH', '迁移后的日志不属于原会话。');
    return file;
  }
}

async function commitMovedBinding(projectRoot, oldBinding, newSessionFile) {
  const { bindingStore } = require('./binding-store.cjs');
  const { assertPrivateDirectory } = require('./private-config.cjs');
  const { readSourcesFromValue } = require('./read-only-session.cjs');
  const { validatePalSelection } = require('./pal-preflight.cjs');
  const selected = await validatePalSelection({ pid: oldBinding.pid, createdAt: oldBinding.createdAt,
    executable: oldBinding.executable, configDir: oldBinding.configDir, sessionId: oldBinding.sessionId,
    sessionFile: newSessionFile }, { profileId: oldBinding.profileId });
  const privateRoot = await assertPrivateDirectory(projectRoot);
  const lock = await bindingStore.acquireLock(projectRoot, privateRoot);
  try {
    const read = await readPrivateJsonSnapshot(projectRoot, 'read-sources.json');
    const control = await readPrivateJsonSnapshot(projectRoot, 'control-sources.json');
    const installed = isInstalledWorkspace(projectRoot);
    const sources = readSourcesFromValue(read.value, installed), controls = bindingStore.controlSourcesFromSnapshot(control, installed);
    const matches = binding => plain(binding) && Object.keys(binding).length === Object.keys(oldBinding).length &&
      Object.keys(oldBinding).every(key => binding[key] === oldBinding[key]);
    if (sources.filter(item => item.id === oldBinding.profileId && matches(item.binding)).length !== 1 ||
        controls.filter(item => item.id === oldBinding.profileId && matches(item.binding)).length !== 1) throw fail('CONFIG_CHANGED', '项目切换期间 AImix 绑定已变化。');
    const nextSources = sources.map(item => item.id === oldBinding.profileId ? { ...item, binding: { ...selected } } : item);
    const nextControls = controls.map(item => item.id === oldBinding.profileId ? { ...item, binding: { ...selected } } : item);
    validateControlSources(nextControls, nextSources);
    await bindingStore.assertOwnLock(lock);
    const readNow = await readPrivateJsonSnapshot(projectRoot, 'read-sources.json');
    const controlNow = await readPrivateJsonSnapshot(projectRoot, 'control-sources.json');
    if (!readNow.bytes.equals(read.bytes) || !controlNow.bytes.equals(control.bytes)) throw fail('CONFIG_CHANGED', '项目切换期间 AImix 配置已变化。');
    await bindingStore.replaceJson(projectRoot, read.path, { version: 1, sources: nextSources });
    await bindingStore.assertOwnLock(lock);
    await bindingStore.replaceJson(projectRoot, control.path, { version: 1, sources: nextControls });
    return { ...selected };
  } finally { await bindingStore.releaseLock(lock); }
}

module.exports = { ClaudeProjectCatalog, preflightProject, commitMovedBinding,
  metadataAccess: Object.freeze({ directory, metadata, recordMetadata, listBounded, localPath }) };
