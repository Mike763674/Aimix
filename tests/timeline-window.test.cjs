'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { rowKey, mergeRow, buildRows, selectWindow } = require('../src/timeline-window.js');
const message = (seq, sourceId = 'codex-local') => ({ seq, sourceId, role: 'assistant', text: '记录 ' + seq });
const activity = (seq, id, status, extra = {}) => ({ seq, sourceId: 'codex-local', role: 'system', type: 'activity', text: status, activity: { id, kind: 'tool', status, ...extra } });

test('5000 source events remain intact while the initial display is bounded to 200 merged rows', () => {
  const events = new Map(Array.from({ length: 5000 }, (_, index) => [index + 1, message(index + 1)]));
  const rows = buildRows(events.values(), 'codex-local');
  const view = selectWindow(rows);
  assert.equal(events.size, 5000);
  assert.equal(rows.length, 5000);
  assert.equal(view.rows.length, 200);
  assert.equal(view.rows[0].event.seq, 4801);
  assert.equal(view.earlierCount, 4800);
  const more = selectWindow(rows, { startKey: view.startKey, pinned: true, expandBy: 200 });
  assert.equal(more.rows.length, 200);
  assert.equal(more.rows[0].event.seq, 4601);
  assert.equal(more.laterCount, 200);
  assert.equal(more.nextStartKey, 'message:4801');
});

test('activities retain their first position and newest state even when old events arrive later', () => {
  const started = Object.freeze(activity(1, 'old-tool', 'started', { details: Object.freeze({ tool: 'read_file' }) }));
  const completed = Object.freeze(activity(5001, 'old-tool', 'completed'));
  const source = [completed, ...Array.from({ length: 5000 }, (_, index) => message(index + 2)), started];
  // Give the completion a unique sequence relative to messages.
  source[0] = { ...completed, seq: 6000 };
  const rows = buildRows(source, 'codex-local');
  assert.equal(rows[0].key, 'activity:old-tool');
  assert.equal(rows[0].firstSeq, 1);
  assert.equal(rows[0].lastSeq, 6000);
  assert.equal(rows[0].event.activity.status, 'completed');
  assert.equal(rows[0].event.activity.details.tool, 'read_file');
  assert.equal(selectWindow(rows).rows.some((row) => row.key === 'activity:old-tool'), false);
  const late = mergeRow(rows[0], activity(2, 'old-tool', 'started'), 'codex-local');
  assert.equal(late.event.activity.status, 'completed');
  assert.equal(late.lastSeq, 6000);
  assert.equal(started.activity.status, 'started');
});

test('filters match rows before slicing the window rather than filtering an already-small tail', () => {
  const source = [...Array.from({ length: 1000 }, (_, index) => message(index + 1)),
    ...Array.from({ length: 4000 }, (_, index) => activity(index + 1001, 'tool-' + index, 'completed'))];
  const rows = buildRows(source, 'codex-local');
  assert.equal(selectWindow(rows).rows.every((row) => row.type === 'activity'), true);
  const messages = selectWindow(rows, { filter: 'messages' });
  assert.equal(messages.rows.length, 200);
  assert.equal(messages.rows[0].event.seq, 801);
  assert.equal(messages.total, 1000);
  assert.equal(selectWindow(rows, { filter: 'activities' }).rows.length, 200);
});

test('a pinned reading window keeps its first visible row as new messages arrive; latest can reclaim DOM', () => {
  const rows = buildRows(Array.from({ length: 5000 }, (_, index) => message(index + 1)), 'codex-local');
  const initial = selectWindow(rows);
  const grown = [...rows, ...buildRows(Array.from({ length: 300 }, (_, index) => message(index + 5001)), 'codex-local')];
  const reading = selectWindow(grown, { pinned: true, startKey: initial.startKey });
  assert.equal(reading.rows.length, 200);
  assert.equal(reading.laterCount, 300);
  assert.equal(reading.startKey, initial.startKey);
  const latest = selectWindow(grown);
  assert.equal(latest.rows.length, 200);
  assert.equal(latest.rows[0].event.seq, 5101);
});

test('profile identity, sequence deduplication and fallback activity IDs cannot cross-contaminate rows', () => {
  const valid = activity(1, 'shared-id', 'started');
  const wrong = { ...activity(99, 'shared-id', 'completed'), sourceId: 'claude-moss' };
  const rows = buildRows([valid, wrong, message(2), message(2), { ...activity(3, '', 'running') }], 'codex-local');
  assert.equal(rows.length, 3);
  assert.equal(rows[0].event.activity.status, 'started');
  assert.equal(mergeRow(rows[0], wrong, 'codex-local'), rows[0]);
  assert.equal(rowKey(rows[2].event), 'event:3');
  assert.equal(selectWindow(rows, { pinned: true, startKey: 'missing-profile-row' }).rows.length, 3);
});

test('backward activity pages restore missing details without overwriting the newest completion', () => {
  const complete = mergeRow(null, activity(9000, 'page-tool', 'completed', { details: { durationMs: 450, path: 'new-path' } }));
  const old = activity(12, 'page-tool', 'started', { details: { tool: 'read_file', path: 'old-path' } });
  const merged = mergeRow(complete, old);
  assert.equal(merged.firstSeq, 12);
  assert.equal(merged.lastSeq, 9000);
  assert.equal(merged.event.seq, 9000);
  assert.equal(merged.event.text, 'completed');
  assert.deepEqual(merged.event.activity.details, { tool: 'read_file', path: 'new-path', durationMs: 450 });
  assert.equal(merged.event.activity.status, 'completed');
  assert.equal(complete.event.activity.details.tool, undefined);
});

test('history paging and repeated incoming output never grow the rendered window beyond 200 rows', () => {
  const rows = buildRows(Array.from({ length: 10000 }, (_, index) => message(index + 1)), 'codex-local');
  let view = selectWindow(rows, { limit: 100000 });
  assert.equal(view.rows.length, 200);
  for (let page = 0; page < 20; page++) {
    view = selectWindow(rows, { pinned: true, startKey: view.startKey, expandBy: 200 });
    assert.equal(view.rows.length, 200);
  }
  assert.equal(view.rows[0].firstSeq, 5801);
  const next = selectWindow(rows, { pinned: true, startKey: view.nextStartKey });
  assert.equal(next.rows[0].firstSeq, 6001);
  assert.equal(next.rows.length, 200);
  assert.equal(next.previousStartKey, view.startKey);
  const grown = [...rows, ...buildRows(Array.from({ length: 2000 }, (_, index) => message(index + 10001)), 'codex-local')];
  const retained = selectWindow(grown, { pinned: true, startKey: view.startKey });
  assert.equal(retained.rows.length, 200);
  assert.equal(retained.startKey, view.startKey);
  assert.equal(retained.laterCount, 6000);
});
