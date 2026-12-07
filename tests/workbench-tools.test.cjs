'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const { readSystemStatus, SystemAlerts } = require('../bridge/system-status.cjs');
const { QuotaReminders } = require('../bridge/quota-reminders.cjs');
const { readProjectChanges } = require('../bridge/project-changes.cjs');
const { saveAttachment, attachmentName } = require('../bridge/attachments.cjs');
const { ReplyNotifications } = require('../bridge/reply-notifications.cjs');

const base = path.join(__dirname, '.tmp');
const certificate = path.join(__dirname, 'fixtures', 'tls-localhost-cert.pem');
// The fixture certificate is valid until 2040-01-01T00:00:00Z.
const EXPIRES = Date.parse('2040-01-01T00:00:00Z');

async function temporary(t, prefix) {
  await fs.mkdir(base, { recursive: true });
  const root = await fs.mkdtemp(path.join(base, prefix));
  t.after(async () => {
    const real = await fs.realpath(root), relative = path.relative(await fs.realpath(base), real);
    assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative));
    await fs.rm(real, { recursive: true, force: true });
  });
  return root;
}

async function statusProject(t, { runtime, renewal, cert = true } = {}) {
  const root = await temporary(t, 'system-status-');
  const remote = path.join(root, '.aimix-local', 'remote'), tls = path.join(root, '.aimix-local', 'gateway', 'tls');
  await fs.mkdir(remote, { recursive: true }); await fs.mkdir(tls, { recursive: true });
  if (runtime) await fs.writeFile(path.join(remote, 'runtime-status.json'), JSON.stringify(runtime));
  if (renewal) await fs.writeFile(path.join(remote, 'renewal-status.json'), JSON.stringify(renewal));
  if (cert) await fs.copyFile(certificate, path.join(tls, 'fullchain.pem'));
  await fs.writeFile(path.join(tls, 'privkey.pem'), 'PRIVATE-KEY-SENTINEL-NEVER-READ');
  return root;
}

const running = at => ({ version: 1, observedAt: new Date(at).toISOString(), supervisorPid: 4242, state: 'running', services: {
  bridge: { state: 'listening', pid: 1, failures: 0, errorCode: null }, gateway: { state: 'listening', pid: 2, failures: 0, errorCode: null },
  frpc: { state: 'running', pid: 3, failures: 1, errorCode: null } } });

test('system status reads only the supervisor and renewal records and the public certificate, never the private key', async t => {
  const now = EXPIRES - 300 * 3600000;
  const root = await statusProject(t, { runtime: running(now - 3000), renewal: { version: 1, state: 'ok', lastSuccess: new Date(now - 3600000).toISOString(), certificate: { secret: 'x' } } });
  const opened = [];
  const { open, readFile } = fs;
  fs.open = async (file, ...rest) => { opened.push(String(file)); return open.call(fs, file, ...rest); };
  fs.readFile = async (file, ...rest) => { opened.push(String(file)); return readFile.call(fs, file, ...rest); };
  t.after(() => { fs.open = open; fs.readFile = readFile; });
  const status = await readSystemStatus({ projectRoot: root, version: '9.9.9', startedAt: now - 7200000, now: () => now });
  assert.equal(opened.some(file => /privkey/i.test(file)), false, 'the private key is never opened');
  assert.equal(JSON.stringify(status).includes('SENTINEL'), false);
  assert.deepEqual(status.alerts, []);
  assert.equal(status.version, '9.9.9'); assert.equal(status.uptimeSeconds, 7200);
  assert.deepEqual(status.runtime.services.map(item => [item.id, item.state, item.failures]), [['bridge', 'listening', 0], ['gateway', 'listening', 0], ['frpc', 'running', 1]]);
  assert.equal(status.certificate.expiresAt, '2040-01-01T00:00:00.000Z'); assert.equal(status.certificate.remainingHours, 300);
  assert.deepEqual(Object.keys(status.renewal).sort(), ['finishedAt', 'lastSuccess', 'startedAt', 'state']);
  assert.equal(JSON.stringify(status).includes('pid'), false, 'process identities are not exposed');
});

