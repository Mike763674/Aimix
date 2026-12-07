'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { readCodexDesktopHistory } = require('../bridge/codex-desktop-history.cjs');
const target = '02a10001-0000-4000-8000-000000000001';
const other = '02a10001-0000-4000-8000-000000000002';
const firstTurn = '02a10001-0000-4000-8000-000000000003';
const lastTurn = '02a10001-0000-4000-8000-000000000004';
const user = (id, text) => ({ type: 'userMessage', id, content: [{ type: 'text', text }] });
const assistant = (id, text, phase = 'final_answer') => ({ type: 'agentMessage', id, text, phase });
const page = (turns, nextCursor = null) => ({
  schemaVersion: 1, thread: { kind: 'codex', id: target, hostId: 'local', title: 'Private title', preview: 'Private preview' },
  page: { order: 'newest_first', hasMore: !!nextCursor, nextCursor }, turns,
});
const read = (response, id = target) => readCodexDesktopHistory({ readThread: async () => response }, id);

test('official desktop pages become ordered public messages with stable IDs and no inferred message time', async () => {
  const recent = { id: lastTurn, startedAt: 1770000000, items: [user('u2', '第二问'), assistant('msg_c', '进度', 'commentary'), assistant('msg_d', '第二答')] };
  const older = { id: firstTurn, items: [user('u1', '<environment_context>private path</environment_context>\n## My request:\n第一问'), assistant('msg_a', '第一答')] };
  const calls = [];
  const client = { readThread: async args => {
    calls.push(args); assert.equal(args.hostId, 'local'); assert.equal(args.threadId, target);
    assert.equal(args.includeTurns, true); assert.equal(args.includeOutputs, false);
    assert.ok(args.maxOutputCharsPerItem > 0 && args.turnLimit > 0);
    return args.cursor ? page([recent, older]) : page([recent], 'older');
  } };
  const result = await readCodexDesktopHistory(client, target);
  assert.equal(result.truncated, false);
  assert.deepEqual(result.events.map(event => [event.seq, event.role, event.text]), [
    [1, 'user', '第一问'], [2, 'assistant', '第一答'], [3, 'user', '第二问'], [4, 'assistant', '进度'], [5, 'assistant', '第二答'],
  ]);
  for (const event of result.events) {
    assert.equal(event.timestamp, null); assert.equal(event.type, 'message'); assert.equal(event.threadId, target);
    assert.equal(event.sourceId, 'codex-' + target); assert.match(event.id, /^dt_[a-f0-9]{32}$/);
  }
  assert.equal(new Set(result.events.map(event => event.id)).size, 5);
  assert.equal(calls.length, 2);
  assert.deepEqual((await readCodexDesktopHistory(client, target)).events, result.events);
});

test('reasoning, tools, async tool cards, foreign messages and unrelated content parts do not reach the output', async () => {
  const hidden = 'PRIVATE-CANARY';
  const content = { type: 'userMessage', id: 'user', content: [
    { type: 'image', text: hidden, url: hidden }, { type: 'text', text: 'Hello' }, { type: 'toolResult', text: hidden },
  ] };
  const items = [content, { type: 'reasoning', id: 'r', text: hidden, summary: [hidden] },
    { type: 'mcpToolCall', argumentsPreview: { text: hidden }, result: hidden },
    { type: 'commandExecution', command: hidden }, assistant('call_async', hidden, 'commentary'),
    assistant('r1', hidden, 'analysis'), assistant('r2', hidden, 'unknown'),
    { ...assistant('r3', hidden), channel: 'analysis' }, { ...user('r4', hidden), phase: 'analysis' },
    { ...assistant('r5', hidden), senderThreadId: other }, { ...user('r6', hidden), hostId: 'remote' },
    user('r7', '<subagent_notification>' + hidden + '</subagent_notification>'),
    { type: 'subAgentActivity', agentThreadId: other, text: hidden }, assistant('final', 'OK')];
  const result = await read(page([{ id: lastTurn, items }]));
  assert.deepEqual(result.events.map(event => event.text), ['Hello', 'OK']);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE-CANARY|Private title|Private preview/);
  assert.deepEqual(await read(page([{ id: firstTurn, items: [items[1]] }])), { events: [], truncated: false, noPublicText: true });
  assert.deepEqual(await read(page([])), { events: [], truncated: false });
});

test('any foreign thread or host discards the whole snapshot, including otherwise valid prior pages', async () => {
  const good = page([{ id: firstTurn, items: [user('first', 'original')] }], 'second');
  for (const bad of [{ ...good, thread: { ...good.thread, hostId: 'elsewhere' } },
    { ...good, thread: { ...good.thread, id: other } }, { ...good, thread: { ...good.thread, kind: 'terminal' } },
    page([{ id: lastTurn, threadId: other, items: [] }])]) {
    await assert.rejects(readCodexDesktopHistory({ readThread: async args => args.cursor ? bad : good }, target), { code: 'CODEX_DESKTOP_HISTORY_IDENTITY' });
  }
  await assert.rejects(read({}, 'no-id'), { code: 'CODEX_DESKTOP_HISTORY_IDENTITY' });
  for (const bad of [{ ...good, schemaVersion: 3 }, { thread: good.thread }, page([{ id: lastTurn }]),
    { ...good, page: { order: 'oldest_first', hasMore: false } }]) {
    await assert.rejects(read(bad), { code: 'CODEX_DESKTOP_HISTORY_UNAVAILABLE' });
  }
});

test('pagination and response limits keep an honest bounded snapshot and never retry a write', async () => {
  let count = 0;
  const messages = [{ id: lastTurn, items: [assistant('answer', 'Visible')] }];
  const client = { readThread: async args => {
    count++;
    if (count === 1) throw Object.assign(new Error(), { code: 'RESPONSE_TOO_LARGE' });
    assert.equal(args.turnLimit, 1); assert.equal(args.includeOutputs, false);
    return page(messages, 'repeated');
  } };
  const result = await readCodexDesktopHistory(client, target);
  assert.equal(count, 3); assert.equal(result.truncated, true); assert.equal(result.events.length, 1);
  const long = await read(page([{ id: firstTurn, items: [user('large', 'x'.repeat(270000))] }]));
  assert.equal(long.truncated, true); assert.equal(long.events[0].text.length, 262144);
  const interrupted = await readCodexDesktopHistory({ readThread: async args => {
    if (args.cursor) throw new Error('network error'); return page(messages, 'next');
  } }, target);
  assert.equal(interrupted.truncated, true); assert.equal(interrupted.events.length, 1);
});
