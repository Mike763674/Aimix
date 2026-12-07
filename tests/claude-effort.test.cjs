'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { ClaudeDirectControlSession } = require('../bridge/claude-direct-control-session.cjs');
const { EFFORT_LEVELS, parseEffortResult, effortConfirmation } = require('../bridge/claude-effort.cjs');

const binding = { profileId: 'pal-cli-lab', phase: 'read-only', pid: 321, createdAt: '134000000000000321',
  executable: 'D:\\SyntheticPal\\bin\\claude.exe', configDir: 'D:\\SyntheticPal\\config',
  sessionFile: 'D:\\SyntheticPal\\config\\projects\\fixture\\00000000-0000-4000-8000-000000000321.jsonl',
  sessionId: '00000000-0000-4000-8000-000000000321' };
const identity = () => ({ ok: true, pid: binding.pid, identity: { exe: binding.executable, createdAt: binding.createdAt }, consolePids: [321] });
const editor = '─'.repeat(80) + '\n❯ \n' + '─'.repeat(80);
const resultScreen = (level, result = 'Set effort level to ' + level + (level === 'max' ? ' (session only)' : '')) =>
  ({ text: '❯ /effort ' + level + '\n  ⎿ ' + result + '\n' + editor, columns: 80, rows: 5, clipped: false, cursor: { x: 2, y: 3 } });
const warningScreen = level => ({ text: ['Change effort level?', '',
  'This conversation is cached for the current effort level.', 'Switching to ' + level + ' means the full history gets re-read on',
  'the next request.', '> 1. Yes, switch to ' + level, '  2. No, go back'].join('\n'),
  columns: 120, rows: 7, clipped: false, cursor: { x: 0, y: 5 } });

async function temporary(t) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'aimix-effort-test-')));
  t.after(async () => {
    const relative = path.relative(await fs.realpath(os.tmpdir()), root);
    assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative));
    await fs.rm(root, { recursive: true, force: true });
  });
  return root;
}

function harness(root, state = { status: 'idle', screen: { text: editor, columns: 80, rows: 3, clipped: false, cursor: { x: 2, y: 1 } } }) {
  const calls = [];
  const session = new ClaudeDirectControlSession(binding, { projectRoot: root, autoPoll: false, panelAttempts: state.cache ? 3 : 1, panelWait: async () => {},
    control: { approvedConsolePids: [321], receiptDirectory: path.join(root, '.aimix-local', 'control-receipts') },
    validateSelection: async () => binding, identify: async () => identity(),
    readRegistry: async () => ({ pid: 321, sessionId: binding.sessionId, status: state.status }),
    createReader: () => ({ readNew: async () => ({ events: [], warnings: [], reset: false }), close: async () => {} }),
    invokeNative: async request => {
      calls.push(request);
      if (request.operation === 'probe') {
        if (request.requireEmptyInput && state.ghostVisible) throw Object.assign(new Error('suggestion'), { code: 'INPUT_NOT_EMPTY' });
        return { ...identity(), code: 'PROBE_OK' };
      }
      if (request.operation === 'screen') return { ...identity(), code: 'SCREEN_CAPTURED', acknowledged: false, screen: state.screen };
      if (request.operation === 'effort-confirm') {
        assert.ok(effortConfirmation(state.screen, request.level));
        state.screen = resultScreen(request.level); state.status = 'idle';
        return { ...identity(), code: 'EFFORT_CONFIRM_QUEUED', acknowledged: false, eventsWritten: 2, submitted: true };
      }
      assert.equal(request.operation, 'send'); assert.equal(request.requireEmptyInput, true);
      const level = request.text.slice('/effort '.length);
      assert.ok(EFFORT_LEVELS.includes(level));
      if (!state.unknown) {
        state.screen = state.cache ? warningScreen(level) : resultScreen(level, state.reject ? 'This model does not support effort' : state.clamp ? 'Set effort to high' : undefined);
        if (state.ghostAfter && !state.cache) { state.screen.text = state.screen.text.replace('\n❯ \n', '\n❯ 继续检查项目中的问题\n'); state.ghostVisible = true; }
        if (state.cache) state.status = 'waiting';
      }
      return { ...identity(), code: 'INPUT_QUEUED', eventsWritten: (request.text.length + 1) * 2, submitted: true, acknowledged: false };
    } });
  return { session, state, calls, writes: () => calls.filter(call => call.operation === 'send') };
}

