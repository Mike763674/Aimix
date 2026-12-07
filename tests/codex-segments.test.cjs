'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createTranscriptReader } = require('../bridge/transcripts.cjs');

// Synthetic Codex rollouts in the current desktop format: a thread continues in
// rollout-<time>-<thread>_<segment>.jsonl, whose header names the base ordinal
// and byte offset it continues from. Nothing real is inspected.
const THREAD = '01a1ebe7-0000-7000-8000-000000000201';
const OTHER = '01a1e36d-0000-7000-8000-000000000202';
const SEGMENT_A = '01a1ec7f-0000-7000-8000-000000000203';
const SEGMENT_B = '01a1ed00-0000-7000-8000-000000000001';
const TURN = '01a1ec7a-0000-7000-8000-000000000204';
const line = value => JSON.stringify(value) + '\n';

async function fixture(t) {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'aimix-codex-segments-'));
  const root = path.join(temp, 'sessions'), work = path.join(temp, 'work');
  await fs.mkdir(path.join(root, '2026', '11', '18'), { recursive: true }); await fs.mkdir(work);
  t.after(async () => {
    const resolved = path.resolve(temp);
    const relative = path.relative(path.resolve(os.tmpdir()), resolved);
    assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative));
    assert.match(path.basename(resolved), /^aimix-codex-segments-/);
    await fs.rm(resolved, { recursive: true, force: true });
  });
  const day = path.join(root, '2026', '11', '18');
  const base = path.join(day, 'rollout-2026-11-18T07-46-29-' + THREAD + '.jsonl');
  const continuation = (segment, stamp = '10-32-48', thread = THREAD) => path.join(day, 'rollout-2026-11-18T' + stamp + '-' + thread + '_' + segment + '.jsonl');
  // Rows carry their own ordinal, written before the payload as Codex does.
  const row = (ordinal, type, payload, timestamp = '2026-11-18T02:00:00.000Z') => line({ timestamp, ordinal, type, payload });
  const meta = (ordinal, extra = {}, timestamp = '2026-11-17T23:46:30.000Z') =>
    row(ordinal, 'session_meta', { id: THREAD, session_id: THREAD, timestamp, cwd: work, history_mode: 'paginated', ...extra }, timestamp);
  const message = (ordinal, role, text) => row(ordinal, 'response_item', { type: 'message', role, content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }] });
  const started = (ordinal, turn = TURN) => row(ordinal, 'event_msg', { type: 'task_started', turn_id: turn });
  const done = (ordinal, turn = TURN, type = 'task_complete') => row(ordinal, 'event_msg', { type, turn_id: turn });
  const header = (ordinal, byteOffset, timestamp = '2026-11-18T02:32:48.613Z', thread = THREAD) =>
    meta(ordinal, { history_base: { thread_id: thread, end_ordinal_exclusive: ordinal, end_byte_offset: byteOffset } }, timestamp);
  const reader = (options = {}) => {
    const value = createTranscriptReader({ root, file: base, provider: 'codex', sourceId: 'codex-' + THREAD,
      expectedSession: { id: THREAD, cwd: work }, ...options });
    t.after(() => value.close());
    return value;
  };
  return { root, work, base, continuation, row, meta, message, started, done, header, reader };
}

async function drain(reader) {
  const events = []; let result, reset = false, rebased = false;
  do {
    result = await reader.readNew(); events.push(...result.events);
    reset ||= result.reset; rebased ||= result.rebased === true;
  } while (result.warnings.some(warning => warning.code === 'READ_LIMIT_REACHED'));
  return { events, reset, rebased, cursor: result.cursor, warnings: result.warnings };
}
const texts = events => events.filter(event => event.type === 'message').map(event => event.role + ':' + event.text);

