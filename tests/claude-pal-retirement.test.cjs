'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { createBridgeServer } = require('../bridge/server.cjs');
const { routeFor } = require('../gateway/server.cjs');
const { loadReadSources } = require('../bridge/read-only-session.cjs');
const { loadControlSources } = require('../bridge/control-sources.cjs');
const { loadClaudePresets } = require('../bridge/claude-presets.cjs');
const { loadLifecycleSources } = require('../bridge/app-lifecycle.cjs');
const { TransferManager } = require('../bridge/task-transfer.cjs');
const { QuotaReminders } = require('../bridge/quota-reminders.cjs');
const pal = 'pal-cli-lab', window = pal + '--' + 'a'.repeat(24);
const sid = '11111111-1111-4111-8111-111111111111';

async function fixture(t) {
  const temp = await fs.realpath(os.tmpdir()), root = await fs.mkdtemp(path.join(temp, 'aimix-pal-retired-'));
  const local = path.join(root, '.aimix-local');
  await fs.mkdir(local);
  t.after(async () => {
    assert.equal(path.dirname(await fs.realpath(root)), temp);
    assert.ok(path.basename(root).startsWith('aimix-pal-retired-'));
    await fs.rm(root, { recursive: true, force: true });
  });
  const save = (name, value) => fs.writeFile(path.join(local, name), JSON.stringify(value));
  return { root, local, save };
}

test('production excludes stale Pal identity data before inspecting file paths and rejects its API at both hops', async t => {
  const { root, save } = await fixture(t);
  const stale = [pal, window].map(id => ({ id, binding: { executable: 'retired-file-not-opened' } }));
  for (const name of ['read-sources', 'control-sources', 'lifecycle-sources']) await save(name + '.json', { version: 1, sources: stale });
  await save('claude-presets.json', { version: 1, presets: [{ profileId: pal, executable: 'retired-file-not-opened' }] });
  assert.deepEqual(await loadReadSources(root, true), []);
  assert.deepEqual(await loadControlSources(root, [], true), []);
  assert.deepEqual(await loadLifecycleSources(root, true), []);
  assert.deepEqual(await loadClaudePresets(root, true), []);
  const never = () => assert.fail('retired runtime was accessed');
  const app = createBridgeServer({ projectRoot: root, directory: path.join(root, '.aimix-lab', 'run'), productionWorkspace: true,
    readSources: stale, controlSources: stale, claudePresets: [{ profileId: pal }], createControlSession: never,
    lifecycleManager: { status: async () => ({ applications: [pal, 'claude-xx', 'codex-desktop'].map(id => ({ id })) }), start: never, close: never, show: never, startOptions: never } });
  const origin = await app.listen(0);
  t.after(() => app.close());
  for (const query of ['', '?snapshot=1']) {
    const boot = await (await fetch(origin + '/api/bootstrap' + query)).json();
    assert.deepEqual(boot.productionWorkspace.retiredClaudeAccounts, [pal]);
    assert.equal(boot.profiles.some(item => item.id.startsWith(pal)), false);
  }
  assert.deepEqual((await (await fetch(origin + '/api/apps')).json()).applications.map(item => item.id), ['claude-xx', 'codex-desktop']);
  for (const id of [pal, window]) {
    for (const [group, actions] of [['profiles', ['events', 'stream', 'screen', 'usage', 'context', 'messages', 'stop', 'resume', 'close-window', 'transfer-options']],
      ['apps', ['start-options', 'conversations', 'start', 'close', 'show']]]) {
      for (const action of actions) {
        const url = new URL('/api/' + group + '/' + id + '/' + action, origin);
        const method = ['messages','stop','resume','close-window','start','close','show'].includes(action) ? 'POST' : 'GET';
        assert.equal((await fetch(url, { method })).status, 403);
        assert.throws(() => routeFor(method, url), { code: 'PROTECTED_PROFILE' });
      }
    }
  }
});

