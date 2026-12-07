'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { TransferManager } = require('../bridge/task-transfer.cjs');
const { startProject } = require('../bridge/claude-conversations.cjs');
const { BridgeError } = require('../bridge/errors.cjs');

const SOURCE = 'codex-11111111-1111-4111-8111-111111111111';
const PAL_SOURCE = 'pal-cli-lab--111111111111111111111111';
const XX_SOURCE = 'claude-xx--111111111111111111111111';
const TARGET = 'pal-cli-lab--222222222222222222222222';
const SID = '11111111-1111-4111-8111-111111111111';
const TID = '22222222-2222-4222-8222-222222222222';
const CID = '33333333-3333-4333-8333-333333333333';
const error = (code, uncertain = false) => Object.assign(new BridgeError(code, code, 409), { uncertain });

async function fixture(t, sourceKind = 'codex', xxRegistered = false, line02Registered = false) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'aimix-transfer-test-')));
  await fs.mkdir(path.join(root, '.aimix-local'));
  t.after(async () => {
    const relative = path.relative(await fs.realpath(os.tmpdir()), root);
    assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative));
    assert.match(path.basename(root), /^aimix-transfer-test-/);
    await fs.rm(root, { recursive: true, force: true });
  });
  const state = { time: Date.now(), sourceRunning: true, targetRunning: false, sourceStatus: 'idle', targetStatus: 'idle',
    sourceId: SID, targetId: TID, sourceProject: root, targetProject: root, sourceControl: 'ready', targetBlank: true,
    xxDefault: root, targetAccount: 'pal-cli-lab' };
  const sourceId = sourceKind === 'pal' ? PAL_SOURCE : sourceKind === 'xx' ? XX_SOURCE : SOURCE;
  const targetProfile = () => state.targetAccount + '--' + '2'.repeat(24);
  const calls = [];
  const source = { entry: { cwd: root }, protected: false, history: [{ type: 'message', role: 'user', text: '完成当前项目，保留已有改动。', timestamp: state.time }],
    info: () => ({ conversationId: state.sourceId, executionStatus: state.sourceStatus, capabilities: { read: true, stop: true },
      control: { mode: 'direct', state: state.sourceControl, effort: { level: 'high', confirmed: true } } }),
    pump: async () => {}, stop: async input => { calls.push(['stop', input]); state.sourceStatus = 'idle'; return { acknowledged: true }; } };
  const target = { history: [],
    info: () => ({ conversationId: state.targetId, executionStatus: state.targetStatus, capabilities: { read: true, write: true },
      control: { mode: 'direct', state: 'ready', firstTranscriptPending: state.targetBlank, lastAction: state.lastAction }, project: { path: state.targetProject } }),
    pump: async () => {},
    command: async input => { calls.push(['effort', input]); return { requestId: input.requestId, command: 'effort', code: 'EFFORT_CHANGED', acknowledged: true, applied: true, effort: { level: input.level } }; },
    send: async (text, requestId) => { calls.push(['send', { text, requestId }]); state.lastAction = { requestId, state: 'confirmed' }; return { requestId, action: 'send', acknowledged: true }; } };
  const windows = {
    profile: id => id === sourceId ? { window: { running: state.sourceRunning }, windowId: '111111', projectPath: state.sourceProject } :
      id === targetProfile() && state.targetRunning ? { window: { running: true }, windowId: '222222', projectPath: state.targetProject } : null,
    windowProject: id => id === sourceId ? state.sourceProject : state.targetProject,
    windowTarget: () => ({ sessionId: state.sourceId, target: { pid: 11, createdAt: '1234', exe: 'fixture.exe' }, consolePids: [11] }),
    hasAccount: id => id === 'pal-cli-lab' || (id === 'claude-xx' && xxRegistered) || (id === 'claude-line02' && line02Registered),
    refresh: async () => {}, findWindow: account => state.targetRunning && account === state.targetAccount ? targetProfile() : null
  };
  const lifecycle = {
    startOptions: async account => account === 'claude-xx' ? { projectSelection: 'fixed', defaultProjectPath: state.xxDefault } : { desktopPath: root, defaultProjectPath: root },
    status: async () => ({ applications: [{ id: 'pal-cli-lab', canStart: true, state: 'running' },
      ...(xxRegistered ? [{ id: 'claude-xx', canStart: true, state: 'running' }] : []),
      ...(line02Registered ? [{ id: 'claude-line02', canStart: true, state: 'running' }] : [])] }),
    closeWindow: async (id, input) => { calls.push(['close', { id, ...input }]); state.sourceRunning = false; return { code: 'WINDOW_CLOSED' }; },
    start: async (id, input) => { calls.push(['start', { id, ...input }]); state.targetAccount = id; state.targetRunning = true; return { code: 'APP_STARTING' }; },
    startedWindow: async () => ({ state: 'running', window: { pid: 22, createdAt: '2345', exe: 'fixture.exe' } })
  };
  const codex = { projects: new Map([['project-1', { id: 'project-1', cwd: root }]]),
    catalog: async () => ({ available: true, canCreate: true }),
    create: async input => { calls.push(['create', input]); return { threadId: CID }; }, get: () => source };
  const options = { projectRoot: root, attachmentsRoot: path.join(root, 'attachments'), getSession: id => id === sourceId ? source : id === targetProfile() && state.targetRunning ? target : null,
    windows, lifecycle, getCodex: () => codex, readChanges: async () => ({ available: true, repository: true, branch: 'main', files: [] }),
    describeProject: async (cwd, options) => options.account === 'claude-xx' ? startProject(cwd, options) : ({ resumable: true, project: { mode: 'desktop', name: 'project' } }), checkProject: async () => ({ selectable: true }),
    now: () => state.time, wait: async () => { state.time += 10; }, pollMs: 1, stopWaitMs: 30, startWaitMs: 30, inputWaitMs: 30, confirmWaitMs: 30 };
  const manager = new TransferManager(options);
  const request = { requestId: 'transfer-request-1', sourceProfileId: sourceId, sourceConversationId: SID,
    target: sourceKind === 'codex' ? 'pal-cli-lab' : 'codex', effort: 'high', trustSelectedProject: true };
  const run = async (input = request) => { await manager.start(input); await manager.running; return manager.status(input.requestId); };
  return { root, state, source, target, windows, lifecycle, codex, calls, options, manager, request, run };
}

