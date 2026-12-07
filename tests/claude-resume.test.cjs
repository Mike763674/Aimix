'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const { listConversations, findResumableConversation } = require('../bridge/claude-conversations.cjs');
const { ClaudePendingSession } = require('../bridge/claude-pending-session.cjs');
const { ClaudeProjectCatalog, metadataAccess } = require('../bridge/claude-projects.cjs');
const { ClaudeWindowManager } = require('../bridge/claude-window-manager.cjs');
const { windowProfileId } = require('../bridge/claude-profile.cjs');
const { createBridgeServer } = require('../bridge/server.cjs');

const BLANK = '00000000-0000-4000-8000-000000000a01';
const CLOSED = '11111111-1111-4111-8111-111111111111';
const id = n => '22222222-2222-4222-8222-' + String(n).padStart(12, '0');

async function tree(t) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'aimix-resume-')));
  t.after(async () => {
    const relative = path.relative(await fs.realpath(os.tmpdir()), root);
    assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative) && /^aimix-resume-/.test(path.basename(root)));
    await fs.rm(root, { recursive: true, force: true });
  });
  const configDir = path.join(root, 'config'), desktop = path.join(root, 'Desktop'), fallback = path.join(root, 'Documents', 'Default');
  for (const folder of [path.join(configDir, 'sessions'), path.join(configDir, 'projects'), desktop, fallback]) await fs.mkdir(folder, { recursive: true });
  return { root, configDir, desktop, fallback };
}
const row = value => JSON.stringify(value) + '\n';
async function conversation(env, folder, sessionId, cwd, rows, mtime) {
  const file = path.join(env.configDir, 'projects', folder, sessionId + '.jsonl');
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, rows.map(item => row({ sessionId, cwd, ...item })).join(''));
  if (mtime) await fs.utimes(file, mtime / 1000, mtime / 1000);
  return file;
}
const prompt = (text, extra = {}) => ({ type: 'user', message: { role: 'user', content: text }, ...extra });
const answer = { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] } };
async function digest(directory) {
  const out = [];
  for (const entry of await fs.readdir(directory, { withFileTypes: true, recursive: true })) {
    const full = path.join(entry.parentPath || entry.path, entry.name);
    if (entry.isFile()) { const stat = await fs.stat(full); out.push(full + ':' + stat.mtimeMs + ':' + crypto.createHash('sha256').update(await fs.readFile(full)).digest('hex')); }
    else out.push(full + '/');
  }
  return out.sort().join('\n');
}

test('closed conversations list only logs no live CLI holds, titled from the log and marked by how the launcher can reopen them', async t => {
  const env = await tree(t), project = path.join(env.desktop, 'ledger'), outside = path.join(env.root, 'elsewhere'), base = Date.now() - 60000;
  await fs.mkdir(project); await fs.mkdir(outside);
  await conversation(env, 'desk', id(1), project, [{ type: 'mode' }, prompt('<command-name>/effort</command-name>'), prompt('Build the ledger importer'), answer, { type: 'custom-title', customTitle: 'Ledger importer' }], base + 1000);
  await conversation(env, 'default', id(2), env.fallback, [prompt('[Request interrupted by user]'), prompt('Plan the archive'), answer], base + 2000);
  await conversation(env, 'out', id(3), outside, [prompt('Outside work'), answer], base + 3000);
  await conversation(env, 'desk', id(4), project, [prompt('Still open in a terminal'), answer], base + 4000);
  await conversation(env, 'desk', id(5), project, [{ type: 'mode' }, prompt('<local-command-stdout>Set effort</local-command-stdout>', { isMeta: true })], base + 5000);
  await conversation(env, 'desk', id(6), project, [prompt('Logged twice'), answer], base + 6000);
  await conversation(env, 'other', id(6), project, [prompt('Logged twice'), answer], base + 6000);
  await conversation(env, 'desk', id(7), project, [prompt('Bound in a running window'), answer], base + 7000);
  // A first prompt behind a huge record is still read from its own beginning.
  const filler = { type: 'api-request-shape', shape: 'x'.repeat(40000) };
  await conversation(env, 'desk', id(8), project, [filler, prompt('Long pasted task ' + 'y'.repeat(400000)), answer], base + 8000);
  await conversation(env, 'desk', id(9), project, [prompt('Mismatched identity'), { ...answer, sessionId: id(99) }], base + 9000);
  await fs.writeFile(path.join(env.configDir, 'sessions', process.pid + '.json'), JSON.stringify({ pid: process.pid, sessionId: id(4), cwd: project }));
  const before = await digest(env.configDir);
  const result = await listConversations({ account: 'pal-cli-lab', configDir: env.configDir, desktopPath: env.desktop + path.sep, defaultProject: env.fallback, exclude: new Set([id(7)]) });
  assert.equal(await digest(env.configDir), before, 'listing must not write anything in the CLI directories');
  assert.deepEqual(result.conversations.map(item => item.sessionId), [id(8), id(3), id(2), id(1)]);
  const [long, out, fallback, desk] = result.conversations;
  assert.match(long.title, /^Long pasted task y+$/); assert.equal(Array.from(long.title).length, 80);
  assert.deepEqual([desk.title, desk.resumable, desk.project, desk.projectName], ['Ledger importer', true, { mode: 'desktop', name: 'ledger' }, 'ledger']);
  assert.deepEqual([fallback.title, fallback.project], ['Plan the archive', { mode: 'default' }]);
  assert.deepEqual([out.resumable, out.reason, out.project], [false, 'PROJECT_OUTSIDE_DESKTOP', undefined]);
  assert.ok(result.conversations.every(item => Number.isSafeInteger(item.updatedAt) && item.projectPath));
});

