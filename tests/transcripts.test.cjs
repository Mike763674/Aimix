'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createTranscriptReader, TranscriptReaderError } = require('../bridge/transcripts.cjs');

// Every source in these tests is synthetic and lives in its own temp directory.
// No real AI config, account, process, transcript or network is inspected.
const TIME = '2026-01-01T00:00:00.000Z';
const line = value => JSON.stringify(value) + '\n';
const claude = (text, uuid = 'a', role = 'assistant') => ({
  type: role, uuid, timestamp: TIME, message: { role, content: [{ type: 'text', text }] }
});
const codexItem = (text, role = 'assistant', extra = {}) => ({
  type: 'response_item', timestamp: TIME,
  payload: { type: 'message', role, content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }], ...extra }
});
const codexEvent = (text, role = 'assistant', extra = {}) => ({
  type: 'event_msg', timestamp: TIME,
  payload: { type: role === 'user' ? 'user_message' : 'agent_message', message: text, ...extra }
});

async function fixture(t, content = '') {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'aimix-transcripts-test-'));
  const root = path.join(temp, 'allowed');
  await fs.mkdir(root);
  const file = path.join(root, 'session.jsonl');
  await fs.writeFile(file, content);
  t.after(async () => {
    // Verify this recursively removed directory is precisely our generated temp
    // fixture; never follow a computed path into a real user/workspace directory.
    const resolved = path.resolve(temp);
    const relative = path.relative(path.resolve(os.tmpdir()), resolved);
    assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative));
    assert.match(path.basename(resolved), /^aimix-transcripts-test-/);
    await fs.rm(resolved, { recursive: true, force: true });
  });
  return { temp, root, file };
}

test('completion metadata excludes Claude progress/thinking and Codex aborts are distinct from completion', async t => {
  const source = await fixture(t);
  const claudeReader = reader(t, source);
  const append = async row => { await fs.appendFile(source.file, line(row)); await claudeReader.readNew(); };
  await append(claude('progress', 'progress')); assert.equal(claudeReader.completion(), null);
  await append({ type: 'assistant', timestamp: TIME, message: { id: 'thinking', stop_reason: 'end_turn', content: [{ type: 'thinking', thinking: 'private synthetic' }] } });
  assert.equal(claudeReader.completion(), null);
  await append({ type: 'assistant', timestamp: TIME, message: { id: 'done', stop_reason: 'end_turn', content: [{ type: 'text', text: 'finished synthetic task' }] } });
  assert.equal(claudeReader.completion().reason, 'completed'); assert.equal(claudeReader.completion().id, 'claude:done');
  const other = await fixture(t), codexReader = reader(t, other, { provider: 'codex' });
  const turn = '11111111-1111-4111-8111-111111111111';
  await fs.writeFile(other.file, line({ type: 'event_msg', timestamp: TIME, payload: { type: 'task_started', turn_id: turn } }) + line({ type: 'event_msg', timestamp: TIME, payload: { type: 'turn_aborted', turn_id: turn } }));
  await codexReader.readNew(); assert.equal(codexReader.completion().reason, 'aborted');
  await fs.appendFile(other.file, line({ type: 'event_msg', timestamp: TIME, payload: { type: 'task_started', turn_id: turn } }) + line({ type: 'event_msg', timestamp: TIME, payload: { type: 'task_complete', turn_id: turn } }));
  await codexReader.readNew(); assert.equal(codexReader.completion().reason, 'completed');
});

function reader(t, source, extra = {}) {
  const result = createTranscriptReader({ root: source.root, file: 'session.jsonl', provider: 'claude', sourceId: 'synthetic', ...extra });
  t.after(() => result.close());
  return result;
}