test('Codex transfer preserves its source, starts a fresh Pal, sets effort and confirms one relay', async t => {
  const f = await fixture(t), result = await f.run();
  assert.equal(result.state, 'completed');
  assert.deepEqual(f.calls.map(call => call[0]), ['start', 'effort', 'send']);
  assert.equal(result.source.closed, false); assert.equal(result.target.conversationId, TID);
  assert.equal(f.calls[0][1].trustSelectedProject, true);
  assert.equal(f.calls[1][1].level, 'high');
  assert.match(await fs.readFile(result.summary.path, 'utf8'), /完成当前项目/);
  assert.match(f.calls[2][1].text, /AImix 转交/);
  assert.equal(f.manager.origin({ id: TARGET, conversationId: TID }).from, 'Codex');
  const duplicate = await f.manager.start(f.request);
  assert.equal(duplicate.deduplicated, true); assert.equal(f.calls.length, 3);
  const reboot = new TransferManager(f.options); await reboot.initialize();
  assert.equal((await reboot.start(f.request)).deduplicated, true); assert.equal(f.calls.length, 3);
  assert.equal(reboot.origin({ id: TARGET, conversationId: TID }).requestId, f.request.requestId);
});

test('a source whose oldest events were dropped from memory still transfers its original task', async t => {
  const f = await fixture(t);
  const original = f.source.history[0];
  // Only replies are still in memory; the first prompt was kept aside.
  f.source.history = [{ type: 'message', role: 'assistant', text: '最近的回复还在内存里。', timestamp: f.state.time }];
  f.source.historyDropped = Object.freeze({ events: 25000, throughSeq: 25000, firstUserPrompt: original });
  const result = await f.run();
  assert.equal(result.state, 'completed');
  const summary = await fs.readFile(result.summary.path, 'utf8');
  assert.match(summary, /完成当前项目，保留已有改动。/);
  assert.match(summary, /较早的 25000 条记录超出电脑端为每个对话保留的上限/);
  assert.match(summary, /最近的回复还在内存里。/);
  assert.equal(f.source.history.length, 1, 'the session history itself is not modified');
});

test('busy source is stopped before summary and close, and never force-closed', async t => {
  const f = await fixture(t, 'pal'); f.state.sourceStatus = 'busy';
  const result = await f.run();
  assert.equal(result.state, 'completed'); assert.equal(f.calls[0][0], 'stop');
  assert.match(await fs.readFile(result.summary.path, 'utf8'), /转交前已请求它停止/);
});

test('a source that remains busy aborts without closing or starting a target', async t => {
  const f = await fixture(t, 'pal'); f.state.sourceStatus = 'busy';
  f.source.stop = async input => { f.calls.push(['stop', input]); };
  const result = await f.run();
  assert.equal(result.state, 'failed'); assert.equal(result.error.code, 'TRANSFER_SOURCE_STILL_BUSY');
  assert.deepEqual(f.calls.map(call => call[0]), ['stop']); assert.equal(result.summary, null);
});

test('unknown stop and unknown close never launch or offer retry', async t => {
  for (const phase of ['stop', 'close']) {
    const f = await fixture(t, 'pal');
    if (phase === 'stop') { f.state.sourceStatus = 'busy'; f.source.stop = async () => { throw error('UNKNOWN_STOP', true); }; }
    else f.lifecycle.closeWindow = async () => { f.state.sourceRunning = false; throw error('UNKNOWN_CLOSE', true); };
    const result = await f.run();
    assert.equal(result.state, 'unknown'); assert.equal(result.canRetry, false);
    assert.equal(f.calls.some(call => call[0] === 'start'), false);
  }
});

test('keepSource preserves the source and warns the next AI about concurrent work', async t => {
  const f = await fixture(t, 'pal'); f.state.sourceStatus = 'busy';
  const result = await f.run({ ...f.request, keepSource: true, effort: 'none' });
  assert.equal(result.state, 'completed'); assert.equal(f.state.sourceRunning, true);
  assert.deepEqual(f.calls.map(call => call[0]), ['create']);
  assert.match(result.message, /窗口没有关闭/);
});

test('waiting or unconfirmed sources cannot be closed by a transfer', async t => {
  const f = await fixture(t, 'pal'); f.state.sourceStatus = 'waiting';
  await assert.rejects(f.manager.start(f.request), { code: 'TRANSFER_SOURCE_NOT_IDLE' });
  f.state.sourceStatus = 'idle'; f.state.sourceControl = 'unknown';
  await assert.rejects(f.manager.start(f.request), { code: 'TRANSFER_SOURCE_UNCONFIRMED' });
  assert.equal(f.calls.length, 0);
});