test('XX closed conversations can reopen only the launcher default project', async t => {
  const env = await tree(t), project = path.join(env.desktop, 'ledger');
  await fs.mkdir(project);
  await conversation(env, 'default', id(1), env.fallback, [prompt('Default task'), answer]);
  await conversation(env, 'desktop', id(2), project, [prompt('Desktop task'), answer]);
  const { conversations } = await listConversations({ account: 'claude-xx', configDir: env.configDir,
    defaultProject: env.fallback, desktopPath: env.desktop });
  assert.equal(conversations.length, 2);
  assert.deepEqual(conversations.find(item => item.sessionId === id(1)).project, { mode: 'default' });
  const desktop = conversations.find(item => item.sessionId === id(2));
  assert.equal(desktop.resumable, false);
  assert.equal(desktop.reason, 'PROJECT_FIXED');
});

test('a project-capable XX can resume its safe top-level desktop conversation and its default only', async t => {
  const env = await tree(t), top = path.join(env.desktop, '项目 A'), nested = path.join(top, '子项目');
  const unsafe = path.join(env.desktop, '其他环境');
  await fs.mkdir(nested, { recursive: true });
  await fs.mkdir(path.join(unsafe, '.claude', 'hooks'), { recursive: true });
  for (const [index, folder] of [env.fallback, top, nested, unsafe, path.join(env.desktop, '已删除')].entries()) {
    await conversation(env, 'history-' + index, id(index + 1), folder, [prompt('继续'), answer]);
  }
  const { conversations } = await listConversations({ account: 'claude-xx', configDir: env.configDir,
    defaultProject: env.fallback, desktopPath: env.desktop, projectSelection: 'existing-desktop' });
  const item = index => conversations.find(row => row.sessionId === id(index));
  assert.deepEqual(item(1).project, { mode: 'default' });
  assert.deepEqual(item(2).project, { mode: 'existing-desktop', name: '项目 A' });
  assert.equal(item(3).reason, 'PROJECT_NOT_TOP_LEVEL');
  assert.equal(item(4).reason, 'PROJECT_ENVIRONMENT_CHANGE');
  assert.equal(item(5).reason, 'PROJECT_MISSING');
});

