'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { isDeepStrictEqual } = require('node:util');
const python = (process.env.AIMIX_TEST_PYTHON || require('node:path').join(require('node:os').homedir(), 'miniconda3', 'python.exe'));
const workspace = path.resolve(__dirname, '..'), temporaryRoot = path.join(__dirname, '.tmp');
const helper = path.join(workspace, 'bridge/native/console_bridge.py');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
// The fixture repaints its console before rewriting editor-state.json, so the
// helper can confirm the screen a moment before the file catches up.
async function settled(env, expected) {
  const matches = typeof expected === 'function' ? expected : state => isDeepStrictEqual(state, expected), deadline = Date.now() + 3000;
  let state = await env.state();
  while (!matches(state) && Date.now() < deadline) { await delay(20); state = await env.state(); }
  return state;
}
async function until(check) { const deadline = Date.now() + 5000; while (Date.now() < deadline) { const value = await check(); if (value) return value; await delay(20); } assert.fail('owned fixture timed out'); }
async function fixture(t, mode, flags = []) {
  await fs.mkdir(temporaryRoot, { recursive: true });
  const directory = await fs.mkdtemp(path.join(temporaryRoot, 'editor-check-'));
  const launch = spawnSync(python, ['-B', path.join(workspace, 'bridge/native/fixture_console.py'), '--launch', '--directory', directory,
    '--session-id', crypto.randomUUID(), '--editor-' + mode, ...flags], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
  assert.equal(launch.status, 0, launch.stderr);
  const ready = await until(async () => fs.readFile(path.join(directory, 'ready.json'), 'utf8').then(JSON.parse, () => null));
  t.after(async () => {
    await fs.writeFile(path.join(directory, 'stop'), 'owned fixture only');
    await until(() => fs.stat(path.join(directory, 'stopped.json')).then(() => true, () => false));
    const real = await fs.realpath(directory), relative = path.relative(await fs.realpath(temporaryRoot), real);
    assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative)); await fs.rm(real, { recursive: true });
  });
  const testHome = path.join(directory, 'home'); await fs.mkdir(testHome);
  const invoke = operation => {
    const request = { pid: ready.pid, expectedExe: ready.expectedExe, expectedCreatedAt: ready.expectedCreatedAt,
      approvedConsolePids: ready.consolePids, ...operation };
    const script = String.raw`import importlib.util,sys
spec=importlib.util.spec_from_file_location('bridge',sys.argv[1]); b=importlib.util.module_from_spec(spec);spec.loader.exec_module(b)
b.os.path.expanduser=lambda value:sys.argv[2]
sys.exit(b.main())`;
    const result = spawnSync(python, ['-I', '-B', '-c', script, helper, testHome], { input: JSON.stringify(request) + '\n', encoding: 'utf8', windowsHide: true, timeout: 5000 });
    assert.equal(result.error, undefined); assert.equal(result.stderr, '');
    return JSON.parse(result.stdout);
  };
  return { ...ready, directory, invoke, context: { configDir: ready.configDir, sessionId: ready.sessionId },
    events: async () => (await fs.readFile(path.join(directory, 'events.jsonl'), 'utf8')).trim().split('\n').filter(Boolean).map(JSON.parse),
    state: async () => JSON.parse(await fs.readFile(path.join(directory, 'editor-state.json'), 'utf8')) };
}