test('preflight rejects target project settings before writing summary or closing the source', async t => {
  const f = await fixture(t); f.manager.checkProject = async () => ({ selectable: false });
  await assert.rejects(f.manager.start(f.request), { code: 'TRANSFER_PROJECT_ENVIRONMENT_CHANGE' });
  assert.equal(f.calls.length, 0);
  await assert.rejects(fs.stat(path.join(f.root, 'attachments')), { code: 'ENOENT' });
});

test('options and preview are read-only and display unavailable targets', async t => {
  const f = await fixture(t);
  const options = await f.manager.options(SOURCE), preview = await f.manager.preview(SOURCE);
  assert.deepEqual(options.targets.map(item => item.id), ['pal-cli-lab', 'codex']);
  await assert.rejects(f.manager.start({ ...f.request, target: 'claude-xx' }), { code: 'TRANSFER_TARGET_NOT_CONFIGURED' });
  assert.equal(options.targets.find(item => item.id === 'codex').available, false);
  assert.equal(options.defaults.effort, 'none'); assert.match(preview.markdown, /完成当前项目/);
  assert.equal(f.calls.length, 0); await assert.rejects(fs.stat(path.join(f.root, 'attachments')), { code: 'ENOENT' });
});

test('registered XX transfer rejects other projects before stopping or closing the source, then accepts its fixed project', async t => {
  const f = await fixture(t, 'pal', true);
  f.state.sourceStatus = 'busy';
  f.state.xxDefault = path.join(f.root, 'xx-default');
  await fs.mkdir(f.state.xxDefault);
  const plan = await f.manager.options(PAL_SOURCE);
  assert.deepEqual(plan.targets.map(item => item.id), ['pal-cli-lab', 'claude-xx', 'codex']);
  // The source's own project stays refused; XX can still take the task in its own default project.
  const xx = plan.targets.find(item => item.id === 'claude-xx');
  assert.equal(xx.available, true); assert.equal(xx.workspace, 'default');
  assert.deepEqual(xx.workspaces.map(item => [item.id, item.available, item.reasonCode]), [['source', false, 'TRANSFER_PROJECT_FIXED'], ['default', true, undefined]]);
  const request = { ...f.request, target: 'claude-xx' };
  await assert.rejects(f.manager.start(request), { code: 'TRANSFER_PROJECT_FIXED' });
  assert.equal(f.state.sourceRunning, true);
  assert.deepEqual(f.calls, []);
  await assert.rejects(fs.stat(path.join(f.root, 'attachments')), { code: 'ENOENT' });

  f.state.sourceProject = f.state.targetProject = f.state.xxDefault;
  const result = await f.run(request);
  assert.equal(result.state, 'completed');
  assert.deepEqual(f.calls.map(call => call[0]), ['stop', 'close', 'start', 'effort', 'send']);
  assert.equal(f.calls[2][1].id, 'claude-xx');
  assert.deepEqual(f.calls[2][1].project, { mode: 'default' });
  assert.equal(result.target.profileId, 'claude-xx--' + '2'.repeat(24));
});

test('XX can hand its task to Codex only when registered', async t => {
  const missing = await fixture(t, 'xx');
  await assert.rejects(missing.manager.options(XX_SOURCE), { code: 'TRANSFER_SOURCE_UNAVAILABLE' });
  assert.deepEqual(missing.calls, []);
  const f = await fixture(t, 'xx', true);
  const plan = await f.manager.options(XX_SOURCE);
  assert.equal(plan.source.label, 'XX 专线');
  assert.equal(plan.targets.find(item => item.id === 'claude-xx').reasonCode, 'TRANSFER_SAME_ACCOUNT');
  const result = await f.run();
  assert.equal(result.state, 'completed');
  assert.equal(result.source.account, 'claude-xx');
  assert.equal(result.target.id, 'codex');
  assert.deepEqual(f.calls.map(call => call[0]), ['close', 'create']);
  assert.equal(f.calls[0][1].id, 'claude-xx');
});

test('registered lines transfer between their own windows using distinct account identities', async t => {
  const f = await fixture(t, 'xx', true, true);
  const plan = await f.manager.options(XX_SOURCE);
  assert.equal(plan.targets.find(item => item.id === 'claude-xx').reasonCode, 'TRANSFER_SAME_ACCOUNT');
  const line = plan.targets.find(item => item.id === 'claude-line02');
  assert.equal(line.label, '专线 02');
  assert.equal(line.available, true);
  const result = await f.run({ ...f.request, target: line.id });
  assert.equal(result.state, 'completed');
  assert.equal(result.source.account, 'claude-xx');
  assert.equal(result.target.profileId, 'claude-line02--' + '2'.repeat(24));
  assert.equal(f.calls.find(([action]) => action === 'close')[1].id, 'claude-xx');
  assert.equal(f.calls.find(([action]) => action === 'start')[1].id, line.id);
});

test('source identity changing while pumping prevents transfer', async t => {
  const f = await fixture(t, 'pal'); f.source.pump = async () => { f.state.sourceId = TID; };
  await assert.rejects(f.manager.start(f.request), { code: 'CONVERSATION_CHANGED' });
  assert.equal(f.calls.length, 0);
});

test('source project changing after planning prevents closing or target input', async t => {
  const f = await fixture(t, 'pal'); let pumps = 0;
  f.source.pump = async () => { if (++pumps === 2) f.state.sourceProject = path.join(f.root, 'different'); };
  const result = await f.run(); assert.equal(result.error.code, 'CONVERSATION_CHANGED'); assert.equal(f.calls.length, 0);
});

