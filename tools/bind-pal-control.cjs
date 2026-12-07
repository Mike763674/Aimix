'use strict';

// Explicit local setup only. This command never sends a keystroke, starts an AI,
// resumes a conversation, or changes the selected account's files/environment.
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { readSourcesFromValue } = require('../bridge/read-only-session.cjs');
const { readPrivateJsonSnapshot, assertPrivateDirectory, replacePrivateJson } = require('../bridge/private-config.cjs');
const { validatePalDraft, assertProcessSnapshot } = require('../bridge/pal-preflight.cjs');
const { readRegistryFile } = require('../bridge/pal-read-only-session.cjs');
const { validateControlSources } = require('../bridge/control-sources.cjs');
const { BridgeError } = require('../bridge/errors.cjs');
const { bindingStore } = require('../bridge/binding-store.cjs');
const { acquireLock, releaseLock, assertOwnLock, replaceJson, controlSourcesFromSnapshot } = bindingStore;

const PROJECT = path.resolve(__dirname, '..');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const { isProtectedClaudePath: forbidden, retiredForWorkspace, isInstalledWorkspace } = require('../bridge/claude-profile.cjs');
const reject = (code, message) => { throw new BridgeError(code, message, 409); };

function parseArguments(args) {
  const result = { apply: false };
  const names = { '--pid': 'pid', '--session-file': 'sessionFile', '--console-pids': 'approvedConsolePids' };
  for (let index = 0; index < args.length; index++) {
    const flag = args[index];
    if (flag === '--apply' && !result.apply) { result.apply = true; continue; }
    if (!names[flag] || Object.hasOwn(result, names[flag]) || !args[index + 1]) reject('INVALID_ARGUMENTS', '需要明确的 --pid、--session-file、--console-pids；可选 --apply。');
    result[names[flag]] = args[++index];
  }
  if (!/^\d+$/.test(result.pid || '') || !result.sessionFile || !/^\d+(?:,\d+)*$/.test(result.approvedConsolePids || '')) reject('INVALID_ARGUMENTS', '请指定 PID、会话 JSONL 文件和逗号分隔的全部控制台成员。');
  result.pid = Number(result.pid);
  result.approvedConsolePids = result.approvedConsolePids.split(',').map(Number);
  const members = result.approvedConsolePids;
  if (!Number.isSafeInteger(result.pid) || result.pid <= 0 || result.pid >= 0xffffffff ||
      !members.includes(result.pid) || members.length > 128 || new Set(members).size !== members.length ||
      members.some(pid => !Number.isSafeInteger(pid) || pid <= 0 || pid >= 0xffffffff)) reject('INVALID_ARGUMENTS', 'PID 和控制台成员必须是不重复的有效进程编号。');
  return result;
}

