'use strict';

const path = require('node:path');
const { validateClaudePresets } = require('../bridge/claude-presets.cjs');
const { isActiveClaudeAccount, claudeAccountLabel, retiredForWorkspace, isInstalledWorkspace } = require('../bridge/claude-profile.cjs');
const { readPrivateJsonSnapshot, assertPrivateDirectory } = require('../bridge/private-config.cjs');
const { bindingStore } = require('../bridge/binding-store.cjs');
const { BridgeError } = require('../bridge/errors.cjs');
const PROJECT = path.resolve(__dirname, '..');
const fail = message => { throw new BridgeError('INVALID_ARGUMENTS', message, 400); };

function parseArguments(args) {
  const result = { apply: false };
  const fields = { '--profile': 'profileId', '--exe': 'executable', '--config-dir': 'configDir', '--python': 'pythonPath', '--default-path': 'defaultPath' };
  for (let index = 0; index < args.length; index++) {
    const flag = args[index];
    if (flag === '--apply' && !result.apply) { result.apply = true; continue; }
    if (!fields[flag] || Object.hasOwn(result, fields[flag]) || !args[index + 1] || args[index + 1].startsWith('--')) fail('需要明确的账户、CLI、配置、Python 和默认项目路径。');
    result[fields[flag]] = args[++index];
  }
  if (!isActiveClaudeAccount(result.profileId) || Object.values(fields).some(key => !result[key])) fail('需要明确指定受支持的 Claude CLI 及其本机路径。');
  return result;
}

async function configureClaudePreset(options) {
  if (!isActiveClaudeAccount(options.profileId)) fail('此 Claude 入口不能配置。');
  const projectRoot = path.resolve(options.projectRoot || PROJECT);
  const installed = isInstalledWorkspace(projectRoot);
  if (retiredForWorkspace(options.profileId, installed)) fail('此工作入口已退役，不能登记。');
  const privateRoot = await assertPrivateDirectory(projectRoot);
  const lock = options.apply ? await bindingStore.acquireLock(projectRoot, privateRoot) : null;
  try {
    const before = await readPrivateJsonSnapshot(projectRoot, 'claude-presets.json', { optional: true });
    // The entry being replaced is not revalidated: its old installation may be
    // gone, which is exactly why it is being reconfigured. Others stay checked.
    const saved = before?.value;
    if (before && (saved?.version !== 1 || !Array.isArray(saved.presets) || Object.keys(saved).some(key => !['version', 'presets'].includes(key)))) fail('本地 CLI 预配置无效。');
    const existing = await validateClaudePresets((saved?.presets || []).filter(item => item?.profileId !== options.profileId && !retiredForWorkspace(item?.profileId, installed)));
    const preset = { profileId: options.profileId, label: claudeAccountLabel(options.profileId),
      executable: options.executable, configDir: options.configDir, pythonPath: options.pythonPath, defaultPath: options.defaultPath,
      cliOnly: true, autoBind: true };
    const next = await validateClaudePresets([...existing.filter(item => item.profileId !== options.profileId), preset]);
    if (options.apply) {
      await bindingStore.assertOwnLock(lock);
      const now = await readPrivateJsonSnapshot(projectRoot, 'claude-presets.json', { optional: true });
      if (Boolean(before) !== Boolean(now) || (before && !before.bytes.equals(now.bytes))) throw new BridgeError('CONFIG_CHANGED', '预配置在核对期间已变化。', 409);
      await bindingStore.replaceJson(projectRoot, path.join(privateRoot, 'claude-presets.json'), { version: 1, presets: next });
    }
    return { ok: true, code: options.apply ? 'CLAUDE_PRESET_SAVED' : 'CLAUDE_PRESET_CHECKED', profileId: options.profileId,
      cliOnly: true, desktopClient: 'excluded', written: !!options.apply, inputSent: false, processStarted: false, networkChanged: false };
  } finally { if (lock) await bindingStore.releaseLock(lock); }
}

if (require.main === module) {
  if (process.argv.slice(2).join(' ') === '--help') process.stdout.write('node tools/configure-claude-preset.cjs --profile <claude-xx|claude-line02> --exe <原CLI路径> --config-dir <原配置目录> --python <Python路径> --default-path <默认项目目录> [--apply]\n仅核对或保存 AImix 的 CLI 配置。\n');
  else Promise.resolve().then(() => configureClaudePreset(parseArguments(process.argv.slice(2))))
    .then(value => process.stdout.write(JSON.stringify(value) + '\n'))
    .catch(error => { process.stderr.write(JSON.stringify({ ok: false, code: error.code || 'PRESET_FAILED', message: error instanceof BridgeError ? error.message : '预配置未完成，未改动Claude环境。' }) + '\n'); process.exitCode = 1; });
}

module.exports = { configureClaudePreset, parseArguments };
