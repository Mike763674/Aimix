'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const { ClaudeDirectControlSession } = require('../bridge/claude-direct-control-session.cjs');
const { parseUsagePanel, isUsagePanel, usagePanelError, isObservedEditorFrame } = require('../bridge/claude-local-panel.cjs');

const screen = () => ({ text: ['Settings  Status  Config  Usage  Stats', '', 'Current session', '████ 17% used', 'Resets 7:40pm (Etc/UTC)', '',
  'Current week (all models)', '████ 65% used', 'Resets Oct 29, 6am (Etc/UTC)', '', 'Esc to cancel'].join('\n'),
  columns: 80, rows: 11, clipped: false, cursor: { x: 26, y: 0 } });
const refreshErrorScreen = () => ({ text: ['', 'previous response', '▔'.repeat(80), '   Settings  Status   Config   Usage   Stats', '',
  '   Current session', '   █████ 17% used', '   Resets 7:40pm (Etc/UTC)', '',
  '   Current week (all models)', '   █████ 64% used', '   Resets Oct 29, 6am (Etc/UTC)', '',
  '   Could not refresh usage data', '', '   r to retry · Esc to cancel'].join('\n'),
  columns: 240, rows: 16, clipped: true, cursor: { x: 31, y: 3 } });
const overviewScreen = () => ({ text: ['   Settings  Status   Config   Usage   Stats', '', '   Session', '',
  '   Total cost:            $0.1187', '   Total duration (API):  15s', '   Total duration (wall): 2m 36s', '',
  '   Current session', '                        0% used', '   Resets 10:49am (Etc/UTC)', '',
  '   Current week (all models)', '   █████                  65% used', '   Resets Oct 29, 5:59am (Etc/UTC)', '',
  "   What's contributing to your limits usage?", '   Last 24h · independent characteristics', '   93% of your usage was at max effort      ↓'].join('\n'),
  columns: 120, rows: 19, clipped: false, cursor: { x: 31, y: 0 } });
const binding = { profileId: 'pal-cli-lab', phase: 'read-only', pid: 321, createdAt: '134000000000000321',
  executable: 'D:\\SyntheticPal\\bin\\claude.exe', configDir: 'D:\\SyntheticPal\\config',
  sessionFile: 'D:\\SyntheticPal\\config\\projects\\fixture\\00000000-0000-4000-8000-000000000321.jsonl',
  sessionId: '00000000-0000-4000-8000-000000000321' };
const snapshot = () => ({ ok: true, pid: binding.pid, identity: { exe: binding.executable, createdAt: binding.createdAt }, consolePids: [321] });

async function project(t) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'aimix-usage-test-')));
  t.after(async () => {
    const relative = path.relative(await fs.realpath(os.tmpdir()), root);
    assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative));
    assert.match(path.basename(root), /^aimix-usage-test-/);
    await fs.rm(root, { recursive: true, force: true });
  });
  return root;
}

function harness(root, state = { status: 'idle', visible: false, noOpen: false }) {
  const calls = [];
  const session = new ClaudeDirectControlSession(binding, { projectRoot: root, autoPoll: false, panelAttempts: 1,
    control: { approvedConsolePids: [321], receiptDirectory: path.join(root, '.aimix-local', 'control-receipts') },
    validateSelection: async () => binding, identify: async () => snapshot(),
    readRegistry: async () => ({ pid: 321, sessionId: binding.sessionId, status: state.status }),
    createReader: () => ({ readNew: async () => ({ events: [], warnings: [], reset: false }), close: async () => {} }),
    invokeNative: async request => {
      calls.push(request);
      if (request.operation === 'probe') {
        if (request.requireEmptyInput && state.draft) throw Object.assign(new Error('draft'), { code: 'INPUT_NOT_EMPTY' });
        if (request.requireEmptyInput && !state.visible && state.placeholder) throw Object.assign(new Error('placeholder'), { code: 'INPUT_NOT_EMPTY' });
        if (request.requireEmptyInput && state.visible) throw Object.assign(new Error('panel'), { code: 'INPUT_READINESS_UNKNOWN' });
        return { ...snapshot(), code: 'PROBE_OK' };
      }
      if (request.operation === 'screen') return { ...snapshot(), code: 'SCREEN_CAPTURED', acknowledged: false,
        screen: state.visible ? (state.overview ? overviewScreen() : state.refreshError ? refreshErrorScreen() : state.loading ? { ...screen(), text: 'Settings  Status  Config  Usage  Stats\nLoading usage...\nEsc to cancel' } : screen()) : state.placeholder ?
          { text: '─'.repeat(80) + '\n> ' + (typeof state.placeholder === 'string' ? state.placeholder : 'Try "explain this code"') + '\n' + '─'.repeat(80), columns: 80, rows: 3, clipped: false, cursor: { x: 2, y: 1 } } : { text: '> ', columns: 80, rows: 1, clipped: false, cursor: { x: 2, y: 0 } } };
      if (request.operation === 'send') {
        assert.equal(request.text, '/usage'); assert.equal(request.requireEmptyInput, true);
        if (!state.noOpen) { state.visible = true; state.status = 'waiting'; }
        return { ...snapshot(), code: 'INPUT_QUEUED', eventsWritten: 14, submitted: true, acknowledged: false };
      }
      assert.equal(request.operation, 'stop'); assert.equal(request.requireUsagePanel, true);
      state.visible = false; state.status = 'idle';
      return { ...snapshot(), code: 'STOP_QUEUED', eventsWritten: 2, acknowledged: false };
    } });
  return { session, state, calls, inputs: () => calls.filter(item => ['send', 'stop'].includes(item.operation)) };
}

