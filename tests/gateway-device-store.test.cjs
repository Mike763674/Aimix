'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { DeviceStore } = require('../gateway/device-store.cjs');

const workspace = path.resolve(__dirname, '..');
const temporaryRoot = path.join(__dirname, '.tmp');
const THIRTY_DAYS = 30 * 24 * 60 * 60 * 1000;
const secretShape = /^[A-Za-z0-9_-]{43}$/;

test('DeviceStore 合成目录测试：没有服务、实际配对或真实账号访问', async t => {
  await fs.mkdir(temporaryRoot, { recursive: true });
  const root = await fs.mkdtemp(path.join(temporaryRoot, 'gateway-store-'));
  let index = 0;
  async function fresh(options = {}) {
    const projectRoot = path.join(root, String(index++)); await fs.mkdir(projectRoot);
    let clock = Date.now();
    const now = () => clock;
    const store = new DeviceStore({ projectRoot, now, deviceTtlMs: THIRTY_DAYS, ...options });
    await store.initialize();
    return { store, projectRoot, file: path.join(projectRoot, '.aimix-local', 'gateway', 'devices.json'), now, advance: ms => { clock += ms; } };
  }
  try {
    await t.test('随机一次码、名称清理、仅hash持久化、重启认证和元信息隔离', async () => {
      const env = await fresh();
      const minted = await env.store.mintPairing({ label: 'Phone\u0000\u001b\u202e\u2028\u2029 A1' });
      assert.match(minted.code, secretShape);
      assert.equal(minted.expiresAt, env.now() + 600000);
      const paired = await env.store.pair(minted.code);
      assert.match(paired.token, secretShape);
      assert.equal(paired.device.label, 'Phone A1');
      assert.equal(paired.device.expiresAt - paired.device.createdAt, THIRTY_DAYS);
      const bytes = await fs.readFile(env.file, 'utf8');
      assert.equal(bytes.includes(minted.code), false);
      assert.equal(bytes.includes(paired.token), false);
      assert.deepEqual(Object.keys(JSON.parse(bytes).devices[0]).sort(), ['createdAt', 'expiresAt', 'id', 'label', 'tokenHash']);
      assert.equal(JSON.parse(bytes).devices[0].tokenHash, crypto.createHash('sha256').update(paired.token).digest('hex'));
      const reopened = new DeviceStore({ projectRoot: env.projectRoot, now: env.now, deviceTtlMs: THIRTY_DAYS }); await reopened.initialize();
      assert.deepEqual(await reopened.authenticate(paired.token), paired.device);
      assert.deepEqual(reopened.list(), [paired.device]);
      assert.equal(JSON.stringify(reopened.list()).includes('tokenHash'), false);
      assert.equal(Object.isFrozen(await reopened.authenticate(paired.token)), true);
      await assert.rejects(reopened.pair(minted.code), { code: 'PAIRING_CODE_INVALID' });
      for (const invalid of [null, undefined, '', 'SECRET_CANARY', paired.token + 'x', crypto.randomBytes(32).toString('base64url')]) assert.equal(await reopened.authenticate(invalid), null);
    });

    await t.test('并发消耗同一码只发放一次；标签按码点限制40字', async () => {
      const env = await fresh(); const minted = await env.store.mintPairing();
      const results = await Promise.allSettled([env.store.pair(minted.code, '😀'.repeat(60)), env.store.pair(minted.code, '另一设备')]);
      assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
      assert.equal(results.find(result => result.status === 'rejected').reason.code, 'PAIRING_CODE_INVALID');
      assert.equal(env.store.list().length, 1);
      assert.equal(Array.from(env.store.list()[0].label).length, 40);
      await assert.rejects(env.store.pair(minted.code), { code: 'PAIRING_CODE_INVALID' });
    });

    await t.test('配对过期、参数越界、设备上限和撤销后空位', async () => {
      const env = await fresh(); const minted = await env.store.mintPairing({ ttlMs: 1 });
      env.advance(1); await assert.rejects(env.store.pair(minted.code), { code: 'PAIRING_CODE_INVALID' });
      for (const ttlMs of [0, -1, 600001, 1.5, NaN]) await assert.rejects(env.store.mintPairing({ ttlMs }), { code: 'INVALID_PAIRING_TTL' });
      await assert.rejects(env.store.mintPairing({ label: {} }), { code: 'INVALID_LABEL' });
      for (let i = 0; i < 8; i++) { const code = await env.store.mintPairing(); await env.store.pair(code.code, `设备${i}`); }
      const ninth = await env.store.mintPairing();
      await assert.rejects(env.store.pair(ninth.code), { code: 'MAX_DEVICES' });
      assert.equal(env.store.list().length, 8);
      assert.equal(await env.store.revoke(env.store.list()[0].id), true);
      const replacement = await env.store.mintPairing(); await env.store.pair(replacement.code);
      assert.equal(env.store.list().length, 8);
    });

    await t.test('撤销和过期发出无secret的revoked事件且重启不能恢复授权', async () => {
      const env = await fresh(); const seen = []; env.store.on('revoked', event => seen.push(event));
      const code = await env.store.mintPairing(); const first = await env.store.pair(code.code);
      assert.equal(await env.store.revoke(first.device.id), true);
      assert.equal(await env.store.revoke(first.device.id), false);
      assert.equal(await env.store.authenticate(first.token), null);
      assert.deepEqual(seen[0], { id: first.device.id, reason: 'revoked', at: env.now() });
      const secondCode = await env.store.mintPairing(); const second = await env.store.pair(secondCode.code);
      env.advance(THIRTY_DAYS);
      assert.equal(env.store.list().length, 0);
      assert.equal(await env.store.sweepExpired(), 1);
      assert.equal(await env.store.authenticate(second.token), null);
      assert.deepEqual(seen[1], { id: second.device.id, reason: 'expired', at: env.now() });
      assert.equal(JSON.stringify(seen).includes('token'), false);
      const reopened = new DeviceStore({ projectRoot: env.projectRoot, now: env.now }); await reopened.initialize();
      assert.deepEqual(reopened.list(), []);
    });

    await t.test('过期设备在认证时按时间拒绝、由定时清理移除，revokeAll同时取消未使用配对码', async () => {
      const env = await fresh(); const seen = []; env.store.on('revoked', item => seen.push(item));
      const code = await env.store.mintPairing(); const expired = await env.store.pair(code.code);
      env.advance(THIRTY_DAYS); assert.equal(await env.store.authenticate(expired.token), null);
      assert.deepEqual(seen, [], 'authentication itself writes nothing');
      assert.equal(await env.store.sweepExpired(), 1);
      assert.equal(seen[0].reason, 'expired');
      assert.equal(await env.store.authenticate(expired.token), null);
      for (let i = 0; i < 2; i++) { const current = await env.store.mintPairing(); await env.store.pair(current.code); }
      const unused = await env.store.mintPairing();
      assert.equal(await env.store.revokeAll(), 2);
      assert.equal(await env.store.revokeAll(), 0);
      await assert.rejects(env.store.pair(unused.code), { code: 'PAIRING_CODE_INVALID' });
    });

    await t.test('rename IO失败不发放token、保留旧文件；已配对设备不受这次失败影响', async () => {
      const env = await fresh();
      const existing = await env.store.pair((await env.store.mintPairing()).code);
      const old = await fs.readFile(env.file, 'utf8');
      const code = await env.store.mintPairing(); const original = fs.rename;
      fs.rename = async (from, to) => {
        if (to === env.file) throw Object.assign(new Error('SECRET_CANARY_IO'), { code: 'EIO' });
        return original(from, to);
      };
      try {
        await assert.rejects(env.store.pair(code.code), error => error.code === 'STORE_UNAVAILABLE' && !error.message.includes('SECRET_CANARY_IO') && !error.message.includes(code.code));
      } finally { fs.rename = original; }
      assert.equal(await fs.readFile(env.file, 'utf8'), old);
      assert.deepEqual(env.store.list().map(item => item.id), [existing.device.id]);
      // A transient file lock (antivirus, indexer) must not disconnect every phone.
      assert.equal((await env.store.authenticate(existing.token))?.id, existing.device.id);
      assert.equal(await env.store.authenticate(crypto.randomBytes(32).toString('base64url')), null);
      // The consumed code is not revived; a fresh code pairs once the disk recovers.
      await assert.rejects(env.store.pair(code.code), { code: 'PAIRING_CODE_INVALID' });
      assert.equal((await env.store.pair((await env.store.mintPairing()).code)).device.label, '手机设备');
      assert.deepEqual((await fs.readdir(path.dirname(env.file))).sort(), ['devices.json']);
    });

    await t.test('撤销持久化失败时主动关闭现有授权，不返回撤销成功', async () => {
      const env = await fresh(); const code = await env.store.mintPairing(); const paired = await env.store.pair(code.code);
      const seen = []; env.store.on('revoked', item => seen.push(item));
      const original = fs.rename;
      fs.rename = async (from, to) => { if (to === env.file) throw new Error('synthetic IO failure'); return original(from, to); };
      try { await assert.rejects(env.store.revoke(paired.device.id), { code: 'STORE_UNAVAILABLE' }); }
      finally { fs.rename = original; }
      assert.equal(await env.store.authenticate(paired.token), null);
      assert.deepEqual(seen, [{ id: paired.device.id, reason: 'store-unavailable', at: env.now() }]);
    });

    await t.test('fsync失败不替换旧文件、不发放授权且不残留临时令牌', async () => {
      const env = await fresh(); const old = await fs.readFile(env.file, 'utf8');
      const code = await env.store.mintPairing(); const original = fs.open;
      fs.open = async (file, ...args) => {
        const handle = await original(file, ...args);
        if (path.dirname(file) === path.dirname(env.file) && path.basename(file).startsWith('.devices-')) {
          handle.sync = async () => { throw new Error('SECRET_CANARY_SYNC'); };
        }
        return handle;
      };
      try { await assert.rejects(env.store.pair(code.code), error => error.code === 'STORE_UNAVAILABLE' && !error.message.includes('SECRET_CANARY_SYNC')); }
      finally { fs.open = original; }
      assert.equal(await fs.readFile(env.file, 'utf8'), old);
      assert.deepEqual(env.store.list(), []);
      assert.deepEqual((await fs.readdir(path.dirname(env.file))).sort(), ['devices.json']);
    });

    await t.test('定时清理发现存储被替换后撤销全部内存授权；认证本身只读内存', async () => {
      const env = await fresh(); const code = await env.store.mintPairing(); const paired = await env.store.pair(code.code);
      const seen = []; env.store.on('revoked', event => seen.push(event));
      const replacement = env.file + '.replacement';
      await fs.writeFile(replacement, '{"version":1,"devices":[]}'); await fs.rename(replacement, env.file);
      // Until the next sweep (at most five seconds) the request path answers
      // from memory and never walks the disk.
      assert.equal((await env.store.authenticate(paired.token))?.id, paired.device.id);
      assert.deepEqual(seen, []);
      await assert.rejects(env.store.sweepExpired(), { code: 'STORE_CHANGED' });
      assert.deepEqual(seen, [{ id: paired.device.id, reason: 'store-unavailable', at: env.now() }]);
      assert.equal(await env.store.authenticate(paired.token), null, 'fails closed after the sweep');
      await assert.rejects(env.store.sweepExpired(), { code: 'STORE_UNAVAILABLE' });
    });

    await t.test('认证不排在写入或磁盘核对之后', async () => {
      const env = await fresh(); const code = await env.store.mintPairing(); const paired = await env.store.pair(code.code);
      let release; const held = new Promise(resolve => { release = resolve; });
      const slow = env.store._serial(() => held);
      assert.equal((await env.store.authenticate(paired.token))?.id, paired.device.id, 'answered while a write is still running');
      release(); await slow;
    });

    await t.test('拒绝非法路径、超大JSON、未知secret字段和外部文件替换', async () => {
      assert.throws(() => new DeviceStore({ projectRoot: '../escape' }), { code: 'UNSAFE_STORE_PATH' });
      const oversized = await fresh(); await fs.writeFile(oversized.file, ' '.repeat(65537));
      await assert.rejects(new DeviceStore({ projectRoot: oversized.projectRoot }).initialize(), { code: 'STORE_TOO_LARGE' });
      const malformed = await fresh(); await fs.writeFile(malformed.file, JSON.stringify({ version: 1, devices: [], token: 'SECRET_CANARY_TOKEN' }));
      await assert.rejects(new DeviceStore({ projectRoot: malformed.projectRoot }).initialize(), error => error.code === 'INVALID_DEVICE_STORE' && !error.message.includes('SECRET_CANARY_TOKEN'));
      const changed = await fresh(); const minted = await changed.store.mintPairing();
      const replacement = changed.file + '.replacement'; await fs.writeFile(replacement, '{"version":1,"devices":[]}'); await fs.rename(replacement, changed.file);
      await assert.rejects(changed.store.pair(minted.code), { code: 'STORE_CHANGED' });
    });

    await t.test('私有目录junction/symlink和devices硬链接在读取前拒绝', async () => {
      const projectRoot = path.join(root, String(index++)); await fs.mkdir(projectRoot);
      const target = path.join(root, String(index++)); await fs.mkdir(target);
      const link = path.join(projectRoot, '.aimix-local');
      await fs.symlink(target, link, process.platform === 'win32' ? 'junction' : 'dir');
      await assert.rejects(new DeviceStore({ projectRoot }).initialize(), { code: 'UNSAFE_STORE_PATH' });
      assert.deepEqual(await fs.readdir(target), []);
      await fs.unlink(link);
      const hard = await fresh(); await fs.link(hard.file, path.join(hard.projectRoot, 'hardlink.json'));
      await assert.rejects(new DeviceStore({ projectRoot: hard.projectRoot }).initialize(), { code: 'UNSAFE_STORE_PATH' });
    });
  } finally {
    const resolved = await fs.realpath(root); const parent = await fs.realpath(temporaryRoot);
    const relative = path.relative(parent, resolved);
    assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative));
    assert.match(path.basename(resolved), /^gateway-store-/);
    await fs.rm(resolved, { recursive: true, force: true });
  }
});
