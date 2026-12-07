'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { retireClaudeBinding } = require('../bridge/claude-retired-windows.cjs');
const { windowProfileId } = require('../bridge/claude-profile.cjs');

async function harness(t) {
  const base = path.join(__dirname, '.tmp'); await fs.mkdir(base, { recursive: true });
  const root = await fs.mkdtemp(path.join(base, 'retire-window-')), local = path.join(root, '.aimix-local'); await fs.mkdir(local);
  t.after(async () => { const relative = path.relative(await fs.realpath(base), await fs.realpath(root)); assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative)); await fs.rm(root, { recursive: true, force: true }); });
  const binding = { profileId: 'pal-cli-lab', phase: 'read-only', pid: 123, createdAt: '134000000000000123',
    executable: 'D:\\SyntheticPal\\bin\\claude.exe', configDir: 'D:\\SyntheticPal\\config',
    sessionFile: 'D:\\SyntheticPal\\config\\projects\\fixture\\00000000-0000-4000-8000-000000000123.jsonl', sessionId: '00000000-0000-4000-8000-000000000123' };
  binding.profileId = windowProfileId(binding);
  const read = path.join(local, 'read-sources.json'), control = path.join(local, 'control-sources.json');
  const source = { id: binding.profileId, provider: 'claude', mode: 'read-only', binding };
  const member = { id: binding.profileId, mode: 'console-input', binding, approvedConsolePids: [123, 456] };
  await fs.writeFile(read, JSON.stringify({ version: 1, sources: [source] }));
  await fs.writeFile(control, JSON.stringify({ version: 1, sources: [member] }));
  const receipt = path.join(local, 'request-keep.json'); await fs.writeFile(receipt, 'retained receipt');
  return { root, read, control, receipt, binding, source, member };
}

test('retirement removes only the exact paired route and retains receipt files', async t => {
  const env = await harness(t);
  await retireClaudeBinding(env.root, env.binding, async () => true);
  assert.deepEqual(JSON.parse(await fs.readFile(env.read, 'utf8')).sources, []);
  assert.deepEqual(JSON.parse(await fs.readFile(env.control, 'utf8')).sources, []);
  assert.equal(await fs.readFile(env.receipt, 'utf8'), 'retained receipt');
});

test('retirement refuses a replaced binding or newly unresolved operation without altering files', async t => {
  const env = await harness(t), before = await fs.readFile(env.read), control = await fs.readFile(env.control);
  await assert.rejects(retireClaudeBinding(env.root, { ...env.binding, createdAt: '134000000000000999' }, async () => true), { code: 'CLAUDE_RETIRE_CHANGED' });
  await assert.rejects(retireClaudeBinding(env.root, env.binding, async () => false), { code: 'CLAUDE_RETIRE_CHANGED' });
  assert.deepEqual(await fs.readFile(env.read), before); assert.deepEqual(await fs.readFile(env.control), control);
});

test('retirement checks both original snapshots after the last operation-state check', async t => {
  const env = await harness(t), updated = JSON.stringify({ version: 1, sources: [env.source], userRevision: 2 });
  await assert.rejects(retireClaudeBinding(env.root, env.binding, async () => { await fs.writeFile(env.read, updated); return true; }), { code: 'CLAUDE_RETIRE_CHANGED' });
  assert.equal(await fs.readFile(env.read, 'utf8'), updated);
  assert.equal(JSON.parse(await fs.readFile(env.control, 'utf8')).sources.length, 1);
});

test('a partially present pair cannot be silently retired', async t => {
  const env = await harness(t); await fs.writeFile(env.control, JSON.stringify({ version: 1, sources: [] }));
  await assert.rejects(retireClaudeBinding(env.root, env.binding, async () => true), { code: 'CLAUDE_RETIRE_CHANGED' });
  assert.equal(JSON.parse(await fs.readFile(env.read, 'utf8')).sources.length, 1);
});