test('target must still be a blank new conversation before the relay', async t => {
  for (const mutate of [f => { f.state.targetBlank = false; }, f => { f.target.history.push({ type: 'message', role: 'user', text: 'another task' }); }]) {
    const f = await fixture(t); mutate(f);
    const result = await f.run(); assert.equal(result.error.code, 'TRANSFER_TARGET_NOT_EMPTY');
    assert.deepEqual(f.calls.map(call => call[0]), ['start']);
  }
});

test('project or conversation changes during effort never receive the relay', async t => {
  for (const key of ['targetProject', 'targetId']) {
    const f = await fixture(t), original = f.target.command;
    f.target.command = async input => { const result = await original(input); f.state[key] = key === 'targetProject' ? path.join(f.root, 'other') : CID; return result; };
    const result = await f.run(); assert.equal(result.error.code, 'TRANSFER_TARGET_CHANGED');
    assert.equal(f.calls.some(call => call[0] === 'send'), false);
  }
});

test('unsupported effort with conclusive refusal keeps target default and sends once', async t => {
  const f = await fixture(t);
  f.target.command = async input => ({ requestId: input.requestId, code: 'EFFORT_NOT_SUPPORTED', acknowledged: true, applied: false });
  const result = await f.run(); assert.equal(result.state, 'completed'); assert.equal(result.effort.note, 'EFFORT_NOT_SUPPORTED');
  assert.equal(f.calls.filter(call => call[0] === 'send').length, 1);
});

test('unconfirmed effort never sends the relay or offers a fresh retry', async t => {
  const f = await fixture(t); f.target.command = async () => ({ applied: false });
  const result = await f.run(); assert.equal(result.state, 'unknown'); assert.equal(result.canRetry, false);
  assert.equal(f.calls.some(call => call[0] === 'send'), false);
});

test('pre-input readiness refusals use the same request id before one eventual send', async t => {
  const f = await fixture(t), requests = [], original = f.target.send;
  f.target.send = async (text, requestId) => { requests.push(requestId); if (requests.length < 3) throw error('PAL_NOT_IDLE'); return original(text, requestId); };
  const result = await f.run(); assert.equal(result.state, 'completed');
  assert.equal(requests.length, 3); assert.equal(new Set(requests).size, 1); assert.equal(f.calls.filter(call => call[0] === 'send').length, 1);
});

test('queued relay waits for its own transcript confirmation and never re-sends', async t => {
  const f = await fixture(t); let request;
  f.target.send = async (text, requestId) => { f.calls.push(['send', { text, requestId }]); request = requestId; return { requestId, action: 'send', acknowledged: false }; };
  f.target.pump = async () => { if (request) f.state.lastAction = { requestId: request, state: 'confirmed' }; };
  const result = await f.run(); assert.equal(result.state, 'completed'); assert.equal(f.calls.filter(call => call[0] === 'send').length, 1);
});

test('unknown or unconfirmed relay cannot be duplicated by a new retry id', async t => {
  const f = await fixture(t);
  f.target.send = async (text, requestId) => { f.calls.push(['send', { text, requestId }]); throw error('CONTROL_OUTCOME_UNKNOWN', true); };
  const result = await f.run(); assert.equal(result.state, 'unknown'); assert.equal(result.canRetry, false);
  assert.equal((await f.manager.start(f.request)).deduplicated, true);
  await assert.rejects(f.manager.start({ requestId: 'new-request-2', retryOf: f.request.requestId, target: 'codex' }), { code: 'TRANSFER_RETRY_UNAVAILABLE' });
  assert.equal(f.calls.filter(call => call[0] === 'send').length, 1); assert.equal(f.calls.some(call => call[0] === 'create'), false);
});

test('a kept source with unknown transfer cannot bypass it with a fresh request, including after restart', async t => {
  const f = await fixture(t);
  f.target.send = async (text, requestId) => { f.calls.push(['send', { text, requestId }]); throw error('CONTROL_OUTCOME_UNKNOWN', true); };
  const first = await f.run({ ...f.request, keepSource: true }); assert.equal(first.state, 'unknown');
  const options = await f.manager.options(SOURCE);
  assert.equal(options.blockedRequestId, f.request.requestId); assert.match(options.blockedReason, /其他对话仍可正常转交/);
  await assert.rejects(f.manager.start({ ...f.request, requestId: 'fresh-replay-2', keepSource: true }), { code: 'TRANSFER_SOURCE_PENDING' });
  const reboot = new TransferManager(f.options);
  await assert.rejects(reboot.start({ ...f.request, requestId: 'fresh-replay-3', keepSource: true }), { code: 'TRANSFER_SOURCE_PENDING' });
  assert.equal((await reboot.options(SOURCE)).blockedRequestId, f.request.requestId);
  assert.equal(f.calls.filter(call => call[0] === 'send').length, 1);
});

test('source reservation applies to Codex sources without blocking an unrelated conversation', async t => {
  const f = await fixture(t); Object.assign(f.source, { entry: { cwd: f.root }, protected: false }); f.codex.get = () => f.source;
  f.target.send = async (text, requestId) => { f.calls.push(['send', { text, requestId }]); throw error('CONTROL_OUTCOME_UNKNOWN', true); };
  await f.run({ ...f.request, sourceProfileId: 'codex-' + SID });
  await assert.rejects(f.manager.start({ ...f.request, requestId: 'codex-replay-2', sourceProfileId: 'codex-' + SID }), { code: 'TRANSFER_SOURCE_PENDING' });
  f.state.sourceId = CID;
  const other = await f.run({ ...f.request, requestId: 'unrelated-source-3', sourceProfileId: 'codex-' + CID, sourceConversationId: CID });
  assert.equal(other.state, 'unknown'); assert.equal(f.calls.filter(call => call[0] === 'send').length, 2);
});

