'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { loadControlSources, validateControlSources } = require('../bridge/control-sources.cjs');
const { loadReadSources } = require('../bridge/read-only-session.cjs');
const { readPrivateJsonSnapshot } = require('../bridge/private-config.cjs');

const BINDING = Object.freeze({ profileId: 'pal-cli-lab', phase: 'read-only', pid: 1234, createdAt: '134000000000000123',
  executable: 'D:\\SyntheticPal\\bin\\claude.exe', configDir: 'D:\\SyntheticPal\\config',
  sessionFile: 'D:\\SyntheticPal\\config\\projects\\fixture\\00000000-0000-4000-8000-000000000123.jsonl', sessionId: '00000000-0000-4000-8000-000000000123' });
const READ = [{ id: 'pal-cli-lab', provider: 'claude', mode: 'read-only', binding: BINDING }];
const SOURCE = { id: 'pal-cli-lab', mode: 'console-input', binding: BINDING, approvedConsolePids: [1234, 4321] };

test('control binding is explicit, immutable and matches the entire readonly identity', () => {
  const [value] = validateControlSources([SOURCE], READ);
  assert.deepEqual(value, SOURCE);
  assert.ok(Object.isFrozen(value) && Object.isFrozen(value.binding) && Object.isFrozen(value.approvedConsolePids));
  for (const field of Object.keys(BINDING)) {
    const binding = { ...BINDING, [field]: field === 'pid' ? 7777 : 'changed' };
    assert.throws(() => validateControlSources([{ ...SOURCE, binding }], READ), { code: 'INVALID_CONTROL_SOURCE' });
  }
  assert.throws(() => validateControlSources([SOURCE], []), { code: 'INVALID_CONTROL_SOURCE' });
  assert.deepEqual(validateControlSources([], READ), []);
});

test('retired accounts, unexpected members and source fields cannot enable a native input route', () => {
  for (const source of [
    { ...SOURCE, id: 'claude-spare' }, { ...SOURCE, mode: 'read-only' }, { ...SOURCE, pythonPath: 'other' },
    { ...SOURCE, approvedConsolePids: [] }, { ...SOURCE, approvedConsolePids: [4321] },
    { ...SOURCE, approvedConsolePids: [1234, 1234] }, { ...SOURCE, approvedConsolePids: [1234, '4321'] },
    { ...SOURCE, approvedConsolePids: [1234, 0] }
  ]) assert.throws(() => validateControlSources([source], READ), { code: 'INVALID_CONTROL_SOURCE' });
  const protectedBinding = { ...BINDING, executable: 'C:\\ClaudeCodeCLI-Isolated\\bin\\claude.exe' };
  assert.throws(() => validateControlSources([{ ...SOURCE, binding: protectedBinding }], [{ ...READ[0], binding: protectedBinding }]), { code: 'INVALID_CONTROL_SOURCE' });
  assert.throws(() => validateControlSources([SOURCE, SOURCE], READ), { code: 'INVALID_CONTROL_SOURCE' });
  for (const id of ['claude-spare', 'claude-spare--' + 'a'.repeat(24)]) {
    const binding = { ...BINDING, profileId: id };
    assert.throws(() => validateControlSources([{ ...SOURCE, id, binding }], [{ ...READ[0], id, binding }]), { code: 'INVALID_CONTROL_SOURCE' });
  }
});

test('bounded local configuration defaults off and rejects malformed or redirected files', async t => {
  const root = path.join(__dirname, '.tmp');
  await fs.mkdir(root, { recursive: true });
  const project = await fs.mkdtemp(path.join(root, 'control-sources-'));
  t.after(async () => {
    const target = await fs.realpath(project);
    const relative = path.relative(await fs.realpath(root), target);
    assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative));
    await fs.rm(target, { recursive: true, force: true });
  });
  assert.deepEqual(await loadControlSources(project, READ), []);
  const privateRoot = path.join(project, '.aimix-local');
  await fs.mkdir(privateRoot);
  const file = path.join(privateRoot, 'control-sources.json');
  await fs.writeFile(file, JSON.stringify({ version: 1, sources: [SOURCE] }));
  assert.deepEqual(await loadControlSources(project, READ), [SOURCE]);
  for (const value of ['{bad', ' '.repeat(32769), JSON.stringify({ version: 2, sources: [SOURCE] }), JSON.stringify({ version: 1, sources: [SOURCE], extra: true })]) {
    await fs.writeFile(file, value);
    await assert.rejects(loadControlSources(project, READ), { code: 'INVALID_CONTROL_SOURCE' });
  }
});