test('Codex execution metadata tracks exact public turn lifecycle without leaking payloads', async t => {
  const first = '11111111-1111-4111-8111-111111111111';
  const second = '22222222-2222-4222-8222-222222222222';
  const lifecycle = (type, turn_id, extra = {}) => line({ type: 'event_msg', timestamp: TIME, payload: { type, turn_id, ...extra } });
  const source = await fixture(t, lifecycle('task_started', first));
  const r = reader(t, source, { provider: 'codex' });
  await r.readNew();
  assert.equal(r.execution().status, 'busy');
  assert.equal(r.execution().turnId, first);
  await fs.appendFile(source.file, line(codexEvent('Final-looking text is not a completion event')));
  await r.readNew();
  assert.equal(r.execution().status, 'busy');
  await fs.appendFile(source.file, lifecycle('task_started', second) + lifecycle('task_complete', first, { last_agent_message: 'not retained in status' }));
  await r.readNew();
  assert.equal(r.execution().turnId, second, 'a stale completion cannot clear a newer active turn');
  await fs.appendFile(source.file, lifecycle('turn_aborted', second));
  await r.readNew();
  assert.deepEqual(r.execution(), { status: 'idle', turnId: null, lastCompletedTurnId: second, observedAt: TIME });
  const changed = r.execution(); changed.status = 'busy';
  assert.equal(r.execution().status, 'idle');
  await fs.writeFile(source.file, lifecycle('task_started', 'invalid-turn-id'));
  assert.equal((await r.readNew()).reset, true);
  assert.equal(r.execution().status, 'unknown');
});

test('explicit desktop input envelopes are source-bound and deduplicated; other tool output stays private', async t => {
  const caller = '11111111-1111-4111-8111-111111111111';
  const thread = '22222222-2222-4222-8222-222222222222';
  const turn = '33333333-3333-4333-8333-333333333333';
  const source = await fixture(t);
  const text = '手机多行\n中文 😀 <input>普通文字</input>';
  const envelope = value => '<codex_delegation>\n  <source_thread_id>' + caller + '</source_thread_id>\n  <input>' + value + '</input>\n</codex_delegation>';
  const item = { type: 'function_call_output', id: 'input-receipt', name: 'create_thread', namespace: 'codex_app', output: envelope(text), internal_chat_message_metadata_passthrough: { turn_id: turn } };
  const records = [
    { type: 'session_meta', payload: { id: thread, cwd: source.root } },
    { type: 'response_item', timestamp: TIME, payload: item },
    { type: 'event_msg', timestamp: TIME, payload: { type: 'item_completed', turn_id: turn, item: { ...item, type: 'FunctionCallOutput' } } },
    { type: 'response_item', timestamp: TIME, payload: { ...item, id: 'other-source', output: envelope('wrong sender').replace(caller, turn) } },
    { type: 'response_item', timestamp: TIME, payload: { ...item, id: 'other-tool', name: 'read_thread', output: envelope('private tool body') } },
    { type: 'response_item', timestamp: TIME, payload: { ...item, id: 'other-namespace', namespace: 'untrusted', output: envelope('not desktop input') } }
  ];
  await fs.writeFile(source.file, records.map(line).join(''));
  const r = reader(t, source, { provider: 'codex', expectedSession: { id: thread, cwd: source.root }, delegationSourceThreadId: caller });
  const events = (await r.readNew()).events;
  assert.deepEqual(events.filter(e => e.type === 'message').map(e => [e.role, e.text, e.origin]), [['user', text, 'desktop-forwarded-input']]);
  assert.equal(JSON.stringify(events).includes('private tool body'), false);
  assert.equal(JSON.stringify(events).includes('wrong sender'), false);
  const ordinary = reader(t, source, { provider: 'codex', expectedSession: { id: thread, cwd: source.root } });
  assert.equal((await ordinary.readNew()).events.filter(e => e.type === 'message').length, 0, 'generic readers do not expose tool bodies');
  await fs.appendFile(source.file, line({ type: 'response_item', timestamp: TIME, payload: { ...item, id: 'followup', name: 'send_message_to_thread', output: envelope('后续输入') } }));
  assert.deepEqual((await r.readNew()).events.filter(e => e.type === 'message').map(e => e.text), ['后续输入']);
  const wireText = ' &lt;x&gt; &amp; &amp;lt; &amp;amp; &amp;quot; &amp;apos; &amp;#60; ';
  const original = ' <x> & &lt; &amp; &quot; &apos; &#60; ';
  await fs.appendFile(source.file, [
    { type: 'response_item', payload: { ...item, id: 'escaped-forward', output: envelope(wireText) } },
    { type: 'event_msg', payload: { type: 'user_message', message: wireText } },
    { type: 'response_item', payload: { ...item, id: 'different-caller', output: envelope(wireText).replace(caller,turn) } },
    { type: 'response_item', payload: { ...item, id: 'different-tool', name: 'read_thread', output: envelope(wireText) } }
  ].map(line).join(''));
  const added = (await r.readNew()).events.filter(e=>e.type==='message');
  assert.deepEqual(added.map(e=>e.text), [original, wireText]);
});

