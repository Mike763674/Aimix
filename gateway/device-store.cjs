'use strict';

// This store has no HTTP/admin-origin logic. Mint/list/revoke are local APIs;
// a reverse proxy's loopback address must never grant access to them.
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const PAIR_TTL = 10 * 60 * 1000;
// Production devices remain trusted until explicitly revoked. Bounded numeric
// lifetimes are retained for legacy records and opt-in synthetic expiry tests.
const MAX_FIXED_DEVICE_TTL = 30 * 24 * 60 * 60 * 1000;
const MAX_DEVICES = 8;
const MAX_CODES = 16;
const MAX_BYTES = 64 * 1024;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const HASH = /^[a-f0-9]{64}$/;
const SECRET = /^[A-Za-z0-9_-]{43}$/;
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;

class DeviceStoreError extends Error {
  constructor(code, message) { super(message); this.name = 'DeviceStoreError'; this.code = code; }
}
const failure = (code, message) => new DeviceStoreError(code, message);
const hash = value => crypto.createHash('sha256').update(value, 'utf8').digest();
const samePath = (a, b) => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
const identity = stat => ({ dev: stat.dev, ino: stat.ino, size: stat.size, mtime: stat.mtimeNs, ctime: stat.ctimeNs });
const sameIdentity = (a, b) => a === null || b === null ? a === b : ['dev', 'ino', 'size', 'mtime', 'ctime'].every(key => a[key] === b[key]);
const validTime = value => Number.isSafeInteger(value) && value >= 0;
const liveAt = (device, at) => device.createdAt <= at && (device.expiresAt === null || device.expiresAt > at);

function labelFor(value, fallback = '手机设备') {
  if (value === undefined) return fallback;
  if (typeof value !== 'string') throw failure('INVALID_LABEL', '设备名称必须是纯文本。');
  return Array.from(value.replace(CONTROL, '').trim()).slice(0, 40).join('') || fallback;
}
function validSecret(value) {
  return typeof value === 'string' && SECRET.test(value) && Buffer.from(value, 'base64url').length === 32 && Buffer.from(value, 'base64url').toString('base64url') === value;
}
function metadata(device) {
  return Object.freeze({ id: device.id, label: device.label, createdAt: device.createdAt, expiresAt: device.expiresAt });
}

class DeviceStore extends EventEmitter {
  constructor({ projectRoot, now = Date.now, deviceTtlMs = null } = {}) {
    super();
    if (typeof projectRoot !== 'string' || !path.isAbsolute(projectRoot) || /[\x00-\x1f]/.test(projectRoot) ||
        projectRoot.split(/[\\/]/).includes('..') || (process.platform === 'win32' && !/^[A-Za-z]:[\\/]/.test(projectRoot)) || typeof now !== 'function') {
      throw failure('UNSAFE_STORE_PATH', '必须提供普通绝对项目目录。');
    }
    if (deviceTtlMs !== null && (!Number.isSafeInteger(deviceTtlMs) || deviceTtlMs <= 0 || deviceTtlMs > MAX_FIXED_DEVICE_TTL)) {
      throw failure('INVALID_DEVICE_TTL', '固定设备期限必须为正整数且不超过三十天。');
    }
    this.projectRoot = path.resolve(projectRoot);
    this.directory = path.join(this.projectRoot, '.aimix-local', 'gateway');
    this.file = path.join(this.directory, 'devices.json');
    this.now = now;
    this.deviceTtlMs = deviceTtlMs;
    this._devices = new Map();
    this._pairCodes = new Map(); // SHA-256 only; never raw pairing codes.
    this._directoryIds = new Map();
    this._diskIdentity = null;
    this._initialized = false;
    this._faulted = false;
    this._initializing = null;
    this._chain = Promise.resolve();
  }

