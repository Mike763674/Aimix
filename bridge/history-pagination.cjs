'use strict';

const { BridgeError } = require('./errors.cjs');
const { userPrompt } = require('./transfer-summary.cjs');

const DEFAULT_HISTORY_LIMIT = 200;
const MAX_HISTORY_LIMIT = 500;
const MAX_HISTORY_PAGE_BYTES = 1024 * 1024;
const HISTORY_RECOVERY = Object.freeze({ version: 1, maxDeltaEvents: 128, maxSnapshotEvents: 128, maxBytes: MAX_HISTORY_PAGE_BYTES });
// A live session keeps only the newest part of its transcript in memory. The
// phone holds at most a 4 MB window and pages 1 MB at a time, so 16 MiB per
// session is several full windows of scroll-back while one very long session
// can no longer grow the bridge without bound. The original log on disk is
// never touched.
const HISTORY_RETENTION = Object.freeze({ maxEvents: 20000, maxBytes: 16 * 1024 * 1024 });
const eventByteCache = new WeakMap();
function serializedBytes(event) {
  if (event && typeof event === 'object') {
    const cached = eventByteCache.get(event);
    if (cached !== undefined) return cached;
    const size = Buffer.byteLength(JSON.stringify(event), 'utf8');
    eventByteCache.set(event, size);
    return size;
  }
  return Buffer.byteLength(JSON.stringify(event), 'utf8');
}
const invalid = (code = 'INVALID_HISTORY_PAGE') => { throw new BridgeError(code, '会话分页参数无效。'); };

function integer(value, code = 'INVALID_CURSOR') {
  if (typeof value !== 'string' || !/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) invalid(code);
  return Number(value);
}

function validateQuery(url, allowed) {
  for (const [key] of url.searchParams) {
    if (!allowed.includes(key) || url.searchParams.getAll(key).length !== 1) invalid('INVALID_QUERY');
  }
}

function parseStreamCursor(url) {
  validateQuery(url, ['after']);
  return url.searchParams.has('after') ? integer(url.searchParams.get('after')) : 0;
}

function parseHistoryQuery(url) {
  validateQuery(url, ['after', 'before', 'limit', 'recover']);
  const hasAfter = url.searchParams.has('after');
  const hasBefore = url.searchParams.has('before');
  const after = hasAfter ? integer(url.searchParams.get('after')) : 0;
  if (url.searchParams.has('recover')) {
    if (url.searchParams.get('recover') !== '1' || !hasAfter || hasBefore || url.searchParams.has('limit')) invalid('INVALID_QUERY');
    return { after, paging: { recover: true } };
  }
  if (hasBefore && hasAfter) invalid('INVALID_QUERY');
  if (!hasBefore && !url.searchParams.has('limit')) return { after, paging: undefined };
  const limit = url.searchParams.has('limit') ? integer(url.searchParams.get('limit'), 'INVALID_HISTORY_LIMIT') : DEFAULT_HISTORY_LIMIT;
  if (limit < 1 || limit > MAX_HISTORY_LIMIT) invalid('INVALID_HISTORY_LIMIT');
  const paging = { limit, ...(hasBefore ? { before: integer(url.searchParams.get('before')) } : { latest: !hasAfter }) };
  return { after, paging };
}

function resetHistory(owner) {
  owner.history = [];
  owner.historyBytes = 0;
  owner.historyDropped = null;
}

// Appends one event and, past the retention limit, drops the oldest events
// from memory in one step (down to three quarters of the limit, so the copy is
// spread over many appends). Dropped events are counted, never renumbered, and
// the conversation's first user prompt is kept aside: a task transfer quotes it
// as the original task. The newest event is always retained.
function appendHistory(owner, event, retention = HISTORY_RETENTION) {
  owner.history.push(event);
  owner.historyBytes = (owner.historyBytes || 0) + serializedBytes(event);
  if (owner.history.length <= retention.maxEvents && owner.historyBytes <= retention.maxBytes) return;
  const keepEvents = Math.floor(retention.maxEvents * 3 / 4), keepBytes = Math.floor(retention.maxBytes * 3 / 4);
  let count = 0, removedBytes = 0;
  while (count < owner.history.length - 1 &&
      (owner.history.length - count > keepEvents || owner.historyBytes - removedBytes > keepBytes)) {
    removedBytes += serializedBytes(owner.history[count]); count++;
  }
  if (!count) return;
  const removed = owner.history.splice(0, count);
  owner.historyBytes -= removedBytes;
  const previous = owner.historyDropped;
  owner.historyDropped = Object.freeze({ events: (previous?.events || 0) + count, throughSeq: removed.at(-1).seq,
    firstUserPrompt: previous?.firstUserPrompt || removed.find(userPrompt) || null });
}

// Histories are append-only, monotonically increasing seq arrays owned by the
// existing session. Binary bounds avoid copying the entire retained history.
function boundary(history, sequence, inclusive) {
  let low = 0, high = history.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (history[middle].seq < sequence || (inclusive && history[middle].seq === sequence)) low = middle + 1;
    else high = middle;
  }
  return low;
}

