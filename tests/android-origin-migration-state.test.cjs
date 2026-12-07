'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const memoryApi = require('../src/session-memory.js');
const memorySource = fs.readFileSync(path.join(__dirname, '../src/session-memory.js'), 'utf8');
const source = fs.readFileSync(path.join(__dirname, '../android/app/src/main/assets/origin-migration.js'), 'utf8');
const OLD = 'https://203.0.113.20:4443', NEW = 'https://203.0.113.10:4443';
const key = origin => 'aimix:session-memory:v1:' + origin;
const OLD_KEY = key(OLD), NEW_KEY = key(NEW);
const FIRST = { profileId: 'pal-cli-lab', conversationId: '11111111-1111-4111-8111-111111111111' };
const SECOND = { profileId: 'claude-moss', conversationId: '22222222-2222-4222-8222-222222222222' };
const THIRD = { profileId: 'codex-33333333-3333-4333-8333-333333333333', conversationId: '33333333-3333-4333-8333-333333333333' };
const plain = value => JSON.parse(JSON.stringify(value));
function storage(entries = []) {
  const values = new Map(entries), calls = [];
  return { values, calls,
    getItem(name) { calls.push(['get', name]); return values.get(name) ?? null; },
    setItem(name, value) { calls.push(['set', name]); values.set(name, String(value)); },
    removeItem(name) { calls.push(['remove', name]); values.delete(name); }
  };
}
function encoded(origin, entries = [], options = {}) {
  const store = storage(), memory = memoryApi.createMemory({ origin, storage: store, now: () => options.at || 1000, setTimeout: () => null, clearTimeout() {} });
  for (const [scope, draft, patch = {}] of entries) assert.equal(memory.write(scope, { draft, ...patch }), true);
  if (options.selected) memory.select(options.selected);
  if (options.largeFont !== undefined) memory.setPreferences({ largeFont: options.largeFont });
  // Persist even an otherwise empty valid record for corruption/merge tests.
  if (!entries.length && !options.selected && options.largeFont === undefined) memory.setPreferences({ largeFont: false });
  assert.equal(memory.flush(), true); memory.destroy(); return store.values.get(key(origin));
}
function api({ missingMemory = false } = {}) {
  const context = vm.createContext({ URL, Date, module: { exports: {} } }); let network = 0, implicitStorage = 0;
  for (const name of ['fetch', 'WebSocket', 'EventSource', 'XMLHttpRequest']) Object.defineProperty(context, name, { get() { network++; throw Error('network is forbidden'); } });
  Object.defineProperty(context, 'localStorage', { get() { implicitStorage++; throw Error('implicit storage is forbidden'); } });
  if (!missingMemory) vm.runInContext(memorySource, context);
  vm.runInContext(source, context);
  return { ...context.AImixOriginMigration, exports: context.module.exports, network: () => network, implicitStorage: () => implicitStorage };
}
function unchanged(store, original) { assert.equal(store.values.get(NEW_KEY) ?? null, original); assert.equal(store.calls.filter(call => call[0] === 'set').length, 0); }
function syntheticScope(index, prefix = 'draft') { return { profileId: prefix + '-' + index, conversationId: null }; }

test('capture reads only the fixed old key, validates it, and returns the exact snapshot without writes', () => {
  const migration = api(), raw = encoded(OLD, [[FIRST, '仅本地的未发送草稿']]);
  const store = storage([[OLD_KEY, raw], ['unrelated-key', 'SECRET_CANARY']]);
  assert.deepEqual(plain(migration.capture(store)), { ok: true, raw });
  assert.deepEqual(store.calls, [['get', OLD_KEY]]); assert.equal(store.values.get('unrelated-key'), 'SECRET_CANARY');
  assert.equal(migration.exports.capture, migration.capture);
});

