'use strict';

// The private binding transaction shared by every binder and by the bridge:
// one exclusive lock file in AImix's private directory (never taken over or
// deleted when it belongs to someone else), atomic private JSON replacement,
// and the saved control sources with retired entries filtered out.
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { assertPrivateDirectory, replacePrivateJson } = require('./private-config.cjs');
const { retiredForWorkspace } = require('./claude-profile.cjs');
const { BridgeError } = require('./errors.cjs');

const reject = (code, message) => { throw new BridgeError(code, message, 409); };

const lockIdentity = stat => stat.dev + ':' + stat.ino + ':' + stat.birthtimeNs;

// The lock is ours only while the named file, the handle we hold and the
// owner/pid we wrote all still match: a replaced, hard-linked or rewritten lock
// is refused and never deleted.
async function assertOwnLock(lock, verifyPayload = true) {
  await assertPrivateDirectory(lock.projectRoot);
  const named = await fs.lstat(lock.file, { bigint: true });
  const opened = await lock.handle.stat({ bigint: true });
  if (!named.isFile() || named.isSymbolicLink() || named.nlink !== 1n || opened.nlink !== 1n ||
      lockIdentity(named) !== lock.identity || lockIdentity(opened) !== lock.identity || named.size > 2048n) {
    reject('CONFIG_LOCK_CHANGED', '事务锁不再属于当前操作，未删除其他锁。');
  }
  if (verifyPayload) {
    const buffer = Buffer.alloc(2049);
    const { bytesRead } = await lock.handle.read(buffer, 0, buffer.length, 0);
    let value;
    try { value = JSON.parse(buffer.subarray(0, bytesRead).toString('utf8')); } catch { reject('CONFIG_LOCK_CHANGED', '事务锁内容发生变化，未自动清除。'); }
    if (value?.owner !== lock.owner || value.pid !== process.pid) reject('CONFIG_LOCK_CHANGED', '事务锁不再属于当前操作，未删除其他锁。');
  }
  const latest = await fs.lstat(lock.file, { bigint: true });
  if (latest.isSymbolicLink() || lockIdentity(latest) !== lock.identity) reject('CONFIG_LOCK_CHANGED', '事务锁身份发生变化，未删除其他锁。');
}

async function releaseLock(lock, verifyPayload = true) {
  try { await assertOwnLock(lock, verifyPayload); await fs.unlink(lock.file); }
  finally { await lock.handle.close(); }
}

// Each protected file set has its own lock name; an existing lock is reported,
// never taken over.
async function acquireLock(projectRoot, privateRoot, { name = 'pal-binding.lock',
  busy = '已有绑定事务或未清理的事务锁；不会抢占或删除其他锁。', writeFailure = null } = {}) {
  const file = path.join(privateRoot, name);
  let handle;
  try { handle = await fs.open(file, 'wx+', 0o600); }
  catch (error) {
    if (error.code === 'EEXIST') reject('CONFIG_LOCKED', busy);
    if (writeFailure) reject('CONFIG_WRITE_FAILED', writeFailure);
    throw error;
  }
  const lock = { projectRoot, file, handle, owner: crypto.randomUUID(), identity: lockIdentity(await handle.stat({ bigint: true })) };
  try {
    await handle.writeFile(JSON.stringify({ owner: lock.owner, pid: process.pid }) + '\n', 'utf8');
    await handle.sync();
    return lock;
  } catch (error) { await releaseLock(lock, false); throw error; }
}

async function replaceJson(projectRoot, file, value) {
  return replacePrivateJson(projectRoot, file, value);
}

function controlSourcesFromSnapshot(snapshot, retirePal = false) {
  if (!snapshot) return [];
  const value = snapshot.value;
  if (!value || typeof value !== 'object' || Array.isArray(value) || value.version !== 1 ||
      Object.keys(value).some(key => !['version', 'sources'].includes(key)) || !Array.isArray(value.sources)) {
    reject('INVALID_CONTROL_SOURCE', '本机控制配置无效，未替换其他绑定。');
  }
  return value.sources.filter(source => !retiredForWorkspace(source?.id, retirePal));
}

const bindingStore = Object.freeze({ acquireLock, assertOwnLock, releaseLock, replaceJson, controlSourcesFromSnapshot });

module.exports = { bindingStore, acquireLock, assertOwnLock, releaseLock, replaceJson, controlSourcesFromSnapshot };
