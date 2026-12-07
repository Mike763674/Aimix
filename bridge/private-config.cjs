'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { BridgeError } = require('./errors.cjs');

const MAX_BYTES = 32768;
// Window bindings gain one record (~0.9 KB) per opened Claude window. Exited
// windows are retired automatically, but these two files keep a larger,
// still bounded, ceiling so a busy week cannot lock the bridge out of them.
const SOURCE_CONFIG_BYTES = 256 * 1024;
const LARGE_CONFIGS = new Set(['read-sources.json', 'control-sources.json']);
const MAX_ALLOWED_BYTES = SOURCE_CONFIG_BYTES;
const defaultLimit = relativePath => LARGE_CONFIGS.has(String(relativePath).split(/[\\/]/).join('/')) ? SOURCE_CONFIG_BYTES : MAX_BYTES;
const { isProtectedClaudePath: protectedPath } = require('./claude-profile.cjs');
const samePath = (left, right) => process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
const error = (code, message, status = 409) => new BridgeError(code, message, status);
const identity = stat => stat.dev + ':' + stat.ino + ':' + stat.birthtimeNs;

function relativeParts(value, allowEmpty = false) {
  if (typeof value !== 'string' || (!value && !allowEmpty) || path.isAbsolute(value) || path.win32.isAbsolute(value) ||
      /[\u0000-\u001f<>:"|?*]/.test(value) || protectedPath(value)) {
    throw error('PRIVATE_CONFIG_PATH', '配置必须位于本项目的普通私有路径。', 403);
  }
  const parts = value ? value.split(/[\\/]/) : [];
  if (parts.some(part => !part || part === '.' || part === '..' || /[. ]$/.test(part) ||
      /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))) {
    throw error('PRIVATE_CONFIG_PATH', '配置路径不能跳转或使用名称别名。', 403);
  }
  return parts;
}

async function plainDirectory(directory, project = false) {
  if (protectedPath(directory)) throw error('PRIVATE_CONFIG_PROTECTED', '保护路径不能作为项目配置目录。', 403);
  let metadata;
  try { metadata = await fs.lstat(directory, { bigint: true }); }
  catch (failure) {
    if (failure.code === 'ENOENT') throw error(project ? 'PRIVATE_PROJECT_MISSING' : 'PRIVATE_CONFIG_NOT_FOUND', '本地私有配置目录尚不存在。');
    throw error('PRIVATE_CONFIG_UNAVAILABLE', '无法核对本地私有配置目录。');
  }
  if (!metadata.isDirectory() || metadata.isSymbolicLink()) throw error('PRIVATE_CONFIG_PATH', '私有配置目录不能是链接或非目录。', 403);
  const real = await fs.realpath(directory);
  if (protectedPath(real) || !samePath(real, directory)) throw error('PRIVATE_CONFIG_PATH', '私有配置目录不能经别名跳转。', 403);
  return metadata;
}

async function assertPrivateDirectory(projectRoot, relativeDirectory = '') {
  if (typeof projectRoot !== 'string' || !path.isAbsolute(projectRoot) || projectRoot.includes('\0') || protectedPath(projectRoot)) {
    throw error('PRIVATE_CONFIG_PROTECTED', '需要明确的非保护项目目录。', 403);
  }
  const root = path.resolve(projectRoot);
  const parts = relativeParts(relativeDirectory, true);
  await plainDirectory(root, true);
  let directory = root;
  for (const part of ['.aimix-local', ...parts]) {
    directory = path.join(directory, part);
    await plainDirectory(directory);
  }
  return directory;
}

