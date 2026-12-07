'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { DownloadStore, DownloadStoreError, FILENAME, DEFAULT_TTL_MS, MAX_TTL_MS, MAX_APK_BYTES } = require('../gateway/download-store.cjs');

const BASE = path.join(__dirname, '.tmp');
const DEVICE = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const APK = Buffer.from('PK\u0003\u0004Synthetic APK fixture only. No live release or account data.');
const sha = value => crypto.createHash('sha256').update(value).digest('hex');

async function fixture(t, Store = DownloadStore) {
  await fs.mkdir(BASE, { recursive: true });
  const root = await fs.mkdtemp(path.join(BASE, 'download-store-'));
  const releases = path.join(root, '.aimix-local', 'android', 'releases');
  await fs.mkdir(releases, { recursive: true });
  const apk = path.join(releases, FILENAME);
  await fs.writeFile(apk, APK);
  let clock = Date.parse('2026-10-26T00:00:00Z');
  const now = () => clock;
  const store = new Store({ projectRoot: root, now });
  await store.initialize();
  t.after(async () => {
    const actual = await fs.realpath(root), relative = path.relative(await fs.realpath(BASE), actual);
    assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative));
    await fs.rm(actual, { recursive: true, force: true });
  });
  return { store, root, apk, now, advance: delta => { clock += delta; },
    file: path.join(root, '.aimix-local', 'gateway', 'downloads.json'),
    lock: path.join(root, '.aimix-local', 'gateway', '.downloads.lock'),
    async reopen() { const result = new DownloadStore({ projectRoot: root, now }); await result.initialize(); return result; } };
}