test('a continuation replaces the superseded tail of the first file and both parts are read', async t => {
  const f = await fixture(t);
  const kept = f.meta(0) + f.started(1) + f.message(2, 'user', '第一问') + f.message(3, 'assistant', '第一答') + f.done(4);
  await fs.writeFile(f.base, kept + f.started(5, SEGMENT_A) + f.message(6, 'user', '原来的问题') + f.done(7, SEGMENT_A, 'turn_aborted'));
  await fs.writeFile(f.continuation(SEGMENT_A), f.header(5, Buffer.byteLength(kept)) + f.started(6, SEGMENT_B) +
    f.message(7, 'user', '编辑后的问题') + f.message(8, 'assistant', '新的回答') + f.done(9, SEGMENT_B));
  const plain = await drain(f.reader());
  assert.deepEqual(texts(plain.events), ['user:第一问', 'assistant:第一答', 'user:原来的问题']);
  const joined = f.reader({ continuations: async () => [f.continuation(SEGMENT_A)] });
  const result = await drain(joined);
  assert.deepEqual(texts(result.events), ['user:第一问', 'assistant:第一答', 'user:编辑后的问题', 'assistant:新的回答']);
  assert.equal(result.reset, false);
  assert.equal(joined.execution().status, 'idle');
  assert.equal(joined.completion().id, 'codex:' + SEGMENT_B);
  assert.equal(joined.workspaceSnapshot().valid, true);
  // Continuity evidence never points into a continuation: it describes the
  // selected file up to the base offset, and verifies against that file.
  const evidence = await joined.continuity();
  assert.equal(evidence.offset, Buffer.byteLength(kept));
  assert.equal(evidence.fileName, path.basename(f.base));
  const fresh = f.reader();
  assert.deepEqual(await fresh.verifyContinuity(evidence), { verified: true });
});

test('a continuation that appears after the old tail was read rebases the history once', async t => {
  const f = await fixture(t);
  const kept = f.meta(0) + f.message(1, 'user', '第一问') + f.message(2, 'assistant', '第一答');
  await fs.writeFile(f.base, kept + f.message(3, 'user', '原来的问题'));
  let listed = [];
  const reader = f.reader({ continuations: async () => listed });
  const first = await drain(reader);
  assert.deepEqual(texts(first.events), ['user:第一问', 'assistant:第一答', 'user:原来的问题']);
  const lastSeq = first.events.at(-1).seq;
  await fs.writeFile(f.continuation(SEGMENT_A), f.header(3, Buffer.byteLength(kept)) + f.message(4, 'user', '编辑后的问题'));
  listed = [f.continuation(SEGMENT_A)];
  const second = await drain(reader);
  assert.equal(second.reset, true); assert.equal(second.rebased, true);
  assert.deepEqual(texts(second.events), ['user:第一问', 'assistant:第一答', 'user:编辑后的问题']);
  assert(second.events.every(event => event.seq > lastSeq), 'sequence stays monotonic across a rebase');
  await fs.appendFile(f.continuation(SEGMENT_A), f.message(5, 'assistant', '新的回答'));
  const third = await drain(reader);
  assert.equal(third.reset, false);
  assert.deepEqual(texts(third.events), ['assistant:新的回答']);
});

test('a continuation found before its base offset was reached joins without a reset, across small reads', async t => {
  const f = await fixture(t);
  const kept = f.meta(0) + f.message(1, 'user', '第一问 中文😀') + f.message(2, 'assistant', '第一答 中文😀');
  await fs.writeFile(f.base, kept + f.message(3, 'user', '被替换'));
  await fs.writeFile(f.continuation(SEGMENT_A), f.header(3, Buffer.byteLength(kept)) + f.message(4, 'user', '编辑后 😀') + f.message(5, 'assistant', '回答 😀'));
  const reader = f.reader({ maxBytes: 7, continuations: async () => [f.continuation(SEGMENT_A)] });
  const result = await drain(reader);
  assert.equal(result.reset, false);
  assert.deepEqual(texts(result.events), ['user:第一问 中文😀', 'assistant:第一答 中文😀', 'user:编辑后 😀', 'assistant:回答 😀']);
  assert.deepEqual(result.warnings, []);
});

test('several continuations follow the base each one declares, including a later fork of an earlier point', async t => {
  const f = await fixture(t);
  const zero = f.meta(0) + f.message(1, 'user', 'a') + f.message(2, 'assistant', 'b');
  await fs.writeFile(f.base, zero + f.message(3, 'user', 'c-old'));
  const firstKept = f.header(3, Buffer.byteLength(zero), '2026-11-18T03:00:00.000Z') + f.message(4, 'user', 'c-new');
  await fs.writeFile(f.continuation(SEGMENT_A), firstKept + f.message(5, 'assistant', 'd-old'));
  // The second edit goes back before the first continuation began.
  const one = f.meta(0) + f.message(1, 'user', 'a');
  await fs.writeFile(f.continuation(SEGMENT_B, '11-00-00'), f.header(2, Buffer.byteLength(one), '2026-11-18T04:00:00.000Z') + f.message(3, 'assistant', 'b-new'));
  const reader = f.reader({ continuations: async () => [f.continuation(SEGMENT_B, '11-00-00'), f.continuation(SEGMENT_A)] });
  assert.deepEqual(texts((await drain(reader)).events), ['user:a', 'assistant:b-new']);
  // Without the second edit, the first continuation's own tail is kept.
  const earlier = f.reader({ continuations: async () => [f.continuation(SEGMENT_A)] });
  assert.deepEqual(texts((await drain(earlier)).events), ['user:a', 'assistant:b', 'user:c-new', 'assistant:d-old']);
});

