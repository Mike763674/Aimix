'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { normalizeCreationPermission, readCreationPermission } = require('../bridge/codex-create-permission.cjs');

test('creation selection uses the saved native user choice and never guesses Full Access from an unsupported profile', () => {
  const state = mode => ({ 'electron-persisted-atom-state': { 'permission-selection-by-host-id:local': { kind: 'agent-mode', agentMode: mode } } });
  for (const [saved, expected] of [['full-access', 'full-access'], ['auto', 'default'], ['read-only', 'read-only']]) {
    const permission = normalizeCreationPermission(state(saved), 1000);
    assert.equal(permission.mode, expected); assert.equal(permission.available, true); assert.equal(permission.verified, true);
    assert.equal(permission.source, 'codex-desktop-selection');
  }
  const malformed = state('full-access'); malformed['electron-persisted-atom-state']['permission-selection-by-host-id:local'] = { kind: 'permission-profile', profileId: 'unknown-custom' };
  malformed['electron-persisted-atom-state']['agent-mode-by-host-id'] = { local: 'full-access' };
  assert.equal(normalizeCreationPermission(malformed).available, false, 'an explicit unknown selection must not fall back to an older full-access atom');
  assert.equal(normalizeCreationPermission({}).available, false);
  assert.equal(normalizeCreationPermission(state('unrecognized')).available, false);
  assert.equal(normalizeCreationPermission(state('chat')).available, false, 'product surface is not a permission mode');
});

test('owner-scoped desktop preferences use only the active owner and never stale global or other-account choices', () => {
  const owner = 'a'.repeat(64), other = 'b'.repeat(64);
  const atoms = mode => ({ 'permission-selection-by-host-id:local': { kind: 'agent-mode', agentMode: mode } });
  const state = { 'electron-renderer-content-owner': owner };
  state['electron-persisted-atom-state'] = atoms('full-access');
  state['electron-owner-atoms:' + other] = atoms('full-access');
  assert.equal(normalizeCreationPermission(state).available, false);
  for (const [saved, expected] of [['read-only', 'read-only'], ['auto', 'default'], ['full-access', 'full-access']]) {
    state['electron-owner-atoms:' + owner] = atoms(saved);
    assert.equal(normalizeCreationPermission(state).mode, expected);
  }
  for (const selection of [{ kind: 'permission-profile', profileId: 'custom' }, { kind: 'agent-mode', agentMode: 'unknown' }, null]) {
    state['electron-owner-atoms:' + owner] = { 'permission-selection-by-host-id:local': selection, 'agent-mode-by-host-id': { local: 'full-access' } };
    assert.equal(normalizeCreationPermission(state).available, false);
  }
  state['electron-owner-atoms:' + owner] = atoms('full-access');
  for (const malformed of ['', null, {}, 'other-owner', '../' + owner]) {
    assert.equal(normalizeCreationPermission({ ...state, 'electron-renderer-content-owner': malformed }).available, false);
  }
});

test('permission preview reads only bounded native preferences without writing or exposing unrelated data', async t => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'aimix-create-permission-')));
  t.after(async () => { const real = await fs.realpath(root), relative = path.relative(await fs.realpath(os.tmpdir()), real); assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative)); await fs.rm(real, { recursive: true, force: true }); });
  const sessions = path.join(root, 'sessions'); await fs.mkdir(sessions);
  const file = path.join(root, '.codex-global-state.json');
  const bytes = JSON.stringify({ 'electron-persisted-atom-state': { 'agent-mode-by-host-id': { local: 'full-access' }, unrelatedSecret: 'PRIVATE_CANARY' } });
  await fs.writeFile(file, bytes);
  const permission = await readCreationPermission({ transcriptRoot: sessions }, { now: () => 1000 });
  assert.equal(permission.mode, 'full-access'); assert.equal(JSON.stringify(permission).includes('PRIVATE_CANARY'), false);
  assert.equal(await fs.readFile(file, 'utf8'), bytes);
  const owner = 'c'.repeat(64), scoped = JSON.stringify({ 'electron-renderer-content-owner': owner,
    ['electron-owner-atoms:' + owner]: { 'permission-selection-by-host-id:local': { kind: 'agent-mode', agentMode: 'read-only' }, unrelatedSecret: 'PRIVATE_CANARY' } });
  await fs.writeFile(file, scoped);
  const migrated = await readCreationPermission({ transcriptRoot: sessions }, { now: () => 1000 });
  assert.equal(migrated.mode, 'read-only'); assert.equal(JSON.stringify(migrated).includes('PRIVATE_CANARY'), false);
  assert.equal(await fs.readFile(file, 'utf8'), scoped);
  await fs.writeFile(file, '{invalid'); assert.equal((await readCreationPermission({ transcriptRoot: sessions })).available, false);
});
