(function (root, factory) {
  'use strict';
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.AImixTimelineWindow = api;
})(globalThis, function () {
  'use strict';
  const PAGE_SIZE = 200;
  function validEvent(event, sourceId) {
    return event && typeof sourceId === 'string' && event.sourceId === sourceId &&
      Number.isSafeInteger(event.seq) && event.seq >= 0 && typeof event.text === 'string';
  }
  function rowKey(event) {
    return event.type === 'activity' ?
      (typeof event.activity?.id === 'string' && event.activity.id ? 'activity:' + event.activity.id : 'event:' + event.seq) :
      'message:' + event.seq;
  }
  function mergeRow(previous, event, sourceId = previous?.sourceId || event?.sourceId) {
    if (!validEvent(event, sourceId) || (previous && previous.sourceId !== sourceId)) return previous || null;
    const key = rowKey(event);
    if (previous && previous.key !== key) return previous;
    const firstSeq = previous ? Math.min(previous.firstSeq, event.seq) : event.seq;
    if (previous && event.seq <= previous.lastSeq) {
      // Backward pagination can deliver a start event after its completion.
      // Fill only missing metadata; never replace the newer status or text.
      if (event.type === 'activity' && previous.event.activity?.kind === event.activity?.kind) {
        const older = event.activity || {}, newer = previous.event.activity || {};
        const missingFields = Object.keys(older).some(name => name !== 'details' && !Object.hasOwn(newer, name));
        const missingDetails = Object.keys(older.details || {}).some(name => !Object.hasOwn(newer.details || {}, name));
        if (missingFields || missingDetails) {
          return { ...previous, firstSeq, event: { ...previous.event, activity: { ...older, ...newer,
            ...(missingDetails ? { details: { ...older.details, ...newer.details } } : {}) } } };
        }
      }
      return firstSeq === previous.firstSeq ? previous : { ...previous, firstSeq };
    }
    let latest = event;
    if (previous && event.type === 'activity' && previous.event.activity?.kind === event.activity?.kind) {
      latest = { ...event, activity: { ...previous.event.activity, ...event.activity,
        details: { ...previous.event.activity?.details, ...event.activity?.details } } };
    }
    return { key, sourceId, type: event.type === 'activity' ? 'activity' : 'message', firstSeq, lastSeq: event.seq, event: latest };
  }
  function buildRows(events, sourceId) {
    const rows = new Map();
    const seen = new Set();
    const ordered = Array.from(events).filter((event) => validEvent(event, sourceId)).sort((left, right) => left.seq - right.seq);
    for (const event of ordered) {
      if (seen.has(event.seq)) continue;
      seen.add(event.seq);
      const key = rowKey(event);
      rows.set(key, mergeRow(rows.get(key), event, sourceId));
    }
    return [...rows.values()].sort((left, right) => left.firstSeq - right.firstSeq);
  }
  function selectWindow(rows, { filter = 'all', startKey = null, pinned = false, limit = PAGE_SIZE, expandBy = 0 } = {}) {
    const matching = rows.filter((row) => filter === 'messages' ? row.type === 'message' : filter === 'activities' ? row.type === 'activity' : true);
    const size = Number.isSafeInteger(limit) && limit > 0 ? Math.min(PAGE_SIZE, limit) : PAGE_SIZE;
    const pinnedIndex = pinned && startKey ? matching.findIndex((row) => row.key === startKey) : -1;
    let start = pinnedIndex >= 0 ? pinnedIndex : Math.max(0, matching.length - size);
    if (Number.isSafeInteger(expandBy) && expandBy > 0) start = Math.max(0, start - expandBy);
    const end = Math.min(matching.length, start + size);
    return { rows: matching.slice(start, end), total: matching.length, earlierCount: start, laterCount: matching.length - end,
      startKey: matching[start]?.key || null,
      previousStartKey: start > 0 ? matching[Math.max(0, start - size)]?.key || null : null,
      nextStartKey: matching[end]?.key || null };
  }
  return Object.freeze({ PAGE_SIZE, rowKey, mergeRow, buildRows, selectWindow });
});