test('Claude: normalize messages; exclude tools, thinking and internal records', async t => {
  const records = [
    claude('你好', 'user-1', 'user'),
    claude('回答一', 'assistant-1'),
    { type: 'assistant', uuid: 'mixed', message: { role: 'assistant', content: [
      { type: 'thinking', thinking: 'private reasoning' },
      { type: 'text', text: '公开文字' },
      { type: 'tool_use', id: 'tool-1', name: 'Bash', input: { command: 'echo test' } }
    ] } },
    { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: 'tool echo' }] } },
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Read' }] } },
    { type: 'progress', message: { role: 'assistant', content: 'internal progress' } },
    { ...claude('internal metadata', 'meta'), isMeta: true },
    { ...claude('subagent internals', 'side'), isSidechain: true },
    { type: 'assistant', message: { role: 'tool', content: 'not an assistant' } }
  ];
  const source = await fixture(t, records.map(line).join(''));
  const result = await reader(t, source).readNew();
  const messages = result.events.filter(e => e.type === 'message');
  assert.deepEqual(messages.map(e => [e.role, e.text]), [['user', '你好'], ['assistant', '回答一'], ['assistant', '公开文字']]);
  assert.deepEqual(Object.keys(messages[0]), ['seq', 'id', 'role', 'text', 'timestamp', 'type', 'sourceId']);
  assert.deepEqual(messages.map(e => e.seq), [1, 2, 3]);
  assert.equal(messages[0].timestamp, TIME);
  assert.equal(messages[2].timestamp, null);
  assert.equal(messages[0].type, 'message');
  assert.equal(messages[0].sourceId, 'synthetic');
  assert.match(messages[0].id, /^tr_[0-9a-f]{32}$/);
  assert.deepEqual(result.events.filter(e => e.type === 'activity').map(e => e.activity.kind), ['thinking', 'tool']);
  assert.equal(JSON.stringify(result.events).includes('private reasoning'), false);
  assert.equal(JSON.stringify(result.events).includes('tool echo'), false);
  assert.equal(result.reset, false);
  assert.deepEqual(result.warnings, []);
});

test('Codex: event and response messages normalize without duplicating mirrored output', async t => {
  const records = [
    codexEvent('问题', 'user', { turn_id: 't1' }),
    codexItem('问题', 'user', { turn_id: 't1' }),
    codexItem('答复', 'assistant', { turn_id: 't1', id: 'a1' }),
    { ...codexEvent('答复', 'assistant', { turn_id: 't1' }), timestamp: '2026-01-01T00:00:00.100Z' },
    { type: 'response_item', payload: { type: 'function_call_output', output: 'tool echo' } },
    { type: 'event_msg', payload: { type: 'agent_reasoning', text: 'private reasoning' } },
    { type: 'event_msg', payload: { type: 'task_complete', last_agent_message: '答复' } },
    codexItem('analysis text', 'assistant', { channel: 'analysis' }),
    { type: 'session_meta', payload: { message: 'not user text' } }
  ];
  const source = await fixture(t, records.map(line).join(''));
  const result = await reader(t, source, { provider: 'codex' }).readNew();
  assert.deepEqual(result.events.filter(e => e.type === 'message').map(e => [e.role, e.text]), [['user', '问题'], ['assistant', '答复']]);
  assert.deepEqual(result.events.filter(e => e.type === 'activity').map(e => e.activity.kind), ['tool', 'thinking', 'task']);
  assert.equal(JSON.stringify(result.events).includes('private reasoning'), false);
  assert.equal(JSON.stringify(result.events).includes('analysis text'), false);
  assert.equal(JSON.stringify(result.events).includes('tool echo'), false);
});

