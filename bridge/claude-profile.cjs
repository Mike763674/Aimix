'use strict';

const crypto = require('node:crypto');
const path = require('node:path');
const CLAUDE_PROFILE = /^(pal-cli-lab|claude-xx|claude-line02|claude-spare)(?:--([a-f0-9]{24}))?$/;
const independentAccounts = new Map([
  ['claude-xx', { label: 'XX 专线', directory: 'claudecode-xx-independent' }],
  ['claude-line02', { label: '专线 02', directory: 'claudecode-line02-independent' }],
]);
const accountProfileId = id => typeof id === 'string' ? CLAUDE_PROFILE.exec(id)?.[1] || null : null;
const isClaudeProfileId = id => accountProfileId(id) !== null;
// Historical IDs remain parseable for receipts/window hashes, but are never
// loaded as live entries or accepted by any production read/control route.
const isRetiredClaudeProfileId = id => typeof id === 'string' && /^claude-(?:moss|desktop|spare)(?:--[a-z0-9-]+)?$/.test(id);
const isPalProfileId = id => typeof id === 'string' && /^pal-cli-lab(?:--[a-z0-9-]+)?$/.test(id);
const isInstalledWorkspace = root => typeof root === 'string' && path.relative(path.join(__dirname, '..'), path.resolve(root)) === '';
const retiredForWorkspace = (id, installed) => isRetiredClaudeProfileId(id) || (installed && isPalProfileId(id));
const isSpareClaudeProfile = id => accountProfileId(id) === 'claude-spare';
const independentAccount = id => independentAccounts.get(accountProfileId(id));
const isIndependentClaudeAccount = id => Boolean(independentAccount(id));
const ACTIVE_CLAUDE_ACCOUNTS = Object.freeze(['pal-cli-lab', ...independentAccounts.keys()]);
const isActiveClaudeAccount = id => ACTIVE_CLAUDE_ACCOUNTS.includes(id);
const claudeAccountLabel = id => independentAccount(id)?.label || (isSpareClaudeProfile(id) ? 'Claude 备用号' : 'Claude Pal');
const segment = (value, pattern) => typeof value === 'string' && value.split(/[\\/]/).some(part => pattern.test(part));
const isRetiredClaudePath = value => segment(value, /^ClaudeCodeCLI-Isolated$/i);
const isSpareClaudePath = value => segment(value, /^ClaudeCodeCLI-SpareAccount[^\\/]*$/i);
const independentDirectoryNames = new Set([...independentAccounts.values()].map(account => account.directory));
const independentSegments = value => typeof value === 'string' ? value.toLowerCase().split(/[\\/]/).filter(part => independentDirectoryNames.has(part)) : [];
const isPalClaudePath = value => segment(value, /^(?:ClaudeCodeCLI-Account[^\\/]*|ClaudeStrictLocal)$/i);
// Generic readers cannot use the independent or retired account directories.
const isProtectedClaudePath = value => isRetiredClaudePath(value) || isSpareClaudePath(value) || independentSegments(value).length > 0;
function claudePathForbiddenFor(profileId, value) {
  if (value == null) return false; // A blank window has no transcript yet.
  if (isRetiredClaudePath(value)) return true;
  const roots = independentSegments(value);
  const account = independentAccount(profileId);
  if (account) return roots.length !== 1 || roots[0] !== account.directory || isSpareClaudePath(value) || isPalClaudePath(value);
  return roots.length > 0 || (isSpareClaudeProfile(profileId) ? isPalClaudePath(value) : isSpareClaudePath(value));
}
const isClaudeInstallationPath = value => isPalClaudePath(value) || isProtectedClaudePath(value);
const folded = value => path.win32.normalize(value).replace(/[\\/]+$/, '').toLowerCase();
function matchesClaudeInstallation(profileId, executable, configDir) {
  const account = independentAccount(profileId);
  if (!account) return true;
  if (typeof executable !== 'string' || claudePathForbiddenFor(profileId, executable)) return false;
  const parts = executable.split(/[\\/]/);
  if (parts.includes('..') || parts.includes('.')) return false;
  const root = path.win32.dirname(path.win32.dirname(executable));
  return path.win32.basename(root).toLowerCase() === account.directory &&
    folded(executable) === folded(path.win32.join(root, 'bin', 'claude.exe')) &&
    (configDir === undefined || typeof configDir === 'string' && !configDir.split(/[\\/]/).some(part => part === '..' || part === '.') &&
      folded(configDir) === folded(path.win32.join(root, 'profile', 'config')));
}
function matchesClaudePreset(binding, preset) {
  return !!binding && !!preset && ['executable', 'configDir'].every(key =>
    typeof binding[key] === 'string' && typeof preset[key] === 'string' && folded(binding[key]) === folded(preset[key]));
}
function windowId(binding) {
  const account = accountProfileId(binding?.profileId);
  if (!account || !Number.isSafeInteger(binding.pid) || typeof binding.createdAt !== 'string' ||
      typeof binding.executable !== 'string' || typeof binding.configDir !== 'string') throw new TypeError('Invalid Claude window identity');
  return crypto.createHash('sha256').update(JSON.stringify([account, binding.pid, binding.createdAt,
    folded(binding.executable), folded(binding.configDir)])).digest('hex').slice(0, 24);
}
const windowProfileId = binding => accountProfileId(binding.profileId) + '--' + windowId(binding);
module.exports = { CLAUDE_PROFILE, ACTIVE_CLAUDE_ACCOUNTS, accountProfileId, isClaudeProfileId, isRetiredClaudeProfileId, isPalProfileId, isInstalledWorkspace, retiredForWorkspace, isSpareClaudeProfile, isRetiredClaudePath, isSpareClaudePath,
  isProtectedClaudePath, isClaudeInstallationPath, isActiveClaudeAccount, isIndependentClaudeAccount, claudeAccountLabel, claudePathForbiddenFor,
  matchesClaudeInstallation, matchesClaudePreset, windowId, windowProfileId };