test('only nonempty drafts and exact scopes migrate; old selection, preferences, reading and filters do not', () => {
  const migration = api();
  const raw = encoded(OLD, [[FIRST, '第一行\n  保留空格与😀', { reading: { rowKey: 'message:42', seq: 42, offset: -18, followLatest: false }, filter: 'activities' }],
    [SECOND, ' \t '], [THIRD, '']], { selected: FIRST, largeFont: true, at: 42 });
  const target = storage(); const result = migration.importDrafts(raw, target);
  assert.deepEqual(plain(result), { ok: true, code: 'MIGRATION_IMPORTED', imported: 2, verified: true, canRemoveLegacy: false });
  const value = JSON.parse(target.values.get(NEW_KEY));
  assert.equal(value.origin, NEW); assert.equal(value.selected, null); assert.deepEqual(value.preferences, { largeFont: false });
  assert.equal(value.entries.length, 2);
  for (const entry of value.entries) { assert.equal(entry.reading, null); assert.equal(entry.filter, 'all'); assert.notEqual(entry.updatedAt, 42); }
  assert.equal(value.entries.find(entry => entry.scope.profileId === FIRST.profileId).draft, '第一行\n  保留空格与😀');
  assert.equal(value.entries.find(entry => entry.scope.profileId === SECOND.profileId).draft, ' \t ');
  assert.deepEqual(target.calls.filter(call => call[0] === 'set'), [['set', NEW_KEY]]);
  assert.ok(target.calls.every(call => call[1] === NEW_KEY));
});

test('idempotent import keeps identical new drafts and preserves all existing new-origin metadata', () => {
  const migration = api(), raw = encoded(OLD, [[FIRST, 'same draft'], [SECOND, 'old extra']]);
  const existing = encoded(NEW, [[FIRST, 'same draft', { reading: { rowKey: 'message:9', seq: 9, offset: 4, followLatest: false }, filter: 'messages' }],
    [THIRD, 'new draft']], { selected: THIRD, largeFont: true, at: 9000 });
  const target = storage([[NEW_KEY, existing]]); assert.equal(migration.importDrafts(raw, target).imported, 1);
  const committed = target.values.get(NEW_KEY), value = JSON.parse(committed), before = JSON.parse(existing);
  assert.deepEqual(value.selected, before.selected); assert.deepEqual(value.preferences, before.preferences);
  for (const entry of before.entries) assert.deepEqual(value.entries.find(item => item.scope.profileId === entry.scope.profileId), entry);
  const again = migration.importDrafts(raw, target);
  assert.deepEqual(plain(again), { ok: true, code: 'MIGRATION_ALREADY_IMPORTED', imported: 0, verified: true, canRemoveLegacy: false });
  assert.equal(target.values.get(NEW_KEY), committed);
});

test('a different or explicitly empty new-origin draft conflicts and prevents every candidate write', () => {
  for (const newer of ['new content', '']) {
    const raw = encoded(OLD, [[SECOND, 'otherwise importable'], [FIRST, 'legacy text']]);
    const original = encoded(NEW, [[FIRST, newer]]), target = storage([[NEW_KEY, original]]);
    assert.deepEqual(plain(api().importDrafts(raw, target)), { ok: false, code: 'MIGRATION_CONFLICT', imported: 0, verified: false, canRemoveLegacy: false });
    unchanged(target, original);
  }
});

test('corrupt, unknown-version, wrong-origin and arbitrary extra legacy fields never cross validation', () => {
  const good = JSON.parse(encoded(OLD, [[FIRST, 'good']]));
  const bad = ['not json', 7, JSON.stringify({ ...good, version: 2 }), JSON.stringify({ ...good, origin: NEW }),
    JSON.stringify({ ...good, token: 'SECRET_CANARY' }), JSON.stringify({ ...good, entries: [{ ...good.entries[0], pending: { text: 'SECRET_CANARY' } }] }),
    JSON.stringify({ ...good, entries: [{ ...good.entries[0], scope: { ...FIRST, identity: 'SECRET_CANARY' } }] }),
    JSON.stringify({ ...good, preferences: { largeFont: false, permission: 'full-access' } }),
    JSON.stringify({ ...good, entries: [{ ...good.entries[0], reading: { rowKey: 'message:1', seq: 1, offset: 0, followLatest: false, token: 'SECRET_CANARY' } }] }),
    JSON.stringify({ ...good, entries: [...good.entries, good.entries[0]] }), 'x'.repeat(memoryApi.LIMITS.bytes + 1)];
  for (const raw of bad) {
    const migration = api(), old = storage([[OLD_KEY, raw]]), target = storage();
    assert.equal(migration.capture(old).ok, false);
    const imported = migration.importDrafts(raw, target);
    assert.equal(imported.ok, false); assert.equal(imported.verified, false); assert.equal(imported.canRemoveLegacy, false);
    assert.equal(target.calls.length, 0); assert.equal(old.values.get(OLD_KEY), raw); assert.equal(old.calls.some(call => call[0] !== 'get'), false);
  }
});