test('Codex preserves repeated text in separate explicit turns', async t => {
  const source = await fixture(t, [
    codexEvent('好的', 'user', { turn_id: 'first' }),
    codexItem('好的', 'user', { turn_id: 'second' }),
    codexEvent('好的', 'user', { turn_id: 'second' })
  ].map(line).join(''));
  const result = await reader(t, source, { provider: 'codex' }).readNew();
  assert.equal(result.events.length, 2);
});

test('Codex presentation hides metadata-only messages and deduplicates cleaned user requests', async t => {
  const context = '<environment_context><cwd>X:\\Synthetic</cwd></environment_context>';
  const page = '<external_codex_apps_open_page>{"page_id":null}</external_codex_apps_open_page>';
  const browser = '<in-app-browser-context source=ambient>synthetic page</in-app-browser-context>';
  const response = '<send_user_message_question_reply>' + JSON.stringify([
    { questionItemId: 'synthetic-hidden-id', question: '选择哪种？', answer: '只读' }
  ]) + '</send_user_message_question_reply>';
  const source = await fixture(t, [
    codexItem(context, 'user'),
    codexEvent(page, 'user'),
    codexItem(browser + '\n## My request:\n真实用户正文', 'user', { turn_id: 'request' }),
    codexEvent('真实用户正文', 'user', { turn_id: 'request' }),
    codexItem(response, 'user', { turn_id: 'answer' }),
    codexEvent(response, 'user', { turn_id: 'answer' }),
    codexItem(context, 'assistant', { id: 'literal-assistant' })
  ].map(line).join(''));
  const result = await reader(t, source, { provider: 'codex' }).readNew();
  assert.deepEqual(result.events.map(event => [event.role, event.text]), [
    ['user', '真实用户正文'],
    ['user', '问题：选择哪种？\n回答：只读'],
    ['assistant', context]
  ]);
  assert.deepEqual(result.events.map(event => event.seq), [1, 2, 3]);
});

test('Codex presentation never alters assistant text or Claude provider messages', async t => {
  const text = '<environment_context>literal example</environment_context>\n## My request:\n保留原文';
  const claudeSource = await fixture(t, [claude(text, 'literal-user', 'user'), claude(text, 'literal-assistant')].map(line).join(''));
  assert.deepEqual((await reader(t, claudeSource).readNew()).events.map(event => event.text), [text, text]);
  const codexSource = await fixture(t, line(codexItem(text, 'assistant')));
  assert.equal((await reader(t, codexSource, { provider: 'codex' }).readNew()).events[0].text, text);
});

test('retains a partial Chinese UTF-8 codepoint and unfinished JSON line across polls', async t => {
  const source = await fixture(t);
  const r = reader(t, source);
  const full = Buffer.from(line(claude('中文🙂跨字节', 'utf8')));
  const split = full.indexOf(Buffer.from('中')) + 1;
  await fs.appendFile(source.file, full.subarray(0, split));
  const first = await r.readNew();
  assert.deepEqual(first.events, []);
  assert.deepEqual(first.warnings, []);
  assert.equal(first.cursor, split);
  await fs.appendFile(source.file, full.subarray(split, full.length - 1));
  assert.deepEqual((await r.readNew()).events, []);
  await fs.appendFile(source.file, '\n');
  const last = await r.readNew();
  assert.equal(last.events[0].text, '中文🙂跨字节');
  assert.equal(last.cursor, full.length);
  assert.deepEqual(last.warnings, []);
  assert.deepEqual((await r.readNew()).events, []);
});

