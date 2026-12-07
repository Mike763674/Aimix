'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { CodexDesktopManager, loadCodexDesktopConfig, validateCodexDesktopConfig } = require('../bridge/codex-desktop-manager.cjs');
const { CodexReconnectManager } = require('../bridge/codex-reconnect.cjs');

const CALLER = '11111111-1111-4111-8111-111111111111';
const TARGET = '22222222-2222-4222-8222-222222222222';
const CREATED = '33333333-3333-4333-8333-333333333333';
const TURN = '44444444-4444-4444-8444-444444444444';
const NEXT_TURN = '55555555-5555-4555-8555-555555555555';
const PIPE = '\\\\.\\pipe\\codex-app-tools-66666666-6666-4666-8666-666666666666';
const CANARY = 'private-synthetic-prompt-凭据-😀';
const jsonl = value => JSON.stringify(value) + '\n';
const lifecycle = (type, turn = TURN) => ({ type: 'event_msg', timestamp: '2026-10-26T10:00:00Z', payload: { type, turn_id: turn } });
const user = (text, turn = TURN) => ({ type: 'event_msg', timestamp: '2026-10-26T10:00:01Z', payload: { type: 'user_message', message: text, turn_id: turn } });
const desktopXmlText = text => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const forwarded = (text, id = 'synthetic-forwarded-input') => ({ type: 'response_item', timestamp: '2026-10-26T10:00:02Z', payload: {
  type: 'function_call_output', id, namespace: 'codex_app', name: 'send_message_to_thread',
  output: '<codex_delegation>\n  <source_thread_id>' + CALLER + '</source_thread_id>\n  <input>' + desktopXmlText(text) + '</input>\n</codex_delegation>' } });
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };

async function setup(t, { state = 'idle', withFile = true } = {}) {
  const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'aimix-codex-manager-')));
  const projectRoot = path.join(directory, 'project');
  const transcriptRoot = path.join(directory, '.codex', 'sessions');
  const work = path.join(directory, 'work');
  await Promise.all([fs.mkdir(projectRoot), fs.mkdir(transcriptRoot, { recursive: true }), fs.mkdir(work)]);
  const config = { version: 1, enabled: true, callerThreadId: CALLER, pipePath: PIPE, transcriptRoot,
    pythonPath: path.join(directory, 'python.exe'), binding: { pid: 1234, executable: path.join(directory, 'OpenAI', 'Codex', 'Codex.exe'),
      createdAt: '134374099725817461', appToolsPipePath: PIPE } };
  const entries = new Map([
    [TARGET, { id: TARGET, kind: 'codex', hostId: 'local', cwd: work, title: '合成对话', status: 'notLoaded' }],
    [CALLER, { id: CALLER, kind: 'codex', hostId: 'local', cwd: work, title: '当前开发聊天', status: 'active' }],
  ]);
  const calls = { send: [], create: [], delegatedCreate: [], rename: [], native: [], questions: [], close: 0, list: 0 };
  const hooks = {};
  const client = {
    listTools: async () => ({ tools: [{ name: 'send_message_to_thread' }, { name: 'create_thread' }] }),
    listThreads: async args => {
      assert.equal(args.limit, 50);
      calls.list++;
      if (hooks.list) await hooks.list();
      return { pinnedThreads: [entries.get(CALLER)].filter(Boolean), threads: [...entries.values()].filter(entry => entry.id !== CALLER) };
    },
    listProjects: async () => ({ projects: [{ projectId: 'local-project', hostId: 'local', label: '本地合成项目', path: work },
      { projectId: 'remote-project', hostId: 'remote', label: 'Remote', path: work }] }),
    sendMessageToThread: async args => { calls.send.push(args); if (hooks.send) return hooks.send(args); return { threadId: args.threadId, sent: true }; },
    createThread: async args => { calls.delegatedCreate.push(args); throw Error('Delegated creation must not be used'); },
    setThreadTitle: async args => { calls.rename.push(args); entries.set(args.threadId, { ...entries.get(args.threadId), title: args.title }); return { updated: true }; },
    close() { calls.close++; },
  };
  const native = async request => {
    calls.native.push(request);
    if (hooks.native) {
      const overridden = await hooks.native(request);
      if (overridden !== undefined) return overridden;
    }
    const result = { ok: true, acknowledged: false, uncertain: false,
      identity: { pid: config.binding.pid, exe: config.binding.executable, createdAt: config.binding.createdAt } };
    if (request.operation === 'identifyRead') return { ...result, code: 'CODEX_IDENTITY_VERIFIED', coordinationAvailable: true };
    if (request.operation === 'identify') return { ...result, code: 'CODEX_IDENTITY_VERIFIED' };
    if (request.operation === 'probe') return { ...result, code: 'CODEX_THREAD_OWNER_VERIFIED', threadId: request.threadId, ownerClientId: 'synthetic-owner' };
    return { ...result, code: 'TURN_INTERRUPT_CONFIRMED', threadId: request.threadId,
      requestedTurnId: request.expectedTurnId, interruptedTurnId: request.expectedTurnId };
  };
  let now = 1000000;
  const file = threadId => path.join(transcriptRoot, 'rollout-2026-10-26-' + threadId + '.jsonl');
  const writeThread = async (threadId, rows = [], cwd = work) => {
    await fs.writeFile(file(threadId), jsonl({ type: 'session_meta', payload: { id: threadId, cwd } }) + rows.map(jsonl).join(''));
  };
  const append = (threadId, row) => fs.appendFile(file(threadId), jsonl(row));
  const fullPermission = { available: true, verified: true, mode: 'full-access', label: 'Full Access', source: 'codex-desktop-selection', observedAt: new Date().toISOString() };
  const context = (mode = 'full-access') => ({ type: 'turn_context', timestamp: new Date().toISOString(), payload: { turn_id: TURN,
    approval_policy: mode === 'full-access' ? 'never' : 'on-request', sandbox_policy: { type: mode === 'full-access' ? 'danger-full-access' : 'workspace-write' } } });
  const createdEvidence = async (request, { mode = 'full-access', targetId = CREATED, cwd = work, prompt = request.prompt } = {}) => {
    entries.set(targetId, { id: targetId, kind: 'codex', hostId: 'local', cwd, title: '新合成对话', status: 'active' });
    await writeThread(targetId, [lifecycle('task_started'), context(mode), user(prompt)], cwd);
  };
  const uiResult = request => ({ ok: true, code: 'CODEX_UI_CREATE_SUBMITTED', uncertain: false, submitted: true,
    identity: { pid: config.binding.pid, exe: config.binding.executable, createdAt: config.binding.createdAt },
    expectedPromptHash: request.expectedPromptHash, permission: { mode: request.expectedPermission, verified: true, source: 'codex-desktop-composer' },
    project: request.project ? { ...request.project, verified: true } : null });
  if (withFile) await writeThread(TARGET, [lifecycle(state === 'busy' ? 'task_started' : 'task_complete')]);
  const managers = [];
  const makeManager = (managerConfig = config) => {
    const value = new CodexDesktopManager({ projectRoot, config: managerConfig, client, turnControl: native, now: () => now,
      readCreationPermissions: async () => hooks.creationPermission || fullPermission,
      creationControl: async request => { calls.create.push(request); if (hooks.create) return hooks.create(request); await createdEvidence(request); return uiResult(request); },
      creationAttempts: 4, creationWait: async () => { if (hooks.creationWait) await hooks.creationWait(); },
      questionControl: async request => {
        calls.questions.push(request);
        if (hooks.questions) return hooks.questions(request);
        return { ok: true, code: 'CODEX_QUESTIONS_READ', uncertain: false, threadId: request.threadId, requests: [],
          identity: { pid: config.binding.pid, exe: config.binding.executable, createdAt: config.binding.createdAt } };
      } });
    managers.push(value); return value;
  };
  const manager = makeManager();
  t.after(async () => {
    await Promise.all(managers.map(value => value.close()));
    const resolved = await fs.realpath(directory);
    assert.equal(path.dirname(resolved), await fs.realpath(os.tmpdir()));
    assert(path.basename(resolved).startsWith('aimix-codex-manager-'));
    await fs.rm(resolved, { recursive: true, force: true });
  });
  return { directory, projectRoot, transcriptRoot, work, config, manager, makeManager, client, entries, calls, hooks, file, writeThread, append, createdEvidence, uiResult,
    advance(ms) { now += ms; } };
}

async function selected(h) { assert.equal((await h.manager.initialize()).available, true); return h.manager.select(TARGET); }
test('history pages are local, projected and independent of recent directory and persisted selections', async t => {
  const h = await setup(t);
  await h.manager.initialize();
  const recent = [...h.manager.entries.keys()], requests = [];
  const old = { ...h.entries.get(TARGET), id: CREATED, title: 'Older chat', summary: 'private summary' };
  h.client.listThreads = async args => {
    requests.push(args);
    if (args.cursor) return { threads: [], nextCursor: null };
    return { threads: [old, old, { ...old, id: TURN, archived: true }, { ...old, id: TURN, hostId: 'remote' },
      { ...old, id: TURN, kind: 'chatgpt' }], nextCursor: 'cursor|2' };
  };
  const page = await h.manager.historyCatalogPage();
  assert.deepEqual(page.conversations.map(item => item.id), [CREATED]);
  assert.deepEqual(Object.keys(page.conversations[0]).sort(), ['id','protected','status','title','updatedAt','workspaceLabel']);
  assert.equal(h.manager.historyEntries.get(CREATED).cwd, h.work);
  assert.deepEqual(await h.manager.historyCatalogPage(page.nextCursor), { conversations: [], nextCursor: null });
  assert.deepEqual(requests, [undefined, 'cursor|2'].map(cursor=>({mode:'history',source:'codex',hostId:'local',limit:50,...(cursor ? {cursor} : {})})));
  assert.deepEqual([...h.manager.entries.keys()],recent);
  assert.equal(h.manager.sessions.size,0);
  assert.equal((await h.manager.operationStore.list()).length,0);
  h.client.listThreads = async()=>({threads:[],nextCursor:'cursor|2'});
  await assert.rejects(h.manager.historyCatalogPage('cursor|2'), {code:'CODEX_CATALOG_INVALID'});
});

test('validated desktop lists conversations without transcript storage or optional capability discovery', async t => {
  const h = await setup(t);
  await fs.rename(h.transcriptRoot, h.transcriptRoot+'-offline');
  h.client.listProjects = async()=>{ throw Error('unavailable'); };
  h.client.listTools = async()=>{ throw Error('unavailable'); };
  h.manager.readCreationPermissions = async()=>{ throw Error('unavailable'); };
  const result = await h.manager.initialize();
  assert.equal(result.available,true);
  assert.equal(result.canCreate,false);
  assert.deepEqual(result.projects,[]);
  assert.ok(result.conversations.some(entry=>entry.id===TARGET));
  assert.equal(h.manager.supportsSend,false);
  assert.equal(h.manager.toolsKnown,false);
  assert.equal(h.manager.sessions.size,0);
});
async function controlled(h) { return { session: await selected(h) }; }

async function installAsyncQuestion(h, { idle = false, count = 1, callId = 'call_async_q' } = {}) {
  const { normalizeQuestions } = require('../bridge/codex-questions.cjs');
  const raw = Array.from({ length: count }, (_, index) => ({ title: '合成问题 ' + index, options: ['选项 A', '选项 B'] }));
  const allQuestions = normalizeQuestions(raw, { async: true, callId });
  await h.append(TARGET, { type: 'response_item', payload: { type: 'function_call', name: 'request_user_input_async', call_id: callId,
    arguments: JSON.stringify({ questions: raw }) } });
  if (idle) await h.append(TARGET, lifecycle('task_complete'));
  const identity = { pid: h.config.binding.pid, exe: h.config.binding.executable, createdAt: h.config.binding.createdAt };
  const current = { pending: allQuestions, code: 'CODEX_QUESTION_ANSWERED', append: true, throwAfter: false, nativeAccepted: false };
  const reply = answers => '<send_user_message_question_reply>\n' + JSON.stringify(allQuestions.filter(q => answers[q.id]).map(q => ({ questionItemId: q.id, question: q.question, answer: answers[q.id][0] }))) + '\n</send_user_message_question_reply>';
  h.hooks.questions = async request => {
    if (request.operation === 'questions') return { ok: true, code: 'CODEX_QUESTIONS_READ', uncertain: false, identity, threadId: TARGET, requests: [],
      asyncRequests: current.pending.length ? [{ sourceItemId: callId, turnId: TURN, allQuestions, questions: current.pending }] : [] };
    if (request.operation === 'answer-async-status') return { ok: true, code: current.nativeAccepted ? 'CODEX_QUESTION_ANSWERED' : 'CODEX_QUESTION_ANSWER_QUEUED',
      uncertain: false, identity, threadId: TARGET, clientMessageId: request.clientMessageId, deliveryTurnId: current.nativeAccepted ? TURN : null };
    assert.equal(request.operation, 'answer-async'); assert.equal(request.expectedSourceItemId, callId);
    assert.equal(request.expectedTurnId, TURN); assert.match(request.clientMessageId, /^[a-f0-9-]{36}$/);
    if (current.append) {
      await h.append(TARGET, user(reply(request.answers)));
      current.pending = current.pending.filter(q => !Object.hasOwn(request.answers, q.id));
    }
    if (current.throwAfter) throw Object.assign(new Error('lost native response'), { code: 'QUESTION_ANSWER_UNKNOWN' });
    return { ok: true, code: current.code, uncertain: false, identity, threadId: TARGET, clientMessageId: request.clientMessageId, deliveryTurnId: idle ? NEXT_TURN : TURN };
  };
  return { allQuestions, current, reply, identity };
}

test('an explicitly unlocked preferred caller is controllable without changing caller identity',async t=>{
  const h=await setup(t);h.config.unlockedThreadIds=[CALLER];h.config.preferredThreadId=CALLER;
  await h.writeThread(CALLER,[lifecycle('task_complete')]);const manager=h.makeManager();
  const catalog=await manager.initialize();assert.equal(catalog.available,true);
  assert.equal(catalog.conversations.find(item=>item.id===CALLER).protected,false);
  assert.equal(manager.config.callerThreadId,CALLER);
  const session=manager.sessions.get('codex-'+CALLER);assert.ok(session);assert.equal(session.info().protected,false);assert.equal(session.info().capabilities.write,true);
  assert.deepEqual(h.calls.send,[]);assert.equal(h.calls.native.some(call=>call.operation==='stop'),false);
  assert.throws(()=>validateCodexDesktopConfig({...h.config,unlockedThreadIds:['*']}));
  assert.throws(()=>validateCodexDesktopConfig({...h.config,unlockedThreadIds:[CALLER,CALLER]}));
});

test('config is optional, bounded and local; actual Codex package ChatGPT.exe is allowed', async t => {
  const h = await setup(t);
  assert.equal(await loadCodexDesktopConfig(h.projectRoot), null);
  await fs.mkdir(path.join(h.projectRoot, '.aimix-local'));
  await fs.writeFile(path.join(h.projectRoot, '.aimix-local', 'codex-desktop.json'), JSON.stringify(h.config));
  assert.equal((await loadCodexDesktopConfig(h.projectRoot)).callerThreadId, CALLER);
  assert.equal(validateCodexDesktopConfig({ version: 1, enabled: false }), null);
  const packageExe = path.join(h.directory, 'WindowsApps', 'OpenAI.Codex_26.1021.3705.0_x64__example', 'app', 'ChatGPT.exe');
  assert.equal(validateCodexDesktopConfig({ ...h.config, binding: { ...h.config.binding, executable: packageExe } }).binding.executable, packageExe);
  for (const override of [
    { transcriptRoot: path.join(h.directory, 'ClaudeCodeCLI-Isolated', '.codex', 'sessions') },
    { pipePath: 'http://127.0.0.1:43180' },
    { binding: { ...h.config.binding, executable: path.join(h.directory, 'ChatGPT.exe') } },
    { binding: { ...h.config.binding, appToolsPipePath: PIPE + '-other' } },
  ]) assert.throws(() => validateCodexDesktopConfig({ ...h.config, ...override }));
});

test('initial identity failure is contained and exact-binding retry can recover', async t => {
  const h = await setup(t);
  h.hooks.native = () => ({ ok: false, code: 'TARGET_UNAVAILABLE', uncertain: false });
  assert.equal((await h.manager.initialize()).available, false);
  assert.equal(h.calls.send.length, 0);
  delete h.hooks.native;
  assert.equal((await h.manager.catalog()).available, true);
  assert(h.calls.native.every(request => request.binding.pid === h.config.binding.pid));
});