test('explicit editor preparation recognizes a real placeholder; screen/probe remain zero-key operations', { skip: process.platform !== 'win32' }, async t => {
  const env = await fixture(t, 'placeholder');
  const before = await env.state();
  assert.equal(env.invoke({ operation: 'screen' }).code, 'SCREEN_CAPTURED');
  assert.equal(env.invoke({ operation: 'probe', requireEmptyInput: true }).code, 'INPUT_NOT_EMPTY');
  assert.equal((await env.events()).length, 0);
  const checked = env.invoke({ operation: 'check-editor', editorContext: env.context });
  assert.equal(checked.code, 'EDITOR_READY', JSON.stringify(checked)); assert.equal(checked.editorEventsWritten, 2);
  assert.equal((await env.events()).filter(item => item.down).map(item => item.virtualKey).join(','), '69');
  assert.deepEqual(await settled(env, before), before);
  assert.equal(await fs.readFile(env.sessionFile, 'utf8'), '');
  const text = 'owned fixture first task';
  const sent = env.invoke({ operation: 'send', requireEmptyInput: true, editorContext: env.context, text, submit: true });
  assert.equal(sent.code, 'INPUT_QUEUED');
  const transcript = await until(async () => { const content = await fs.readFile(env.sessionFile, 'utf8'); return content.trim() && content; });
  assert.equal(JSON.parse(transcript.trim().split('\n')[0]).message.content, text);
});

test('the same Try text entered as a real draft is preserved and its original caret is restored', { skip: process.platform !== 'win32' }, async t => {
  const env = await fixture(t, 'draft'), before = await env.state();
  const checked = env.invoke({ operation: 'check-editor', editorContext: env.context });
  assert.equal(checked.code, 'INPUT_NOT_EMPTY', JSON.stringify(checked)); assert.equal(checked.editorCursorRestored, true);
  assert.deepEqual(await settled(env, before), before);
  assert.deepEqual((await env.events()).filter(item => item.down).map(item => item.virtualKey), [69, 65]);
  assert.equal(await fs.readFile(env.sessionFile, 'utf8'), '');
});

test('natural-language and wide-character suggestions are distinguished from identical same-colour real drafts by caret movement', { skip: process.platform !== 'win32' }, async t => {
  for (const text of ['Read the project overview and continue', '先读项目说明，然后检查目录', '检查 README 和中文路径 😀']) {
    const suggested = await fixture(t, 'placeholder', ['--editor-text', text]), before = await suggested.state();
    assert.equal(suggested.invoke({ operation: 'probe', requireEmptyInput: true }).code, 'INPUT_NOT_EMPTY');
    assert.equal((await suggested.events()).length, 0);
    const checked = suggested.invoke({ operation: 'check-editor', editorContext: suggested.context });
    assert.equal(checked.code, 'EDITOR_READY', JSON.stringify(checked));
    assert.equal(checked.editorEventsWritten, 2); assert.deepEqual(await settled(suggested, before), before);
    assert.deepEqual((await suggested.events()).filter(item => item.down).map(item => item.virtualKey), [69]);
    assert.equal(await fs.readFile(suggested.sessionFile, 'utf8'), '');
    const ownedText = 'only this fixture message';
    const sent = suggested.invoke({ operation: 'send', requireEmptyInput: true, editorContext: suggested.context, text: ownedText, submit: true });
    assert.equal(sent.code, 'INPUT_QUEUED', JSON.stringify(sent));
    const transcript = await until(async () => { const content = await fs.readFile(suggested.sessionFile, 'utf8'); return content.trim() && content; });
    assert.equal(JSON.parse(transcript.trim().split('\n')[0]).message.content, ownedText);
    assert.equal((await suggested.events()).filter(item => item.down && item.virtualKey === 69 && item.controlKeyState === 8).length, 2,
      'send independently checks the current editor; prior readiness is not reused');

    const draft = await fixture(t, 'draft', ['--editor-text', text]), original = await draft.state();
    assert.equal(original.attributes, before.attributes); assert.equal(original.displayText, before.displayText);
    const declined = draft.invoke({ operation: 'check-editor', editorContext: draft.context });
    assert.equal(declined.code, 'INPUT_NOT_EMPTY', JSON.stringify(declined)); assert.equal(declined.editorCursorRestored, true);
    assert.deepEqual(await settled(draft, original), original);
    assert.deepEqual((await draft.events()).filter(item => item.down).map(item => item.virtualKey), [69, 65]);
    assert.equal(await fs.readFile(draft.sessionFile, 'utf8'), '');
  }
});

