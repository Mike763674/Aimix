'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { ClaudeDirectControlSession } = require('../bridge/claude-direct-control-session.cjs');
const { validateControlSources } = require('../bridge/control-sources.cjs');
const { createBridgeServer } = require('../bridge/server.cjs');
const { windowProfileId } = require('../bridge/claude-profile.cjs');

const bindingFor = (id = 'pal-cli-lab') => {
  const spare = id === 'claude-spare', root = spare ? 'D:\\ClaudeCodeCLI-SpareAccount-20261115' : 'D:\\SyntheticPal';
  const sessionId = spare ? '00000000-0000-4000-8000-000000000222' : '00000000-0000-4000-8000-000000000111';
  return { profileId: id, phase: 'read-only', pid: spare ? 222 : 111, createdAt: spare ? '134000000000000222' : '134000000000000111',
    executable: root + '\\bin\\claude.exe', configDir: root + '\\config',
    sessionFile: root + '\\config\\projects\\fixture\\' + sessionId + '.jsonl', sessionId };
};
const membersFor = binding => [binding.pid, binding.pid + 1000];
const snapshot = binding => ({ ok: true, pid: binding.pid, identity: { exe: binding.executable, createdAt: binding.createdAt } });

async function temporary(t) {
  const project = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'aimix-direct-claude-')));
  t.after(async () => {
    const resolved = await fs.realpath(project), relative = path.relative(await fs.realpath(os.tmpdir()), resolved);
    assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative));
    assert.match(path.basename(resolved), /^aimix-direct-claude-/);
    await fs.rm(resolved, { recursive: true, force: true });
  });
  return project;
}

function makeSession(projectRoot, binding = bindingFor(), overrides = {}) {
  let now = 1000, status = 'idle', events = [], nativeError = null, seq = 0;
  const calls = [];
  const session = new ClaudeDirectControlSession(binding, { projectRoot, autoPoll: false, now: () => now,
    control: { approvedConsolePids: membersFor(binding), receiptDirectory: path.join(projectRoot, '.aimix-local', 'control-receipts') },
    validateSelection: async () => binding, identify: async () => snapshot(binding),
    readRegistry: async () => ({ pid: binding.pid, sessionId: binding.sessionId, status }),
    createReader: () => ({ readNew: async () => { const batch = events; events = []; return { events: batch, warnings: [], reset: false }; }, close: async () => {}, ...(overrides.reader || {}) }),
    invokeNative: async request => {
      calls.push(request);
      if (nativeError) throw nativeError;
      if (overrides.native) await overrides.native(request, session);
      return { ...snapshot(binding), consolePids: membersFor(binding),
        code: request.operation === 'check-editor' ? 'EDITOR_READY' : request.operation === 'probe' ? 'PROBE_OK' : request.operation === 'screen' ? 'SCREEN_CAPTURED' : request.operation === 'send' ? 'INPUT_QUEUED' : 'STOP_QUEUED',
        ...(request.operation === 'check-editor' ? { editorEventsWritten: 0, acknowledged: false } : {}),
        ...(request.operation === 'send' ? { eventsWritten: (request.text.length + 1) * 2, submitted: true, acknowledged: false } : {}),
        ...(request.operation === 'stop' ? { eventsWritten: 2, acknowledged: false } : {}),
        ...(request.operation === 'screen' ? { acknowledged: false, screen: { text: 'fixture', columns: 20, rows: 1, clipped: false, cursor: null } } : {}) };
    } });
  return { session, calls, binding, setStatus: value => { status = value; }, setTime: value => { now = value; },
    setNativeError: value => { nativeError = value; },
    push: (text, role = 'user') => events.push({ id: 'event-' + (++seq), seq, sourceId: binding.profileId, type: 'message', role, text }),
    inputs: () => calls.filter(value => ['send', 'stop'].includes(value.operation)) };
}