test('the app tools connection sends to the verified idle thread and interrupts only its verified active turn', async t => {
  const h = await setup(t);
  const identity = { pid: h.config.binding.pid, exe: h.config.binding.executable, createdAt: h.config.binding.createdAt };
  h.hooks.native = req => req.operation === 'identifyRead'
    ? { ok: true, code: 'CODEX_READ_IDENTITY_VERIFIED', coordinationAvailable: false, identity }
    : { ok: false, code: 'PIPE_UNAVAILABLE' };
  let active = false, latestId = TURN;
  const navigations = [];
  h.client.navigateToThread = async threadId => navigations.push(threadId);
  h.client.listTools = async () => ({ tools: ['read_thread', 'send_message_to_thread', 'navigate_to_codex_page'].map(name => ({ name })) });
  h.client.readThread = async () => ({
    thread: { ...h.entries.get(TARGET), status: { type: active ? 'active' : 'idle' } },
    page: { order: 'newest_first' }, turns: [{ id: latestId, status: active ? 'inProgress' : 'completed' }]
  });
  const catalog = await h.manager.initialize();
  assert.equal(catalog.available, true);
  assert.equal(catalog.canCreate, true);
  const session = await h.manager.select(TARGET);
  assert.equal(session.info().capabilities.write, true);
  assert.equal(session.info().capabilities.answer, true);
  h.hooks.send = async ({ prompt }) => { await h.append(TARGET, forwarded(prompt)); };
  active = true;
  await assert.rejects(session.send('stale desktop', 'old-turn'), { code: 'CODEX_STATE_CHANGED' });
  assert.equal(h.calls.send.length, 0);
  active = false;
  await session.send('exact selected chat', 'checked-send');
  assert.equal(session.info().control.lastAction.code, 'DESKTOP_MESSAGE_CONFIRMED');
  await h.append(TARGET, lifecycle('task_started', NEXT_TURN));
  await session.pump({ drain: true });
  active = true;
  await assert.rejects(session.stop({ requestId: 'other-turn' }), { code: 'CODEX_STATE_CHANGED', submitted: false, uncertain: false });
  latestId = NEXT_TURN;
  h.manager.uiStop = async () => ({ ok: false, stopAttempted: false, uncertain: false, code: 'UI_STOP_FOCUS_CHANGED' });
  await assert.rejects(session.stop({ requestId: 'focus-changed' }), { code: 'UI_STOP_FOCUS_CHANGED', submitted: false, uncertain: false });
  assert.equal(session.info().capabilities.stop, true);
  assert.equal(session.info().control.pending, undefined);
  let clicks = 0;
  h.manager.uiStop = async (request, { verifyTurn }) => {
    assert.equal(request.threadId, TARGET);
    assert.equal(request.expectedTurnId, NEXT_TURN);
    await verifyTurn(); clicks++;
    await h.append(TARGET, lifecycle('turn_aborted', NEXT_TURN));
    return { ok: true, code: 'CODEX_UI_STOP_INVOKED', stopAttempted: true, identity, threadId: TARGET, requestedTurnId: NEXT_TURN };
  };
  const stopped = await session.stop({ requestId: 'verified-stop' });
  assert.equal(stopped.control.lastAction.code, 'TURN_INTERRUPT_CONFIRMED');
  await session.stop({ requestId: 'verified-stop' });
  assert.equal(clicks, 1);
  assert.deepEqual(navigations, [TARGET, TARGET]);
  assert.equal(session.info().executionStatus, 'idle');
  assert.equal(h.calls.send.length, 1);
  const listsBefore = h.calls.list;
  h.hooks.native = () => ({ ok: false, code: 'PIPE_IDENTITY_MISMATCH' });
  assert.equal((await h.manager.catalog()).available, false);
  assert.equal(h.calls.list, listsBefore);
  assert.equal(session.info().capabilities.write, false);
});

test('a desktop without navigation can still send messages but cannot offer the UI stop action', async t => {
  const h = await setup(t, { state: 'busy' });
  h.hooks.native = request => request.operation === 'identifyRead' ? {
    ok: true, code: 'CODEX_READ_IDENTITY_VERIFIED', coordinationAvailable: false,
    identity: { pid: h.config.binding.pid, exe: h.config.binding.executable, createdAt: h.config.binding.createdAt }
  } : undefined;
  const session = await selected(h);
  assert.equal(session.info().capabilities.stop, false);
  await assert.rejects(session.stop({ requestId: 'missing-navigation' }), { code: 'CODEX_STOP_UNAVAILABLE' });
  assert.equal(session.info().control.pending, undefined);
});

test('catalog exposes only local Codex metadata and preserves legitimate claude-named workspaces', async t => {
  const h = await setup(t);
  h.entries.set(CREATED, { id: CREATED, kind: 'codex', hostId: 'local', cwd: path.join(h.directory, 'claude-2'), title: '普通项目', status: 'notLoaded' });
  h.entries.set('remote', { id: NEXT_TURN, kind: 'codex', hostId: 'remote', cwd: h.work, title: 'Remote' });
  h.entries.set('chatgpt', { id: TURN, kind: 'chatgpt', hostId: 'local', cwd: h.work, title: 'Wrong provider' });
  const catalog = await h.manager.initialize();
  assert.equal(catalog.conversations.length, 3);
  assert.equal(catalog.limit, 50);
  assert.equal(catalog.conversations.find(entry => entry.id === CALLER).protected, true);
  assert.deepEqual(catalog.projects, [{ id: 'local-project', name: '本地合成项目' }]);
  assert.equal(h.manager.sessions.size, 0);
  assert.equal(JSON.stringify(catalog).includes(h.transcriptRoot), false);
  await assert.rejects(h.manager.select(NEXT_TURN), { code: 'CODEX_THREAD_NOT_LISTED' });
});

test('catalog orders mixed desktop seconds and pinned milliseconds by actual recency', async t => {
  const h = await setup(t);
  h.entries.get(CALLER).updatedAt = 1792936579000;
  h.entries.get(TARGET).updatedAt = 1793198259;
  h.entries.set(CREATED, { id: CREATED, kind: 'codex', hostId: 'local', cwd: h.work, title: '中间更新', updatedAt: 1793196855 });
  h.entries.set(TURN, { id: TURN, kind: 'codex', hostId: 'local', cwd: h.work, title: '未知时间', updatedAt: 'bad' });
  const catalog = await h.manager.initialize();
  assert.deepEqual(catalog.conversations.map(entry => entry.id), [TARGET, CREATED, CALLER, TURN]);
  assert.deepEqual(catalog.conversations.map(entry => entry.updatedAt), [1793198259000, 1793196855000, 1792936579000, null]);
  assert.equal(h.calls.send.length, 0); assert.equal(h.calls.create.length, 0);
});

test('transient catalog failure does not permanently disable the same bound app', async t => {
  const h = await setup(t); await h.manager.initialize();
  h.hooks.list = () => { throw new Error(CANARY); };
  assert.equal((await h.manager.catalog()).available, false);
  const identities = h.calls.native.filter(item => item.operation === 'identifyRead').length;
  delete h.hooks.list;
  assert.equal((await h.manager.catalog()).available, true);
  assert.equal(h.calls.native.filter(item => item.operation === 'identifyRead').length, identities + 1);
});

test('selection reads only the exact UUID file, validates its workspace, and has an independent profile', async t => {
  const h = await setup(t);
  await fs.writeFile(h.file(CREATED), CANARY);
  const opened = [];
  const originalOpen = fs.open;
  fs.open = async function(file, ...args) { opened.push(String(file)); return originalOpen.call(this, file, ...args); };
  try {
    const session = await selected(h);
    assert.equal(session.id, 'codex-' + TARGET);
    assert.equal(session.info().executionStatus, 'idle');
    assert.equal(h.manager.get(session.id), session);
    assert.equal(h.manager.infoProfiles().length, 1);
    assert(!opened.includes(h.file(CREATED)));
  } finally { fs.open = originalOpen; }
  await h.writeThread(CALLER, [lifecycle('task_complete')], path.join(h.directory, 'wrong-workspace'));
  const wrong = await h.manager.select(CALLER);
  assert.equal(wrong.info().errorCode, 'CODEX_WORKSPACE_UNVERIFIED');
  assert.equal(wrong.readEvents().events.length, 0);
});

test('known-thread selection verifies only its exact native metadata while an older full catalog is still waiting', async t => {
  const h = await setup(t), original = await selected(h); clearInterval(original.timer);
  const entered = deferred(), release = deferred(), list = h.client.listThreads;
  h.client.listThreads = async args => { const snapshot = await list(args); entered.resolve(); await release.promise; return snapshot; };
  const background = h.manager.catalog(); await entered.promise;
  const next = path.join(h.directory, 'fast-selected-worktree'); await workspaceMove(h, next);
  h.entries.set(TARGET, { ...h.entries.get(TARGET), title: 'Fresh exact target' });
  let timer, moved;
  try {
    moved = await Promise.race([h.manager.select(TARGET), new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('known selection waited for an unrelated full catalog')), 2000);
    })]);
    assert.equal(moved.entry.cwd, next); assert.equal(moved.entry.transcriptBinding.cwd, h.work);
    assert.equal(moved.info().capabilities.read, true); assert.equal(moved.info().label, 'Fresh exact target');
  } finally { clearTimeout(timer); release.resolve(); await background; }
  assert.equal(h.manager.entries.get(TARGET).cwd, next, 'the older full catalog cannot roll back the verified target');
  assert.equal(h.manager.entries.get(TARGET).title, 'Fresh exact target');
  assert.equal(moved.info().capabilities.write, true); assert.equal(h.calls.send.length, 0);
  assert.equal(h.calls.native.some(request => request.operation === 'stop'), false);
});

test('the known-thread fast path rejects deleted, foreign, mismatched and malformed metadata instead of trusting the cached directory', async t => {
  for (const scenario of ['deleted', 'foreign-host', 'wrong-thread', 'relative-directory']) {
    const h = await setup(t); await selected(h); const listCalls = h.calls.list;
    h.client.readThread = async request => {
      assert.equal(request.threadId, TARGET); assert.equal(request.hostId, 'local');
      if (scenario === 'deleted') throw Object.assign(new Error('synthetic deleted thread'), { code: 'THREAD_NOT_FOUND' });
      return { thread: { ...h.entries.get(TARGET), ...(scenario === 'foreign-host' ? { hostId: 'remote' } :
        scenario === 'wrong-thread' ? { id: CALLER } : { cwd: 'relative/path' }) } };
    };
    await assert.rejects(h.manager.select(TARGET), { code: scenario === 'deleted' ? 'THREAD_NOT_FOUND' : scenario === 'relative-directory' ? 'PROTECTED_CODEX_PATH' : 'CODEX_THREAD_IDENTITY_CHANGED' });
    assert.equal(h.calls.list, listCalls, scenario); assert.equal(h.calls.send.length, 0);
  }
});

test('saved and older thread IDs are read exactly, and an unavailable desktop still needs a fresh catalog', async t => {
  const h = await setup(t), original = await selected(h);
  let metadataReads = 0; h.client.readThread = async ({ threadId, hostId }) => { metadataReads++; assert.equal(hostId, 'local'); return { thread: h.entries.get(threadId) }; };
  h.manager.entries.delete(TARGET); const before = h.calls.list;
  assert.equal(await h.manager.select(TARGET), original); const afterKnown = metadataReads; assert.equal(h.calls.list, before);
  h.entries.set(CREATED, { ...h.entries.get(TARGET), id: CREATED }); await h.writeThread(CREATED, [lifecycle('task_complete')]);
  await h.manager.select(CREATED); assert.equal(h.calls.list, before + 1); assert.ok(metadataReads >= afterKnown);
  h.manager.available = false; await h.manager.select(TARGET);
  assert.equal(h.calls.list, before + 2); const afterRefresh = metadataReads;
  h.manager.markDesktopStopped(); await assert.rejects(h.manager.select(TARGET), { code: 'CODEX_DESKTOP_UNAVAILABLE' });
  assert.equal(metadataReads, afterRefresh); assert.equal(h.calls.send.length, 0);
});

test('a known-thread metadata read never runs after the original desktop identity fails verification', async t => {
  const h = await setup(t); await selected(h);
  h.client.readThread = async () => assert.fail('unverified desktop must not supply new target metadata');
  h.hooks.native = () => ({ ok: false, code: 'IDENTITY_MISMATCH', uncertain: false });
  await assert.rejects(h.manager.select(TARGET), { code: 'IDENTITY_MISMATCH' });
  assert.equal(h.calls.send.length, 0);
});

async function workspaceMove(h, cwd, { appendContext = true } = {}) {
  await fs.mkdir(cwd, { recursive: true });
  h.client.readThread = async ({ threadId, hostId }) => {
    assert.equal(hostId, 'local'); return { thread: { ...h.entries.get(threadId) } };
  };
  h.entries.set(TARGET, { ...h.entries.get(TARGET), cwd });
  if (appendContext) await h.append(TARGET, { type: 'turn_context', payload: { turn_id: NEXT_TURN, cwd } });
}

test('workspace migration follows the latest native context while retaining the original transcript and confirmed receipt', async t => {
  const h = await setup(t), old = await selected(h); clearInterval(old.timer);
  const receipt = { requestId: 'confirmed-before-move', action: 'send', state: 'confirmed', code: 'DESKTOP_MESSAGE_CONFIRMED' };
  await h.manager.operationStore.transaction(TARGET, value => ({ ...value, lastAction: receipt }));
  const next = path.join(h.directory, 'registered-worktree'); await workspaceMove(h, next);
  const moved = await h.manager.select(TARGET);
  assert.notEqual(moved, old); assert.equal(old.closed, true); assert.equal(moved.entry.cwd, next);
  assert.equal(moved.info().capabilities.read, true); assert.equal(moved.info().capabilities.write, true);
  const value = (await h.manager.operationStore.read(TARGET)).value;
  assert.equal(value.cwd, next); assert.equal(value.transcriptBinding.cwd, h.work);
  assert.equal(value.transcriptBinding.file, h.file(TARGET)); assert.deepEqual(value.lastAction, receipt);
  const again = await h.manager.select(TARGET); assert.equal(again, moved);
  await h.manager.close();
  const restarted = h.makeManager(); await restarted.initialize();
  const restored = restarted.get('codex-' + TARGET); assert.ok(restored); assert.equal(restored.info().capabilities.write, true);
  assert.equal(restored.entry.transcriptBinding.cwd, h.work);
  assert.equal(h.calls.send.length, 0); assert.equal(h.calls.native.some(call => call.operation === 'stop'), false);
});

test('workspace migration supports consecutive moves and a return to origin without trusting an intermediate context', async t => {
  const h = await setup(t); await selected(h);
  const first = path.join(h.directory, 'worktree-one'), second = path.join(h.directory, 'worktree-two');
  await workspaceMove(h, first); await h.manager.select(TARGET);
  await workspaceMove(h, second); const moved = await h.manager.select(TARGET);
  assert.equal(moved.entry.cwd, second); assert.equal(moved.entry.transcriptBinding.cwd, h.work);
  h.entries.set(TARGET, { ...h.entries.get(TARGET), cwd: first });
  await assert.rejects(h.manager.select(TARGET), { code: 'CODEX_WORKSPACE_UNVERIFIED' });
  assert.equal((await h.manager.operationStore.read(TARGET)).value.cwd, second);
  await workspaceMove(h, h.work); const returned = await h.manager.select(TARGET);
  assert.equal(returned.entry.cwd, h.work); assert.equal(returned.entry.transcriptBinding.cwd, h.work);
  assert.equal(h.calls.send.length, 0);
});

test('workspace migration keeps pending request hashes and confirmed history, marking only its unresolved delivery unknown', async t => {
  const h = await setup(t), old = await selected(h); clearInterval(old.timer);
  await old.send('pending before workspace change', 'pending-workspace-move');
  const before = (await h.manager.operationStore.read(TARGET)).value;
  await workspaceMove(h, path.join(h.directory, 'pending-worktree'));
  const moved = await h.manager.select(TARGET), after = (await h.manager.operationStore.read(TARGET)).value;
  assert.equal(after.unknown, true); assert.equal(after.pending.state, 'unknown');
  for (const key of ['requestId', 'action', 'textHash', 'extraHash', 'bindingHash', 'baselineSeq', 'expectedTurnId', 'since']) assert.deepEqual(after.pending[key], before.pending[key], key);
  assert.deepEqual(after.lastAction, before.lastAction);
  assert.equal(moved.info().control.state, 'unknown'); assert.equal(moved.info().control.lastAction.requestId, 'pending-workspace-move');
  await assert.rejects(moved.send('pending before workspace change', 'pending-workspace-move'), { code: 'CONTROL_OUTCOME_UNKNOWN' });
  assert.equal(h.calls.send.length, 1); assert.equal(h.calls.native.some(call => call.operation === 'stop'), false);
});