test('a resumable conversation must be the only log of that UUID, in the same project and held by no live CLI', async t => {
  const env = await tree(t), project = path.join(env.desktop, 'ledger'), other = path.join(env.desktop, 'other');
  await fs.mkdir(project); await fs.mkdir(other);
  const file = await conversation(env, 'desk', CLOSED, project, [prompt('Closed task'), answer]);
  assert.deepEqual(await findResumableConversation({ configDir: env.configDir, sessionId: CLOSED.toUpperCase(), cwd: project }), { file, cwd: project });
  await assert.rejects(findResumableConversation({ configDir: env.configDir, sessionId: CLOSED, cwd: other }), { code: 'RESUME_PROJECT_MISMATCH' });
  await assert.rejects(findResumableConversation({ configDir: env.configDir, sessionId: id(1), cwd: project }), { code: 'RESUME_CONVERSATION_NOT_FOUND' });
  await assert.rejects(findResumableConversation({ configDir: env.configDir, sessionId: '../' + CLOSED, cwd: project }), { code: 'RESUME_TARGET_INVALID' });
  await fs.writeFile(path.join(env.configDir, 'sessions', process.pid + '.json'), JSON.stringify({ pid: process.pid, sessionId: CLOSED, cwd: project }));
  await assert.rejects(findResumableConversation({ configDir: env.configDir, sessionId: CLOSED, cwd: project }), { code: 'RESUME_CONVERSATION_OPEN' });
  await fs.rm(path.join(env.configDir, 'sessions', process.pid + '.json'));
  await conversation(env, 'copy', CLOSED, project, [prompt('Closed task'), answer]);
  await assert.rejects(findResumableConversation({ configDir: env.configDir, sessionId: CLOSED, cwd: project }), { code: 'RESUME_CONVERSATION_AMBIGUOUS' });
});

test('the latest closed conversation beyond the first 512 directory entries is listed and can be resolved by UUID', async t => {
  const env = await tree(t), project = path.join(env.desktop, 'large-project');
  await fs.mkdir(project);
  const ids = Array.from({ length: 513 }, (_, index) => id(index + 1));
  for (const sessionId of ids) await conversation(env, 'large', sessionId, project, [prompt('Older task')], 1000000);
  const folder = path.join(env.configDir, 'projects', 'large');
  const early = new Set((await metadataAccess.listBounded(folder, 512)).entries.map(entry => entry.name.slice(0, -6)));
  const newest = ids.find(sessionId => !early.has(sessionId));
  assert.ok(newest);
  const file = await conversation(env, 'large', newest, project, [prompt('Latest task outside the old limit')], 2000000);
  const result = await listConversations({ account: 'pal-cli-lab', configDir: env.configDir, desktopPath: env.desktop, defaultProject: env.fallback });
  assert.equal(result.conversations[0].sessionId, newest);
  assert.equal(result.conversations[0].title, 'Latest task outside the old limit');
  assert.equal(result.truncated, true, 'only the latest 20 are returned after the complete metadata scan');
  assert.deepEqual(await findResumableConversation({ configDir: env.configDir, sessionId: newest, cwd: project }), { file, cwd: project });
  // A copy outside the legacy scan cannot be mistaken for a unique conversation.
  await conversation(env, 'copy', newest, project, [prompt('Copied task')], 3000000);
  const duplicates = await listConversations({ account: 'pal-cli-lab', configDir: env.configDir, desktopPath: env.desktop, defaultProject: env.fallback });
  assert.equal(duplicates.conversations.some(item => item.sessionId === newest), false);
  await assert.rejects(findResumableConversation({ configDir: env.configDir, sessionId: newest, cwd: project }), { code: 'RESUME_CONVERSATION_AMBIGUOUS' });
});

test('an incomplete account scan refuses to claim a conversation is unique or absent', async t => {
  const env = await tree(t), project = path.join(env.desktop, 'large-account');
  await fs.mkdir(project);
  for (let index = 0; index < 129; index++) await fs.mkdir(path.join(env.configDir, 'projects', String(index).padStart(3, '0')));
  await conversation(env, '000', CLOSED, project, [prompt('Visible task')]);
  await assert.rejects(listConversations({ account: 'pal-cli-lab', configDir: env.configDir, desktopPath: env.desktop, defaultProject: env.fallback }), { code: 'RESUME_SCAN_INCOMPLETE' });
  await assert.rejects(findResumableConversation({ configDir: env.configDir, sessionId: CLOSED, cwd: project }), { code: 'RESUME_SCAN_INCOMPLETE' });
  await assert.rejects(findResumableConversation({ configDir: env.configDir, sessionId: id(999), cwd: project }), { code: 'RESUME_SCAN_INCOMPLETE' });
});