test('two same-account windows send to separate native PIDs and keep independent unresolved state across restart', async t => {
  const project = await temporary(t);
  const firstBinding = bindingFor('claude-spare'); firstBinding.profileId = windowProfileId(firstBinding);
  const secondBinding = { ...bindingFor('claude-spare'), pid: 333, createdAt: '134000000000000333',
    sessionId: '00000000-0000-4000-8000-000000000333' };
  secondBinding.sessionFile = secondBinding.configDir + '\\projects\\other\\' + secondBinding.sessionId + '.jsonl';
  secondBinding.profileId = windowProfileId(secondBinding);
  const first = makeSession(project, firstBinding), second = makeSession(project, secondBinding);
  await first.session.initialize(); await second.session.initialize();
  t.after(() => Promise.all([first.session.close(), second.session.close()]));
  await first.session.send('window one', 'first-window-send');
  assert.equal(second.session.info().control.state, 'ready');
  await second.session.send('window two', 'second-window-send');
  assert.deepEqual(first.inputs().map(value => [value.pid, value.text]), [[222, 'window one']]);
  assert.deepEqual(second.inputs().map(value => [value.pid, value.text]), [[333, 'window two']]);
  second.push('window two'); await second.session.pump();
  assert.equal(second.session.info().control.state, 'ready');
  assert.notEqual(first.session.info().control.state, 'ready');
  await first.session.close();
  const restarted = makeSession(project, firstBinding); t.after(() => restarted.session.close());
  await restarted.session.initialize();
  assert.equal(restarted.session.info().control.state, 'unknown');
  assert.equal(second.session.info().control.state, 'ready');
  await assert.rejects(restarted.session.send('window one', 'first-window-send'), { code: 'CONTROL_OUTCOME_UNKNOWN' });
  assert.equal(restarted.inputs().length, 0);
  assert.notEqual(first.session.operationStore.directory, second.session.operationStore.directory);
});

test('a dynamic window ID cannot be rebound to a replacement process generation', async t => {
  const project = await temporary(t), binding = bindingFor('claude-spare'); binding.profileId = windowProfileId(binding);
  assert.throws(() => makeSession(project, { ...binding, createdAt: '134000000000000999' }), { code: 'CLAUDE_WINDOW_ID_MISMATCH' });
});

test('Pal and spare-account direct control require no enable/token and persist before guarded native input', async t => {
  const project = await temporary(t);
  for (const id of ['pal-cli-lab', 'claude-spare']) {
    const env = makeSession(project, bindingFor(id), { native: async (request, session) => {
      if (request.operation !== 'send') return;
      assert.equal(request.requireEmptyInput, true);
      const saved = (await session.operationStore.read(session.binding.sessionId)).value;
      assert.equal(saved.pending.requestId, id + '-send');
      assert.equal(saved.pending.state, 'pending');
      assert.equal(JSON.stringify(saved).includes('私有测试'), false);
    } });
    try {
      await env.session.initialize();
      assert.equal(env.session.info().control.state, 'ready');
      assert.equal(env.session.info().control.mode, 'direct');
      assert.equal(env.session.info().capabilities.write, true);
      assert.equal(env.session.info().capabilities.connect, false);
      assert.equal('expiresAt' in env.session.info().control, false);
      const sent = await env.session.send('私有测试 😀', id + '-send');
      assert.equal(sent.code, 'INPUT_QUEUED');
      assert.equal(env.calls.some(value => value.operation === 'probe' && value.requireEmptyInput === true), true);
      const again = await env.session.send('私有测试 😀', id + '-send');
      assert.equal(again.deduplicated, true);
      assert.equal(env.inputs().length, 1);
      env.push('私有测试 😀'); await env.session.pump();
      assert.equal(env.session.info().control.state, 'ready');
      assert.equal(env.session.info().control.lastAction.code, 'TRANSCRIPT_CONFIRMED');
      const saved = (await env.session.operationStore.read(env.binding.sessionId)).value;
      assert.equal(saved.pending, null);
      assert.equal(saved.lastAction.state, 'confirmed');
      env.setStatus('busy'); await env.session.pump();
      assert.equal(env.session.info().capabilities.stop, true);
      const stopped = await env.session.stop({ requestId: id + '-stop' });
      assert.equal(stopped.code, 'STOP_QUEUED');
      env.setStatus('idle'); await env.session.pump();
      assert.equal(env.session.info().control.lastAction.code, 'CLI_IDLE_OBSERVED');
      assert.equal(env.inputs().filter(item => item.operation === 'stop').length, 1);
      assert.equal((await env.session.screen()).profileId, id);
    } finally { await env.session.close(); }
  }
});