  _time() {
    const value = this.now();
    if (!validTime(value) || value > Number.MAX_SAFE_INTEGER - Math.max(PAIR_TTL, this.deviceTtlMs || 0)) throw failure('INVALID_CLOCK', '无法确认凭据有效时间。');
    return value;
  }
  _serial(operation) {
    const result = this._chain.then(operation);
    this._chain = result.catch(() => {});
    return result;
  }
  _ready() {
    if (!this._initialized || this._faulted) throw failure('STORE_UNAVAILABLE', '设备存储未就绪或已停止授权。');
  }
  _notify(id, reason, at) {
    const event = Object.freeze({ id, reason, at });
    // A failed consumer must not prevent other consumers from closing streams.
    for (const listener of this.rawListeners('revoked')) {
      try { listener.call(this, event); } catch { /* No secret-bearing logging. */ }
    }
  }
  _failClosed() {
    if (this._faulted) return;
    this._faulted = true;
    this._pairCodes.clear();
    const revoked = [...this._devices.keys()];
    this._devices.clear();
    let at; try { at = this._time(); } catch { at = Date.now(); }
    for (const id of revoked) this._notify(id, 'store-unavailable', at);
  }

  async _directoryChain(directory) {
    const anchor = path.parse(directory).root;
    let current = anchor;
    for (const part of ['', ...path.relative(anchor, directory).split(path.sep).filter(Boolean)]) {
      if (part) current = path.join(current, part);
      const stat = await fs.lstat(current, { bigint: true });
      if (stat.isSymbolicLink() || !stat.isDirectory() || !samePath(await fs.realpath(current), current)) {
        throw failure('UNSAFE_STORE_PATH', '设备存储目录不能经过链接、联接或路径别名。');
      }
    }
  }
  async _directories(create = false) {
    const local = path.join(this.projectRoot, '.aimix-local');
    const creatable = new Set([local, this.directory]);
    const tracked = new Set([this.projectRoot, local, this.directory]);
    const anchor = path.parse(this.directory).root;
    let current = anchor;
    for (const part of ['', ...path.relative(anchor, this.directory).split(path.sep).filter(Boolean)]) {
      if (part) current = path.join(current, part);
      if (create && creatable.has(current)) {
        try { await fs.mkdir(current, { mode: 0o700 }); } catch (error) { if (error.code !== 'EEXIST') throw error; }
      }
      const stat = await fs.lstat(current, { bigint: true });
      if (stat.isSymbolicLink() || !stat.isDirectory() || !samePath(await fs.realpath(current), current)) {
        throw failure('UNSAFE_STORE_PATH', '设备存储目录不能经过链接、联接或路径别名。');
      }
      if (tracked.has(current)) {
        const prior = this._directoryIds.get(current);
        if (prior && (prior.dev !== stat.dev || prior.ino !== stat.ino)) throw failure('STORE_PATH_CHANGED', '设备存储目录已变化，已停止授权。');
        this._directoryIds.set(current, { dev: stat.dev, ino: stat.ino });
      }
    }
  }
  async _statFile() {
    let stat;
    try { stat = await fs.lstat(this.file, { bigint: true }); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
    if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1n || !samePath(await fs.realpath(this.file), this.file)) {
      throw failure('UNSAFE_STORE_PATH', '设备存储必须是项目内无链接的普通文件。');
    }
    if (stat.size > BigInt(MAX_BYTES)) throw failure('STORE_TOO_LARGE', '设备存储文件超过大小限制。');
    return identity(stat);
  }
  async _assertDiskUnchanged() {
    if (!sameIdentity(await this._statFile(), this._diskIdentity)) throw failure('STORE_CHANGED', '设备存储被外部修改，已停止授权。');
  }

