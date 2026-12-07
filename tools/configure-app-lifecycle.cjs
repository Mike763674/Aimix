'use strict';

// Reads shortcut metadata and writes AImix configuration only. Never launches
// the shortcut or starts/closes any application.
const fs = require('node:fs/promises');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { BridgeError } = require('../bridge/errors.cjs');
const { readPrivateJsonSnapshot, assertPrivateDirectory } = require('../bridge/private-config.cjs');
const { bindingStore } = require('../bridge/binding-store.cjs');
const { validateSources, loadLifecycleSources, fileHash, checkSource } = require('../bridge/app-lifecycle.cjs');
const { isIndependentClaudeAccount, claudeAccountLabel, retiredForWorkspace, isInstalledWorkspace } = require('../bridge/claude-profile.cjs');
const run = promisify(execFile);
const PROJECT = path.resolve(__dirname, '..');
const labels = { 'pal-cli-lab': 'Claude Pal', 'claude-xx': claudeAccountLabel('claude-xx'), 'claude-line02': claudeAccountLabel('claude-line02'), 'codex-desktop': 'Codex' };
const fail = message => new BridgeError('INVALID_LIFECYCLE_ARGUMENTS', message, 400);

function parseArguments(args) {
  const result = { apply: false };
  const flags = { '--profile': 'id', '--shortcut': 'shortcut', '--exe': 'executable', '--python': 'pythonPath', '--default-project': 'defaultProject', '--project-argument': 'projectArgument' };
  for (let index = 0; index < args.length; index++) {
    const flag = args[index];
    if (flag === '--apply' && !result.apply) { result.apply = true; continue; }
    if (!flags[flag] || Object.hasOwn(result, flags[flag]) || !args[index + 1]) throw fail('需要明确 profile、shortcut、exe、python；Claude 还需原默认项目。');
    result[flags[flag]] = args[++index];
  }
  if (!Object.hasOwn(labels, result.id) || !result.shortcut || !result.executable || !result.pythonPath ||
      (result.id !== 'codex-desktop' && !result.defaultProject) || (result.id === 'codex-desktop' && (result.defaultProject || result.projectArgument))) throw fail('需要固定应用身份和原快捷方式参数。');
  return result;
}

async function inspectShortcut(shortcut) {
  const shell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe');
  const result = await run(shell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-File', path.join(PROJECT, 'bridge/native/inspect_shortcut.ps1'), '-Path', shortcut],
    { windowsHide: true, shell: false, encoding: 'utf8', timeout: 10000, maxBuffer: 32768 });
  if (result.stderr) throw fail('原快捷方式元数据读取失败。');
  try { return JSON.parse(result.stdout.replace(/^\uFEFF/, '')); } catch { throw fail('原快捷方式元数据无效。'); }
}