test('restart restores unresolved input as unknown; acknowledgement never replays and old request stays fenced', async t => {
  const project = await temporary(t), first = makeSession(project);
  await first.session.initialize(); await first.session.send('once only', 'restart-send'); await first.session.close();
  const next = makeSession(project);
  try {
    await next.session.initialize();
    assert.equal(next.session.info().control.state, 'unknown');
    assert.equal(next.session.info().capabilities.write, false);
    assert.equal(next.session.info().capabilities.acknowledge, true);
    await assert.rejects(next.session.acknowledge({ requestId: 'stale-request' }), { code: 'ACKNOWLEDGEMENT_STALE' });
    await assert.rejects(next.session.send('new', 'different-id'), { code: 'CONTROL_RECONNECT_REQUIRED' });
    await assert.rejects(next.session.send('once only', 'restart-send'), { code: 'CONTROL_OUTCOME_UNKNOWN' });
    await next.session.acknowledge({ requestId: 'restart-send' });
    assert.equal(next.inputs().length, 0);
    assert.equal(next.session.info().control.state, 'ready');
    await next.session.send('fresh task', 'fresh-request');
    assert.equal(next.inputs().length, 1);
    next.push('fresh task'); await next.session.pump();
    await assert.rejects(next.session.send('once only', 'restart-send'), { code: 'REQUEST_CANCELLED' });
    assert.equal(next.inputs().length, 1);
  } finally { await next.session.close(); }
});

test('explicit rebind to a new process preserves unknown outcomes but permits a previously settled conversation', async t => {
  const project = await temporary(t), first = makeSession(project);
  await first.session.initialize(); await first.session.send('old process', 'old-request');
  first.push('old process'); await first.session.pump(); await first.session.close();
  const rebinding = { ...bindingFor(), pid: 333, createdAt: '134000000000000333' };
  const next = makeSession(project, rebinding);
  await next.session.initialize();
  assert.equal(next.session.info().control.state, 'ready');
  await next.session.send('new process', 'new-request'); await next.session.close();
  const third = makeSession(project, { ...rebinding, pid: 444, createdAt: '134000000000000444' });
  try {
    await third.session.initialize();
    assert.equal(third.session.info().control.state, 'unknown');
    assert.equal(third.session.info().control.lastAction.code, 'CONTROL_BINDING_CHANGED');
    await assert.rejects(third.session.acknowledge({ requestId: 'old-request' }), { code: 'ACKNOWLEDGEMENT_STALE' });
    await third.session.acknowledge({ requestId: 'new-request' });
    assert.equal(third.session.info().control.state, 'ready');
    assert.equal(third.inputs().length, 0);
    await assert.rejects(third.session.send('new process', 'new-request'), { code: 'REQUEST_CANCELLED' });
  } finally { await third.session.close(); }
});

test('same UUID in distinct explicitly bound accounts has separate operation state', async t => {
  const project = await temporary(t), pal = bindingFor(), originalSpare = bindingFor('claude-spare');
  const spare = { ...originalSpare, sessionId: pal.sessionId, sessionFile: originalSpare.sessionFile.replace(originalSpare.sessionId, pal.sessionId) };
  const left = makeSession(project, pal), right = makeSession(project, spare);
  try {
    await left.session.initialize(); await right.session.initialize();
    await left.session.send('pal test', 'pal-only-request');
    assert.equal(right.session.info().control.state, 'ready');
    assert.equal((await right.session.operationStore.read(spare.sessionId)).value.pending, null);
    assert.equal((await left.session.operationStore.read(pal.sessionId)).value.pending.requestId, 'pal-only-request');
  } finally { await left.session.close(); await right.session.close(); }
});

test('guarded probe rejects an existing local draft before receipt or input without blocking future valid sends', async t => {
  const project = await temporary(t), env = makeSession(project);
  try {
    await env.session.initialize();
    env.setNativeError(Object.assign(new Error('draft'), { code: 'INPUT_NOT_EMPTY' }));
    await assert.rejects(env.session.send('do not overwrite draft', 'draft-test'), { code: 'INPUT_NOT_EMPTY' });
    assert.equal(env.inputs().length, 0);
    assert.equal(env.session.info().control.state, 'ready');
    assert.equal((await env.session.operationStore.read(env.binding.sessionId)).value.pending, null);
    env.setNativeError(null);
    await env.session.send('safe', 'ready-test');
    assert.equal(env.inputs().length, 1);
  } finally { await env.session.close(); }
});

test('missing confirmation becomes durable unknown, does not accept late records, and cannot be acknowledged while still queued', async t => {
  const project = await temporary(t), env = makeSession(project);
  try {
    await env.session.initialize(); await env.session.send('pending', 'pending-request');
    await assert.rejects(env.session.acknowledge({ requestId: 'pending-request' }), { code: 'CONTROL_ACTION_PENDING' });
    env.setTime(32000); await env.session.pump();
    assert.equal(env.session.info().control.state, 'unknown');
    env.push('pending'); await env.session.pump();
    assert.equal(env.session.info().control.state, 'unknown');
    assert.equal((await env.session.operationStore.read(env.binding.sessionId)).value.unknown, true);
    await env.session.acknowledge({ requestId: 'pending-request' });
    assert.equal(env.session.info().control.state, 'ready');
    assert.equal(env.inputs().length, 1);
  } finally { await env.session.close(); }
});