test('retired transfers disappear from bootstrap, cannot be retried, and cannot reserve a remaining conversation', async t => {
  const { root, local, save } = await fixture(t), req = 'retired-operation-test-1';
  const hash = value => crypto.createHash('sha256').update(value).digest('hex');
  await fs.mkdir(path.join(local, 'transfer-operations'));
  const source = { account: 'codex', conversationId: sid, profileId: 'codex-' + sid };
  await save('transfer-operations/' + hash(req) + '.json', { version: 1, requestId: req, source, target: { id: pal }, steps: [], state: 'unknown' });
  await save('transfer-operations/index.json', { version: 1, latest: req, completed: [{ requestId: req, targetId: 'codex', conversationId: sid, completedAt: 1, sourceLabel: 'Claude Pal' }] });
  const never = () => assert.fail('retired window was accessed');
  const transfers = new TransferManager({ projectRoot: root, attachmentsRoot: path.join(root, 'attachments'), retirePal: true,
    windows: { profile: never }, getSession: never });
  await transfers.initialize();
  assert.deepEqual(transfers.accounts, ['claude-xx', 'claude-line02', 'codex']);
  assert.equal(transfers.activity(), null);
  assert.equal(transfers.origin({ id: 'codex-' + sid, conversationId: sid }), null);
  await assert.rejects(transfers.retryOptions(req));
  await assert.rejects(transfers.start({ requestId: 'retired-target-request', sourceProfileId: 'codex-' + sid, sourceConversationId: sid, target: pal }), { code: 'TRANSFER_TARGET_INVALID' });
  await assert.rejects(transfers.options(window), { code: 'TRANSFER_SOURCE_RETIRED' });
  await save('transfer-operations/' + transfers.sourceReservationName(source), { version: 1, account: source.account, conversationId: sid, requestId: req });
  assert.equal(await transfers.blockingTransfer(source), null);
});

test('old quota timers do not send Pal notifications after retirement', async t => {
  const { root, local, save } = await fixture(t), now = Date.now(), alerts = [];
  await fs.mkdir(path.join(local, 'alerts'));
  await save('alerts/quota-reminders.json', { reminders: [pal, 'claude-xx'].map(profileId => ({ profileId, windowId: 'short', resetAt: now - 10 })), announced: [] });
  const reminders = new QuotaReminders({ projectRoot: root, retirePal: true, now: () => now, notifications: { alert: (...args) => alerts.push(args) } });
  await reminders.start();
  await reminders.observe(pal, { available: true, windows: [{ id: 'short', remainingPercent: 1, resetsAt: now + 1000 }] });
  assert.deepEqual(alerts, [['quota-reset', 'claude-xx']]);
  assert.equal(reminders.reminders.length, 0);
  await reminders.close();
});

test('installed workspace refuses every Pal registration before registry or native access', async () => {
  const { configureAppLifecycle } = require('../tools/configure-app-lifecycle.cjs');
  const { configureClaudePreset } = require('../tools/configure-claude-preset.cjs');
  const { bindClaudeControl } = require('../tools/bind-claude-control.cjs');
  const { bindPalControl } = require('../tools/bind-pal-control.cjs');
  const { ReplyNotifications, notificationSource } = require('../bridge/reply-notifications.cjs');
  const { ReadOnlySession } = require('../bridge/read-only-session.cjs');
  await assert.rejects(configureAppLifecycle({ id: pal }), /已退役/);
  await assert.rejects(configureClaudePreset({ profileId: pal }), /已退役/);
  await assert.rejects(bindPalControl({}), { code: 'PROTECTED_PROFILE' });
  await assert.rejects(bindClaudeControl({ profileId: window, pid: 1, executable: 'unused.exe', configDir: 'unused-config',
    sessionFile: 'unused-file', approvedConsolePids: [1] }), { code: 'PROTECTED_PROFILE' });
  const folder = path.join(os.tmpdir(), 'ClaudeStrictLocal', 'config');
  assert.throws(() => new ReadOnlySession({ id: 'codex-local', mode: 'read-only', provider: 'codex', root: folder, file: path.join(folder, 'item.jsonl') }), { code: 'PROTECTED_READ_SOURCE' });
  assert.equal(notificationSource({ id: window, kind: 'real' }, true), null);
  const notifications = new ReplyNotifications({ getSessions: () => [], retirePal: true });
  assert.equal(notifications.alert('quota-reset', pal), null);
  notifications.close();
});
