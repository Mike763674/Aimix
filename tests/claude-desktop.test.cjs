'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const desktop = require('../bridge/claude-desktop.cjs');
const { createBridgeServer } = require('../bridge/server.cjs');
const { ReplyNotifications, notificationSource } = require('../bridge/reply-notifications.cjs');
const { routeFor } = require('../gateway/server.cjs');

const temporaryRoot = path.join(__dirname, '.tmp');
const labRoot = path.resolve(__dirname, '..', '.aimix-lab');
const python = (process.env.AIMIX_TEST_PYTHON || require('node:path').join(require('node:os').homedir(), 'miniconda3', 'python.exe'));
const SWITCHES = ['--proxy-server=http://127.0.0.1:7890', '--disable-quic', '--force-webrtc-ip-handling-policy=disable_non_proxied_udp'];
const SESSION = '3e3e3e3e-0000-4000-8000-000000000001';
const STARTED = Date.parse('2026-10-31T04:02:47.227Z');
const APPS = 'C:\\Program Files\\WindowsApps';
const MAIN_EXE = APPS + '\\Claude_3.6556.2.0_x64__pzs8sxrjxfjjc\\app\\claude.exe';
const filetime = ms => String((BigInt(ms) + 11644473600000n) * 10000n);

async function removeInside(root, directory) {
  const resolved = await fs.realpath(directory), base = await fs.realpath(root);
  const relative = path.relative(base, resolved);
  assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative));
  await fs.rm(resolved, { recursive: true, force: true });
}

async function fixture(t) {
  await fs.mkdir(temporaryRoot, { recursive: true });
  const root = await fs.mkdtemp(path.join(temporaryRoot, 'claude-desktop-'));
  t.after(() => removeInside(temporaryRoot, root));
  const network = path.join(root, 'ClaudeNetwork'), data = path.join(root, 'Claude-Data', 'claude_pzs8sxrjxfjjc');
  const configDir = path.join(root, '.claude'), cwd = path.join(root, 'Desktop', 'sample-project-v1.0');
  for (const directory of [network, path.join(data, 'claude-code'), path.join(configDir, 'sessions'), path.join(configDir, 'projects', desktop.projectKey(cwd)), cwd]) {
    await fs.mkdir(directory, { recursive: true });
  }
  const launchRecord = path.join(network, 'last-desktop-launch.json');
  const record = { startedAtUtc: new Date(STARTED).toISOString(), processId: 30780, launchedProcessId: 30780, handoffObserved: false,
    packageVersion: '3.6556.2.0', arguments: SWITCHES, networkCheckPassed: true, egressPolicyChecked: true };
  await fs.writeFile(launchRecord, JSON.stringify(record, null, 2));
  const config = await desktop.validateDesktopConfig({ version: 1, enabled: true, pythonPath: python, launchRecord, packageFamily: 'Claude_pzs8sxrjxfjjc',
    dataRoot: data, configDir, networkSwitches: SWITCHES });
  const child = { pid: 25660, exe: path.join(data, 'claude-code', '2.1.308', 'c17a819afb40', 'claude.exe'), createdAt: filetime(STARTED + 20000) };
  const sessionFile = path.join(configDir, 'projects', desktop.projectKey(cwd), SESSION + '.jsonl');
  const registry = { pid: 25660, sessionId: SESSION, cwd, startedAt: STARTED + 21000, procStart: child.createdAt, version: '2.1.308', peerProtocol: 1,
    kind: 'interactive', entrypoint: 'claude-desktop', name: '项目接手与修复发布', nameSource: 'user', status: 'busy', messagingSocketPath: '\\\\.\\pipe\\PRIVATE' };
  const writeRegistry = value => fs.writeFile(path.join(configDir, 'sessions', '25660.json'), JSON.stringify(value));
  const writeTranscript = (rows, file = sessionFile) => fs.writeFile(file, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
  return { root, network, data, configDir, cwd, record, launchRecord, config, child, sessionFile, registry, writeRegistry, writeTranscript };
}

const inspected = (env, patch = {}) => ({ ok: true, code: 'DESKTOP_INSPECTED',
  main: { pid: 30780, exe: MAIN_EXE, createdAt: filetime(STARTED - 3000), arguments: [...SWITCHES] }, otherMains: [], children: [env.child], ...patch });
const userRow = text => ({ type: 'user', sessionId: SESSION, timestamp: '2026-10-31T04:03:10.000Z', message: { role: 'user', content: text } });
const replyRow = text => ({ type: 'assistant', sessionId: SESSION, timestamp: '2026-10-31T04:03:20.000Z', message: { id: 'reply-1', role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text }] } });

