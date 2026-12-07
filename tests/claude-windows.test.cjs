'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs/promises');
const { EventEmitter } = require('node:events');
const { ClaudeWindowManager } = require('../bridge/claude-window-manager.cjs');
const { accountProfileId, windowId, windowProfileId, isClaudeProfileId } = require('../bridge/claude-profile.cjs');
const { validateControlSources } = require('../bridge/control-sources.cjs');
const { createBridgeServer } = require('../bridge/server.cjs');
const { notificationSource } = require('../bridge/reply-notifications.cjs');

const preset = { profileId: 'pal-cli-lab', label: 'Claude Pal', executable: 'D:\\ClaudeCodeCLI-AccountX\\bin\\claude.exe',
  configDir: 'D:\\ClaudeCodeCLI-AccountX\\config', pythonPath: 'D:\\Python\\python.exe', defaultPath: 'D:\\Desktop\\', cliOnly: true, autoBind: true };
const fields = ['profileId', 'phase', 'pid', 'createdAt', 'executable', 'configDir', 'sessionFile', 'sessionId'];
function candidate(pid) {
  const sessionId = '00000000-0000-4000-8000-' + String(pid).padStart(12, '0');
  return { profileId: preset.profileId, phase: 'read-only', pid, createdAt: '134000000000000' + pid,
    executable: preset.executable, configDir: preset.configDir, sessionId,
    sessionFile: preset.configDir + '\\projects\\project-' + pid + '\\' + sessionId + '.jsonl',
    approvedConsolePids: [pid, pid + 1000], cwd: 'D:\\Desktop\\project-' + pid, executionStatus: 'idle' };
}
const binding = value => Object.fromEntries(fields.map(key => [key, value[key]]));
const readSource = value => ({ id: value.profileId, mode: 'read-only', provider: 'claude', pythonPath: preset.pythonPath, binding: binding(value) });
const controlSource = value => ({ id: value.profileId, mode: 'console-input', binding: binding(value), approvedConsolePids: value.approvedConsolePids });
class Session extends EventEmitter {
  constructor(selected) { super(); this.id = selected.profileId; this.binding = binding(selected); this.healthy = false; this.inputs = []; this.closed = false; }
  async initialize() { this.healthy = true; return this.info(); }
  info() { return { id: this.id, label: 'window', provider: 'claude', kind: 'real', source: 'explicit-local-transcript', status: this.healthy ? 'read-only' : 'error',
    conversationId: this.binding.sessionId, executionStatus: 'idle', errorCode: this.errorCode,
    capabilities: { read: this.healthy, write: this.healthy, stop: this.healthy }, control: { kind: 'claude-console', mode: 'direct', available: this.healthy, state: 'ready' } }; }
  async close() { this.closed = true; this.healthy = false; }
  fail(error) { this.healthy = false; this.errorCode = error.code; }
  async pump() {}
  readEvents() { return { events: [], cursor: 0, ...this.info() }; }
  async send(text, requestId) { this.inputs.push({ text, requestId, pid: this.binding.pid }); return { accepted: true }; }
  async stop(input) { this.inputs.push({ ...input, action: 'stop', pid: this.binding.pid }); return { accepted: true }; }
}
function harness(projectRoot = path.join(__dirname, 'fixtures'), { legacy = false } = {}) {
  const initial = candidate(111), sources = [], savedControls = [], sessions = new Map(), controls = new Map(), binds = [];
  if (legacy) { const session = new Session(initial); session.healthy = true; sessions.set(initial.profileId, session); controls.set(initial.profileId, controlSource(initial)); sources.push(readSource(initial)); savedControls.push(controlSource(initial)); }
  let discovered = [candidate(111), candidate(222)];
  const dependencies = {
    discover: async () => ({ state: 'windows', windows: discovered.map(value => ({ state: value.phase === 'awaiting-transcript' ? 'pending' : 'ready', candidate: value })) }),
    bind: async input => {
      binds.push(input);
      const original = discovered.find(value => value.pid === input.pid), selected = { ...original, profileId: input.profileId };
      sources.push(readSource(selected)); savedControls.push(controlSource(selected));
      return { ok: true, profileId: input.profileId, written: true, inputSent: false };
    },
    loadSources: async () => sources, loadControls: async () => savedControls,
    createSession: selected => new Session(selected), createPendingSession: selected => new Session(selected),
    minimumRefreshMs: 0
  };
  const manager = new ClaudeWindowManager({ projectRoot, presets: [preset], sessions, controls, ...dependencies });
  return { manager, dependencies, sessions, controls, sources, savedControls, binds, set: values => { discovered = values; } };
}

