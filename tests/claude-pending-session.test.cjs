'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { ClaudePendingSession } = require('../bridge/claude-pending-session.cjs');
const { ClaudeDirectControlSession } = require('../bridge/claude-direct-control-session.cjs');
const { ClaudeProjectCatalog } = require('../bridge/claude-projects.cjs');
const { bindClaudeControl } = require('../tools/bind-claude-control.cjs');
const { hasSeenTranscript } = require('../bridge/claude-first-transcript.cjs');
const { TransferManager } = require('../bridge/task-transfer.cjs');

const id = '00000000-0000-4000-8000-000000000123';
async function setup(t) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'aimix-pending-cli-')));
  t.after(async () => {
    const relative = path.relative(await fs.realpath(os.tmpdir()), root);
    assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative));
    assert.match(path.basename(root), /^aimix-pending-cli-/); await fs.rm(root, { recursive: true, force: true });
  });
  const configDir = path.join(root, 'config'), cwd = path.join(root, 'workspace'), target = path.join(root, 'next-project');
  const sessionFile = path.join(configDir, 'projects', 'selected', id + '.jsonl');
  for (const folder of [path.dirname(sessionFile), path.join(configDir, 'sessions'), cwd, target, path.join(root, '.aimix-local')]) await fs.mkdir(folder, { recursive: true });
  const executable = path.join(root, 'claude.exe'), pythonPath = path.join(root, 'python.exe');
  await fs.writeFile(executable, 'owned fixture'); await fs.writeFile(pythonPath, 'owned fixture');
  const candidate = { profileId: 'pal-cli-lab', phase: 'awaiting-transcript', pid: 123, createdAt: '134000000000000123', executable,
    configDir, sessionId: id, sessionFile: null, cwd, approvedConsolePids: [123] };
  const state = { cwd, status: 'idle', usage: false, createLog: true };
  const registry = () => fs.writeFile(path.join(configDir, 'sessions', '123.json'), JSON.stringify({ pid: 123, sessionId: id, ...state })); await registry();
  const snapshot = () => ({ ok: true, pid: 123, identity: { exe: executable, createdAt: candidate.createdAt }, consolePids: [123] });
  const calls = [], binds = [];
  const native = async request => {
    calls.push(request);
    if (request.operation === 'probe') return { ...snapshot(), code: 'PROBE_OK' };
    if (request.operation === 'screen') return { ...snapshot(), code: 'SCREEN_CAPTURED', acknowledged: false,
      screen: state.screen || { text: 'Settings  Status  Config  Usage  Stats\nLoading usage...\nEsc to cancel', columns: 80, rows: 3, clipped: false, cursor: { x: 26, y: 0 } } };
    if (request.operation === 'stop') { assert.equal(request.requireUsagePanel, true); state.status = 'idle'; state.usage = false; await registry(); return { ...snapshot(), code: 'STOP_QUEUED', acknowledged: false, eventsWritten: 2 }; }
    assert.equal(request.operation, 'send'); assert.equal(request.requireEmptyInput, true);
    if (request.text === '/usage') { state.usage = true; state.status = 'waiting'; await registry(); }
    else if (request.text.startsWith('/effort ')) {
      const level = request.text.slice('/effort '.length);
      state.screen = { text: '❯ /effort ' + level + '\n  ⎿ Set effort level to ' + level + '\n' + '─'.repeat(80) + '\n❯ \n' + '─'.repeat(80),
        columns: 80, rows: 5, clipped: false, cursor: { x: 2, y: 3 } };
    }
    else if (request.text.startsWith('/cd ')) { assert.equal(request.text, '/cd ' + target); state.cwd = target; await registry(); }
    else if (state.createLog) await fs.writeFile(sessionFile, JSON.stringify({ type: 'user', sessionId: id, cwd: state.cwd, uuid: 'first-original-row', message: { role: 'user', content: request.text } }) + '\n');
    return { ...snapshot(), code: 'INPUT_QUEUED', acknowledged: false, submitted: true, eventsWritten: (request.text.length + 1) * 2 };
  };
  const options = { projectRoot: root, autoPoll: false, pythonPath, panelAttempts: 1,
    control: { approvedConsolePids: [123], receiptDirectory: path.join(root, '.aimix-local', 'control-receipts') },
    identify: async () => snapshot(), invokeNative: native,
    projectCatalog: new ClaudeProjectCatalog({ binding: candidate, scopeBoundary: root, desktopPath: path.join(root, 'Desktop') }),
    bindPending: async selected => { binds.push(selected); return bindClaudeControl(selected, { invokeNative: async request => ({ ...snapshot(), code: request.operation === 'identify' ? 'IDENTIFY_OK' : 'PROBE_OK' }) }); } };
  return { root, candidate, options, state, sessionFile, target, calls, binds, registry, make: () => new ClaudePendingSession({ ...candidate, cwd: state.cwd }, options) };
}

test('blank original CLI is ready without any invented Claude file and confirms its first real user input', async t => {
  const env = await setup(t), session = env.make();
  try {
    await session.initialize();
    assert.equal(session.info().capabilities.write, true); assert.equal(session.info().control.firstTranscriptPending, true);
    assert.equal(session.binding.sessionFile, null); assert.equal(session.readEvents().events.length, 0);
    await assert.rejects(fs.stat(env.sessionFile), { code: 'ENOENT' }); assert.equal(env.binds.length, 0);
    assert.equal(await hasSeenTranscript(env.root, 'pal-cli-lab', id), false);
    await session.send('first real user task', 'first-user-request'); await session.pump();
    assert.equal(env.binds.length, 1); assert.equal(session.binding.phase, 'read-only'); assert.equal(session.binding.sessionFile, env.sessionFile);
    assert.equal(session.info().control.lastAction.code, 'TRANSCRIPT_CONFIRMED'); assert.equal(session.info().control.state, 'ready');
    assert.equal(await hasSeenTranscript(env.root, 'pal-cli-lab', id), true);
    assert.equal(session.readEvents().events.filter(row => row.text === 'first real user task').length, 1);
    const duplicate = await session.send('first real user task', 'first-user-request');
    assert.equal(duplicate.deduplicated, true); assert.equal(duplicate.acknowledged, true);
    assert.equal(env.calls.filter(item => item.operation === 'send').length, 1);
  } finally { await session.close(); }
});