async function readPrivateJsonSnapshot(projectRoot, relativePath, { optional = false, maxBytes = defaultLimit(relativePath) } = {}) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > MAX_ALLOWED_BYTES) throw error('PRIVATE_CONFIG_LIMIT', '配置读取上限必须在 1 到 262144 字节之间。', 400);
  const parts = relativeParts(relativePath);
  if (path.extname(parts.at(-1)).toLowerCase() !== '.json') throw error('PRIVATE_CONFIG_PATH', '此接口只读取明确的 JSON 配置。', 403);
  let handle;
  try {
    const directory = await assertPrivateDirectory(projectRoot, parts.slice(0, -1).join(path.sep));
    const file = path.join(directory, parts.at(-1));
    let before;
    try { before = await fs.lstat(file, { bigint: true }); }
    catch (failure) {
      if (failure.code === 'ENOENT') throw error('PRIVATE_CONFIG_NOT_FOUND', '本地配置文件尚不存在。');
      throw failure;
    }
    if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1n) throw error('PRIVATE_CONFIG_PATH', '配置文件必须是普通文件，不能使用链接。', 403);
    if (before.size > BigInt(maxBytes)) throw error('PRIVATE_CONFIG_TOO_LARGE', '本地配置超过读取上限。', 413);
    const real = await fs.realpath(file);
    if (protectedPath(real) || !samePath(real, file)) throw error('PRIVATE_CONFIG_PATH', '配置文件不能经别名跳转。', 403);
    handle = await fs.open(real, 'r');
    const opened = await handle.stat({ bigint: true });
    await assertPrivateDirectory(projectRoot, parts.slice(0, -1).join(path.sep));
    const after = await fs.lstat(file, { bigint: true });
    const finalPath = await fs.realpath(file);
    if (!opened.isFile() || opened.nlink !== 1n || after.isSymbolicLink() || !after.isFile() || after.nlink !== 1n ||
        identity(before) !== identity(opened) || identity(opened) !== identity(after) ||
        !samePath(finalPath, file) || protectedPath(finalPath)) {
      throw error('PRIVATE_CONFIG_CHANGED', '配置文件在核对期间发生变化。');
    }
    if (opened.size > BigInt(maxBytes)) throw error('PRIVATE_CONFIG_TOO_LARGE', '本地配置超过读取上限。', 413);
    const buffer = Buffer.alloc(maxBytes + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const finished = await handle.stat({ bigint: true });
    if (bytesRead > maxBytes || finished.size > BigInt(maxBytes)) throw error('PRIVATE_CONFIG_TOO_LARGE', '本地配置超过读取上限。', 413);
    if (identity(opened) !== identity(finished) || opened.size !== finished.size || opened.mtimeNs !== finished.mtimeNs) {
      throw error('PRIVATE_CONFIG_CHANGED', '配置文件在读取期间发生变化。');
    }
    const bytes = Buffer.from(buffer.subarray(0, bytesRead));
    let value;
    try { value = JSON.parse(bytes.toString('utf8')); }
    catch { throw error('PRIVATE_CONFIG_INVALID', '本地配置不是完整的有效 JSON。', 400); }
    return Object.freeze({ path: file, bytes, value });
  } catch (failure) {
    if (optional && failure.code === 'PRIVATE_CONFIG_NOT_FOUND') return null;
    if (failure instanceof BridgeError) throw failure;
    throw error('PRIVATE_CONFIG_UNAVAILABLE', '本地配置无法安全读取。');
  } finally { await handle?.close(); }
}

// The bytes replacePrivateJson writes for this value (indented when that
// fits, otherwise compact), or PRIVATE_CONFIG_TOO_LARGE. Callers that replace
// two files as a pair check both before writing either.
function privateJsonText(value, relativePath, maxBytes = defaultLimit(relativePath)) {
  let text = JSON.stringify(value, null, 2) + '\n';
  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    text = JSON.stringify(value) + '\n';
    if (Buffer.byteLength(text, 'utf8') > maxBytes) throw error('PRIVATE_CONFIG_TOO_LARGE', '本地配置超过写入上限。', 413);
  }
  return text;
}

// The write ceiling matches what readPrivateJsonSnapshot can read back, so a
// file is never written in a size that would lock its own reader out.
async function replacePrivateJson(projectRoot, file, value, { maxBytes } = {}) {
  const root = await assertPrivateDirectory(projectRoot);
  if (maxBytes === undefined) maxBytes = defaultLimit(path.relative(root, file));
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > MAX_ALLOWED_BYTES) throw error('PRIVATE_CONFIG_LIMIT', '配置写入上限无效。', 400);
  try {
    const metadata = await fs.lstat(file);
    if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.nlink !== 1) {
      throw error('INVALID_PRIVATE_FILE', '不能覆盖链接或非普通绑定文件。');
    }
  } catch (failure) { if (failure.code !== 'ENOENT') throw failure; }
  const text = privateJsonText(value, null, maxBytes);
  const temporary = file + '.' + crypto.randomUUID() + '.tmp';
  let handle;
  try {
    handle = await fs.open(temporary, 'wx', 0o600);
    await handle.writeFile(text, 'utf8');
    await handle.sync(); await handle.close(); handle = null;
    await assertPrivateDirectory(projectRoot);
    for (let attempt = 0; ; attempt++) {
      try { await fs.rename(temporary, file); break; }
      catch (failure) {
        if (attempt < 3 && ['EPERM', 'EBUSY', 'EACCES'].includes(failure.code)) {
          await new Promise(resolve => setTimeout(resolve, 30 * (attempt + 1)));
          continue;
        }
        throw failure;
      }
    }
  } finally {
    await handle?.close();
    await fs.unlink(temporary).catch(failure => { if (failure.code !== 'ENOENT') throw failure; });
  }
}

module.exports = { MAX_BYTES, SOURCE_CONFIG_BYTES, readPrivateJsonSnapshot, assertPrivateDirectory, replacePrivateJson, privateJsonText };