test('window IDs are bounded, account-scoped and stable across project/log changes, but change after PID reuse', () => {
  const a = candidate(111), id = windowProfileId(a);
  assert.equal(accountProfileId(id), 'pal-cli-lab'); assert.equal(windowId(a).length, 24); assert.equal(isClaudeProfileId(id), true);
  assert.equal(windowProfileId({ ...a, cwd: 'D:\\other', sessionFile: 'D:\\other\\log' }), id);
  assert.notEqual(windowProfileId({ ...a, createdAt: '134000000000000999' }), id);
  for (const invalid of ['pal-cli-lab--123', id + '/../../x', id.toUpperCase(), 'claude-other--' + windowId(a)]) assert.equal(isClaudeProfileId(invalid), false);
});

test('two original windows bind once independently and preserve an already active legacy window', async () => {
  const env = harness(path.join(__dirname, 'fixtures'), { legacy: true }), original = env.sessions.get('pal-cli-lab');
  await env.manager.refresh(); await env.manager.refresh();
  assert.equal(env.binds.length, 1); assert.equal(env.sessions.size, 2); assert.equal(env.sessions.get('pal-cli-lab'), original);
  const windows = env.manager.infoProfiles().filter(value => value.window?.running);
  assert.equal(env.manager.profile('pal-cli-lab').accountProfileId, 'pal-cli-lab');
  assert.equal(env.manager.entries.get('pal-cli-lab').preset.label, 'Claude Pal');
  assert.equal(preset.label, 'Claude Pal', 'the saved preset and account identity stay intact');
  assert.equal(windows.length, 2); assert.deepEqual(windows.map(value => value.projectName).sort(), ['project-111', 'project-222']);
  assert.ok(windows.every(value => value.accountProfileId === 'pal-cli-lab' && value.capabilities.write));
  assert.equal(new Set(windows.map(value => value.windowId)).size, 2);
  assert.ok(env.binds.every(value => value.apply && !('text' in value) && !('env' in value)));
});

test('closing while Claude binding waits for the shared source transaction does not save a late binding', async () => {
  const env = harness(); env.set([candidate(111)]);
  let release, entered;
  const queued = new Promise(resolve => { entered = resolve; }), wait = new Promise(resolve => { release = resolve; });
  env.manager.coordinateBinding = async task => { entered(); await wait; return task(); };
  const refreshing = env.manager.refresh(); await queued;
  const closing = env.manager.close(); release(); await Promise.all([refreshing, closing]);
  assert.equal(env.binds.length, 0); assert.equal(env.sources.length, 0); assert.equal(env.sessions.size, 0);
});

test('closing while an exited Claude route waits to retire preserves the original binding and receipts', async () => {
  const env = harness(); env.set([candidate(111)]); await env.manager.refresh();
  const [id, window] = [...env.manager.windows][0], session = env.sessions.get(id);
  window.running = false; session.fail({ code: 'TARGET_EXITED' });
  session.operationStore = { read: async () => ({ value: { pending: null } }) };
  let release, entered, retirements = 0;
  const queued = new Promise(resolve => { entered = resolve; }), wait = new Promise(resolve => { release = resolve; });
  env.manager.coordinateBinding = async task => { entered(); await wait; return task(); };
  env.manager.retireBinding = async () => { retirements++; };
  const retiring = env.manager.retireIfGone(id, window.binding); await queued;
  await env.manager.close(); release();
  await assert.rejects(retiring, { code: 'CLAUDE_MANAGER_CLOSED' });
  assert.equal(retirements, 0); assert.equal(env.controls.has(id), true); assert.equal(window.revoked, undefined);
});

