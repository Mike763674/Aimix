'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const profile = require('../bridge/claude-profile.cjs');
const { validatePalSelection } = require('../bridge/pal-preflight.cjs');
const { invokeNative } = require('../bridge/pal-control-session.cjs');
const { ReadOnlySession } = require('../bridge/read-only-session.cjs');
const { assertPrivateDirectory } = require('../bridge/private-config.cjs');
const { ClaudeWindowManager } = require('../bridge/claude-window-manager.cjs');
const { validateSources } = require('../bridge/app-lifecycle.cjs');
const ROOT = 'D:\\ClaudeCodeCLI-SpareAccount-20261115';
const OLD = 'D:\\ClaudeCodeCLI-Isolated';
const SESSION = '00000000-0000-4000-8000-000000000777';
const selection = root => ({ pid: 777, createdAt: '134000000000000777', sessionId: SESSION,
  executable: root + '\\bin\\claude.exe', configDir: root + '\\config', sessionFile: root + '\\config\\projects\\fixture\\' + SESSION + '.jsonl' });

test('retired spare-account identities remain distinguishable for receipts and never alias another account', () => {
  for (const id of ['claude-spare', 'claude-spare--' + 'a'.repeat(24)]) {
    assert.equal(profile.isSpareClaudeProfile(id), true); assert.equal(profile.isRetiredClaudeProfileId(id), true);
  }
  for (const id of ['claude-moss', 'claude-moss--' + 'a'.repeat(24), 'claude-desktop', 'claude-desktop--' + 'a'.repeat(24)]) {
    assert.equal(profile.isClaudeProfileId(id), false); assert.equal(profile.isRetiredClaudeProfileId(id), true);
  }
});

test('spare account and Pal reject each other known install roots; retired root is never allowed', async () => {
  let reads = 0; const options = { resolvePath: async value => { reads++; return value; }, stat: async value => ({ isDirectory: () => value.endsWith('config'), isFile: () => !value.endsWith('config'), nlink: 1 }) };
  await assert.rejects(validatePalSelection(selection(ROOT), { ...options, profileId: 'pal-cli-lab' }), { code: 'PROTECTED_PATH' });
  await assert.rejects(validatePalSelection(selection(OLD), { ...options, profileId: 'claude-spare' }), { code: 'PROTECTED_PATH' });
  await assert.rejects(validatePalSelection(selection('D:\\ClaudeCodeCLI-AccountX'), { ...options, profileId: 'claude-spare' }), { code: 'PROTECTED_PATH' });
  assert.equal(reads, 0, 'cross-account metadata is refused before filesystem inspection');
  assert.equal((await validatePalSelection(selection(ROOT), { ...options, profileId: 'claude-spare' })).profileId, 'claude-spare');
});

test('XX windows keep their own account, paths and native editor context', async () => {
  const root = 'D:\\ClaudeCode-XX-Independent', configDir = root + '\\profile\\config';
  const xx = { ...selection(root), configDir, sessionFile: configDir + '\\projects\\fixture\\' + SESSION + '.jsonl' };
  const id = profile.windowProfileId({ ...xx, profileId: 'claude-xx' });
  assert.equal(profile.accountProfileId(id), 'claude-xx');
  const options = { resolvePath: async value => value, stat: async value => ({
    isDirectory: () => value === configDir, isFile: () => value !== configDir, nlink: 1
  }) };
  assert.equal((await validatePalSelection(xx, { ...options, profileId: id })).profileId, id);
  for (const other of ['pal-cli-lab', 'claude-spare']) {
    await assert.rejects(validatePalSelection(xx, { ...options, profileId: other }), { code: 'PROTECTED_PATH' });
  }
  for (const foreign of [ROOT, OLD, 'D:\\ClaudeStrictLocal', 'D:\\Unrelated']) {
    await assert.rejects(validatePalSelection(selection(foreign), { ...options, profileId: id }), { code: 'PROTECTED_PATH' });
  }
  assert.throws(() => invokeNative({ operation: 'identify', pid: 777, expectedExe: xx.executable }), { code: 'PROTECTED_NATIVE_TARGET' });
  assert.throws(() => invokeNative({ operation: 'check-editor', pid: 777, expectedExe: xx.executable,
    editorContext: { configDir: ROOT + '\\config', sessionId: SESSION } }, { allowInput: true, profileId: id }), { code: 'INVALID_EDITOR_CONTEXT' });
  await assert.rejects(assertPrivateDirectory(root), { code: 'PRIVATE_CONFIG_PROTECTED' });
});

test('native helper opt-in cannot revive retired CLI or cross-account editor metadata', () => {
  let spawned = 0; const options = { allowInput: true, spawnProcess: () => { spawned++; throw new Error('unexpected native spawn'); } };
  for (const allowSpareAccount of [false, true]) assert.throws(() => invokeNative({ operation: 'identify', pid: 777, expectedExe: selection(OLD).executable }, { ...options, allowSpareAccount }), { code: 'PROTECTED_NATIVE_TARGET' });
  assert.throws(() => invokeNative({ operation: 'identify', pid: 777, expectedExe: selection(ROOT).executable }, options), { code: 'PROTECTED_NATIVE_TARGET' });
  assert.throws(() => invokeNative({ operation: 'check-editor', pid: 777, expectedExe: 'D:\\SyntheticPal\\bin\\claude.exe', editorContext: { configDir: ROOT + '\\config', sessionId: SESSION } }, options), { code: 'INVALID_EDITOR_CONTEXT' });
  assert.equal(spawned, 0);
});