test('malformed new-origin state is never overwritten or treated as empty', () => {
  for (const original of ['broken', JSON.stringify({ version: 1, origin: NEW, selected: null, preferences: { largeFont: false }, entries: [], credentials: 'SECRET_CANARY' })]) {
    const target = storage([[NEW_KEY, original]]), result = api().importDrafts(encoded(OLD, [[FIRST, 'keep legacy']]), target);
    assert.equal(result.code, 'MIGRATION_TARGET_INVALID'); assert.equal(result.canRemoveLegacy, false); unchanged(target, original);
  }
});

test('the 32-entry limit cannot evict even an empty existing new-origin scope', () => {
  for (const value of ['', 'new text']) {
    const original = encoded(NEW, Array.from({ length: 32 }, (_, index) => [syntheticScope(index, 'existing'), value]));
    const target = storage([[NEW_KEY, original]]), result = api().importDrafts(encoded(OLD, [[FIRST, 'unmigrated draft']]), target);
    assert.equal(result.code, 'MIGRATION_CAPACITY'); assert.equal(result.canRemoveLegacy, false); unchanged(target, original);
  }
});

test('UTF-8 byte capacity failure leaves all old and new drafts intact without a partial commit', () => {
  const old = encoded(OLD, Array.from({ length: 3 }, (_, index) => [syntheticScope(index, 'old'), '字'.repeat(16000)]));
  const original = encoded(NEW, Array.from({ length: 3 }, (_, index) => [syntheticScope(index, 'new'), '文'.repeat(16000)]));
  const target = storage([[NEW_KEY, original]]), result = api().importDrafts(old, target);
  assert.equal(result.code, 'MIGRATION_CAPACITY'); assert.equal(result.canRemoveLegacy, false); unchanged(target, original);
});

test('write rejection and mismatched readback never authorize deletion of the legacy snapshot', () => {
  const raw = encoded(OLD, [[FIRST, 'still safe at old origin']]), original = encoded(NEW, [[THIRD, 'preserved']]);
  const rejected = storage([[NEW_KEY, original]]); rejected.setItem = () => { throw Error('SECRET_CANARY quota'); };
  assert.equal(api().importDrafts(raw, rejected).code, 'MIGRATION_WRITE_FAILED'); assert.equal(rejected.values.get(NEW_KEY), original);
  const mismatch = storage([[NEW_KEY, original]]); const write = mismatch.setItem.bind(mismatch); let committed = false;
  mismatch.setItem = (name, value) => { write(name, value); committed = true; };
  const read = mismatch.getItem.bind(mismatch); mismatch.getItem = name => committed ? original : read(name);
  const result = api().importDrafts(raw, mismatch); assert.equal(result.code, 'MIGRATION_VERIFY_FAILED'); assert.equal(result.canRemoveLegacy, false);
  assert.equal(JSON.stringify(result).includes('SECRET_CANARY'), false);
});

test('a new-origin concurrent edit between staging and commit prevents the stale write', () => {
  const original = encoded(NEW, [[THIRD, 'before']]), changed = encoded(NEW, [[THIRD, 'newer']]);
  const target = storage([[NEW_KEY, original]]); let reads = 0;
  target.getItem = () => { reads++; if (reads === 2) target.values.set(NEW_KEY, changed); return target.values.get(NEW_KEY); };
  const result = api().importDrafts(encoded(OLD, [[FIRST, 'legacy']]), target);
  assert.equal(result.code, 'MIGRATION_TARGET_CHANGED'); assert.equal(result.canRemoveLegacy, false); unchanged(target, changed);
});

test('successful import retains the full old snapshot and exposes no deletion API', () => {
  const migration = api(), raw = encoded(OLD, [[FIRST, 'old exact', {
    reading: { rowKey: 'message:42', seq: 42, offset: -9, followLatest: false }, filter: 'activities'
  }]], { selected: FIRST, largeFont: true });
  const old = storage([[OLD_KEY, raw], ['unrelated', 'keep']]), target = storage();
  const captured = migration.capture(old), imported = migration.importDrafts(captured.raw, target);
  assert.equal(imported.ok, true); assert.equal(imported.verified, true); assert.equal(imported.canRemoveLegacy, false);
  assert.equal(old.values.get(OLD_KEY), raw); assert.equal(old.values.get('unrelated'), 'keep');
  assert.deepEqual(old.calls, [['get', OLD_KEY]]); assert.equal(migration.removeLegacy, undefined);
  assert.deepEqual(Object.keys(migration.exports).sort(), ['capture', 'importDrafts']);
  old.values.set(OLD_KEY, encoded(OLD, [[FIRST, 'edited after capture']]));
  assert.equal(migration.importDrafts(captured.raw, target).verified, true);
  assert.equal(JSON.parse(old.values.get(OLD_KEY)).entries[0].draft, 'edited after capture');
});