test('a disappeared window is fenced immediately while the other remains controllable', async () => {
  const env = harness(); await env.manager.refresh();
  const oldId = windowProfileId(candidate(111)), remainingId = windowProfileId(candidate(222));
  env.set([candidate(222)]); await env.manager.refresh();
  assert.equal(env.manager.profile(oldId).window.running, false);
  assert.equal(env.manager.profile(oldId).capabilities.write, false);
  assert.throws(() => env.manager.assertAvailable(oldId), { code: 'CLAUDE_PRESET_WAITING' });
  assert.doesNotThrow(() => env.manager.assertAvailable(remainingId));
  assert.equal(env.binds.length, 2);
});

test('a source fault or replacement session in the same process never causes silent rebind', async () => {
  const env = harness(); await env.manager.refresh();
  const id = windowProfileId(candidate(111)); env.sessions.get(id).fail({ code: 'READ_SOURCE_REPLACED' });
  await env.manager.refresh(); assert.equal(env.binds.length, 2);
  assert.throws(() => env.manager.assertAvailable(id), { code: 'READ_SOURCE_REPLACED' });
  const replacement = { ...candidate(222), sessionId: candidate(333).sessionId };
  env.set([replacement]); await env.manager.refresh();
  assert.equal(env.binds.length, 2);
  assert.equal(env.manager.profile(windowProfileId(candidate(222))).errorCode, 'PAL_REGISTRY_IDENTITY_MISMATCH');
});

test('shared console members or session UUIDs cannot produce two controllers', async () => {
  for (const change of [{ approvedConsolePids: [222, 111] }, { sessionId: candidate(111).sessionId }]) {
    const env = harness(); env.set([candidate(111), { ...candidate(222), ...change }]); await env.manager.refresh();
    assert.equal(env.binds.length, 0); assert.equal(env.sessions.size, 0);
    assert.equal(env.manager.profile('pal-cli-lab').errorCode, 'CLAUDE_WINDOW_CONFLICT');
  }
});

test('a conclusively exited settled window can retire its paired route before the same console is reopened', async () => {
  const env = harness(); env.set([candidate(111)]); await env.manager.refresh();
  const oldId = windowProfileId(candidate(111)), session = env.sessions.get(oldId);
  session.fail({ code: 'TARGET_EXITED' }); session.operationStore = { read: async () => ({ value: { pending: null, panel: null } }) };
  let retired = 0;
  env.manager.retireBinding = async (_, oldBinding, verify) => { assert.equal(oldBinding.profileId, oldId); assert.equal(await verify(), true); retired++; };
  env.set([{ ...candidate(222), approvedConsolePids: [222, 1111] }]);
  await env.manager.refresh();
  assert.equal(retired, 1); assert.equal(env.manager.profile(oldId).window.revoked, true); assert.equal(env.controls.has(oldId), false);
  assert.equal(session.closed, true); assert.equal(env.manager.profile(windowProfileId(candidate(222))).window.running, true);
  assert.throws(() => env.manager.assertAvailable(oldId));
});

test('an exited window with an empty ledger is retired on the next refresh, so saved bindings stay bounded', async () => {
  const env = harness(); env.set([candidate(111), candidate(222)]); await env.manager.refresh();
  const goneId = windowProfileId(candidate(111)), keptId = windowProfileId(candidate(222)), session = env.sessions.get(goneId);
  session.fail({ code: 'TARGET_EXITED' }); session.operationStore = { read: async () => ({ value: { pending: null, panel: null } }) };
  const retired = [];
  env.manager.retireBinding = async (_, oldBinding, verify) => { assert.equal(await verify(), true); retired.push(oldBinding.profileId); };
  // No new window reuses anything of the closed one: nothing else would ever retire it.
  env.set([candidate(222)]); await env.manager.refresh();
  assert.deepEqual(retired, [goneId]); assert.equal(env.controls.has(goneId), false); assert.equal(session.closed, true);
  assert.equal(env.manager.profile(goneId).window.revoked, true); assert.equal(env.manager.profile(keptId).window.running, true);
  await env.manager.refresh(); assert.deepEqual(retired, [goneId], 'a retired window is not retired twice');
});

