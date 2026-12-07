'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { readHistoryEvents, parseHistoryQuery, parseStreamCursor } = require('../bridge/history-pagination.cjs');
const { createBridgeServer } = require('../bridge/server.cjs');
const { routeFor } = require('../gateway/server.cjs');
const { LabSession } = require('../bridge/lab-session.cjs');
const { ReadOnlySession } = require('../bridge/read-only-session.cjs');
const { PalReadOnlySession } = require('../bridge/pal-read-only-session.cjs');
const { PalControlSession } = require('../bridge/pal-control-session.cjs');
const { ClaudeDirectControlSession } = require('../bridge/claude-direct-control-session.cjs');
const { ClaudePendingSession } = require('../bridge/claude-pending-session.cjs');
const { ClaudeDesktopSession } = require('../bridge/claude-desktop.cjs');
const { CodexDesktopSession } = require('../bridge/codex-desktop-manager.cjs');

const CAPABILITY = { version: 1, maxDeltaEvents: 128, maxSnapshotEvents: 128, maxBytes: 1024 * 1024 };
const event = (seq, text = 'synthetic ' + seq) => Object.freeze({ seq, sourceId: 'lab-claude', role: 'assistant', type: 'message', text });
const historyOf = count => Object.freeze(Array.from({ length: count }, (_, index) => event(index + 1)));
const recover = (history, after) => readHistoryEvents(history, after, { recover: true });
const url = query => new URL('http://localhost/api/profiles/lab-claude/events' + query);

test('recovery is explicit, requires one safe cursor and cannot alter legacy pagination or SSE queries', () => {
  assert.deepEqual(parseHistoryQuery(url('?after=12&recover=1')), { after: 12, paging: { recover: true } });
  assert.deepEqual(parseHistoryQuery(url('?recover=1&after=0')), { after: 0, paging: { recover: true } });
  for (const query of ['?recover=1', '?recover=0&after=1', '?recover=01&after=1', '?recover=2&after=1',
    '?recover=1&recover=1&after=1', '?recover=1&after=1&limit=128', '?recover=1&after=1&before=2',
    '?recover=1&after=-1', '?recover=1&after=1&after=2', '?recover=1&after=9007199254740992']) {
    assert.throws(() => parseHistoryQuery(url(query)), error => /^INVALID_/.test(error.code), query);
  }
  assert.throws(() => parseStreamCursor(url('?after=1&recover=1')), { code: 'INVALID_QUERY' });
  for (const paging of [{ recover: false }, { recover: true, limit: 128 }, { recover: true, latest: true }]) {
    assert.throws(() => readHistoryEvents([], 0, paging), { code: 'INVALID_HISTORY_PAGE' });
  }
  const history = historyOf(300);
  assert.equal(readHistoryEvents(history, 0).events.length, 300);
  assert.equal(readHistoryEvents(history, 0, { limit: 200, latest: true }).events.length, 200);
  assert.equal(readHistoryEvents(history, 0).recovery, undefined);
});

test('one small delta covers the retained head, including exactly 128 events and an empty up-to-date delta', () => {
  const history = historyOf(500);
  for (const after of [372, 499, 500]) {
    const result = recover(history, after);
    assert.deepEqual(result.events, history.slice(after));
    assert.deepEqual(result.recovery, { version: 1, mode: 'delta', reason: 'delta', after, head: 500 });
    assert.equal(result.page.direction, 'after');
    assert.equal(result.page.limit, 128);
    assert.equal(result.page.laterCount, 0);
    assert.equal(result.page.hasMore, false);
    assert.equal(result.page.nextAfter, 500);
  }
  const empty = recover([], 0);
  assert.deepEqual(empty.events, []);
  assert.deepEqual(empty.recovery, { version: 1, mode: 'delta', reason: 'delta', after: 0, head: 0 });
  const end = Number.MAX_SAFE_INTEGER;
  const final = recover([event(end - 2), event(end - 1), event(end)], end - 2);
  assert.equal(final.recovery.mode, 'delta');
  assert.equal(final.recovery.head, end);
});

test('129 or more missed events produce one latest snapshot with a backward cursor and no skipped live tail', () => {
  const history = historyOf(4000);
  for (const after of [0, 3871]) {
    const result = recover(history, after);
    assert.deepEqual(result.events, history.slice(-128));
    assert.deepEqual(result.recovery, { version: 1, mode: 'snapshot', reason: 'event_limit', after, head: 4000 });
    assert.equal(result.page.direction, 'latest');
    assert.equal(result.page.nextAfter, 4000);
    assert.equal(result.page.laterCount, 0);
    assert.equal(result.page.nextBefore, 3873);
    assert.equal(result.page.earlierCount, 3872);
    const older = readHistoryEvents(history, 0, { before: result.page.nextBefore, limit: 200 });
    assert.equal(older.events.at(-1).seq, 3872);
  }
  const appended = [...history, event(4001), event(4002)];
  assert.deepEqual(readHistoryEvents(appended, recover(history, 3871).recovery.head).events.map(row => row.seq), [4001, 4002]);
});

