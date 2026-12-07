'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { acquireFileLock, removeIfAbandoned } = require('../bridge/file-lock.cjs');

const errors = {
  busy: () => Object.assign(new Error('busy'), { code: 'LOCK_BUSY' }),
  unsafe: () => Object.assign(new Error('unsafe'), { code: 'LOCK_UNSAFE' }),
  changed: () => Object.assign(new Error('changed'), { code: 'LOCK_CHANGED' })
};

async function directory(t) {
  const base = path.join(__dirname, '.tmp'); await fs.mkdir(base, { recursive: true });
  const root = await fs.mkdtemp(path.join(base, 'file-lock-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return root;
}
// A PID that certainly belonged to a process which has exited.
function exitedPid() { return spawnSync(process.execPath, ['-e', ''], { windowsHide: true }).pid; }
async function age(file, ms) { const at = new Date(Date.now() - ms); await fs.utimes(file, at, at); }

test('a lock whose holder process is gone is recovered, while a live holder keeps it', async t => {
  const root = await directory(t), file = path.join(root, 'a.lock');
  await fs.writeFile(file, JSON.stringify({ owner: 'gone', pid: exitedPid() }) + '\n');
  const lock = await acquireFileLock(file, errors);
  assert.equal(JSON.parse(await fs.readFile(file, 'utf8')).pid, process.pid);
  await assert.rejects(acquireFileLock(file, errors), { code: 'LOCK_BUSY' });
  await lock.release();
  await assert.rejects(fs.stat(file), { code: 'ENOENT' });
});

test('a lock never completed (empty or unreadable) is recovered only after its grace period', async t => {
  const root = await directory(t), file = path.join(root, 'b.lock');
  await fs.writeFile(file, '');
  await assert.rejects(acquireFileLock(file, errors), { code: 'LOCK_BUSY' }, 'a creator may still be writing it');
  await age(file, 60000);
  const lock = await acquireFileLock(file, errors); await lock.release();
  await fs.writeFile(file, '{"owner":"older-release"}\n'); await age(file, 60000);
  assert.equal(await removeIfAbandoned(file, errors), true);
});

test('a PID reused by another process no longer refreshes the lock and is recovered once stale', async t => {
  const root = await directory(t), file = path.join(root, 'c.lock');
  // process.pid exists, as a reused PID would; only the missing refresh tells.
  await fs.writeFile(file, JSON.stringify({ owner: 'previous-bridge', pid: process.pid }) + '\n');
  await assert.rejects(acquireFileLock(file, errors), { code: 'LOCK_BUSY' });
  await age(file, 120000);
  const lock = await acquireFileLock(file, errors); await lock.release();
});

test('the holder refreshes its lock while holding it, and release removes only its own lock', async t => {
  const root = await directory(t), file = path.join(root, 'd.lock');
  const lock = await acquireFileLock(file, { ...errors, heartbeatMs: 20 });
  await age(file, 120000);
  await new Promise(resolve => setTimeout(resolve, 120));
  assert.ok(Date.now() - (await fs.stat(file)).mtimeMs < 5000, 'the heartbeat keeps a held lock fresh');
  assert.equal(await removeIfAbandoned(file, errors), false);
  await fs.unlink(file); await fs.writeFile(file, JSON.stringify({ owner: 'other', pid: process.pid }) + '\n');
  await assert.rejects(lock.release(), { code: 'LOCK_CHANGED' });
  assert.equal(JSON.parse(await fs.readFile(file, 'utf8')).owner, 'other');
});

test('links and oversized lock files are never removed', async t => {
  const root = await directory(t), file = path.join(root, 'e.lock');
  await fs.writeFile(file, 'x'.repeat(4096)); await age(file, 120000);
  await assert.rejects(acquireFileLock(file, errors), { code: 'LOCK_UNSAFE' });
  assert.equal((await fs.stat(file)).size, 4096);
});

test('a download ledger left locked by a terminated gateway recovers without a restart', async t => {
  const { DownloadStore } = require('../gateway/download-store.cjs');
  const root = await directory(t);
  await fs.mkdir(path.join(root, '.aimix-local', 'gateway'), { recursive: true });
  const lock = path.join(root, '.aimix-local', 'gateway', '.downloads.lock');
  await fs.writeFile(lock, JSON.stringify({ owner: 'terminated-gateway', pid: exitedPid() }) + '\n');
  const store = new DownloadStore({ projectRoot: root });
  await store.initialize();
  await assert.rejects(fs.stat(lock), { code: 'ENOENT' });
  // A live foreign lock still blocks, and that failure is not cached.
  const fresh = new DownloadStore({ projectRoot: root });
  await fs.writeFile(lock, JSON.stringify({ owner: 'live-gateway', pid: process.pid }) + '\n');
  await assert.rejects(fresh.initialize(), { code: 'DOWNLOAD_BUSY' });
  await fs.unlink(lock);
  assert.equal(await fresh.initialize(), fresh);
});
