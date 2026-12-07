(function (root, factory) {
  'use strict';
  const api = factory(root);
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.AImixOriginMigration = api;
})(globalThis, function (root) {
  'use strict';
  const PREVIOUS = 'https://203.0.113.20:4443', EARLIER = 'https://203.0.113.30';
  const NEW = 'https://203.0.113.10:4443';
  const keyFor = origin => 'aimix:session-memory:v1:' + origin;
  const NEW_KEY = keyFor(NEW);
  const scopeKey = scope => JSON.stringify([scope.profileId, scope.conversationId]);
  class MigrationError extends Error { constructor(code) { super(code); this.code = code; } }
  const fail = code => { throw new MigrationError(code); };
  const reason = (error, fallback) => error instanceof MigrationError ? error.code : fallback;
  // The old record also contains reading, selection and preferences. Importing
  // its drafts must never authorize deleting that complete legacy backup.
  const result = (code, imported = 0) => ({ ok: true, code, imported, verified: true, canRemoveLegacy: false });
  const rejected = code => ({ ok: false, code, imported: 0, verified: false, canRemoveLegacy: false });

  function requireStorage(storage, methods) {
    if (!storage || methods.some(method => typeof storage[method] !== 'function')) fail('MIGRATION_STORAGE_UNAVAILABLE');
  }
  function memoryApi() {
    const api = root.AImixSessionMemory;
    if (!api || api.VERSION !== 1 || typeof api.createMemory !== 'function' || !api.LIMITS) fail('MIGRATION_MEMORY_UNAVAILABLE');
    return api;
  }
  function mirror(raw, origin, invalidCode) {
    if (raw !== null && typeof raw !== 'string') fail(invalidCode);
    const key = keyFor(origin), store = {
      value: raw,
      getItem(name) { if (name !== key) fail('MIGRATION_KEY_MISMATCH'); return this.value; },
      setItem(name, value) { if (name !== key) fail('MIGRATION_KEY_MISMATCH'); this.value = value; },
      removeItem(name) { if (name !== key) fail('MIGRATION_KEY_MISMATCH'); this.value = null; }
    };
    const memory = memoryApi().createMemory({ origin, storage: store, now: () => Date.now(),
      setTimeout: () => null, clearTimeout() {} });
    const status = memory.status();
    if (!status.persistent || status.errorCode) { memory.destroy(); fail(invalidCode); }
    return { memory, store };
  }
  function close(value) { try { value?.memory.destroy(); } catch { /* Only an in-memory mirror is attached. */ } }

  // The only old-origin value that may cross the native migration boundary.
  function capture(storage, origin = PREVIOUS) {
    let source;
    try {
      requireStorage(storage, ['getItem']);
      if (origin !== PREVIOUS && origin !== EARLIER) fail('MIGRATION_ORIGIN_INVALID');
      const raw = storage.getItem(keyFor(origin));
      if (raw !== null) source = mirror(raw, origin, 'MIGRATION_LEGACY_INVALID');
      return { ok: true, raw };
    } catch (error) { return { ok: false, code: reason(error, 'MIGRATION_READ_FAILED') }; }
    finally { close(source); }
  }

  function importDrafts(raw, storage, origin = PREVIOUS, options = {}) {
    if (origin !== PREVIOUS && origin !== EARLIER) return rejected('MIGRATION_ORIGIN_INVALID');
    const preferExisting = options?.preferExisting === true;
    if (raw === null) return result('MIGRATION_EMPTY');
    let source, target;
    try {
      source = mirror(raw, origin, 'MIGRATION_LEGACY_INVALID');
      const drafts = source.memory.list().filter(item => item.hasDraft).map(item => {
        const entry = source.memory.read(item.scope);
        return { scope: entry.scope, draft: entry.draft };
      });
      if (!drafts.length) return result('MIGRATION_EMPTY');
      requireStorage(storage, ['getItem', 'setItem']);
      const original = storage.getItem(NEW_KEY);
      target = mirror(original, NEW, 'MIGRATION_TARGET_INVALID');
      const preserved = new Map(target.memory.list().map(item => [scopeKey(item.scope), target.memory.read(item.scope)]));
      const selected = JSON.stringify(target.memory.selected()), preferences = JSON.stringify(target.memory.preferences());
      const additions = [];
      for (const entry of drafts) {
        const existing = preserved.get(scopeKey(entry.scope));
        if (existing) {
          // An explicitly cleared new-origin draft also wins. Never replace it
          // with old text, or discard that old text as though it was migrated.
          // When backfilling an older generation behind a newer origin, keep
          // the newer draft instead of failing the remaining unmigrated scopes.
          if (existing.draft !== entry.draft && !preferExisting) return rejected('MIGRATION_CONFLICT');
        } else additions.push(entry);
      }
      if (preserved.size + additions.length > memoryApi().LIMITS.entries) return rejected('MIGRATION_CAPACITY');
      for (const entry of additions) {
        if (!target.memory.write(entry.scope, { draft: entry.draft })) return rejected('MIGRATION_CAPACITY');
      }
      if (!target.memory.flush() || !target.memory.status().persistent) return rejected('MIGRATION_BUILD_FAILED');
      // createMemory may evict empty entries for normal browsing. Migration may
      // not evict any existing new-origin scope, even one with an empty draft.
      if (target.memory.list().length !== preserved.size + additions.length ||
          [...preserved.values()].some(entry => JSON.stringify(target.memory.read(entry.scope)) !== JSON.stringify(entry)) ||
          selected !== JSON.stringify(target.memory.selected()) || preferences !== JSON.stringify(target.memory.preferences())) {
        return rejected('MIGRATION_CAPACITY');
      }
      const candidate = target.store.value;
      if (typeof candidate !== 'string') return rejected('MIGRATION_BUILD_FAILED');
      // Do not replace a newer write made while the candidate was being built.
      if (storage.getItem(NEW_KEY) !== original) return rejected('MIGRATION_TARGET_CHANGED');
      try { storage.setItem(NEW_KEY, candidate); }
      catch { return rejected('MIGRATION_WRITE_FAILED'); }
      // One complete Storage.setItem is the only real write. The legacy record
      // is retained even after exact readback, as a complete recoverable backup.
      if (storage.getItem(NEW_KEY) !== candidate) return rejected('MIGRATION_VERIFY_FAILED');
      return result(additions.length ? 'MIGRATION_IMPORTED' : 'MIGRATION_ALREADY_IMPORTED', additions.length);
    } catch (error) { return rejected(reason(error, 'MIGRATION_READ_FAILED')); }
    finally { close(source); close(target); }
  }

  return Object.freeze({ capture, importDrafts });
});