test('a large retained backlog is not traversed or copied before choosing the bounded snapshot', () => {
  let reads = 0;
  const history = new Proxy(historyOf(100000), { get(target, key, receiver) {
    if (/^\d+$/.test(String(key))) reads++;
    return Reflect.get(target, key, receiver);
  } });
  const result = recover(history, 0);
  assert.equal(result.events.length, 128);
  assert.equal(result.events.at(-1).seq, 100000);
  assert.equal(result.recovery.head, 100000);
  assert.ok(reads < 1024, 'selection must inspect a bounded tail plus cursor lookup, not all 100000 retained entries');
});

test('a byte-limited delta selects the newest bounded snapshot, preserving multibyte text and an oversized newest event', () => {
  const history = Object.freeze(Array.from({ length: 6 }, (_, index) => event(index + 1, '字'.repeat(150000))));
  const result = recover(history, 1);
  assert.equal(result.recovery.mode, 'snapshot');
  assert.equal(result.recovery.reason, 'byte_limit');
  assert.equal(result.recovery.head, 6);
  assert.equal(result.events.at(-1), history.at(-1));
  assert.ok(Buffer.byteLength(JSON.stringify(result.events), 'utf8') <= CAPABILITY.maxBytes);
  assert.equal(result.page.bytesLimited, true);
  const huge = event(7, 'x'.repeat(CAPABILITY.maxBytes + 10));
  const oversized = recover([...history, huge], 6);
  assert.deepEqual(oversized.events, [huge]);
  assert.equal(oversized.recovery.mode, 'snapshot');
  assert.equal(oversized.recovery.reason, 'byte_limit');
  assert.equal(oversized.recovery.head, 7);
  assert.equal(oversized.page.nextAfter, 7);
});

test('a cursor from another tail or a missing sequence cannot be accepted as a complete delta', () => {
  for (const [history, after, reason, head] of [
    [historyOf(3), 4, 'cursor_ahead', 3],
    [[], 3, 'cursor_ahead', 0],
    [[event(5), event(6)], 3, 'cursor_missing', 6],
    [[event(1), event(3)], 2, 'cursor_missing', 3],
    [[event(1), event(3)], 1, 'sequence_gap', 3],
    [[event(2), event(3)], 0, 'sequence_gap', 3],
  ]) {
    const result = recover(history, after);
    assert.deepEqual(result.recovery, { version: 1, mode: 'snapshot', reason, after, head });
    assert.deepEqual(result.events, history);
    assert.equal(result.page.nextAfter, head);
  }
  assert.deepEqual(recover([event(5), event(6)], 5).events, [event(6)], 'an older trimmed prefix does not invalidate a present cursor');
});

test('every session reader keeps identity/control/unknown metadata intact while opting into recovery', () => {
  const history = historyOf(600);
  const info = Object.freeze({ status: 'read-only', executionStatus: 'busy', sourceStatus: 'ready',
    capabilities: Object.freeze({ read: true, write: false, stop: false }),
    control: Object.freeze({ state: 'unknown', pending: Object.freeze({ requestId: 'fixture-unknown', action: 'send', state: 'unknown' }),
      lastAction: Object.freeze({ requestId: 'older-receipt', action: 'send', state: 'confirmed' }) }) });
  for (const Type of [LabSession, ReadOnlySession, PalReadOnlySession, PalControlSession,
    ClaudeDirectControlSession, ClaudePendingSession, ClaudeDesktopSession, CodexDesktopSession]) {
    const session = Object.assign(Object.create(Type.prototype), { history, cursor: 900,
      status: info.status, executionStatus: info.executionStatus, errorCode: 'SYNTHETIC_SOURCE_BLOCKED',
      connectionRecovery: { attempt: 2 }, threadId: 'synthetic-thread', info: () => info });
    const { events: oldEvents, ...metadata } = session.readEvents(0);
    for (const after of [599, 0]) {
      const { events, page, recovery, ...nextMetadata } = session.readEvents(after, { recover: true });
      assert.deepEqual(nextMetadata, metadata, Type.name);
      assert.equal(nextMetadata.cursor, 900, 'original global cursor is unchanged');
      assert.equal(recovery.head, 600, 'recovery cursor comes only from delivered history');
      assert.equal(page.nextAfter, 600);
      assert.equal(events.at(-1), history.at(-1));
      assert.equal(session.history, history);
    }
  }
});