test('accepted suggestions and mid-draft carets remain untouched without preparation keys', { skip: process.platform !== 'win32' }, async t => {
  for (const caret of ['-1', '3']) {
    const env = await fixture(t, 'draft', ['--editor-text', '已接受的中文建议和 README', '--editor-caret', caret]), before = await env.state();
    const checked = env.invoke({ operation: 'check-editor', editorContext: env.context });
    assert.equal(checked.code, 'INPUT_NOT_EMPTY'); assert.deepEqual(await settled(env, before), before);
    assert.equal((await env.events()).length, 0); assert.equal(await fs.readFile(env.sessionFile, 'utf8'), '');
  }
});

test('natural-language suggestion reflow or concurrent edits never trigger text, Return, or restoration guesses', { skip: process.platform !== 'win32' }, async t => {
  const env = await fixture(t, 'placeholder', ['--editor-text', '先核对当前目录', '--editor-change-on-end']);
  const checked = env.invoke({ operation: 'check-editor', editorContext: env.context });
  assert.equal(checked.code, 'EDITOR_CHECK_UNKNOWN'); assert.equal(checked.uncertain, true);
  const events = await env.events(); assert.ok(events.length > 0);
  assert.ok(events.every(item => item.virtualKey === 69));
  assert.equal((await settled(env, state => state.draft === ' changed')).draft, ' changed'); assert.equal(await fs.readFile(env.sessionFile, 'utf8'), '');
});

test('a genuine draft with trailing spaces is preserved when its end exceeds the visible text boundary', { skip: process.platform !== 'win32' }, async t => {
  const env = await fixture(t, 'draft', ['--editor-text', '真实草稿包含尾随空格   ']), before = await env.state();
  const checked = env.invoke({ operation: 'check-editor', editorContext: env.context });
  assert.equal(checked.code, 'EDITOR_CHECK_UNKNOWN'); assert.equal(checked.uncertain, true);
  assert.equal((await env.state()).draft, before.draft);
  assert.deepEqual((await env.events()).filter(item => item.down).map(item => item.virtualKey), [69]);
  assert.equal(await fs.readFile(env.sessionFile, 'utf8'), '');
});

test('reading the CLI status record never blocks the CLI rewriting it in place or removing it on exit', { skip: process.platform !== 'win32' }, async t => {
  await fs.mkdir(temporaryRoot, { recursive: true });
  const directory = await fs.mkdtemp(path.join(temporaryRoot, 'shared-read-'));
  t.after(async () => { const real = await fs.realpath(directory), relative = path.relative(await fs.realpath(temporaryRoot), real); assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative)); await fs.rm(real, { recursive: true, force: true }); });
  const script = String.raw`
import importlib.util, os, sys
spec = importlib.util.spec_from_file_location('bridge', sys.argv[1]); b = importlib.util.module_from_spec(spec); spec.loader.exec_module(b)
record = os.path.join(sys.argv[2], '1234.json')
def write(text):
    with open(record, 'w') as stream: stream.write(text)
write('{"status":"idle"}')
with b.open_shared_read(record) as stream:
    write('{"status":"busy"}')  # the CLI's fs.writeFile rewrites the record in place
    assert stream.read() == b'{"status":"busy"}'
    os.remove(record)  # the CLI unlinks its record on exit
write('{"status":"idle"}')
try:
    with open(record) as plain: os.remove(record)
    raise AssertionError('plain open unexpectedly allowed the removal')
except PermissionError: pass
os.remove(record)
b.os.path.expanduser = lambda value: sys.argv[2]
os.makedirs(os.path.join(sys.argv[2], 'sessions'))
try:
    b.editor_policy({'pid': 1234, 'expectedCreatedAt': '1', 'editorContext': {'configDir': sys.argv[2], 'sessionId': 'x'}})
    raise AssertionError('a removed record was accepted')
except b.BridgeError as failure: assert failure.code == 'EDITOR_STATUS_NOT_IDLE', failure.code
print('shared read verified')
`;
  const result = spawnSync(python, ['-I', '-B', '-c', script, helper, directory], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
  assert.equal(result.status, 0, result.stderr);
});