test('usage parsing uses named sections and exact focused tab, retaining reset labels', () => {
  const result = parseUsagePanel(screen());
  assert.deepEqual(result.session, { usedPercent: 17, remainingPercent: 83, resetText: '7:40pm (Etc/UTC)' });
  assert.equal(result.week.remainingPercent, 35);
  const loading = { ...screen(), text: 'Settings  Status  Config  Usage  Stats\nLoading usage...\nEsc to cancel' };
  assert.equal(isUsagePanel(loading), true); assert.equal(parseUsagePanel(loading), null);
  assert.equal(isUsagePanel({ ...loading, cursor: { x: 18, y: 0 } }), false);
  for (const changed of [{ cursor: { x: 2, y: 3 } }, { text: screen().text.replace('Current session', 'Previous session') },
    { text: screen().text.replace('17% used', '170% used') }, { text: screen().text.replace('Esc to cancel', '') }]) {
    assert.equal(parseUsagePanel({ ...screen(), ...changed }), null);
  }
});

test('scrollable Usage overview is recognized with the footer outside the terminal viewport', () => {
  const actualLayout = overviewScreen();
  assert.equal(isUsagePanel(actualLayout), true);
  assert.equal(parseUsagePanel(actualLayout).session.remainingPercent, 100);
  assert.equal(parseUsagePanel(actualLayout).week.remainingPercent, 35);
  assert.equal(isUsagePanel({ ...actualLayout, cursor: { x: 22, y: 0 } }), false);
  assert.equal(isUsagePanel({ ...actualLayout, text: actualLayout.text.replace('Total duration (API):', 'Earlier duration:') }), false);
  assert.equal(isUsagePanel({ ...actualLayout, text: actualLayout.text.replace('Current week (all models)', 'Prior week') }), false);
});

test('explicit close recovers a persisted unknown Usage command without reissuing it or requiring review first', async t => {
  const root = await project(t), state = { status: 'idle', visible: false, noOpen: true, overview: true }, first = harness(root, state);
  await first.session.initialize();
  await assert.rejects(first.session.command({ command: 'usage', requestId: 'usage-scrolled-unknown' }), { code: 'CONTROL_OUTCOME_UNKNOWN' });
  await first.session.close();
  state.visible = true; state.status = 'waiting';
  const next = harness(root, state);
  try {
    await next.session.initialize();
    assert.equal(next.session.info().control.state, 'unknown');
    assert.equal(next.session.info().capabilities.closePanel, true);
    const result = await next.session['close-panel']({ requestId: 'usage-scrolled-close', panelRequestId: 'usage-scrolled-unknown' });
    assert.equal(result.code, 'LOCAL_PANEL_CLOSED');
    assert.equal(result.control.state, 'ready');
    assert.equal(result.capabilities.write, true);
    assert.deepEqual(next.inputs().map(item => item.operation), ['stop']);
    assert.equal(await next.session.cancelled('usage-scrolled-unknown'), true);
    await assert.rejects(next.session.command({ command: 'usage', requestId: 'usage-scrolled-unknown' }), { code: 'REQUEST_CANCELLED' });
  } finally { await next.session.close(); }
});