test('maxBytes chunks can split every UTF-8 codepoint without duplication or loss', async t => {
  const content = line(claude('小块读取🙂', 'chunks'));
  const source = await fixture(t, content);
  const r = reader(t, source, { maxBytes: 1 });
  const events = [];
  let result;
  for (let n = 0; n < Buffer.byteLength(content); n++) {
    result = await r.readNew();
    assert.equal(result.cursor, n + 1);
    assert.equal(result.reset, false);
    events.push(...result.events);
  }
  assert.equal(events.length, 1);
  assert.equal(events[0].text, '小块读取🙂');
  assert.deepEqual(result.warnings, []);
});

test('malformed and invalid UTF-8 rows report counts without exposing raw content', async t => {
  const source = await fixture(t);
  await fs.writeFile(source.file, Buffer.concat([
    Buffer.from('secret-raw-not-json\n{broken}\n'),
    Buffer.from([0xff, 0xfe, 0x0a]),
    Buffer.from(line(claude('valid', 'good')))
  ]));
  const result = await reader(t, source).readNew();
  assert.deepEqual(result.events.map(e => e.text), ['valid']);
  assert.deepEqual(result.warnings, [{ code: 'MALFORMED_JSON', count: 2 }, { code: 'INVALID_UTF8', count: 1 }]);
  assert.ok(!JSON.stringify(result.warnings).includes('secret'));
});

test('exact duplicate records across polls are suppressed; changed text is retained', async t => {
  const initial = claude('first text', 'stable-id');
  const source = await fixture(t, line(initial));
  const r = reader(t, source);
  assert.equal((await r.readNew()).events.length, 1);
  await fs.appendFile(source.file, line(initial) + line(claude('updated text', 'stable-id')));
  const next = await r.readNew();
  assert.deepEqual(next.events.map(e => e.text), ['updated text']);
  assert.equal(next.events[0].seq, 2);
});

test('Codex mirrored records deduplicate across separate polls', async t => {
  const source = await fixture(t, line(codexEvent('same response')));
  const r = reader(t, source, { provider: 'codex' });
  assert.equal((await r.readNew()).events.length, 1);
  await fs.appendFile(source.file, line(codexItem('same response')));
  assert.deepEqual((await r.readNew()).events, []);
});

test('truncation resets cursor, pending bytes and deduplication without resetting sequence', async t => {
  const initial = line(claude('old long response ' + 'x'.repeat(200), 'old'));
  const source = await fixture(t, initial + '{"partial":');
  const r = reader(t, source);
  assert.equal((await r.readNew()).events.length, 1);
  const replacement = line(claude('new', 'new'));
  await fs.writeFile(source.file, replacement);
  const result = await r.readNew();
  assert.equal(result.reset, true);
  assert.equal(result.cursor, Buffer.byteLength(replacement));
  assert.deepEqual(result.events.map(e => [e.seq, e.text]), [[2, 'new']]);
  assert.deepEqual(result.warnings, []);
});

test('same-size rewrite is detected by consumed-byte checkpoints', async t => {
  const source = await fixture(t, line(claude('AAAA', 'same')));
  const r = reader(t, source);
  await r.readNew();
  await fs.writeFile(source.file, line(claude('BBBB', 'same')));
  const result = await r.readNew();
  assert.equal(result.reset, true);
  assert.deepEqual(result.events.map(e => e.text), ['BBBB']);
});

test('file replacement resets even when the replacement contents are identical', async t => {
  const content = line(claude('identical', 'replace'));
  const source = await fixture(t, content);
  const r = reader(t, source);
  const before = await r.readNew();
  await fs.rename(source.file, path.join(source.root, 'old-session.jsonl'));
  await fs.writeFile(source.file, content);
  const after = await r.readNew();
  assert.equal(after.reset, true);
  assert.equal(after.events.length, 1);
  assert.equal(after.events[0].seq, 2);
  assert.equal(after.events[0].id, before.events[0].id);
});

