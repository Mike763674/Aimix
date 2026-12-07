'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { readHistoryEvents, parseHistoryQuery, parseStreamCursor, MAX_HISTORY_PAGE_BYTES, HISTORY_RETENTION, appendHistory, resetHistory } = require('../bridge/history-pagination.cjs');
const { createBridgeServer } = require('../bridge/server.cjs');
const { LabSession } = require('../bridge/lab-session.cjs');
const { ReadOnlySession } = require('../bridge/read-only-session.cjs');
const { PalReadOnlySession } = require('../bridge/pal-read-only-session.cjs');
const { PalControlSession } = require('../bridge/pal-control-session.cjs');
const { ClaudeDirectControlSession } = require('../bridge/claude-direct-control-session.cjs');
const { ClaudePendingSession } = require('../bridge/claude-pending-session.cjs');
const { CodexDesktopSession } = require('../bridge/codex-desktop-manager.cjs');

const message = (seq, text = 'synthetic ' + seq) => Object.freeze({ seq, sourceId: 'lab-claude', role: 'assistant', type: 'message', text });
const url = query => new URL('http://localhost/events' + query);

test('legacy history and SSE signatures remain unpaged; explicit paging validates every parameter', () => {
  assert.deepEqual(parseHistoryQuery(url('')), { after: 0, paging: undefined });
  assert.deepEqual(parseHistoryQuery(url('?after=12')), { after: 12, paging: undefined });
  assert.deepEqual(parseHistoryQuery(url('?limit=200')), { after: 0, paging: { limit: 200, latest: true } });
  assert.deepEqual(parseHistoryQuery(url('?after=12&limit=200')), { after: 12, paging: { limit: 200, latest: false } });
  assert.deepEqual(parseHistoryQuery(url('?before=25')), { after: 0, paging: { limit: 200, before: 25 } });
  assert.equal(parseStreamCursor(url('?after=9')), 9);
  for (const query of ['?after=', '?after=-1', '?before=-1', '?limit=0', '?limit=501', '?limit=1.2', '?limit=1&limit=2', '?after=0&before=20&limit=10', '?after=1&after=2', '?file=secret', '?before=9007199254740992']) {
    assert.throws(() => parseHistoryQuery(url(query)), error => /^INVALID_/.test(error.code), query);
  }
  for (const query of ['?limit=20', '?before=10', '?after=0&limit=1']) assert.throws(() => parseStreamCursor(url(query)), { code: 'INVALID_QUERY' });
  const history = [message(1), message(3), message(5)];
  assert.deepEqual(readHistoryEvents(history, 1), { events: [history[1], history[2]] });
  assert.throws(() => readHistoryEvents(history, 0, { limit: 501 }), { code: 'INVALID_HISTORY_PAGE' });
});

test('latest/backward/forward pages cover sparse histories without gaps or duplicate boundaries', () => {
  const history = Array.from({ length: 5000 }, (_, index) => message((index + 1) * 3));
  const latest = readHistoryEvents(history, 0, { limit: 200, latest: true });
  assert.equal(latest.events.length, 200);
  assert.equal(latest.events[0].seq, 14403);
  assert.equal(latest.page.nextAfter, 15000);
  assert.equal(latest.page.nextBefore, 14403);
  assert.equal(latest.page.earlierCount, 4800);
  assert.equal(latest.page.laterCount, 0);
  const allBackward = [...latest.events];
  let cursor = latest.page.nextBefore;
  while (cursor !== null) {
    const current = readHistoryEvents(history, 0, { limit: 200, before: cursor });
    assert.ok(current.events.every(event => event.seq < cursor));
    allBackward.unshift(...current.events);
    cursor = current.page.nextBefore;
  }
  assert.deepEqual(allBackward.map(event => event.seq), history.map(event => event.seq));
  const allForward = []; cursor = 0;
  for (;;) {
    const current = readHistoryEvents(history, cursor, { limit: 137 });
    allForward.push(...current.events);
    assert.ok(current.page.nextAfter > cursor);
    cursor = current.page.nextAfter;
    if (!current.page.hasMore) break;
  }
  assert.deepEqual(allForward, history);
  const empty = readHistoryEvents(history, 15000, { limit: 200 });
  assert.equal(empty.page.nextAfter, 15000);
  assert.equal(empty.page.hasMore, false);
  assert.equal(empty.events.length, 0);
  assert.equal(readHistoryEvents([], 0, { limit: 200, latest: true }).page.nextBefore, null);
  assert.equal(readHistoryEvents(history, 0, { limit: 200, before: 0 }).events.length, 0);
});