test('closing a usage modal can observe the returned Try editor without injecting preparation keys', async t => {
  const env = harness(await project(t));
  try {
    await env.session.initialize(); await env.session.command({ command: 'usage', requestId: 'modal-placeholder-open' });
    env.state.placeholder = true;
    const result = await env.session['close-panel']({ requestId: 'modal-placeholder-close', panelRequestId: 'modal-placeholder-open' });
    assert.equal(result.code, 'LOCAL_PANEL_CLOSED'); assert.equal(result.control.state, 'ready');
    assert.equal(env.calls.some(item => item.operation === 'check-editor'), false);
    assert.deepEqual(env.inputs().map(item => item.operation), ['send', 'stop']);
  } finally { await env.session.close(); }
});

test('closing usage recognizes the returned Chinese suggestion frame without a new editor check or repeated Escape', async t => {
  const env = harness(await project(t));
  try {
    await env.session.initialize(); await env.session.command({ command: 'usage', requestId: 'usage-suggestion-open' });
    env.state.placeholder = '先读项目说明，然后继续';
    const result = await env.session['close-panel']({ requestId: 'usage-suggestion-close', panelRequestId: 'usage-suggestion-open' });
    assert.equal(result.code, 'LOCAL_PANEL_CLOSED'); assert.equal(result.control.state, 'ready');
    assert.equal(env.calls.some(item => item.operation === 'check-editor'), false);
    assert.deepEqual(env.inputs().map(item => item.operation), ['send', 'stop']);
  } finally { await env.session.close(); }
});

test('modal-return observation recognizes a complete editor frame but does not claim its content is empty', () => {
  const frame = { text: '─'.repeat(80) + '\n❯ 中文建议或真实草稿\n' + '─'.repeat(80), columns: 80, rows: 3, clipped: false, cursor: { x: 2, y: 1 } };
  assert.equal(isObservedEditorFrame(frame), true);
  for (const invalid of [{ ...frame, clipped: true }, { ...frame, cursor: { x: 8, y: 1 } }, { ...frame, text: '❯ 中文建议' }, { ...frame, text: frame.text.replace('中文建议或真实草稿', '第一行\n第二行') }]) assert.equal(isObservedEditorFrame(invalid), false);
});

test('observed retry footer identifies a focused Usage error panel but invalidates cached percentages', () => {
  const failed = refreshErrorScreen();
  assert.equal(isUsagePanel(failed), true);
  assert.equal(parseUsagePanel(failed), null);
  assert.equal(usagePanelError(failed), 'Could not refresh usage data');
  assert.equal(isUsagePanel({ ...failed, cursor: { x: 22, y: 3 } }), false);
  assert.equal(parseUsagePanel({ ...failed, text: failed.text.replace('Could not refresh usage data', '') }), null);
  assert.equal(parseUsagePanel({ ...failed, text: failed.text.replace('r to retry · Esc to cancel', 'Esc to cancel') }), null);
});

test('usage refresh error survives restart and exact-ID review then closes without retrying usage', async t => {
  const root = await project(t), first = harness(root);
  await first.session.initialize(); await first.session.command({ command: 'usage', requestId: 'usage-error-restart' });
  first.state.refreshError = true;
  const refreshed = await first.session.screen();
  assert.equal(refreshed.panel.usage, null); assert.equal(refreshed.panel.usageError, 'Could not refresh usage data');
  await first.session.close();
  const next = harness(root, first.state);
  try {
    await next.session.initialize();
    assert.equal(next.session.info().control.state, 'panel');
    assert.equal(next.session.info().control.panel.usage, null);
    assert.equal(next.session.info().capabilities.closePanel, true);
    assert.equal(next.inputs().length, 0);
    // Emulate an older service's unconfirmed observation of the same panel.
    next.session.panel.state = 'unknown'; await next.session.persist(); await next.session.flushPersistence();
    await next.session.acknowledge({ requestId: 'usage-error-restart' });
    assert.equal(next.session.info().control.state, 'panel');
    assert.equal(next.session.info().control.panel.usage, null);
    const closed = await next.session['close-panel']({ requestId: 'usage-error-close', panelRequestId: 'usage-error-restart' });
    assert.equal(closed.code, 'LOCAL_PANEL_CLOSED'); assert.equal(next.session.info().control.state, 'ready');
    assert.deepEqual(next.inputs().map(item => item.operation), ['stop']);
  } finally { await next.session.close(); }
});

