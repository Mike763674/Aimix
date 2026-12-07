'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { ClaudeDirectControlSession } = require('../bridge/claude-direct-control-session.cjs');
const { ClaudeProjectCatalog, commitMovedBinding } = require('../bridge/claude-projects.cjs');
const { createTranscriptReader } = require('../bridge/transcripts.cjs');
const { createBridgeServer } = require('../bridge/server.cjs');

const sessionId = '00000000-0000-4000-8000-000000000123';
const otherId = '00000000-0000-4000-8000-000000000456';
const row = (cwd, uuid = 'first-row', text = 'history', id = sessionId) => JSON.stringify({ type: 'user', uuid, sessionId: id, cwd, message: { role: 'user', content: text } }) + '\n';

async function setup(t) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'aimix-project-select-')));
  t.after(async () => {
    const relative = path.relative(await fs.realpath(os.tmpdir()), root);
    assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative));
    assert.match(path.basename(root), /^aimix-project-select-/);
    await fs.rm(root, { recursive: true, force: true });
  });
  const current = path.join(root, 'current'), target = path.join(root, 'target project & literal');
  const config = path.join(root, 'claude-config'), from = path.join(config, 'projects', 'source'), to = path.join(config, 'projects', 'destination');
  for (const dir of [current, target, from, to, path.join(config, 'sessions'), path.join(root, '.aimix-local')]) await fs.mkdir(dir, { recursive: true });
  const executable = path.join(root, 'claude.exe'); await fs.writeFile(executable, 'owned metadata fixture');
  const originalFile = path.join(from, sessionId + '.jsonl'), movedFile = path.join(to, sessionId + '.jsonl');
  await fs.writeFile(originalFile, row(current));
  await fs.writeFile(path.join(to, otherId + '.jsonl'), row(target, 'target-history', 'other history', otherId));
  const binding = { profileId: 'pal-cli-lab', phase: 'read-only', pid: 123, createdAt: '134000000000000123',
    executable, configDir: config, sessionFile: originalFile, sessionId };
  const state = { cwd: current, status: 'idle' };
  const registry = async () => fs.writeFile(path.join(config, 'sessions', '123.json'), JSON.stringify({ pid: 123, sessionId, ...state }));
  await registry();
  await fs.writeFile(path.join(root, '.aimix-local', 'read-sources.json'), JSON.stringify({ version: 1, sources: [
    { id: 'pal-cli-lab', mode: 'read-only', provider: 'claude', binding }] }));
  await fs.writeFile(path.join(root, '.aimix-local', 'control-sources.json'), JSON.stringify({ version: 1, sources: [
    { id: 'pal-cli-lab', mode: 'console-input', binding, approvedConsolePids: [123] }] }));
  const calls = [];
  function make({ selectedBinding = binding, commit = commitMovedBinding, afterMove, panelAttempts = 1, panelWait, requireTrust = false, trustFailure = false } = {}) {
    let awaitingTrust = false;
    const move = async () => {
      await fs.rename(originalFile, movedFile); if (afterMove) await afterMove(); state.cwd = target; await registry();
    };
    return new ClaudeDirectControlSession(selectedBinding, { projectRoot: root, autoPoll: false, panelAttempts, ...(panelWait ? { panelWait } : {}),
      control: { approvedConsolePids: [123], receiptDirectory: path.join(root, '.aimix-local', 'control-receipts') },
      identify: async bound => ({ ok: true, pid: 123, identity: { exe: bound.executable, createdAt: bound.createdAt } }),
      commitMovedBinding: commit,
      projectCatalog: new ClaudeProjectCatalog({ binding: selectedBinding, scopeBoundary: root, desktopPath: path.join(root, 'Desktop') }),
      invokeNative: async request => {
        calls.push(request);
        const common = { ok: true, pid: 123, identity: { exe: selectedBinding.executable, createdAt: selectedBinding.createdAt }, consolePids: [123] };
        if (request.operation === 'probe') {
          if (request.requireEmptyInput && state.draft) throw Object.assign(new Error('owned draft'), { code: 'INPUT_NOT_EMPTY' });
          return { ...common, code: 'PROBE_OK' };
        }
        if (request.operation === 'project-trust') {
          assert.equal(request.expectedProject, target);
          if (!request.apply) return { ...common, code: 'PROJECT_TRUST_STATUS', trustPrompt: awaitingTrust, acknowledged: false };
          assert.equal(awaitingTrust, true);
          if (trustFailure) throw Object.assign(new Error('owned trust outcome unknown'), { code: 'PROJECT_TRUST_OUTCOME_UNKNOWN', uncertain: true });
          awaitingTrust = false; await move();
          return { ...common, code: 'PROJECT_TRUST_CONFIRMED', editorReady: true, acknowledged: false };
        }
        assert.equal(request.operation, 'send'); assert.equal(request.text, '/cd ' + target); assert.equal(request.requireEmptyInput, true);
        if (requireTrust) awaitingTrust = true; else await move();
        return { ...common, code: 'INPUT_QUEUED', acknowledged: false, submitted: true, eventsWritten: (request.text.length + 1) * 2 };
      } });
  }
  return { root, current, target, config, binding, originalFile, movedFile, state, registry, calls, make };
}