test('system status warns when renewal is overdue or failing and when the supervisor or a service is not running', async t => {
  const soon = EXPIRES - 30 * 3600000;
  const failing = await statusProject(t, { runtime: running(soon), renewal: { version: 1, state: 'error', errorCode: 'ACME_NETWORK_TIMEOUT', lastSuccess: null } });
  let status = await readSystemStatus({ projectRoot: failing, now: () => soon });
  assert.deepEqual(status.alerts, [{ code: 'certificate-expiring', level: 'warning', remainingHours: 30 }, { code: 'renewal-failed', level: 'warning', errorCode: 'ACME_NETWORK_TIMEOUT' }]);
  status = await readSystemStatus({ projectRoot: failing, now: () => EXPIRES - 5 * 3600000 });
  assert.equal(status.alerts[0].level, 'error');
  const stale = await statusProject(t, { runtime: running(soon - 10 * 60000) });
  assert.deepEqual((await readSystemStatus({ projectRoot: stale, now: () => soon - 200 * 3600000 })).alerts.map(item => item.code), ['runtime-stale']);
  const at = soon - 100 * 3600000;
  const stopped = await statusProject(t, { runtime: { ...running(at), services: { ...running(at).services, gateway: { state: 'start-failed', failures: 3, errorCode: 'CHILD_IDENTITY_NOT_CONFIRMED' } } } });
  assert.deepEqual((await readSystemStatus({ projectRoot: stopped, now: () => at })).alerts, [{ code: 'service-gateway', level: 'warning', state: 'start-failed' }]);
  const empty = await statusProject(t, { cert: false });
  assert.deepEqual((await readSystemStatus({ projectRoot: empty, now: () => soon })).alerts.map(item => item.code), ['certificate-unavailable', 'runtime-unavailable']);
});

test('certificate alerts reach the phone at most twice per certificate and survive a bridge reload', async t => {
  const root = await statusProject(t, {});
  const sent = [], notifications = { alert: (...args) => { sent.push(args); } };
  let hours = 30, serial = 'AA01';
  const readStatus = async () => ({ certificate: { serialNumber: serial }, alerts: hours < 36 ? [{ code: 'certificate-expiring', level: 'warning', remainingHours: hours }] : [] });
  const first = new SystemAlerts({ projectRoot: root, notifications, readStatus });
  await first.check(); await first.check();
  assert.deepEqual(sent, [['certificate-renewal', 'system', { hours: 30 }]]);
  const reloaded = new SystemAlerts({ projectRoot: root, notifications, readStatus });
  await reloaded.check(); assert.equal(sent.length, 1, 'a reload does not repeat the alert');
  hours = 10; await reloaded.check(); await reloaded.check();
  assert.deepEqual(sent.at(-1), ['certificate-renewal', 'system', { hours: 10 }]); assert.equal(sent.length, 2);
  serial = 'BB02'; hours = 50; await reloaded.check(); assert.equal(sent.length, 2, 'a healthy new certificate sends nothing');
  await first.close(); await reloaded.close();
});

test('dedicated lines retain distinct quota reminders, reset titles and source account IDs', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const root = await statusProject(t, {});
  let clock = Date.parse('2026-10-29T10:00:00Z');
  const notifications = new ReplyNotifications({ getSessions: () => [], now: () => clock });
  const reminders = new QuotaReminders({ projectRoot: root, notifications, now: () => clock });
  t.after(async () => { await reminders.close(); notifications.close(); });
  await reminders.start();
  const reset = clock + 2500;
  const usage = { available: true, windows: [{ id: 'five_hour', remainingPercent: 5, resetAt: new Date(reset).toISOString() }] };
  for (const account of ['claude-xx', 'claude-line02']) await reminders.observe(account, usage);
  clock = reset;
  t.mock.timers.tick(2500);
  await reminders.chain;
  assert.deepEqual(notifications.events.map(({ profileId, title }) => [profileId, title]).sort(), [
    ['claude-line02', '专线 02 额度已重置'], ['claude-xx', 'XX 专线 额度已重置']
  ]);
});