test('transfer uses real pending-session effort then one first relay and waits for its original log', async t => {
  const env = await setup(t), session = env.make();
  const profileId = 'pal-cli-lab--111111111111111111111111';
  const record = { requestId: 'pending-transfer-1', source: { projectPath: env.candidate.cwd },
    target: { id: 'pal-cli-lab', label: 'Pal', profileId, conversationId: id }, effort: { level: 'high' },
    message: '【AImix 转交】请阅读摘要后继续当前项目。' };
  const manager = new TransferManager({ projectRoot: env.root, attachmentsRoot: path.join(env.root, 'attachments'),
    getSession: selected => selected === profileId ? session : null,
    windows: { profile: () => ({ projectPath: env.candidate.cwd }) }, wait: async () => session.pump(), confirmWaitMs: 3000 });
  try {
    await session.initialize();
    assert.equal((await manager.applyEffort(record)).code, 'EFFORT_CHANGED');
    assert.equal(session.firstInputRequestId, null); assert.equal(session.info().capabilities.write, true);
    assert.equal(session.info().control.effort.level, 'high');
    await assert.rejects(fs.stat(env.sessionFile), { code: 'ENOENT' });
    assert.equal((await manager.sendRelay(record)).code, 'RELAY_CONFIRMED');
    assert.equal(session.info().control.lastAction.state, 'confirmed');
    assert.equal(session.info().control.lastAction.requestId, manager.sub(record, 'send'));
    assert.equal(session.info().control.firstTranscriptPending, false);
    assert.equal(env.binds.length, 1);
    assert.deepEqual(env.calls.filter(call => call.operation === 'send').map(call => call.text), ['/effort high', record.message]);
    assert.equal(session.history.filter(event => event.type === 'message' && event.role === 'user').length, 1);
  } finally { await session.close(); }
});

test('usage and selecting a project work before the first log without creating a transcript or calling a model', async t => {
  const env = await setup(t), session = env.make();
  try {
    await session.initialize();
    const usage = await session.command({ command: 'usage', requestId: 'pending-usage-open' });
    assert.equal(usage.code, 'LOCAL_COMMAND_PANEL_CONFIRMED');
    await session['close-panel']({ requestId: 'pending-usage-close', panelRequestId: 'pending-usage-open' });
    const selected = await session['preview-project']({ path: env.target });
    const moved = await session['select-project']({ requestId: 'pending-project-select', projectId: selected.project.id });
    assert.equal(moved.code, 'PROJECT_SELECTED'); assert.equal(session.pendingCwd, env.target);
    assert.equal(session.binding.sessionFile, null); assert.equal(session.info().capabilities.write, true);
    assert.equal(env.binds.length, 0); assert.equal(await hasSeenTranscript(env.root, 'pal-cli-lab', id), false);
    await assert.rejects(fs.stat(env.sessionFile), { code: 'ENOENT' });
    assert.deepEqual(env.calls.filter(item => item.operation === 'send').map(item => item.text), ['/usage', '/cd ' + env.target]);
  } finally { await session.close(); }
});

test('an unresolved first input survives restart with no transcript and is never retried automatically', async t => {
  const env = await setup(t), first = env.make(); env.state.createLog = false;
  await first.initialize(); await first.send('original request only', 'first-unconfirmed-request'); await first.close();
  const next = env.make();
  try {
    await next.initialize(); assert.equal(next.info().control.state, 'unknown');
    await assert.rejects(next.send('original request only', 'first-unconfirmed-request'), { code: 'CONTROL_OUTCOME_UNKNOWN' });
    assert.equal(env.calls.filter(item => item.operation === 'send').length, 1);
    await next.acknowledge({ requestId: 'first-unconfirmed-request' });
    assert.equal(next.info().control.state, 'ready');
    assert.equal(next.info().capabilities.write, false);
    await assert.rejects(next.send('another first task', 'another-first-request'), { code: 'FIRST_MESSAGE_AWAITING_LOG' });
    assert.equal(env.calls.filter(item => item.operation === 'send').length, 1);
  } finally { await next.close(); }
});

test('after first observation deletion cannot become a blank CLI on restart or through a normal binding', async t => {
  const env = await setup(t), first = env.make();
  await first.initialize(); await first.send('first task', 'seen-first-request'); await first.pump();
  const binding = { ...first.binding }; await first.close(); await fs.unlink(env.sessionFile);
  assert.equal(await hasSeenTranscript(env.root, 'pal-cli-lab', id), true);
  const pending = env.make();
  try { await assert.rejects(pending.initialize()); assert.equal(pending.info().capabilities.write, false); }
  finally { await pending.close(); }
  const regular = new ClaudeDirectControlSession(binding, env.options);
  try { await assert.rejects(regular.initialize()); assert.equal(regular.info().capabilities.write, false); }
  finally { await regular.close(); }
  assert.equal(env.calls.filter(item => item.operation === 'send').length, 1);
});