test('large messages enforce a page byte budget without dropping or truncating a source event', () => {
  const history = Array.from({ length: 10 }, (_, index) => message(index + 1, '字'.repeat(150000)));
  const forward = readHistoryEvents(history, 0, { limit: 10 });
  assert.ok(Buffer.byteLength(JSON.stringify(forward.events)) <= MAX_HISTORY_PAGE_BYTES);
  assert.equal(forward.page.bytesLimited, true);
  assert.equal(forward.page.hasMore, true);
  const backward = readHistoryEvents(history, 0, { limit: 10, latest: true });
  assert.equal(backward.events.at(-1).seq, 10);
  assert.equal(backward.events.length, forward.events.length);
  const huge = message(20, 'x'.repeat(MAX_HISTORY_PAGE_BYTES + 10));
  const one = readHistoryEvents([huge, message(21)], 0, { limit: 2 });
  assert.equal(one.events.length, 1);
  assert.equal(one.events[0], huge);
  assert.equal(one.page.nextAfter, 20);
  assert.equal(one.page.hasMore, true);
});

test('a live session keeps a bounded newest tail, counts what it dropped and keeps the first user prompt aside', () => {
  assert.deepEqual(HISTORY_RETENTION, { maxEvents: 20000, maxBytes: 16 * 1024 * 1024 });
  const user = (seq, text) => Object.freeze({ seq, sourceId: 'lab-claude', role: 'user', type: 'message', text });
  const owner = {}; resetHistory(owner);
  const retention = { maxEvents: 8, maxBytes: 1024 * 1024 };
  appendHistory(owner, message(1), retention);
  appendHistory(owner, user(2, '最初的任务：整理发布清单'), retention);
  for (let seq = 3; seq <= 30; seq++) appendHistory(owner, seq % 5 === 0 ? user(seq, '追问 ' + seq) : message(seq), retention);
  assert.ok(owner.history.length >= 6 && owner.history.length <= 8, String(owner.history.length));
  assert.equal(owner.history.at(-1).seq, 30, 'the newest event is always kept');
  assert.deepEqual(owner.history.map(event => event.seq), Array.from({ length: owner.history.length }, (_, index) => 31 - owner.history.length + index));
  assert.equal(owner.historyDropped.events, 30 - owner.history.length);
  assert.equal(owner.historyDropped.throughSeq, owner.history[0].seq - 1);
  assert.equal(owner.historyDropped.firstUserPrompt.seq, 2, 'the original task is kept aside, not a later prompt');
  assert.equal(owner.historyBytes, owner.history.reduce((sum, event) => sum + Buffer.byteLength(JSON.stringify(event)), 0));
  // Only a page that reaches the oldest retained event reports the drop, and
  // never repeats the kept prompt.
  const atStart = readHistoryEvents(owner.history, 0, { limit: 500, latest: true }, owner.historyDropped);
  assert.deepEqual(atStart.page.dropped, { events: owner.historyDropped.events, throughSeq: owner.historyDropped.throughSeq });
  assert.equal(atStart.page.earlierCount, 0); assert.equal(atStart.page.hasMore, false);
  const before = readHistoryEvents(owner.history, 0, { limit: 2, before: owner.history[2].seq }, owner.historyDropped);
  assert.deepEqual(before.page.dropped, atStart.page.dropped);
  const newest = readHistoryEvents(owner.history, 0, { limit: 2, latest: true }, owner.historyDropped);
  assert.equal(newest.page.dropped, undefined); assert.equal(newest.page.hasMore, true);
  assert.equal(readHistoryEvents(owner.history, 0, { limit: 500, latest: true }).page.dropped, undefined, 'nothing dropped, nothing reported');
  // A cursor inside the dropped part is never resumed as a delta.
  const recovered = readHistoryEvents(owner.history, 5, { recover: true }, owner.historyDropped);
  assert.equal(recovered.recovery.mode, 'snapshot'); assert.equal(recovered.recovery.reason, 'cursor_missing');
  assert.deepEqual(recovered.page.dropped, atStart.page.dropped);
  // The byte budget applies too; one oversized event is still kept, alone.
  const bytes = {}; resetHistory(bytes);
  const small = { maxEvents: 1000, maxBytes: 4096 };
  for (let seq = 1; seq <= 40; seq++) appendHistory(bytes, message(seq, 'x'.repeat(300)), small);
  assert.ok(bytes.historyBytes <= 4096 && bytes.history.at(-1).seq === 40);
  appendHistory(bytes, message(41, 'y'.repeat(10000)), small);
  assert.deepEqual(bytes.history.map(event => event.seq), [41]);
  assert.equal(bytes.historyDropped.events, 40); assert.equal(bytes.historyDropped.firstUserPrompt, null);
  resetHistory(bytes);
  assert.deepEqual([bytes.history, bytes.historyBytes, bytes.historyDropped], [[], 0, null]);
});

test('every session reader reports its dropped history on the page that reaches its oldest retained event', () => {
  const history = Array.from({ length: 30 }, (_, index) => message(index + 101));
  const info = { status: 'read-only', executionStatus: 'idle', sourceStatus: 'ready', capabilities: { read: true, write: false }, control: { state: 'unknown' } };
  const historyDropped = Object.freeze({ events: 100, throughSeq: 100, firstUserPrompt: null });
  for (const Type of [LabSession, ReadOnlySession, PalReadOnlySession, PalControlSession, ClaudeDirectControlSession, ClaudePendingSession, CodexDesktopSession]) {
    const session = Object.assign(Object.create(Type.prototype), { history, historyDropped, cursor: 130, status: 'read-only', executionStatus: 'idle', errorCode: null, threadId: 'synthetic-thread', info: () => info });
    assert.deepEqual(session.readEvents(0, { limit: 50, latest: true }).page.dropped, { events: 100, throughSeq: 100 }, Type.name);
    assert.equal(session.readEvents(0, { limit: 10, latest: true }).page.dropped, undefined, Type.name);
  }
});