test('workspace migration fails closed without latest context, with foreign native metadata, or a replaced rollout', async t => {
  for (const scenario of ['no-context', 'foreign-host', 'wrong-thread', 'replaced-log']) {
    const h = await setup(t), old = await selected(h); clearInterval(old.timer);
    const before = (await h.manager.operationStore.read(TARGET)).value;
    await workspaceMove(h, path.join(h.directory, scenario), { appendContext: scenario !== 'no-context' });
    if (scenario === 'foreign-host') h.client.readThread = async () => ({ thread: { ...h.entries.get(TARGET), hostId: 'remote' } });
    if (scenario === 'wrong-thread') h.client.readThread = async () => ({ thread: { ...h.entries.get(TARGET), id: CALLER } });
    if (scenario === 'replaced-log') {
      const replacement = h.file(TARGET) + '.replacement'; await fs.writeFile(replacement, await fs.readFile(h.file(TARGET))); await fs.rename(replacement, h.file(TARGET));
    }
    await assert.rejects(h.manager.select(TARGET), error => ['foreign-host', 'wrong-thread'].includes(scenario)
      ? error.code === 'CODEX_THREAD_IDENTITY_CHANGED' : ['CODEX_WORKSPACE_UNVERIFIED', 'CHECKPOINT_MISMATCH'].includes(error.code), scenario);
    assert.deepEqual((await h.manager.operationStore.read(TARGET)).value, before, scenario);
    assert.equal(h.calls.send.length, 0);
  }
});

test('a registered worktree can show history before its first turn, then recovers on the same reader', async t => {
  const h = await setup(t), next = path.join(h.directory, 'registered worktree');
  const common = path.join(h.work, '.git'), admin = path.join(common, 'worktrees', 'registered');
  await fs.mkdir(path.join(common, 'objects'), { recursive: true });
  await fs.mkdir(path.join(common, 'refs', 'heads'), { recursive: true });
  await fs.mkdir(admin, { recursive: true }); await fs.mkdir(next);
  await fs.writeFile(path.join(common, 'HEAD'), 'ref: refs/heads/main\n');
  await fs.writeFile(path.join(admin, 'HEAD'), 'a'.repeat(40) + '\n');
  await fs.writeFile(path.join(admin, 'commondir'), '../..\n');
  await fs.writeFile(path.join(admin, 'gitdir'), path.join(next, '.git') + '\n');
  await fs.writeFile(path.join(next, '.git'), 'gitdir: ' + admin + '\n');
  await h.append(TARGET, { type: 'turn_context', payload: { cwd: h.work } });
  await h.append(TARGET, user('history before attaching a worktree'));
  await h.manager.initialize(); await workspaceMove(h, next, { appendContext: false });
  const session = await h.manager.select(TARGET);
  assert.ok(session.readEvents().events.some(event => event.text === 'history before attaching a worktree'));
  assert.equal(session.info().capabilities.read, true);
  assert.equal(session.info().control.errorCode, 'CODEX_WORKSPACE_UNVERIFIED');
  assert.equal(session.info().capabilities.write, false);
  await assert.rejects(session.send('held input', 'registered-worktree-wait'), { code: 'CODEX_WORKSPACE_UNVERIFIED' });
  await workspaceMove(h, next); await session.pump({ drain: true });
  assert.equal(session.info().capabilities.write, true);
  assert.equal((await h.manager.select(TARGET)), session);
  assert.equal(h.calls.send.length, 0);
});

test('a foreign header UUID under the selected filename never starts workspace migration', async t => {
  const h = await setup(t); await h.manager.initialize();
  await fs.writeFile(h.file(TARGET), jsonl({ type: 'session_meta', payload: { id: CALLER, cwd: h.work } }) + jsonl(user(CANARY)));
  const session = await h.manager.select(TARGET);
  assert.equal(session.info().errorCode, 'SESSION_IDENTITY_MISMATCH');
  assert.deepEqual(session.readEvents().events, []);
  assert.equal((await h.manager.operationStore.read(TARGET)).value, null);
});

test('a first selection of an already moved thread still requires latest-context proof and pins the original header', async t => {
  const h = await setup(t); await h.manager.initialize();
  await workspaceMove(h, path.join(h.directory, 'already-moved'));
  const session = await h.manager.select(TARGET);
  assert.equal(session.info().capabilities.read, true); assert.equal(session.info().capabilities.write, true);
  assert.equal(session.entry.transcriptBinding.cwd, h.work);
  assert.equal((await h.manager.operationStore.read(TARGET)).value.cwd, session.entry.cwd);
});

test('a legacy selected workspace cannot be replaced by another origin that merely mentions the old directory later', async t => {
  const h = await setup(t); await selected(h); await h.manager.close();
  const before = (await h.manager.operationStore.read(TARGET)).value;
  const foreignOrigin = path.join(h.directory, 'foreign-origin'), next = path.join(h.directory, 'next-worktree');
  await h.writeThread(TARGET, [{ type: 'turn_context', payload: { cwd: h.work } },
    { type: 'turn_context', payload: { cwd: next } }, lifecycle('task_complete')], foreignOrigin);
  await workspaceMove(h, next, { appendContext: false });
  const manager = h.makeManager(); await manager.initialize();
  await assert.rejects(manager.select(TARGET), { code: 'CODEX_WORKSPACE_UNVERIFIED' });
  assert.deepEqual((await manager.operationStore.read(TARGET)).value, before);
  assert.equal(h.calls.send.length, 0);
});

test('a first workspace proof that is not ready remains retryable after restart without persisting a false origin', async t => {
  const h = await setup(t); await h.manager.initialize();
  const next = path.join(h.directory, 'not-yet-journaled'); await workspaceMove(h, next, { appendContext: false });
  const first = await h.manager.select(TARGET);
  assert.equal(first.info().capabilities.read, false); assert.equal((await h.manager.operationStore.read(TARGET)).value, null);
  await h.manager.close(); await workspaceMove(h, next);
  const restarted = h.makeManager(); await restarted.initialize(); const restored = await restarted.select(TARGET);
  assert.equal(restored.info().capabilities.write, true); assert.equal(restored.entry.transcriptBinding.cwd, h.work);
  assert.equal(h.calls.send.length, 0);
});

test('workspace migration retains an already unknown request and its exact last-action evidence', async t => {
  const h = await setup(t), old = await selected(h); clearInterval(old.timer);
  h.hooks.send = async () => { throw Object.assign(new Error('synthetic transport loss'), { uncertain: true }); };
  await assert.rejects(old.send('already uncertain delivery', 'already-unknown-workspace'), { code: 'CONTROL_OUTCOME_UNKNOWN' });
  const before = (await h.manager.operationStore.read(TARGET)).value;
  await workspaceMove(h, path.join(h.directory, 'unknown-worktree')); const moved = await h.manager.select(TARGET);
  const after = (await h.manager.operationStore.read(TARGET)).value;
  assert.equal(after.unknown, true); assert.deepEqual(after.pending, before.pending); assert.deepEqual(after.lastAction, before.lastAction);
  assert.equal(moved.info().capabilities.write, false); assert.equal(h.calls.send.length, 1);
});

test('workspace proof rejects a partial tail and rechecks a newer context immediately before commit', async t => {
  for (const scenario of ['partial-tail', 'newer-context']) {
    const h = await setup(t), old = await selected(h); clearInterval(old.timer);
    const before = (await h.manager.operationStore.read(TARGET)).value;
    await workspaceMove(h, path.join(h.directory, scenario));
    if (scenario === 'partial-tail') await fs.appendFile(h.file(TARGET), '{"type":"turn_context","payload":{"cwd":');
    else {
      const transaction = h.manager.operationStore.transaction.bind(h.manager.operationStore); let committing = false;
      h.manager.operationStore.transaction = (id, update) => transaction(id, async (...args) => {
        committing = true; try { return await update(...args); } finally { committing = false; }
      });
      h.client.readThread = async () => {
        if (committing) await h.append(TARGET, { type: 'turn_context', payload: { cwd: path.join(h.directory, 'newer-worktree') } });
        return { thread: { ...h.entries.get(TARGET) } };
      };
    }
    await assert.rejects(h.manager.select(TARGET), { code: 'CODEX_WORKSPACE_UNVERIFIED' });
    assert.deepEqual((await h.manager.operationStore.read(TARGET)).value, before); assert.equal(h.calls.send.length, 0);
  }
});

test('workspace migration cannot overwrite an operation receipt completed while proof was being collected', async t => {
  const h = await setup(t), old = await selected(h); clearInterval(old.timer);
  await workspaceMove(h, path.join(h.directory, 'concurrent-receipt'));
  const receipt = { requestId: 'late-synthetic-confirmation', action: 'send', state: 'confirmed', code: 'DESKTOP_MESSAGE_CONFIRMED' };
  let changed = false; h.client.readThread = async () => {
    if (old.closed && !changed) { changed = true; await h.manager.operationStore.transaction(TARGET, value => ({ ...value, lastAction: receipt })); }
    return { thread: { ...h.entries.get(TARGET) } };
  };
  await assert.rejects(h.manager.select(TARGET), { code: 'CODEX_WORKSPACE_CHANGED' });
  const after = (await h.manager.operationStore.read(TARGET)).value;
  assert.equal(after.cwd, h.work); assert.deepEqual(after.lastAction, receipt); assert.equal(h.calls.send.length, 0);
});

test('a migrated transcript stays pinned across restart and an unavailable current folder only blocks input', async t => {
  for (const scenario of ['replace', 'truncate', 'missing-workspace']) {
    const h = await setup(t); await selected(h); const next = path.join(h.directory, scenario);
    await workspaceMove(h, next); const moved = await h.manager.select(TARGET);
    if (scenario === 'missing-workspace') {
      await fs.rmdir(next);
      await assert.rejects(moved.send('must not enter a missing workspace', 'missing-workspace-send'), { code: 'CODEX_WORKSPACE_UNAVAILABLE' });
      assert.equal(moved.info().capabilities.read, true);
    } else {
      await h.manager.close();
      if (scenario === 'replace') { const file = h.file(TARGET), replacement = file + '.tmp'; await fs.writeFile(replacement, await fs.readFile(file)); await fs.rename(replacement, file); }
      else await fs.truncate(h.file(TARGET), 1);
      const restarted = h.makeManager(); await restarted.initialize(); const restored = await restarted.select(TARGET);
      assert.equal(restored.info().errorCode, 'CHECKPOINT_MISMATCH'); assert.equal(restored.info().capabilities.read, false);
    }
    assert.equal(h.calls.send.length, 0);
  }
});

test('workspace proof and reopened history reach the current tail even beyond the initial read window', async t => {
  const h = await setup(t), old = await selected(h); clearInterval(old.timer);
  await h.append(TARGET, { type: 'synthetic_ignored_record', padding: 'x'.repeat(1200000) });
  await workspaceMove(h, path.join(h.directory, 'large-worktree')); await h.append(TARGET, user('latest message after workspace migration'));
  const moved = await h.manager.select(TARGET);
  assert.equal(moved.caughtUp, true); assert.equal(moved.info().capabilities.write, true);
  assert.ok(moved.readEvents().events.some(event => event.text === 'latest message after workspace migration'));
  assert.equal(h.calls.send.length, 0);
});

test('a new selection cannot ignore a transcript pin committed by another writer after its initial read', async t => {
  const h = await setup(t); await h.manager.initialize();
  const { createTranscriptReader } = require('../bridge/transcripts.cjs');
  const reader = createTranscriptReader({ root: h.transcriptRoot, file: h.file(TARGET), sourceId: 'codex-' + TARGET, provider: 'codex', expectedSession: { id: TARGET, cwd: h.work } });
  await reader.readNew(); const binding = { ...await reader.continuity(), file: h.file(TARGET), cwd: h.work, identity: '0:0:0' }; await reader.close();
  const transaction = h.manager.operationStore.transaction.bind(h.manager.operationStore); let inserted = false;
  h.manager.operationStore.transaction = async (id, update) => {
    if (!inserted) { inserted = true; await transaction(id, () => ({ version: 1, threadId: TARGET, bindingId: h.manager.bindingId,
      cwd: h.work, title: 'Concurrent selection', createdAt: 1, updatedAt: 1, pending: null, unknown: false, lastAction: null, transcriptBinding: binding })); }
    return transaction(id, update);
  };
  const selected = await h.manager.select(TARGET);
  assert.equal(selected.info().errorCode, 'CHECKPOINT_MISMATCH'); assert.equal(selected.info().capabilities.write, false);
  assert.equal(h.calls.send.length, 0);
});

test('a verified desktop snapshot opens a missing or wrong local transcript without gaining control', async t => {
  for (const missing of [true, false]) {
    const h = await setup(t, { withFile: !missing });
    if (!missing) await fs.writeFile(h.file(TARGET), jsonl({ type: 'session_meta', payload: { id: CREATED, cwd: h.work } }) + jsonl(user(CANARY)));
    await h.manager.initialize();
    h.client.readThread = async args => ({
      schemaVersion: 1, thread: h.entries.get(TARGET), page: { order: 'newest_first', hasMore: false },
      turns: args.includeTurns ? [{ id: TURN, items: [{ id: 'desktop-msg', type: 'userMessage', content: [{ type: 'text', text: 'verified desktop history' }] }] }] : []
    });
    const view = await h.manager.select(TARGET);
    assert.equal(h.manager.get(view.id), view);
    assert.equal(view.info().historyOnly, true);
    assert.equal(view.info().capabilities.write, false);
    assert.equal(view.info().capabilities.stop, false);
    assert.deepEqual(view.readEvents().events.map(event => event.text), ['verified desktop history']);
    assert.throws(() => view.send('never send', 'fallback-denied'), { code: 'CODEX_HISTORY_READ_ONLY' });
    assert.throws(() => view.stop({ requestId: 'fallback-stop' }), { code: 'CODEX_HISTORY_READ_ONLY' });
    assert.equal(h.calls.send.length, 0);
    await h.writeThread(TARGET, [user('original local log'), lifecycle('task_complete')]);
    const live = await h.manager.select(TARGET);
    // A blank reader may still be inside its normal log discovery interval.
    if (missing && live.info().historyOnly) { await h.manager.sessions.get(view.id).pump({ drain: true }); }
    assert.equal(h.manager.get(view.id).info().historyOnly, undefined);
    assert.ok(h.manager.get(view.id).readEvents().events.some(event => event.text === 'original local log'));
  }
});

test('failure while restoring selections keeps the verified live catalog available', async t => {
  const h = await setup(t);
  h.manager.operationStore.list = async () => { throw Object.assign(new Error('unreadable'), { code: 'INVALID_OPERATION_RECORD' }); };
  await h.manager.initialize();
  assert.equal(h.manager.catalogView().available, true);
  assert.ok(h.manager.catalogView().conversations.some(item => item.id === TARGET));
});

test('missing transcript stays pending without creating or guessing a log', async t => {
  const h = await setup(t, { withFile: false });
  const session = await selected(h);
  assert.equal(session.info().sourceStatus, 'pending');
  assert.equal(session.info().executionStatus, 'unknown');
  assert.equal(session.info().capabilities.write, false);
  await assert.rejects(fs.stat(h.file(TARGET)), { code: 'ENOENT' });
  await h.writeThread(TARGET, [lifecycle('task_complete')]); h.advance(5001); await session.pump();
  assert.equal(session.info().executionStatus, 'idle');
});

test('duplicate UUID logs fail closed instead of selecting newest', async t => {
  const h = await setup(t);
  await fs.mkdir(path.join(h.transcriptRoot, '2026'));
  await fs.copyFile(h.file(TARGET), path.join(h.transcriptRoot, '2026', TARGET + '.jsonl'));
  const session = await selected(h);
  assert.equal(session.info().errorCode, 'AMBIGUOUS_TRANSCRIPT');
  assert.equal(session.readEvents().events.length, 0);
});

test('protected caller remains readable and rejects send/stop/acknowledge before native control', async t => {
  const h = await setup(t); await h.writeThread(CALLER, [lifecycle('task_started')]); await h.manager.initialize();
  const session = await h.manager.select(CALLER);
  assert.equal(session.info().capabilities.read, true);
  assert.equal(session.info().protected, true);
  for (const action of [() => session.send('synthetic', 'protected-send'),
    () => session.stop({ requestId: 'protected-stop' }), () => session.acknowledge({ requestId: 'protected-ack' })]) await assert.rejects(action(), { code: 'PROTECTED_CALLER_THREAD' });
  assert.equal(h.calls.send.length, 0); assert.equal(h.calls.native.filter(request => !['identifyRead', 'identify'].includes(request.operation)).length, 0);
});

test('notLoaded idle conversations send directly without an IPC owner', async t => {
  const h = await setup(t);
  h.hooks.native = request => request.operation === 'probe' ? { ok: false, code: 'NO_CLIENT_FOUND', uncertain: false } : undefined;
  const { session } = await controlled(h);
  const result = await session.send('合成\n中文😀', 'send-multiline');
  assert.equal(result.control.lastAction.state, 'queued');
  assert.equal(h.calls.native.some(request => request.operation === 'probe'), false);
  assert.equal(h.calls.send[0].prompt, '合成\n中文😀');
});

