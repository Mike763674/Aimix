'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { createFirstTranscriptReader, hasSeenTranscript } = require('../bridge/claude-first-transcript.cjs');
const SESSION = '00000000-0000-4000-8000-000000000444';
const OTHER = '00000000-0000-4000-8000-000000000555';

async function harness(t) {
  const base = path.join(__dirname, '.tmp'); await fs.mkdir(base, { recursive: true });
  const root = await fs.mkdtemp(path.join(base, 'claude-first-'));
  const configDir = path.join(root, 'account', 'config'), cwd = path.join(root, 'workspace');
  const records = path.join(configDir, 'projects', 'observed-directory'), file = path.join(records, SESSION + '.jsonl');
  for (const directory of [records, cwd, path.join(root, '.aimix-local')]) await fs.mkdir(directory, { recursive: true });
  const markerFile = path.join(root, '.aimix-local', 'claude-first-transcripts', 'pal-cli-lab', SESSION + '.json');
  const options = { projectRoot: root, profileId: 'pal-cli-lab', configDir, sessionId: SESSION, cwd };
  const readers = [];
  const create = extra => { const reader = createFirstTranscriptReader({ ...options, ...extra }); readers.push(reader); return reader; };
  const row = (text = 'first user input', id = SESSION, uuid = 'message-1') => JSON.stringify({ type: 'user', uuid, sessionId: id, cwd, message: { role: 'user', content: text } }) + '\n';
  t.after(async () => {
    for (const reader of readers) await reader.close();
    const real = await fs.realpath(root), relative = path.relative(await fs.realpath(base), real);
    assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative));
    await fs.rm(real, { recursive: true, force: true });
  });
  return { root, configDir, cwd, records, file, markerFile, options, create, row };
}

test('a never-written registered session returns no fabricated events or source files', async t => {
  const env = await harness(t); let callbacks = 0;
  const reader = env.create({ onFile: async () => { callbacks++; } });
  assert.deepEqual(await reader.readNew(), { events: [], warnings: [], reset: false, cursor: 0 });
  assert.deepEqual(reader.state(), { seen: false, file: null });
  assert.deepEqual(reader.questions(), []); assert.equal(reader.completion(), null);
  assert.equal(await reader.continuity(), null);
  assert.equal(await hasSeenTranscript(env.root, 'pal-cli-lab', SESSION), false);
  assert.deepEqual(await fs.readdir(env.records), []); assert.equal(callbacks, 0);
  await reader.setCwd(env.cwd);
});

test('first file is durably marked before callback and original events, then confirmation sequence advances once', async t => {
  const env = await harness(t); let callbacks = 0;
  const reader = env.create({ onFile: async file => {
    callbacks++; assert.equal(file, env.file);
    assert.equal(await hasSeenTranscript(env.root, 'pal-cli-lab', SESSION), true);
    const marker = JSON.parse(await fs.readFile(env.markerFile, 'utf8'));
    assert.equal(marker.seen, true); assert.equal(marker.size, Buffer.byteLength(env.row('中文 😀')));
    assert.ok(!JSON.stringify(marker).includes('中文'));
  } });
  await reader.readNew(); await fs.writeFile(env.file, env.row('中文 😀'));
  const first = await reader.readNew();
  assert.deepEqual(first.events.map(item => [item.seq, item.text]), [[1, '中文 😀']]);
  assert.equal(callbacks, 1); assert.equal((await reader.readNew()).events.length, 0);
  await fs.appendFile(env.file, env.row('next', SESSION, 'message-2'));
  assert.deepEqual((await reader.readNew()).events.map(item => [item.seq, item.text]), [[2, 'next']]);
  await assert.rejects(reader.setCwd(env.cwd), { code: 'FIRST_TRANSCRIPT_ALREADY_SEEN' });
});