  _decode(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value) || value.version !== 1 ||
        Object.keys(value).some(key => !['version', 'devices'].includes(key)) || !Array.isArray(value.devices) || value.devices.length > MAX_DEVICES) {
      throw failure('INVALID_DEVICE_STORE', '设备存储格式无效。');
    }
    const result = new Map(); const hashes = new Set();
    for (const item of value.devices) {
      if (!item || typeof item !== 'object' || Array.isArray(item) ||
          Object.keys(item).length !== 5 || Object.keys(item).some(key => !['id', 'label', 'createdAt', 'expiresAt', 'tokenHash'].includes(key)) ||
          typeof item.id !== 'string' || !UUID.test(item.id) || result.has(item.id) ||
          typeof item.label !== 'string' || !item.label || labelFor(item.label) !== item.label ||
          !validTime(item.createdAt) || (item.expiresAt !== null && (!validTime(item.expiresAt) || item.expiresAt <= item.createdAt || item.expiresAt - item.createdAt > MAX_FIXED_DEVICE_TTL)) ||
          typeof item.tokenHash !== 'string' || !HASH.test(item.tokenHash) || hashes.has(item.tokenHash)) {
        throw failure('INVALID_DEVICE_STORE', '设备存储条目无效。');
      }
      hashes.add(item.tokenHash); result.set(item.id, Object.freeze({ ...item }));
    }
    return result;
  }

  async _load() {
    const before = await this._statFile();
    if (!before) { this._diskIdentity = null; return new Map(); }
    const handle = await fs.open(this.file, 'r');
    try {
      const opened = await handle.stat({ bigint: true });
      if (!opened.isFile() || opened.nlink !== 1n || !sameIdentity(before, identity(opened))) throw failure('STORE_CHANGED', '设备存储在读取时发生变化。');
      const buffer = Buffer.alloc(MAX_BYTES + 1);
      let bytesRead = 0;
      while (bytesRead < buffer.length) {
        const read = await handle.read(buffer, bytesRead, buffer.length - bytesRead, bytesRead);
        if (!read.bytesRead) break;
        bytesRead += read.bytesRead;
      }
      if (bytesRead > MAX_BYTES || BigInt(bytesRead) !== opened.size) throw failure(bytesRead > MAX_BYTES ? 'STORE_TOO_LARGE' : 'STORE_CHANGED', '设备存储文件大小无法确认。');
      await this._directories();
      const after = await this._statFile();
      if (!sameIdentity(before, after)) throw failure('STORE_CHANGED', '设备存储在读取时发生变化。');
      let decoded;
      try { decoded = JSON.parse(buffer.subarray(0, bytesRead).toString('utf8')); }
      catch { throw failure('INVALID_DEVICE_STORE', '设备存储不是有效 JSON。'); }
      this._diskIdentity = after;
      return this._decode(decoded);
    } finally { await handle.close(); }
  }

  // keepOnIoFailure: a plain I/O failure before the replacement only fails this
  // change. Revocations never pass it: a revocation that cannot be saved stops
  // all authorization, so a lost phone is never left connected.
  async _persist(devices, { keepOnIoFailure = false } = {}) {
    const bytes = Buffer.from(JSON.stringify({ version: 1, devices: [...devices.values()] }) + '\n');
    if (bytes.length > MAX_BYTES) throw failure('STORE_TOO_LARGE', '设备存储文件超过大小限制。');
    const temporary = path.join(this.directory, `.devices-${crypto.randomBytes(16).toString('hex')}.tmp`);
    let handle, renamed = false;
    try {
      await this._directories();
      await this._assertDiskUnchanged();
      handle = await fs.open(temporary, 'wx', 0o600);
      await handle.writeFile(bytes);
      await handle.sync();
      await handle.close(); handle = null;
      await this._directories();
      await this._assertDiskUnchanged();
      for (let attempt = 0; ; attempt++) {
        try { await fs.rename(temporary, this.file); renamed = true; break; }
        catch (error) {
          if (attempt < 3 && ['EPERM', 'EBUSY', 'EACCES'].includes(error.code)) {
            await new Promise(resolve => setTimeout(resolve, 30 * (attempt + 1)));
            continue;
          }
          throw error;
        }
      }
      this._diskIdentity = await this._statFile();
      if (!this._diskIdentity) throw failure('STORE_CHANGED', '无法确认设备存储已经持久化。');
    } catch (error) {
      // An integrity failure (a changed or aliased store) or a replacement
      // whose result cannot be confirmed stops all authorization. A plain I/O
      // failure before the replacement (an antivirus or indexer briefly holding
      // a file) left the store exactly as it was: only this change fails, and
      // every paired device stays connected.
      if (error instanceof DeviceStoreError || renamed || !keepOnIoFailure) this._failClosed();
      if (error instanceof DeviceStoreError) throw error;
      throw failure('STORE_UNAVAILABLE', '设备存储写入失败，未完成授权。');
    } finally {
      if (handle) await handle.close().catch(() => {});
      try { await this._directories(); await fs.unlink(temporary); } catch { /* Only an exact, validated temporary path is removed. */ }
    }
  }

  initialize() {
    if (this._faulted) return Promise.reject(failure('STORE_UNAVAILABLE', '设备存储已停止授权。'));
    if (this._initializing) return this._initializing;
    this._initializing = this._serial(async () => {
      try {
        await this._directories(true);
        const loaded = await this._load(); const at = this._time();
        const live = new Map([...loaded].filter(([, item]) => liveAt(item, at)));
        if (!this._diskIdentity || live.size !== loaded.size) await this._persist(live);
        this._devices = live; this._initialized = true;
        for (const [id] of loaded) if (!live.has(id)) this._notify(id, 'expired', at);
        return this;
      } catch (error) {
        this._failClosed();
        if (error instanceof DeviceStoreError) throw error;
        throw failure('STORE_UNAVAILABLE', '设备存储无法初始化，未启用授权。');
      }
    });
    return this._initializing;
  }

  _pruneCodes(at) {
    for (const [digest, record] of this._pairCodes) if (record.expiresAt <= at || record.createdAt > at) this._pairCodes.delete(digest);
  }
  async _sweep() {
    try {
      await this._directories();
      await this._assertDiskUnchanged();
    } catch (error) {
      this._failClosed();
      if (error instanceof DeviceStoreError) throw error;
      throw failure('STORE_UNAVAILABLE', '无法核对设备存储，已停止授权。');
    }
    const at = this._time(); this._pruneCodes(at);
    const expired = [...this._devices].filter(([, item]) => !liveAt(item, at));
    if (!expired.length) return 0;
    const next = new Map(this._devices);
    for (const [id] of expired) next.delete(id);
    // Expired devices are refused by their time already; saving their removal
    // may wait for the next sweep.
    await this._persist(next, { keepOnIoFailure: true });
    this._devices = next;
    for (const [id] of expired) this._notify(id, 'expired', at);
    return expired.length;
  }
  sweepExpired() { return this._serial(async () => { this._ready(); return this._sweep(); }); }
  // Whether this is a currently issued, unused pairing code. Lookup only; the
  // code is consumed by pair().
  isPairingCode(code) {
    if (!this._initialized || this._faulted || !validSecret(code)) return false;
    let at; try { at = this._time(); } catch { return false; }
    const record = this._pairCodes.get(hash(code).toString('hex'));
    return Boolean(record && record.createdAt <= at && record.expiresAt > at);
  }

  mintPairing({ label, ttlMs = PAIR_TTL } = {}) {
    return this._serial(async () => {
      this._ready();
      if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0 || ttlMs > PAIR_TTL) throw failure('INVALID_PAIRING_TTL', '配对码有效期必须在十分钟以内。');
      const cleanLabel = labelFor(label); const at = this._time(); this._pruneCodes(at);
      if (this._pairCodes.size >= MAX_CODES) throw failure('PAIRING_LIMIT', '待使用配对码过多，请等待其过期。');
      const code = crypto.randomBytes(32).toString('base64url'); const expiresAt = at + ttlMs;
      this._pairCodes.set(hash(code).toString('hex'), { label: cleanLabel, createdAt: at, expiresAt });
      return Object.freeze({ code, expiresAt });
    });
  }

  pair(code, label) {
    return this._serial(async () => {
      this._ready(); const at = this._time(); this._pruneCodes(at);
      if (!validSecret(code)) throw failure('PAIRING_CODE_INVALID', '配对码无效、已使用或已过期。');
      const wanted = hash(code); let matched = null;
      for (const [digest, record] of this._pairCodes) {
        if (crypto.timingSafeEqual(wanted, Buffer.from(digest, 'hex'))) matched = { digest, record };
      }
      if (!matched) throw failure('PAIRING_CODE_INVALID', '配对码无效、已使用或已过期。');
      const cleanLabel = labelFor(label, matched.record.label);
      // Consume before the first await; persistence failure does not revive it.
      this._pairCodes.delete(matched.digest);
      await this._sweep();
      if (this._devices.size >= MAX_DEVICES) throw failure('MAX_DEVICES', '最多允许八台有效设备，请先撤销旧设备。');
      const issuedAt = this._time();
      if (issuedAt < matched.record.createdAt || issuedAt >= matched.record.expiresAt) throw failure('PAIRING_CODE_INVALID', '配对码已过期。');
      const token = crypto.randomBytes(32).toString('base64url');
      const entry = Object.freeze({ id: crypto.randomUUID(), label: cleanLabel, createdAt: issuedAt,
        expiresAt: this.deviceTtlMs === null ? null : issuedAt + this.deviceTtlMs, tokenHash: hash(token).toString('hex') });
      const next = new Map(this._devices); next.set(entry.id, entry);
      await this._persist(next, { keepOnIoFailure: true });
      this._devices = next;
      return Object.freeze({ device: metadata(entry), token });
    });
  }

  // Memory only. The in-memory device list is the store's authority: pair and
  // revoke update it together with the file. The disk and directory identity
  // walk runs in the five-second sweep and in every write, and fails closed
  // (every device refused, every connection dropped) when the store changed
  // underneath. A request never waits behind that walk or behind a write.
  authenticate(token) {
    if (!this._initialized || this._faulted || !validSecret(token)) return Promise.resolve(null);
    let at;
    try { at = this._time(); } catch { return Promise.resolve(null); }
    const wanted = hash(token); let matched = null;
    // Compare every stored digest without early return or variable-length
    // secret comparisons. Only fixed-size SHA-256 values enter timingSafeEqual.
    for (const entry of this._devices.values()) {
      if (crypto.timingSafeEqual(wanted, Buffer.from(entry.tokenHash, 'hex'))) matched = entry;
    }
    if (!matched || !liveAt(matched, at)) return Promise.resolve(null);
    if (this.deviceTtlMs === null && matched.expiresAt !== null) return this._remember(matched.id);
    return Promise.resolve(metadata(matched));
  }

  // Only a valid, unexpired legacy token can move to remembered trust; that one
  // write is serialized with the others. Expired or revoked devices were
  // rejected above and are never revived.
  _remember(id) {
    return this._serial(async () => {
      if (!this._initialized || this._faulted) return null;
      const current = this._devices.get(id), at = this._time();
      if (!current || !liveAt(current, at)) return null;
      if (current.expiresAt === null) return metadata(current);
      const remembered = Object.freeze({ ...current, expiresAt: null });
      const next = new Map(this._devices); next.set(id, remembered);
      try { await this._persist(next); } catch { return null; }
      this._devices = next;
      return metadata(remembered);
    });
  }

  list() {
    if (!this._initialized || this._faulted) return Object.freeze([]);
    const at = this._time();
    return Object.freeze([...this._devices.values()].filter(item => liveAt(item, at)).map(metadata));
  }
  revoke(id) {
    return this._serial(async () => {
      this._ready();
      if (typeof id !== 'string' || !UUID.test(id) || !this._devices.has(id)) return false;
      const next = new Map(this._devices); next.delete(id);
      await this._persist(next); this._devices = next;
      this._notify(id, 'revoked', this._time());
      return true;
    });
  }
  revokeAll() {
    return this._serial(async () => {
      this._ready(); this._pairCodes.clear();
      const ids = [...this._devices.keys()];
      if (ids.length) await this._persist(new Map());
      this._devices.clear(); const at = this._time();
      for (const id of ids) this._notify(id, 'revoked', at);
      return ids.length;
    });
  }
}

module.exports = Object.freeze({ DeviceStore, DeviceStoreError });