test('send persists only hashes, duplicate clicks do not inject twice, and new exact user text confirms', async t => {
  const h = await setup(t); await h.append(TARGET, user(CANARY));
  const { session } = await controlled(h);
  const [a, b] = await Promise.all([session.send(CANARY, 'send-once'), session.send(CANARY, 'send-once')]);
  assert.equal(a.control.lastAction.state, 'queued'); assert.equal(b.deduplicated, true); assert.equal(h.calls.send.length, 1);
  const receiptNames = await fs.readdir(path.join(h.projectRoot, '.aimix-local', 'codex-receipts'));
  assert.equal(receiptNames.length, 1);
  const stored = await fs.readFile(path.join(h.projectRoot, '.aimix-local', 'codex-receipts', receiptNames[0]), 'utf8');
  assert(!stored.includes(CANARY)); assert(!stored.includes(PIPE));
  await h.append(TARGET, user('different')); await session.pump(); assert.equal(session.info().control.lastAction.state, 'queued');
  await h.append(TARGET, user(CANARY, NEXT_TURN)); await session.pump();
  assert.equal(session.info().control.lastAction.code, 'DESKTOP_MESSAGE_CONFIRMED');
  assert.equal(session.info().control.lastAction.state, 'confirmed');
  await assert.rejects(session.send('changed', 'send-once'), { code: 'REQUEST_ID_CONFLICT' });
});

test('a user row consumed while appTools send awaits still confirms after its reply', async t => {
  const h = await setup(t); const { session } = await controlled(h);
  h.hooks.send = async args => { await h.append(TARGET, user(args.prompt)); await session.pump(); return { threadId: TARGET, sent: true }; };
  const result = await session.send('racing synthetic', 'race-confirm');
  assert.equal(result.acknowledged, true);
  assert.equal(result.control.lastAction.code, 'DESKTOP_MESSAGE_CONFIRMED');
  assert.equal(h.calls.send.length, 1);
});

test('explicit appTools delegation consumed during send await confirms once across its two log mirrors', async t => {
  const h = await setup(t); const { session } = await controlled(h);
  const prompt = '手机合成输入\n<proposed_plan>中文😀 & 字面量 &lt;</proposed_plan>';
  h.hooks.send = async args => {
    const output = forwarded(args.prompt).payload.output;
    const metadata = { turn_id: NEXT_TURN, create_time: '2026-10-26T10:00:02Z' };
    await h.append(TARGET, { type: 'response_item', timestamp: '2026-10-26T10:00:02Z', payload: {
      type: 'function_call_output', name: 'send_message_to_thread', namespace: 'codex_app', output,
      id: 'synthetic-delegation-message', internal_chat_message_metadata_passthrough: metadata,
    } });
    await h.append(TARGET, { type: 'event_msg', timestamp: '2026-10-26T10:00:02Z', payload: {
      type: 'item_completed', turn_id: NEXT_TURN, item: { type: 'FunctionCallOutput', name: 'send_message_to_thread',
        namespace: 'codex_app', output, id: 'synthetic-delegation-message', internal_chat_message_metadata_passthrough: metadata },
    } });
    await session.pump();
    return { threadId: TARGET, sent: true };
  };
  const result = await session.send(prompt, 'delegated-send-receipt');
  assert.equal(result.acknowledged, true);
  assert.equal(result.control.lastAction.code, 'DESKTOP_MESSAGE_CONFIRMED');
  assert.equal(result.control.lastAction.requestId, 'delegated-send-receipt');
  const messages = session.readEvents().events.filter(event => event.type === 'message' && event.role === 'user');
  assert.equal(messages.length, 1);
  assert.equal(messages[0].text, prompt);
  assert.equal(h.calls.send.length, 1);
});

test('busy chats steer through one original follow-up call without interrupting or replacing the active turn', async t => {
  const h = await setup(t, { state: 'busy' }); const { session } = await controlled(h);
  assert.equal(session.info().capabilities.stop, true); assert.equal(session.info().capabilities.write, true);
  assert.equal(session.info().capabilities.steer, true);
  const [sent, duplicate] = await Promise.all([session.send(CANARY, 'busy-steer'), session.send(CANARY, 'busy-steer')]);
  assert.equal(sent.code, 'DESKTOP_MESSAGE_QUEUED'); assert.equal(duplicate.deduplicated, true);
  assert.deepEqual(h.calls.send, [{ threadId: TARGET, hostId: 'local', prompt: CANARY }]);
  assert.equal(session.info().capabilities.steer, false);
  assert.equal(session.pending.expectedTurnId, TURN);
  assert.equal(h.calls.create.length, 0); assert.equal(h.calls.native.some(request => request.operation === 'stop'), false);
  assert(h.calls.native.some(request => request.operation === 'probe' && request.threadId === TARGET));
  await h.append(TARGET, user(CANARY)); await session.pump();
  assert.equal(session.info().executionStatus, 'busy'); assert.equal(session.execution.turnId, TURN);
  assert.equal(session.info().control.lastAction.code, 'DESKTOP_MESSAGE_CONFIRMED');
  assert.equal(session.info().capabilities.steer, true);
  h.hooks.send = async ({ prompt }) => { await h.append(TARGET, user(prompt)); return { threadId: TARGET }; };
  await session.send('第二次纠正，继续当前工作', 'busy-steer-next');
  assert.equal(h.calls.send.length, 2); assert.equal(session.execution.turnId, TURN);
  assert.equal(session.info().control.lastAction.state, 'confirmed');
  assert.equal(h.calls.native.some(request => request.operation === 'stop'), false);
});

for (const restarted of [false, true]) test('a confirmed-queue timeout accepts exact late forwarded input without another send' + (restarted ? ' after bridge restart' : ''), async t => {
  const h = await setup(t, { state: 'busy' }); let session = await selected(h); clearInterval(session.timer);
  await session.send(CANARY, 'late-queued-busy-message');
  h.advance(60001); await session.pump();
  assert.equal(session.info().control.state, 'unknown'); assert.equal(session.pending.code, 'CONFIRMATION_TIMEOUT');
  if (restarted) { await h.manager.close(); const manager = h.makeManager(); await manager.initialize(); session = manager.get('codex-' + TARGET); clearInterval(session.timer); }
  await h.append(TARGET, forwarded(CANARY)); await session.pump();
  assert.equal(session.info().control.state, 'ready'); assert.equal(session.info().capabilities.steer, true);
  assert.equal(session.info().control.lastAction.requestId, 'late-queued-busy-message');
  assert.equal(session.info().control.lastAction.code, 'DESKTOP_MESSAGE_CONFIRMED');
  assert.equal((await session.manager.operationStore.read(TARGET)).value.pending, null);
  const duplicate = await session.send(CANARY, 'late-queued-busy-message');
  assert.equal(duplicate.deduplicated, true); assert.equal(duplicate.acknowledged, true);
  assert.equal(h.calls.send.length, 1); assert.equal(h.calls.native.some(request => request.operation === 'stop'), false);
});

test('late input cannot resolve a true RPC unknown, a cancelled timeout, or mismatched delivery evidence', async t => {
  for (const scenario of ['rpc-unknown', 'cancelled', 'wrong-hash', 'wrong-binding', 'ordinary-user']) {
    const h = await setup(t, { state: 'busy' }), session = await selected(h); clearInterval(session.timer);
    if (scenario === 'rpc-unknown') {
      h.hooks.send = async () => { throw Object.assign(new Error('synthetic RPC loss'), { code: 'PIPE_TIMEOUT', uncertain: true }); };
      await assert.rejects(session.send(CANARY, 'guarded-late-message'), { code: 'CONTROL_OUTCOME_UNKNOWN' });
    } else { await session.send(CANARY, 'guarded-late-message'); h.advance(60001); await session.pump(); }
    if (scenario === 'cancelled') await session.acknowledge({ requestId: 'guarded-late-message' });
    if (scenario === 'wrong-binding') await h.manager.operationStore.transaction(TARGET, value => ({ ...value, pending: { ...value.pending, bindingHash: 'f'.repeat(64) } }));
    const before = (await h.manager.operationStore.read(TARGET)).value;
    await h.append(TARGET, scenario === 'ordinary-user' ? user(CANARY) : forwarded(scenario === 'wrong-hash' ? CANARY + '-other' : CANARY));
    await session.pump();
    assert.deepEqual((await h.manager.operationStore.read(TARGET)).value, before, scenario);
    assert.equal(h.calls.send.length, 1, scenario);
    if (scenario === 'cancelled') await assert.rejects(session.send(CANARY, 'guarded-late-message'), { code: 'REQUEST_CANCELLED' });
    else assert.equal(session.info().control.state, 'unknown', scenario);
  }
});

test('the final dispatch baseline is durable and a matching old message drained before sending cannot confirm the new request', async t => {
  const h = await setup(t, { state: 'busy' }), session = await selected(h); clearInterval(session.timer);
  const persist = session.persistPending.bind(session), pump = session.pump.bind(session); let committed = false, detached = false;
  session.persistPending = async record => { await persist(record); await h.append(TARGET, forwarded(CANARY, 'earlier-identical-input')); committed = true; };
  session.pump = options => {
    // A stale background snapshot can clear the local pending object. The next
    // read must retain the durable reserved phase instead of treating it queued.
    if (committed && !detached) { detached = true; session.pending = null; }
    return pump(options);
  };
  const result = await session.send(CANARY, 'baseline-busy-message');
  assert.equal(h.calls.send.length, 1); assert.equal(result.acknowledged, false);
  const oldMessage = session.history.find(event => event.origin === 'desktop-forwarded-input');
  const saved = (await h.manager.operationStore.read(TARGET)).value;
  assert.ok(saved.pending.baselineSeq >= oldMessage.seq); assert.equal(saved.pending.code, 'DESKTOP_MESSAGE_QUEUED');
  h.advance(60001); await session.pump(); assert.equal(session.info().control.state, 'unknown');
  await h.append(TARGET, forwarded(CANARY, 'actual-new-forwarded-input')); await session.pump();
  assert.equal(session.info().control.lastAction.code, 'DESKTOP_MESSAGE_CONFIRMED'); assert.equal(h.calls.send.length, 1);
});

test('a turn change after reservation is durably refused before dispatch and does not leave the next explicit message blocked', async t => {
  const h = await setup(t, { state: 'busy' }), session = await selected(h); clearInterval(session.timer);
  const persist = session.persistPending.bind(session);
  session.persistPending = async record => { await persist(record); await h.append(TARGET, lifecycle('task_complete')); };
  await assert.rejects(session.send(CANARY, 'turn-changed-before-dispatch'), error => error.code === 'CODEX_SEND_NOT_SUBMITTED' && error.status === 409 && error.uncertain === false);
  const after = (await h.manager.operationStore.read(TARGET)).value;
  assert.equal(after.pending, null); assert.equal(after.unknown, false); assert.equal(after.lastAction.code, 'INPUT_NOT_SUBMITTED');
  assert.equal(h.calls.send.length, 0);
  await assert.rejects(session.send(CANARY, 'turn-changed-before-dispatch'), { code: 'REQUEST_CANCELLED' });
  session.persistPending = persist;
  await session.send('user explicitly retries with a new ID', 'new-after-not-submitted');
  assert.equal(h.calls.send.length, 1); assert.equal(h.calls.native.some(request => request.operation === 'stop'), false);
});

test('pre-dispatch cleanup preserves a different pending request and requires a durable cancellation before reporting not submitted', async t => {
  for (const scenario of ['other-request', 'cancel-write-failed']) {
    const h = await setup(t, { state: 'busy' }), session = await selected(h); clearInterval(session.timer);
    const persist = session.persistPending.bind(session);
    session.persistPending = async record => {
      await persist(record);
      if (scenario === 'other-request') await h.manager.operationStore.transaction(TARGET, value => ({ ...value, pending: { ...value.pending, requestId: 'different-reserved-operation' } }));
      else await h.append(TARGET, lifecycle('task_complete'));
    };
    if (scenario === 'cancel-write-failed') h.manager.cancelRequest = async () => { throw Object.assign(new Error('synthetic durable write failure'), { code: 'REQUEST_DURABILITY_FAILED' }); };
    await assert.rejects(session.send(CANARY, 'refused-owned-operation'), { code: scenario === 'other-request' ? 'CODEX_SEND_NOT_SUBMITTED' : 'CONTROL_OUTCOME_UNKNOWN' });
    const saved = (await h.manager.operationStore.read(TARGET)).value;
    if (scenario === 'other-request') { assert.equal(saved.pending.requestId, 'different-reserved-operation'); assert.equal(saved.unknown, false); }
    else { assert.equal(saved.pending.requestId, 'refused-owned-operation'); assert.equal(saved.unknown, true); }
    assert.equal(h.calls.send.length, 0);
  }
});

test('an old operation snapshot followed by early log confirmation returns the exact confirmed send receipt once', async t => {
  const h = await setup(t, { state: 'busy' }); const { session } = await controlled(h);
  // Schedule the background reader explicitly. Its old snapshot must finish
  // after persistPending commits, without relying on a wall-clock timer race.
  clearInterval(session.timer); session.timer = null;
  const read = h.manager.operationStore.read.bind(h.manager.operationStore);
  const persist = session.persistPending.bind(session), pump = session.pump.bind(session);
  const captured = deferred(), release = deferred(); let capture = false, committed = false, released = false;
  h.manager.operationStore.read = async (...args) => {
    const result = await read(...args);
    if (capture) { capture = false; captured.resolve(); await release.promise; }
    return result;
  };
  session.persistPending = async record => {
    capture = true; void pump(); await captured.promise;
    await persist(record); committed = true;
  };
  session.pump = options => {
    // perform has now assigned its reserved record, just before its next pump.
    if (committed && !released) { released = true; release.resolve(); }
    return pump(options);
  };
  h.hooks.send = async args => {
    await h.append(TARGET, user(args.prompt)); await session.pump();
    assert.equal(session.info().control.lastAction.code, 'DESKTOP_MESSAGE_CONFIRMED');
    return { threadId: TARGET, sent: true };
  };
  const result = await session.send(CANARY, 'early-confirmed-steer');
  assert.equal(result.acknowledged, true); assert.equal(result.code, 'DESKTOP_MESSAGE_CONFIRMED');
  assert.equal(result.control.lastAction.requestId, 'early-confirmed-steer');
  const duplicate = await session.send(CANARY, 'early-confirmed-steer');
  assert.equal(duplicate.deduplicated, true); assert.equal(duplicate.code, 'DESKTOP_MESSAGE_CONFIRMED');
  assert.equal(duplicate.control.lastAction.requestId, 'early-confirmed-steer');
  assert.equal(h.calls.send.length, 1); assert.equal(session.execution.turnId, TURN);
  assert.equal(h.calls.native.some(request => request.operation === 'stop'), false);
  assert.equal((await read(TARGET)).value.pending, null);
});

test('confirmed-receipt recovery cannot clear or confirm a different pending request', async t => {
  const h = await setup(t, { state: 'busy' }); const { session } = await controlled(h);
  h.hooks.send = async () => {
    await h.manager.operationStore.transaction(TARGET, value => ({ ...value,
      pending: { ...value.pending, requestId: 'different-pending-request' } }));
    return { threadId: TARGET, sent: true };
  };
  await assert.rejects(session.send(CANARY, 'original-in-flight-request'), { code: 'CONTROL_OUTCOME_UNKNOWN' });
  const saved = (await h.manager.operationStore.read(TARGET)).value;
  assert.equal(saved.pending.requestId, 'different-pending-request'); assert.equal(saved.lastAction, null);
  assert.equal(h.calls.send.length, 1); assert.equal(session.info().capabilities.write, false);
});

test('busy steering refuses an unowned thread before sending', async t => {
  const h = await setup(t, { state: 'busy' }); const { session } = await controlled(h);
  h.hooks.native = request => request.operation === 'probe' ? { ok: false, code: 'NO_CLIENT_FOUND', uncertain: false } : undefined;
  await assert.rejects(session.send('do not lose this draft', 'unowned-steer'));
  assert.equal(h.calls.send.length, 0); assert.equal(h.calls.create.length, 0);
  assert.equal(h.calls.native.some(request => request.operation === 'stop'), false);
});

for (const nextState of ['idle', 'new-turn']) test('busy steering rejects ' + nextState + ' during owner verification without sending', async t => {
  const h = await setup(t, { state: 'busy' }); const { session } = await controlled(h);
  h.hooks.native = async request => {
    if (request.operation !== 'probe') return;
    await h.append(TARGET, lifecycle('task_complete'));
    if (nextState === 'new-turn') await h.append(TARGET, lifecycle('task_started', NEXT_TURN));
  };
  await assert.rejects(session.send('keep exact observed turn', 'racing-steer'), { code: 'CODEX_STATE_CHANGED' });
  assert.equal(h.calls.send.length, 0); assert.equal(session.pending, null);
  assert.equal(h.calls.native.some(request => request.operation === 'stop'), false);
});