test('the shared account entry budget stays bounded across project folders', async t => {
  const env = await tree(t), project = path.join(env.desktop, 'bounded-account');
  await fs.mkdir(project);
  const folders = [path.join(env.configDir, 'projects', 'one'), path.join(env.configDir, 'projects', 'two')];
  await Promise.all(folders.map(folder => fs.mkdir(folder)));
  const open = fs.opendir, enumerated = [];
  t.mock.method(fs, 'opendir', async (directory, ...args) => {
    if (!folders.includes(directory)) return open.call(fs, directory, ...args);
    return { async close() {}, async *[Symbol.asyncIterator]() {
      for (let index = 0; index < 40000; index++) {
        enumerated.push(directory);
        yield { name: 'ignored-' + index, isFile: () => false, isDirectory: () => false, isSymbolicLink: () => false };
      }
    } };
  });
  await assert.rejects(findResumableConversation({ configDir: env.configDir, sessionId: CLOSED, cwd: project }), { code: 'RESUME_SCAN_INCOMPLETE' });
  assert.equal(enumerated.length, 65537, 'one extra directory entry establishes that the shared 65536-name budget is incomplete');
});

async function blankWindow(t, { switchOnResume = true } = {}) {
  const env = await tree(t), cwd = path.join(env.desktop, 'ledger');
  await fs.mkdir(cwd); await fs.mkdir(path.join(env.root, '.aimix-local'));
  const closedFile = await conversation(env, 'desk', CLOSED, cwd, [prompt('Closed task'), answer]);
  const executable = path.join(env.root, 'claude.exe'), pythonPath = path.join(env.root, 'python.exe');
  await fs.writeFile(executable, 'owned fixture'); await fs.writeFile(pythonPath, 'owned fixture');
  const candidate = { profileId: 'pal-cli-lab', phase: 'awaiting-transcript', pid: 123, createdAt: '134000000000000123', executable,
    configDir: env.configDir, sessionId: BLANK, sessionFile: null, cwd, approvedConsolePids: [123] };
  const state = { sessionId: BLANK, status: 'idle' };
  const registry = () => fs.writeFile(path.join(env.configDir, 'sessions', '123.json'), JSON.stringify({ pid: 123, sessionId: state.sessionId, cwd, status: state.status }));
  await registry();
  const snapshot = () => ({ ok: true, pid: 123, identity: { exe: executable, createdAt: candidate.createdAt }, consolePids: [123] });
  const sends = [];
  const native = async request => {
    if (request.operation === 'probe') return { ...snapshot(), code: 'PROBE_OK' };
    assert.equal(request.operation, 'send'); assert.equal(request.requireEmptyInput, true); assert.equal(request.submit, true);
    sends.push(request.text);
    // The real CLI rewrites its own registry record when /resume switches conversation.
    if (switchOnResume && request.text === '/resume ' + CLOSED) { state.sessionId = CLOSED; await registry(); }
    return { ...snapshot(), code: 'INPUT_QUEUED', acknowledged: false, submitted: true, eventsWritten: (request.text.length + 1) * 2 };
  };
  const session = new ClaudePendingSession(candidate, { projectRoot: env.root, autoPoll: false, pythonPath, panelAttempts: 1, resumeAttempts: 3, panelWait: async () => {},
    control: { approvedConsolePids: [123], receiptDirectory: path.join(env.root, '.aimix-local', 'control-receipts') },
    identify: async () => snapshot(), invokeNative: native,
    projectCatalog: new ClaudeProjectCatalog({ binding: candidate, scopeBoundary: env.root, desktopPath: env.desktop }) });
  t.after(() => session.close());
  await session.initialize();
  return { ...env, cwd, closedFile, session, sends, state, registry };
}