test('a loading usage panel has no invented percentages and remains closable', async t => {
  const env = harness(await project(t), { status: 'idle', visible: false, loading: true });
  try {
    await env.session.initialize();
    const opened = await env.session.command({ command: 'usage', requestId: 'usage-loading-001' });
    assert.equal(opened.panel.usage, null); assert.equal(opened.capabilities.closePanel, true);
    await env.session['close-panel']({ requestId: 'close-loading-001', panelRequestId: 'usage-loading-001' });
    assert.equal(env.session.info().control.state, 'ready');
  } finally { await env.session.close(); }
});

test('manual Escape is recovered read-only on status change; a restored local draft stays reviewable', async t => {
  const root = await project(t), first = harness(root);
  await first.session.initialize(); await first.session.command({ command: 'usage', requestId: 'manual-panel-001' });
  const captures = first.calls.filter(item => item.operation === 'screen').length;
  await first.session.pump(); await first.session.pump();
  assert.equal(first.calls.filter(item => item.operation === 'screen').length, captures);
  first.state.status = 'idle'; first.state.visible = false;
  await first.session.pump();
  assert.equal(first.session.info().control.state, 'ready'); assert.equal(first.inputs().length, 1);
  await first.session.command({ command: 'usage', requestId: 'manual-panel-002' }); await first.session.close();
  first.state.status = 'idle'; first.state.visible = false; first.state.draft = true;
  const next = harness(root, first.state);
  try {
    await next.session.initialize();
    assert.equal(next.session.info().control.state, 'unknown'); assert.equal(next.session.info().capabilities.acknowledge, true);
    assert.equal(next.session.persistenceFailure, null);
    next.state.draft = false;
    await next.session.acknowledge({ requestId: 'manual-panel-002' });
    assert.equal(next.session.info().control.state, 'ready'); assert.equal(next.inputs().length, 0);
  } finally { await next.session.close(); }
});

test('/usage opens a confirmed local panel without transcript; closing uses a separately guarded Escape', async t => {
  const env = harness(await project(t));
  try {
    await env.session.initialize();
    const opened = await env.session.send('/usage', 'usage-open-001');
    assert.equal(opened.action, 'command'); assert.equal(opened.code, 'LOCAL_COMMAND_PANEL_CONFIRMED');
    assert.equal(opened.panel.usage.session.remainingPercent, 83);
    assert.equal(opened.control.state, 'panel'); assert.equal(opened.executionStatus, 'waiting');
    assert.equal(opened.capabilities.write, false); assert.equal(opened.capabilities.stop, false);
    assert.equal(opened.capabilities.closePanel, true);
    const duplicate = await env.session.command({ command: 'usage', requestId: 'usage-open-001' });
    assert.equal(duplicate.deduplicated, true); assert.equal(env.inputs().length, 1);
    await assert.rejects(env.session.stop({ requestId: 'wrong-stop-001' }), { code: 'LOCAL_PANEL_OPEN' });
    await assert.rejects(env.session['close-panel']({ requestId: 'close-wrong-001', panelRequestId: 'other-panel-id' }), { code: 'PANEL_IDENTITY_MISMATCH' });
    const closed = await env.session['close-panel']({ requestId: 'usage-close-001', panelRequestId: 'usage-open-001' });
    assert.equal(closed.action, 'close-panel'); assert.equal(closed.code, 'LOCAL_PANEL_CLOSED');
    assert.equal(closed.control.state, 'ready'); assert.equal(closed.control.panel, undefined);
    assert.equal(env.inputs().length, 2);
    assert.equal(env.inputs()[1].requireUsagePanel, true);
    assert.equal(env.session.readEvents().events.length, 0);
  } finally { await env.session.close(); }
});

test('service restart restores an open usage panel by reading it without reissuing the command', async t => {
  const root = await project(t), first = harness(root);
  await first.session.initialize(); await first.session.command({ command: 'usage', requestId: 'usage-restart-001' });
  const saved = (await first.session.operationStore.read(binding.sessionId)).value;
  assert.equal(saved.panel.state, 'open'); assert.equal(JSON.stringify(saved).includes('17%'), false);
  await first.session.close();
  const next = harness(root, first.state);
  try {
    await next.session.initialize();
    assert.equal(next.session.info().control.state, 'panel');
    assert.equal(next.session.info().control.panel.usage.week.remainingPercent, 35);
    assert.equal(next.inputs().length, 0);
    const refreshed = await next.session.screen();
    assert.equal(refreshed.panel.requestId, 'usage-restart-001');
    await next.session['close-panel']({ requestId: 'usage-restart-close', panelRequestId: 'usage-restart-001' });
    assert.equal(next.inputs().length, 1);
  } finally { await next.session.close(); }
});