test('client configuration requires one dedicated proxy switch and fixed helper files', async t => {
  const env = await fixture(t);
  assert.deepEqual([...env.config.networkSwitches], SWITCHES);
  assert.ok(Object.isFrozen(env.config) && Object.isFrozen(env.config.networkSwitches));
  const valid = { version: 1, enabled: true, pythonPath: python, launchRecord: env.launchRecord, packageFamily: 'Claude_pzs8sxrjxfjjc',
    dataRoot: env.data, configDir: env.configDir, networkSwitches: SWITCHES };
  for (const patch of [{ networkSwitches: ['--disable-quic'] }, { networkSwitches: [...SWITCHES, '--proxy-server=http://127.0.0.1:1'] },
    { networkSwitches: [SWITCHES[0], SWITCHES[0]] }, { packageFamily: 'Other_pzs8sxrjxfjjc' }, { pythonPath: 'C:\\Windows\\System32\\cmd.exe' },
    { launchRecord: path.join(env.network, 'other.json') }, { extra: true }, { version: 2 }]) {
    await assert.rejects(desktop.validateDesktopConfig({ ...valid, ...patch }), { code: 'INVALID_DESKTOP_CONFIG' });
  }
});

test('the launcher record must name a checked launch with exactly the dedicated switches', async t => {
  const env = await fixture(t);
  const record = await desktop.readLaunchRecord(env.config);
  assert.equal(record.pid, 30780); assert.equal(record.startedAt, STARTED); assert.deepEqual([...record.arguments], SWITCHES);
  await fs.writeFile(env.launchRecord, '\ufeff' + JSON.stringify(env.record));
  assert.equal((await desktop.readLaunchRecord(env.config)).pid, 30780, 'a UTF-8 BOM written by PowerShell is accepted');
  for (const patch of [{ arguments: SWITCHES.slice(1) }, { arguments: [...SWITCHES].reverse() }, { networkCheckPassed: false },
    { egressPolicyChecked: undefined }, { processId: 0 }, { packageVersion: 'latest' }, { startedAtUtc: 'never' }]) {
    await fs.writeFile(env.launchRecord, JSON.stringify({ ...env.record, ...patch }));
    await assert.rejects(desktop.readLaunchRecord(env.config), { code: 'DESKTOP_LAUNCH_RECORD_MISMATCH' });
  }
  await fs.rm(env.launchRecord);
  await assert.rejects(desktop.readLaunchRecord(env.config), { code: 'DESKTOP_LAUNCH_RECORD_UNAVAILABLE' });
});