test('a blank window reopens a closed conversation of its project with exactly one /resume of the CLI itself', async t => {
  const env = await blankWindow(t), closedBefore = await fs.readFile(env.closedFile);
  assert.equal(env.session.info().capabilities.resume, true);
  assert.equal(env.session.resumeState(CLOSED), null);
  const result = await env.session.resume({ requestId: 'resume-closed-0001', sessionId: CLOSED.toUpperCase() });
  assert.deepEqual([result.resumed, result.sessionId, result.action, result.code], [true, CLOSED, 'resume', 'CONVERSATION_RESUMED']);
  assert.deepEqual(env.sends, ['/resume ' + CLOSED]);
  assert.equal(env.session.resumeState(CLOSED), 'accepted');
  assert.equal(env.session.resumeState(id(5)), null, 'no other conversation is ever accepted');
  const again = await env.session.resume({ requestId: 'resume-closed-0001', sessionId: CLOSED });
  assert.equal(again.deduplicated, true); assert.equal(env.sends.length, 1, 'a repeated request is never typed again');
  assert.deepEqual(await fs.readFile(env.closedFile), closedBefore, 'AImix never writes the resumed log');
  await assert.rejects(fs.stat(path.join(env.configDir, 'projects', 'desk', BLANK + '.jsonl')), { code: 'ENOENT' });
});

test('/resume is refused for another project, a conversation still open elsewhere and a window that already has its own conversation', async t => {
  const env = await blankWindow(t);
  const elsewhere = path.join(env.desktop, 'other'); await fs.mkdir(elsewhere);
  await conversation(env, 'other', id(1), elsewhere, [prompt('Other project'), answer]);
  await assert.rejects(env.session.resume({ requestId: 'resume-other-0001', sessionId: id(1) }), { code: 'RESUME_PROJECT_MISMATCH' });
  await conversation(env, 'desk', id(2), env.cwd, [prompt('Open in a terminal'), answer]);
  await fs.writeFile(path.join(env.configDir, 'sessions', process.pid + '.json'), JSON.stringify({ pid: process.pid, sessionId: id(2), cwd: env.cwd }));
  await assert.rejects(env.session.resume({ requestId: 'resume-open-00001', sessionId: id(2) }), { code: 'RESUME_CONVERSATION_OPEN' });
  await assert.rejects(env.session.resume({ requestId: 'resume-self-00001', sessionId: BLANK }), { code: 'RESUME_TARGET_INVALID' });
  await assert.rejects(env.session.resume({ requestId: 'resume-bad-000001', sessionId: 'not-a-uuid' }), { code: 'RESUME_TARGET_INVALID' });
  assert.deepEqual(env.sends, [], 'nothing reaches the console for a refused target');
  env.session.firstInputRequestId = 'first-user-request';
  assert.equal(env.session.info().capabilities.resume, false);
  await assert.rejects(env.session.resume({ requestId: 'resume-late-00001', sessionId: CLOSED }), { code: 'RESUME_REQUIRES_BLANK_WINDOW' });
  assert.deepEqual(env.sends, []);
});

test('an unconfirmed /resume is recorded as unknown and is never typed again', async t => {
  const env = await blankWindow(t, { switchOnResume: false });
  await assert.rejects(env.session.resume({ requestId: 'resume-slow-00001', sessionId: CLOSED }), error => error.code === 'CONTROL_OUTCOME_UNKNOWN' && error.uncertain === true);
  assert.equal(env.session.info().control.state, 'unknown');
  // The CLI may still switch later; only then does the window manager rebind.
  assert.equal(env.session.resumeState(CLOSED), 'accepted');
  await assert.rejects(env.session.resume({ requestId: 'resume-slow-00002', sessionId: CLOSED }), { code: 'CONTROL_ACTION_PENDING' });
  await assert.rejects(env.session.resume({ requestId: 'resume-slow-00001', sessionId: CLOSED }), { code: 'CONTROL_OUTCOME_UNKNOWN' });
  assert.deepEqual(env.sends, ['/resume ' + CLOSED]);
});

const preset = { profileId: 'pal-cli-lab', label: 'Claude Pal', executable: 'D:\\SyntheticPal\\bin\\claude.exe',
  configDir: 'D:\\SyntheticPal\\config', pythonPath: 'D:\\Python\\python.exe', defaultPath: 'D:\\Desktop\\', cliOnly: true, autoBind: true };