test('client-only unknown acknowledgement in ready state fences a delayed POST across restart', async t => {
  const project = await temporary(t), env = makeSession(project);
  await env.session.initialize();
  const cleared = await env.session.acknowledge({ requestId: 'never-arrived-request' });
  assert.equal(cleared.code, 'CONTROL_REVIEW_ACKNOWLEDGED');
  assert.equal(env.inputs().length, 0);
  await assert.rejects(env.session.send('late request', 'never-arrived-request'), { code: 'REQUEST_CANCELLED' });
  await env.session.close();
  const next = makeSession(project);
  try {
    await next.session.initialize();
    await assert.rejects(next.session.send('late request', 'never-arrived-request'), { code: 'REQUEST_CANCELLED' });
    assert.equal(next.inputs().length, 0);
    await next.session.send('new task', 'truly-new-request');
    assert.equal(next.inputs().length, 1);
  } finally { await next.session.close(); }
});

test('a new CLI conversation inherits an old unresolved operation and review clears both records without input', async t => {
  const project = await temporary(t), old = makeSession(project);
  await old.session.initialize(); await old.session.send('old uncertain work', 'old-cli-unknown-request'); await old.session.close();
  const oldBinding = bindingFor(), newId = '00000000-0000-4000-8000-000000000555';
  const nextBinding = { ...oldBinding, pid: 555, createdAt: '134000000000000555', sessionId: newId,
    sessionFile: oldBinding.sessionFile.replace(oldBinding.sessionId, newId) };
  const next = makeSession(project, nextBinding);
  await next.session.initialize(); await next.session.inheritUnresolved(oldBinding.sessionId);
  assert.equal(next.session.info().control.state, 'unknown');
  assert.equal(next.session.info().control.pending.requestId, 'old-cli-unknown-request');
  assert.equal((await next.session.operationStore.read(oldBinding.sessionId)).value.unknown, true);
  await next.session.close();
  const restarted = makeSession(project, nextBinding);
  try {
    await restarted.session.initialize();
    assert.equal(restarted.session.info().control.state, 'unknown');
    await assert.rejects(restarted.session.acknowledge({ requestId: 'wrong-old-request' }), { code: 'ACKNOWLEDGEMENT_STALE' });
    await restarted.session.acknowledge({ requestId: 'old-cli-unknown-request' });
    assert.equal(restarted.session.info().control.state, 'ready'); assert.equal(restarted.inputs().length, 0);
    assert.equal((await restarted.session.operationStore.read(oldBinding.sessionId)).value.pending, null);
    await assert.rejects(restarted.session.send('old uncertain work', 'old-cli-unknown-request'), { code: 'REQUEST_CANCELLED' });
  } finally { await restarted.session.close(); }
});

test('bound Pal windows require the same account directory and cannot share a process, transcript or console membership', () => {
  const pal = bindingFor(); pal.profileId = windowProfileId(pal);
  const second = { ...bindingFor(), pid: 222, createdAt: '134000000000000222', sessionId: '00000000-0000-4000-8000-000000000222' };
  second.sessionFile = second.configDir + '\\projects\\fixture\\' + second.sessionId + '.jsonl';
  second.profileId = windowProfileId(second);
  const reads = [pal, second].map(binding => ({ id: binding.profileId, mode: 'read-only', provider: 'claude', binding }));
  const sources = [pal, second].map(binding => ({ id: binding.profileId, mode: 'console-input', binding, approvedConsolePids: membersFor(binding) }));
  assert.equal(validateControlSources(sources, reads).length, 2);
  for (const changed of [{ pid: pal.pid }, { configDir: 'D:\\DifferentPal\\config' }, { executable: 'D:\\DifferentPal\\bin\\claude.exe' }, { sessionFile: pal.sessionFile }]) {
    const collision = { ...second, ...changed };
    assert.throws(() => validateControlSources([sources[0], { ...sources[1], binding: collision, approvedConsolePids: membersFor(collision) }],
      [reads[0], { ...reads[1], binding: collision }]), { code: 'INVALID_CONTROL_SOURCE' });
  }
  assert.throws(() => validateControlSources([sources[0], { ...sources[1], approvedConsolePids: [...sources[1].approvedConsolePids, pal.pid] }], reads), { code: 'INVALID_CONTROL_SOURCE' });
});

