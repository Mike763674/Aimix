'use strict';

// Where a handed-over task actually lives when its conversation was not opened
// in a desktop project, for example in an account's own default folder. The
// answer is read from the public records the bridge already holds: files the
// previous AI edited or read, and desktop folders its commands named. Only a
// folder directly on the desktop is offered, and only one that is a plain
// folder now. Nothing here opens, changes or creates anything.
const fs = require('node:fs/promises');
const path = require('node:path');
const { isClaudeInstallationPath } = require('./claude-profile.cjs');

// An edit says far more about where the work is than a read, and a read more
// than a folder a command merely named.
const WEIGHTS = Object.freeze({ edit: 10, read: 2, mention: 1 });
const MAX_EVENTS = 5000;
const MAX_TEXT = 16 * 1024;
const MAX_CANDIDATES = 3;
// A folder only named once in passing is not offered as the project.
const MIN_SCORE = 2;
const READ_TOOLS = new Set(['read', 'glob', 'grep', 'ls', 'notebookread']);
const NAME = /^[^\\/:*?"<>|\u0000-\u001f]+$/;
const RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
const fold = value => path.win32.normalize(value).replace(/[\\/]+$/, '').toLowerCase();

// '..' alone or as the first segment leaves the folder; a child named '..foo' does not.
const leaves = relative => relative === '..' || /^\.\.[\\/]/.test(relative) || path.win32.isAbsolute(relative);

function insideOrEqual(child, parent) {
  if (typeof child !== 'string' || typeof parent !== 'string') return false;
  const relative = path.win32.relative(fold(parent), fold(child));
  return !relative || !leaves(relative);
}

// A Windows path as written by PowerShell (C:\…, C:/…) or Git Bash (/c/…).
function windowsPath(value, base) {
  if (typeof value !== 'string') return null;
  let text = value.trim();
  if (!text || text.length > 4096 || /[\u0000-\u001f]/.test(text)) return null;
  const msys = /^\/([a-zA-Z])(\/.*)?$/.exec(text);
  if (msys) text = msys[1] + ':' + (msys[2] || '\\');
  if (/^[a-zA-Z]:[\\/]/.test(text)) return path.win32.normalize(text);
  // Relative paths (some Codex file changes) belong to the folder the source ran in.
  if (typeof base === 'string' && path.win32.isAbsolute(base) && !text.startsWith('\\') && !text.startsWith('/')) return path.win32.resolve(base, text);
  return null;
}

// The folder directly on the desktop that holds this path, by name.
function desktopChild(file, desktop) {
  const relative = path.win32.relative(fold(desktop), fold(file));
  if (!relative || leaves(relative)) return null;
  const name = path.win32.relative(desktop, file).split(/[\\/]/)[0];
  return name && NAME.test(name) && !RESERVED.test(name) && !/[ .]$/.test(name) && name !== '.' && name !== '..' ? name : null;
}

const escape = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Desktop folders named inside free text (a command, a pattern), in both the
// Windows and the Git Bash spelling of the desktop path.
function mentionPattern(desktop) {
  const parts = path.win32.normalize(desktop).replace(/[\\/]+$/, '').split(/[\\/]+/);
  if (!/^[a-zA-Z]:$/.test(parts[0]) || parts.length < 2) return null;
  const drive = escape(parts[0][0]), rest = parts.slice(1).map(escape).join('[\\\\/]+');
  return new RegExp('(?:' + drive + ':|(?:^|[\\s"\'=(`])/' + drive + ')[\\\\/]+' + rest + '[\\\\/]+([^\\\\/"\'`\\s<>|*?:;,()\\[\\]{}]+)', 'gi');
}

function detectionScores(events, sourcePath, desktop) {
  const scores = new Map(), seen = new Set(), pattern = mentionPattern(desktop);
  const add = (name, weight, order) => {
    if (!name) return;
    const key = name.toLowerCase(), entry = scores.get(key) || { name, score: 0, last: 0 };
    entry.score += weight; entry.last = Math.max(entry.last, order); scores.set(key, entry);
  };
  const list = Array.isArray(events) ? events.slice(-MAX_EVENTS) : [];
  list.forEach((event, order) => {
    const activity = event?.type === 'activity' && event.activity && typeof event.activity === 'object' ? event.activity : null;
    // One call is counted once: later records of it only update its state.
    if (!activity || typeof activity.id !== 'string' || seen.has(activity.id)) return;
    seen.add(activity.id);
    const details = activity.details && typeof activity.details === 'object' ? activity.details : {};
    // A text already counted as the file a call edited or read is not counted
    // again as a folder it named.
    const counted = new Set();
    for (const file of Array.isArray(details.files) ? details.files.slice(0, 50) : []) {
      const resolved = windowsPath(file?.path, sourcePath);
      if (resolved) { add(desktopChild(resolved, desktop), WEIGHTS.edit, order); counted.add(String(file.path).trim()); }
    }
    const reading = READ_TOOLS.has(String(details.tool || '').toLowerCase());
    if (reading) {
      const resolved = windowsPath(details.description, null);
      if (resolved) { add(desktopChild(resolved, desktop), WEIGHTS.read, order); counted.add(details.description.trim()); }
    }
    if (!pattern) return;
    const named = new Set();
    for (const text of [details.command, details.description]) {
      if (typeof text !== 'string' || !text || counted.has(text.trim())) continue;
      for (const match of text.slice(0, MAX_TEXT).matchAll(pattern)) {
        const name = match[1];
        if (name && NAME.test(name) && !RESERVED.test(name) && !/[ .]$/.test(name)) named.add(name);
        if (named.size >= 20) break;
      }
    }
    for (const name of named) add(name, reading ? WEIGHTS.read : WEIGHTS.mention, order);
  });
  return [...scores.values()].sort((left, right) => right.score - left.score || right.last - left.last);
}

// A plain folder directly on the desktop: no link, no junction, and not one of
// the AI installations.
async function desktopFolder(candidate, desktopPath) {
  if (typeof candidate !== 'string' || typeof desktopPath !== 'string' || !path.win32.isAbsolute(candidate) || !path.win32.isAbsolute(desktopPath)) return null;
  const desktop = path.win32.normalize(desktopPath).replace(/[\\/]+$/, '');
  const name = desktopChild(candidate, desktop);
  if (!name || fold(path.win32.join(desktop, name)) !== fold(candidate) || isClaudeInstallationPath(candidate)) return null;
  try {
    const metadata = await fs.lstat(candidate);
    if (!metadata.isDirectory() || metadata.isSymbolicLink()) return null;
    if (fold(await fs.realpath(candidate)) !== fold(candidate)) return null;
  } catch { return null; }
  return { path: path.win32.join(desktop, name), name };
}

// sourcePath: the folder the source conversation runs in. A source that is
// already inside a desktop project is that project: nothing is guessed then.
async function detectProject({ events, sourcePath, desktopPath } = {}) {
  if (typeof desktopPath !== 'string' || !path.win32.isAbsolute(desktopPath)) return null;
  const desktop = path.win32.normalize(desktopPath).replace(/[\\/]+$/, '');
  if (typeof sourcePath === 'string' && insideOrEqual(sourcePath, desktop) && fold(sourcePath) !== fold(desktop)) return null;
  const ranked = detectionScores(events, sourcePath, desktop);
  for (const entry of ranked.filter(item => item.score >= MIN_SCORE).slice(0, MAX_CANDIDATES)) {
    const folder = await desktopFolder(path.win32.join(desktop, entry.name), desktop);
    if (folder && !(typeof sourcePath === 'string' && fold(folder.path) === fold(sourcePath))) return { ...folder, score: entry.score };
  }
  return null;
}

module.exports = { detectProject, desktopFolder, detectionScores, windowsPath, insideOrEqual, WEIGHTS };