test('all real and fixture session readers preserve control metadata and global cursor while returning a bounded page', () => {
  const history = Array.from({ length: 1000 }, (_, index) => message(index + 1));
  const info = { status: 'read-only', executionStatus: 'idle', sourceStatus: 'ready', capabilities: { read: true, write: false }, control: { state: 'unknown', pending: { requestId: 'fixture-unknown' } } };
  for (const Type of [LabSession, ReadOnlySession, PalReadOnlySession, PalControlSession, ClaudeDirectControlSession, ClaudePendingSession, CodexDesktopSession]) {
    const session = Object.assign(Object.create(Type.prototype), { history, cursor: 1000, status: 'read-only', executionStatus: 'idle', errorCode: null, threadId: 'synthetic-thread', info: () => info });
    const page = session.readEvents(0, { limit: 20 });
    assert.equal(page.events.length, 20, Type.name);
    assert.equal(page.cursor, 1000, 'cursor remains the global high-water mark');
    assert.equal(page.page.nextAfter, 20, 'the continuation cursor remains the last delivered event');
    assert.equal(page.page.hasMore, true);
    assert.equal(session.readEvents(990).events.length, 10, Type.name + ' legacy path');
    if ([PalControlSession, ClaudeDirectControlSession, ClaudePendingSession, CodexDesktopSession].includes(Type)) assert.equal(page.control, info.control);
  }
  assert.equal(history.length, 1000);
});

test('HTTP pagination is explicit and preserves legacy GET/SSE behavior without invoking controls', async t => {
  const temporaryRoot = path.resolve(__dirname, '.tmp');
  await fs.mkdir(temporaryRoot, { recursive: true });
  const project = await fs.mkdtemp(path.join(temporaryRoot, 'history-pagination-'));
  const app = createBridgeServer({ projectRoot: project, directory: path.join(project, '.aimix-lab', 'fixture') });
  const history = Array.from({ length: 2500 }, (_, index) => message(index + 1));
  const fixture = Object.assign(new EventEmitter(), { id: 'lab-claude', history, cursor: 2500,
    info: () => ({ id: 'lab-claude', kind: 'fixture', status: 'ready' }),
    readEvents: (after, paging) => ({ ...readHistoryEvents(history, after, paging), cursor: 2500, status: 'ready' }),
    connect: async () => {}, pump: async () => {}, close: async () => {},
    send: () => assert.fail('read-only pagination must not invoke send'), stop: () => assert.fail('read-only pagination must not invoke stop') });
  app.sessions.clear(); app.sessions.set(fixture.id, fixture);
  const origin = await app.listen(0);
  assert.notEqual(app.server.address().port, 43180);
  const methods = []; app.server.on('request', request => methods.push(request.method));
  t.after(async () => {
    await app.close();
    const resolved = await fs.realpath(project), anchor = await fs.realpath(temporaryRoot);
    assert.ok(resolved.startsWith(anchor + path.sep) && path.basename(resolved).startsWith('history-pagination-'));
    await fs.rm(resolved, { recursive: true, force: true });
  });
  const read = async route => { const response = await fetch(origin + '/api/profiles/lab-claude/' + route); return { status: response.status, body: await response.json() }; };
  assert.equal((await read('events')).body.events.length, 2500);
  const latest = (await read('events?limit=200')).body;
  assert.equal(latest.events.length, 200); assert.equal(latest.events[0].seq, 2301); assert.equal(latest.cursor, 2500);
  const forward = (await read('events?after=0&limit=200')).body;
  assert.equal(forward.events.at(-1).seq, 200); assert.equal(forward.cursor, 2500); assert.equal(forward.page.nextAfter, 200);
  const older = (await read('events?before=2301&limit=200')).body;
  assert.equal(older.events[0].seq, 2101); assert.equal(older.events.at(-1).seq, 2300);
  for (const query of ['events?after=0&before=2&limit=1', 'events?limit=0', 'events?limit=501', 'stream?limit=20', 'stream?before=20']) assert.equal((await read(query)).status, 400);
  const abort = new AbortController();
  const stream = await fetch(origin + '/api/profiles/lab-claude/stream?after=2499', { signal: abort.signal });
  assert.equal(stream.status, 200);
  const reader = stream.body.getReader();
  const chunk = await reader.read();
  const text = new TextDecoder().decode(chunk.value);
  assert.match(text, /id: 2500/); assert.doesNotMatch(text, /id: 2499/);
  await reader.cancel(); abort.abort();
  assert.ok(methods.every(method => method === 'GET'));
});
