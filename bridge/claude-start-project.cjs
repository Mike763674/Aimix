'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { BridgeError } = require('./errors.cjs');
const { preflightProject, metadataAccess } = require('./claude-projects.cjs');
const { isActiveClaudeAccount, isIndependentClaudeAccount } = require('./claude-profile.cjs');
const plain = value => value && typeof value === 'object' && !Array.isArray(value);
const error = (code, message, status = 400) => new BridgeError(code, message, status);
const same = (left, right) => path.resolve(left).toLowerCase() === path.resolve(right).toLowerCase();

function startupProjectMode(source) {
  if (!isIndependentClaudeAccount(source?.id)) return 'desktop';
  return source.projectArgument === '-ProjectPath' ? 'existing-desktop' : 'fixed';
}

function selection(source, project, { desktopPath = path.join(os.homedir(), 'Desktop'), trustSelectedProject = false } = {}) {
  if (!source?.defaultProject || !isActiveClaudeAccount(source.id)) throw error('APP_PROJECT_UNAVAILABLE', '此应用不支持 Claude 启动项目选择。');
  if (typeof trustSelectedProject !== 'boolean') throw error('PROJECT_TRUST_INVALID', '项目信任选项无效。');
  if (!plain(project) || !['default', 'desktop', 'existing-desktop'].includes(project.mode) || Object.keys(project).some(key => !['mode', 'name'].includes(key))) throw error('START_PROJECT_INVALID', '请选择默认项目或桌面项目。');
  const base = metadataAccess.localPath(desktopPath);
  if (project.mode === 'default') {
    if (Object.hasOwn(project, 'name')) throw error('START_PROJECT_INVALID', '默认项目不接受另一个目录名称。');
    return { mode: 'default', path: metadataAccess.localPath(source.defaultProject), desktopPath: base, trustSelectedProject };
  }
  const projectSelection = startupProjectMode(source);
  if (projectSelection === 'fixed') throw error('APP_PROJECT_FIXED', '此专线的原快捷方式只支持在默认项目中启动。');
  if (projectSelection === 'existing-desktop' && project.mode !== 'existing-desktop') throw error('START_PROJECT_INVALID', '请选择桌面第一层已有的文件夹。');
  if (typeof project.name !== 'string' || !project.name || project.name.length > 480 || /^[\\/]/.test(project.name) || /[<>:"|?*\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(project.name)) throw error('START_PROJECT_INVALID', '请填写桌面下的项目文件夹名。');
  const parts = project.name.split(/[\\/]/);
  if (project.mode === 'existing-desktop' && parts.length !== 1) throw error('START_PROJECT_INVALID', '请选择桌面第一层已有的文件夹。');
  if (parts.some(part => !part || part === '.' || part === '..' || /[ .]$/.test(part) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))) throw error('START_PROJECT_INVALID', '项目名不能跳出桌面或使用系统保留名称。');
  const selected = path.resolve(base, ...parts);
  const relative = path.relative(base, selected);
  if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) throw error('START_PROJECT_OUTSIDE_DESKTOP', '所选项目必须位于桌面目录内。');
  return { mode: project.mode, path: selected, desktopPath: base, trustSelectedProject };
}

async function ensureDirectoryTree(target, base) {
  await metadataAccess.directory(base);
  const relative = path.relative(base, target);
  if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) throw error('START_PROJECT_OUTSIDE_DESKTOP', '不能创建桌面以外的项目。');
  let current = base, created = false;
  for (const segment of relative.split(path.sep)) {
    await metadataAccess.directory(current);
    current = path.join(current, segment);
    try { await metadataAccess.directory(current); }
    catch (failure) {
      if (failure.code !== 'ENOENT') throw failure;
      try { await fs.mkdir(current); created = true; }
      catch (failure) { if (failure.code !== 'EEXIST') throw failure; }
      await metadataAccess.directory(current);
    }
  }
  return created;
}

async function prepareSelection(source, selected, { scopeBoundary } = {}) {
  let created = false;
  if (selected.mode === 'desktop') created = await ensureDirectoryTree(selected.path, selected.desktopPath);
  else if (selected.mode === 'existing-desktop') {
    await metadataAccess.directory(selected.desktopPath);
    try { await metadataAccess.directory(selected.path); }
    catch (failure) {
      if (failure.code === 'ENOENT') throw error('START_PROJECT_MISSING', '所选桌面文件夹已不存在，请重新选择。', 409);
      throw failure;
    }
  } else await metadataAccess.directory(selected.path);
  const verdict = await preflightProject(selected.path, source.defaultProject, { scopeBoundary });
  if (!verdict.selectable) throw error('PROJECT_ENVIRONMENT_CHANGE', verdict.blockedReason, 403);
  if (!same(await fs.realpath(selected.path), selected.path)) throw error('PROJECT_PATH_UNSAFE', '项目路径发生变化，未启动 Claude。', 409);
  return { ...selected, created };
}

async function listDesktopFolders(source, desktopPath) {
  let entries;
  try {
    const base = await metadataAccess.directory(desktopPath);
    entries = await fs.readdir(base, { withFileTypes: true });
  } catch (failure) {
    if (failure instanceof BridgeError || ['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(failure.code)) return null;
    throw failure;
  }
  const names = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    try {
      const selected = selection(source, { mode: 'existing-desktop', name: entry.name }, { desktopPath });
      await prepareSelection(source, selected);
      names.push(entry.name);
    } catch (failure) {
      // A moved, inaccessible or environment-changing project cannot be offered.
      if (!(failure instanceof BridgeError) && !['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(failure.code)) throw failure;
    }
  }
  return names.sort((left, right) => left.localeCompare(right, 'zh-CN', { numeric: true }));
}

module.exports = { startupProjectMode, selection, prepareSelection, listDesktopFolders };