test('unconfirmed local command stays unknown across restart and is only cleared by explicit exact-ID review', async t => {
  const root = await project(t), state = { status: 'idle', visible: false, noOpen: true }, first = harness(root, state);
  await first.session.initialize();
  await assert.rejects(first.session.command({ command: 'usage', requestId: 'usage-unknown-001' }), { code: 'CONTROL_OUTCOME_UNKNOWN' });
  assert.equal(first.session.info().control.state, 'unknown'); await first.session.close();
  const next = harness(root, state);
  try {
    await next.session.initialize();
    await assert.rejects(next.session.command({ command: 'usage', requestId: 'usage-unknown-001' }), { code: 'CONTROL_OUTCOME_UNKNOWN' });
    await assert.rejects(next.session.acknowledge({ requestId: 'wrong-review-001' }), { code: 'ACKNOWLEDGEMENT_STALE' });
    await next.session.acknowledge({ requestId: 'usage-unknown-001' });
    assert.equal(next.session.info().control.state, 'ready'); assert.equal(next.inputs().length, 0);
    await assert.rejects(next.session.command({ command: 'usage', requestId: 'usage-unknown-001' }), { code: 'REQUEST_CANCELLED' });
  } finally { await next.session.close(); }
});

test('only the fixed usage enum is accepted and a task busy state never receives panel Escape', async t => {
  const env = harness(await project(t));
  try {
    await env.session.initialize();
    await assert.rejects(env.session.command({ command: 'usage && shell', requestId: 'bad-command-001' }), { code: 'LOCAL_COMMAND_UNSUPPORTED' });
    assert.throws(() => env.session.send('/login', 'bad-command-002'), { code: 'LOCAL_COMMAND_UNSUPPORTED' });
    await env.session.command({ command: 'usage', requestId: 'usage-busy-001' });
    env.state.status = 'busy';
    await assert.rejects(env.session['close-panel']({ requestId: 'close-busy-001', panelRequestId: 'usage-busy-001' }), { code: 'LOCAL_PANEL_UNCONFIRMED' });
    assert.equal(env.inputs().filter(item => item.operation === 'stop').length, 0);
  } finally { await env.session.close(); }
});

test('native usage guard refuses another focused screen immediately before Escape', { skip: process.platform !== 'win32' }, () => {
  const script = String.raw`
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location('bridge', sys.argv[1])
bridge = importlib.util.module_from_spec(spec); spec.loader.exec_module(bridge)
good = json.loads(sys.argv[2]); assert bridge.assert_usage_panel(good) is True
overview = json.loads(sys.argv[3]); assert bridge.assert_usage_panel(overview) is True
retry = dict(good, text=good['text'].replace('Esc to cancel', 'Could not refresh usage data\nr to retry · Esc to cancel'))
assert bridge.assert_usage_panel(retry) is True
for bad in (dict(good, cursor={'x': 2, 'y': 3}), dict(good, clipped=True), dict(good, cursor={'x': 18, 'y': 0})):
    try: bridge.assert_usage_panel(bad)
    except bridge.BridgeError as error: assert error.code == 'USAGE_PANEL_NOT_CONFIRMED'
    else: raise AssertionError('unrelated panel accepted')
class Win:
    def map_virtual_key(self, key): return 1
calls = []
bridge.check_console = lambda *args: None
bridge.check_identity = lambda *args: None
bridge.capture_screen = lambda *args: dict(good, text='Task running', cursor={'x': 1, 'y': 0})
try: bridge.queue_stop(Win(), 1, 2, 321, 'fixture', '1', {321}, 3)
except bridge.BridgeError as error: assert error.code == 'USAGE_PANEL_NOT_CONFIRMED'
else: raise AssertionError('Escape reached unrelated task')
bridge.capture_screen = lambda *args: overview
bridge.editor_queue_count = lambda *args: 1
try: bridge.queue_stop(Win(), 1, 2, 321, 'fixture', '1', {321}, 3)
except bridge.BridgeError as error: assert error.code == 'PANEL_INPUT_PENDING'
else: raise AssertionError('Escape queued on top of unresolved input')
print('usage guard verified')
`;
  const result = spawnSync((process.env.AIMIX_TEST_PYTHON || require('node:path').join(require('node:os').homedir(), 'miniconda3', 'python.exe')), ['-I', '-B', '-c', script,
    path.join(__dirname, '../bridge/native/console_bridge.py'), JSON.stringify(screen()), JSON.stringify(overviewScreen())], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
  assert.equal(result.status, 0, result.stderr);
});