const FIELDS = ['profileId', 'phase', 'pid', 'createdAt', 'executable', 'configDir', 'sessionFile', 'sessionId'];
const pick = value => Object.fromEntries(FIELDS.map(key => [key, value[key]]));
class FakeSession extends EventEmitter {
  constructor(selected) { super(); this.id = selected.profileId; this.binding = pick(selected); this.healthy = false; this.closed = false; this.resume = null; }
  async initialize() { this.healthy = true; }
  info() { return { id: this.id, provider: 'claude', kind: 'real', source: 'explicit-local-transcript', status: this.healthy ? 'read-only' : 'error', conversationId: this.binding.sessionId,
    executionStatus: 'idle', errorCode: this.errorCode, capabilities: { read: this.healthy, write: this.healthy }, control: { kind: 'claude-console', mode: 'direct', available: this.healthy, state: 'ready' } }; }
  resumeState(sessionId) { return this.resume?.sessionId === sessionId ? this.resume.state : null; }
  fail(error) { this.healthy = false; this.errorCode = error.code; }
  async pump() {}
  async close() { this.closed = true; this.healthy = false; }
}
function windows() {
  const blank = { profileId: 'pal-cli-lab', phase: 'awaiting-transcript', pid: 333, createdAt: '134000000000000333', executable: preset.executable, configDir: preset.configDir,
    sessionId: BLANK, sessionFile: null, approvedConsolePids: [333, 1333], cwd: 'D:\\Desktop\\ledger', executionStatus: 'idle' };
  const resumed = { ...blank, phase: 'read-only', sessionId: CLOSED, sessionFile: preset.configDir + '\\projects\\desk\\' + CLOSED + '.jsonl' };
  const sources = [], controls = [], binds = [], sessions = new Map(), live = new Map();
  let discovered = [blank];
  const manager = new ClaudeWindowManager({ projectRoot: path.join(__dirname, 'fixtures'), presets: [preset], sessions, controls: live, minimumRefreshMs: 0,
    discover: async () => ({ state: 'windows', windows: discovered.map(value => ({ state: value.phase === 'awaiting-transcript' ? 'pending' : 'ready', candidate: value })) }),
    bind: async input => {
      binds.push(input);
      const selected = { ...discovered.find(value => value.pid === input.pid), profileId: input.profileId };
      sources.push({ id: input.profileId, mode: 'read-only', provider: 'claude', pythonPath: preset.pythonPath, binding: pick(selected) });
      controls.push({ id: input.profileId, mode: 'console-input', binding: pick(selected), approvedConsolePids: selected.approvedConsolePids });
      return { ok: true, profileId: input.profileId, written: true, inputSent: false };
    },
    loadSources: async () => sources, loadControls: async () => controls,
    createSession: selected => new FakeSession(selected), createPendingSession: selected => new FakeSession(selected) });
  return { manager, sessions, live, binds, blank, resumed, windowId: windowProfileId(blank), discover: values => { discovered = values; } };
}

test('only a blank window that AImix asked to /resume exactly that conversation is rebound to it', async () => {
  const env = windows();
  await env.manager.refresh();
  const pending = env.sessions.get(env.windowId);
  assert.ok(pending && pending.binding.phase === 'awaiting-transcript' && !env.binds.length);
  const replaced = [];
  pending.on('replaced', () => replaced.push('replaced'));
  // While the request is still being confirmed the window is neither failed nor switched.
  pending.resume = { sessionId: CLOSED, state: 'pending' };
  env.discover([env.resumed]); await env.manager.refresh();
  assert.equal(env.sessions.get(env.windowId), pending); assert.equal(pending.errorCode, undefined); assert.equal(env.binds.length, 0);
  pending.resume = { sessionId: CLOSED, state: 'accepted' };
  await env.manager.refresh();
  const next = env.sessions.get(env.windowId);
  assert.notEqual(next, pending); assert.equal(pending.closed, true); assert.deepEqual(replaced, ['replaced']);
  assert.deepEqual([next.binding.sessionId, next.binding.sessionFile, next.binding.phase], [CLOSED, env.resumed.sessionFile, 'read-only']);
  assert.equal(env.binds.length, 1); assert.equal(env.binds[0].sessionFile, env.resumed.sessionFile); assert.equal(env.binds[0].profileId, env.windowId);
  const profile = env.manager.infoProfiles().find(item => item.id === env.windowId);
  assert.deepEqual([profile.conversationId, profile.window.running], [CLOSED, true]);
});