test('quota reminders come only from reads at 10 % or less and fire once when that window resets', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const root = await statusProject(t, {});
  let clock = Date.parse('2026-10-29T10:00:00Z');
  const sent = [], notifications = { alert: (...args) => { sent.push(args); } };
  const reminders = new QuotaReminders({ projectRoot: root, notifications, now: () => clock });
  await reminders.start();
  const reset = clock + 3600000;
  await reminders.observe('pal-cli-lab', { available: true, windows: [
    { id: 'five_hour', remainingPercent: 5, resetAt: new Date(reset).toISOString() },
    { id: 'seven_day', remainingPercent: 8, resetAt: new Date(reset).toISOString() },
    { id: 'other', remainingPercent: 60, resetAt: new Date(reset).toISOString() }] });
  await reminders.observe('codex', { available: true, windows: [{ id: 'codex:primary', remainingPercent: 50, resetsAt: reset }] });
  await reminders.observe('lab-claude', { available: true, windows: [{ id: 'x', remainingPercent: 0, resetsAt: reset }] });
  await reminders.observe('claude-spare', { available: true, windows: [{ id: 'retired', remainingPercent: 0, resetsAt: reset }] });
  const saved = JSON.parse(await fs.readFile(path.join(root, '.aimix-local', 'alerts', 'quota-reminders.json'), 'utf8'));
  assert.deepEqual(saved.reminders.map(item => [item.profileId, item.windowId]), [['pal-cli-lab', 'five_hour'], ['pal-cli-lab', 'seven_day']]);
  t.mock.timers.tick(3599999); await reminders.chain; assert.deepEqual(sent, []);
  clock = reset; t.mock.timers.tick(1); await reminders.chain;
  assert.deepEqual(sent, [['quota-reset', 'pal-cli-lab']], 'windows of one account resetting together notify once');
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(root, '.aimix-local', 'alerts', 'quota-reminders.json'), 'utf8')).reminders, []);
  await reminders.close();
});

test('a reset passed while the bridge was down is announced within 12 hours and dropped after that', async t => {
  const root = await statusProject(t, {});
  const now = Date.parse('2026-10-29T10:00:00Z'), sent = [], notifications = { alert: (...args) => { sent.push(args); } };
  await fs.mkdir(path.join(root, '.aimix-local', 'alerts'), { recursive: true });
  await fs.writeFile(path.join(root, '.aimix-local', 'alerts', 'quota-reminders.json'), JSON.stringify({ version: 1, reminders: [
    { profileId: 'pal-cli-lab', windowId: 'five_hour', resetAt: now - 3600000 },
    { profileId: 'codex', windowId: 'codex:primary', resetAt: now - 13 * 3600000 },
    { profileId: 'claude-spare', windowId: 'bad', resetAt: 'tomorrow' },
    { profileId: 'claude-spare', windowId: 'retired-valid-reset', resetAt: now - 1000 },
    { profileId: 'pal-cli-lab', windowId: 'active-bad-reset', resetAt: 'tomorrow' }] }));
  const reminders = new QuotaReminders({ projectRoot: root, notifications, now: () => now });
  await reminders.start();
  assert.deepEqual(sent, [['quota-reset', 'pal-cli-lab']]);
  assert.deepEqual(reminders.reminders, []);
  await reminders.close();
});