test('a newer unknown retry cannot be bypassed by naming the older known failure again', async t => {
  const f = await fixture(t, 'pal');
  f.codex.create = async () => { throw error('TARGET_UNAVAILABLE'); };
  const first = await f.run(); assert.equal(first.state, 'failed');
  f.codex.create = async () => { throw error('CONTROL_OUTCOME_UNKNOWN', true); };
  const next = await f.run({ requestId: 'retry-unknown-2', retryOf: f.request.requestId, target: 'codex' });
  assert.equal(next.state, 'unknown');
  const options = await f.manager.retryOptions(f.request.requestId); assert.equal(options.blockedRequestId, next.requestId);
  await assert.rejects(f.manager.start({ requestId: 'retry-old-failure-3', retryOf: f.request.requestId, target: 'codex' }), { code: 'TRANSFER_SOURCE_PENDING' });
  assert.equal(f.calls.some(call => call[0] === 'create'), false);
});

test('conclusively completed and failed transfers release only their source reservation', async t => {
  const f = await fixture(t);
  const first = await f.run({ ...f.request, keepSource: true }); assert.equal(first.state, 'completed');
  assert.equal((await f.manager.options(SOURCE)).blockedRequestId, undefined);
  const next = await f.run({ ...f.request, requestId: 'confirmed-next-2', keepSource: true });
  assert.equal(next.state, 'completed'); assert.equal(f.calls.filter(call => call[0] === 'send').length, 2);
});

test('failure to persist the source reservation prevents input and leaves a known failed record', async t => {
  const f = await fixture(t); f.manager.reserveSource = async () => { throw error('DISK_FAILED'); };
  await assert.rejects(f.manager.start(f.request), { code: 'TRANSFER_STORAGE_UNAVAILABLE' });
  assert.equal((await f.manager.status(f.request.requestId)).state, 'failed'); assert.equal(f.calls.length, 0);
});

test('an unconfirmed queued relay times out without treating another request as confirmation', async t => {
  const f = await fixture(t);
  f.target.send = async (text, requestId) => { f.calls.push(['send', { text, requestId }]);
    f.state.lastAction = { requestId: 'other-request', state: 'confirmed' }; return { requestId, action: 'send', acknowledged: false }; };
  const result = await f.run(); assert.equal(result.state, 'unknown'); assert.equal(result.error.code, 'TRANSFER_SEND_UNKNOWN');
  assert.equal(result.canRetry, false); assert.equal(f.calls.filter(call => call[0] === 'send').length, 1);
});

test('known Codex refusal can reuse a verified summary after source closure', async t => {
  const f = await fixture(t, 'pal'), create = f.codex.create; f.codex.create = async () => { throw error('TARGET_UNAVAILABLE'); };
  const failed = await f.run(); assert.equal(failed.state, 'failed'); assert.equal(failed.canRetry, true);
  f.codex.create = create;
  const retried = await f.run({ requestId: 'retry-request-2', retryOf: f.request.requestId, target: 'codex' });
  assert.equal(retried.state, 'completed'); assert.equal(retried.summary.path, failed.summary.path); assert.equal(retried.target.conversationId, CID);
  assert.equal(f.calls.filter(call => call[0] === 'close').length, 1);
});

test('a changed summary cannot be reused after closing the original', async t => {
  const f = await fixture(t, 'pal'); f.codex.create = async () => { throw error('TARGET_UNAVAILABLE'); };
  const failed = await f.run(); await fs.appendFile(failed.summary.path, '\nmodified');
  await assert.rejects(f.manager.start({ requestId: 'retry-request-2', retryOf: f.request.requestId, target: 'codex' }), { code: 'TRANSFER_SUMMARY_MISSING' });
});

test('Codex creation uses the matching listed project, fixed child request and summary message', async t => {
  const f = await fixture(t, 'pal'), result = await f.run({ ...f.request, target: 'codex' });
  assert.equal(result.state, 'completed'); assert.deepEqual(f.calls.map(call => call[0]), ['close', 'create']);
  const input = f.calls[1][1]; assert.equal(input.projectId, 'project-1'); assert.match(input.title, /^转交：/); assert.match(input.prompt, /交接摘要文件/);
});

test('Codex project mutation after source closure refuses creation', async t => {
  const f = await fixture(t, 'pal'), close = f.lifecycle.closeWindow;
  f.lifecycle.closeWindow = async (...args) => { const result = await close(...args); f.codex.projects.set('project-1', { id: 'project-1', cwd: path.join(f.root, 'other') }); return result; };
  const result = await f.run({ ...f.request, target: 'codex' });
  assert.equal(result.error.code, 'TRANSFER_TARGET_PROJECT_MISMATCH'); assert.equal(f.calls.some(call => call[0] === 'create'), false);
});

test('unknown Codex creation is never recreated', async t => {
  const f = await fixture(t, 'pal'); let calls = 0;
  f.codex.create = async () => { calls++; throw error('CONTROL_OUTCOME_UNKNOWN', true); };
  const result = await f.run({ ...f.request, target: 'codex' }); assert.equal(result.state, 'unknown'); assert.equal(result.canRetry, false);
  assert.equal((await f.manager.start({ ...f.request, target: 'codex' })).deduplicated, true); assert.equal(calls, 1);
});