test('a source is never written or recursively scanned, and only the selected file is read', async t => {
  const source = await fixture(t, line(claude('selected only', 'selected')));
  await fs.mkdir(path.join(source.root, 'nested'));
  await fs.writeFile(path.join(source.root, 'nested', 'ignored.jsonl'), line(claude('must not appear', 'other')));
  await fs.writeFile(path.join(source.root, 'credentials.json'), '{"secret":"synthetic-only"}');
  const before = await fs.stat(source.file);
  const beforeNames = await fs.readdir(source.root);
  const r = reader(t, source);
  const result = await r.readNew();
  await r.readNew();
  const after = await fs.stat(source.file);
  assert.deepEqual(result.events.map(e => e.text), ['selected only']);
  assert.equal(after.mtimeMs, before.mtimeMs);
  assert.equal(after.size, before.size);
  assert.deepEqual(await fs.readdir(source.root), beforeNames);
});

test('rejects traversal, outside paths, non-JSONL files and sensitive filenames', async t => {
  const source = await fixture(t);
  const base = { root: source.root, provider: 'claude', sourceId: 'test' };
  for (const file of ['../outside.jsonl', '..\\outside.jsonl', 'nested/../session.jsonl', path.join(source.temp, 'outside.jsonl')]) {
    assert.throws(() => createTranscriptReader({ ...base, file }), { code: 'PATH_OUTSIDE_ROOT' });
  }
  for (const file of ['config.json', '.credentials.json', 'session.log']) {
    assert.throws(() => createTranscriptReader({ ...base, file }), { code: 'INVALID_FILE_TYPE' });
  }
  assert.throws(() => createTranscriptReader({ ...base, file: 'credentials.jsonl' }), { code: 'SENSITIVE_FILE_FORBIDDEN' });
  assert.throws(() => createTranscriptReader({ ...base, file: 'session.jsonl:secret.jsonl' }), { code: 'INVALID_FILE_PATH' });
  assert.throws(() => createTranscriptReader({ ...base, file: '*.jsonl' }), { code: 'INVALID_FILE_PATH' });
});

test('missing directories and files produce typed errors and are not created', async t => {
  const source = await fixture(t);
  const absent = path.join(source.temp, 'does-not-exist');
  const r = createTranscriptReader({ root: absent, file: 'session.jsonl', provider: 'claude', sourceId: 'test' });
  t.after(() => r.close());
  await assert.rejects(r.readNew(), error => error instanceof TranscriptReaderError && error.code === 'ROOT_NOT_FOUND');
  await assert.rejects(fs.stat(absent), { code: 'ENOENT' });
  const missingFile = reader(t, source, { file: 'missing.jsonl' });
  await assert.rejects(missingFile.readNew(), { code: 'FILE_NOT_FOUND' });
  await assert.rejects(fs.stat(path.join(source.root, 'missing.jsonl')), { code: 'ENOENT' });
});

test('a directory named .jsonl is not a transcript', async t => {
  const source = await fixture(t);
  await fs.mkdir(path.join(source.root, 'directory.jsonl'));
  const r = reader(t, source, { file: 'directory.jsonl' });
  await assert.rejects(r.readNew(), error => error instanceof TranscriptReaderError &&
    ['NOT_REGULAR_FILE', 'FILE_UNAVAILABLE'].includes(error.code));
});

async function linkOrSkip(t, target, link, type) {
  try {
    await fs.symlink(target, link, type);
    return true;
  } catch (error) {
    if (process.platform === 'win32' && ['EPERM', 'EACCES', 'ENOTSUP', 'EINVAL'].includes(error.code)) {
      t.skip(`Windows cannot create this synthetic symlink with current privileges (${error.code}).`);
      return false;
    }
    throw error;
  }
}

test('rejects an explicit .jsonl symlink escaping the root', async t => {
  const source = await fixture(t);
  const outside = path.join(source.temp, 'outside.jsonl');
  await fs.writeFile(outside, line(claude('outside fixture')));
  const link = path.join(source.root, 'escape.jsonl');
  if (!(await linkOrSkip(t, outside, link, 'file'))) return;
  await assert.rejects(reader(t, source, { file: 'escape.jsonl' }).readNew(), { code: 'PATH_OUTSIDE_ROOT' });
});

