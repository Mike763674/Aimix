'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { isRetiredClaudeProfileId, accountProfileId } = require('../bridge/claude-profile.cjs');
const { loadReadSources } = require('../bridge/read-only-session.cjs');
const { loadControlSources } = require('../bridge/control-sources.cjs');
const { loadClaudePresets, validateClaudePresets } = require('../bridge/claude-presets.cjs');
const { loadLifecycleSources, validateSources } = require('../bridge/app-lifecycle.cjs');
const { createBridgeServer } = require('../bridge/server.cjs');
const { TransferManager, TARGETS } = require('../bridge/task-transfer.cjs');
const { notificationSource, ReplyNotifications } = require('../bridge/reply-notifications.cjs');
const { QuotaReminders } = require('../bridge/quota-reminders.cjs');
const { bindingStore } = require('../tools/bind-pal-control.cjs');
const RETIRED = 'claude-spare--' + 'a'.repeat(24);
const SID = '11111111-1111-4111-8111-111111111111';

async function temporary(t) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'aimix-retire-new-')));
  await fs.mkdir(path.join(root, '.aimix-local'));
  t.after(async () => { const relative = path.relative(await fs.realpath(os.tmpdir()), root);
    assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative)); await fs.rm(root, { recursive: true, force: true }); });
  return root;
}

test('retired spare-account identities stay distinct and never alias Pal', () => {
  for (const id of ['claude-spare', RETIRED]) {
    assert.equal(isRetiredClaudeProfileId(id), true);
    assert.notEqual(accountProfileId(id), 'pal-cli-lab');
  }
  assert.equal(isRetiredClaudeProfileId('pal-cli-lab'), false);
  assert.deepEqual(TARGETS, ['pal-cli-lab', 'claude-xx', 'claude-line02', 'codex']);
});

test('historical private metadata drops retired entries before opening their paths and preserves active records', async t => {
  const root = await temporary(t), keep = { id: 'codex-local', provider: 'codex', mode: 'read-only', root, file: path.join(root, 'example.jsonl') };
  const save = (name, value) => fs.writeFile(path.join(root, '.aimix-local', name), JSON.stringify(value));
  const retired = [{ id: 'claude-spare', binding: { executable: 'missing-retired-install' } }, { id: RETIRED }];
  await save('read-sources.json', { version: 1, sources: [...retired, keep] });
  await save('control-sources.json', { version: 1, sources: retired });
  await save('claude-presets.json', { version: 1, presets: [{ profileId: 'claude-spare', executable: 'missing-retired-install' }] });
  await save('lifecycle-sources.json', { version: 1, sources: retired, excludedClients: ['claude-desktop'] });
  assert.deepEqual(await loadReadSources(root), [keep]);
  assert.deepEqual(await loadControlSources(root, [keep]), []);
  assert.deepEqual(await loadClaudePresets(root), []);
  assert.deepEqual(await loadLifecycleSources(root), []);
  assert.deepEqual(bindingStore.controlSourcesFromSnapshot({ value: { version: 1, sources: retired } }), []);
  assert.equal((JSON.parse(await fs.readFile(path.join(root, '.aimix-local', 'read-sources.json'), 'utf8'))).sources.length, 3,
    'reading a legacy file does not rewrite or delete its audit data');
});

test('new declarations and CLI configuration/binding reject the retired account before inspection', async () => {
  await assert.rejects(validateClaudePresets([{ profileId: 'claude-spare' }]), { code: 'INVALID_CLAUDE_PRESET' });
  assert.throws(() => validateSources({ version: 1, sources: [{ id: 'claude-spare' }] }), { code: 'INVALID_LIFECYCLE_SOURCE' });
  await assert.rejects(require('../tools/configure-claude-preset.cjs').configureClaudePreset({ profileId: 'claude-spare' }), { code: 'INVALID_ARGUMENTS' });
  await assert.rejects(require('../tools/configure-app-lifecycle.cjs').configureAppLifecycle({ id: 'claude-spare' }), { code: 'INVALID_LIFECYCLE_ARGUMENTS' });
  await assert.rejects(require('../tools/bind-claude-control.cjs').bindClaudeControl({ profileId: RETIRED }), { code: 'INVALID_ARGUMENTS' });
});