test('a closed window with an unresolved operation or a still-running process keeps its route', async () => {
  for (const [pending, code] of [[{ requestId: 'unknown-send' }, 'TARGET_EXITED'], [null, 'PAL_IDENTIFY_TIMEOUT']]) {
    const env = harness(); env.set([candidate(111)]); await env.manager.refresh();
    const id = windowProfileId(candidate(111)), session = env.sessions.get(id);
    session.fail({ code }); session.operationStore = { read: async () => ({ value: { pending } }) };
    session.identify = async () => { throw { code: 'PAL_IDENTIFY_TIMEOUT' }; };
    env.manager.retireBinding = async () => { assert.fail('must not retire uncertain state'); };
    env.set([]); await env.manager.refresh();
    assert.equal(env.controls.has(id), true); assert.equal(session.closed, false);
  }
});

test('retirement compares the binding a blank window was promoted to, not the one seen at activation', async () => {
  const blank = { ...candidate(111), phase: 'awaiting-transcript', sessionFile: null };
  const env = harness(); env.set([blank]); await env.manager.refresh();
  const id = windowProfileId(blank), session = env.sessions.get(id);
  // The first transcript appeared: the session now carries the saved read-only binding.
  session.binding = { ...session.binding, phase: 'read-only', sessionFile: candidate(111).sessionFile };
  session.fail({ code: 'TARGET_EXITED' }); session.operationStore = { read: async () => ({ value: { pending: null } }) };
  const compared = [];
  env.manager.retireBinding = async (_, oldBinding, verify) => { assert.equal(await verify(), true); compared.push(oldBinding); };
  env.set([]); await env.manager.refresh();
  assert.equal(compared.length, 1);
  assert.equal(compared[0].phase, 'read-only'); assert.equal(compared[0].sessionFile, candidate(111).sessionFile);
  assert.equal(env.manager.windowTarget === undefined, false);
});

test('unknown outcomes and transient log failures never retire the old console route', async () => {
  for (const [code, pending] of [['READ_SOURCE_REPLACED', null], ['TARGET_EXITED', { requestId: 'unknown-send' }]]) {
    const env = harness(); env.set([candidate(111)]); await env.manager.refresh();
    const id = windowProfileId(candidate(111)), session = env.sessions.get(id);
    session.fail({ code }); session.operationStore = { read: async () => ({ value: { pending } }) };
    env.manager.retireBinding = async () => { assert.fail('must not retire uncertain state'); };
    env.set([{ ...candidate(222), approvedConsolePids: [222, 1111] }]); await env.manager.refresh();
    assert.equal(env.binds.length, 1); assert.equal(env.controls.has(id), true); assert.equal(session.closed, false);
    assert.equal(env.manager.profile('pal-cli-lab').errorCode, 'CLAUDE_WINDOW_CONFLICT');
  }
});

test('a window that failed before exiting retires only after a fresh check proves its exact process gone', async () => {
  // The registry is often removed while the CLI quits, so the first recorded
  // failure is not an exit code. Resuming that session must not stay blocked.
  for (const [observed, retires] of [['IDENTITY_MISMATCH', true], ['TARGET_EXITED', true], ['alive', false], ['PAL_IDENTIFY_TIMEOUT', false], ['TARGET_UNAVAILABLE', false]]) {
    const old = observed === 'TARGET_UNAVAILABLE' ? { ...candidate(111), pid: process.pid, approvedConsolePids: [process.pid, 1111] } : candidate(111);
    const env = harness(); env.set([old]); await env.manager.refresh();
    const oldId = windowProfileId(old), session = env.sessions.get(oldId), checked = [];
    session.fail({ code: 'PAL_REGISTRY_MISSING' }); session.operationStore = { read: async () => ({ value: { pending: null, panel: null } }) };
    session.identify = async value => { checked.push(value); if (observed === 'alive') return { ok: true, pid: value.pid }; throw { code: observed }; };
    let retired = 0; env.manager.retireBinding = async (_, oldBinding, verify) => { assert.equal(await verify(), true); retired++; };
    const reopened = { ...candidate(222), sessionId: old.sessionId, sessionFile: old.sessionFile, approvedConsolePids: [222, 2222] };
    env.set([reopened]); await env.manager.refresh();
    assert.ok(checked.length >= 1); assert.ok(checked.every(value => value.pid === old.pid && value.createdAt === old.createdAt && value.executable === old.executable));
    assert.equal(retired, retires ? 1 : 0, observed);
    assert.equal(env.controls.has(oldId), !retires); assert.equal(session.closed, retires);
    assert.equal(env.manager.profile(windowProfileId(reopened))?.window?.running === true, retires);
    if (!retires) assert.equal(env.binds.length, 1);
  }
});