test('generic transcript and AImix metadata paths cannot reach the spare account root', async () => {
  assert.throws(() => new ReadOnlySession({ id: 'codex-local', provider: 'codex', mode: 'read-only', root: ROOT, file: ROOT + '\\config\\history.jsonl' }), { code: 'PROTECTED_READ_SOURCE' });
  await assert.rejects(assertPrivateDirectory(ROOT), { code: 'PRIVATE_CONFIG_PROTECTED' });
});

test('restored window bindings must match the current preset executable and config', async () => {
  const current = { ...selection('D:\\ClaudeCodeCLI-AccountX'), profileId: 'pal-cli-lab', phase: 'read-only' };
  const goodId = profile.windowProfileId(current), wrongExe = { ...current, executable: selection(OLD).executable }, wrongConfig = { ...current, configDir: OLD + '\\config' };
  let closed = 0;
  const sessions = new Map([[goodId, { id: goodId, binding: { ...current, profileId: goodId } }],
    ['pal-cli-lab--' + 'b'.repeat(24), { binding: wrongExe, close() { closed++; } }],
    ['pal-cli-lab--' + 'c'.repeat(24), { binding: wrongConfig, close() { closed++; } }],
    ['claude-spare--' + 'd'.repeat(24), { binding: { ...selection(ROOT), profileId: 'claude-spare' }, close() { closed++; } }],
    ['claude-moss', { binding: { ...current, profileId: 'claude-moss' }, close() { closed++; } }]]);
  const controls = new Map([...sessions.keys()].map(id => [id, {}]));
  const manager = new ClaudeWindowManager({ projectRoot: path.join(__dirname, 'fixtures'), presets: [{ profileId: 'pal-cli-lab', label: 'Claude Pal', executable: current.executable, configDir: current.configDir, cliOnly: true, autoBind: true }], sessions, controls, createSession() { throw new Error('No discovery during restore'); } });
  await Promise.resolve();
  assert.deepEqual([...manager.windows.keys()], [goodId]); assert.deepEqual([...sessions.keys()], [goodId]); assert.deepEqual([...controls.keys()], [goodId]); assert.equal(closed, 4);
});

test('lifecycle declarations cannot revive the retired spare account with any launcher', () => {
  const source = { id: 'claude-spare', label: 'Claude 备用号', shortcut: 'D:\\Desktop\\New.lnk', shortcutSha256: 'a'.repeat(64), executable: selection(ROOT).executable,
    pythonPath: 'D:\\Python\\python.exe', launcherExecutable: 'D:\\PowerShell\\pwsh.exe', launchScript: ROOT + '\\Start-ClaudeCode.ps1', launchScriptSha256: 'b'.repeat(64), defaultProject: 'D:\\Projects\\New' };
  assert.throws(() => validateSources({ version: 1, sources: [source] }), { code: 'INVALID_LIFECYCLE_SOURCE' });
  assert.throws(() => validateSources({ version: 1, sources: [{ ...source, launchScript: OLD + '\\Start-ClaudeCode.ps1' }] }), { code: 'INVALID_LIFECYCLE_SOURCE' });
});

test('only exact legacy/new project prompts with no trailing draft are accepted', { skip: process.platform !== 'win32' }, () => {
  const script = String.raw`import importlib.util,sys,unicodedata
spec=importlib.util.spec_from_file_location('lifecycle',sys.argv[1]);m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
root=r'D:\Projects\New'
def screen(text): return {'text':text,'clipped':False,'cursor':{'x':sum(2 if unicodedata.east_asian_width(c) in ('W','F') else 1 for c in text),'y':0}}
for prefix in ['项目文件夹完整路径（回车使用 ','项目文件夹路径（回车使用 ']:
 text=prefix+root+'）:'
 assert m.empty_default_prompt(screen(text),root)
 assert not m.empty_default_prompt(screen(text+' do not overwrite'),root)
 assert not m.empty_default_prompt(screen(text),r'D:\Other')
assert not m.empty_default_prompt(screen(r'PS D:\Projects\New>'),root)
print('exact prompt guards passed')`;
  const result = spawnSync((process.env.AIMIX_TEST_PYTHON || require('node:path').join(require('node:os').homedir(), 'miniconda3', 'python.exe')), ['-I', '-B', '-c', script, path.join(__dirname, '../bridge/native/lifecycle_bridge.py')], { encoding: 'utf8', windowsHide: true, timeout: 10000 });
  assert.equal(result.status, 0, result.stderr); assert.match(result.stdout, /exact prompt guards passed/);
});