test('gateway accepts recovery only on already allowed GET history routes without enlarging protected controls', () => {
  for (const id of ['lab-claude', 'codex-11111111-1111-4111-8111-111111111111',
    'claude-xx', 'claude-xx--' + '1'.repeat(24)]) {
    const target = new URL('https://localhost/api/profiles/' + id + '/events?after=10&recover=1');
    assert.equal(routeFor('GET', target).stream, false, id);
  }
  for (const id of ['pal-cli-lab', 'pal-cli-lab--' + '1'.repeat(24), 'claude-spare', 'claude-spare--' + '1'.repeat(24), 'claude-desktop', 'claude-desktop--' + '2'.repeat(24), 'claude-moss', 'claude-moss--' + '3'.repeat(24)]) {
    assert.throws(() => routeFor('GET', new URL('https://localhost/api/profiles/' + id + '/events?after=10&recover=1')), { code: 'PROTECTED_PROFILE', status: 403 }, id);
  }
  for (const query of ['?recover=1', '?recover=0&after=1', '?recover=01&after=1', '?recover=1&after=1&limit=2',
    '?recover=1&after=1&before=2', '?recover=1&recover=1&after=1', '?recover=1&after=9007199254740992']) {
    assert.throws(() => routeFor('GET', url(query)), { code: 'INVALID_QUERY' }, query);
  }
  assert.throws(() => routeFor('GET', new URL('https://localhost/api/profiles/lab-claude/stream?after=1&recover=1')), { code: 'INVALID_QUERY' });
  assert.throws(() => routeFor('POST', url('?after=1&recover=1')), { code: 'METHOD_NOT_ALLOWED' });
  assert.throws(() => routeFor('POST', new URL('https://localhost/api/profiles/lab-claude/messages?after=1&recover=1')), { code: 'INVALID_QUERY' });
  assert.throws(() => routeFor('GET', new URL('https://localhost/api/profiles/unknown/events?after=1&recover=1')), { code: 'PROTECTED_PROFILE' });
});

test('HTTP recovery advertises the contract, pumps once, and hands new arrivals to unchanged SSE without control calls', async t => {
  const anchor = path.resolve(__dirname, '.tmp');
  await fs.mkdir(anchor, { recursive: true });
  const projectRoot = await fs.mkdtemp(path.join(anchor, 'history-recovery-'));
  const app = createBridgeServer({ projectRoot, directory: path.join(projectRoot, '.aimix-lab', 'fixture') });
  const history = [...historyOf(1000)];
  let pumps = 0;
  const fixture = Object.assign(new EventEmitter(), { id: 'lab-claude', history, cursor: 1000, status: 'ready',
    info: () => ({ id: 'lab-claude', kind: 'fixture', status: 'ready', conversationId: 'synthetic-conversation' }),
    readEvents: LabSession.prototype.readEvents,
    pump: async () => { pumps++; if (pumps === 1) { history.push(event(1001)); fixture.cursor = 1001; } },
    connect: async () => {}, close: async () => {}, send: () => assert.fail('history cannot send'), stop: () => assert.fail('history cannot stop') });
  app.sessions.clear(); app.sessions.set(fixture.id, fixture);
  t.after(async () => {
    await app.close();
    const resolved = await fs.realpath(projectRoot), root = await fs.realpath(anchor);
    assert.ok(resolved.startsWith(root + path.sep) && path.basename(resolved).startsWith('history-recovery-'));
    await fs.rm(resolved, { recursive: true, force: true });
  });
  const origin = await app.listen(0);
  assert.notEqual(app.server.address().port, 43180);
  const bootstrap = await fetch(origin + '/api/bootstrap').then(response => response.json());
  assert.deepEqual(bootstrap.historyRecovery, CAPABILITY);
  const target = origin + '/api/profiles/lab-claude/';
  const response = await fetch(target + 'events?after=990&recover=1');
  assert.equal(response.status, 200);
  const delta = await response.json();
  assert.equal(pumps, 1);
  assert.equal(delta.instanceId, bootstrap.instanceId);
  assert.equal(delta.conversationId, 'synthetic-conversation');
  assert.deepEqual(delta.events.map(row => row.seq), Array.from({ length: 11 }, (_, index) => 991 + index));
  assert.equal(delta.recovery.head, 1001);
  const snapshot = await fetch(target + 'events?after=0&recover=1').then(reply => reply.json());
  assert.equal(snapshot.events.length, 128);
  assert.equal(snapshot.events.at(-1).seq, 1001);
  assert.equal(snapshot.recovery.mode, 'snapshot');
  const beforeInvalid = pumps;
  for (const suffix of ['events?recover=1', 'events?after=1&recover=1&limit=128', 'stream?after=1&recover=1']) {
    assert.equal((await fetch(target + suffix)).status, 400);
  }
  assert.equal(pumps, beforeInvalid, 'invalid requests never touch source polling');
  history.push(event(1002)); fixture.cursor = 1002;
  const abort = new AbortController();
  const stream = await fetch(target + 'stream?after=' + snapshot.recovery.head, { signal: abort.signal });
  assert.equal(stream.status, 200);
  const reader = stream.body.getReader();
  const chunk = new TextDecoder().decode((await reader.read()).value);
  assert.match(chunk, /id: 1002/);
  assert.doesNotMatch(chunk, /id: 1001/);
  await reader.cancel(); abort.abort();
});