test('any other session change of a window still fails it, and a conversation bound elsewhere blocks the switch', async () => {
  const env = windows();
  await env.manager.refresh();
  const pending = env.sessions.get(env.windowId);
  env.discover([env.resumed]); await env.manager.refresh();
  assert.equal(pending.errorCode, 'PAL_REGISTRY_IDENTITY_MISMATCH'); assert.equal(env.sessions.get(env.windowId), pending); assert.equal(env.binds.length, 0);

  const blocked = windows();
  await blocked.manager.refresh();
  const waiting = blocked.sessions.get(blocked.windowId);
  // The closed conversation is still bound to a window whose process is not proven gone.
  blocked.live.set('pal-cli-lab--' + 'b'.repeat(24), { id: 'pal-cli-lab--' + 'b'.repeat(24), mode: 'console-input', binding: pick({ ...blocked.resumed, pid: 444, createdAt: '134000000000000444' }), approvedConsolePids: [444] });
  waiting.resume = { sessionId: CLOSED, state: 'accepted' };
  blocked.discover([blocked.resumed]); await blocked.manager.refresh();
  assert.equal(blocked.sessions.get(blocked.windowId), waiting); assert.equal(waiting.closed, false); assert.equal(blocked.binds.length, 0);
  const account = blocked.manager.infoProfiles().find(item => item.id === 'pal-cli-lab');
  assert.equal(account.errorCode, 'CLAUDE_WINDOW_CONFLICT');
});

test('the bridge lists an account\'s closed conversations only on its exact read-only route', async t => {
  const env = await tree(t);
  await fs.mkdir(path.join(env.root, '.aimix-lab', 'resume'), { recursive: true }); await fs.mkdir(path.join(env.root, '.aimix-local'));
  const calls = [], refreshes = [];
  const presets = { refresh: async options => { refreshes.push(options || null); }, has: () => false, infoProfiles: () => [], assertAvailable: () => {}, close: async () => {},
    conversations: async (account, options) => { calls.push([account, options]); return { conversations: [{ sessionId: CLOSED, title: 'Closed task' }], truncated: false }; } };
  const lifecycleManager = { status: async () => ({ applications: [] }), startOptions: id => ({ id, desktopPath: env.desktop + path.sep, defaultProjectPath: env.fallback,
    ...(id === 'claude-xx' ? { projectSelection: 'existing-desktop' } : {}) }), shutdown: async () => {} };
  const app = createBridgeServer({ projectRoot: env.root, directory: path.join(env.root, '.aimix-lab', 'resume'), productionWorkspace: true, lifecycleManager,
    createPresetManager: () => presets, createCodexReconnectManager: () => ({ refresh: async () => {}, close: async () => {} }),
    createSystemAlerts: () => ({ start() {}, async close() {} }), createQuotaReminders: () => ({ async start() {}, async close() {}, observe() {} }) });
  const origin = await app.listen(0);
  t.after(() => app.close());
  assert.equal((await fetch(origin + '/api/apps/pal-cli-lab/conversations')).status, 403);
  const listed = await (await fetch(origin + '/api/apps/claude-xx/conversations')).json();
  assert.deepEqual(listed.conversations.map(item => item.sessionId), [CLOSED]); assert.equal(listed.id, 'claude-xx');
  assert.deepEqual(calls, [['claude-xx', { desktopPath: env.desktop + path.sep, defaultProject: env.fallback, projectSelection: 'existing-desktop' }]]);
  assert.ok(refreshes.length >= 1, 'running windows are discovered before they are left out of the list');
  assert.equal((await fetch(origin + '/api/apps/claude-xx/conversations?all=1')).status, 405);
  assert.equal((await fetch(origin + '/api/apps/codex-desktop/conversations')).status, 404);
  assert.equal((await fetch(origin + '/api/apps/claude-xx/conversations', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status, 405);
});