test('effort parser requires a fresh exact command echo and local confirmation, never an old result', () => {
  const screen = resultScreen('max');
  assert.equal(parseEffortResult(screen, 'max', editor).level, 'max');
  assert.equal(parseEffortResult(screen, 'max', screen.text), null);
  assert.equal(parseEffortResult(screen, 'high', editor), null);
  assert.equal(parseEffortResult({ ...screen, text: screen.text.replace('/effort max', '/usage') }, 'max', editor), null);
  assert.equal(parseEffortResult(resultScreen('max', 'Set effort to high'), 'max', editor).limited, true);
  assert.equal(parseEffortResult(resultScreen('max', 'This model does not support effort'), 'max', editor).rejected, true);
});

test('effort max uses one exact local command, persists real confirmation, and deduplicates', async t => {
  const root = await temporary(t), env = harness(root);
  await env.session.initialize();
  const set = await env.session.command({ command: 'effort', level: 'max', requestId: 'effort-max-001' });
  assert.equal(set.code, 'EFFORT_CHANGED'); assert.equal(set.applied, true);
  assert.equal(set.control.effort.level, 'max'); assert.equal(set.control.effort.confirmed, true);
  assert.equal(set.control.effort.sessionOnly, true); assert.equal(set.control.state, 'ready');
  assert.equal(set.control.panel, undefined); assert.equal(env.session.readEvents().events.length, 0);
  assert.equal((await env.session.command({ command: 'effort', level: 'max', requestId: 'effort-max-001' })).applied, true);
  assert.equal(env.writes().length, 1);
  await assert.rejects(env.session.command({ command: 'effort', level: 'high', requestId: 'effort-max-001' }), { code: 'REQUEST_ID_CONFLICT' });
  await env.session.close();
  const next = harness(root, env.state);
  try {
    await next.session.initialize(); assert.equal(next.session.info().control.effort.level, 'max');
    assert.equal(next.session.info().control.effort.confirmed, true); assert.equal(next.writes().length, 0);
  } finally { await next.session.close(); }
});

test('rejected or model-limited effort is reported from the actual CLI response without inventing max', async t => {
  const env = harness(await temporary(t));
  try {
    await env.session.initialize(); env.state.reject = true;
    const rejected = await env.session.command({ command: 'effort', level: 'max', requestId: 'effort-reject-001' });
    assert.equal(rejected.applied, false); assert.equal(rejected.code, 'EFFORT_NOT_SUPPORTED');
    assert.equal(rejected.control.state, 'ready'); assert.equal(rejected.effort.confirmed, false);
    env.state.reject = false; env.state.clamp = true;
    const limited = await env.session.command({ command: 'effort', level: 'max', requestId: 'effort-limited-002' });
    assert.equal(limited.code, 'EFFORT_LIMITED'); assert.equal(limited.effort.level, 'high');
    assert.equal(limited.effort.limited, true);
  } finally { await env.session.close(); }
});

test('effort invalid, busy and unresolved states are not sent; an unknown response survives restart without replay', async t => {
  const root = await temporary(t), env = harness(root);
  await env.session.initialize();
  await assert.rejects(env.session.command({ command: 'effort', level: 'max && shell', requestId: 'invalid-level-001' }), { code: 'INVALID_EFFORT_LEVEL' });
  env.state.status = 'busy';
  await assert.rejects(env.session.command({ command: 'effort', level: 'max', requestId: 'busy-level-001' }), { code: 'PAL_NOT_IDLE' });
  assert.equal(env.writes().length, 0);
  env.state.status = 'idle'; env.state.unknown = true;
  await assert.rejects(env.session.send('/effort max', 'effort-unknown-001'), { code: 'CONTROL_OUTCOME_UNKNOWN' });
  assert.equal(env.session.info().control.effort.confirmed, false);
  assert.equal(env.writes().length, 1); await env.session.close();
  const next = harness(root, env.state);
  try {
    await next.session.initialize(); assert.equal(next.session.info().control.state, 'unknown');
    await assert.rejects(next.session.command({ command: 'effort', level: 'max', requestId: 'effort-unknown-001' }), { code: 'CONTROL_OUTCOME_UNKNOWN' });
    await next.session.acknowledge({ requestId: 'effort-unknown-001' });
    assert.equal(next.session.info().control.state, 'ready'); assert.equal(next.writes().length, 0);
    assert.equal(next.session.info().control.effort.confirmed, false);
  } finally { await next.session.close(); }
});