test('busy steering with no known active turn stays disabled', async t => {
  const h = await setup(t, { state: 'busy' });
  await h.writeThread(TARGET, [{ type: 'event_msg', payload: { type: 'task_started' } }]);
  const { session } = await controlled(h);
  assert.equal(session.info().capabilities.steer, false); assert.equal(session.info().capabilities.write, false);
  await assert.rejects(session.send('no turn to steer', 'missing-turn-steer'));
  assert.equal(h.calls.send.length, 0);
});

test('account usage coalesces readonly calls, preserves busy control, and verifies the bound desktop before and after', async t => {
  const h = await setup(t, { state: 'busy' }); const { session } = await controlled(h);
  const before = structuredClone(session.info()), nativeBefore = h.calls.native.length;
  h.manager.client.listTools = async () => ({ tools: [{ name: 'get_usage_limits' }] });
  const gate = deferred(); let reads = 0;
  h.manager.client.getUsageLimits = async () => { reads++; await gate.promise; return { rateLimitsByLimitId: { codex: { primary: { usedPercent: 92, windowDurationMins: 10080, resetsAt: 1793601267 }, secondary: null } } }; };
  const first = h.manager.usage(), second = h.manager.usage(); assert.equal(first, second); gate.resolve();
  const result = await first;
  assert.equal(reads, 1); assert.equal(result.available, true); assert.equal(result.windows[0].remainingPercent, 8); assert.equal(result.windows[0].resetsAt, 1793601267000);
  assert.deepEqual(session.info(), before); assert.equal(h.calls.send.length, 0); assert.equal(h.calls.create.length, 0);
  assert.deepEqual(h.calls.native.slice(nativeBefore).map(call => call.operation), ['identifyRead', 'identifyRead']);
});

test('usage refuses missing tools and discards values if the original desktop identity changes after reading', async t => {
  const h = await setup(t); await selected(h); let reads = 0;
  h.manager.client.getUsageLimits = async () => { reads++; h.hooks.native = () => ({ ok: false, code: 'IDENTITY_MISMATCH' }); return { rateLimits: { primary: { usedPercent: 0 } } }; };
  assert.equal((await h.manager.usage()).errorCode, 'CODEX_USAGE_UNSUPPORTED'); assert.equal(reads, 0);
  h.manager.client.listTools = async () => ({ tools: [{ name: 'get_usage_limits' }] });
  const changed = await h.manager.usage(); assert.equal(changed.available, false); assert.deepEqual(changed.windows, []); assert.equal(reads, 1);
  assert.equal(h.calls.send.length, 0); assert.equal(h.calls.native.some(call => call.operation === 'stop'), false);
});

test('blocking question answers target the exact original prompt and deduplicate without ordinary send or stop', async t => {
  const h = await setup(t, { state: 'busy' }); const { session } = await controlled(h);
  const questions = [{ id: 'direction', header: '方向', question: '接下来怎么做？', options: [{ label: '继续', description: '' }], multiSelect: false, allowCustom: true, isSecret: false }];
  let answered = false;
  h.hooks.questions = async request => {
    const identity = { pid: h.config.binding.pid, exe: h.config.binding.executable, createdAt: h.config.binding.createdAt };
    if (request.operation === 'questions') return { ok: true, code: 'CODEX_QUESTIONS_READ', uncertain: false, identity, threadId: TARGET,
      requests: answered ? [] : [{ nativeRequestId: 73, turnId: TURN, questions }] };
    assert.equal(request.operation, 'answer'); assert.equal(request.nativeRequestId, 73); assert.equal(request.expectedTurnId, TURN);
    assert.deepEqual(request.expectedQuestions, questions); assert.deepEqual({ ...request.answers }, { direction: [CANARY] });
    answered = true;
    return { ok: true, code: 'CODEX_QUESTION_ANSWERED', uncertain: false, identity, threadId: TARGET };
  };
  const question = (await session.questions()).requests[0];
  const input = { requestId: 'question-answer', questionRequestId: question.requestId, answers: { direction: [CANARY] } };
  const [a, b] = await Promise.all([session.answer(input), session.answer(input)]);
  assert.equal(a.applied, true); assert.equal(a.action, 'answer'); assert.equal(a.questionRequestId, question.requestId); assert.equal(a.sourceId, session.id);
  assert.equal(b.deduplicated, true); assert.equal(b.applied, true);
  assert.equal(h.calls.questions.filter(x => x.operation === 'answer').length, 1);
  assert.equal(h.calls.send.length, 0); assert.equal(h.calls.native.some(x => x.operation === 'stop'), false);
  assert.equal((await session.questions()).requests.length, 0);
  const receipts = await fs.readdir(path.join(h.projectRoot, '.aimix-local', 'codex-receipts'));
  for (const file of receipts) assert.equal((await fs.readFile(path.join(h.projectRoot, '.aimix-local', 'codex-receipts', file), 'utf8')).includes(CANARY), false);
  await assert.rejects(session.answer({ ...input, requestId: 'stale-question-answer' }), { code: 'QUESTION_CHANGED' });
});

for (const idle of [false, true]) test('async answers use native plain-input submission while ' + (idle ? 'idle' : 'busy') + ', never tool-output delegation', async t => {
  const h = await setup(t, { state: 'busy' });
  await installAsyncQuestion(h, { idle });
  const { session } = await controlled(h);
  const [question] = (await session.questions()).requests; assert.ok(question); assert.equal(question.kind, 'async');
  const qid = question.questions[0].id;
  const input = { requestId: 'async-answer', questionRequestId: question.requestId, answers: { [qid]: ['新路线'] } };
  const answered = await session.answer(input);
  assert.equal(answered.applied, true); assert.equal(answered.action, 'answer');
  assert.equal((await session.questions()).requests.length, 0); assert.equal(h.calls.send.length, 0);
  assert.equal((await session.answer(input)).deduplicated, true);
  assert.equal(h.calls.questions.filter(q => q.operation === 'answer-async').length, 1);
  assert.equal(h.calls.native.some(x => x.operation === 'stop'), false);
});

test('queued native answers persist proof hashes and recover from exact late replies after restart without resubmission', async t => {
  const h = await setup(t, { state: 'busy' }), fixture = await installAsyncQuestion(h);
  fixture.current.code = 'CODEX_QUESTION_ANSWER_QUEUED'; fixture.current.append = false;
  const { session } = await controlled(h), [question] = (await session.questions()).requests;
  const input = { requestId: 'durable-question', questionRequestId: question.requestId, answers: { [question.questions[0].id]: [CANARY] } };
  assert.equal((await session.answer(input)).applied, false);
  const saved = (await h.manager.operationStore.read(TARGET)).value;
  assert.match(saved.pending.answerProofHash, /^[a-f0-9]{64}$/); assert.ok(saved.pending.baselineQuestionSeq > 0);
  assert.match(saved.pending.clientMessageId, /^[a-f0-9-]{36}$/); assert.equal(JSON.stringify(saved).includes(CANARY), false);
  await h.manager.close(); const next = h.makeManager(); await next.initialize(); const restored = next.get(session.id);
  assert.equal(restored.info().control.state, 'unknown');
  await h.append(TARGET, lifecycle('task_started', NEXT_TURN));
  await h.append(TARGET, user(fixture.reply(input.answers), NEXT_TURN)); await restored.pump({ drain: true });
  assert.equal(restored.pending, null); assert.equal(restored.lastAction.code, 'CODEX_QUESTION_ANSWERED');
  assert.equal((await restored.answer(input)).applied, true);
  assert.equal(h.calls.questions.filter(q => q.operation === 'answer-async').length, 1); assert.equal(h.calls.send.length, 0);
});

test('accepted native steering settles queued and restarted answers even before JSONL arrives, with bounded read polling', async t => {
  for (const restart of [false, true]) {
    const h = await setup(t, { state: 'busy' }), fixture = await installAsyncQuestion(h);
    fixture.current.code = 'CODEX_QUESTION_ANSWER_QUEUED'; fixture.current.append = false;
    const { session } = await controlled(h), [question] = (await session.questions()).requests;
    const input = { requestId: 'native-accepted-' + restart, questionRequestId: question.requestId, answers: { [question.questions[0].id]: [CANARY] } };
    const sent = await session.answer(input); assert.equal(sent.applied, false);
    const beforeReads = h.calls.questions.filter(q => q.operation === 'answer-async-status').length;
    await session.pump(); await session.pump();
    assert.equal(h.calls.questions.filter(q => q.operation === 'answer-async-status').length, beforeReads);
    let selectedSession = session;
    if (restart) { await h.manager.close(); const manager = h.makeManager(); await manager.initialize(); selectedSession = manager.get(session.id); }
    fixture.current.nativeAccepted = true; h.advance(2500); await selectedSession.pump({ drain: true });
    assert.equal(selectedSession.pending, null); assert.equal(selectedSession.lastAction.code, 'CODEX_QUESTION_ANSWERED');
    assert.equal((await selectedSession.answer(input)).applied, true);
    assert.equal(h.calls.questions.filter(q => q.operation === 'answer-async').length, 1);
    const status = h.calls.questions.find(q => q.operation === 'answer-async-status');
    assert.match(status.expectedAnswerHash, /^[a-f0-9]{64}$/); assert.equal('answers' in status, false);
    assert.equal(JSON.stringify(status).includes(CANARY), false); assert.equal(h.calls.send.length, 0);
  }
});

test('old tool-output submissions recover only after a real desktop answer and never claim a different answer matched', async t => {
  const h = await setup(t, { state: 'busy' }), fixture = await installAsyncQuestion(h);
  const { session } = await controlled(h), [question] = (await session.questions()).requests;
  const answers = { [question.questions[0].id]: ['phone answer'] };
  const descriptor = h.manager.descriptor('answer', TARGET, JSON.stringify(answers), 'legacy-phone-answer', { questionRequestId: question.requestId });
  const record = await h.manager.reserve(descriptor, { baselineSeq: session.cursor, expectedTurnId: TURN, questionRequestId: question.requestId });
  await session.persistPending(record); session.pending = record; await session.markUnknown(record, 'CONFIRMATION_TIMEOUT');
  await h.append(TARGET, { type: 'response_item', payload: { type: 'function_call_output', name: 'send_message_to_thread', namespace: 'codex_app',
    output: '<codex_delegation><source_thread_id>' + CALLER + '</source_thread_id><input>' + fixture.reply(answers) + '</input></codex_delegation>' } });
  await session.pump({ drain: true }); assert.equal(session.pending.state, 'unknown');
  await h.append(TARGET, user(fixture.reply({ [question.questions[0].id]: ['desktop answer'] })));
  await session.pump({ drain: true });
  assert.equal(session.pending, null); assert.equal(session.lastAction.code, 'QUESTION_RESOLVED');
  const settled = await session.answer({ requestId: 'legacy-phone-answer', questionRequestId: question.requestId, answers });
  assert.equal(settled.applied, false); assert.equal(settled.acknowledged, true); assert.equal(settled.code, 'QUESTION_RESOLVED');
  assert.equal(h.calls.send.length, 0); assert.equal(h.calls.questions.filter(q => q.operation === 'answer-async').length, 0);
});

test('pre-write native rejection cancels only its request and releases controls without claiming an answer', async t => {
  const h = await setup(t, { state: 'busy' }); await installAsyncQuestion(h);
  const { session } = await controlled(h), [question] = (await session.questions()).requests;
  const original = h.hooks.questions;
  h.hooks.questions = request => request.operation === 'questions' ? original(request) : { ok: false, code: 'QUESTION_CHANGED', uncertain: false };
  const input = { requestId: 'changed-question', questionRequestId: question.requestId, answers: { [question.questions[0].id]: ['选择'] } };
  await assert.rejects(session.answer(input), { code: 'QUESTION_CHANGED' });
  assert.equal(session.pending, null); assert.equal(session.unknown, false); assert.equal(session.info().control.state, 'ready');
  assert.deepEqual(session.lastAction, { requestId: input.requestId, action: 'answer', state: 'rejected', code: 'QUESTION_CHANGED' });
  await assert.rejects(session.answer(input), { code: 'QUESTION_CHANGED', submitted: false, uncertain: false });
  await h.manager.close();
  const restarted = h.makeManager(); await restarted.initialize();
  const restored = restarted.get(session.id);
  assert.deepEqual(restored.lastAction, session.lastAction);
  await assert.rejects(restored.answer(input), { code: 'QUESTION_CHANGED', submitted: false, uncertain: false });
  await assert.rejects(restored.answer({ ...input, answers: { [question.questions[0].id]: ['另一个答案'] } }), { code: 'REQUEST_ID_CONFLICT' });
  assert.equal(h.calls.questions.filter(q => q.operation === 'answer-async').length, 1); assert.equal(h.calls.send.length, 0);
});

test('answer confirmation has sixty seconds after desktop acceptance even when preparing the form took longer', async t => {
  const h = await setup(t, { state: 'busy' }), fixture = await installAsyncQuestion(h);
  fixture.current.append = false; fixture.current.code = 'CODEX_QUESTION_ANSWER_QUEUED';
  const { session } = await controlled(h), [question] = (await session.questions()).requests;
  const input = { requestId: 'slow-form-fresh-receipt', questionRequestId: question.requestId, answers: { [question.questions[0].id]: [CANARY] } };
  const original = h.hooks.questions;
  h.hooks.questions = async request => {
    if (request.operation === 'answer-async') {
      h.advance(65000);
      await session.pump(); assert.equal(session.unknown, false);
    }
    return original(request);
  };
  assert.equal((await session.answer(input)).applied, false);
  const { pending } = (await h.manager.operationStore.read(TARGET)).value;
  assert.equal(pending.answerAcceptedAt - pending.since, 65000);
  h.advance(59999); await session.pump(); assert.equal(session.pending.state, 'queued');
  h.advance(1); await session.pump(); assert.equal(session.lastAction.code, 'CONFIRMATION_TIMEOUT');
  await h.append(TARGET, user(fixture.reply(input.answers))); await session.pump({ drain: true });
  assert.equal(session.lastAction.code, 'CODEX_QUESTION_ANSWERED');
  assert.equal((await session.answer(input)).applied, true);
  assert.equal(h.calls.questions.filter(q => q.operation === 'answer-async').length, 1);
});

test('restarting after the rejection is sealed but before the operation update recovers the same failed answer', async t => {
  const h = await setup(t, { state: 'busy' }); await installAsyncQuestion(h);
  const { session } = await controlled(h), [question] = (await session.questions()).requests;
  const answers = { [question.questions[0].id]: ['offline form answer'] }, requestId = 'sealed-rejection-recovery';
  const descriptor = h.manager.descriptor('answer', TARGET, JSON.stringify(answers), requestId, { questionRequestId: question.requestId });
  const reserved = await h.manager.reserve(descriptor, { baselineSeq: session.cursor, expectedTurnId: TURN, questionRequestId: question.requestId });
  await session.persistPending(reserved);
  await h.manager.cancelRequest(TARGET, requestId, 'UI_ANSWER_CARD_UNAVAILABLE');
  await h.manager.close(); const next = h.makeManager(); await next.initialize();
  const restored = next.get(session.id);
  assert.equal(restored.pending, null); assert.equal(restored.unknown, false);
  assert.deepEqual(restored.lastAction, { requestId, action: 'answer', state: 'rejected', code: 'UI_ANSWER_CARD_UNAVAILABLE' });
  await assert.rejects(restored.answer({ requestId, questionRequestId: question.requestId, answers }),
    { code: 'UI_ANSWER_CARD_UNAVAILABLE', submitted: false });
  assert.equal(h.calls.questions.filter(request => request.operation === 'answer-async').length, 0);
});