test('null data is a storage-free no-op and empty legacy drafts do not create a new-origin record', () => {
  const migration = api(), unavailable = new Proxy({}, { get() { throw Error('must not access storage'); } });
  assert.deepEqual(plain(migration.importDrafts(null, unavailable)), { ok: true, code: 'MIGRATION_EMPTY', imported: 0, verified: true, canRemoveLegacy: false });
  const store = storage(), result = migration.importDrafts(encoded(OLD, [[FIRST, '']], { selected: FIRST, largeFont: true }), store);
  assert.equal(result.verified, true); assert.equal(result.canRemoveLegacy, false);
  assert.equal(store.calls.length, 0);
});

test('dependency and read failures return only fixed error codes without leaking exceptions', () => {
  const raw = encoded(OLD, [[FIRST, 'legacy']]), target = storage();
  assert.equal(api({ missingMemory: true }).importDrafts(raw, target).code, 'MIGRATION_MEMORY_UNAVAILABLE');
  const broken = { getItem() { throw Error('SECRET_CANARY'); }, setItem() {}, removeItem() {} };
  const migration = api();
  for (const result of [migration.capture(broken), migration.importDrafts(raw, broken)]) {
    assert.equal(result.ok, false); assert.equal(JSON.stringify(result).includes('SECRET_CANARY'), false);
  }
});

test('the complete capture/import flow retains legacy data and uses no network or implicit browser storage', () => {
  const migration = api(), raw = encoded(OLD, [[FIRST, 'offline-only transfer']]);
  const old = storage([[OLD_KEY, raw]]), target = storage();
  const captured = migration.capture(old); assert.equal(captured.ok, true);
  const imported = migration.importDrafts(captured.raw, target);
  assert.equal(imported.verified, true); assert.equal(imported.canRemoveLegacy, false);
  assert.equal(old.values.get(OLD_KEY), raw); assert.equal(old.calls.some(call => call[0] === 'remove'), false);
  assert.equal(migration.network(), 0); assert.equal(migration.implicitStorage(), 0);
});

test('a direct upgrade can read either known legacy origin without using another origin’s key', () => {
  const earliest = 'https://203.0.113.30', migration = api(), target = storage();
  const raw = encoded(earliest, [[FIRST, 'direct upgrade']]);
  const backup = storage([[key(earliest), raw]]);
  assert.equal(migration.capture(backup, earliest).raw, raw);
  assert.equal(migration.capture(backup, OLD).raw, null);
  assert.equal(migration.importDrafts(raw, target, earliest).ok, true);
  assert.equal(target.values.has(NEW_KEY), true);
  assert.equal(migration.importDrafts(raw, target, OLD).ok, false);
  assert.equal(migration.capture(backup, NEW).ok, false);
  assert.equal(migration.importDrafts(raw, target, 'https://example.invalid').ok, false);
  assert.equal(backup.values.get(key(earliest)), raw);
});

test('the app migration keeps a draft already changed at the new address and still imports the other drafts', () => {
  for (const newer of ['new content', '']) {
    const raw = encoded(OLD, [[SECOND, 'otherwise importable'], [FIRST, 'legacy text']]);
    const original = encoded(NEW, [[FIRST, newer]]), target = storage([[NEW_KEY, original]]);
    const result = api().importDrafts(raw, target, undefined, { preferExisting: true });
    assert.equal(result.ok, true); assert.equal(result.verified, true); assert.equal(result.imported, 1); assert.equal(result.canRemoveLegacy, false);
    const memory = memoryApi.createMemory({ origin: NEW, storage: target, now: () => 1000, setTimeout: () => null, clearTimeout() {} });
    assert.equal(memory.read(FIRST).draft, newer, 'the newer draft is never replaced');
    assert.equal(memory.read(SECOND).draft, 'otherwise importable');
    memory.destroy();
  }
  const source = require('node:fs').readFileSync(require('node:path').join(__dirname, '../android/app/src/main/java/com/aimix/mobile/OriginMigration.java'), 'utf8');
  assert.match(source, /\{preferExisting:true\}/); assert.match(source, /OriginMigrationPolicy\.MAX_ATTEMPTS/);
});