async function bindPalControl(options, dependencies = {}) {
  const projectRoot = path.resolve(options.projectRoot || PROJECT);
  if (isInstalledWorkspace(projectRoot)) throw new BridgeError('PROTECTED_PROFILE', 'Pal 工作入口已退役，不能登记控制。', 403);
  const privateRoot = await assertPrivateDirectory(projectRoot);
  const lock = options.apply ? await acquireLock(projectRoot, privateRoot) : null;
  try {
  const before = await readPrivateJsonSnapshot(projectRoot, 'read-sources.json');
  const controlBefore = await readPrivateJsonSnapshot(projectRoot, 'control-sources.json', { optional: true });
  const sources = readSourcesFromValue(before.value);
  const previousControls = controlSourcesFromSnapshot(controlBefore);
  const template = sources.find(source => source.id === 'pal-cli-lab');
  if (!template || template.provider !== 'claude' || template.mode !== 'read-only' || !template.binding ||
      [template.binding.executable, template.binding.configDir, options.sessionFile].some(forbidden)) reject('PAL_TEMPLATE_REQUIRED', '只允许重绑已经明确指定的 Pal 环境，保护环境不可用。');
  const sessionId = path.win32.basename(options.sessionFile || '', '.jsonl');
  if (!UUID.test(sessionId)) reject('INVALID_SESSION_FILE', '需要 UUID 命名的明确会话 JSONL 文件。');
  const selection = { executable: template.binding.executable, configDir: template.binding.configDir,
    sessionFile: options.sessionFile, sessionId, pid: options.pid };
  const draft = await (dependencies.validateDraft || validatePalDraft)(selection);
  const invoke = dependencies.invokeNative || ((request) => require('../bridge/pal-control-session.cjs').invokeNative(request, { pythonPath: template.pythonPath }));
  const identified = await invoke({ operation: 'identify', pid: draft.pid, expectedExe: draft.executable });
  if (!identified?.ok || identified.code !== 'IDENTIFY_OK') reject('PAL_IDENTITY_REJECTED', '指定 Pal 进程身份核对未通过。');
  const binding = { ...draft, phase: 'read-only', createdAt: identified.identity?.createdAt };
  assertProcessSnapshot(binding, identified);
  const registryPath = path.join(binding.configDir, 'sessions', binding.pid + '.json');
  const registry = await (dependencies.readRegistry || readRegistryFile)(registryPath, binding);
  if (registry.pid !== binding.pid || registry.sessionId?.toLowerCase() !== binding.sessionId.toLowerCase() || registry.status !== 'idle') reject('PAL_NOT_IDLE', '明确指定的 Pal 会话必须身份一致且处于空闲状态。');
  const source = { id: 'pal-cli-lab', mode: 'console-input', binding, approvedConsolePids: options.approvedConsolePids };
  const nextSources = sources.map(item => item.id === 'pal-cli-lab' ? { ...item, binding } : item);
  const nextControls = [...previousControls.filter(item => item.id !== source.id), source];
  validateControlSources(nextControls, nextSources);
  const probed = await invoke({ operation: 'probe', pid: binding.pid, expectedExe: binding.executable,
    expectedCreatedAt: binding.createdAt, approvedConsolePids: options.approvedConsolePids });
  if (!probed?.ok || probed.code !== 'PROBE_OK' || !Array.isArray(probed.consolePids) ||
      probed.consolePids.length !== options.approvedConsolePids.length || new Set(probed.consolePids).size !== probed.consolePids.length ||
      probed.consolePids.some(pid => !options.approvedConsolePids.includes(pid))) reject('PAL_CONSOLE_REJECTED', '控制台成员与明确指定的列表不符，未保存绑定。');
  assertProcessSnapshot(binding, probed);
  if (options.apply) {
    await assertOwnLock(lock);
    const readNow = await readPrivateJsonSnapshot(projectRoot, 'read-sources.json');
    const controlNow = await readPrivateJsonSnapshot(projectRoot, 'control-sources.json', { optional: true });
    if (!readNow.bytes.equals(before.bytes) || Boolean(controlNow) !== Boolean(controlBefore) ||
        (controlNow && !controlNow.bytes.equals(controlBefore.bytes))) reject('CONFIG_CHANGED', '绑定预检期间本地配置已变化，请重新核对。');
    // A crash between these replacements leaves a mismatch; server validation
    // fails closed instead of enabling control against the wrong source.
    await replaceJson(projectRoot, before.path, { version: 1, sources: nextSources });
    await assertOwnLock(lock);
    await replaceJson(projectRoot, path.join(privateRoot, 'control-sources.json'), { version: 1, sources: nextControls });
  }
  return { ok: true, code: options.apply ? 'PAL_BINDING_SAVED' : 'PAL_BINDING_CHECKED',
    pid: binding.pid, sessionId: binding.sessionId, written: !!options.apply,
    restartRequired: !!options.apply, inputSent: false, networkChanged: false };
  } finally { if (lock) await releaseLock(lock); }
}

if (require.main === module) {
  if (process.argv.slice(2).join(' ') === '--help') {
    process.stdout.write('Pal 工作入口已退役。实际工作台已停止登记 Pal 控制绑定。\n');
  } else {
    Promise.resolve().then(() => bindPalControl(parseArguments(process.argv.slice(2))))
      .then(result => process.stdout.write(JSON.stringify(result) + '\n'))
      .catch(error => { process.stderr.write(JSON.stringify({ ok: false, code: error.code || 'BINDING_FAILED', message: error instanceof BridgeError ? error.message : '绑定未完成，未尝试发送或更改AI环境。' }) + '\n'); process.exitCode = 1; });
  }
}

// bindingStore moved to bridge/binding-store.cjs; re-exported for older callers.
module.exports = { bindPalControl, parseArguments, bindingStore };