test('project selection sends a fixed literal /cd then follows the same file identity without duplicating history', async t => {
  const env = await setup(t), session = env.make();
  try {
    await session.initialize();
    const before = session.readEvents(); assert.equal(before.events.length, 1);
    const catalog = await session.projects(), selected = catalog.projects.find(item => item.path === env.target);
    assert.equal(selected.selectable, true);
    const result = await session['select-project']({ projectId: selected.id, requestId: 'select-project-001' });
    assert.equal(result.action, 'select-project'); assert.equal(result.code, 'PROJECT_SELECTED');
    assert.equal(result.project.path, env.target); assert.equal(session.binding.sessionFile, env.movedFile);
    assert.equal(session.readEvents().events.length, 1); assert.equal(session.cursor, before.cursor);
    const config = JSON.parse(await fs.readFile(path.join(env.root, '.aimix-local', 'control-sources.json'), 'utf8'));
    assert.equal(config.sources[0].binding.sessionFile, env.movedFile);
    const duplicate = await session['select-project']({ projectId: selected.id, requestId: 'select-project-001' });
    assert.equal(duplicate.deduplicated, true); assert.equal(env.calls.filter(item => item.operation === 'send').length, 1);
    await fs.appendFile(env.movedFile, row(env.target, 'later-row', 'after move'));
    await session.pump();
    assert.equal(session.readEvents().events.length, 2); assert.ok(session.cursor > before.cursor);
  } finally { await session.close(); }
});

test('explicit selected-project trust is applied once before a running CLI move is confirmed', async t => {
  const env = await setup(t), session = env.make({ requireTrust: true });
  try {
    await session.initialize();
    const selected = (await session.projects()).projects.find(item => item.path === env.target);
    const request = { projectId: selected.id, requestId: 'selected-project-trust-once', trustSelectedProject: true };
    const result = await session['select-project'](request);
    assert.equal(result.code, 'PROJECT_SELECTED'); assert.equal(result.currentPath, env.target);
    assert.equal(env.calls.filter(item => item.operation === 'project-trust' && item.apply).length, 1);
    assert.equal(env.calls.filter(item => item.operation === 'send').length, 1);
    assert.equal((await session['select-project'](request)).deduplicated, true);
    assert.equal(env.calls.filter(item => item.operation === 'project-trust' && item.apply).length, 1);
  } finally { await session.close(); }
});

test('uncertain selected-project Trust never repeats Enter or /cd for the same request', async t => {
  const env = await setup(t), session = env.make({ requireTrust: true, trustFailure: true });
  try {
    await session.initialize();
    const selected = (await session.projects()).projects.find(item => item.path === env.target);
    const request = { projectId: selected.id, requestId: 'selected-project-trust-unknown', trustSelectedProject: true };
    await assert.rejects(session['select-project'](request), { code: 'CONTROL_OUTCOME_UNKNOWN' });
    await assert.rejects(session['select-project'](request), { code: 'CONTROL_OUTCOME_UNKNOWN' });
    assert.equal(env.calls.filter(item => item.operation === 'project-trust' && item.apply).length, 1);
    assert.equal(env.calls.filter(item => item.operation === 'send').length, 1);
    assert.equal(env.state.cwd, env.current);
  } finally { await session.close(); }
});

test('legacy project selection without explicit trust never accepts a first-run prompt', async t => {
  const env = await setup(t), session = env.make({ requireTrust: true });
  try {
    await session.initialize();
    const selected = (await session.projects()).projects.find(item => item.path === env.target);
    await assert.rejects(session['select-project']({ projectId: selected.id, requestId: 'selected-project-no-trust' }), { code: 'CONTROL_OUTCOME_UNKNOWN' });
    assert.equal(env.calls.filter(item => item.operation === 'project-trust').length, 0);
    assert.equal(env.calls.filter(item => item.operation === 'send').length, 1);
  } finally { await session.close(); }
});