test('only the recorded single instance with identical switches and its own Claude Code children is accepted', async t => {
  const env = await fixture(t);
  const requests = [];
  const verify = result => desktop.verifyDesktopClient(env.config, { programFiles: 'C:\\Program Files', inspect: async request => { requests.push(request); return result; } });
  const verified = await verify(inspected(env));
  assert.equal(verified.main.pid, 30780); assert.deepEqual(verified.children.map(child => child.pid), [25660]);
  assert.deepEqual(requests[0], { operation: 'inspect', mainPid: 30780, mainName: 'claude.exe', mainRoot: APPS, childName: 'claude.exe', childRoot: path.join(env.data, 'claude-code') });
  const main = inspected(env).main;
  await assert.rejects(verify(inspected(env, { main: null })), { code: 'DESKTOP_NOT_RUNNING' });
  for (const patch of [{ exe: MAIN_EXE.replace('3.6556.2.0', '3.6000.1.0') }, { exe: 'C:\\Users\\Synthetic\\Claude\\claude.exe' },
    { createdAt: filetime(STARTED - 3600000) }, { createdAt: filetime(STARTED + 60000) }, { pid: 30781 }]) {
    await assert.rejects(verify(inspected(env, { main: { ...main, ...patch } })), { code: 'DESKTOP_INSTANCE_MISMATCH' });
  }
  for (const args of [SWITCHES.slice(1), [...SWITCHES, '--remote-debugging-port=9222'], [...SWITCHES].reverse(), []]) {
    await assert.rejects(verify(inspected(env, { main: { ...main, arguments: args } })), { code: 'DESKTOP_NETWORK_MISMATCH' });
  }
  await assert.rejects(verify(inspected(env, { otherMains: [{ pid: 4242, exe: MAIN_EXE, createdAt: filetime(STARTED) }] })), { code: 'DESKTOP_MULTIPLE_INSTANCES' });
  const outside = { pid: 26000, exe: 'C:\\Users\\Synthetic\\AppData\\Local\\ClaudeCodeCLI-AccountX\\bin\\claude.exe', createdAt: filetime(STARTED) };
  assert.deepEqual((await verify(inspected(env, { children: [env.child, outside] }))).children.map(child => child.pid), [25660]);
});

test('Code sessions come only from a matching desktop registry, process start and transcript', async t => {
  const env = await fixture(t);
  const verified = { main: { pid: 30780 }, children: [env.child] };
  await env.writeRegistry(env.registry); await env.writeTranscript([userRow('合成桌面会话')]);
  const found = await desktop.discoverDesktopSessions(env.config, verified);
  assert.equal(found.sessions.length, 1); assert.equal(found.pending, 0);
  assert.deepEqual({ ...found.sessions[0] }, { pid: 25660, createdAt: env.child.createdAt, executable: env.child.exe, configDir: env.configDir,
    sessionId: SESSION, sessionFile: env.sessionFile, cwd: env.cwd, name: '项目接手与修复发布', executionStatus: 'busy' });
  assert.ok(!JSON.stringify(found).includes('PRIVATE'), 'the peer messaging socket is never carried');
  for (const patch of [{ entrypoint: 'cli' }, { procStart: filetime(STARTED) }, { pid: 25661 }, { kind: 'background' }, { sessionId: 'not-a-uuid' }]) {
    await env.writeRegistry({ ...env.registry, ...patch });
    const rejected = await desktop.discoverDesktopSessions(env.config, verified);
    assert.equal(rejected.sessions.length, 0); assert.deepEqual(rejected.uncertain.map(child => child.pid), [25660]);
  }
  await env.writeRegistry(env.registry); await fs.rm(env.sessionFile);
  const waiting = await desktop.discoverDesktopSessions(env.config, verified);
  assert.deepEqual([waiting.sessions.length, waiting.pending, waiting.uncertain.length], [0, 1, 0]);
  const moved = path.join(env.configDir, 'projects', 'C--moved-project'); await fs.mkdir(moved);
  await env.writeTranscript([userRow('移动后的日志')], path.join(moved, SESSION + '.jsonl'));
  assert.equal((await desktop.discoverDesktopSessions(env.config, verified)).sessions[0].sessionFile, path.join(moved, SESSION + '.jsonl'));
  await env.writeTranscript([{ ...userRow('另一个会话'), sessionId: '00000000-0000-4000-8000-000000000999' }], path.join(moved, SESSION + '.jsonl'));
  assert.equal((await desktop.discoverDesktopSessions(env.config, verified)).sessions.length, 0, 'a log whose records name another session is rejected');
});