test('candidate recognition rejects zero-width text, clipped views, missing borders and multi-line composers before keys', () => {
  const script = String.raw`
import importlib.util,sys
spec=importlib.util.spec_from_file_location('bridge',sys.argv[1]); b=importlib.util.module_from_spec(spec);spec.loader.exec_module(b)
def frame(body='建议文字',x=2):
    lines=['─'*80,'> '+body,'─'*80]
    return dict(text='\n'.join(lines),cursor=dict(x=x,y=1),clipped=False,columns=80,rows=3,rowEndColumns=[80,2+len(body)*2,80])
assert b.is_framed_suggestion_candidate(frame())
assert b.is_framed_suggestion_candidate(frame('Try "read code"'))
assert not b.is_framed_suggestion_candidate(frame('   '))
cases=[frame('\u0301\u0302'),frame('\u1160\u1161'),frame('\u200b'),frame('\u2060'),frame('suggestion',3),
       dict(frame(),clipped=True),dict(frame(),text='> suggestion'),
       dict(frame(),text='─'*80+'\n> first\nsecond\n'+'─'*80,rows=4),
       dict(frame(),text='─'*80+'\n> \nsecond\n'+'─'*80,rows=4),
       dict(frame(),text='────\n> suggestion\n────'),
       dict(frame(),rowEndColumns=[80,90,80])]
keys=[]
b.capture_screen=lambda *args:current
b.editor_key=lambda *args:keys.append(args)
for current in cases:
    assert not b.is_framed_suggestion_candidate(current),current
    try:b.check_editor(None,1,2,3,{},set())
    except b.BridgeError as e:assert e.code in ('INPUT_NOT_EMPTY','INPUT_READINESS_UNKNOWN'),e.code
    else:raise AssertionError('invalid candidate accepted')
assert keys==[]
print('candidate frame boundaries verified')
`;
  const result = spawnSync(python, ['-I','-B','-c',script,helper], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
  assert.equal(result.status, 0, result.stderr);
});

test('unconsumed editor keys and concurrent changes stop without text, Return or additional recovery keys', { skip: process.platform !== 'win32' }, async t => {
  for (const flag of ['--editor-no-consume', '--editor-change-on-end']) {
    const env = await fixture(t, 'placeholder', [flag]);
    const checked = env.invoke({ operation: 'check-editor', editorContext: env.context });
    assert.equal(checked.code, 'EDITOR_CHECK_UNKNOWN', JSON.stringify(checked)); assert.equal(checked.uncertain, true);
    const events = await env.events();
    assert.ok(events.every(item => item.virtualKey === 69));
    assert.equal(await fs.readFile(env.sessionFile, 'utf8'), '');
  }
});

test('any account keybindings file blocks editor movement before a key is queued', { skip: process.platform !== 'win32' }, async t => {
  const env = await fixture(t, 'placeholder');
  await fs.writeFile(path.join(env.configDir, 'keybindings.json'), '{}');
  const checked = env.invoke({ operation: 'check-editor', editorContext: env.context });
  assert.equal(checked.code, 'KEYBINDINGS_CUSTOMIZED'); assert.equal((await env.events()).length, 0);
  assert.equal(await fs.readFile(env.sessionFile, 'utf8'), '');
});

test('busy native editor preparation permits verified empty input and preserves a real draft', { skip: process.platform !== 'win32' }, async t => {
  for (const mode of ['placeholder', 'draft']) {
    const env = await fixture(t, mode);
    const file = path.join(env.configDir, 'sessions', env.pid + '.json');
    const registry = JSON.parse(await fs.readFile(file, 'utf8'));
    await fs.writeFile(file, JSON.stringify({ ...registry, status: 'busy' }));
    const before = await env.state();
    const checked = env.invoke({ operation: 'check-editor', editorContext: env.context, allowBusyInput: true });
    assert.equal(checked.code, mode === 'placeholder' ? 'EDITOR_READY' : 'INPUT_NOT_EMPTY', JSON.stringify(checked));
    assert.deepEqual(await settled(env, before), before);
    assert.equal(await fs.readFile(env.sessionFile, 'utf8'), '');
    if (mode === 'draft') continue;
    const sent = env.invoke({ operation: 'send', text: 'busy fixture correction', submit: true, requireEmptyInput: true, editorContext: env.context, allowBusyInput: true });
    assert.equal(sent.code, 'INPUT_QUEUED', JSON.stringify(sent));
    const content = await until(async () => { const text = await fs.readFile(env.sessionFile, 'utf8'); return text.trim() && text; });
    assert.equal(JSON.parse(content.trim().split('\n')[0]).message.content, 'busy fixture correction');
    assert.equal((await env.events()).filter(event => event.down && event.virtualKey === 13).length, 1);
  }
});

test('a "shell" registry status (idle REPL with a background bash task) follows the idle editor rules; other unknown states stay rejected', { skip: process.platform !== 'win32' }, async t => {
  for (const status of ['shell', 'exited']) {
    const env = await fixture(t, 'placeholder');
    const file = path.join(env.configDir, 'sessions', env.pid + '.json');
    const registry = JSON.parse(await fs.readFile(file, 'utf8'));
    await fs.writeFile(file, JSON.stringify({ ...registry, status }));
    const checked = env.invoke({ operation: 'check-editor', editorContext: env.context });
    if (status !== 'shell') {
      assert.equal(checked.code, 'EDITOR_STATUS_NOT_IDLE', JSON.stringify(checked)); assert.equal((await env.events()).length, 0);
      assert.equal(env.invoke({ operation: 'send', text: 'must not send', submit: true, requireEmptyInput: true, editorContext: env.context }).code, 'EDITOR_STATUS_NOT_IDLE');
      assert.equal((await env.events()).length, 0); assert.equal(await fs.readFile(env.sessionFile, 'utf8'), '');
      continue;
    }
    assert.equal(checked.code, 'EDITOR_READY', JSON.stringify(checked));
    const sent = env.invoke({ operation: 'send', text: 'background shell fixture task', submit: true, requireEmptyInput: true, editorContext: env.context });
    assert.equal(sent.code, 'INPUT_QUEUED', JSON.stringify(sent));
    const content = await until(async () => { const text = await fs.readFile(env.sessionFile, 'utf8'); return text.trim() && text; });
    assert.equal(JSON.parse(content.trim().split('\n')[0]).message.content, 'background shell fixture task');
    assert.equal((await env.events()).filter(event => event.down && event.virtualKey === 13).length, 1);
  }
});

test('busy native permission never authorizes a question screen, waiting registry or arbitrary operation', { skip: process.platform !== 'win32' }, async t => {
  const env = await fixture(t, 'placeholder');
  const file = path.join(env.configDir, 'sessions', env.pid + '.json');
  const registry = JSON.parse(await fs.readFile(file, 'utf8'));
  await fs.writeFile(file, JSON.stringify({ ...registry, status: 'waiting' }));
  const checked = env.invoke({ operation: 'check-editor', editorContext: env.context, allowBusyInput: true });
  assert.equal(checked.ok, false); assert.equal((await env.events()).length, 0);
  assert.equal(env.invoke({ operation: 'screen', allowBusyInput: true }).code, 'INVALID_BUSY_INPUT_GUARD');
  assert.equal(env.invoke({ operation: 'send', text: 'must not send', submit: true, editorContext: env.context, allowBusyInput: true }).code, 'INVALID_BUSY_INPUT_GUARD');
  assert.equal((await env.events()).length, 0);
});