test('local /cd busy-to-idle transition is observed without extra input and requires a final empty composer', async t => {
  const env = await setup(t);
  let waits = 0;
  const session = env.make({ afterMove: async () => { env.state.status = 'busy'; }, panelAttempts: 3,
    panelWait: async () => { waits++; env.state.status = 'idle'; await env.registry(); } });
  try {
    await session.initialize();
    const selected = (await session.projects()).projects.find(item => item.path === env.target);
    const result = await session['select-project']({ projectId: selected.id, requestId: 'busy-then-idle-project' });
    assert.equal(result.code, 'PROJECT_SELECTED'); assert.equal(waits, 1);
    assert.equal(session.info().executionStatus, 'idle'); assert.equal(session.errorCode, null);
    assert.equal(env.calls.filter(item => item.operation === 'send').length, 1);
    const sendIndex = env.calls.findIndex(item => item.operation === 'send');
    assert.equal(env.calls.slice(sendIndex + 1).some(item => item.operation === 'probe' && item.requireEmptyInput), true);
    assert.equal(session.binding.sessionFile, env.movedFile);
  } finally { await session.close(); }
});

test('a pump queued during an unconfirmed move never reads the missing old path and restart reviews without another /cd', async t => {
  const env = await setup(t);
  let entered, release;
  const reached = new Promise(resolve => { entered = resolve; });
  const held = new Promise(resolve => { release = resolve; });
  const session = env.make({ afterMove: async () => { env.state.status = 'busy'; entered(); await held; } });
  await session.initialize();
  const selected = (await session.projects()).projects.find(item => item.path === env.target);
  const switching = session['select-project']({ projectId: selected.id, requestId: 'queued-poll-project' });
  const rejected = assert.rejects(switching, { code: 'CONTROL_OUTCOME_UNKNOWN' });
  await reached;
  const polling = session.pump();
  release(); await rejected; await polling;
  assert.equal(session.errorCode, null); assert.equal(session.info().control.state, 'unknown');
  assert.equal(session.info().capabilities.read, true);
  env.state.status = 'idle'; await env.registry(); await session.close();
  const next = env.make();
  try {
    await next.initialize();
    assert.equal(next.binding.sessionFile, env.movedFile);
    assert.equal(next.info().control.state, 'unknown');
    await next.acknowledge({ requestId: 'queued-poll-project' });
    assert.equal(next.info().control.state, 'ready'); assert.equal(next.errorCode, null);
    assert.equal(env.calls.filter(item => item.operation === 'send').length, 1);
  } finally { await next.close(); }
});

test('a moved project with a nonempty final composer is not reported selected or acknowledged', async t => {
  const env = await setup(t), session = env.make({ afterMove: async () => { env.state.draft = true; } });
  try {
    await session.initialize();
    const selected = (await session.projects()).projects.find(item => item.path === env.target);
    await assert.rejects(session['select-project']({ projectId: selected.id, requestId: 'draft-after-project' }), { code: 'CONTROL_OUTCOME_UNKNOWN' });
    assert.equal(session.info().control.state, 'unknown');
    await assert.rejects(session.acknowledge({ requestId: 'draft-after-project' }), { code: 'INPUT_NOT_EMPTY' });
    assert.equal(env.calls.filter(item => item.operation === 'send').length, 1);
    env.state.draft = false;
    await session.acknowledge({ requestId: 'draft-after-project' });
    assert.equal(session.info().control.state, 'ready');
  } finally { await session.close(); }
});

test('same-UUID replacement is refused before binding commit and remains refused during startup recovery', async t => {
  const env = await setup(t);
  let commits = 0;
  const session = env.make({ commit: async (...args) => { commits++; return commitMovedBinding(...args); }, afterMove: async () => {
    await fs.copyFile(env.movedFile, env.movedFile + '.replacement');
    await fs.rename(env.movedFile + '.replacement', env.movedFile);
  } });
  await session.initialize();
  const selected = (await session.projects()).projects.find(item => item.path === env.target);
  await assert.rejects(session['select-project']({ projectId: selected.id, requestId: 'replace-move-request' }), { code: 'CONTROL_OUTCOME_UNKNOWN' });
  assert.equal(commits, 0);
  assert.equal(session.info().control.lastAction.code, 'FIRST_TRANSCRIPT_CHANGED');
  const saved = JSON.parse(await fs.readFile(path.join(env.root, '.aimix-local', 'control-sources.json'), 'utf8'));
  assert.equal(saved.sources[0].binding.sessionFile, env.originalFile);
  await session.close();
  const next = env.make({ commit: async (...args) => { commits++; return commitMovedBinding(...args); } });
  try {
    await assert.rejects(next.initialize(), { code: 'FIRST_TRANSCRIPT_CHANGED' });
    assert.equal(commits, 0); assert.equal(next.readEvents().events.length, 0);
  } finally { await next.close(); }
});