test('blank original windows retain distinct session and operation identities', async () => {
  const env = harness(); env.set([111, 222].map(pid => ({ ...candidate(pid), phase: 'awaiting-transcript', sessionFile: null })));
  await env.manager.refresh(); assert.equal(env.sessions.size, 2); assert.equal(env.binds.length, 0);
  assert.equal(env.manager.infoProfiles().filter(value => value.window?.running).length, 2);
  assert.equal(new Set([...env.sessions.values()].map(value => value.binding.sessionId)).size, 2);
});

test('same-account control bindings share only the exact installation, never PID/session/console', () => {
  const left = candidate(111), right = candidate(222); left.profileId = windowProfileId(left); right.profileId = windowProfileId(right);
  assert.equal(validateControlSources([controlSource(left), controlSource(right)], [readSource(left), readSource(right)]).length, 2);
  for (const change of [{ pid: left.pid }, { sessionId: left.sessionId }, { approvedConsolePids: [right.pid, left.pid] }, { configDir: 'D:\\Other\\config' }, { executable: 'D:\\Other\\claude.exe' }, { profileId: 'claude-spare--' + windowId(right) }]) {
    const changed = { ...right, ...change };
    assert.throws(() => validateControlSources([controlSource(left), controlSource(changed)], [readSource(left), readSource(changed)]), { code: 'INVALID_CONTROL_SOURCE' });
  }
});

test('window notifications preserve the account category and exact source target', () => {
  const selected = candidate(222); selected.profileId = windowProfileId(selected);
  const session = new Session(selected);
  assert.deepEqual(notificationSource(session.info()), { profileId: 'pal-cli-lab', sourceId: selected.profileId, name: 'Pal' });
});

test('HTTP routes selected window input exactly and reject cross-session identity or invented window IDs', async t => {
  const base = path.join(__dirname, '.tmp'); await fs.mkdir(base, { recursive: true });
  const root = await fs.mkdtemp(path.join(base, 'claude-windows-'));
  let app;
  t.after(async () => { await app?.close(); const relative = path.relative(await fs.realpath(base), await fs.realpath(root)); assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative)); await fs.rm(root, { recursive: true, force: true }); });
  const env = harness(root);
  app = createBridgeServer({ projectRoot: root, directory: path.join(root, '.aimix-lab', 'windows-test'), claudePresets: [preset],
    createPresetManager: options => new ClaudeWindowManager({ ...options, ...env.dependencies }) });
  const origin = await app.listen(0), boot = await (await fetch(origin + '/api/bootstrap')).json();
  const windows = boot.profiles.filter(value => value.window?.running); assert.equal(windows.length, 2);
  const post = (id, conversation, text) => fetch(origin + '/api/profiles/' + id + '/messages', { method: 'POST', headers: { 'content-type': 'application/json', 'x-aimix-csrf': boot.csrfToken, 'x-aimix-conversation': conversation }, body: JSON.stringify({ text, requestId: 'request-' + text }) });
  assert.equal((await post(windows[0].id, windows[0].conversationId, 'one')).status, 202);
  assert.equal((await post(windows[1].id, windows[1].conversationId, 'two')).status, 202);
  assert.equal((await post(windows[0].id, windows[1].conversationId, 'wrong')).status, 409);
  assert.equal((await post('pal-cli-lab--' + 'f'.repeat(24), windows[0].conversationId, 'missing')).status, 404);
  for (const window of windows) assert.equal(app.readOnlySessions.get(window.id).inputs.length, 1);
  assert.deepEqual(windows.map(value => app.readOnlySessions.get(value.id).inputs[0].pid).sort(), [111, 222]);
});