async function desktopQuestionFixture(t, kind, idle = false) {
  const h = await setup(t, { state: 'busy' });
  const callId = 'fixture-question-call';
  const asyncCard = kind === 'async' ? await installAsyncQuestion(h, { idle, count: 2, callId }) : null;
  if (!asyncCard) await h.append(TARGET, { type: 'response_item', payload: {
    type: 'function_call', name: 'request_user_input', call_id: callId,
    arguments: JSON.stringify({ questions: [{ id: 'color', header: '颜色', question: '请选择颜色', options: [{ label: '绿色', description: '展示绿色' }] }] })
  } });
  const identity = { pid: h.config.binding.pid, exe: h.config.binding.executable, createdAt: h.config.binding.createdAt };
  h.hooks.native = req => req.operation === 'identifyRead'
    ? { ok: true, code: 'CODEX_READ_IDENTITY_VERIFIED', coordinationAvailable: false, identity }
    : { ok: false, code: 'PIPE_UNAVAILABLE' };
  h.client.listTools = async () => ({ tools: ['read_thread', 'send_message_to_thread', 'navigate_to_codex_page'].map(name => ({ name })) });
  const navigation = [];
  h.client.navigateToThread = async target => navigation.push(target);
  h.client.readThread = async () => ({ thread: { ...h.entries.get(TARGET), status: { type: idle ? 'idle' : 'active',
    activeFlags: kind === 'blocking' ? ['waitingOnUserInput'] : [] } }, page: { order: 'newest_first' },
    turns: [{ id: TURN, status: idle ? 'completed' : 'inProgress', items: kind === 'async' ? [{ id: callId, type: 'agentMessage' }] : [] }] });
  const session = await selected(h);
  const view = await session.questions(); assert.equal(view.available, true);
  const [question] = view.requests; assert.equal(question.kind, kind); assert.equal(question.answerable, true);
  const answers = Object.fromEntries(question.questions.map((q,i) => [q.id, [i === 0 ? q.options[0].label : '自定义答案']]));
  const input = { requestId: 'ui-answer-' + kind, questionRequestId: question.requestId, answers };
  return { h, session, question, input, answers, asyncCard, identity, navigation, callId };
}

for (const kind of ['async', 'blocking']) {
  test('desktop ' + kind + ' question confirms a single UI submission from its own rollout receipt', async t => {
    const { h, session, question, input, answers, asyncCard, identity, navigation, callId } = await desktopQuestionFixture(t, kind);
    let clicks = 0;
    h.manager.uiAnswer = async (request, { verifyQuestion }) => {
      assert.equal(request.expectedSourceItemId, callId);
      assert.deepEqual(JSON.parse(JSON.stringify(request.answers)), answers);
      await verifyQuestion(); clicks++;
      if (asyncCard) await h.append(TARGET, user(asyncCard.reply(answers)));
      else await h.append(TARGET, { type: 'response_item', payload: { type: 'function_call_output', call_id: callId,
        output: JSON.stringify({ answers: { color: { answers: answers.color } } }) } });
      return { ok: true, code: 'CODEX_UI_ANSWER_SUBMITTED', submitted: true, uncertain: false,
        threadId: TARGET, requestedTurnId: TURN, questionRequestId: question.requestId, identity };
    };
    const result = await session.answer(input);
    assert.equal(result.applied, true);
    assert.equal(result.control.lastAction.code, 'CODEX_QUESTION_ANSWERED');
    assert.equal((await session.answer(input)).applied, true);
    assert.equal(clicks, 1); assert.deepEqual(navigation, [TARGET]);
    assert.equal(h.calls.send.length + h.calls.questions.length, 0);
    assert.deepEqual((await session.questions()).requests, []);
  });
}

test('after the desktop closes its async form, only an explicit follow-up is sent and confirmed as a chat message', async t => {
  const { h, session, question, input, navigation } = await desktopQuestionFixture(t, 'async', true);
  assert.equal(question.delivery, 'followup');
  await assert.rejects(session.answer(input), { code: 'QUESTION_CHANGED' });
  assert.equal(h.calls.send.length, 0);
  const customAnswer = '自定义：<蓝> & 字面量 &lt;、&quot;';
  input.answers[question.questions[1].id] = [customAnswer];
  const quoted = '补答上一轮的问题\n\n1. 合成问题 0\n选项 A\n\n2. 合成问题 1\n' + customAnswer;
  h.hooks.send = async ({ prompt }) => {
    assert.equal(prompt, quoted);
    await h.append(TARGET, lifecycle('task_started', NEXT_TURN));
    await h.append(TARGET, forwarded(prompt));
  };
  const request = { ...input, delivery: 'followup' };
  const result = await session.answer(request);
  assert.equal(result.applied, true); assert.equal(result.control.lastAction.code, 'QUESTION_FOLLOWUP_DELIVERED');
  assert.equal((await session.answer(request)).applied, true);
  assert.deepEqual(navigation, []); assert.equal(h.calls.send.length, 1);
  assert.ok(!session.reader.questionResolutions().some(p => p.status === 'answered'));
});

test('one visible async form can submit two calls and is confirmed only after both original sources reply', async t => {
  const { h, session, callId, identity, asyncCard } = await desktopQuestionFixture(t, 'async');
  const secondId = 'another-question-call';
  const second = await installAsyncQuestion(h, { callId: secondId });
  h.client.readThread = async () => ({ thread: { ...h.entries.get(TARGET), status: { type: 'active' } }, page: { order: 'newest_first' },
    turns: [{ id: TURN, status: 'inProgress', items: [{ id: callId }, { id: secondId }] }] });
  const { requests } = await session.questions();
  assert.equal(requests.length, 1);
  const [card] = requests;
  assert.deepEqual(card.sourceItemIds, [callId, secondId]);
  const answers = Object.fromEntries(card.questions.map((q,i) => [q.id, ['answer ' + i]]));
  const payload = { requestId: 'merged-source-answer', questionRequestId: card.requestId, answers };
  let submissions = 0;
  h.manager.uiAnswer = async (request, { verifyQuestion }) => {
    assert.deepEqual(request.expectedSourceItemIds, [callId, secondId]);
    await verifyQuestion(); submissions++;
    await h.append(TARGET, user(asyncCard.reply(answers)));
    return { ok: true, code: 'CODEX_UI_ANSWER_SUBMITTED', uncertain: false, submitted: true,
      threadId: TARGET, requestedTurnId: TURN, questionRequestId: card.requestId, identity };
  };
  assert.equal((await session.answer(payload)).applied, false);
  assert.ok(session.info().control.pending);
  const stored = (await h.manager.operationStore.read(TARGET)).value.pending;
  assert.equal(stored.questionProofParts.length, 2);
  assert.ok(!JSON.stringify(stored).includes('answer 0'));
  await h.append(TARGET, user(second.reply(answers)));
  await session.pump({ drain: true });
  assert.equal((await session.answer(payload)).applied, true);
  assert.equal(submissions, 1);
});

test('explicit chat follow-up recovers its own confirmation after restart without another send', async t => {
  const { h, session, input } = await desktopQuestionFixture(t, 'async', true);
  const payload = { ...input, delivery: 'followup' };
  let text;
  h.hooks.send = async ({ prompt }) => { text = prompt; };
  const first = await session.answer(payload);
  assert.equal(first.applied, false); assert.equal(h.calls.send.length, 1);
  const snapshot = (await h.manager.operationStore.read(TARGET)).value.pending;
  assert.match(snapshot.questionFollowupHash, /^[a-f0-9]{64}$/);
  assert.ok(!JSON.stringify(snapshot).includes('自定义答案'));
  await h.manager.close();
  const replacement = h.makeManager(); await replacement.initialize();
  const restored = replacement.get('codex-' + TARGET);
  assert.ok(restored);
  await h.append(TARGET, { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] } });
  await restored.pump({ drain: true });
  assert.equal(restored.info().control.state, 'unknown');
  await h.append(TARGET, lifecycle('task_started', NEXT_TURN));
  await h.append(TARGET, forwarded(text)); await restored.pump({ drain: true });
  assert.equal(restored.info().control.lastAction.code, 'QUESTION_FOLLOWUP_DELIVERED');
  assert.equal((await restored.answer(payload)).applied, true);
  assert.equal(h.calls.send.length, 1);
});

test('a desktop question changed between navigation and submit has a definite zero-click outcome', async t => {
  const { h, session, input } = await desktopQuestionFixture(t, 'blocking');
  h.manager.uiAnswer = async (_request, { verifyQuestion }) => {
    await h.append(TARGET, lifecycle('turn_aborted'));
    await assert.rejects(verifyQuestion(), { code: 'QUESTION_CHANGED' });
    return { ok: false, code: 'QUESTION_CHANGED', uncertain: false, submitted: false };
  };
  await assert.rejects(session.answer(input), { code: 'QUESTION_CHANGED', submitted: false });
  assert.equal(session.info().control.pending, undefined); assert.equal(h.calls.send.length, 0);
});

test('partial desktop answers preserve the native question group identity for remaining answers', async t => {
  const h = await setup(t, { state: 'busy' }), fixture = await installAsyncQuestion(h, { count: 2 });
  const { session } = await controlled(h), [first] = (await session.questions()).requests;
  await h.append(TARGET, user(fixture.reply({ [first.questions[0].id]: ['first on desktop'] })));
  fixture.current.pending = fixture.allQuestions.slice(1);
  const [remaining] = (await session.questions()).requests;
  assert.equal(remaining.requestId, first.requestId); assert.equal(remaining.questions.length, 1);
  assert.equal((await session.answer({ requestId: 'remaining-question', questionRequestId: remaining.requestId, answers: { [remaining.questions[0].id]: ['remaining on phone'] } })).applied, true);
  assert.equal(h.calls.send.length, 0);
});

test('an unknown native answer stays blocked across restart and cannot be automatically replayed', async t => {
  const h = await setup(t, { state: 'busy' }); const { session } = await controlled(h);
  const questions = [{ id: 'choice', header: '方向', question: '选一个', options: [], multiSelect: false, allowCustom: true, isSecret: false }];
  h.hooks.questions = async request => request.operation === 'answer' ? { ok: false, code: 'QUESTION_ANSWER_UNKNOWN', uncertain: true } :
    { ok: true, code: 'CODEX_QUESTIONS_READ', uncertain: false, threadId: TARGET, requests: [{ nativeRequestId: 'req-7', turnId: TURN, questions }],
      identity: { pid: h.config.binding.pid, exe: h.config.binding.executable, createdAt: h.config.binding.createdAt } };
  const [question] = (await session.questions()).requests;
  const input = { requestId: 'unknown-answer', questionRequestId: question.requestId, answers: { choice: ['继续'] } };
  await assert.rejects(session.answer(input), { code: 'CONTROL_OUTCOME_UNKNOWN', uncertain: true });
  await h.manager.close(); const restarted = h.makeManager(); await restarted.initialize(); const restored = restarted.get(session.id);
  assert.equal(restored.info().control.state, 'unknown');
  await assert.rejects(restored.answer(input), { code: 'CONTROL_OUTCOME_UNKNOWN' });
  await assert.rejects(restored.answer({ ...input, requestId: 'another-answer' }), { code: 'CONTROL_RECONNECT_REQUIRED' });
  assert.equal(h.calls.questions.filter(x => x.operation === 'answer').length, 1);
  await restored.acknowledge({ requestId: input.requestId });
  await assert.rejects(restored.answer(input), { code: 'REQUEST_CANCELLED' });
  assert.equal(h.calls.send.length, 0);
});

test('stop verifies exact owner and turn; duplicate stop cannot interrupt the next turn', async t => {
  const h = await setup(t, { state: 'busy' }); const { session } = await controlled(h);
  const result = await session.stop({ requestId: 'stop-exact' });
  assert.equal(result.control.lastAction.code, 'TURN_INTERRUPT_CONFIRMED');
  const calls = h.calls.native.filter(request => request.operation === 'stop');
  assert.equal(calls.length, 1); assert.equal(calls[0].expectedTurnId, TURN); assert.equal(calls[0].callerThreadId, CALLER);
  await h.append(TARGET, lifecycle('task_complete')); await h.append(TARGET, lifecycle('task_started', NEXT_TURN)); await session.pump();
  assert.equal((await session.stop({ requestId: 'stop-exact' })).deduplicated, true);
  assert.equal(h.calls.native.filter(request => request.operation === 'stop').length, 1);
});

test('stop refuses an unowned conversation and no native stop is attempted', async t => {
  const h = await setup(t, { state: 'busy' }); const { session } = await controlled(h);
  h.hooks.native = request => request.operation === 'probe' ? { ok: false, code: 'NO_CLIENT_FOUND', uncertain: false } : undefined;
  await assert.rejects(session.stop({ requestId: 'no-owner-stop' }));
  assert.equal(h.calls.native.filter(request => request.operation === 'stop').length, 0);
});

for (const initialState of ['idle', 'busy']) test('unknown ' + initialState + ' send blocks follow-ups across restart until exact acknowledgement, without replay', async t => {
  const h = await setup(t, { state: initialState }); const { session } = await controlled(h);
  h.hooks.send = () => { throw Object.assign(new Error(CANARY), { uncertain: true }); };
  await assert.rejects(session.send(CANARY, 'unknown-send'), { code: 'CONTROL_OUTCOME_UNKNOWN', uncertain: true });
  assert.equal(session.info().control.state, 'unknown');
  assert.equal(session.info().capabilities.steer, false);
  await assert.rejects(session.send('next', 'next-send'), { code: 'CONTROL_RECONNECT_REQUIRED' });
  await h.manager.close(); delete h.hooks.send;
  const restart = h.makeManager(); await restart.initialize(); const restarted = restart.get('codex-' + TARGET);
  assert(restarted); assert.equal(restarted.info().control.state, 'unknown');
  await assert.rejects(restarted.send('new ID', 'restart-new-send'), { code: 'CONTROL_RECONNECT_REQUIRED' });
  await assert.rejects(restarted.send(CANARY, 'unknown-send'), { code: 'CONTROL_OUTCOME_UNKNOWN' });
  await assert.rejects(restarted.acknowledge({ requestId: 'wrong-request' }), { code: 'ACKNOWLEDGE_REQUEST_MISMATCH' });
  const before = h.calls.send.length;
  const result = await restarted.acknowledge({ requestId: 'unknown-send' });
  assert.equal(result.action, 'acknowledge'); assert.equal(result.acknowledged, true);
  assert.equal(result.control.state, 'ready'); assert.equal(h.calls.send.length, before);
  assert.equal(result.capabilities.steer, initialState === 'busy');
  await assert.rejects(restarted.send(CANARY, 'unknown-send'), { code: 'REQUEST_CANCELLED' });
  await restarted.send('explicit new operation', 'after-ack-send');
  assert.equal(h.calls.send.length, before + 1);
});

for (const initialState of ['pending', 'unknown']) test('desktop rebinding durably preserves an ' + initialState + ' send as unknown without replay', async t => {
  const h = await setup(t), session = await selected(h);
  const requestId = 'send-before-desktop-rebind';
  if (initialState === 'unknown') {
    h.hooks.send = () => { throw Object.assign(new Error('synthetic lost response'), { uncertain: true }); };
    await assert.rejects(session.send(CANARY, requestId), { code: 'CONTROL_OUTCOME_UNKNOWN' });
  } else await session.send(CANARY, requestId);
  const before = (await h.manager.operationStore.read(TARGET)).value;
  assert.equal(before.pending.state, initialState);
  assert.equal(h.calls.send.length, 1);
  delete h.hooks.send;

  const nextPipe = '\\\\.\\pipe\\codex-app-tools-77777777-7777-4777-8777-777777777777';
  const nextConfig = { ...h.config, pipePath: nextPipe, binding: { ...h.config.binding,
    pid: h.config.binding.pid + 1, createdAt: '134374099725817462', appToolsPipePath: nextPipe } };
  const nextIdentity = { pid: nextConfig.binding.pid, exe: nextConfig.binding.executable, createdAt: nextConfig.binding.createdAt };
  h.hooks.native = request => {
    assert.equal(request.operation, 'identifyRead');
    assert.deepEqual(request.binding, nextConfig.binding);
    return { ok: true, acknowledged: false, uncertain: false, code: 'CODEX_IDENTITY_VERIFIED', coordinationAvailable: true, identity: nextIdentity };
  };
  let current = h.manager;
  const reconnect = new CodexReconnectManager({ projectRoot: h.projectRoot, minimumRefreshMs: 0,
    lifecycleManager: { connectionIdentity: async () => ({ source: { executable: nextIdentity.exe, pythonPath: nextConfig.pythonPath }, identity: nextIdentity }) },
    getManager: () => current, setManager: value => { current = value; },
    discover: async identity => { assert.deepEqual(identity, nextIdentity); return { identity, pipePaths: [nextPipe] }; },
    bind: async (options, dependencies) => {
      assert.equal(options.pid, nextIdentity.pid); assert.equal(options.expectedCreatedAt, nextIdentity.createdAt);
      assert.equal(dependencies.env.CODEX_THREAD_ID, h.config.callerThreadId);
      return { ok: true, written: true, inputSent: false, stopRequested: false };
    }, loadConfig: async () => nextConfig, createManager: ({ config }) => h.makeManager(config) });
  t.after(() => reconnect.close());
  await reconnect.refresh();
  assert.equal(reconnect.info().state, 'ready');
  assert.notEqual(current.bindingId, h.manager.bindingId);
  assert.equal(current.config.callerThreadId, h.manager.config.callerThreadId);

  const migrated = (await current.operationStore.read(TARGET)).value;
  assert.equal(migrated.bindingId, current.bindingId);
  assert.equal(migrated.unknown, true);
  assert.equal(migrated.pending.state, 'unknown');
  assert.equal(migrated.pending.code, 'DESKTOP_BINDING_CHANGED');
  for (const key of ['requestId', 'action', 'textHash', 'extraHash', 'bindingHash', 'baselineSeq', 'expectedTurnId', 'since']) {
    assert.equal(migrated.pending[key], before.pending[key]);
  }
  const restored = current.get('codex-' + TARGET);
  assert.ok(restored);
  assert.equal(restored.info().control.state, 'unknown');
  assert.equal(restored.info().capabilities.read, true);
  assert.equal(restored.info().capabilities.write, false);
  assert.equal(restored.info().capabilities.stop, false);
  await assert.rejects(restored.send(CANARY, requestId), { code: 'REQUEST_ID_CONFLICT' });
  await assert.rejects(restored.send('new request remains blocked', 'new-after-rebind'), { code: 'CONTROL_RECONNECT_REQUIRED' });
  await assert.rejects(restored.stop({ requestId: 'stop-after-rebind' }), { code: 'CONTROL_RECONNECT_REQUIRED' });

  await current.close();
  current = h.makeManager(nextConfig);
  await current.initialize();
  assert.equal(current.get('codex-' + TARGET).info().control.state, 'unknown');
  assert.deepEqual((await current.operationStore.read(TARGET)).value.pending, migrated.pending);
  assert.equal(h.calls.send.length, 1);
  assert.equal(h.calls.native.filter(request => request.operation === 'stop').length, 0);
  assert.equal(h.calls.create.length, 0);
});

