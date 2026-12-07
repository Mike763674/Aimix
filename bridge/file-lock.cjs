'use strict';

// One cross-process lock file per guarded record (an application switch, a
// first-transcript marker, the download ledger). The holder creates the file
// exclusively, writes its owner token and PID, and refreshes the file's time
// while it holds it. A waiter removes a lock only when it is provably
// abandoned:
//   - its PID no longer exists (only ESRCH proves that),
//   - it was never completed (empty or unreadable) and is older than a short
//     grace period, which a live holder never needs between create and write,
//   - or its holder stopped refreshing it for much longer than the refresh
//     interval, which happens when the recorded PID now belongs to another
//     process (Windows reuses PIDs quickly).
// The holder keeps no handle open after writing, so releasing never leaves a
// delete-pending file behind that a concurrent create would trip over.
const fs = require('node:fs/promises');
const crypto = require('node:crypto');

const HEARTBEAT_MS = 5000;
const STALE_MS = 30000;
const INCOMPLETE_GRACE_MS = 10000;
const MAX_LOCK_BYTES = 1024;

const identity = stat => stat.dev + ':' + stat.ino + ':' + stat.birthtimeNs;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function processGone(pid) {
  try { process.kill(pid, 0); return false; }
  catch (error) { return error.code === 'ESRCH'; }
}

// Returns true when an abandoned lock was removed, false when it is held, and
// throws `unsafe()` for a link or an oversized file, which is never touched.
async function removeIfAbandoned(file, { now = Date.now, staleMs = STALE_MS, graceMs = INCOMPLETE_GRACE_MS, unsafe } = {}) {
  let before;
  try { before = await fs.lstat(file, { bigint: true }); }
  catch (error) { if (error.code === 'ENOENT') return true; throw error; }
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1n || before.size > BigInt(MAX_LOCK_BYTES)) throw unsafe();
  let text;
  try { text = await fs.readFile(file, 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return true; throw error; }
  let value = null;
  try { value = JSON.parse(text); } catch { value = null; }
  const age = now() - Number(before.mtimeMs ?? before.mtimeNs / 1000000n);
  const complete = value && typeof value.owner === 'string' && Number.isSafeInteger(value.pid) && value.pid > 0;
  let abandoned;
  if (!complete) abandoned = age > graceMs;
  else abandoned = processGone(value.pid) || age > staleMs;
  if (!abandoned) return false;
  try {
    const after = await fs.lstat(file, { bigint: true });
    // Replaced or refreshed meanwhile: it is someone's live lock after all.
    if (identity(after) !== identity(before) || after.isSymbolicLink() || after.mtimeNs !== before.mtimeNs ||
        await fs.readFile(file, 'utf8') !== text) return false;
    await fs.unlink(file);
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  return true;
}

async function acquireFileLock(file, { deadlineMs = 0, pollMs = 25, heartbeatMs = HEARTBEAT_MS, staleMs = STALE_MS, graceMs = INCOMPLETE_GRACE_MS,
  now = Date.now, busy, unsafe, changed } = {}) {
  const owner = crypto.randomUUID(), content = JSON.stringify({ owner, pid: process.pid }) + '\n';
  const deadline = Date.now() + deadlineMs;
  while (true) {
    let handle;
    try { handle = await fs.open(file, 'wx', 0o600); }
    catch (error) {
      // A lock being released may still be delete-pending for a moment.
      if (!['EEXIST', 'EPERM', 'EACCES', 'EBUSY'].includes(error.code)) throw error;
      if (error.code === 'EEXIST' && await removeIfAbandoned(file, { now, staleMs, graceMs, unsafe })) continue;
      if (Date.now() >= deadline) throw busy();
      await sleep(pollMs); continue;
    }
    let lockIdentity;
    try {
      await handle.writeFile(content); await handle.sync();
      lockIdentity = identity(await handle.stat({ bigint: true }));
    } catch (error) {
      await handle.close().catch(() => {});
      await fs.unlink(file).catch(() => {});
      throw error;
    }
    await handle.close();
    const timer = setInterval(() => { const at = new Date(); void fs.utimes(file, at, at).catch(() => {}); }, heartbeatMs);
    timer.unref?.();
    let released = false;
    return {
      file, owner, identity: lockIdentity,
      // Removes only this exact lock; a replaced or foreign lock is left intact.
      async release() {
        if (released) return; released = true; clearInterval(timer);
        const current = await fs.lstat(file, { bigint: true });
        if (identity(current) !== lockIdentity || current.isSymbolicLink() || await fs.readFile(file, 'utf8') !== content) throw changed();
        await fs.unlink(file);
      }
    };
  }
}

module.exports = { acquireFileLock, removeIfAbandoned, HEARTBEAT_MS, STALE_MS, INCOMPLETE_GRACE_MS };