test('HTTP closes one selected window by its exact bound identity and never resolves an account, a guess or a changed session', async t => {
  const base = path.join(__dirname, '.tmp'); await fs.mkdir(base, { recursive: true });
  const root = await fs.mkdtemp(path.join(base, 'claude-windows-'));
  let app;
  t.after(async () => { await app?.close(); const relative = path.relative(await fs.realpath(base), await fs.realpath(root)); assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative)); await fs.rm(root, { recursive: true, force: true }); });
  const env = harness(root), closes = [];
  const lifecycleManager = { status: async () => ({ applications: [] }), closeWindow: async (id, input) => { closes.push({ id, ...input }); return { requestId: input.requestId, action: 'close-window', code: 'WINDOW_CLOSED', launcherClosed: true }; } };
  app = createBridgeServer({ projectRoot: root, directory: path.join(root, '.aimix-lab', 'windows-close-test'), claudePresets: [preset], lifecycleManager,
    createPresetManager: options => new ClaudeWindowManager({ ...options, ...env.dependencies }) });
  const origin = await app.listen(0), boot = await (await fetch(origin + '/api/bootstrap')).json();
  const windows = boot.profiles.filter(value => value.window?.running); assert.equal(windows.length, 2);
  const close = (id, { conversation, csrf = boot.csrfToken, body = { requestId: 'close-' + id.slice(-6) } } = {}) => fetch(origin + '/api/profiles/' + id + '/close-window', { method: 'POST',
    headers: { 'content-type': 'application/json', ...(csrf ? { 'x-aimix-csrf': csrf } : {}), ...(conversation ? { 'x-aimix-conversation': conversation } : {}) }, body: JSON.stringify(body) });
  assert.equal((await close(windows[0].id, { csrf: null })).status, 403);
  assert.equal((await close(windows[0].id, { body: { requestId: 'close-extra-1', pid: 222 } })).status, 400);
  assert.equal((await close(windows[0].id, { conversation: windows[1].conversationId })).status, 409);
  assert.equal((await close('pal-cli-lab--' + 'f'.repeat(24), { conversation: windows[0].conversationId })).status, 404);
  assert.equal((await close('pal-cli-lab')).status, 404, 'an account entry is never a window target');
  assert.equal((await fetch(origin + '/api/profiles/lab-codex/close-window', { method: 'POST', headers: { 'content-type': 'application/json', 'x-aimix-csrf': boot.csrfToken }, body: '{"requestId":"close-lab-001"}' })).status, 403);
  assert.equal(closes.length, 0, 'rejected requests never reach the lifecycle manager');
  const response = await close(windows[0].id, { conversation: windows[0].conversationId });
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.code, 'WINDOW_CLOSED'); assert.equal(result.profileId, windows[0].id); assert.equal(result.instanceId, boot.instanceId);
  assert.equal(closes.length, 1); assert.equal(closes[0].id, 'pal-cli-lab');
  const bound = windows[0].windowId === windowId(candidate(111)) ? candidate(111) : candidate(222);
  assert.deepEqual(closes[0].target, { pid: bound.pid, exe: bound.executable, createdAt: bound.createdAt });
  assert.deepEqual(closes[0].consolePids, bound.approvedConsolePids);
  for (const window of windows) assert.equal(app.readOnlySessions.get(window.id).inputs.length, 0, 'closing sends no input to any window');
});

function accounts() {
  const pal = preset;
  const retired = { ...preset, profileId: 'claude-spare', label: 'Retired spare account', executable: 'D:\\ClaudeCodeCLI-SpareAccount-20261115\\bin\\claude.exe', configDir: 'D:\\ClaudeCodeCLI-SpareAccount-20261115\\config' };
  const found = new Map([[333, candidate(333)], [444, candidate(444)]]);
  const sessions = new Map(), controls = new Map(), sources = [], savedControls = [], order = [];
  let binding = 0, bindingPeak = 0;
  const dependencies = {
    bind: async input => {
      order.push('bind:' + input.pid); bindingPeak = Math.max(bindingPeak, ++binding);
      await new Promise(resolve => setTimeout(resolve, 20));
      const selected = { ...found.get(input.pid), profileId: input.profileId };
      sources.push(readSource(selected)); savedControls.push(controlSource(selected)); binding--;
      return { ok: true, profileId: input.profileId, written: true, inputSent: false };
    },
    loadSources: async () => sources, loadControls: async () => savedControls,
    createSession: selected => new Session(selected), createPendingSession: selected => new Session(selected), minimumRefreshMs: 0 };
  const make = discover => new ClaudeWindowManager({ projectRoot: path.join(__dirname, 'fixtures'), presets: [pal, retired], sessions, controls, ...dependencies, discover });
  return { pal, found, sessions, order, make, bindingPeak: () => bindingPeak };
}