for (const rebound of [false, true]) test((rebound ? 'desktop rebinding' : 'service restart') + ' isolates a failed saved selection and preserves its pending request for later recovery', async t => {
  const h = await setup(t);
  h.entries.set(CREATED, { ...h.entries.get(TARGET), id: CREATED, title: 'Healthy saved conversation' });
  await h.writeThread(CREATED, [lifecycle('task_complete')]);
  const failedSession = await selected(h);
  await h.manager.select(CREATED);
  const requestId = 'pending-before-unreadable-selection';
  await failedSession.send(CANARY, requestId);
  const before = (await h.manager.operationStore.read(TARGET)).value;
  assert.equal(before.pending.state, 'pending'); assert.equal(before.unknown, false);
  assert.equal(h.calls.send.length, 1);
  const originalEntry = h.entries.get(TARGET);
  h.entries.delete(TARGET);
  let missingReads = 0;
  h.client.readThread = async ({ threadId }) => {
    if (threadId === TARGET) { missingReads++; throw Object.assign(new Error('synthetic deleted or unavailable selection'), { code: 'THREAD_NOT_FOUND' }); }
    return { thread: h.entries.get(threadId) };
  };
  let current = h.manager, installed = 0, reconnect;
  if (rebound) {
    const nextPipe = '\\\\.\\pipe\\codex-app-tools-88888888-8888-4888-8888-888888888888';
    const nextConfig = { ...h.config, pipePath: nextPipe, binding: { ...h.config.binding,
      pid: h.config.binding.pid + 1, createdAt: '134374099725817462', appToolsPipePath: nextPipe } };
    const identity = { pid: nextConfig.binding.pid, exe: nextConfig.binding.executable, createdAt: nextConfig.binding.createdAt };
    h.hooks.native = request => {
      assert.equal(request.operation, 'identifyRead'); assert.deepEqual(request.binding, nextConfig.binding);
      return { ok: true, acknowledged: false, uncertain: false, code: 'CODEX_IDENTITY_VERIFIED', coordinationAvailable: true, identity };
    };
    reconnect = new CodexReconnectManager({ projectRoot: h.projectRoot, minimumRefreshMs: 0,
      lifecycleManager: { connectionIdentity: async () => ({ source: { executable: identity.exe, pythonPath: nextConfig.pythonPath }, identity }) },
      getManager: () => current, setManager: value => { current = value; installed++; },
      discover: async () => ({ identity, pipePaths: [nextPipe] }),
      bind: async () => ({ ok: true, written: true, inputSent: false, stopRequested: false }),
      loadConfig: async () => nextConfig, createManager: ({ config }) => h.makeManager(config) });
    t.after(() => reconnect.close());
    await reconnect.refresh();
    assert.equal(reconnect.info().state, 'ready'); assert.equal(installed, 1);
    const replacement = current;
    await reconnect.refresh(); await reconnect.refresh();
    assert.equal(current, replacement); assert.equal(installed, 1);
  } else {
    await h.manager.close(); current = h.makeManager(); await current.initialize();
  }
  assert.equal(current.closed, false); assert.equal(current.catalogView().available, true);
  assert.equal(current.restoreFailures.get(TARGET), 'THREAD_NOT_FOUND'); assert.equal(missingReads, 1);
  assert.equal(current.get('codex-' + TARGET), undefined);
  assert.equal(current.get('codex-' + CREATED).info().capabilities.write, true);
  assert.deepEqual((await current.operationStore.read(TARGET)).value, before, 'failed restore never rewrites or discards its old pending record');
  assert.equal(h.calls.send.length, 1);

  // The desktop later lists the same conversation again. Its original request
  // must still block input when the user explicitly selects it.
  h.entries.set(TARGET, originalEntry);
  const recovered = await current.select(TARGET);
  const after = (await current.operationStore.read(TARGET)).value;
  assert.equal(after.bindingId, current.bindingId); assert.equal(after.unknown, true);
  assert.equal(after.pending.state, 'unknown');
  assert.equal(after.pending.code, rebound ? 'DESKTOP_BINDING_CHANGED' : 'CONTROL_RESTARTED');
  for (const key of ['requestId', 'action', 'textHash', 'extraHash', 'bindingHash', 'baselineSeq', 'expectedTurnId', 'since']) {
    assert.equal(after.pending[key], before.pending[key]);
  }
  assert.equal(recovered.info().control.state, 'unknown');
  assert.equal(recovered.info().capabilities.read, true); assert.equal(recovered.info().capabilities.write, false);
  await assert.rejects(recovered.send(CANARY, requestId), { code: rebound ? 'REQUEST_ID_CONFLICT' : 'CONTROL_OUTCOME_UNKNOWN' });
  await assert.rejects(recovered.send('new request', 'new-while-old-unresolved'), { code: 'CONTROL_RECONNECT_REQUIRED' });
  await assert.rejects(recovered.stop({ requestId: 'stop-while-old-unresolved' }), { code: 'CONTROL_RECONNECT_REQUIRED' });
  assert.equal(h.calls.send.length, 1); assert.equal(h.calls.create.length, 0);
  assert.equal(h.calls.native.filter(request => request.operation === 'stop').length, 0);
});

test('identity mismatch and shutdown during verification never send', async t => {
  const h = await setup(t); const { session } = await controlled(h);
  h.hooks.native = request => request.operation === 'identify' ? { ok: true, code: 'CODEX_IDENTITY_VERIFIED', identity: { pid: 9999, exe: h.config.binding.executable, createdAt: h.config.binding.createdAt } } : undefined;
  await assert.rejects(session.send('identity', 'identity-send')); assert.equal(h.calls.send.length, 0);
  delete h.hooks.native;
  const entered = deferred(); const release = deferred();
  h.hooks.native = async () => { entered.resolve(); await release.promise; };
  const sending = session.send('closing', 'closing-send');
  await entered.promise; const closing = h.manager.close(); release.resolve();
  await assert.rejects(sending, { code: 'CONTROL_CLOSED' }); await closing;
  assert.equal(h.calls.send.length, 0);
});

test('direct control has no authorization or expiry fields and selected targets restore after restart', async t => {
  const h = await setup(t, { state: 'busy' }); const { session } = await controlled(h);
  h.advance(365 * 24 * 60 * 60 * 1000); await session.pump();
  const info = session.info();
  assert.equal(info.control.mode, 'direct'); assert.equal(info.control.state, 'ready');
  assert.equal(info.capabilities.stop, true);
  for (const field of ['expiresAt', 'persistent', 'authorizationId', 'authorizationRevision', 'controlToken']) assert.equal(field in info.control, false);
  for (const field of ['connect', 'renew', 'disconnect']) assert.equal(info.capabilities[field], false);
  assert.equal(typeof session.connect, 'undefined'); assert.equal(typeof session.renew, 'undefined'); assert.equal(typeof session.disconnect, 'undefined');
  await h.manager.close(); const restart = h.makeManager(); await restart.initialize();
  const restored = restart.get('codex-' + TARGET); assert(restored);
  assert.equal(restored.info().control.state, 'ready'); assert.equal(restored.info().capabilities.stop, true);
  assert.equal(h.calls.send.length, 0); assert.equal(h.calls.native.filter(request => request.operation === 'stop').length, 0);
});

test('elapsed time during identity verification does not block direct control', async t => {
  const h = await setup(t); const { session } = await controlled(h);
  h.hooks.native = () => { h.advance(31 * 24 * 60 * 60 * 1000); };
  const result = await session.send('synthetic after long absence', 'long-lived-control');
  assert.equal(result.control.lastAction.state, 'queued');
  assert.equal(result.control.mode, 'direct');
  assert.equal(h.calls.send.length, 1);
});

test('create uses an explicit local saved project and deduplicates repeated requests', async t => {
  const h = await setup(t); await h.manager.initialize();
  const [first, second] = await Promise.all([
    h.manager.create({ requestId: 'create-once', prompt: '合成新建', title: '新建标题', projectId: 'local-project' }),
    h.manager.create({ requestId: 'create-once', prompt: '合成新建', title: '新建标题', projectId: 'local-project' }),
  ]);
  assert.equal(first.threadId, CREATED); assert.equal(second.deduplicated, true); assert.equal(h.calls.create.length, 1);
  assert.equal(h.calls.create[0].expectedPermission, 'full-access'); assert.equal(h.calls.create[0].prompt, '合成新建');
  assert.deepEqual(h.calls.create[0].project, { id: 'local-project', name: '本地合成项目', path: h.work });
  assert.equal(first.session.info().sourceStatus, 'ready'); assert.equal(first.session.info().control.permission.mode, 'full-access');
  assert.equal(first.session.info().control.permission.approvalPolicy, 'never');
  assert.deepEqual(h.calls.rename, [{ threadId: CREATED, title: '新建标题' }]); assert.equal(h.calls.delegatedCreate.length, 0);
  await assert.rejects(h.manager.create({ requestId: 'create-other', prompt: 'x', projectId: 'remote-project' }), { code: 'INVALID_PROJECT' });
  await assert.rejects(h.manager.create({ requestId: 'create-once', prompt: 'different' }), { code: 'REQUEST_ID_CONFLICT' });
});

test('new creation waits for its own first prompt and actual permissions instead of declaring unknown metadata successful', async t => {
  const h = await setup(t); await h.manager.initialize();
  let pending;
  h.hooks.create = request => { pending = request; return h.uiResult(request); };
  h.hooks.creationWait = async () => { if (pending) { await h.createdEvidence(pending); pending = null; } };
  const created = await h.manager.create({ requestId: 'create-pending', prompt: 'synthetic' });
  assert.equal(created.session.info().control.permission.mode, 'full-access');
  assert.equal(created.session.info().executionStatus, 'busy');
});

test('a concurrent directory refresh cannot make a newly created thread look preexisting', async t => {
  const h = await setup(t); await h.manager.initialize();
  h.hooks.create = async request => {
    await h.createdEvidence(request);
    await h.manager.catalog();
    return h.uiResult(request);
  };
  const result = await h.manager.create({ requestId: 'create-directory-race', prompt: 'synthetic' });
  assert.equal(result.threadId, CREATED);
  assert.equal(h.calls.create.length, 1);
});

test('unconfirmed desktop permission prevents creation and actual downgrade never reports Full Access success', async t => {
  const h = await setup(t); await h.manager.initialize();
  h.hooks.creationPermission = { available: false, mode: 'unknown', verified: false, source: 'codex-desktop-selection' };
  await assert.rejects(h.manager.create({ requestId: 'permission-unknown', prompt: 'synthetic' }), { code: 'CODEX_CREATE_UNAVAILABLE' });
  assert.equal(h.calls.create.length, 0);
  delete h.hooks.creationPermission;
  h.hooks.create = async request => { await h.createdEvidence(request, { mode: 'default' }); return h.uiResult(request); };
  await assert.rejects(h.manager.create({ requestId: 'permission-downgraded', prompt: 'synthetic' }), { code: 'CONTROL_OUTCOME_UNKNOWN' });
  assert.equal(h.calls.create.length, 1); assert.equal(h.calls.delegatedCreate.length, 0);
  await assert.rejects(h.manager.create({ requestId: 'permission-downgraded', prompt: 'synthetic' }), { code: 'CONTROL_OUTCOME_UNKNOWN' });
  assert.equal(h.calls.create.length, 1);
});

test('ambiguous newly created prompt matches cannot select an arbitrary conversation', async t => {
  const h = await setup(t); await h.manager.initialize();
  h.hooks.create = async request => {
    await h.createdEvidence(request); await h.createdEvidence(request, { targetId: NEXT_TURN }); return h.uiResult(request);
  };
  await assert.rejects(h.manager.create({ requestId: 'ambiguous-create', prompt: 'same text' }), { code: 'CONTROL_OUTCOME_UNKNOWN' });
  assert.equal(h.manager.requests.get('ambiguous-create').code, 'CREATED_THREAD_IDENTITY_INVALID');
  assert.equal(h.calls.create.length, 1); assert.equal(h.calls.send.length, 0);
});

test('an original composer draft or unconfirmed permission stops before Send and never falls back to delegated creation', async t => {
  const h = await setup(t); await h.manager.initialize();
  h.hooks.create = () => ({ ok: false, code: 'CREATE_EXISTING_DRAFT', submitted: false, uncertain: false });
  const input = { requestId: 'native-draft', prompt: 'keep phone draft' };
  await assert.rejects(h.manager.create(input), error => error.code === 'CREATE_EXISTING_DRAFT' && !error.uncertain);
  await assert.rejects(h.manager.create(input), { code: 'REQUEST_CANCELLED' });
  assert.equal(h.calls.create.length, 1); assert.equal(h.calls.delegatedCreate.length, 0); assert.equal(h.calls.send.length, 0);
});

test('unknown creation remains blocked after service restart without a second app call', async t => {
  const h = await setup(t); await h.manager.initialize();
  h.hooks.create = () => { throw Object.assign(new Error(CANARY), { uncertain: true }); };
  await assert.rejects(h.manager.create({ requestId: 'create-unknown', prompt: CANARY }), { code: 'CONTROL_OUTCOME_UNKNOWN' });
  await h.manager.close(); const restart = h.makeManager(); await restart.initialize();
  await assert.rejects(restart.create({ requestId: 'create-unknown', prompt: CANARY }), { code: 'CONTROL_OUTCOME_UNKNOWN' });
  assert.equal(h.calls.create.length, 1);
});

test('transcript replacement closes reads and control without following a new file', async t => {
  const h = await setup(t); const { session } = await controlled(h);
  const replacement = h.file(TARGET) + '.replacement';
  await fs.writeFile(replacement, jsonl({ type: 'session_meta', payload: { id: TARGET, cwd: h.work } }));
  await fs.rename(replacement, h.file(TARGET)); await session.pump();
  assert.equal(session.info().errorCode, 'READ_SOURCE_REPLACED');
  assert.equal(session.info().capabilities.read, false); assert.equal(session.info().capabilities.write, false);
});

test('control drains a bounded initial history chunk before trusting execution state', async t => {
  const h = await setup(t);
  const padding = { type: 'synthetic_ignored', payload: { text: 'x'.repeat(60000) } };
  await h.writeThread(TARGET, [...Array.from({ length: 20 }, () => padding), lifecycle('task_complete')]);
  const session = await selected(h);
  assert.equal(session.caughtUp, false);
  assert.equal(session.info().capabilities.write, false);
  assert.equal(session.info().executionStatus, 'unknown');
  await session.pump({ drain: true });
  assert.equal(session.caughtUp, true);
  assert.equal(session.info().capabilities.write, true);
  assert.equal(h.calls.send.length, 0);
});

test('hard-linked matching logs are rejected without reading their body', async t => {
  const h = await setup(t);
  const outside = path.join(h.directory, 'outside.jsonl');
  await fs.rename(h.file(TARGET), outside);
  await fs.link(outside, h.file(TARGET));
  const session = await selected(h);
  assert.equal(session.info().errorCode, 'TRANSCRIPT_LINK_FORBIDDEN');
  assert.equal(session.history.length, 0);
});

