'use strict';

// The desktop shortcut already asks Windows for the registered Codex package.
// Follow that same installation identity when Store updates replace its
// versioned directory; never choose a process or an arbitrary executable.
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { BridgeError } = require('./errors.cjs');
const run = promisify(execFile);
const same = (a, b) => typeof a === 'string' && typeof b === 'string' && path.win32.normalize(a).toLowerCase() === path.win32.normalize(b).toLowerCase();
const fail = code => new BridgeError(code, '无法核对原 Codex 安装包，未启动、关闭或切换到其他程序。', 409);

function codexPackage(executable) {
  if (typeof executable !== 'string' || !/^[a-z]:[\\/]/i.test(executable) || /[\u0000-\u001f]/.test(executable) || executable.split(/[\\/]/).includes('..')) return null;
  const normalized = path.win32.normalize(executable);
  const match = /^(.*\\WindowsApps)\\(OpenAI\.Codex_(\d+\.\d+\.\d+\.\d+)_(x64|arm64|x86)__([a-z0-9]{5,32}))\\app\\ChatGPT\.exe$/i.exec(normalized);
  if (!match) return null;
  const version = match[3].split('.').map(Number);
  if (version.some(part => !Number.isSafeInteger(part) || part > 65535)) return null;
  return { root: match[1], packageFullName: match[2], packageFamilyName: 'OpenAI.Codex_' + match[5], architecture: match[4].toLowerCase(), version, executable: normalized };
}

function sameCodexPackage(left, right) {
  const a = codexPackage(left), b = codexPackage(right);
  return Boolean(a && b && same(a.root, b.root) && a.packageFamilyName.toLowerCase() === b.packageFamilyName.toLowerCase() && a.architecture === b.architecture);
}

function isRegisteredCodexUpgrade(previousExecutable, executable, installation) {
  const previous = codexPackage(previousExecutable), next = codexPackage(executable);
  if (!sameCodexPackage(previousExecutable, executable) || installation?.registered !== true || !same(installation.executable, executable) ||
      typeof installation.packageFamilyName !== 'string' || typeof installation.packageFullName !== 'string' ||
      installation.packageFamilyName.toLowerCase() !== next.packageFamilyName.toLowerCase() || installation.packageFullName.toLowerCase() !== next.packageFullName.toLowerCase()) return false;
  for (let index = 0; index < previous.version.length; index++) {
    if (next.version[index] !== previous.version[index]) return next.version[index] > previous.version[index];
  }
  return true;
}

function registeredCodexInstallation(previousExecutable, packages) {
  if (!codexPackage(previousExecutable)) throw fail('CODEX_INSTALLATION_IDENTITY_INVALID');
  if (!Array.isArray(packages) || packages.length > 16) throw fail('CODEX_INSTALLATION_RESPONSE_INVALID');
  const matches = packages.filter(item => item && typeof item === 'object' && !Array.isArray(item) &&
    item.name === 'OpenAI.Codex' && typeof item.packageFamilyName === 'string' &&
    item.packageFamilyName.toLowerCase() === codexPackage(previousExecutable).packageFamilyName.toLowerCase());
  if (matches.length !== 1) throw fail(matches.length ? 'CODEX_INSTALLATION_AMBIGUOUS' : 'CODEX_INSTALLATION_UNAVAILABLE');
  const item = matches[0];
  if (item.signatureKind !== 'Store' || item.status !== 'Ok' || item.isDevelopmentMode !== false || typeof item.installLocation !== 'string') throw fail('CODEX_INSTALLATION_UNTRUSTED');
  const executable = path.win32.join(item.installLocation, 'app', 'ChatGPT.exe');
  const installation = { registered: true, packageFamilyName: item.packageFamilyName, packageFullName: item.packageFullName, executable };
  if (!isRegisteredCodexUpgrade(previousExecutable, executable, installation)) throw fail('CODEX_INSTALLATION_IDENTITY_INVALID');
  return installation;
}

async function resolveInstalledCodex(previousExecutable, { runFile = run } = {}) {
  if (!codexPackage(previousExecutable)) throw fail('CODEX_INSTALLATION_IDENTITY_INVALID');
  const shell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe');
  let result;
  try {
    result = await runFile(shell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-File', path.join(__dirname, 'native/codex_installed_package.ps1')],
      { windowsHide: true, shell: false, encoding: 'utf8', timeout: 10000, maxBuffer: 32768 });
  } catch { throw fail('CODEX_INSTALLATION_UNAVAILABLE'); }
  let packages;
  try {
    if (result.stderr) throw new Error('stderr');
    packages = JSON.parse(result.stdout.replace(/^\uFEFF/, ''));
  } catch { throw fail('CODEX_INSTALLATION_RESPONSE_INVALID'); }
  return registeredCodexInstallation(previousExecutable, packages);
}

// Registration is slow-changing metadata, not evidence that a process is still
// alive. Only read-side discovery may reuse it; explicit lifecycle operations
// request a fresh lookup and still verify their exact process and source files.
// The window outlasts the page's 15-second poll; a missing path, a changed
// identity or an absent process invalidates it at once in the lifecycle reader.
function createCodexInstallationCache({ resolve = resolveInstalledCodex, now = Date.now, ttlMs = 60000 } = {}) {
  const entries = new Map();
  const keyOf = executable => path.win32.normalize(executable).toLowerCase();
  function invalidate(executable) { entries.delete(keyOf(executable)); }
  function lookup(executable, { fresh = false } = {}) {
    const key = keyOf(executable), existing = entries.get(key), time = now();
    if (!fresh && existing) {
      if (existing.pending) return existing.pending;
      if (existing.installation && time >= existing.checkedAt && time - existing.checkedAt < ttlMs) {
        return Promise.resolve({ installation: existing.installation, cached: true });
      }
    }
    const entry = { pending: null, installation: null, checkedAt: null };
    entries.set(key, entry);
    entry.pending = Promise.resolve().then(() => resolve(executable)).then(installation => {
      if (installation && !isRegisteredCodexUpgrade(executable, installation.executable, installation)) throw fail('CODEX_INSTALLATION_IDENTITY_INVALID');
      // A superseded lookup can finish, but cannot overwrite a newer result or
      // revive a cache invalidated after a source/identity check failed.
      const verified = installation ? Object.freeze({ ...installation }) : null;
      if (entries.get(key) === entry) {
        if (verified) { entry.installation = verified; entry.checkedAt = now(); entry.pending = null; }
        else entries.delete(key); // Null exists only in isolated test fixtures.
      }
      return { installation: verified, cached: false };
    }).catch(error => { if (entries.get(key) === entry) entries.delete(key); throw error; });
    return entry.pending;
  }
  return { lookup, invalidate };
}

module.exports = { codexPackage, sameCodexPackage, isRegisteredCodexUpgrade, registeredCodexInstallation, resolveInstalledCodex, createCodexInstallationCache };