async function configProject(t) {
  const root = path.join(__dirname, '.tmp');
  await fs.mkdir(root, { recursive: true });
  const project = await fs.mkdtemp(path.join(root, 'private-config-'));
  t.after(async () => {
    const target = await fs.realpath(project), relative = path.relative(await fs.realpath(root), target);
    assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative));
    assert.match(path.basename(target), /^private-config-/);
    await fs.rm(target, { recursive: true, force: true });
  });
  const privateRoot = path.join(project, '.aimix-local');
  await fs.mkdir(privateRoot);
  return { project, privateRoot };
}

test('private JSON snapshot supports a bounded nested config and never creates missing directories', async t => {
  const { project, privateRoot } = await configProject(t);
  assert.equal(await readPrivateJsonSnapshot(project, 'gateway/config.json', { optional: true }), null);
  await assert.rejects(fs.stat(path.join(privateRoot, 'gateway')), { code: 'ENOENT' });
  await fs.mkdir(path.join(privateRoot, 'gateway'));
  const bytes = Buffer.from('{"version":1,"enabled":false}\n');
  await fs.writeFile(path.join(privateRoot, 'gateway', 'config.json'), bytes);
  const snapshot = await readPrivateJsonSnapshot(project, 'gateway/config.json', { maxBytes: 128 });
  assert.deepEqual(snapshot.value, { version: 1, enabled: false });
  assert.deepEqual(snapshot.bytes, bytes);
  await assert.rejects(readPrivateJsonSnapshot(project, 'gateway/config.json', { maxBytes: 4 }), { code: 'PRIVATE_CONFIG_TOO_LARGE' });
  await assert.rejects(readPrivateJsonSnapshot(project, '../outside.json'), { code: 'PRIVATE_CONFIG_PATH' });
  await assert.rejects(readPrivateJsonSnapshot(path.join(project, 'ClaudeCodeCLI-Isolated'), 'config.json'), { code: 'PRIVATE_CONFIG_PROTECTED' });
});

test('read-source links are rejected before reading a synthetic protected target', async t => {
  const { project, privateRoot } = await configProject(t);
  const protectedDirectory = path.join(project, 'ClaudeCodeCLI-Isolated');
  await fs.mkdir(protectedDirectory);
  const target = path.join(protectedDirectory, 'synthetic-protected.json');
  await fs.writeFile(target, 'PRIVATE_CANARY_NOT_JSON');
  const link = path.join(privateRoot, 'read-sources.json');
  try { await fs.symlink(target, link, 'file'); }
  catch (error) {
    if (process.platform === 'win32' && ['EPERM', 'EACCES'].includes(error.code)) { t.skip('Windows symlink permission unavailable'); return; }
    throw error;
  }
  await assert.rejects(loadReadSources(project), error => error.code === 'PRIVATE_CONFIG_PATH' && !error.message.includes('PRIVATE_CANARY'));
  await assert.rejects(readPrivateJsonSnapshot(project, 'read-sources.json'), { code: 'PRIVATE_CONFIG_PATH' });
});

test('private-config inode replacement between validation and open fails before returning data', async t => {
  const { project, privateRoot } = await configProject(t);
  const file = path.join(privateRoot, 'read-sources.json');
  await fs.writeFile(file, JSON.stringify({ version: 1, sources: [] }));
  const originalOpen = fs.open;
  let changed = false;
  fs.open = async function(selected, ...args) {
    if (!changed && selected === file && args[0] === 'r') {
      changed = true;
      await fs.rename(file, file + '.old');
      await fs.writeFile(file, JSON.stringify({ secret: 'PRIVATE_CANARY_REPLACEMENT' }));
    }
    return originalOpen.call(fs, selected, ...args);
  };
  try { await assert.rejects(readPrivateJsonSnapshot(project, 'read-sources.json'), { code: 'PRIVATE_CONFIG_CHANGED' }); }
  finally { fs.open = originalOpen; }
  assert.equal(changed, true);
});