test('the manager keeps uncertain sessions, removes ended ones and drops all when the instance stops verifying', async t => {
  const env = await fixture(t);
  const candidate = { pid: 25660, createdAt: env.child.createdAt, executable: env.child.exe, configDir: env.configDir, sessionId: SESSION,
    sessionFile: env.sessionFile, cwd: env.cwd, name: '项目接手', executionStatus: 'idle' };
  let clock = 0, verifyResult = { main: { pid: 30780 }, children: [env.child] }, discovered = { sessions: [candidate], pending: 0, uncertain: [] };
  const created = [];
  const manager = new desktop.ClaudeDesktopManager({ config: env.config, now: () => clock,
    verify: async () => { if (verifyResult instanceof Error) throw verifyResult; return verifyResult; }, discover: async () => discovered,
    createSession: (value, options) => {
      const session = { value, options, closed: false, updates: 0, selection: { pid: value.pid, createdAt: value.createdAt },
        initialize: async () => {}, close: async () => { session.closed = true; }, update() { session.updates++; }, info: () => ({ id: desktop.desktopProfileId(value) }) };
      created.push(session); return session;
    } });
  await manager.refresh();
  const id = desktop.desktopProfileId(candidate);
  assert.match(id, /^claude-desktop--[a-f0-9]{24}$/); assert.ok(desktop.isClaudeDesktopProfileId(id));
  assert.equal(manager.get(id), created[0]); assert.equal(created[0].options.pythonPath, python); assert.equal(created[0].options.manager, manager);
  assert.deepEqual(manager.status(), { enabled: true, state: 'ready', errorCode: null, sessions: 1, pending: 0 });
  discovered = { sessions: [], pending: 0, uncertain: [] };
  await manager.refresh(); assert.equal(manager.has(id), true, 'refresh is throttled');
  clock += 3000; discovered = { sessions: [], pending: 1, uncertain: [env.child] };
  await manager.refresh(); assert.equal(manager.has(id), true, 'a registry rewritten in place keeps the session');
  clock += 3000; discovered = { sessions: [candidate], pending: 0, uncertain: [] };
  await manager.refresh(); assert.equal(created.length, 1); assert.equal(created[0].updates, 1);
  assert.notEqual(desktop.desktopProfileId({ ...candidate, sessionId: '00000000-0000-4000-8000-000000000999' }), id, '/clear yields a new entry');
  clock += 3000; verifyResult = Object.assign(new Error('timeout'), { code: 'DESKTOP_HELPER_TIMEOUT' });
  await manager.refresh(); assert.equal(manager.has(id), true); assert.equal(manager.status().errorCode, 'DESKTOP_HELPER_TIMEOUT');
  clock += 3000; verifyResult = { main: { pid: 30780 }, children: [] }; discovered = { sessions: [], pending: 0, uncertain: [] };
  await manager.refresh(); assert.equal(manager.has(id), false); assert.equal(created[0].closed, true);
  discovered = { sessions: [candidate], pending: 0, uncertain: [] }; clock += 3000; await manager.refresh(); assert.equal(created.length, 2);
  clock += 3000; verifyResult = Object.assign(new Error('switches'), { code: 'DESKTOP_NETWORK_MISMATCH' });
  await manager.refresh(); assert.equal(manager.has(id), false); assert.equal(created[1].closed, true);
  assert.deepEqual(manager.status(), { enabled: true, state: 'unverified', errorCode: 'DESKTOP_NETWORK_MISMATCH', sessions: 0, pending: 0 });
  clock += 3000; verifyResult = Object.assign(new Error('gone'), { code: 'DESKTOP_NOT_RUNNING' });
  await manager.refresh(); assert.equal(manager.status().state, 'not-running');
  await manager.close();
});

function sessionHarness(env, { confirms = async () => true, identity } = {}) {
  const candidate = { pid: 25660, createdAt: env.child.createdAt, executable: env.child.exe, configDir: env.configDir, sessionId: SESSION,
    sessionFile: env.sessionFile, cwd: env.cwd, name: '项目接手', executionStatus: 'busy' };
  const calls = { confirms: 0, identify: 0 };
  const manager = { confirms: async selection => { calls.confirms++; return confirms(selection); } };
  const session = new desktop.ClaudeDesktopSession(candidate, { manager, pythonPath: python, autoPoll: false,
    identify: async binding => { calls.identify++; return identity || { ok: true, pid: binding.pid, identity: { exe: binding.executable, createdAt: binding.createdAt } }; } });
  return { candidate, session, calls };
}