test('Codex sources retain their conversation and protected sources cannot transfer', async t => {
  const f = await fixture(t); Object.assign(f.source, { entry: { cwd: f.root }, protected: false }); f.codex.get = () => f.source;
  const result = await f.run({ ...f.request, sourceProfileId: 'codex-' + SID });
  assert.equal(result.state, 'completed'); assert.equal(result.source.kind, 'codex'); assert.equal(f.calls.some(call => call[0] === 'close'), false);
  f.source.protected = true;
  await assert.rejects(f.manager.options('codex-' + SID), { code: 'TRANSFER_SOURCE_PROTECTED' });
});

test('concurrent starts are serialized, identical requests deduplicate, conflicting content refuses', async t => {
  const f = await fixture(t); let release;
  f.lifecycle.start = async () => { await new Promise(resolve => { release = resolve; }); f.state.targetRunning = true; return { code: 'APP_STARTING' }; };
  await Promise.all([f.manager.start(f.request), f.manager.start(f.request)]);
  await assert.rejects(f.manager.start({ ...f.request, requestId: 'concurrent-request-2' }), { code: 'TRANSFER_BUSY' });
  await assert.rejects(f.manager.start({ ...f.request, note: 'different' }), { code: 'REQUEST_ID_CONFLICT' });
  while (!release) await new Promise(resolve => setImmediate(resolve));
  release(); await f.manager.running; assert.equal((await f.manager.status(f.request.requestId)).state, 'completed');
});

test('restart marks an in-flight transfer interrupted without executing any input', async t => {
  const f = await fixture(t); f.lifecycle.start = async () => { throw error('TARGET_UNAVAILABLE'); };
  await f.run(); const record = await f.manager.read(f.request.requestId);
  record.state = 'running'; record.error = null; record.steps.find(step => step.id === 'start').state = 'running'; await f.manager.save(record);
  f.calls.length = 0; const reboot = new TransferManager(f.options);
  await Promise.all([reboot.initialize(), reboot.initialize()]);
  const result = await reboot.status(f.request.requestId); assert.equal(result.state, 'interrupted'); assert.equal(result.canRetry, false);
  assert.equal((await reboot.start(f.request)).deduplicated, true); assert.equal(f.calls.length, 0);
});

test('index persistence failure prevents every external input', async t => {
  const f = await fixture(t); f.manager.saveIndex = async () => { throw error('DISK_FAILED'); };
  await assert.rejects(f.manager.start(f.request), { code: 'TRANSFER_STORAGE_UNAVAILABLE' }); assert.equal(f.calls.length, 0);
});

test('a transfer whose index and failed state both fail to save does not leave its source held', async t => {
  const f = await fixture(t), save = f.manager.save.bind(f.manager);
  let saves = 0;
  // The first record write succeeds; the index and then the failed state do not.
  f.manager.save = async record => { if (++saves > 1) throw error('DISK_FAILED'); return save(record); };
  f.manager.saveIndex = async () => { throw error('DISK_FAILED'); };
  await assert.rejects(f.manager.start(f.request), { code: 'TRANSFER_STORAGE_UNAVAILABLE' });
  assert.equal(f.calls.length, 0, 'nothing was executed');
  // After a restart only the disk remains, where that record still reads
  // "running". Its source is not held: a new explicit transfer can start.
  const reboot = new TransferManager(f.options);
  await reboot.start({ ...f.request, requestId: 'after-storage-failure' }); await reboot.running;
  assert.equal((await reboot.status('after-storage-failure')).state, 'completed');
  assert.equal(f.calls.filter(call => call[0] === 'send').length, 1);
});

test('a source held by an unchecked transfer is reported as held, not as a storage failure', async t => {
  const f = await fixture(t);
  f.manager.reserveSource = async () => { throw error('TRANSFER_SOURCE_PENDING'); };
  await assert.rejects(f.manager.start(f.request), { code: 'TRANSFER_SOURCE_PENDING' });
  const record = await f.manager.status(f.request.requestId);
  assert.equal(record.state, 'failed'); assert.equal(record.error.code, 'TRANSFER_SOURCE_PENDING'); assert.equal(f.calls.length, 0);
});

test('checking an unknown transfer releases its source for a new explicit transfer and sends nothing itself', async t => {
  const f = await fixture(t), confirmed = f.target.send;
  f.target.send = async (text, requestId) => { f.calls.push(['send', { text, requestId }]); throw error('CONTROL_OUTCOME_UNKNOWN', true); };
  const first = await f.run({ ...f.request, keepSource: true });
  assert.equal(first.state, 'unknown'); assert.equal(first.canAcknowledge, true); assert.match(first.error.message, /不要再次发送.*我已核对，解除未决/);
  assert.equal(Object.hasOwn(first.error, 'detail'), false);
  await assert.rejects(f.manager.start({ ...f.request, requestId: 'fresh-replay-2', keepSource: true }), { code: 'TRANSFER_SOURCE_PENDING' });
  const before = f.calls.length, checked = await f.manager.acknowledge(f.request.requestId);
  assert.equal(checked.state, 'unknown', 'what the computer could not confirm stays on the record');
  assert.equal(checked.steps.find(step => step.id === 'send').state, 'unknown');
  assert.equal(checked.canAcknowledge, false); assert.equal(checked.acknowledgedAt, f.state.time); assert.equal(checked.canRetry, false);
  assert.match(checked.error.message, /你已经核对并解除.*可以回到原对话重新转交/); assert.doesNotMatch(checked.error.message, /不要再次发送/);
  assert.equal((await f.manager.acknowledge(f.request.requestId)).deduplicated, true);
  assert.equal((await f.manager.options(SOURCE)).blockedRequestId, undefined);
  // The original request ID still names the original record: it is never executed again.
  assert.equal((await f.manager.start({ ...f.request, keepSource: true })).deduplicated, true);
  assert.equal(f.calls.length, before, 'acknowledging sends, starts and closes nothing');
  const reboot = new TransferManager(f.options);
  assert.equal((await reboot.status(f.request.requestId)).acknowledgedAt, checked.acknowledgedAt);
  f.target.send = confirmed;
  await reboot.start({ ...f.request, requestId: 'after-check-2', keepSource: true }); await reboot.running;
  assert.equal((await reboot.status('after-check-2')).state, 'completed'); assert.equal(f.calls.filter(call => call[0] === 'send').length, 2);
});

