'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { ClaudeWindowManager } = require('../bridge/claude-window-manager.cjs');

test('transfer window lookup requires the exact account and full live process identity', () => {
  const manager = new ClaudeWindowManager({ projectRoot: 'C:\\fixture', sessions: new Map(), controls: new Map(), createSession: () => {},
    presets: [{ profileId: 'pal-cli-lab', cliOnly: true, autoBind: true }] });
  const id = 'pal-cli-lab--' + '1'.repeat(24), otherId = 'claude-spare--' + '2'.repeat(24);
  const identity = { pid: 123, createdAt: '134000000000000123', exe: 'C:\\fixture\\pal\\claude.exe' };
  const binding = { pid: identity.pid, createdAt: identity.createdAt, executable: identity.exe };
  const selected = { id, binding, running: true, revoked: false };
  manager.windows.set(id, selected);
  manager.windows.set(otherId, { id: otherId, binding: { ...binding, executable: 'C:\\fixture\\new\\claude.exe' }, running: true });
  assert.equal(manager.hasAccount('pal-cli-lab'), true); assert.equal(manager.hasAccount('claude-spare'), false);
  assert.equal(manager.hasAccount('claude-moss'), false); assert.equal(manager.hasAccount(id), false);
  assert.equal(manager.findWindow('pal-cli-lab', identity), id);
  assert.equal(manager.findWindow('pal-cli-lab', { ...identity, exe: identity.exe.toUpperCase() }), id);
  for (const changed of [{ pid: 124 }, { createdAt: '134000000000000124' }, { exe: undefined }, { exe: 'C:\\fixture\\new\\claude.exe' }]) {
    assert.equal(manager.findWindow('pal-cli-lab', { ...identity, ...changed }), null);
  }
  assert.equal(manager.findWindow('claude-spare', identity), null);
  assert.equal(manager.findWindow('claude-moss', identity), null);
  selected.running = false; assert.equal(manager.findWindow('pal-cli-lab', identity), null);
  selected.running = true; selected.revoked = true; assert.equal(manager.findWindow('pal-cli-lab', identity), null);
});