test('a client Code session reads its own transcript read-only and re-verifies the instance to connect', async t => {
  const env = await fixture(t);
  await env.writeRegistry(env.registry); await env.writeTranscript([userRow('合成桌面问题'), replyRow('合成桌面回复')]);
  const { session, calls } = sessionHarness(env);
  t.after(() => session.close());
  await session.initialize();
  const info = session.info();
  assert.match(info.id, /^claude-desktop--[a-f0-9]{24}$/); assert.equal(info.windowId, info.id.slice('claude-desktop--'.length));
  assert.equal(info.client, 'claude-desktop'); assert.equal(info.source, 'claude-desktop-code'); assert.equal(info.accountProfileId, 'claude-desktop');
  assert.deepEqual(info.capabilities, { read: true, write: false, stop: false }); assert.deepEqual(info.control, { available: false, kind: 'claude-desktop', mode: 'read-only' });
  assert.equal(info.status, 'read-only'); assert.equal(info.executionStatus, 'busy'); assert.equal(info.conversationId, SESSION);
  assert.equal(info.label, 'Claude 客户端 · 项目接手'); assert.equal(info.projectName, 'sample-project-v1.0'); assert.equal(info.window.running, true);
  assert.deepEqual(session.readEvents().events.map(event => [event.role, event.text]), [['user', '合成桌面问题'], ['assistant', '合成桌面回复']]);
  for (const method of ['send', 'stop', 'answer', 'command', 'acknowledge']) assert.equal(typeof session[method], 'undefined');
  assert.equal(calls.confirms, 1); assert.ok(calls.identify >= 1);
  await env.writeRegistry({ ...env.registry, status: 'shell' }); await session.verify(true);
  assert.equal(session.info().executionStatus, 'idle', 'a background shell in the client counts as an idle prompt');
  await session.close(); assert.equal(session.info().window.running, false);
  const refused = sessionHarness(env, { confirms: async () => false });
  await assert.rejects(refused.session.initialize(), { code: 'DESKTOP_SESSION_CHANGED' }); await refused.session.close();
  const replaced = sessionHarness(env, { identity: { ok: true, pid: 25660, identity: { exe: env.child.exe, createdAt: filetime(STARTED) } } });
  await assert.rejects(replaced.session.initialize(), { code: 'PROCESS_IDENTITY_MISMATCH' }); await replaced.session.close();
});

test('the bridge ignores enabled legacy desktop config and never creates or exposes a desktop reader', async t => {
  const env = await fixture(t);
  await env.writeRegistry(env.registry); await env.writeTranscript([userRow('退役后不能读取的问题'), replyRow('退役后不能读取的回复')]);
  await fs.mkdir(labRoot, { recursive: true });
  const directory = await fs.mkdtemp(path.join(labRoot, 'desktop-'));
  t.after(() => removeInside(labRoot, directory));
  let readerCreations = 0;
  const app = createBridgeServer({ directory, desktopConfig: env.config, createDesktopManager: () => {
    readerCreations++; throw new Error('A retired desktop manager must never be created');
  } });
  const origin = await app.listen(0); t.after(() => app.close());
  const api = async (route, { method = 'GET', data, token } = {}) => {
    const response = await fetch(origin + route, { method, headers: data === undefined ? {} : { 'content-type': 'application/json', 'x-aimix-csrf': token }, body: data === undefined ? undefined : JSON.stringify(data) });
    return { status: response.status, body: await response.json() };
  };
  assert.equal(env.config.enabled, true, 'the legacy enable switch must not override retirement');
  const first = await api('/api/bootstrap'); assert.equal(first.status, 200);
  for (const bootstrap of [first.body, (await api('/api/bootstrap?snapshot=1')).body]) {
    assert.deepEqual(bootstrap.claudeDesktop, { enabled: false });
    assert.equal(bootstrap.profiles.some(profile => profile.id === 'claude-desktop' || profile.id.startsWith('claude-desktop--') || profile.client === 'claude-desktop'), false);
  }
  assert.equal(readerCreations, 0);
  const token = first.body.csrfToken;
  for (const id of ['claude-desktop', 'claude-desktop--' + 'a'.repeat(24)]) {
    for (const action of ['events', 'stream', 'screen', 'usage', 'context', 'projects', 'changes', 'questions']) {
      const denied = await api('/api/profiles/' + id + '/' + action);
      assert.equal(denied.status, 403, id + '/' + action); assert.equal(denied.body.error.code, 'PROTECTED_PROFILE');
    }
    for (const action of ['messages', 'stop', 'acknowledge', 'answer', 'command', 'resume', 'close-window', 'connect', 'disconnect', 'renew']) {
      const denied = await api('/api/profiles/' + id + '/' + action, { method: 'POST', data: { requestId: 'retired-desktop-request', text: 'must not be delivered' }, token });
      assert.equal(denied.status, 403, id + '/' + action); assert.equal(denied.body.error.code, 'PROTECTED_PROFILE');
    }
    for (const action of ['start-options', 'conversations']) assert.equal((await api('/api/apps/' + id + '/' + action)).status, 403);
    for (const action of ['start', 'close', 'show']) assert.equal((await api('/api/apps/' + id + '/' + action, { method: 'POST', data: { requestId: 'retired-desktop-app' }, token })).status, 403);
  }
  assert.equal(readerCreations, 0, 'rejected history/stream/lifecycle requests cannot lazily create a reader');
});