test('the exact same-level cache confirmation is accepted once inside a new effort command', async t => {
  const env = harness(await temporary(t), { status: 'idle', screen: resultScreen('high'), cache: true });
  try {
    await env.session.initialize();
    const result = await env.session.command({ command: 'effort', level: 'max', requestId: 'effort-cache-new' });
    assert.equal(result.code, 'EFFORT_CHANGED'); assert.equal(result.effort.level, 'max');
    assert.equal(env.writes().length, 1); assert.equal(env.calls.filter(call => call.operation === 'effort-confirm').length, 1);
    assert.equal(result.control.state, 'ready');
  } finally { await env.session.close(); }
});

test('an old unknown effort command can explicitly finish its exact cached confirmation without resending text', async t => {
  const root = await temporary(t), first = harness(root);
  await first.session.initialize(); first.state.unknown = true;
  await assert.rejects(first.session.command({ command: 'effort', level: 'max', requestId: 'effort-cache-original' }), { code: 'CONTROL_OUTCOME_UNKNOWN' });
  await first.session.close(); first.state.status = 'waiting'; first.state.screen = warningScreen('max');
  const next = harness(root, first.state);
  try {
    await next.session.initialize();
    assert.equal(next.session.info().capabilities.confirmEffort, true);
    assert.equal(next.session.info().control.effort.requestId, 'effort-cache-original');
    await assert.rejects(next.session['confirm-effort']({ requestId: 'confirm-wrong', effortRequestId: 'different' }), { code: 'EFFORT_CONFIRMATION_UNAVAILABLE' });
    const result = await next.session['confirm-effort']({ requestId: 'confirm-exact', effortRequestId: 'effort-cache-original' });
    assert.equal(result.action, 'confirm-effort'); assert.equal(result.applied, true); assert.equal(result.effort.level, 'max');
    assert.equal(next.writes().length, 0); assert.equal(next.calls.filter(call => call.operation === 'effort-confirm').length, 1);
    assert.equal(await next.session.cancelled('effort-cache-original'), true);
    assert.equal((await next.session['confirm-effort']({ requestId: 'confirm-exact', effortRequestId: 'effort-cache-original' })).deduplicated, true);
    assert.equal(next.calls.filter(call => call.operation === 'effort-confirm').length, 1);
  } finally { await next.session.close(); }
});

test('native effort confirmation only recognizes the chosen level and never accepts another permission prompt', () => {
  const warning = warningScreen('max');
  assert.equal(effortConfirmation(warning, 'max').selected, 'yes');
  assert.equal(effortConfirmation(warning, 'high'), null);
  const script = String.raw`
import importlib.util,json,sys
spec=importlib.util.spec_from_file_location('bridge',sys.argv[1]); b=importlib.util.module_from_spec(spec);spec.loader.exec_module(b)
screen=json.loads(sys.argv[2]); assert b._effort_layout.confirmation(screen,'max')['selected']=='yes'
assert b._effort_layout.confirmation(screen,'high') is None
bad=dict(screen,text=screen['text'].replace('Change effort level?','Allow this command?'))
assert b._effort_layout.confirmation(bad,'max') is None
calls=[]
b.check_identity=lambda *args: None
b.check_console=lambda *args: None
b.editor_policy=lambda *args: None
b.editor_queue_count=lambda *args: 0
b.capture_screen=lambda *args:screen
b.queue_input=lambda *args: calls.append('return') or dict(eventsWritten=2,submitted=True)
request=dict(pid=321,expectedExe='fixture',expectedCreatedAt='1',level='max')
assert b.confirm_effort(None,1,2,3,request,{321})['eventsWritten']==2
assert calls==['return']
request['level']='high'
try:b.confirm_effort(None,1,2,3,request,{321})
except b.BridgeError as e:assert e.code=='EFFORT_CONFIRMATION_MISMATCH'
else:raise AssertionError('wrong level confirmed')
assert calls==['return']
print('exact effort confirmation verified')
`;
  const result = spawnSync('python', ['-I','-B','-c',script,path.join(__dirname,'../bridge/native/console_bridge.py'),JSON.stringify(warning)], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
  assert.equal(result.status, 0, result.stderr);
});

test('effort confirmation can observe a natural-language suggestion without typing into it', async t => {
  const env = harness(await temporary(t), { status: 'idle', screen: { text: editor, columns: 80, rows: 3, clipped: false, cursor: { x: 2, y: 1 } }, ghostAfter: true });
  try {
    await env.session.initialize();
    const result = await env.session.command({ command: 'effort', level: 'max', requestId: 'effort-ghost-return' });
    assert.equal(result.applied, true); assert.equal(result.control.effort.level, 'max'); assert.equal(result.control.state, 'ready');
    assert.equal(env.writes().length, 1);
    assert.equal(env.calls.some(call => call.operation === 'check-editor'), false);
  } finally { await env.session.close(); }
});
