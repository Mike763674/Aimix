'use strict';

// Read-only view of the working tree a window works in. Configuration is read
// before status/diff so content filters cannot launch repository commands.
// External diff, textconv, fsmonitor, pager and submodule work-tree scans are
// disabled. Both commands read a throwaway index; the original .git is not written.
const { spawn } = require('node:child_process');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');

const MAX_STATUS_BYTES = 256 * 1024;
const MAX_DIFF_BYTES = 256 * 1024;
const MAX_FILES = 500;
const MAX_FILTER_BYTES = 8192;
const MAX_COMMITS = 20;
const MAX_LOG_BYTES = 16384;
const TIMEOUT_MS = 8000;
const BASE = ['--no-pager', '-c', 'core.fsmonitor=false', '-c', 'core.quotepath=false', '-c', 'color.ui=false',
  '-c', 'submodule.recurse=false', '-c', 'status.submoduleSummary=false'];
const DIFF = ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--ignore-submodules=dirty', '--submodule=short', '--find-renames', '--stat=120', '--patch'];
const failure = code => Object.assign(new Error(code), { code });

function runGit(cwd, args, { git = 'git', spawnProcess = spawn, maxBytes, timeoutMs = TIMEOUT_MS, env = {} }) {
  return new Promise((resolve, reject) => {
    let child, timer, size = 0, truncated = false, settled = false;
    const chunks = [];
    const finish = (error, value) => { if (settled) return; settled = true; clearTimeout(timer); error ? reject(error) : resolve(value); };
    try {
      child = spawnProcess(git, [...BASE, ...args], { cwd, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
        env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', GIT_PAGER: 'cat', ...env } });
    } catch { finish(failure('GIT_UNAVAILABLE')); return; }
    timer = setTimeout(() => { try { child.kill(); } catch {} finish(failure('GIT_TIMEOUT')); }, timeoutMs);
    child.once('error', error => finish(failure(error?.code === 'ENOENT' ? 'GIT_UNAVAILABLE' : 'GIT_FAILED')));
    child.stdout.on('data', chunk => {
      if (truncated) return;
      if (size + chunk.length > maxBytes) {
        chunks.push(chunk.subarray(0, maxBytes - size)); size = maxBytes; truncated = true;
        try { child.kill(); } catch {}
        return;
      }
      chunks.push(chunk); size += chunk.length;
    });
    child.once('close', exitCode => finish(null, { exitCode: truncated ? 0 : exitCode, truncated, output: Buffer.concat(chunks) }));
  });
}

function parseStatus(buffer, truncated) {
  let text = buffer.toString('utf8');
  // A cut-off listing ends in the middle of an entry. Only entries that ended
  // with their NUL are complete; the partial path is never shown as a file.
  if (truncated) { const last = text.lastIndexOf('\0'); text = last === -1 ? '' : text.slice(0, last + 1); }
  const parts = text.split('\0');
  const files = [];
  let branch = null, filesTruncated = truncated;
  for (let index = 0; index < parts.length; index++) {
    const entry = parts[index];
    if (!entry) continue;
    if (entry.startsWith('## ')) { branch = entry.slice(3, 203); continue; }
    if (entry.length < 4 || entry[2] !== ' ') continue;
    const item = { status: entry.slice(0, 2), path: entry.slice(3, 1027) };
    // -z lists a rename or copy as the new path followed by its original path.
    if ('RC'.includes(item.status[0])) {
      // Its original path was cut off with the rest of the listing.
      if (index + 1 >= parts.length - 1 && truncated) { filesTruncated = true; break; }
      item.from = (parts[++index] || '').slice(0, 1024);
    }
    if (files.length < MAX_FILES) files.push(item); else filesTruncated = true;
  }
  return { branch, files, filesTruncated };
}

// A diff cut at its byte limit ends at the last complete line, never inside a
// character or a line.
function completeLines(output, truncated) {
  if (!truncated) return output.toString('utf8');
  const last = output.lastIndexOf(10);
  return last === -1 ? '' : output.subarray(0, last + 1).toString('utf8');
}

async function disableFilters(root, options) {
  const result = await runGit(root, ['config', '--null', '--name-only', '--get-regexp', '^filter\\..*\\.(clean|smudge|process|required)$'],
    { ...options, maxBytes: MAX_FILTER_BYTES });
  if (result.exitCode === 1 && result.output.length === 0 && !result.truncated) return [];
  if (result.exitCode !== 0 || result.truncated || !result.output.length || result.output.at(-1) !== 0) throw failure('GIT_FILTER_CONFIG_INVALID');
  let names;
  try { names = new TextDecoder('utf-8', { fatal: true }).decode(result.output).slice(0, -1).split('\0'); }
  catch { throw failure('GIT_FILTER_CONFIG_INVALID'); }
  if (names.length > 256) throw failure('GIT_FILTER_CONFIG_INVALID');
  const overrides = [];
  for (const name of new Set(names)) {
    const matched = /^filter\.([A-Za-z0-9_.-]+)\.(clean|smudge|process|required)$/.exec(name);
    // -c splits on the first '='. Never reinterpret such a subsection (or a
    // control character) as a different configuration key or command value.
    if (!matched || name.length > 1024) throw failure('GIT_FILTER_CONFIG_INVALID');
    overrides.push('-c', name + '=' + (matched[2] === 'required' ? 'false' : ''));
  }
  return overrides;
}

// The newest commits of the current branch: short hash, commit time and the
// subject line only. Signatures are not verified, so no key program is started,
// and no patch is produced. A repository without a commit has none.
async function readCommits(root, count, options) {
  const result = await runGit(root, ['log', '-n', String(count), '-z', '--no-show-signature', '--no-color', '--no-decorate', '--format=%h%x1f%ct%x1f%s', 'HEAD', '--'],
    { ...options, maxBytes: MAX_LOG_BYTES });
  if (result.exitCode !== 0) return [];
  const commits = [];
  for (const entry of result.output.toString('utf8').split('\0')) {
    const [hash = '', seconds = '', subject = ''] = entry.replace(/^\n/, '').split('\x1f');
    if (!/^[0-9a-f]{4,40}$/.test(hash) || !/^\d{1,12}$/.test(seconds)) continue;
    commits.push({ hash, time: Number(seconds) * 1000, subject: subject.slice(0, 400) });
    if (commits.length >= count) break;
  }
  return commits;
}

// commits: how many of the newest commits to list as well (0 for none).
async function readProjectChanges(projectPath, { git = 'git', spawnProcess = spawn, now = Date.now, commits = 0 } = {}) {
  const checkedAt = now();
  const options = { git, spawnProcess };
  if (typeof projectPath !== 'string' || !path.isAbsolute(projectPath)) return { available: false, checkedAt, errorCode: 'PROJECT_UNAVAILABLE' };
  try { if (!(await fs.stat(projectPath)).isDirectory()) throw new Error(); }
  catch { return { available: false, projectPath, checkedAt, errorCode: 'PROJECT_UNAVAILABLE' }; }
  let scratch = null;
  try {
    const top = await runGit(projectPath, ['rev-parse', '--show-toplevel', '--git-path', 'index'], { ...options, maxBytes: 16384 });
    if (top.exitCode !== 0) return { available: true, repository: false, projectPath, checkedAt };
    const [toplevel = '', indexPath = ''] = top.output.toString('utf8').split(/\r?\n/);
    if (!toplevel.trim() || !indexPath.trim()) throw failure('GIT_FAILED');
    const root = path.resolve(toplevel.trim());
    const filters = await disableFilters(root, options);
    scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'aimix-git-' + crypto.randomBytes(4).toString('hex') + '-'));
    const copy = path.join(scratch, 'index');
    try { await fs.copyFile(path.resolve(projectPath, indexPath.trim()), copy); }
    catch (error) { if (error.code !== 'ENOENT') throw failure('GIT_FAILED'); }
    // A split index would make git write a shared index next to the original.
    const read = { ...options, env: { GIT_INDEX_FILE: copy } }, local = ['-c', 'core.splitIndex=false', ...filters];
    const status = await runGit(root, [...local, 'status', '--porcelain=v1', '-z', '--branch', '--untracked-files=normal', '--ignore-submodules=dirty'], { ...read, maxBytes: MAX_STATUS_BYTES });
    if (status.exitCode !== 0) throw failure('GIT_FAILED');
    let diff = await runGit(root, [...local, ...DIFF, 'HEAD', '--'], { ...read, maxBytes: MAX_DIFF_BYTES });
    if (diff.exitCode !== 0) {
      // No commit yet: show what is staged, then what is not.
      const staged = await runGit(root, [...local, ...DIFF, '--cached', '--'], { ...read, maxBytes: MAX_DIFF_BYTES });
      const unstaged = staged.truncated ? { output: Buffer.alloc(0), truncated: true, exitCode: 0 } :
        await runGit(root, [...local, ...DIFF, '--'], { ...read, maxBytes: MAX_DIFF_BYTES - staged.output.length });
      if (staged.exitCode !== 0 || unstaged.exitCode !== 0) throw failure('GIT_FAILED');
      diff = { output: Buffer.concat([staged.output, unstaged.output]), truncated: staged.truncated || unstaged.truncated };
    }
    const wanted = Number.isSafeInteger(commits) ? Math.min(Math.max(commits, 0), MAX_COMMITS) : 0;
    // The working tree is what was asked for; a log that cannot be read only leaves the list out.
    const recent = wanted ? await readCommits(root, wanted, { ...read }).catch(() => []) : null;
    return { available: true, repository: true, projectPath, root, ...parseStatus(status.output, status.truncated),
      diff: completeLines(diff.output, diff.truncated), diffTruncated: diff.truncated, ...(recent ? { commits: recent } : {}), checkedAt };
  } catch (error) {
    return { available: false, projectPath, checkedAt, errorCode: /^GIT_[A-Z_]+$/.test(error.code || '') ? error.code : 'GIT_FAILED' };
  } finally {
    if (scratch) await fs.rm(scratch, { recursive: true, force: true }).catch(() => {});
  }
}

module.exports = { readProjectChanges, parseStatus };