test('HTTP exposes direct Claude controls only for a complete binding and rejects client tokens or targets', async t => {
  const project = await temporary(t), binding = bindingFor(); binding.profileId = windowProfileId(binding);
  const readSources = [{ id: binding.profileId, mode: 'read-only', provider: 'claude', binding }];
  const controlSources = [{ id: binding.profileId, mode: 'console-input', binding, approvedConsolePids: membersFor(binding) }];
  const env = makeSession(project, binding);
  const app = createBridgeServer({ projectRoot: project, directory: path.join(project, '.aimix-lab', 'run'),
    readSources, controlSources, createControlSession: () => env.session });
  try {
    const origin = await app.listen(0), bootstrap = await fetch(origin + '/api/bootstrap').then(res => res.json());
    const selected = bootstrap.profiles.find(item => item.id === binding.profileId);
    assert.equal(selected.control.kind, 'claude-console');
    assert.equal(selected.capabilities.write, true);
    const api = async (action, payload) => {
      const res = await fetch(origin + '/api/profiles/' + binding.profileId + '/' + action, { method: 'POST',
        headers: { 'content-type': 'application/json', 'x-aimix-csrf': bootstrap.csrfToken }, body: JSON.stringify(payload) });
      return { status: res.status, body: await res.json() };
    };
    assert.equal((await api('connect', {})).status, 405);
    assert.equal((await api('renew', {})).status, 405);
    assert.equal((await api('messages', { text: 'safe', requestId: 'http-request', controlToken: 'unwanted' })).status, 400);
    assert.equal((await api('messages', { text: 'safe', requestId: 'http-request', pid: 999 })).status, 400);
    const sent = await api('messages', { text: 'safe', requestId: 'http-request' });
    assert.equal(sent.status, 202, JSON.stringify(sent.body));
    assert.equal(sent.body.controlToken, undefined);
    assert.equal(env.inputs().length, 1);
    assert.equal((await fetch(origin + '/api/profiles/pal-cli-lab/events')).status, 403);
  } finally { await app.close(); }
});

test('busy Claude sends persist queue proof and accept another correction after the original CLI enqueue', async t => {
  const project = await temporary(t), binding = bindingFor();
  const { createClaudeQueueTracker } = require('../bridge/claude-busy-send.cjs');
  const queue = createClaudeQueueTracker({ sessionId: binding.sessionId });
  const env = makeSession(project, binding, { reader: { queueEvidence: () => queue.snapshot() } });
  try {
    env.setStatus('busy'); await env.session.initialize();
    assert.equal(env.session.info().capabilities.write, true);
    assert.equal(env.session.info().capabilities.busySend, true);
    const result = await env.session.send('working correction', 'busy-integrated');
    assert.equal(result.acknowledged, false);
    assert.equal(env.inputs().length, 1);
    assert.equal(env.inputs()[0].allowBusyInput, true);
    assert.equal((await env.session.operationStore.read(binding.sessionId)).value.pending.busySend, true);
    env.setTime(40000); await env.session.pump();
    assert.equal(env.session.pending.state, 'queued', 'a long tool call must not impose the old 30s timeout');
    queue.observe({ type: 'queue-operation', operation: 'enqueue', sessionId: binding.sessionId, timestamp: new Date(40000).toISOString(), content: 'working correction' });
    await env.session.pump();
    assert.equal(env.session.info().control.lastAction.code, 'CLI_QUEUE_CONFIRMED');
    assert.equal(env.session.info().capabilities.write, true);
    assert.equal((await env.session.send('working correction', 'busy-integrated')).deduplicated, true);
    await env.session.send('second correction', 'busy-second');
    assert.equal(env.inputs().length, 2);
    assert.equal(env.inputs().some(call => call.operation === 'stop'), false);
  } finally { await env.session.close(); }
});

