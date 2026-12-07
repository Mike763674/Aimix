'use strict';
const { isClaudeInstallationPath } = require('./claude-profile.cjs');

const fs = require('node:fs/promises');
const path = require('node:path');
const { metadataAccess } = require('./claude-projects.cjs');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HASH = /^[a-f0-9]{64}$/;
const same = (a, b) => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
function workspacePath(value) {
  if (typeof value !== 'string' || value.length > 8192 || !path.isAbsolute(value) || /^[\\/]{2}/.test(value) ||
      value.includes('\0') || value.split(/[\\/]/).includes('..') || value.replace(/^[a-z]:[\\/]/i, '').includes(':') ||
      isClaudeInstallationPath(value)) return null;
  const resolved = path.resolve(value);
  return /^[\\/]{2}/.test(resolved) ? null : resolved;
}

async function gitLine(file) {
  const record = await metadataAccess.metadata(file, 8192);
  if (record.parts[0].length !== record.size) throw new Error('Incomplete Git metadata');
  const line = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(record.parts[0]).replace(/\r?\n$/, '');
  if (!line || /[\u0000-\u001f\u007f]/.test(line)) throw new Error('Invalid Git metadata');
  return line;
}

// Git can write absolute links or canonical relative links (including ../..).
// Do not normalize away an intermediate component followed by "..": that
// component could be a symlink. Never read a UNC, device or drive-relative path.
function gitPointer(base, pointer) {
  if (!pointer || /^[\\/]{2}/.test(pointer) ||
      (process.platform === 'win32' && (/^[\\/]/.test(pointer) || /^[a-z]:(?![\\/])/i.test(pointer) ||
        /[<>:"|?*]/.test(pointer.replace(/^[a-z]:[\\/]/i, ''))))) return null;
  let component = false;
  for (const part of pointer.split(/[\\/]/)) {
    if (part === '..' && component) return null;
    if (part && part !== '..' && part !== '.') component = true;
  }
  return workspacePath(path.resolve(base, pointer));
}

async function repositoryHead(file) {
  const head = await gitLine(file);
  if (/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(head)) return true;
  if (!/^ref: refs\/[^\s~^:?*\\[]+$/.test(head) || head.includes('..') || head.includes('@{') || head.endsWith('.')) return false;
  return head.slice(5).split('/').every(part => part && !part.startsWith('.') && !part.endsWith('.lock'));
}

async function worktreeRegistration(root) {
  await metadataAccess.directory(root);
  const marker = path.join(root, '.git');
  const stat = await fs.lstat(marker);
  if (stat.isSymbolicLink()) return null;
  let admin = null, common = marker;
  if (stat.isFile()) {
    const link = await gitLine(marker);
    if (!link.startsWith('gitdir: ')) return null;
    admin = gitPointer(root, link.slice(8));
    if (!admin || path.basename(path.dirname(admin)) !== 'worktrees') return null;
    await metadataAccess.directory(admin);
    common = gitPointer(admin, await gitLine(path.join(admin, 'commondir')));
    const backlink = gitPointer(admin, await gitLine(path.join(admin, 'gitdir')));
    if (!common || !same(common, path.dirname(path.dirname(admin))) || !backlink || !same(backlink, marker) ||
        !await repositoryHead(path.join(admin, 'HEAD'))) return null;
  } else if (!stat.isDirectory()) return null;
  await metadataAccess.directory(common);
  if (await metadataAccess.metadata(path.join(common, 'commondir'), 8192, { optional: true })) return null;
  await metadataAccess.directory(path.join(common, 'objects'));
  await metadataAccess.directory(path.join(common, 'refs'));
  if (!await repositoryHead(path.join(common, 'HEAD'))) return null;
  const identity = await fs.lstat(common, { bigint: true });
  if (!identity.isDirectory() || identity.isSymbolicLink()) return null;
  return { common, admin, identity: [identity.dev, identity.ino, identity.birthtimeNs].join(':') };
}

async function sameRegisteredWorktreeFamily(origin, target) {
  const first = workspacePath(origin), second = workspacePath(target);
  if (!first || !second || same(first, second)) return false;
  try {
    const inspect = () => Promise.all([worktreeRegistration(first), worktreeRegistration(second)]);
    const [left, right] = await inspect();
    if (!left || !right || (!left.admin && !right.admin) || !same(left.common, right.common) ||
        left.identity !== right.identity || (left.admin && right.admin && same(left.admin, right.admin))) return false;
    // Re-read the links after both sides have been observed. A worktree move
    // or pruning between reads cannot supply the other side's registration.
    const [finalLeft, finalRight] = await inspect();
    const stable = (before, after) => after && same(before.common, after.common) && before.identity === after.identity &&
      (before.admin === null ? after.admin === null : after.admin && same(before.admin, after.admin));
    return !!(stable(left, finalLeft) && stable(right, finalRight));
  } catch { return false; }
}

// Only actual journal metadata counts. Message text and embedded environment
// snippets cannot establish which directory the desktop currently uses.
function createCodexWorkspaceTracker() {
  let seenHeader = false, valid = true, threadId = null, originCwd = null, latestCwd = null;
  const history = new Set();
  function remember(cwd) { if (history.size >= 256 && !history.has(cwd)) valid = false; else history.add(cwd); }
  return {
    invalidate() { valid = false; },
    observe(record) {
      if (!seenHeader) {
        seenHeader = true;
        if (record?.type !== 'session_meta' || !UUID.test(record.payload?.id || '') || !workspacePath(record.payload?.cwd)) { valid = false; return; }
        threadId = record.payload.id.toLowerCase(); originCwd = workspacePath(record.payload.cwd); remember(originCwd);
      } else if (record?.type === 'session_meta') {
        const cwd = workspacePath(record.payload?.cwd);
        if (typeof record.payload?.id !== 'string' || record.payload.id.toLowerCase() !== threadId || !cwd || !same(cwd, originCwd)) valid = false;
      }
      if (record?.type === 'turn_context') {
        latestCwd = workspacePath(record.payload?.cwd);
        if (latestCwd) remember(latestCwd);
        else if (record.payload?.cwd !== undefined) valid = false;
      }
    },
    snapshot() { return { valid: seenHeader && valid, threadId, originCwd, latestCwd, history: [...history] }; }
  };
}

function validTranscriptBinding(value) {
  return value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).every(key => ['cwd', 'file', 'fileName', 'identity', 'offset', 'prefixLength', 'prefixHash', 'checkpointLength', 'checkpointHash'].includes(key)) &&
    workspacePath(value.cwd) && workspacePath(value.file) && value.fileName === path.basename(value.file) && /\.jsonl$/i.test(value.fileName) &&
    /^\d+:\d+:\d+$/.test(value.identity || '') && Number.isSafeInteger(value.offset) && value.offset >= 0 &&
    value.prefixLength === Math.min(128, value.offset) && value.checkpointLength === Math.min(128, value.offset) &&
    HASH.test(value.prefixHash || '') && HASH.test(value.checkpointHash || '');
}

module.exports = { createCodexWorkspaceTracker, validTranscriptBinding, workspacePath, sameRegisteredWorktreeFamily };