test('nearby quota resets are deduplicated across timer deliveries and restart without suppressing other accounts or later resets', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const root = await statusProject(t, {});
  const base = Date.parse('2026-10-29T10:00:00Z'); let clock = base;
  const sent = [], notifications = { alert: (...args) => sent.push(args) };
  const first = new QuotaReminders({ projectRoot: root, notifications, now: () => clock });
  await first.start();
  await first.observe('pal-cli-lab', { available: true, windows: [
    { id: 'five_hour', remainingPercent: 0, resetAt: new Date(base + 1000).toISOString() },
    { id: 'seven_day', remainingPercent: 0, resetAt: new Date(base + 31000).toISOString() },
    { id: 'later', remainingPercent: 0, resetAt: new Date(base + 121000).toISOString() }
  ] });
  await first.observe('codex', { available: true, windows: [{ id: 'codex:primary', remainingPercent: 0, resetsAt: base + 31000 }] });
  clock = base + 1000; t.mock.timers.tick(1000); await first.chain;
  assert.deepEqual(sent, [['quota-reset', 'pal-cli-lab']]);
  await first.close();
  const restored = new QuotaReminders({ projectRoot: root, notifications, now: () => clock });
  await restored.start();
  clock = base + 31000; t.mock.timers.tick(30000); await restored.chain;
  assert.deepEqual(sent, [['quota-reset', 'pal-cli-lab'], ['quota-reset', 'codex']]);
  clock = base + 121000; t.mock.timers.tick(90000); await restored.chain;
  assert.deepEqual(sent, [['quota-reset', 'pal-cli-lab'], ['quota-reset', 'codex'], ['quota-reset', 'pal-cli-lab']]);
  await restored.close();
});

test('alert notifications use fixed templates for fixed accounts and replay like replies', () => {
  const notifications = new ReplyNotifications({ getSessions: () => [], now: () => 1000 });
  const events = []; notifications.on('reply', value => events.push(value));
  const quota = notifications.alert('quota-reset', 'pal-cli-lab');
  assert.deepEqual({ ...quota, id: undefined }, { id: undefined, profileId: 'pal-cli-lab', sourceId: 'pal-cli-lab', kind: 'alert', alertCode: 'quota-reset', title: 'Pal 额度已重置', createdAt: 1000 });
  assert.equal(notifications.alert('quota-reset', 'codex').title, 'Codex 额度已重置');
  assert.equal(notifications.alert('certificate-renewal', 'system', { hours: 30 }).hours, 30);
  assert.equal(notifications.alert('certificate-renewal', 'system', { hours: 'x' }).hours, undefined);
  for (const [code, profile] of [['quota-reset', 'system'], ['quota-reset', 'claude-spare'], ['quota-reset', 'claude-spare--' + 'a'.repeat(24)],
    ['quota-reset', 'claude-moss'], ['certificate-renewal', 'codex'], ['toString', 'system'], ['custom', 'codex']]) assert.equal(notifications.alert(code, profile), null);
  assert.equal(events.length, 4);
  assert.deepEqual(notifications.replay(events[0].id).events.map(item => item.alertCode), ['quota-reset', 'certificate-renewal', 'certificate-renewal']);
  notifications.close();
});