test('rejects a directory junction/symlink escaping the root', async t => {
  const source = await fixture(t);
  const outside = path.join(source.temp, 'outside-dir');
  await fs.mkdir(outside);
  await fs.writeFile(path.join(outside, 'session.jsonl'), line(claude('outside fixture')));
  const link = path.join(source.root, 'escape-dir');
  if (!(await linkOrSkip(t, outside, link, process.platform === 'win32' ? 'junction' : 'dir'))) return;
  await assert.rejects(reader(t, source, { file: path.join('escape-dir', 'session.jsonl') }).readNew(), { code: 'PATH_OUTSIDE_ROOT' });
});

test('hard links cannot make an outside source look like an allowed transcript', async t => {
  const source = await fixture(t);
  const outside = path.join(source.temp, 'outside.jsonl');
  await fs.writeFile(outside, line(claude('OUTSIDE_HARDLINK_CANARY')));
  const linked = path.join(source.root, 'hardlink.jsonl');
  try { await fs.link(outside, linked); }
  catch (error) { if (['EPERM', 'ENOTSUP', 'EXDEV'].includes(error.code)) return t.skip('Filesystem does not support hard links'); throw error; }
  const before = await fs.readFile(outside);
  await assert.rejects(reader(t, source, { file: linked }).readNew(), { code: 'HARD_LINK_FORBIDDEN' });
  assert.deepEqual(await fs.readFile(outside), before);
});

test('rejects a file symlink switched outside after a successful poll', async t => {
  const source = await fixture(t, line(claude('inside')));
  const outside = path.join(source.temp, 'outside.jsonl');
  await fs.writeFile(outside, line(claude('outside fixture')));
  const link = path.join(source.root, 'selected-link.jsonl');
  if (!(await linkOrSkip(t, source.file, link, 'file'))) return;
  const r = reader(t, source, { file: 'selected-link.jsonl' });
  assert.equal((await r.readNew()).events[0].text, 'inside');
  await fs.unlink(link);
  if (!(await linkOrSkip(t, outside, link, 'file'))) return;
  await assert.rejects(r.readNew(), { code: 'PATH_OUTSIDE_ROOT' });
});

test('close is idempotent and concurrent reads cannot emit duplicate events', async t => {
  const source = await fixture(t, line(claude('one', 'one')));
  const r = reader(t, source);
  const results = await Promise.all([r.readNew(), r.readNew(), r.readNew()]);
  assert.equal(results.flatMap(result => result.events).length, 1);
  await r.close();
  await r.close();
  await assert.rejects(r.readNew(), { code: 'READER_CLOSED' });
});

test('rejects invalid options before any filesystem access', () => {
  assert.throws(() => createTranscriptReader(), { code: 'INVALID_OPTIONS' });
  assert.throws(() => createTranscriptReader({ root: 'relative', file: 'x.jsonl' }), { code: 'INVALID_ROOT' });
  const base = { root: path.resolve(os.tmpdir()), file: 'synthetic.jsonl', sourceId: 'test', provider: 'claude' };
  assert.throws(() => createTranscriptReader({ ...base, sourceId: '' }), { code: 'INVALID_SOURCE_ID' });
  assert.throws(() => createTranscriptReader({ ...base, provider: 'unknown' }), { code: 'INVALID_PROVIDER' });
  for (const maxBytes of [0, -1, 1.5, NaN, Infinity, 9 * 1024 * 1024]) {
    assert.throws(() => createTranscriptReader({ ...base, maxBytes }), { code: 'INVALID_MAX_BYTES' });
  }
});

test('a transcript whose first line fails the session check is refused again on every later read', async t => {
  const source = await fixture(t);
  const thread = '11111111-2222-4333-8444-555555555555';
  await fs.writeFile(source.file, line({ type: 'session_meta', payload: { id: '99999999-9999-4999-8999-999999999999', cwd: source.root } }) +
    line(codexItem('after the wrong identity')) + line({ type: 'session_meta', payload: { id: thread, cwd: source.root } }) + line(codexItem('must stay unread')));
  const r = reader(t, source, { provider: 'codex', expectedSession: { id: thread, cwd: source.root } });
  for (let attempt = 0; attempt < 3; attempt++) await assert.rejects(r.readNew(), { code: 'SESSION_IDENTITY_MISMATCH' });
});