async function configureAppLifecycle(options, dependencies = {}) {
  if (!Object.hasOwn(labels, options.id)) throw fail('已退役入口不能重新配置。');
  const projectRoot = path.resolve(options.projectRoot || PROJECT);
  if (retiredForWorkspace(options.id, isInstalledWorkspace(projectRoot))) throw fail('此工作入口已退役，不能登记快捷方式。');
  const privateRoot = await assertPrivateDirectory(projectRoot);
  const desktopDirectories = dependencies.desktopDirectories || [path.join(require('node:os').homedir(), 'Desktop'), path.join(process.env.PUBLIC || 'C:\\Users\\Public', 'Desktop')];
  const shortcut = path.resolve(options.shortcut);
  if (path.extname(shortcut).toLowerCase() !== '.lnk' || !desktopDirectories.some(root => path.dirname(shortcut).toLowerCase() === path.resolve(root).toLowerCase())) throw fail('只能配置桌面上明确的 .lnk 快捷方式。');
  const shortcutSha256 = await fileHash(shortcut, '.lnk');
  const metadata = await (dependencies.inspectShortcut || inspectShortcut)(shortcut);
  if (typeof metadata?.target !== 'string' || typeof metadata.arguments !== 'string' || !/^(?:pwsh|powershell)\.exe$/i.test(path.basename(metadata.target))) throw fail('原快捷方式必须使用已核对的 PowerShell 启动脚本。');
  const matches = [...metadata.arguments.matchAll(/(?:^|\s)-File\s+(?:"([^"]+)"|(\S+))/gi)];
  if (matches.length !== 1) throw fail('快捷方式的原启动脚本不明确。');
  const launchScript = matches[0][1] || matches[0][2];
  if (!path.isAbsolute(launchScript) || path.extname(launchScript).toLowerCase() !== '.ps1') throw fail('启动脚本必须为原本机绝对路径。');
  if (isIndependentClaudeAccount(options.id) && (!options.defaultProject || typeof metadata.workingDirectory !== 'string' || !path.isAbsolute(metadata.workingDirectory) ||
      path.resolve(metadata.workingDirectory).toLowerCase() !== path.resolve(options.defaultProject).toLowerCase() ||
      !/^-NoLogo\s+-NoProfile\s+-File\s+"[^"]+"$/i.test(metadata.arguments.trim()))) {
    throw fail('专线需使用原桌面快捷方式的启动参数与原默认工作目录。');
  }
  const source = { id: options.id, label: labels[options.id], shortcut, shortcutSha256,
    executable: options.executable, pythonPath: options.pythonPath, launcherExecutable: metadata.target,
    launchScript, launchScriptSha256: await fileHash(launchScript, '.ps1'), defaultProject: options.defaultProject || null,
    ...(options.projectArgument ? { projectArgument: options.projectArgument } : {}) };
  validateSources({ version: 1, sources: [source] });
  if (isIndependentClaudeAccount(source.id) && source.projectArgument) {
    const launcherHashes = require('./xx-project-launcher-hashes.json');
    const expected = source.id === 'claude-xx'
      ? dependencies.xxProjectLauncherHash || launcherHashes.upgraded
      : dependencies.line02ProjectLauncherHash || launcherHashes.line02;
    if (source.launchScriptSha256 !== expected) throw fail('此专线的启动器版本尚未核实支持 -ProjectPath，请先核对其升级版本。');
  }
  await (dependencies.checkSource || checkSource)(source);
  let lock;
  if (options.apply) lock = await bindingStore.acquireLock(projectRoot, privateRoot);
  try {
    const before = await readPrivateJsonSnapshot(projectRoot, 'lifecycle-sources.json', { optional: true });
    const previous = before ? await loadLifecycleSources(projectRoot) : [];
    const sources = [...previous.filter(item => item.id !== source.id), source];
    validateSources({ version: 1, sources });
    if (sources.some(item => item.id !== source.id && (path.resolve(item.shortcut).toLowerCase() === shortcut.toLowerCase() || path.resolve(item.executable).toLowerCase() === path.resolve(source.executable).toLowerCase()))) throw fail('不同账号不能共用快捷方式或同一程序身份。');
    if (options.apply) {
      await bindingStore.assertOwnLock(lock);
      const now = await readPrivateJsonSnapshot(projectRoot, 'lifecycle-sources.json', { optional: true });
      if (Boolean(now) !== Boolean(before) || (now && !now.bytes.equals(before.bytes))) throw fail('保存期间配置变化，未覆盖。');
      if (await fileHash(shortcut, '.lnk') !== shortcutSha256 || await fileHash(launchScript, '.ps1') !== source.launchScriptSha256) throw fail('核对期间快捷方式或启动脚本变化，未保存。');
      await bindingStore.replaceJson(projectRoot, path.join(privateRoot, 'lifecycle-sources.json'), { version: 1, excludedClients: ['claude-desktop'], sources });
    }
    return { ok: true, id: source.id, code: options.apply ? 'LIFECYCLE_SOURCE_SAVED' : 'LIFECYCLE_SOURCE_CHECKED', shortcutName: path.basename(shortcut), written: !!options.apply, applicationStarted: false, applicationClosed: false, networkChanged: false };
  } finally { if (lock) await bindingStore.releaseLock(lock); }
}

if (require.main === module) {
  if (process.argv.includes('--help')) process.stdout.write('node tools/configure-app-lifecycle.cjs --profile <claude-xx|claude-line02|codex-desktop> --shortcut <桌面原lnk> --exe <原AI程序> --python <既有python.exe> [--default-project <Claude原默认目录>] [--project-argument -ProjectPath] [--apply]\n只有登记已核验升级版的 -ProjectPath，专线账号才可选择桌面第一层已有项目。\n');
  else Promise.resolve().then(() => configureAppLifecycle(parseArguments(process.argv.slice(2))))
    .then(value => process.stdout.write(JSON.stringify(value) + '\n'))
    .catch(error => { process.stderr.write(JSON.stringify({ ok: false, code: error.code || 'LIFECYCLE_CONFIG_FAILED', message: error instanceof BridgeError ? error.message : '原快捷方式配置未完成。' }) + '\n'); process.exitCode = 1; });
}

module.exports = { parseArguments, configureAppLifecycle, inspectShortcut };