test('all active Pal windows are discovered before serial binding, while a retired account is never scanned', async () => {
  const env = accounts();
  const manager = env.make(async selected => {
    assert.equal(selected.profileId, 'pal-cli-lab'); env.order.push('discover:' + selected.profileId);
    return { state: 'windows', windows: [...env.found.values()].map(value => ({ state: 'ready', candidate: value })) };
  });
  await manager.refresh();
  assert.deepEqual(env.order, ['discover:pal-cli-lab', 'bind:333', 'bind:444']);
  assert.equal(env.bindingPeak(), 1, 'binding writes never overlap'); assert.equal(env.sessions.size, 2);
  assert.deepEqual([...manager.entries.values()].map(entry => [entry.state, entry.errorCode]), [['ready', null]]);
  assert.deepEqual(manager.infoProfiles().filter(value => value.window?.running).map(value => value.accountProfileId), ['pal-cli-lab', 'pal-cli-lab']);
  assert.equal(manager.entries.has('claude-spare'), false);
});

test('active account discovery failures never activate retired entries, and closing waits for started scans without applying late results', async () => {
  const failing = accounts();
  const partial = failing.make(async selected => {
    assert.equal(selected.profileId, 'pal-cli-lab'); throw Object.assign(new Error('scan failed'), { code: 'PRESET_SCAN_LIMIT' });
  });
  await partial.refresh();
  assert.deepEqual([...partial.entries.values()].map(entry => [entry.state, entry.errorCode]), [['blocked', 'PRESET_SCAN_LIMIT']]);
  assert.deepEqual(failing.order, []);

  const env = accounts();
  let entered, release; const started = new Promise(resolve => { entered = resolve; }), wait = new Promise(resolve => { release = resolve; });
  const manager = env.make(async selected => {
    assert.equal(selected.profileId, 'pal-cli-lab'); entered(); await wait;
    return { state: 'windows', windows: [...env.found.values()].map(value => ({ state: 'ready', candidate: value })) };
  });
  const refreshing = manager.refresh();
  let timer;
  try { await Promise.race([started, new Promise((resolve, reject) => { timer = setTimeout(() => reject(new Error('the active Pal scan was not started')), 1500); })]); }
  finally { clearTimeout(timer); }
  let closed = false; const closing = manager.close().then(() => { closed = true; });
  await new Promise(resolve => setTimeout(resolve, 60)); assert.equal(closed, false, 'close waits for the scan that is still running');
  release(); await Promise.all([refreshing, closing]);
  assert.deepEqual(env.order, []); assert.equal(env.sessions.size, 0);
});

test('a window whose saved control source is frozen (loaded from disk) syncs its binding without aborting discovery', async () => {
  const blank = { ...candidate(111), phase: 'awaiting-transcript', sessionFile: null };
  const env = harness(); env.set([blank]); await env.manager.refresh();
  const id = windowProfileId(blank), session = env.sessions.get(id), account = [...env.manager.entries.keys()][0];
  // As at bridge start: control sources come from validateControlSources, deeply frozen.
  const loaded = env.controls.get(id);
  env.controls.set(id, Object.freeze({ ...loaded, binding: Object.freeze({ ...loaded.binding }), approvedConsolePids: Object.freeze([...loaded.approvedConsolePids]) }));
  // The first transcript appeared: the session now carries the saved read-only binding.
  session.binding = { ...session.binding, phase: 'read-only', sessionFile: candidate(111).sessionFile };
  env.set([{ ...candidate(111) }]); await env.manager.refresh();
  assert.notEqual(env.manager.entries.get(account).state, 'blocked', 'discovery of the account is not aborted');
  assert.equal(env.manager.profile(id).window.running, true, 'the running window stays visible');
  const synced = env.controls.get(id);
  assert.equal(synced.binding.phase, 'read-only'); assert.equal(synced.binding.sessionFile, candidate(111).sessionFile);
  assert.ok(Object.isFrozen(synced) && Object.isFrozen(synced.binding), 'the replacement stays frozen');
});