function readRecoveryEvents(history, after, paging, dropped) {
  if (Array.isArray(paging) || paging.recover !== true || Object.keys(paging).length !== 1 ||
      !Number.isSafeInteger(after) || after < 0) invalid();
  const start = boundary(history, after, true);
  const head = history.at(-1)?.seq ?? 0;
  let reason = null;
  if (after > head) reason = 'cursor_ahead';
  else if (after > 0 && history[start - 1]?.seq !== after) reason = 'cursor_missing';
  else if (start < history.length && history[start].seq !== after + 1) reason = 'sequence_gap';
  else if (history.length - start > HISTORY_RECOVERY.maxDeltaEvents) reason = 'event_limit';
  else {
    // Only inspect a bounded delta. A missing sequence is never evidence that
    // the client received it, even when the retained tail still looks current.
    let bytes = 2;
    for (let index = start; index < history.length; index++) {
      if (history[index].seq !== after + (index - start + 1)) { reason = 'sequence_gap'; break; }
      bytes += serializedBytes(history[index]) + (index > start ? 1 : 0);
      if (bytes > HISTORY_RECOVERY.maxBytes) { reason = 'byte_limit'; break; }
    }
  }
  // Decide synchronously over this same retained history, without copying the
  // whole backlog. Both choices reach its actual tail; legacy global cursor
  // fields remain untouched and must not be used instead of recovery.head.
  const mode = reason ? 'snapshot' : 'delta';
  const result = reason
    ? readHistoryEvents(history, 0, { limit: HISTORY_RECOVERY.maxSnapshotEvents, latest: true }, dropped)
    : readHistoryEvents(history, after, { limit: HISTORY_RECOVERY.maxDeltaEvents }, dropped);
  return { ...result, recovery: { version: HISTORY_RECOVERY.version, mode, reason: reason || 'delta', after, head: result.page.nextAfter } };
}

function readHistoryEvents(history, after = 0, paging, dropped = null) {
  // Legacy callers and SSE retain their exact unpaged behavior. Only the new
  // explicit HTTP pagination path opts into bounded responses.
  if (paging === undefined || paging === null) {
    const start = after > 0 ? boundary(history, after, true) : 0;
    return { events: history.slice(start) };
  }
  if (typeof paging === 'object' && 'recover' in paging) return readRecoveryEvents(history, after, paging, dropped);
  if (!paging || typeof paging !== 'object' || Array.isArray(paging) ||
      Object.keys(paging).some(key => !['limit', 'before', 'latest'].includes(key)) ||
      !Number.isSafeInteger(after) || after < 0 ||
      !Number.isSafeInteger(paging.limit) || paging.limit < 1 || paging.limit > MAX_HISTORY_LIMIT ||
      (paging.before !== undefined && (!Number.isSafeInteger(paging.before) || paging.before < 0 || after !== 0)) ||
      (paging.latest !== undefined && typeof paging.latest !== 'boolean') ||
      (paging.before !== undefined && paging.latest === true) || (paging.latest === true && after !== 0)) invalid();
  const direction = paging.before !== undefined ? 'before' : paging.latest ? 'latest' : 'after';
  let start, end;
  if (direction === 'after') {
    start = boundary(history, after, true);
    end = Math.min(history.length, start + paging.limit);
  } else {
    end = direction === 'before' ? boundary(history, paging.before, false) : history.length;
    start = Math.max(0, end - paging.limit);
  }
  const proposed = end - start;
  let byteSize = 2, count = 0;
  if (direction === 'after') {
    for (let index = start; index < end; index++) {
      const bytes = serializedBytes(history[index]) + (count ? 1 : 0);
      // One oversized source event must still be delivered, never silently
      // skipped. Further events wait for the next page.
      if (count && byteSize + bytes > MAX_HISTORY_PAGE_BYTES) break;
      byteSize += bytes; count++;
    }
    end = start + count;
  } else {
    for (let index = end - 1; index >= start; index--) {
      const bytes = serializedBytes(history[index]) + (count ? 1 : 0);
      if (count && byteSize + bytes > MAX_HISTORY_PAGE_BYTES) break;
      byteSize += bytes; count++;
    }
    start = end - count;
  }
  const events = history.slice(start, end);
  return { events, page: {
    direction, limit: paging.limit, total: history.length, returned: events.length,
    earlierCount: start, laterCount: history.length - end,
    hasMore: direction === 'after' ? end < history.length : start > 0,
    nextBefore: start > 0 && events.length ? events[0].seq : null,
    nextAfter: events.length ? events.at(-1).seq : (direction === 'after' ? after : 0),
    firstSeq: events[0]?.seq ?? null, lastSeq: events.at(-1)?.seq ?? null,
    bytesLimited: count < proposed,
    // Only a page that reaches the oldest retained event says what is gone.
    ...(start === 0 && dropped?.events > 0 ? { dropped: { events: dropped.events, throughSeq: dropped.throughSeq } } : {})
  } };
}

module.exports = { DEFAULT_HISTORY_LIMIT, MAX_HISTORY_LIMIT, MAX_HISTORY_PAGE_BYTES, HISTORY_RECOVERY, HISTORY_RETENTION,
  parseHistoryQuery, parseStreamCursor, readHistoryEvents, appendHistory, resetHistory };