function git(cwd, ...args) {
  const result = spawnSync('git', ['-c', 'core.hooksPath=', '-c', 'commit.gpgsign=false', '-c', 'user.name=AImix Test', '-c', 'user.email=test@example.invalid', ...args],
    { cwd, encoding: 'utf8', windowsHide: true, timeout: 15000 });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

test('project changes list status and diff without rewriting the git index', { skip: spawnSync('git', ['--version']).status !== 0 }, async t => {
  const root = await temporary(t, 'project-changes-');
  git(root, 'init', '-q', '-b', 'main');
  await fs.writeFile(path.join(root, 'kept.txt'), 'old line\n'); await fs.writeFile(path.join(root, '旧名.txt'), 'rename me\n');
  await fs.writeFile(path.join(root, 'touched.txt'), 'unchanged\n');
  git(root, 'add', '.'); git(root, 'commit', '-q', '-m', 'base');
  await fs.writeFile(path.join(root, 'kept.txt'), 'new line\n');
  git(root, 'mv', '旧名.txt', '新名.txt');
  await fs.writeFile(path.join(root, 'untracked.txt'), 'u\n');
  // An unchanged file with a new timestamp makes a plain `git status` refresh
  // and rewrite the index (verified separately); a read-only view must not.
  const future = new Date(Date.now() + 120000); await fs.utimes(path.join(root, 'touched.txt'), future, future);
  const index = path.join(root, '.git', 'index'), before = await fs.readFile(index), beforeStat = await fs.stat(index);
  const result = await readProjectChanges(path.join(root, '.'));
  assert.equal(result.available, true); assert.equal(result.repository, true);
  assert.equal(path.resolve(result.root).toLowerCase(), (await fs.realpath(root)).toLowerCase());
  assert.match(result.branch, /^main/);
  assert.deepEqual(result.files.map(item => [item.status, item.path, item.from]).sort(), [[' M', 'kept.txt', undefined], ['??', 'untracked.txt', undefined], ['R ', '新名.txt', '旧名.txt']]);
  assert.match(result.diff, /-old line/); assert.match(result.diff, /\+new line/); assert.equal(result.diffTruncated, false);
  assert.deepEqual(await fs.readFile(index), before, 'the index bytes are unchanged');
  assert.equal((await fs.stat(index)).mtimeMs, beforeStat.mtimeMs);
  await assert.rejects(fs.stat(path.join(root, '.git', 'index.lock')), { code: 'ENOENT' });
});

test('project changes handle a folder that is not a repository, a new repository and a missing git', { skip: spawnSync('git', ['--version']).status !== 0 }, async t => {
  // tests/.tmp sits inside AImix's own repository, so a plain folder is made in the OS temp folder.
  const plain = await fs.mkdtemp(path.join(os.tmpdir(), 'aimix-plain-'));
  t.after(() => fs.rm(plain, { recursive: true, force: true }));
  const notRepository = await readProjectChanges(plain);
  assert.deepEqual([notRepository.available, notRepository.repository], [true, false]);
  const outside = await readProjectChanges(path.join(plain, 'missing'));
  assert.deepEqual([outside.available, outside.errorCode], [false, 'PROJECT_UNAVAILABLE']);
  const fresh = await temporary(t, 'project-fresh-');
  git(fresh, 'init', '-q'); await fs.writeFile(path.join(fresh, 'first.txt'), 'staged\n'); git(fresh, 'add', 'first.txt');
  const unborn = await readProjectChanges(fresh);
  assert.equal(unborn.repository, true); assert.deepEqual(unborn.files.map(item => item.status + item.path), ['A first.txt']); assert.match(unborn.diff, /\+staged/);
  const missingGit = await readProjectChanges(fresh, { git: 'aimix-no-such-git-' + process.pid });
  assert.deepEqual([missingGit.available, missingGit.errorCode], [false, 'GIT_UNAVAILABLE']);
});

test('attachments are stored by date outside any project with a safe name, never overwritten, and executables are refused', async t => {
  const root = await temporary(t, 'attachments-');
  const store = path.join(root, 'AImix-Attachments'), now = () => new Date(2026, 9, 29, 19, 5, 7);
  const first = await saveAttachment(Buffer.from('png bytes'), encodeURIComponent('照片 1.png'), { root: store, now });
  assert.equal(first.path, path.join(store, '2026-10-29', '190507-照片_1.png'));
  assert.equal(await fs.readFile(first.path, 'utf8'), 'png bytes'); assert.equal(first.size, 9); assert.match(first.sha256, /^[0-9a-f]{64}$/);
  const second = await saveAttachment(Buffer.from('other'), encodeURIComponent('照片 1.png'), { root: store, now });
  assert.equal(second.path, path.join(store, '2026-10-29', '190507-1-照片_1.png'));
  assert.equal(await fs.readFile(first.path, 'utf8'), 'png bytes', 'an existing file is never replaced');
  assert.equal(attachmentName(encodeURIComponent('..\\..\\Windows\\evil.txt')), 'evil.txt');
  assert.equal(attachmentName(encodeURIComponent('a:b|c?.log')), 'bc.log');
  assert.equal(attachmentName(encodeURIComponent('CON.txt')), '_CON.txt');
  assert.equal(attachmentName(encodeURIComponent('...')), 'attachment');
  for (const name of ['run.exe', 'setup.MSI', 'x.ps1', 'link.lnk', 'page.hta', 'a.bat', 'b.js'])
    await assert.rejects(saveAttachment(Buffer.from('x'), encodeURIComponent(name), { root: store, now }), { code: 'ATTACHMENT_TYPE_BLOCKED' });
  await assert.rejects(saveAttachment(Buffer.alloc(0), 'a.txt', { root: store, now }), { code: 'ATTACHMENT_EMPTY' });
  await assert.rejects(saveAttachment(Buffer.alloc(4 * 1024 * 1024 + 1), 'a.txt', { root: store, now }), { code: 'ATTACHMENT_TOO_LARGE' });
  await assert.rejects(saveAttachment(Buffer.from('x'), '%E0%A4%A', { root: store, now }), { code: 'ATTACHMENT_NAME_INVALID' });
  await assert.rejects(saveAttachment(Buffer.from('x'), undefined, { root: store, now }), { code: 'ATTACHMENT_NAME_REQUIRED' });
  const elsewhere = path.join(root, 'elsewhere'); await fs.mkdir(elsewhere);
  const linked = path.join(root, 'linked'); await fs.symlink(elsewhere, linked, 'junction');
  await assert.rejects(saveAttachment(Buffer.from('x'), 'a.txt', { root: linked, now }), { code: 'ATTACHMENT_FOLDER_UNSAFE' });
  assert.deepEqual(await fs.readdir(elsewhere), [], 'nothing is created through the link');
});

test('uppercase attachment extensions are normalized once while uppercase executable types stay blocked', async t => {
  const root = await temporary(t, 'attachments-case-');
  for (const [name, expected] of [['photo.PNG', 'photo.png'], ['report.PDF', 'report.pdf'], ['data.CsV', 'data.csv'], ['notes', 'notes']]) {
    assert.equal(attachmentName(encodeURIComponent(name)), expected);
    const stored = await saveAttachment(Buffer.from(name), encodeURIComponent(name), { root, now: () => new Date(2026, 9, 30, 10, 0, 0) });
    assert.equal(stored.name, '100000-' + expected);
    assert.equal(await fs.readFile(stored.path, 'utf8'), name);
  }
  for (const name of ['run.EXE', 'script.Ps1', 'script.JS']) {
    assert.throws(() => attachmentName(encodeURIComponent(name)), { code: 'ATTACHMENT_TYPE_BLOCKED' });
  }
});

test('a cut-off git status never lists a partial path or a rename without its origin, and names keep whole characters', () => {
  const { parseStatus } = require('../bridge/project-changes.cjs');
  const { attachmentName } = require('../bridge/attachments.cjs');
  const listing = Buffer.from('## main\u0000 M a.txt\u0000R  new.txt\u0000old.txt\u0000 M partial-na', 'utf8');
  assert.deepEqual(parseStatus(listing, true), { branch: 'main', files: [{ status: ' M', path: 'a.txt' }, { status: 'R ', path: 'new.txt', from: 'old.txt' }], filesTruncated: true });
  const cutRename = Buffer.from('## main\u0000 M a.txt\u0000R  new.txt\u0000', 'utf8');
  assert.deepEqual(parseStatus(cutRename, true).files, [{ status: ' M', path: 'a.txt' }]);
  assert.deepEqual(parseStatus(Buffer.from(' M only.txt\u0000', 'utf8'), false).files, [{ status: ' M', path: 'only.txt' }]);
  const name = attachmentName(encodeURIComponent('report.' + 'x'.repeat(18) + '😀😀'));
  assert.equal(name.isWellFormed(), true); assert.ok(name.startsWith('report.'));
});