test('only a stopped transfer whose outcome is unconfirmed can be acknowledged', async t => {
  const f = await fixture(t);
  await assert.rejects(f.manager.acknowledge('missing-request-1'), { code: 'TRANSFER_NOT_FOUND' });
  await assert.rejects(f.manager.acknowledge('bad id'), { code: 'INVALID_REQUEST_ID' });
  const done = await f.run(); assert.equal(done.state, 'completed'); assert.equal(done.canAcknowledge, false);
  await assert.rejects(f.manager.acknowledge(f.request.requestId), { code: 'TRANSFER_ACKNOWLEDGE_UNAVAILABLE' });
  const g = await fixture(t); g.lifecycle.start = async () => { throw error('TARGET_UNAVAILABLE'); };
  const failed = await g.run(); assert.equal(failed.state, 'failed'); assert.equal(failed.canAcknowledge, false);
  await assert.rejects(g.manager.acknowledge(g.request.requestId), { code: 'TRANSFER_ACKNOWLEDGE_UNAVAILABLE' });
  const h = await fixture(t); let release;
  h.lifecycle.start = async () => { await new Promise(resolve => { release = resolve; }); h.state.targetRunning = true; return { code: 'APP_STARTING' }; };
  const started = await h.manager.start(h.request); assert.equal(started.canAcknowledge, false);
  await assert.rejects(h.manager.acknowledge(h.request.requestId), { code: 'TRANSFER_ACKNOWLEDGE_UNAVAILABLE' });
  while (!release) await new Promise(resolve => setImmediate(resolve));
  release(); await h.manager.running; assert.equal((await h.manager.status(h.request.requestId)).state, 'completed');
});

test('an interrupted transfer that had closed its source can reuse its summary once the user has checked it', async t => {
  const f = await fixture(t, 'pal'), create = f.codex.create; f.codex.create = async () => { throw error('TARGET_UNAVAILABLE'); };
  await f.run(); const record = await f.manager.read(f.request.requestId);
  // As a bridge that stopped while creating the Codex conversation would have left it.
  record.state = 'running'; record.error = null; record.steps.find(step => step.id === 'create').state = 'running'; await f.manager.save(record);
  const reboot = new TransferManager(f.options), interrupted = await reboot.status(f.request.requestId);
  assert.equal(interrupted.state, 'interrupted'); assert.equal(interrupted.canRetry, false); assert.equal(interrupted.canAcknowledge, true);
  await assert.rejects(reboot.start({ requestId: 'retry-unchecked-2', retryOf: f.request.requestId, target: 'codex' }), { code: 'TRANSFER_RETRY_UNAVAILABLE' });
  await assert.rejects(reboot.retryOptions(f.request.requestId), { code: 'TRANSFER_RETRY_UNAVAILABLE', message: /先核对并在这条记录里解除/ });
  const checked = await reboot.acknowledge(f.request.requestId);
  assert.equal(checked.state, 'interrupted'); assert.equal(checked.canRetry, true); assert.match(checked.error.message, /重新启动了.*你已经核对并解除.*可以用同一份摘要重新转交/);
  assert.equal((await reboot.retryOptions(f.request.requestId)).retryOf, f.request.requestId);
  f.codex.create = create; f.calls.length = 0;
  await reboot.start({ requestId: 'retry-checked-3', retryOf: f.request.requestId, target: 'codex' }); await reboot.running;
  const retried = await reboot.status('retry-checked-3');
  assert.equal(retried.state, 'completed'); assert.equal(retried.summary.path, checked.summary.path);
  assert.deepEqual(f.calls.map(call => call[0]), ['create'], 'the closed source is not closed again and its summary is not rewritten');
});

test('acknowledging while the unknown outcome is still being saved waits for that save and is not overwritten by it', async t => {
  const f = await fixture(t);
  f.target.send = async (text, requestId) => { f.calls.push(['send', { text, requestId }]); throw error('CONTROL_OUTCOME_UNKNOWN', true); };
  const save = f.manager.save.bind(f.manager); let hold = null, release = null;
  f.manager.save = async record => {
    if (record.state === 'unknown' && !record.acknowledgedAt && !hold) {
      // A slow disk: this save already holds the content it will write, and lands late.
      const stale = structuredClone(record);
      hold = new Promise(resolve => { release = resolve; }); await hold;
      await save(stale); f.manager.records.set(record.requestId, record); return;
    }
    return save(record);
  };
  await f.manager.start({ ...f.request, keepSource: true });
  while (!release) await new Promise(resolve => setImmediate(resolve));
  const shown = await f.manager.status(f.request.requestId);
  assert.equal(shown.state, 'unknown'); assert.equal(shown.canAcknowledge, true, 'a phone reading now is offered the acknowledgement');
  const acknowledging = f.manager.acknowledge(f.request.requestId);
  for (let index = 0; index < 5; index++) await new Promise(resolve => setImmediate(resolve));
  release(); const checked = await acknowledging; await f.manager.running;
  assert.ok(Number.isSafeInteger(checked.acknowledgedAt));
  const reboot = new TransferManager(f.options);
  assert.equal((await reboot.status(f.request.requestId)).acknowledgedAt, checked.acknowledgedAt, 'the acknowledgement is the last record saved');
  assert.equal(f.calls.filter(call => call[0] === 'send').length, 1);
});