test('tickets bind a fixed APK and device, persist only a digest, and previews never consume them', async t => {
  const env = await fixture(t);
  const minted = await env.store.mint({ deviceId: DEVICE });
  assert.match(minted.token, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(minted.filename, FILENAME); assert.equal(minted.size, APK.length);
  assert.equal(minted.sha256, sha(APK)); assert.equal(minted.expiresAt, env.now() + DEFAULT_TTL_MS);
  const stored = await fs.readFile(env.file, 'utf8');
  assert.equal(stored.includes(minted.token), false);
  assert.equal(JSON.parse(stored).tickets[0].tokenHash, sha(minted.token));
  assert.equal(JSON.parse(stored).tickets[0].deviceId, DEVICE);
  for (let index = 0; index < 5; index++) {
    const info = await env.store.inspect(minted.token, DEVICE);
    assert.equal(info.state, 'ready'); assert.equal(info.expiresAt, minted.expiresAt);
    assert.equal(Object.isFrozen(info), true);
    assert.deepEqual(Object.keys(info).sort(), ['createdAt', 'expiresAt', 'filename', 'sha256', 'size', 'state']);
  }
  assert.equal(await fs.readFile(env.file, 'utf8'), stored, 'previews must not change the ticket ledger');
});

test('a successful claim is durable before bytes are returned and cannot be repeated after reopening', async t => {
  const env = await fixture(t), minted = await env.store.mint({ deviceId: DEVICE });
  const claimed = await env.store.claim(minted.token, DEVICE);
  assert.deepEqual(claimed.bytes, APK); assert.equal(claimed.sha256, sha(APK)); assert.equal(claimed.state, 'used');
  const disk = JSON.parse(await fs.readFile(env.file, 'utf8'));
  assert.equal(disk.tickets[0].consumedAt, env.now(), 'consumption must already be saved when bytes become observable');
  await assert.rejects(env.store.claim(minted.token, DEVICE), { code: 'DOWNLOAD_USED', status: 410 });
  const restarted = await env.reopen();
  assert.equal((await restarted.inspect(minted.token, DEVICE)).state, 'used');
  await assert.rejects(restarted.claim(minted.token, DEVICE), { code: 'DOWNLOAD_USED' });
});

test('same-instance and independent-instance concurrent claims release bytes at most once', async t => {
  const env = await fixture(t), second = await env.reopen();
  for (const contenders of [[env.store, env.store, env.store], [env.store, second]]) {
    const minted = await env.store.mint({ deviceId: DEVICE });
    const results = await Promise.allSettled(contenders.map(store => store.claim(minted.token, DEVICE)));
    assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
    for (const result of results.filter(result => result.status === 'rejected')) assert.ok(['DOWNLOAD_USED', 'DOWNLOAD_BUSY'].includes(result.reason.code));
    assert.equal((await second.inspect(minted.token, DEVICE)).state, 'used');
  }
});

test('missing, wrong or malformed device/token inputs cannot consume the owner ticket', async t => {
  const env = await fixture(t), minted = await env.store.mint({ deviceId: DEVICE });
  for (const operation of ['inspect', 'claim']) {
    await assert.rejects(env.store[operation](minted.token, undefined), { code: 'DOWNLOAD_DEVICE_REQUIRED', status: 401 });
    await assert.rejects(env.store[operation](minted.token, OTHER), { code: 'DOWNLOAD_DEVICE_MISMATCH', status: 403 });
    for (const invalid of ['', '../file', 'A'.repeat(42), crypto.randomBytes(32).toString('base64url')]) await assert.rejects(env.store[operation](invalid, DEVICE), { code: 'DOWNLOAD_NOT_FOUND', status: 404 });
  }
  assert.equal((await env.store.inspect(minted.token, DEVICE)).state, 'ready');
  assert.deepEqual((await env.store.claim(minted.token, DEVICE)).bytes, APK);
});

test('TTL bounds and expiry are checked again after reading the APK', async t => {
  const env = await fixture(t);
  for (const ttlMs of [0, -1, 1.5, MAX_TTL_MS + 1, Infinity, NaN]) await assert.rejects(env.store.mint({ deviceId: DEVICE, ttlMs }), { code: 'DOWNLOAD_INVALID_TTL' });
  const short = await env.store.mint({ deviceId: DEVICE, ttlMs: 1 }); env.advance(1);
  await assert.rejects(env.store.inspect(short.token, DEVICE), { code: 'DOWNLOAD_EXPIRED', status: 410 });
  await assert.rejects(env.store.claim(short.token, DEVICE), { code: 'DOWNLOAD_EXPIRED' });
  const minted = await env.store.mint({ deviceId: DEVICE, ttlMs: 100 });
  const read = env.store._apkBytes.bind(env.store);
  env.store._apkBytes = async () => { const bytes = await read(); env.advance(100); return bytes; };
  await assert.rejects(env.store.claim(minted.token, DEVICE), { code: 'DOWNLOAD_EXPIRED' });
  assert.equal(JSON.parse(await fs.readFile(env.file, 'utf8')).tickets.find(record => record.tokenHash === sha(minted.token)).consumedAt, null);
});

test('changed, hard-linked, missing and oversized APKs are rejected without serving replacement content', async t => {
  const env = await fixture(t), minted = await env.store.mint({ deviceId: DEVICE });
  await fs.writeFile(env.apk, Buffer.alloc(APK.length, 65));
  await assert.rejects(env.store.claim(minted.token, DEVICE), { code: 'DOWNLOAD_FILE_CHANGED' });
  assert.equal((await env.store.inspect(minted.token, DEVICE)).state, 'ready');
  await fs.writeFile(env.apk, APK);
  const alias = path.join(path.dirname(env.apk), 'hard-link.apk'); await fs.link(env.apk, alias);
  await assert.rejects(env.store.claim(minted.token, DEVICE), { code: 'DOWNLOAD_FILE_UNAVAILABLE' });
  await fs.unlink(alias); await fs.unlink(env.apk);
  await assert.rejects(env.store.mint({ deviceId: DEVICE }), { code: 'DOWNLOAD_FILE_UNAVAILABLE' });
  const handle = await fs.open(env.apk, 'wx'); await handle.truncate(MAX_APK_BYTES + 1); await handle.close();
  await assert.rejects(env.store.mint({ deviceId: DEVICE }), { code: 'DOWNLOAD_FILE_UNAVAILABLE' });
});

test('an uncertain post-commit failure never restores a consumed ticket', async t => {
  class UncertainStore extends DownloadStore {
    async _persist(records, ...args) {
      await super._persist(records, ...args);
      if (records.some(record => record.consumedAt !== null)) throw new DownloadStoreError('DOWNLOAD_COMMIT_UNCONFIRMED', 'Synthetic commit uncertainty');
    }
  }
  const env = await fixture(t, UncertainStore), minted = await env.store.mint({ deviceId: DEVICE });
  await assert.rejects(env.store.claim(minted.token, DEVICE), { code: 'DOWNLOAD_COMMIT_UNCONFIRMED' });
  const restarted = await env.reopen();
  await assert.rejects(restarted.claim(minted.token, DEVICE), { code: 'DOWNLOAD_USED' });
  assert.equal((await restarted.inspect(minted.token, DEVICE)).state, 'used');
});

test('foreign or stale transaction locks are preserved and never reset download state', async t => {
  const env = await fixture(t), minted = await env.store.mint({ deviceId: DEVICE });
  const foreign = '{"owner":"external-or-stale-owner"}\n'; await fs.writeFile(env.lock, foreign);
  await assert.rejects(env.store.claim(minted.token, DEVICE), { code: 'DOWNLOAD_BUSY', status: 409 });
  await assert.rejects(env.store.mint({ deviceId: DEVICE }), { code: 'DOWNLOAD_BUSY' });
  assert.equal(await fs.readFile(env.lock, 'utf8'), foreign);
  await fs.unlink(env.lock);
  assert.equal((await env.store.inspect(minted.token, DEVICE)).state, 'ready');
});

test('unsafe or malformed ledgers cannot create an empty store or reauthorize a ticket', async t => {
  const env = await fixture(t), minted = await env.store.mint({ deviceId: DEVICE });
  const alias = path.join(path.dirname(env.file), 'ledger-alias.json'); await fs.link(env.file, alias);
  await assert.rejects(env.store.claim(minted.token, DEVICE), { code: 'DOWNLOAD_STORE_UNAVAILABLE' });
  await fs.unlink(alias);
  await fs.writeFile(env.file, '{"version":1,"tickets":[{"tokenHash":"bad"}]}');
  await assert.rejects(env.reopen(), { code: 'DOWNLOAD_STORE_INVALID' });
  assert.match(await fs.readFile(env.file, 'utf8'), /"bad"/);
});

test('active ticket capacity is bounded while used and expired records can make room', async t => {
  const env = await fixture(t); const tickets = [];
  for (let index = 0; index < 64; index++) tickets.push(await env.store.mint({ deviceId: DEVICE }));
  assert.ok((await fs.stat(env.file)).size <= 32768);
  await assert.rejects(env.store.mint({ deviceId: DEVICE }), { code: 'DOWNLOAD_LIMIT', status: 429 });
  await env.store.claim(tickets[0].token, DEVICE);
  const replacement = await env.store.mint({ deviceId: DEVICE }); assert.equal(replacement.state, 'ready');
  await assert.rejects(env.store.claim(tickets[0].token, DEVICE), { code: 'DOWNLOAD_NOT_FOUND' });
  env.advance(DEFAULT_TTL_MS);
  const fresh = await env.store.mint({ deviceId: DEVICE }); assert.equal(fresh.state, 'ready');
  assert.equal(JSON.parse(await fs.readFile(env.file, 'utf8')).tickets.length, 1);
});

test('initialization does not require a release and rejects linked private directories', async t => {
  const env = await fixture(t); await fs.unlink(env.apk);
  const restarted = await env.reopen();
  await assert.rejects(restarted.mint({ deviceId: DEVICE }), { code: 'DOWNLOAD_FILE_UNAVAILABLE' });
  const other = path.join(env.root, 'external'); await fs.mkdir(other);
  const link = path.join(env.root, 'linked-project'); await fs.symlink(other, link, 'junction');
  await assert.rejects(new DownloadStore({ projectRoot: link }).initialize(), { code: 'DOWNLOAD_STORE_PATH' });
  assert.deepEqual(await fs.readdir(other), []);
});