test('busy queue confirmation survives bridge restart without injecting the original message twice', async t => {
  const project = await temporary(t), binding = bindingFor();
  const { createClaudeQueueTracker } = require('../bridge/claude-busy-send.cjs');
  const queue = createClaudeQueueTracker({ sessionId: binding.sessionId });
  const options = { reader: { queueEvidence: () => queue.snapshot() } };
  const first = makeSession(project, binding, options); first.setStatus('busy');
  await first.session.initialize(); await first.session.send('durable correction', 'busy-restart'); await first.session.close();
  const next = makeSession(project, binding, options); next.setStatus('busy'); next.setTime(2000);
  try {
    await next.session.initialize(); assert.equal(next.session.pending.busySend, true);
    queue.observe({ type: 'queue-operation', operation: 'enqueue', sessionId: binding.sessionId, timestamp: new Date(2000).toISOString(), content: 'durable correction' });
    await next.session.pump();
    assert.equal(next.session.pending, null); assert.equal(next.session.info().capabilities.write, true);
    assert.equal((await next.session.send('durable correction', 'busy-restart')).deduplicated, true);
    assert.equal(next.inputs().length, 0);
  } finally { await next.session.close(); }
});

test('compact is sent once and completes only from a new exact-session compaction boundary', async t => {
  const project = await temporary(t); let compaction = { count: 2, latestAt: new Date(500).toISOString() };
  const env = makeSession(project, bindingFor(), { reader: { contextSnapshot: () => ({ available: true, compaction }) } });
  try {
    await env.session.initialize();
    const result = await env.session.command({ command: 'compact', requestId: 'compact-once' });
    assert.equal(result.code, 'CONTEXT_COMPACTION_QUEUED'); assert.equal(result.applied, false);
    assert.equal(env.inputs()[0].text, '/compact');
    const saved = (await env.session.operationStore.read(env.binding.sessionId)).value;
    assert.equal(saved.pending.compact, true); assert.equal(saved.pending.baselineCompaction, 2);
    env.setStatus('busy'); env.setTime(45000); await env.session.pump(); assert.equal(env.session.pending.state, 'queued');
    compaction = { count: 3, latestAt: new Date(45000).toISOString() };
    await env.session.pump(); assert.equal(env.session.pending, null);
    assert.equal(env.session.info().control.lastAction.code, 'CONTEXT_COMPACTED');
    assert.equal((await env.session.command({ command: 'compact', requestId: 'compact-once' })).deduplicated, true);
    assert.equal(env.inputs().length, 1);
    await assert.rejects(env.session.command({ command: 'compact', requestId: 'compact-while-busy' }), { code: 'PAL_NOT_IDLE' });
    assert.equal(env.inputs().length, 1);
  } finally { await env.session.close(); }
});

test('a structured original compact failure releases input and never claims successful compaction', async t => {
  const project = await temporary(t); let compaction = { count: 1, resultCount: 0, latestAt: null, lastResult: null };
  const env = makeSession(project, bindingFor(), { reader: { contextSnapshot: () => ({ available: true, compaction }) } });
  try {
    await env.session.initialize(); await env.session.command({ command: 'compact', requestId: 'compact-failed' });
    compaction = { ...compaction, resultCount: 1, lastResult: { id: 'original-failure', at: new Date(1000).toISOString(), kind: 'failed', code: 'CONTEXT_COMPACTION_FAILED' } };
    await env.session.pump();
    assert.equal(env.session.pending, null); assert.equal(env.session.info().capabilities.write, true);
    assert.equal(env.session.info().control.lastAction.code, 'CONTEXT_COMPACTION_FAILED');
    const previous = await env.session.command({ command: 'compact', requestId: 'compact-failed' });
    assert.equal(previous.acknowledged, true); assert.equal(previous.applied, false); assert.equal(previous.deduplicated, true);
    assert.equal(env.inputs().length, 1);
  } finally { await env.session.close(); }
});

test('late question resolution automatically clears an unknown answer without another key', async t => {
  const project = await temporary(t); let questions = [{ requestId: 'tool-question-late', questions: [] }], resolutions = [];
  const env = makeSession(project, bindingFor(), { reader: { questions: () => questions, questionResolutions: () => resolutions } });
  try {
    env.setStatus('waiting'); await env.session.initialize();
    const record = await env.session.reserve({ ...env.session.descriptor('answer', 'test answer', 'late-answer'), questionRequestId: 'tool-question-late', answerSubmitted: true });
    env.session.markUnknown(record, 'QUESTION_ANSWER_UNCONFIRMED');
    await env.session.pump(); assert.equal(env.session.pending.state, 'unknown');
    questions = []; env.setStatus('busy'); await env.session.pump(); assert.ok(env.session.pending, 'absence alone does not prove an answer');
    resolutions = [{ requestId: 'tool-question-late', failed: false }]; await env.session.pump();
    assert.equal(env.session.pending, null); assert.equal(env.session.info().control.lastAction.code, 'QUESTION_ANSWER_CONFIRMED');
    assert.equal(env.session.info().capabilities.write, true); assert.equal(env.inputs().length, 0);
  } finally { await env.session.close(); }
});