test('the gateway rejects all old desktop account/window reads, streams, control and application routes before proxying', () => {
  const route = (method, pathname) => routeFor(method, new URL('https://203.0.113.40' + pathname));
  for (const id of ['claude-desktop', 'claude-desktop--' + 'a'.repeat(24)]) {
    for (const [method, action] of [['GET', 'events?limit=200'], ['GET', 'stream?after=5'], ['GET', 'screen'], ['GET', 'questions'], ['GET', 'usage'], ['GET', 'context'], ['GET', 'changes'], ['POST', 'messages'], ['POST', 'stop'], ['POST', 'acknowledge'], ['POST', 'close-window'], ['POST', 'resume']]) {
      assert.throws(() => route(method, '/api/profiles/' + id + '/' + action), { code: 'PROTECTED_PROFILE', status: 403 }, id + '/' + action);
    }
    for (const [method, action] of [['GET', 'start-options'], ['GET', 'conversations'], ['POST', 'start'], ['POST', 'close'], ['POST', 'show']]) {
      assert.throws(() => route(method, '/api/apps/' + id + '/' + action), { code: 'PROTECTED_PROFILE', status: 403 }, id + '/' + action);
    }
  }
});

test('retired desktop metadata cannot produce completion, question or quota notifications', () => {
  let completion = null, status = 'busy', clock = 1000000, readerCalls = 0;
  const sources = ['claude-desktop', 'claude-desktop--' + 'b'.repeat(24)].flatMap(id => ['claude-desktop-code', 'explicit-local-transcript'].map(source => ({
    info: () => ({ id, kind: 'real', provider: 'claude', source, executionStatus: status, capabilities: { read: true } }),
    reader: { completion: () => { readerCalls++; return completion; }, questions: () => { readerCalls++; return [{ requestId: 'old-desktop-question', questions: [{ text: 'retired' }] }]; } }
  })));
  for (const session of sources) assert.equal(notificationSource(session.info()), null);
  const hub = new ReplyNotifications({ getSessions: () => sources, now: () => clock });
  try {
    const out = []; hub.on('reply', item => out.push(item)); hub.refresh();
    clock += 1000; completion = { id: 'claude:done', reason: 'completed', observedAt: new Date(clock).toISOString() }; status = 'idle'; hub.refresh();
    assert.equal(hub.alert('quota-reset', 'claude-desktop'), null);
    assert.equal(out.length, 0); assert.equal(hub.events.length, 0);
    assert.equal(readerCalls, 0, 'retired sources are excluded before any reader metadata is polled');
  } finally { hub.close(); }
});