test('an acknowledgement that cannot be saved releases nothing, and older records keep the message they stored', async t => {
  const f = await fixture(t);
  f.target.send = async (text, requestId) => { f.calls.push(['send', { text, requestId }]); throw error('CONTROL_OUTCOME_UNKNOWN', true); };
  await f.run({ ...f.request, keepSource: true });
  const save = f.manager.save.bind(f.manager); f.manager.save = async () => { throw error('DISK_FAILED'); };
  await assert.rejects(f.manager.acknowledge(f.request.requestId), { code: 'TRANSFER_STORAGE_UNAVAILABLE' });
  f.manager.save = save;
  assert.equal((await f.manager.status(f.request.requestId)).canAcknowledge, true);
  assert.equal((await f.manager.options(SOURCE)).blockedRequestId, f.request.requestId);
  const record = await f.manager.read(f.request.requestId);
  delete record.error.detail; record.error.message = '旧版本写下的说明。'; await f.manager.save(record);
  const reboot = new TransferManager(f.options);
  assert.equal((await reboot.status(f.request.requestId)).error.message, '旧版本写下的说明。');
  const checked = await reboot.acknowledge(f.request.requestId);
  assert.equal(checked.error.message, '旧版本写下的说明。'); assert.equal(checked.canAcknowledge, false); assert.ok(checked.acknowledgedAt);
  assert.equal((await reboot.options(SOURCE)).blockedRequestId, undefined);
});

test('failure to save after target input becomes unknown and cannot retry', async t => {
  const f = await fixture(t), save = f.manager.save.bind(f.manager);
  f.manager.save = async record => { if (record.steps.some(step => step.id === 'send' && step.state === 'done')) throw error('DISK_FAILED'); return save(record); };
  const result = await f.run(); assert.equal(result.state, 'unknown'); assert.equal(result.canRetry, false);
  assert.equal(f.calls.filter(call => call[0] === 'send').length, 1);
});

test('transfer rejects paths, commands, malformed identities and same-account targets', async t => {
  const f = await fixture(t);
  for (const extra of [{ path: f.root }, { command: 'anything' }, { pid: 11 }, { requestId: '../bad' }, { sourceConversationId: 'not-uuid' }, { note: 'line1\nline2' }]) {
    await assert.rejects(f.manager.start({ ...f.request, ...extra }));
  }
  await assert.rejects(f.manager.start({ ...f.request, target: 'codex' }), { code: 'TRANSFER_SAME_ACCOUNT' });
  assert.equal(f.calls.length, 0);
});

test('long Unicode display badges keep the durable index below its private-reader limit', async t => {
  const f = await fixture(t); await f.manager.initialize();
  f.manager.completed = Array.from({ length: 60 }, (_, index) => ({ requestId: 'long-request-' + index,
    targetId: 'pal-cli-lab', conversationId: TID, sourceLabel: '源'.repeat(80), projectName: '项目'.repeat(60), completedAt: f.state.time }));
  await f.manager.saveIndex();
  const file = path.join(f.root, '.aimix-local', 'transfer-operations', 'index.json');
  assert.ok((await fs.stat(file)).size < 32768);
  const reboot = new TransferManager(f.options); await reboot.initialize();
  assert.equal(reboot.storageError, null); assert.ok(reboot.completed.length > 0); assert.ok(reboot.completed.length < 60);
});

test('an emptied note on a retry stays empty instead of reviving the earlier note', async t => {
  const f = await fixture(t, 'pal'), create = f.codex.create; f.codex.create = async () => { throw error('TARGET_UNAVAILABLE'); };
  const failed = await f.run({ ...f.request, note: '旧的补充说明' }); assert.equal(failed.state, 'failed');
  f.codex.create = create;
  const retried = await f.run({ requestId: 'retry-request-note', retryOf: f.request.requestId, target: 'codex', note: '' });
  assert.equal(retried.state, 'completed');
  const saved = JSON.parse(await fs.readFile(path.join(f.root, '.aimix-local', 'transfer-operations',
    require('node:crypto').createHash('sha256').update('retry-request-note').digest('hex') + '.json'), 'utf8'));
  assert.equal(saved.note, ''); assert.doesNotMatch(saved.message, /旧的补充说明/);
});

test('a transient storage failure at start-up does not disable transfers until a restart', async t => {
  const f = await fixture(t);
  const manager = new TransferManager(f.options), directory = manager.directory.bind(manager);
  let fail = true;
  manager.directory = async () => { if (fail) throw Object.assign(new Error('locked'), { code: 'EBUSY' }); return directory(); };
  await manager.initialize(); assert.ok(manager.storageError);
  fail = false;
  await manager.initialize(); assert.equal(manager.storageError, null);
});

test('the latest transfer stays readable for a reconnecting phone after many other records', async t => {
  const f = await fixture(t); await f.manager.initialize();
  const latest = await f.run(); f.manager.latest = latest.requestId;
  for (let index = 0; index < 80; index++) f.manager.records.set('older-' + index, { requestId: 'older-' + index });
  await f.manager.save(f.manager.records.get(latest.requestId));
  assert.equal(f.manager.activity()?.requestId, latest.requestId);
});