test('a cancelled original question settles the operation without falsely confirming the answer', async t => {
  const project = await temporary(t); let resolutions = [];
  const env = makeSession(project, bindingFor(), { reader: { questionResolutions: () => resolutions } });
  try {
    await env.session.initialize();
    const record = await env.session.reserve({ ...env.session.descriptor('answer', 'uncertain answer', 'cancelled-answer'), questionRequestId: 'cancelled-question', answerSubmitted: true });
    env.session.markUnknown(record, 'QUESTION_ANSWER_UNCONFIRMED');
    resolutions = [{ requestId: 'cancelled-question', failed: true }]; await env.session.pump();
    assert.equal(env.session.pending, null); assert.equal(env.session.info().control.lastAction.code, 'QUESTION_CANCELLED');
    assert.equal(env.session.info().capabilities.write, true); assert.equal(env.inputs().length, 0);
  } finally { await env.session.close(); }
});

test('old queue, compaction and question receipts cannot auto-clear a changed binding, including after another restart', async t => {
  const project = await temporary(t);
  for (const kind of ['busy', 'compact', 'answer']) {
    const original = bindingFor();
    original.sessionId = crypto.randomUUID(); original.sessionFile = original.configDir + '\\projects\\fixture\\' + original.sessionId + '.jsonl';
    const text = 'receipt proof', textHash = crypto.createHash('sha256').update(text).digest('hex');
    const options = { reader: { queueEvidence: () => ({ sequence: 1, entries: [{ seq: 1, sessionId: original.sessionId, at: 1500, textHash }] }),
      contextSnapshot: () => ({ available: true, compaction: { count: 2, latestAt: new Date(1500).toISOString() } }),
      questionResolutions: () => [{ requestId: 'old-question', failed: false }] } };
    const first = makeSession(project, original, options); await first.session.initialize();
    const extra = kind === 'busy' ? { busySend: true, baselineQueueSeq: 0 } : kind === 'compact' ? { compact: true, baselineCompaction: 0 } : { questionRequestId: 'old-question', answerSubmitted: true };
    const action = { busy: 'send', compact: 'command', answer: 'answer' }[kind];
    const record = await first.session.reserve({ ...first.session.descriptor(action, text, 'changed-' + kind), ...extra });
    first.session.markUnknown(record, 'NATIVE_TIMEOUT'); await first.session.close();
    const rebound = { ...original, pid: 9876, createdAt: '134000000000009876' };
    for (let restart = 0; restart < 2; restart++) {
      const next = makeSession(project, rebound, options); next.setTime(2000);
      try {
        await next.session.initialize(); await next.session.pump();
        assert.equal(next.session.pending.code, 'CONTROL_BINDING_CHANGED', kind + ' restart ' + restart);
        assert.equal(next.session.pending.state, 'unknown'); assert.equal(next.session.info().capabilities.write, false);
        assert.equal(next.inputs().length, 0);
      } finally { await next.session.close(); }
    }
  }
});

// --- 0.18.7: fewer helper starts per operation, the same native proof before any key

function countIdentities(env) {
  const state = { count: 0 }, identify = env.session.identify;
  env.session.identify = async value => { state.count++; return identify(value); };
  return state;
}
const helperCalls = (env, from = 0) => env.calls.slice(from).map(call => call.operation +
  (call.requireEmptyInput === true ? ':empty' : '') + (call.allowBusyInput === true ? ':busy' : ''));
const suggestion = { native: async request => {
  if (request.operation === 'probe' && request.requireEmptyInput) throw Object.assign(new Error('synthetic suggestion'), { code: 'INPUT_NOT_EMPTY' });
} };

test('an idle send starts two console helpers: the empty-editor probe as native proof, then the guarded input', async t => {
  const project = await temporary(t), env = makeSession(project); t.after(() => env.session.close());
  await env.session.initialize();
  const identities = countIdentities(env), from = env.calls.length;
  const sent = await env.session.send('hello', 'two-helper-send');
  assert.equal(sent.code, 'INPUT_QUEUED');
  assert.deepEqual(helperCalls(env, from), ['probe:empty', 'send:empty']);
  assert.equal(identities.count, 0, 'no identity-only helper');
  for (const call of env.calls.slice(from)) assert.deepEqual(call.approvedConsolePids, membersFor(env.binding));
});