test('injected historical metadata creates no retired reader and no bootstrap or app entry', async t => {
  const root = await temporary(t); let controls = 0, starts = 0;
  const app = createBridgeServer({ projectRoot: root, directory: path.join(root, '.aimix-lab', 'run'),
    readSources: [{ id: RETIRED }], controlSources: [{ id: RETIRED }], claudePresets: [{ profileId: 'claude-spare' }],
    createControlSession: () => { controls++; throw new Error('Retired reader must never be constructed'); },
    lifecycleManager: { status: async () => ({ applications: [{ id: 'claude-spare' }, { id: 'pal-cli-lab' }] }),
      start: async () => { starts++; }, close: async () => { starts++; }, shutdown: async () => {} } });
  t.after(() => app.close());
  const origin = await app.listen(0), boot = await fetch(origin + '/api/bootstrap').then(response => response.json());
  assert.equal(boot.profiles.some(profile => isRetiredClaudeProfileId(profile.id)), false);
  const apps = await fetch(origin + '/api/apps').then(response => response.json());
  assert.deepEqual(apps.applications.map(item => item.id), ['pal-cli-lab']);
  for (const id of ['claude-spare', RETIRED]) {
    for (const action of ['events', 'screen', 'questions', 'usage', 'context', 'changes', 'transfer-options', 'transfer-preview']) {
      assert.equal((await fetch(origin + '/api/profiles/' + id + '/' + action)).status, 403);
    }
    for (const action of ['messages', 'resume', 'close-window', 'stop', 'answer']) {
      assert.equal((await fetch(origin + '/api/profiles/' + id + '/' + action, { method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-AImix-CSRF': boot.csrfToken }, body: JSON.stringify({ requestId: 'retired-operation-1' }) })).status, 403);
    }
  }
  for (const action of ['start-options', 'conversations', 'start', 'close', 'show']) {
    const method = ['start-options', 'conversations'].includes(action) ? 'GET' : 'POST';
    assert.equal((await fetch(origin + '/api/apps/claude-spare/' + action, { method,
      headers: { 'X-AImix-CSRF': boot.csrfToken, 'Content-Type': 'application/json' }, ...(method === 'POST' ? { body: '{"requestId":"retired-operation-2"}' } : {}) })).status, 403);
  }
  assert.equal(controls, 0); assert.equal(starts, 0);
});

function manager(root, calls) {
  return new TransferManager({ projectRoot: root, attachmentsRoot: path.join(root, 'attachments'),
    windows: { profile: () => { calls.push('profile'); return null; } }, getSession: () => { calls.push('session'); return null; } });
}

test('retired transfer sources and targets are refused before reading any account', async t => {
  const root = await temporary(t), calls = [], transfers = manager(root, calls);
  await assert.rejects(transfers.options(RETIRED), { code: 'TRANSFER_SOURCE_RETIRED' });
  await assert.rejects(transfers.preview(RETIRED), { code: 'TRANSFER_SOURCE_RETIRED' });
  await assert.rejects(transfers.start({ requestId: 'retired-transfer-1', sourceProfileId: RETIRED, sourceConversationId: SID, target: 'pal-cli-lab' }), { code: 'TRANSFER_SOURCE_RETIRED' });
  await assert.rejects(transfers.start({ requestId: 'retired-transfer-2', sourceProfileId: 'pal-cli-lab', sourceConversationId: SID, target: 'claude-spare' }), { code: 'TRANSFER_TARGET_INVALID' });
  assert.deepEqual(calls, []);
});

test('retired source transfer history survives restart but can never resume or retry', async t => {
  const root = await temporary(t), calls = [], original = manager(root, calls);
  await original.initialize();
  const record = { version: 1, requestId: 'legacy-new-transfer-1', fingerprint: 'legacy', state: 'running', step: 'send', createdAt: Date.now(),
    source: { profileId: RETIRED, account: 'claude-spare', kind: 'claude', conversationId: SID, label: 'Claude 备用号', projectPath: root, closed: true },
    target: { id: 'pal-cli-lab', kind: 'claude', label: 'Pal' }, effort: {}, steps: [{ id: 'send', state: 'running' }], summary: null, message: 'legacy relay' };
  await original.save(record); original.latest = record.requestId; await original.saveIndex();
  const reboot = manager(root, calls); await reboot.initialize();
  const read = await reboot.status(record.requestId);
  assert.equal(read.state, 'interrupted'); assert.equal(read.steps[0].state, 'unknown'); assert.equal(read.canRetry, false);
  assert.equal(reboot.activity().requestId, record.requestId);
  await assert.rejects(reboot.start({ requestId: 'legacy-new-retry-2', retryOf: record.requestId, target: 'pal-cli-lab' }), { code: 'TRANSFER_SOURCE_RETIRED' });
  // Its unknown outcome is not offered for acknowledgement either: the record is kept as it was.
  assert.equal(read.canAcknowledge, false);
  await assert.rejects(reboot.acknowledge(record.requestId), { code: 'TRANSFER_SOURCE_RETIRED' });
  assert.equal(Object.hasOwn(await reboot.read(record.requestId), 'acknowledgedAt'), false);
  assert.deepEqual(calls, []);
});

test('retired account cannot produce task or quota notifications from stale session/reminder metadata', async t => {
  const root = await temporary(t);
  assert.equal(notificationSource({ id: RETIRED, provider: 'claude', kind: 'real' }), null);
  const notifications = new ReplyNotifications({ getSessions: () => [] });
  assert.equal(notifications.alert('quota-reset', 'claude-spare'), null);
  const quotas = new QuotaReminders({ projectRoot: root, notifications });
  await quotas.observe('claude-spare', { available: true, windows: [{ remainingPercent: 0, resetsAt: Date.now() + 60000 }] });
  assert.deepEqual(quotas.reminders, []); await quotas.close(); notifications.close();
});