test('an unfinished continuation header is ignored until it is complete', async t => {
  const f = await fixture(t);
  const kept = f.meta(0) + f.message(1, 'user', '第一问');
  await fs.writeFile(f.base, kept);
  const header = f.header(2, Buffer.byteLength(kept));
  await fs.writeFile(f.continuation(SEGMENT_A), header.slice(0, 40));
  const reader = f.reader({ continuations: async () => [f.continuation(SEGMENT_A)] });
  assert.deepEqual(texts((await drain(reader)).events), ['user:第一问']);
  await fs.writeFile(f.continuation(SEGMENT_A), header + f.message(3, 'assistant', '接着回答'));
  const next = await drain(reader);
  assert.equal(next.reset, false);
  assert.deepEqual(texts(next.events), ['assistant:接着回答']);
});

test('continuations that do not match the declared base, thread or name fail closed', async t => {
  const f = await fixture(t);
  const kept = f.meta(0) + f.message(1, 'user', '第一问');
  await fs.writeFile(f.base, kept + f.message(2, 'assistant', '第一答'));
  const cases = [
    ['SEGMENT_BASE_MISMATCH', f.header(2, Buffer.byteLength(kept) - 3)],
    ['SEGMENT_BASE_MISMATCH', f.header(3, Buffer.byteLength(kept))],
    ['SEGMENT_BASE_MISMATCH', f.header(2, Buffer.byteLength(kept) + 100000)],
    ['SEGMENT_HEADER_INVALID', f.header(2, Buffer.byteLength(kept), undefined, OTHER)],
    ['SEGMENT_HEADER_INVALID', f.row(2, 'session_meta', { id: THREAD, cwd: f.work })],
    ['SEGMENT_HEADER_INVALID', '{not json\n'],
  ];
  for (const [code, content] of cases) {
    await fs.writeFile(f.continuation(SEGMENT_A), content + f.message(3, 'assistant', '不应显示'));
    const reader = f.reader({ continuations: async () => [f.continuation(SEGMENT_A)] });
    await assert.rejects(reader.readNew(), { code });
  }
  await fs.writeFile(f.continuation(SEGMENT_A, '10-32-48', OTHER), f.header(2, Buffer.byteLength(kept)));
  await assert.rejects(f.reader({ continuations: async () => [f.continuation(SEGMENT_A, '10-32-48', OTHER)] }).readNew(), { code: 'SEGMENT_NAME_INVALID' });
  await assert.rejects(f.reader({ continuations: async () => [f.base] }).readNew(), { code: 'SEGMENT_NAME_INVALID' });
  const outside = path.join(path.dirname(f.root), 'rollout-x-' + THREAD + '_' + SEGMENT_A + '.jsonl');
  await assert.rejects(f.reader({ continuations: async () => [outside] }).readNew(), { code: 'PATH_OUTSIDE_ROOT' });
  await assert.rejects(f.reader({ continuations: async () => 'not a list' }).readNew(), { code: 'SEGMENT_DISCOVERY_FAILED' });
  await assert.rejects(f.reader({ continuations: async () => { throw new Error('scan failed'); } }).readNew(), { code: 'SEGMENT_DISCOVERY_FAILED' });
  assert.throws(() => createTranscriptReader({ root: f.root, file: f.base, provider: 'codex', sourceId: 'x', continuations: async () => [] }), { code: 'INVALID_CONTINUATIONS' });
  assert.throws(() => createTranscriptReader({ root: f.root, file: f.base, provider: 'claude', sourceId: 'x', continuations: async () => [] }), { code: 'INVALID_CONTINUATIONS' });
});

test('replacing the selected file itself is still a replacement, not a rebase', async t => {
  const f = await fixture(t);
  await fs.writeFile(f.base, f.meta(0) + f.message(1, 'user', '第一问'));
  const reader = f.reader({ continuations: async () => [] });
  await drain(reader);
  const copy = f.base + '.tmp.jsonl';
  await fs.writeFile(copy, f.meta(0) + f.message(1, 'user', '第一问'));
  await fs.rm(f.base); await fs.rename(copy, f.base);
  const result = await reader.readNew();
  assert.equal(result.reset, true);
  assert.equal(result.rebased, undefined);
});