test('a displayed suggestion is checked only after a plain probe has proven identity and members again', async t => {
  const project = await temporary(t), env = makeSession(project, bindingFor(), suggestion); t.after(() => env.session.close());
  await env.session.initialize();
  const identities = countIdentities(env), from = env.calls.length;
  await env.session.send('hello', 'suggestion-send');
  assert.deepEqual(helperCalls(env, from), ['probe:empty', 'probe', 'check-editor', 'send:empty']);
  assert.equal(identities.count, 0);
});

test('stop and a busy follow-up keep one checked probe before their key-writing helpers', async t => {
  const stopEnv = makeSession(await temporary(t)); t.after(() => stopEnv.session.close());
  await stopEnv.session.initialize(); stopEnv.setStatus('busy'); await stopEnv.session.pump();
  let identities = countIdentities(stopEnv), from = stopEnv.calls.length;
  assert.equal((await stopEnv.session.stop({ requestId: 'two-helper-stop' })).code, 'STOP_QUEUED');
  assert.deepEqual(helperCalls(stopEnv, from), ['probe', 'stop']);
  assert.equal(identities.count, 0);

  const busyEnv = makeSession(await temporary(t)); t.after(() => busyEnv.session.close());
  await busyEnv.session.initialize(); busyEnv.setStatus('busy'); await busyEnv.session.pump();
  identities = countIdentities(busyEnv); from = busyEnv.calls.length;
  assert.equal((await busyEnv.session.send('more context', 'three-helper-busy')).code, 'INPUT_QUEUED');
  assert.deepEqual(helperCalls(busyEnv, from), ['probe', 'check-editor:busy', 'send:empty:busy']);
  assert.equal(identities.count, 0);
});

test('an empty-editor probe that reports a changed console member or process refuses input before any key-writing helper', async t => {
  for (const kind of ['member', 'process']) {
    const env = makeSession(await temporary(t));
    try {
      await env.session.initialize();
      const identities = countIdentities(env), native = env.session.native, from = env.calls.length;
      env.session.native = async request => {
        const result = await native(request);
        if (request.operation !== 'probe') return result;
        return kind === 'member' ? { ...result, consolePids: [env.binding.pid, 9999] }
          : { ...result, identity: { ...result.identity, createdAt: '134000000000000999' } };
      };
      await assert.rejects(env.session.send('hello', 'refused-' + kind), { code: kind === 'member' ? 'CONSOLE_MEMBERS_CHANGED' : 'PROCESS_IDENTITY_MISMATCH' });
      assert.deepEqual(helperCalls(env, from), ['probe:empty'], kind);
      assert.equal(env.inputs().length, 0, kind);
      assert.equal(identities.count, 1, 'a failed proof is classified by the forced identity check');
      assert.equal(env.session.info().capabilities.write, false, kind);
    } finally { await env.session.close(); }
  }
});

test('when both helpers report another process, an idle send ends the session with the identity verdict', async t => {
  const env = makeSession(await temporary(t)); t.after(() => env.session.close());
  await env.session.initialize();
  const changed = { ok: true, pid: env.binding.pid, identity: { exe: env.binding.executable, createdAt: '134000000000000999' } };
  const native = env.session.native;
  env.session.identify = async () => changed;
  env.session.native = async request => ({ ...await native(request), identity: changed.identity });
  await assert.rejects(env.session.send('hello', 'replaced-process'), { code: 'PROCESS_IDENTITY_MISMATCH' });
  assert.equal(env.inputs().length, 0);
  assert.equal(env.session.errorCode, 'PROCESS_IDENTITY_MISMATCH');
  assert.equal(env.session.info().capabilities.read, false);
});

test('the plain probe before a suggestion check refuses a changed console member, so no editor key is written', async t => {
  const env = makeSession(await temporary(t), bindingFor(), suggestion); t.after(() => env.session.close());
  await env.session.initialize();
  const native = env.session.native, from = env.calls.length;
  env.session.native = async request => {
    const result = await native(request);
    return request.operation === 'probe' ? { ...result, consolePids: [env.binding.pid, 9999] } : result;
  };
  await assert.rejects(env.session.send('hello', 'suggestion-refused'), { code: 'CONSOLE_MEMBERS_CHANGED' });
  assert.deepEqual(helperCalls(env, from), ['probe:empty', 'probe']);
  assert.equal(env.inputs().length, 0);
});