test('first-transcript wrapper forwards questions and completion only after verified original rows are read', async t => {
  const env = await harness(t), reader = env.create();
  await reader.readNew(); assert.deepEqual(reader.questions(), []); assert.equal(reader.completion(), null);
  const question = { type: 'assistant', uuid: 'question-wrapper', sessionId: SESSION, cwd: env.cwd,
    message: { id: 'question-message', role: 'assistant', stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'toolu_wrapper', name: 'AskUserQuestion',
      input: { questions: [{ question: 'Which fixture?', header: 'Fixture', options: [{ label: 'One', description: 'First' }, { label: 'Two', description: 'Second' }], multiSelect: false }] } }] } };
  await fs.writeFile(env.file, JSON.stringify(question) + '\n'); await reader.readNew();
  assert.equal(reader.questions()[0].requestId, 'toolu_wrapper'); assert.equal(reader.completion(), null);
  const answer = { type: 'user', uuid: 'answer-wrapper', sessionId: SESSION, cwd: env.cwd, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_wrapper', content: 'One' }] } };
  const completed = { type: 'assistant', uuid: 'done-wrapper', sessionId: SESSION, cwd: env.cwd,
    message: { id: 'done-message', role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Fixture complete.' }] } };
  await fs.appendFile(env.file, JSON.stringify(answer) + '\n' + JSON.stringify(completed) + '\n'); await reader.readNew();
  assert.deepEqual(reader.questions(), []); assert.ok(reader.completion());
  await reader.close(); assert.deepEqual(reader.questions(), []); assert.equal(reader.completion(), null);
});

test('empty and partial first files latch seen without inventing a user message', async t => {
  const env = await harness(t), reader = env.create();
  await fs.writeFile(env.file, '');
  assert.equal((await reader.readNew()).events.length, 0);
  assert.equal(await hasSeenTranscript(env.root, 'pal-cli-lab', SESSION), true);
  const text = env.row('completed first line'), split = 24;
  await fs.appendFile(env.file, text.slice(0, split)); assert.equal((await reader.readNew()).events.length, 0);
  await fs.appendFile(env.file, text.slice(split));
  assert.deepEqual((await reader.readNew()).events.map(item => item.text), ['completed first line']);
});

test('seen log deletion, truncation and replacement fail closed across independent reader instances', async t => {
  for (const mode of ['delete', 'truncate', 'replace']) {
    const env = await harness(t), original = env.create();
    await fs.writeFile(env.file, env.row('observed existing conversation'));
    await original.readNew(); await original.close();
    if (mode === 'delete') await fs.unlink(env.file);
    if (mode === 'truncate') await fs.writeFile(env.file, '');
    if (mode === 'replace') { await fs.rename(env.file, env.file + '.old'); await fs.writeFile(env.file, env.row('replacement')); }
    const restarted = env.create();
    await assert.rejects(restarted.readNew(), { code: mode === 'delete' ? 'FIRST_TRANSCRIPT_MISSING' : 'FIRST_TRANSCRIPT_CHANGED' });
    assert.equal(await hasSeenTranscript(env.root, 'pal-cli-lab', SESSION), true);
  }
});

test('expectedFile never permits blank mode and normal bindings do not need cwd discovery', async t => {
  const env = await harness(t), exact = env.create({ expectedFile: env.file, cwd: null });
  await assert.rejects(exact.readNew(), { code: 'FIRST_TRANSCRIPT_MISSING' });
  await fs.writeFile(env.file, env.row());
  assert.equal((await exact.readNew()).events.length, 1);
  assert.equal(await hasSeenTranscript(env.root, 'pal-cli-lab', SESSION), true);
});

test('another UUID is ignored, conflicting metadata is rejected and its observed file cannot become blank after deletion', async t => {
  const env = await harness(t), reader = env.create();
  await fs.writeFile(path.join(env.records, OTHER + '.jsonl'), env.row('unrelated', OTHER));
  assert.equal((await reader.readNew()).events.length, 0);
  await fs.writeFile(env.file, env.row('wrong session', OTHER));
  await assert.rejects(reader.readNew(), { code: 'FIRST_TRANSCRIPT_SESSION_MISMATCH' });
  assert.equal(await hasSeenTranscript(env.root, 'pal-cli-lab', SESSION), true);
  await reader.close(); await fs.unlink(env.file);
  await assert.rejects(env.create().readNew(), { code: 'FIRST_TRANSCRIPT_MISSING' });
});

test('duplicate exact UUID paths never choose latest and remain seen if both paths disappear', async t => {
  const env = await harness(t), second = path.join(env.configDir, 'projects', 'duplicate'); await fs.mkdir(second);
  await fs.writeFile(env.file, env.row()); await fs.writeFile(path.join(second, SESSION + '.jsonl'), env.row());
  let callbacks = 0; const reader = env.create({ onFile: async () => { callbacks++; } });
  await assert.rejects(reader.readNew(), { code: 'FIRST_TRANSCRIPT_AMBIGUOUS' });
  assert.equal(callbacks, 0); assert.equal(await hasSeenTranscript(env.root, 'pal-cli-lab', SESSION), true);
  await reader.close(); await fs.unlink(env.file); await fs.unlink(path.join(second, SESSION + '.jsonl'));
  await assert.rejects(env.create().readNew(), { code: 'FIRST_TRANSCRIPT_MISSING' });
});

test('marker corruption or another writer cannot be hidden by an in-memory seen flag', async t => {
  const env = await harness(t), reader = env.create(); await fs.writeFile(env.file, env.row()); await reader.readNew();
  await fs.appendFile(env.markerFile, '\n');
  await assert.rejects(reader.readNew(), { code: 'FIRST_TRANSCRIPT_STATE_CHANGED' });
  await fs.writeFile(env.markerFile, '{ invalid');
  await assert.rejects(hasSeenTranscript(env.root, 'pal-cli-lab', SESSION));
});

test('relocation preserves sequence, checkpoint evidence and marker path without duplicating existing history', async t => {
  const env = await harness(t), reader = env.create(); await fs.writeFile(env.file, env.row()); await reader.readNew();
  const evidence = await reader.continuity(), destination = path.join(env.configDir, 'projects', 'moved'); await fs.mkdir(destination);
  const moved = path.join(destination, SESSION + '.jsonl'); await fs.rename(env.file, moved);
  await reader.verifyRelocation(moved, evidence); await reader.relocate(moved);
  assert.equal(JSON.parse(await fs.readFile(env.markerFile, 'utf8')).file, moved);
  await fs.appendFile(moved, env.row('after move', SESSION, 'message-2'));
  assert.deepEqual((await reader.readNew()).events.map(item => [item.seq, item.text]), [[2, 'after move']]);
  await reader.close();
  const restarted = env.create({ expectedFile: moved, cwd: null });
  assert.equal((await restarted.readNew()).events.length, 2);
});

test('startup metadata-only relocation verifies old ledger continuity before explicitly updating its path', async t => {
  const env = await harness(t), reader = env.create(); await fs.writeFile(env.file, env.row()); await reader.readNew();
  const evidence = await reader.continuity(); await reader.close();
  const destination = path.join(env.configDir, 'projects', 'crash-move'); await fs.mkdir(destination);
  const moved = path.join(destination, SESSION + '.jsonl'); await fs.rename(env.file, moved);
  const recovery = env.create({ expectedFile: moved, cwd: null });
  assert.equal((await recovery.verifyRelocation(moved, evidence)).verified, true);
  assert.equal(JSON.parse(await fs.readFile(env.markerFile, 'utf8')).file, env.file, 'verification does not change binding state');
  await recovery.relocate(moved);
  assert.equal(JSON.parse(await fs.readFile(env.markerFile, 'utf8')).file, moved);
  assert.equal((await recovery.readNew()).events.length, 1);
});

test('first-source hard links and symlink redirects are never adopted or passed to the controller', async t => {
  const env = await harness(t), reader = env.create(); await fs.writeFile(env.file, env.row());
  await fs.link(env.file, path.join(env.root, 'hardlinked-source.jsonl'));
  await assert.rejects(reader.readNew(), { code: 'FIRST_TRANSCRIPT_UNSAFE' });
  assert.equal(reader.state().seen, false);
  await reader.close(); await fs.unlink(env.file);
  await fs.symlink(path.join(env.root, 'hardlinked-source.jsonl'), env.file, 'file');
  await assert.rejects(env.create().readNew(), { code: 'FIRST_TRANSCRIPT_UNSAFE' });
});

test('failed onFile callback leaves durable seen evidence, so restart cannot turn missing history into initial input', async t => {
  const env = await harness(t), reader = env.create({ onFile: async () => { throw Object.assign(new Error('binding failed'), { code: 'TEST_BINDING_FAILED' }); } });
  await fs.writeFile(env.file, env.row());
  await assert.rejects(reader.readNew(), { code: 'TEST_BINDING_FAILED' });
  assert.equal(await hasSeenTranscript(env.root, 'pal-cli-lab', SESSION), true);
  await reader.close(); await fs.unlink(env.file);
  await assert.rejects(env.create().readNew(), { code: 'FIRST_TRANSCRIPT_MISSING' });
});
