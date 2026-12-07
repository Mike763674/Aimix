(function (root, factory) {
  'use strict';
  const api = factory(root);
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.AImixSessionMemory = api;
})(globalThis, function (root) {
  'use strict';
  const VERSION = 1;
  const LIMITS = Object.freeze({ entries: 32, draftUnits: 16384, bytes: 256 * 1024, rowKeyUnits: 256, offset: 100000 });
  // Older clients stored large OpenAI drafts alongside Codex and Claude drafts.
  // Keep their v1 records readable when merging updates from this client.
  const OPENAI_DRAFT_STORAGE_BYTES = 16 * 1024 * 1024;
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const RESERVED = new Set(['__proto__', 'prototype', 'constructor']);
  const FILTERS = new Set(['all', 'messages', 'activities']);
  const own = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
  const timestamp = value => Number.isSafeInteger(value) && value >= 0;
  class MemoryError extends Error { constructor(code) { super(code); this.code = code; } }
  const invalid = code => { throw new MemoryError(code); };
  const codeFor = (error, fallback) => error instanceof MemoryError ? error.code : fallback;

  function record(value, keys) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) invalid('INVALID_MEMORY_DATA');
    const descriptors = Object.getOwnPropertyDescriptors(value);
    if (Reflect.ownKeys(descriptors).some(key => typeof key !== 'string' || !keys.includes(key) || !own(descriptors[key], 'value'))) invalid('INVALID_MEMORY_DATA');
    // Copy own data fields only. This also accepts ordinary objects from a
    // different JS realm without trusting inherited values or invoking getters.
    const result = Object.create(null);
    for (const key of Object.keys(descriptors)) result[key] = descriptors[key].value;
    return result;
  }
  function originValue(value) {
    try {
      if (typeof value !== 'string' || value.length > 512) return null;
      const url = new URL(value);
      if (url.origin !== value || url.username || url.password || url.pathname !== '/' || url.search || url.hash) return null;
      if (url.protocol === 'https:' || (url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))) return url.origin;
    } catch { /* An offline/file preview stays memory-only. */ }
    return null;
  }
  function normalizeScope(value) {
    if (typeof value === 'string') value = { profileId: value };
    value = record(value, ['profileId', 'conversationId']);
    const profileId = value.profileId;
    if (typeof profileId !== 'string' || !/^[a-z0-9][a-z0-9-]{0,95}$/.test(profileId) || RESERVED.has(profileId)) invalid('INVALID_SCOPE');
    const embedded = profileId.startsWith('codex-') && UUID.test(profileId.slice(6)) ? profileId.slice(6).toLowerCase() :
      profileId.startsWith('openai-') && UUID.test(profileId.slice(7)) ? profileId.slice(7).toLowerCase() : null;
    let conversationId = own(value, 'conversationId') ? value.conversationId : embedded;
    if (conversationId !== null && (typeof conversationId !== 'string' || !UUID.test(conversationId))) invalid('INVALID_SCOPE');
    if (conversationId !== null) conversationId = conversationId.toLowerCase();
    if (embedded && conversationId !== embedded) invalid('INVALID_SCOPE');
    return Object.freeze({ profileId, conversationId });
  }
  const scopeKey = scope => JSON.stringify([scope.profileId, scope.conversationId]);
  function readingValue(value) {
    if (value === null) return null;
    value = record(value, ['rowKey', 'seq', 'offset', 'followLatest']);
    if (typeof value.followLatest !== 'boolean') invalid('INVALID_READING_STATE');
    const rowKey = value.rowKey ?? null, seq = value.seq ?? null, offset = own(value, 'offset') ? value.offset : 0;
    if (rowKey !== null && (typeof rowKey !== 'string' || rowKey.length > LIMITS.rowKeyUnits ||
        !/^(?:message:\d+|event:\d+|activity:[A-Za-z0-9][A-Za-z0-9._:/-]*|openai-message:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/.test(rowKey))) invalid('INVALID_READING_STATE');
    if (seq !== null && !timestamp(seq)) invalid('INVALID_READING_STATE');
    if (!Number.isFinite(offset) || Math.abs(offset) > LIMITS.offset) invalid('INVALID_READING_STATE');
    if (value.followLatest) return Object.freeze({ rowKey: null, seq: null, offset: 0, followLatest: true });
    if (rowKey === null && seq === null) invalid('INVALID_READING_STATE');
    return Object.freeze({ rowKey, seq, offset, followLatest: false });
  }
  function openAIDraft(scope) {
    return scope.profileId === 'openai-workspace' || (scope.profileId.startsWith('openai-') && UUID.test(scope.profileId.slice(7)));
  }
  function storageBudget(entries) {
    return entries.some(entry => openAIDraft(entry.scope) && entry.draft) ? OPENAI_DRAFT_STORAGE_BYTES : LIMITS.bytes;
  }
  function patchValue(value, scope) {
    value = record(value, ['draft', 'reading', 'filter']);
    const result = {};
    if (own(value, 'draft')) {
      if (typeof value.draft !== 'string' || value.draft.length > (openAIDraft(scope) ? OPENAI_DRAFT_STORAGE_BYTES : LIMITS.draftUnits)) invalid('DRAFT_TOO_LARGE');
      result.draft = value.draft;
    }
    if (own(value, 'reading')) result.reading = readingValue(value.reading);
    if (own(value, 'filter')) {
      if (!FILTERS.has(value.filter)) invalid('INVALID_FILTER');
      result.filter = value.filter;
    }
    return result;
  }
  function preferencesValue(value) {
    value = record(value, ['largeFont']);
    if (typeof value.largeFont !== 'boolean') invalid('INVALID_PREFERENCES');
    return Object.freeze({ largeFont: value.largeFont });
  }
  function bytes(value) {
    let length = 0;
    for (let index = 0; index < value.length; index++) {
      const code = value.charCodeAt(index);
      if (code < 0x80) length++;
      else if (code < 0x800) length += 2;
      else if (code >= 0xd800 && code <= 0xdbff && index + 1 < value.length && value.charCodeAt(index + 1) >= 0xdc00 && value.charCodeAt(index + 1) <= 0xdfff) { length += 4; index++; }
      else length += 3;
    }
    return length;
  }
  function blank(origin) { return { version: VERSION, origin, selected: null, preferences: { largeFont: false }, entries: [] }; }
  function decode(raw, origin) {
    if (raw === null) return blank(origin);
    if (typeof raw !== 'string' || raw.length > OPENAI_DRAFT_STORAGE_BYTES) invalid('MEMORY_TOO_LARGE');
    let value;
    try { value = JSON.parse(raw); } catch { invalid('INVALID_MEMORY_DATA'); }
    value = record(value, ['version', 'origin', 'selected', 'preferences', 'entries']);
    if (value.version !== VERSION) invalid('UNSUPPORTED_MEMORY_VERSION');
    if (value.origin !== origin || !own(value, 'selected') || !Array.isArray(value.entries) || value.entries.length > LIMITS.entries) invalid('INVALID_MEMORY_DATA');
    const selected = value.selected === null ? null : normalizeScope(value.selected);
    const preferences = preferencesValue(value.preferences);
    const keys = new Set();
    const entries = value.entries.map(item => {
      item = record(item, ['scope', 'draft', 'reading', 'filter', 'updatedAt']);
      if (!timestamp(item.updatedAt) || !own(item, 'draft') || !own(item, 'reading') || !own(item, 'filter')) invalid('INVALID_MEMORY_DATA');
      const scope = normalizeScope(item.scope), key = scopeKey(scope);
      if (keys.has(key)) invalid('INVALID_MEMORY_DATA');
      keys.add(key);
      return { scope, ...patchValue({ draft: item.draft, reading: item.reading, filter: item.filter }, scope), updatedAt: item.updatedAt };
    });
    if (bytes(raw) > storageBudget(entries)) invalid('MEMORY_TOO_LARGE');
    return { version: VERSION, origin, selected, preferences, entries };
  }
  function bounded(value, keepKey = null) {
    const result = { ...value, entries: [...value.entries] };
    const selectedKey = result.selected ? scopeKey(result.selected) : null;
    // Older reading metadata can be evicted. Nonempty unsent drafts never are.
    const candidates = result.entries.filter(entry => entry.draft === '' && scopeKey(entry.scope) !== keepKey && scopeKey(entry.scope) !== selectedKey)
      .sort((left, right) => left.updatedAt - right.updatedAt);
    const limit = storageBudget(result.entries);
    let encoded = JSON.stringify(result);
    while ((result.entries.length > LIMITS.entries || bytes(encoded) > limit) && candidates.length) {
      const removed = candidates.shift(); result.entries = result.entries.filter(entry => entry !== removed); encoded = JSON.stringify(result);
    }
    if (result.entries.length > LIMITS.entries) invalid('MEMORY_ENTRY_LIMIT');
    if (bytes(encoded) > limit) invalid('MEMORY_TOO_LARGE');
    return { value: result, encoded };
  }
  function frozenEntry(entry) {
    return entry ? Object.freeze({ ...entry, scope: Object.freeze({ ...entry.scope }), reading: entry.reading ? Object.freeze({ ...entry.reading }) : null }) : null;
  }

  function createMemory(options = {}) {
    const origin = originValue(options.origin ?? root.location?.origin);
    const key = origin ? 'aimix:session-memory:v1:' + origin : null;
    const provider = typeof options.storage === 'function' ? options.storage : options.storage ? () => options.storage : () => root.localStorage;
    const now = options.now || Date.now;
    const defer = options.setTimeout || root.setTimeout?.bind(root);
    const cancel = options.clearTimeout || root.clearTimeout?.bind(root);
    const delay = options.debounceMs === undefined ? 250 : options.debounceMs;
    let state = blank(origin), storage = null, writable = false, healthy = false, dirty = false, timer = null, closed = false;
    let errorCode = origin ? null : 'UNSUPPORTED_ORIGIN';
    let selectedDirty = false, preferencesDirty = false;
    const pending = new Map();
    try {
      if (!Number.isSafeInteger(delay) || delay < 0 || delay > 5000 || typeof now !== 'function') invalid('INVALID_MEMORY_OPTIONS');
      if (origin) {
        storage = provider();
        if (!storage || !['getItem', 'setItem', 'removeItem'].every(name => typeof storage[name] === 'function')) invalid('STORAGE_UNAVAILABLE');
        state = decode(storage.getItem(key), origin); writable = true; healthy = true;
      }
    } catch (error) { errorCode = codeFor(error, 'STORAGE_UNAVAILABLE'); }
    function schedule() {
      dirty = true;
      if (timer !== null || closed || typeof defer !== 'function') return;
      timer = defer(() => { timer = null; flush(); }, delay);
      timer?.unref?.();
    }
    function failure(error) { errorCode = codeFor(error, 'MEMORY_OPERATION_FAILED'); return false; }
    function clock() { const at = now(); if (!timestamp(at)) invalid('INVALID_MEMORY_CLOCK'); return at; }
    function read(scope) {
      try { const wanted = scopeKey(normalizeScope(scope)); return frozenEntry(state.entries.find(entry => scopeKey(entry.scope) === wanted)); }
      catch { return null; }
    }
    function write(scope, patch) {
      if (closed) return false;
      try {
        const normalized = normalizeScope(scope), id = scopeKey(normalized), fields = patchValue(patch, normalized);
        if (!Object.keys(fields).length) return true;
        const existing = state.entries.find(entry => scopeKey(entry.scope) === id);
        const updatedAt = Math.max(clock(), existing?.updatedAt || 0);
        const next = { scope: normalized, draft: '', reading: null, filter: 'all', ...existing, ...fields, updatedAt };
        const candidate = bounded({ ...state, entries: [...state.entries.filter(entry => scopeKey(entry.scope) !== id), next] }, id);
        state = candidate.value;
        const prior = pending.get(id);
        pending.set(id, { scope: normalized, fields: { ...(prior?.fields || {}), ...fields }, updatedAt });
        schedule(); return true;
      } catch (error) { return failure(error); }
    }
    function select(scope) {
      if (closed) return false;
      try {
        const normalized = scope === null ? null : normalizeScope(scope);
        state = bounded({ ...state, selected: normalized }).value; selectedDirty = true; schedule(); return true;
      } catch (error) { return failure(error); }
    }
    function setPreferences(value) {
      if (closed) return false;
      try { state = { ...state, preferences: preferencesValue(value) }; preferencesDirty = true; schedule(); return true; }
      catch (error) { return failure(error); }
    }
    function flush() {
      if (timer !== null) { cancel?.(timer); timer = null; }
      if (closed || !writable || !storage) return false;
      if (!dirty) return healthy;
      try {
        // Merge only locally changed fields so another tab's unrelated drafts
        // are not erased by this tab's older in-memory snapshot.
        const latest = decode(storage.getItem(key), origin);
        const entries = new Map(latest.entries.map(entry => [scopeKey(entry.scope), entry]));
        for (const [id, change] of pending) {
          if (change === null) entries.delete(id);
          else entries.set(id, { scope: change.scope, draft: '', reading: null, filter: 'all', ...entries.get(id), ...change.fields, updatedAt: change.updatedAt });
        }
        const candidate = bounded({ ...latest, entries: [...entries.values()],
          selected: selectedDirty ? state.selected : latest.selected,
          preferences: preferencesDirty ? state.preferences : latest.preferences });
        storage.setItem(key, candidate.encoded);
        state = candidate.value; pending.clear(); selectedDirty = false; preferencesDirty = false; dirty = false; healthy = true; errorCode = null;
        return true;
      } catch (error) { healthy = false; errorCode = codeFor(error, 'STORAGE_WRITE_FAILED'); return false; }
    }
    function clear(scope) {
      if (closed) return false;
      if (scope !== undefined) {
        try {
          const id = scopeKey(normalizeScope(scope));
          state = { ...state, entries: state.entries.filter(entry => scopeKey(entry.scope) !== id) };
          if (state.selected && scopeKey(state.selected) === id) { state.selected = null; selectedDirty = true; }
          pending.set(id, null); schedule(); return true;
        } catch (error) { return failure(error); }
      }
      if (timer !== null) { cancel?.(timer); timer = null; }
      state = blank(origin); pending.clear(); selectedDirty = false; preferencesDirty = false; dirty = false;
      try {
        if (!origin) return false;
        storage = provider(); storage.removeItem(key); writable = true; healthy = true; errorCode = null; return true;
      } catch { writable = false; healthy = false; errorCode = 'STORAGE_UNAVAILABLE'; return false; }
    }
    return Object.freeze({ read, write, select, flush, clear, setPreferences,
      // Metadata only: the caller must explicitly choose a scope before reading
      // its draft, especially when that source is no longer available.
      list: () => Object.freeze([...state.entries].sort((left, right) => right.updatedAt - left.updatedAt)
        .map(entry => Object.freeze({ scope: Object.freeze({ ...entry.scope }), hasDraft: entry.draft.length > 0, updatedAt: entry.updatedAt }))),
      selected: () => state.selected ? Object.freeze({ ...state.selected }) : null,
      preferences: () => Object.freeze({ ...state.preferences }),
      status: () => Object.freeze({ mode: writable && healthy ? 'persistent' : 'memory-only', persistent: writable && healthy,
        dirty, errorCode, entryCount: state.entries.length, bytes: bytes(JSON.stringify(state)), closed }),
      destroy() { if (closed) return; flush(); closed = true; if (timer !== null) cancel?.(timer); timer = null; }
    });
  }
  return Object.freeze({ VERSION, LIMITS, normalizeScope, createMemory });
});