test('directory junctions are not traversed while looking for a missing UUID', async t => {
  const h = await setup(t, { withFile: false });
  const outside = path.join(h.directory, 'outside-directory'); await fs.mkdir(outside);
  await fs.writeFile(path.join(outside, TARGET + '.jsonl'), jsonl({ type: 'session_meta', payload: { id: TARGET, cwd: h.work } }) + jsonl(user(CANARY)));
  await fs.symlink(outside, path.join(h.transcriptRoot, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  const session = await selected(h);
  assert.equal(session.info().sourceStatus, 'pending');
  assert.equal(session.history.length, 0);
  assert.equal(h.calls.send.length, 0);
});

test('receipt junction substitution is rejected before app input', async t => {
  const h = await setup(t); const { session } = await controlled(h);
  const outside = path.join(h.directory, 'outside-receipts'); await fs.mkdir(outside);
  await fs.mkdir(path.join(h.projectRoot, '.aimix-local'), { recursive: true });
  await fs.symlink(outside, path.join(h.projectRoot, '.aimix-local', 'codex-receipts'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(session.send('synthetic', 'linked-receipt'), { code: 'RECEIPT_PATH_UNSAFE' });
  assert.equal(h.calls.send.length, 0);
  assert.deepEqual(await fs.readdir(outside), []);
});

test('a browser-only unknown request is durably cancelled and late send or stop cannot execute after restart', async t => {
  const h = await setup(t); const { session } = await controlled(h);
  assert.equal(session.info().capabilities.acknowledge, true);
  const beforeNative = h.calls.native.filter(request => request.operation === 'stop').length;
  const acknowledgement = await session.acknowledge({ requestId: 'not-delivered-to-server' });
  assert.equal(acknowledgement.action, 'acknowledge'); assert.equal(acknowledgement.acknowledged, true);
  assert.equal(acknowledgement.control.state, 'ready'); assert.equal(h.calls.send.length, 0);
  await assert.rejects(session.send('late delivery', 'not-delivered-to-server'), { code: 'REQUEST_CANCELLED' });
  await assert.rejects(session.stop({ requestId: 'not-delivered-to-server' }), { code: 'REQUEST_CANCELLED' });
  await h.manager.close(); const restart = h.makeManager(); await restart.initialize();
  const restored = restart.get('codex-' + TARGET); assert(restored);
  assert.equal(restored.info().control.state, 'ready');
  await assert.rejects(restored.send('late again', 'not-delivered-to-server'), { code: 'REQUEST_CANCELLED' });
  assert.equal(h.calls.send.length, 0);
  assert.equal(h.calls.native.filter(request => request.operation === 'stop').length, beforeNative);
  const files = await fs.readdir(path.join(h.projectRoot, '.aimix-local', 'codex-receipts'));
  const tombstone = JSON.parse(await fs.readFile(path.join(h.projectRoot, '.aimix-local', 'codex-receipts', files.find(name => name.endsWith('.cancelled.json'))), 'utf8'));
  assert.equal(tombstone.state, 'cancelled'); assert.equal(tombstone.targetThreadId, TARGET);
  assert.equal('text' in tombstone, false); assert.equal('prompt' in tombstone, false);
});

test('acknowledgement cannot clear a different or still-pending server request', async t => {
  const h = await setup(t); const { session } = await controlled(h);
  await session.send('waiting for confirmation', 'still-pending');
  await assert.rejects(session.acknowledge({ requestId: 'other-id' }), { code: 'ACKNOWLEDGE_REQUEST_MISMATCH' });
  await assert.rejects(session.acknowledge({ requestId: 'still-pending' }), { code: 'REQUEST_STILL_PENDING' });
  assert.equal(session.info().control.state, 'pending'); assert.equal(h.calls.send.length, 1);
  await h.append(TARGET, user('waiting for confirmation')); await session.pump();
  const acknowledged = await session.acknowledge({ requestId: 'still-pending' });
  assert.equal(acknowledged.acknowledged, true);
  assert.equal(acknowledged.control.lastAction.action, 'send');
  assert.equal(acknowledged.control.lastAction.code, 'DESKTOP_MESSAGE_CONFIRMED');
  assert.equal(h.calls.send.length, 1);
});

test('an exited desktop keeps the readable record but reports itself closed and stops probing the vanished process', async t => {
  const h = await setup(t), session = await selected(h);
  assert.equal(session.info().control.available, true); assert.equal(session.info().desktop, undefined);
  const states = []; session.on('state', value => states.push(value));
  h.manager.markDesktopStopped();
  const info = session.info();
  assert.deepEqual(info.desktop, { running: false }); assert.equal(info.capabilities.read, true);
  assert.equal(info.capabilities.write, false); assert.equal(info.capabilities.stop, false);
  assert.equal(info.control.available, false); assert.equal(info.control.state, 'error');
  assert.ok(states.length >= 1, 'open streams learn the closed desktop immediately');
  const nativeCalls = h.calls.native.length, lists = h.calls.list;
  const catalog = await h.manager.catalog();
  assert.equal(catalog.available, false); assert.equal(catalog.desktopRunning, false); assert.equal(catalog.canCreate, false);
  assert.equal(h.calls.native.length, nativeCalls); assert.equal(h.calls.list, lists);
  await assert.rejects(h.manager.select(TARGET), { code: 'CODEX_DESKTOP_UNAVAILABLE' });
  h.manager.markDesktopStopped(); assert.equal(h.calls.native.length, nativeCalls);
  assert.equal(h.calls.send.length, 0);
});

// --- 0.18.7: operations confirm the selected thread directly; fresher log reads

test('send and stop on a selected thread read that thread once instead of the whole directory', async t => {
  const h = await setup(t, { state: 'busy' }), { session } = await controlled(h); clearInterval(session.timer);
  let metadataReads = 0;
  h.client.readThread = async request => {
    metadataReads++; assert.deepEqual([request.threadId, request.hostId], [TARGET, 'local']);
    return { thread: h.entries.get(TARGET) };
  };
  const lists = h.calls.list; let native = h.calls.native.length;
  const stopped = await session.stop({ requestId: 'direct-prepare-stop' });
  assert.equal(stopped.control.lastAction.code, 'TURN_INTERRUPT_CONFIRMED');
  assert.equal(metadataReads, 1); assert.equal(h.calls.list, lists, 'no directory, project or permission read');
  assert.deepEqual(h.calls.native.slice(native).map(call => call.operation), ['probe', 'stop'], 'the thread owner is still verified before the stop');
  await h.append(TARGET, lifecycle('task_complete')); await session.pump(); native = h.calls.native.length;
  const sent = await session.send('synthetic follow-up', 'direct-prepare-send');
  assert.equal(sent.control.lastAction.state, 'queued'); assert.equal(h.calls.send.length, 1);
  assert.equal(metadataReads, 2); assert.equal(h.calls.list, lists);
  assert.deepEqual(h.calls.native.slice(native).map(call => call.operation), ['identify'], 'the desktop identity is still verified before the send');
});

test('the direct thread read still refuses a moved, foreign, mismatched or malformed thread and a changed or stopped desktop before any input', async t => {
  for (const scenario of ['moved', 'foreign-host', 'wrong-thread', 'relative-directory', 'desktop-identity', 'desktop-stopped']) {
    const h = await setup(t), { session } = await controlled(h); clearInterval(session.timer);
    const lists = h.calls.list;
    h.client.readThread = async () => ({ thread: { ...h.entries.get(TARGET), ...(scenario === 'moved' ? { cwd: path.join(h.directory, 'elsewhere') } :
      scenario === 'foreign-host' ? { hostId: 'remote' } : scenario === 'wrong-thread' ? { id: CALLER } :
        scenario === 'relative-directory' ? { cwd: 'relative/path' } : {}) } });
    if (scenario === 'desktop-identity') {
      h.hooks.native = request => request.operation === 'identify' ? { ok: true, uncertain: false,
        identity: { pid: h.config.binding.pid + 1, exe: h.config.binding.executable, createdAt: h.config.binding.createdAt } } : undefined;
    }
    if (scenario === 'desktop-stopped') h.manager.markDesktopStopped();
    await assert.rejects(session.send('must not be sent', 'refused-' + scenario), { code: scenario === 'relative-directory' ? 'PROTECTED_CODEX_PATH' :
      scenario === 'desktop-identity' ? 'CODEX_IDENTITY_CHANGED' : scenario === 'desktop-stopped' ? 'CODEX_DESKTOP_UNAVAILABLE' : 'CODEX_THREAD_IDENTITY_CHANGED' }, scenario);
    assert.equal(h.calls.send.length, 0, scenario); assert.equal(h.calls.list, lists, scenario);
  }
});

test('an unanswered thread read falls back to the full directory, which also records an unavailable desktop', async t => {
  const h = await setup(t), { session } = await controlled(h); clearInterval(session.timer);
  h.client.readThread = async () => { throw Object.assign(new Error('synthetic pipe failure'), { code: 'TOOL_FAILED' }); };
  const lists = h.calls.list;
  const sent = await session.send('directory still vouches', 'fallback-directory-send');
  assert.equal(sent.control.lastAction.state, 'queued'); assert.equal(h.calls.list, lists + 1); assert.equal(h.calls.send.length, 1);
  await h.append(TARGET, user('directory still vouches', NEXT_TURN)); await session.pump();
  assert.equal(session.info().control.lastAction.state, 'confirmed');
  h.hooks.list = () => { throw Object.assign(new Error('synthetic pipe failure'), { code: 'TOOL_FAILED' }); };
  await assert.rejects(session.send('nothing answers', 'fallback-unavailable-send'), { code: 'CODEX_THREAD_IDENTITY_CHANGED' });
  assert.equal(h.manager.available, false); assert.equal(h.calls.send.length, 1);
});

test('a new Codex log row reaches a selected session well before the 700 ms fallback tick', async t => {
  const h = await setup(t), session = await selected(h);
  await new Promise(resolve => setTimeout(resolve, 150));
  const arrived = new Promise(resolve => session.once('transcript', resolve)), started = performance.now();
  await h.append(TARGET, user('fresh synthetic row', NEXT_TURN));
  const event = await Promise.race([arrived, new Promise(resolve => setTimeout(() => resolve(null), 3000))]);
  const elapsed = performance.now() - started;
  assert.equal(event?.text, 'fresh synthetic row');
  assert.ok(elapsed < 400, 'delivered after ' + Math.round(elapsed) + ' ms');
});

test('a selected Codex thread with a multi-megabyte log is read on without one tick per megabyte', async t => {
  const h = await setup(t, { withFile: false });
  const filler = 'y'.repeat(3000), rows = Array.from({ length: 1100 }, (_, index) => user(index + ' ' + filler));
  await h.writeThread(TARGET, [...rows, lifecycle('task_complete')]);
  assert.ok((await fs.stat(h.file(TARGET))).size > 3 * 1024 * 1024);
  const session = await selected(h);
  assert.equal(session.caughtUp, false, 'selection reads only the first chunk');
  await new Promise(resolve => setTimeout(resolve, 1250)); // one fallback tick; the old cycle needs three
  assert.equal(session.caughtUp, true);
  assert.equal(session.history.filter(event => event.type === 'message' && event.role === 'user').length, rows.length);
  assert.equal(session.info().capabilities.write, true);
});

// Current desktop builds continue an edited or long thread in
// rollout-<time>-<thread>_<segment>.jsonl, joined at the declared history_base.
const SEGMENT = '01a1ec7f-0000-7000-8000-000000000203';
const ordered = (ordinal, row) => JSON.stringify({ timestamp: row.timestamp || '2026-10-26T10:00:00Z', ordinal, ...row }) + '\n';
const assistantRow = text => ({ type: 'response_item', timestamp: '2026-10-26T10:00:03Z', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] } });
async function writeSegmented(h, { superseded = '原来的问题' } = {}) {
  const kept = ordered(0, { type: 'session_meta', payload: { id: TARGET, cwd: h.work } }) + ordered(1, lifecycle('task_started')) +
    ordered(2, user('第一问')) + ordered(3, assistantRow('第一答')) + ordered(4, lifecycle('task_complete'));
  await fs.writeFile(h.file(TARGET), kept + ordered(5, lifecycle('task_started', NEXT_TURN)) + ordered(6, user(superseded, NEXT_TURN)) +
    ordered(7, lifecycle('turn_aborted', NEXT_TURN)));
  const continuation = path.join(h.transcriptRoot, 'rollout-2026-10-27-' + TARGET + '_' + SEGMENT + '.jsonl');
  const header = ordered(5, { type: 'session_meta', timestamp: '2026-10-27T10:00:00Z', payload: { id: TARGET, cwd: h.work, timestamp: '2026-10-27T10:00:00Z',
    history_base: { thread_id: TARGET, end_ordinal_exclusive: 5, end_byte_offset: Buffer.byteLength(kept) } } });
  return { continuation, header, kept };
}
const shown = session => session.readEvents().events.filter(event => event.type === 'message').map(event => event.role + ':' + event.text);

test('first and previously selected threads use the retained continuation to verify a workspace move', async t => {
  for (const firstSelection of [true, false]) {
    const h = await setup(t), next = path.join(h.directory, 'moved');
    const { continuation, header } = await writeSegmented(h);
    if (firstSelection) await h.manager.initialize();
    else await selected(h);
    await workspaceMove(h, next, { appendContext: false });
    await fs.writeFile(continuation, header + ordered(6, { type: 'turn_context', payload: { cwd: next } }) +
      ordered(7, assistantRow('reply from the continued history')) + ordered(8, lifecycle('task_complete')));
    const session = await h.manager.select(TARGET);
    assert.equal(session.info().capabilities.read, true);
    assert.equal(session.info().capabilities.write, true);
    assert.ok(shown(session).includes('assistant:reply from the continued history'));
    assert.ok(!shown(session).includes('user:原来的问题'));
    assert.equal(h.calls.send.length, 0);
  }
});

test('segment discovery returns the first file and its continuations, never a continuation on its own', async t => {
  const { findTranscriptSegments } = require('../bridge/codex-desktop-manager.cjs');
  const h = await setup(t);
  const { continuation, header } = await writeSegmented(h);
  await fs.writeFile(continuation, header);
  await fs.writeFile(path.join(h.transcriptRoot, 'rollout-2026-10-27-' + CREATED + '_' + SEGMENT + '.jsonl'), header);
  assert.deepEqual(await findTranscriptSegments(h.transcriptRoot, TARGET), { file: h.file(TARGET), continuations: [continuation] });
  assert.deepEqual(await findTranscriptSegments(h.transcriptRoot, CREATED), { file: null, continuations: [] });
});

test('a selected thread that continued in a new segment shows the whole conversation', async t => {
  const h = await setup(t);
  const { continuation, header } = await writeSegmented(h);
  await fs.writeFile(continuation, header + ordered(6, lifecycle('task_started', NEXT_TURN)) + ordered(7, user('编辑后的问题', NEXT_TURN)) +
    ordered(8, assistantRow('新的回答')) + ordered(9, lifecycle('task_complete', NEXT_TURN)));
  const session = await selected(h);
  assert.deepEqual(shown(session), ['user:第一问', 'assistant:第一答', 'user:编辑后的问题', 'assistant:新的回答']);
  assert.equal(session.info().errorCode, null);
  assert.equal(session.info().executionStatus, 'idle');
  assert.equal(session.info().capabilities.write, true);
  await fs.appendFile(continuation, ordered(10, user('继续', TURN)) + ordered(11, assistantRow('继续的回答')));
  await session.pump();
  assert.deepEqual(shown(session).slice(-2), ['user:继续', 'assistant:继续的回答']);
});

test('an edit that starts a continuation after the old tail was shown rebases instead of stopping', async t => {
  const h = await setup(t);
  const { continuation, header } = await writeSegmented(h, { superseded: CANARY });
  const session = await selected(h);
  assert.deepEqual(shown(session).slice(-1), ['user:' + CANARY]);
  const resets = []; session.on('reset', value => resets.push(value));
  await fs.writeFile(continuation, header + ordered(6, user('编辑后的问题', NEXT_TURN)) + ordered(7, assistantRow('新的回答')));
  await session.pump();
  // Discovery is throttled; the next scan picks the new segment up.
  assert.equal(resets.length, 0);
  h.advance(2000); await session.pump();
  assert.deepEqual(resets, [{ code: 'TRANSCRIPT_REBASED', threadId: TARGET }]);
  assert.equal(session.info().errorCode, null);
  assert.deepEqual(shown(session), ['user:第一问', 'assistant:第一答', 'user:编辑后的问题', 'assistant:新的回答']);
});

test('a rebase never lets a replayed older message confirm a queued send', async t => {
  const h = await setup(t);
  const { continuation, header } = await writeSegmented(h, { superseded: '旧问题' });
  const session = await selected(h);
  const sent = await session.send('第一问', 'send-before-rebase');
  assert.equal(sent.control.lastAction.state, 'queued');
  await fs.writeFile(continuation, header + ordered(6, user('编辑后的问题', NEXT_TURN)));
  h.advance(2000); await session.pump();
  assert.equal(session.info().control.lastAction.state, 'unknown');
  assert.equal(session.info().control.lastAction.code, 'TRANSCRIPT_REBASED');
  assert.equal(session.info().errorCode, null);
});
