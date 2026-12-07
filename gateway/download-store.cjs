'use strict';

// Local administration creates a ticket for one already-authenticated device.
// HTTP code must check that device's live pairing before calling this store.
// A ticket is durably consumed before any APK bytes leave claim().
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { assertPrivateDirectory, readPrivateJsonSnapshot } = require('../bridge/private-config.cjs');
const { loadAppRelease, RELEASE_FILENAME } = require('./app-release.cjs');
const { acquireFileLock } = require('../bridge/file-lock.cjs');

const FILENAME = 'AImix-0.12.0.apk';
const DEFAULT_TTL_MS = 30 * 60 * 1000;
const MAX_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_APK_BYTES = 50 * 1024 * 1024;
const MAX_RECORDS = 64;
const MAX_STORE_BYTES = 32768;
const RECORD = 'gateway/downloads.json';
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const HASH = /^[a-f0-9]{64}$/;
const SECRET = /^[A-Za-z0-9_-]{43}$/;
const samePath = (a, b) => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
const identity = stat => `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
const digest = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const validTime = value => Number.isSafeInteger(value) && value >= 0;

class DownloadStoreError extends Error {
  constructor(code, message, status = 503) { super(message); this.name = 'DownloadStoreError'; this.code = code; this.status = status; }
}
function failure(code, status = 503) {
  const messages = {
    DOWNLOAD_NOT_FOUND: '下载链接不存在。', DOWNLOAD_DEVICE_REQUIRED: '请先恢复此设备的配对。',
    DOWNLOAD_DEVICE_MISMATCH: '该下载链接不属于此设备。', DOWNLOAD_EXPIRED: '下载链接已过期。',
    DOWNLOAD_USED: '此下载链接已经领取过，不能再次下载。', DOWNLOAD_FILE_CHANGED: '安装包已更新，请重新生成下载链接。',
    DOWNLOAD_FILE_UNAVAILABLE: '安装包暂时不可用。', DOWNLOAD_BUSY: '下载状态正在处理，请稍后检查。',
    DOWNLOAD_LIMIT: '有效下载链接已达上限。', DOWNLOAD_INVALID_TTL: '下载链接有效期必须在一天以内。'
  };
  return new DownloadStoreError(code, messages[code] || '下载状态无法安全读取或保存。', status);
}
function deviceId(value) {
  if (typeof value !== 'string' || !UUID.test(value)) throw failure('DOWNLOAD_DEVICE_REQUIRED', 401);
  return value.toLowerCase();
}
function validToken(value) {
  return typeof value === 'string' && SECRET.test(value) && Buffer.from(value, 'base64url').length === 32 &&
    Buffer.from(value, 'base64url').toString('base64url') === value;
}
function metadata(record) {
  return Object.freeze({ filename: record.filename, size: record.size, sha256: record.sha256,
    createdAt: record.createdAt, expiresAt: record.expiresAt, state: record.consumedAt === null ? 'ready' : 'used' });
}

class DownloadStore {
  constructor({ projectRoot, now = Date.now } = {}) {
    if (typeof projectRoot !== 'string' || !path.isAbsolute(projectRoot) || projectRoot.startsWith('\\\\') ||
        projectRoot.includes('\0') || projectRoot.split(/[\\/]/).includes('..') || typeof now !== 'function') {
      throw failure('DOWNLOAD_STORE_PATH');
    }
    this.projectRoot = path.resolve(projectRoot);
    this.directory = path.join(this.projectRoot, '.aimix-local', 'gateway');
    this.file = path.join(this.directory, 'downloads.json');
    this.apk = path.join(this.projectRoot, '.aimix-local', 'android', 'releases', FILENAME);
    this.now = now;
    this._chain = Promise.resolve();
    this._initialized = false;
    this._initializing = null;
    this._faulted = false;
    this._directoryIdentity = null;
  }
  _time() {
    const at = this.now();
    if (!validTime(at) || at > Number.MAX_SAFE_INTEGER - MAX_TTL_MS) throw failure('DOWNLOAD_INVALID_CLOCK');
    return at;
  }
  _serial(operation) {
    const result = this._chain.then(operation); this._chain = result.catch(() => {}); return result;
  }
  _ready() { if (!this._initialized || this._faulted) throw failure('DOWNLOAD_STORE_UNAVAILABLE'); }
  async _directory(create = false) {
    if (create) {
      const root = await fs.lstat(this.projectRoot);
      if (!root.isDirectory() || root.isSymbolicLink() || !samePath(await fs.realpath(this.projectRoot), this.projectRoot)) throw failure('DOWNLOAD_STORE_PATH');
      await fs.mkdir(path.join(this.projectRoot, '.aimix-local'), { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error; });
      await assertPrivateDirectory(this.projectRoot);
      await fs.mkdir(this.directory, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error; });
    }
    await assertPrivateDirectory(this.projectRoot, 'gateway');
    const current = identity(await fs.lstat(this.directory, { bigint: true }));
    if (this._directoryIdentity && this._directoryIdentity !== current) throw failure('DOWNLOAD_STORE_CHANGED');
    this._directoryIdentity = current;
    return this.directory;
  }
  _decode(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value) || value.version !== 1 ||
        Object.keys(value).sort().join(',') !== 'tickets,version' || !Array.isArray(value.tickets) || value.tickets.length > MAX_RECORDS) throw failure('DOWNLOAD_STORE_INVALID');
    const seen = new Set();
    return value.tickets.map(record => {
      if (!record || typeof record !== 'object' || Array.isArray(record) ||
          Object.keys(record).sort().join(',') !== 'consumedAt,createdAt,deviceId,expiresAt,filename,sha256,size,tokenHash' ||
          !HASH.test(record.tokenHash || '') || seen.has(record.tokenHash) || !UUID.test(record.deviceId || '') || record.deviceId !== record.deviceId.toLowerCase() ||
          !validTime(record.createdAt) || !validTime(record.expiresAt) || record.expiresAt <= record.createdAt || record.expiresAt - record.createdAt > MAX_TTL_MS ||
          !(record.consumedAt === null || (validTime(record.consumedAt) && record.consumedAt >= record.createdAt && record.consumedAt < record.expiresAt)) ||
          typeof record.filename !== 'string' || !RELEASE_FILENAME.test(record.filename) || !Number.isSafeInteger(record.size) || record.size < 1 || record.size > MAX_APK_BYTES || !HASH.test(record.sha256 || '')) throw failure('DOWNLOAD_STORE_INVALID');
      seen.add(record.tokenHash); return Object.freeze({ ...record });
    });
  }
  async _snapshot() {
    await this._directory();
    const snapshot = await readPrivateJsonSnapshot(this.projectRoot, RECORD, { optional: true, maxBytes: MAX_STORE_BYTES });
    return { records: snapshot ? this._decode(snapshot.value) : [], digest: snapshot ? digest(snapshot.bytes) : null };
  }
  async _verifyLock(lockPath, lockIdentity) {
    await this._directory();
    const stat = await fs.lstat(lockPath, { bigint: true });
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1n || identity(stat) !== lockIdentity || !samePath(await fs.realpath(lockPath), lockPath)) throw failure('DOWNLOAD_LOCK_CHANGED');
  }
  async _persist(records, before, lockPath, lockIdentity) {
    this._decode({ version: 1, tickets: records });
    const bytes = Buffer.from(JSON.stringify({ version: 1, tickets: records }) + '\n');
    if (bytes.length > MAX_STORE_BYTES) throw failure('DOWNLOAD_STORE_LIMIT');
    const temporary = path.join(this.directory, '.downloads-' + crypto.randomUUID() + '.tmp');
    let handle, temporaryIdentity;
    try {
      handle = await fs.open(temporary, 'wx', 0o600); temporaryIdentity = identity(await handle.stat({ bigint: true }));
      await handle.writeFile(bytes); await handle.sync(); await handle.close(); handle = null;
      if ((await this._snapshot()).digest !== before.digest) throw failure('DOWNLOAD_STORE_CHANGED');
      await this._verifyLock(lockPath, lockIdentity);
      const staged = await fs.lstat(temporary, { bigint: true });
      if (!staged.isFile() || staged.isSymbolicLink() || staged.nlink !== 1n || identity(staged) !== temporaryIdentity || !samePath(await fs.realpath(temporary), temporary)) throw failure('DOWNLOAD_TEMP_CHANGED');
      await fs.rename(temporary, this.file);
      if ((await this._snapshot()).digest !== digest(bytes)) throw failure('DOWNLOAD_COMMIT_UNCONFIRMED');
    } catch (error) { this._faulted = true; throw error; }
    finally {
      await handle?.close();
      try {
        await this._directory(); const current = await fs.lstat(temporary, { bigint: true });
        if (current.isFile() && !current.isSymbolicLink() && current.nlink === 1n && identity(current) === temporaryIdentity) await fs.unlink(temporary);
      } catch { /* Never remove another writer's path or recover a consumed ticket. */ }
    }
  }
  // The ledger lock is shared with other gateway processes. A lock left by a
  // gateway that was terminated mid-transaction is recovered (bridge/file-lock).
  async _locked(operation) {
    const directory = await this._directory();
    const lockPath = path.join(directory, '.downloads.lock');
    let lock;
    try {
      lock = await acquireFileLock(lockPath, { busy: () => failure('DOWNLOAD_BUSY', 409),
        unsafe: () => failure('DOWNLOAD_LOCK_CHANGED'), changed: () => failure('DOWNLOAD_LOCK_CHANGED') });
      const before = await this._snapshot();
      const proposal = await operation(before.records);
      if (proposal.next) await this._persist(proposal.next, before, lockPath, lock.identity);
      return proposal.result;
    } catch (error) {
      if (error instanceof DownloadStoreError) throw error;
      throw failure('DOWNLOAD_STORE_UNAVAILABLE');
    } finally {
      await lock?.release().catch(() => {});
    }
  }
  // A failed or uncertain attempt is not cached: the next request reads the
  // ledger on disk again instead of requiring a gateway restart.
  initialize() {
    if (this._initialized && !this._faulted) return Promise.resolve(this);
    if (this._initializing) return this._initializing;
    const pending = this._serial(async () => {
      try {
        await this._directory(true);
        await this._locked(records => ({ next: records, result: null }));
        this._faulted = false; this._initialized = true; return this;
      } catch (error) {
        if (error instanceof DownloadStoreError) throw error;
        throw failure('DOWNLOAD_STORE_UNAVAILABLE');
      } finally { if (this._initializing === pending) this._initializing = null; }
    });
    this._initializing = pending;
    return pending;
  }
  async _apkBytes(filename = FILENAME) {
    let handle;
    try {
      if (!RELEASE_FILENAME.test(filename)) throw failure('DOWNLOAD_FILE_UNAVAILABLE');
      const apk = filename === FILENAME ? this.apk : path.join(this.projectRoot, '.aimix-local', 'android', 'releases', filename);
      await assertPrivateDirectory(this.projectRoot, 'android/releases');
      const before = await fs.lstat(apk, { bigint: true });
      if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1n || before.size < 1n || before.size > BigInt(MAX_APK_BYTES) || !samePath(await fs.realpath(apk), apk)) throw failure('DOWNLOAD_FILE_UNAVAILABLE');
      handle = await fs.open(apk, 'r');
      const opened = await handle.stat({ bigint: true });
      if (!opened.isFile() || opened.nlink !== 1n || identity(opened) !== identity(before) || opened.size !== before.size || opened.mtimeNs !== before.mtimeNs) throw failure('DOWNLOAD_FILE_CHANGED', 409);
      const buffer = Buffer.alloc(Number(opened.size) + 1); let offset = 0;
      while (offset < buffer.length) { const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset); if (!bytesRead) break; offset += bytesRead; }
      const finished = await handle.stat({ bigint: true });
      await assertPrivateDirectory(this.projectRoot, 'android/releases');
      const named = await fs.lstat(apk, { bigint: true });
      if (offset !== Number(opened.size) || !named.isFile() || named.isSymbolicLink() || named.nlink !== 1n ||
          identity(named) !== identity(opened) || identity(finished) !== identity(opened) ||
          finished.size !== opened.size || named.size !== opened.size || finished.mtimeNs !== opened.mtimeNs || named.mtimeNs !== opened.mtimeNs ||
          !samePath(await fs.realpath(apk), apk)) throw failure('DOWNLOAD_FILE_CHANGED', 409);
      return buffer.subarray(0, offset);
    } catch (error) {
      if (error instanceof DownloadStoreError) throw error;
      throw failure('DOWNLOAD_FILE_UNAVAILABLE');
    } finally { await handle?.close(); }
  }
  _lookup(records, token, selectedDevice, at, claim = false) {
    if (!validToken(token)) throw failure('DOWNLOAD_NOT_FOUND', 404);
    const wanted = Buffer.from(digest(token), 'hex'); let matched = null;
    for (const record of records) if (crypto.timingSafeEqual(wanted, Buffer.from(record.tokenHash, 'hex'))) matched = record;
    if (!matched) throw failure('DOWNLOAD_NOT_FOUND', 404);
    if (matched.deviceId !== selectedDevice) throw failure('DOWNLOAD_DEVICE_MISMATCH', 403);
    if (at < matched.createdAt || at >= matched.expiresAt) throw failure('DOWNLOAD_EXPIRED', 410);
    if (claim && matched.consumedAt !== null) throw failure('DOWNLOAD_USED', 410);
    return matched;
  }
  mint({ deviceId: selected, ttlMs = DEFAULT_TTL_MS } = {}) {
    return this._serial(async () => {
      this._ready(); const selectedDevice = deviceId(selected);
      if (!Number.isSafeInteger(ttlMs) || ttlMs < 1 || ttlMs > MAX_TTL_MS) throw failure('DOWNLOAD_INVALID_TTL', 400);
      return this._locked(async records => {
        const published = await loadAppRelease(this.projectRoot, { optional: true });
        const filename = published?.filename || FILENAME;
        const bytes = await this._apkBytes(filename), at = this._time();
        if (published && (bytes.length !== published.size || digest(bytes) !== published.sha256)) throw failure('DOWNLOAD_FILE_CHANGED', 409);
        const next = records.filter(record => record.expiresAt > at);
        while (next.length >= MAX_RECORDS) { const old = next.findIndex(record => record.consumedAt !== null); if (old < 0) throw failure('DOWNLOAD_LIMIT', 429); next.splice(old, 1); }
        const token = crypto.randomBytes(32).toString('base64url');
        const record = Object.freeze({ tokenHash: digest(token), deviceId: selectedDevice, createdAt: at, expiresAt: at + ttlMs,
          consumedAt: null, filename, size: bytes.length, sha256: digest(bytes) });
        next.push(record);
        return { next, result: Object.freeze({ token, ...metadata(record) }) };
      });
    });
  }
  inspect(token, selected) {
    return this._serial(async () => {
      this._ready(); const selectedDevice = deviceId(selected);
      return this._locked(records => ({ result: metadata(this._lookup(records, token, selectedDevice, this._time())) }));
    });
  }
  claim(token, selected) {
    return this._serial(async () => {
      this._ready(); const selectedDevice = deviceId(selected);
      return this._locked(async records => {
        const record = this._lookup(records, token, selectedDevice, this._time(), true);
        const bytes = await this._apkBytes(record.filename);
        if (bytes.length !== record.size || digest(bytes) !== record.sha256) throw failure('DOWNLOAD_FILE_CHANGED', 409);
        const at = this._time(); this._lookup(records, token, selectedDevice, at, true);
        const consumed = Object.freeze({ ...record, consumedAt: at });
        const next = records.map(item => item.tokenHash === record.tokenHash ? consumed : item);
        // _locked() commits and verifies next before releasing result. Once it
        // returns, HTTP failures/disconnections must never roll consumption back.
        return { next, result: Object.freeze({ ...metadata(consumed), bytes }) };
      });
    });
  }
}

module.exports = Object.freeze({ DownloadStore, DownloadStoreError, FILENAME, DEFAULT_TTL_MS, MAX_TTL_MS, MAX_APK_BYTES });