test('Windows helper reports the named main instance, its exact arguments and only its own children', async t => {
  if (process.platform !== 'win32') return;
  await fs.mkdir(temporaryRoot, { recursive: true });
  const root = await fs.mkdtemp(path.join(temporaryRoot, 'desktop-native-'));
  const processes = [];
  t.after(async () => {
    for (const child of processes) if (child.exitCode === null) { const exited = new Promise(resolve => child.once('exit', resolve)); child.kill(); await exited; }
    await new Promise(resolve => setTimeout(resolve, 200));
    await removeInside(temporaryRoot, root);
  });
  // Hard links of the running Node give stand-ins unique image names and folders.
  const mainRoot = path.join(root, 'apps'), childRoot = path.join(root, 'claude-code', '2.1.308', 'abc123');
  await fs.mkdir(mainRoot, { recursive: true }); await fs.mkdir(childRoot, { recursive: true });
  const mainExe = path.join(mainRoot, 'desktop-stand-in.exe'), childExe = path.join(childRoot, 'code-stand-in.exe');
  await fs.link(process.execPath, mainExe); await fs.link(process.execPath, childExe);
  const ready = path.join(root, 'child.pid');
  const script = "const c=require('child_process').spawn(process.argv[1],['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});require('fs').writeFileSync(process.argv[2],String(c.pid));setInterval(()=>{},1000);";
  const main = spawn(mainExe, ['-e', script, childExe, ready, ...SWITCHES], { windowsHide: true, stdio: 'ignore' }); processes.push(main);
  const helperType = spawn(mainExe, ['-e', 'setInterval(()=>{},1000)', '--type=renderer'], { windowsHide: true, stdio: 'ignore' }); processes.push(helperType);
  let childPid = null;
  for (let attempt = 0; attempt < 100 && !childPid; attempt++) { await new Promise(resolve => setTimeout(resolve, 50)); childPid = Number(await fs.readFile(ready, 'utf8').catch(() => '')) || null; }
  assert.ok(childPid, 'stand-in child started');
  t.after(() => { try { process.kill(childPid); } catch { /* exited */ } });
  const request = { operation: 'inspect', mainPid: main.pid, mainName: 'desktop-stand-in.exe', mainRoot, childName: 'code-stand-in.exe', childRoot: path.join(root, 'claude-code') };
  const run = value => {
    const result = spawnSync(python, ['-I', '-B', path.join(__dirname, '..', 'bridge', 'native', 'claude_desktop.py')], { input: JSON.stringify(value) + '\n', windowsHide: true, timeout: 30000 });
    return { status: result.status, value: JSON.parse(result.stdout.toString('utf8')) };
  };
  const result = run(request);
  assert.equal(result.status, 0); assert.equal(result.value.code, 'DESKTOP_INSPECTED');
  assert.equal(result.value.main.pid, main.pid); assert.equal(result.value.main.exe.toLowerCase(), mainExe.toLowerCase());
  assert.deepEqual(result.value.main.arguments, ['-e', script, childExe, ready, ...SWITCHES]);
  assert.match(result.value.main.createdAt, /^\d{17,19}$/);
  assert.deepEqual(result.value.otherMains, [], 'a --type= helper of the same installation is not another instance');
  assert.deepEqual(result.value.children.map(child => [child.pid, child.exe.toLowerCase()]), [[childPid, childExe.toLowerCase()]]);
  const second = spawn(mainExe, ['-e', 'setInterval(()=>{},1000)'], { windowsHide: true, stdio: 'ignore' }); processes.push(second);
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.deepEqual(run(request).value.otherMains.map(item => item.pid), [second.pid]);
  const gone = run({ ...request, mainPid: 2147483645 });
  assert.equal(gone.value.main, null); assert.deepEqual(gone.value.children, []);
  for (const bad of [{ ...request, extra: 1 }, { ...request, mainName: 'a\\b.exe' }, { ...request, childRoot: 'relative' }, { ...request, mainPid: -1 }]) {
    const refused = run(bad); assert.equal(refused.status, 2); assert.equal(refused.value.ok, false);
  }
});