test('a crash after /cd but before binding commit recovers only the recorded target without another command', async t => {
  const env = await setup(t), session = env.make({ commit: async () => { throw Object.assign(new Error('simulated crash'), { code: 'TEST_COMMIT_FAILURE' }); } });
  await session.initialize();
  const selected = (await session.projects()).projects.find(item => item.path === env.target);
  await assert.rejects(session['select-project']({ projectId: selected.id, requestId: 'select-project-crash' }), { code: 'CONTROL_OUTCOME_UNKNOWN' });
  assert.equal(env.calls.filter(item => item.operation === 'send').length, 1);
  await session.close();
  const restarted = env.make();
  try {
    await restarted.initialize();
    assert.equal(restarted.binding.sessionFile, env.movedFile);
    assert.equal(restarted.info().control.state, 'unknown');
    assert.equal(restarted.info().control.pending.requestId, 'select-project-crash');
    await restarted.acknowledge({ requestId: 'select-project-crash' });
    assert.equal(restarted.info().control.state, 'ready');
    assert.equal(env.calls.filter(item => item.operation === 'send').length, 1);
  } finally { await restarted.close(); }
});

test('reader relocation rejects a replacement or different UUID before exposing records', async t => {
  const env = await setup(t);
  const reader = createTranscriptReader({ root: path.join(env.config, 'projects'), file: env.originalFile, provider: 'claude', sourceId: 'pal-cli-lab' });
  try {
    await reader.readNew();
    await fs.copyFile(env.originalFile, env.movedFile);
    await assert.rejects(reader.relocate(env.movedFile), { code: 'RELOCATION_IDENTITY_MISMATCH' });
    await assert.rejects(reader.relocate(path.join(path.dirname(env.movedFile), otherId + '.jsonl')), { code: 'RELOCATION_SESSION_MISMATCH' });
    assert.equal((await reader.readNew()).events.length, 0);
  } finally { await reader.close(); }
});

test('project HTTP catalogue and path preview are account-bound, while selection accepts only issued IDs', async t => {
  const env = await setup(t);
  const reads = [{ id: 'pal-cli-lab', mode: 'read-only', provider: 'claude', binding: env.binding }];
  const controls = [{ id: 'pal-cli-lab', mode: 'console-input', binding: env.binding, approvedConsolePids: [123] }];
  const app = createBridgeServer({ projectRoot: env.root, directory: path.join(env.root, '.aimix-lab', 'run'), readSources: reads, controlSources: controls,
    createControlSession: () => env.make() });
  try {
    const origin = await app.listen(0), bootstrap = await fetch(origin + '/api/bootstrap').then(r => r.json());
    const catalog = await fetch(origin + '/api/profiles/pal-cli-lab/projects').then(r => r.json());
    assert.equal(catalog.profileId, 'pal-cli-lab'); assert.equal(catalog.currentPath, env.current);
    const post = async (action, data, csrf = bootstrap.csrfToken) => {
      const res = await fetch(origin + '/api/profiles/pal-cli-lab/' + action, { method: 'POST',
        headers: { 'content-type': 'application/json', 'x-aimix-csrf': csrf }, body: JSON.stringify(data) });
      return { status: res.status, body: await res.json() };
    };
    assert.equal((await post('preview-project', { path: env.target }, 'wrong')).status, 403);
    const preview = await post('preview-project', { path: env.target });
    assert.equal(preview.status, 200); assert.equal(preview.body.profileId, 'pal-cli-lab');
    assert.equal(preview.body.instanceId, bootstrap.instanceId);
    assert.equal((await post('select-project', { path: env.target, requestId: 'http-project-001' })).status, 400);
    const switched = await post('select-project', { projectId: preview.body.project.id, requestId: 'http-project-002' });
    assert.equal(switched.status, 200, JSON.stringify(switched.body));
    assert.equal(switched.body.currentPath, env.target); assert.equal(switched.body.action, 'select-project');
  } finally { await app.close(); }
});
