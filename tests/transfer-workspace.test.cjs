'use strict';

// Where a transferred task continues when its conversation was not opened in a
// desktop project: the project its records point to, or the target's own
// default place. Synthetic folders, windows and AI stand-ins only.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { TransferManager } = require('../bridge/task-transfer.cjs');
const { detectProject, detectionScores, windowsPath } = require('../bridge/transfer-workspace.cjs');
const { BridgeError } = require('../bridge/errors.cjs');

const PAL_SOURCE = 'pal-cli-lab--111111111111111111111111';
const SID = '11111111-1111-4111-8111-111111111111';
const TID = '22222222-2222-4222-8222-222222222222';
const CID = '33333333-3333-4333-8333-333333333333';
const error = (code, uncertain = false) => Object.assign(new BridgeError(code, code, 409), { uncertain });
const msys = value => '/' + value[0].toLowerCase() + value.slice(2).replace(/\\/g, '/');
let sequence = 0;
const activity = (id, details, { kind = 'tool', status = 'completed', title = '工具' } = {}) =>
  ({ type: 'activity', timestamp: Date.now(), activity: { id, kind, title, status, summary: '', details } });

async function temporary(t, prefix = 'aimix-workspace-test-') {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), prefix)));
  t.after(async () => {
    const relative = path.relative(await fs.realpath(os.tmpdir()), root);
    assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative));
    assert.ok(path.basename(root).startsWith(prefix));
    await fs.rm(root, { recursive: true, force: true });
  });
  return root;
}

async function fixture(t, { codexProjects = null, sourceProject = null, xxDesktopProjects = false } = {}) {
  const root = await temporary(t);
  const desktop = path.join(root, 'Desktop'), project = path.join(desktop, 'RealProject');
  // Named like the real Pal installation, so its files count as an account's own.
  const palHome = path.join(root, 'ClaudeStrictLocal', 'account-main', 'projects'), xxHome = path.join(root, 'xx-home');
  const memory = path.join(root, 'ClaudeStrictLocal', 'account-main', 'config', 'memory', 'note.md');
  for (const folder of [path.join(root, '.aimix-local'), path.join(project, 'src'), palHome, xxHome, path.dirname(memory)]) await fs.mkdir(folder, { recursive: true });
  const state = { time: Date.now(), sourceRunning: true, targetRunning: false, sourceStatus: 'idle', targetProject: null, targetAccount: 'claude-xx',
    sourceProject: sourceProject === 'project' ? project : palHome, lastAction: null };
  const calls = [];
  const history = [{ type: 'message', role: 'user', text: '学习这个项目，然后接着改。', timestamp: state.time },
    activity('read-1', { tool: 'Read', description: path.join(project, 'README.md') }, { status: 'started' }),
    activity('read-1', { tool: 'Read', description: path.join(project, 'README.md') }),
    activity('edit-1', { tool: 'Edit', description: path.join(project, 'src', 'app.js'), files: [{ path: path.join(project, 'src', 'app.js'), operation: 'update' }] }, { kind: 'file-change', title: '修改文件' }),
    activity('memory-1', { tool: 'Write', description: memory, files: [{ path: memory, operation: 'write' }] }, { kind: 'file-change', title: '写入文件' }),
    activity('cmd-1', { tool: 'Bash', command: 'cd "' + msys(project) + '" && git status' })];
  const source = { history,
    info: () => ({ conversationId: SID, executionStatus: state.sourceStatus, capabilities: { read: true, stop: true },
      control: { mode: 'direct', state: 'ready', effort: { level: 'high', confirmed: true } }, project: { path: state.sourceProject } }),
    pump: async () => {}, stop: async input => { calls.push(['stop', input]); state.sourceStatus = 'idle'; return { acknowledged: true }; } };
  const targetId = () => state.targetAccount + '--' + '2'.repeat(24);
  const target = { history: [],
    info: () => ({ conversationId: TID, executionStatus: 'idle', capabilities: { read: true, write: true },
      control: { mode: 'direct', state: 'ready', firstTranscriptPending: true, lastAction: state.lastAction }, project: { path: state.targetProject } }),
    pump: async () => {},
    command: async input => ({ requestId: input.requestId, code: 'EFFORT_CHANGED', acknowledged: true, applied: true, effort: { level: input.level } }),
    send: async (text, requestId) => { calls.push(['send', { text, requestId }]); state.lastAction = { requestId, state: 'confirmed' }; return { requestId, action: 'send', acknowledged: true }; } };
  const windows = {
    profile: id => id === PAL_SOURCE ? { window: { running: state.sourceRunning }, windowId: '111111', projectPath: state.sourceProject } :
      id === targetId() && state.targetRunning ? { window: { running: true }, windowId: '222222', projectPath: state.targetProject } : null,
    windowProject: id => id === PAL_SOURCE ? state.sourceProject : state.targetProject,
    windowTarget: () => ({ sessionId: SID, target: { pid: 11, createdAt: '1234', exe: 'fixture.exe' }, consolePids: [11] }),
    hasAccount: id => id === 'pal-cli-lab' || id === 'claude-xx',
    refresh: async () => {}, findWindow: account => state.targetRunning && account === state.targetAccount ? targetId() : null
  };
  const lifecycle = {
    startOptions: async account => account === 'claude-xx' ? { projectSelection: xxDesktopProjects ? 'existing-desktop' : 'fixed', defaultProjectPath: xxHome,
      ...(xxDesktopProjects ? { desktopPath: desktop + path.sep } : {}) } :
      { desktopPath: desktop + path.sep, defaultProjectPath: palHome },
    status: async () => ({ applications: [{ id: 'pal-cli-lab', canStart: true, state: 'running' }, { id: 'claude-xx', canStart: true, state: 'running' }] }),
    closeWindow: async (id, input) => { calls.push(['close', { id, ...input }]); state.sourceRunning = false; return { code: 'WINDOW_CLOSED' }; },
    start: async (id, input) => {
      calls.push(['start', { id, ...input }]);
      state.targetAccount = id; state.targetRunning = true;
      state.targetProject = ['desktop', 'existing-desktop'].includes(input.project?.mode) ? path.join(desktop, input.project.name) : id === 'claude-xx' ? xxHome : palHome;
      return { code: 'APP_STARTING' };
    },
    startedWindow: async () => ({ state: 'running', window: { pid: 22, createdAt: '2345', exe: 'fixture.exe' } })
  };
  const codex = { projects: new Map((codexProjects || [{ id: 'project-real', cwd: project }]).map(item => [item.id, { ...item, cwd: item.cwd === 'home' ? palHome : item.cwd }])),
    catalog: async () => ({ available: true, canCreate: true }),
    create: async input => { calls.push(['create', input]); return { threadId: CID }; }, get: () => null };
  const options = { projectRoot: root, attachmentsRoot: path.join(root, 'attachments'), desktopPath: desktop,
    getSession: id => id === PAL_SOURCE ? source : id === targetId() && state.targetRunning ? target : null,
    windows, lifecycle, getCodex: () => codex, checkProject: async () => ({ selectable: true }),
    readChanges: async folder => { calls.push(['changes', folder]); return { available: true, repository: true, branch: 'main', files: [] }; },
    now: () => state.time, wait: async () => { state.time += 10; }, pollMs: 1, stopWaitMs: 30, startWaitMs: 30, inputWaitMs: 30, confirmWaitMs: 30 };
  const manager = new TransferManager(options);
  const request = extra => ({ requestId: 'workspace-request-' + (++sequence), sourceProfileId: PAL_SOURCE, sourceConversationId: SID, effort: 'none', ...extra });
  const run = async input => { await manager.start(input); await manager.running; return manager.status(input.requestId); };
  return { root, desktop, project, palHome, xxHome, memory, state, source, target, lifecycle, codex, calls, options, manager, request, run };
}
const places = target => target.workspaces.map(item => [item.id, item.available, item.reasonCode]);

test('a Pal conversation in its own default folder can now go to XX and to Codex, each at a place it can open', async t => {
  const f = await fixture(t);
  const plan = await f.manager.options(PAL_SOURCE);
  assert.deepEqual(plan.source.detected, { path: f.project, name: 'RealProject' });
  const [pal, xx, codex] = plan.targets;
  assert.equal(pal.reasonCode, 'TRANSFER_SAME_ACCOUNT'); assert.equal(pal.available, false);
  assert.equal(xx.available, true); assert.equal(xx.workspace, 'default');
  assert.deepEqual(places(xx), [['source', false, 'TRANSFER_PROJECT_FIXED'], ['detected', false, 'TRANSFER_PROJECT_FIXED'], ['default', true, undefined]]);
  assert.equal(xx.workspaces[2].label, '它自己的默认文件夹 · xx-home'); assert.equal(xx.workspaces[2].path, f.xxHome);
  assert.equal(codex.available, true); assert.equal(codex.workspace, 'detected');
  assert.deepEqual(places(codex), [['source', false, 'TRANSFER_CODEX_PROJECT_UNKNOWN'], ['detected', true, undefined], ['default', true, undefined]]);
  assert.equal(codex.workspaces[1].label, '对话里用到的项目 · RealProject'); assert.equal(codex.workspaces[2].label, '不挂项目的新对话');
  assert.equal(codex.workspaces[2].path, null);
  assert.deepEqual(f.calls, [], 'reading the options starts, reads and writes nothing');
  await assert.rejects(fs.stat(path.join(f.root, 'attachments')), { code: 'ENOENT' });
  const preview = await f.manager.preview(PAL_SOURCE);
  assert.ok(preview.markdown.includes('项目路径：`' + f.project + '`（AImix 根据上一个 AI 读写过的文件推断）'));
});

test('XX continues in its own default folder; the summary and the relay name the real project and keep account files out', async t => {
  const f = await fixture(t);
  const result = await f.run(f.request({ target: 'claude-xx', workspace: 'default' }));
  assert.equal(result.state, 'completed');
  assert.deepEqual(f.calls.map(call => call[0]), ['changes', 'close', 'start', 'send']);
  assert.equal(f.calls[0][1], f.project, 'the git state is read from the project the work is in');
  assert.deepEqual(f.calls[2][1].project, { mode: 'default' });
  assert.deepEqual(result.target.workspace, { id: 'default', path: f.xxHome });
  assert.deepEqual(result.project, { path: f.project, name: 'RealProject' });
  const summary = await fs.readFile(result.summary.path, 'utf8');
  assert.ok(summary.includes('项目路径：`' + f.project + '`（AImix 根据上一个 AI 读写过的文件推断）'));
  assert.ok(summary.includes('上一个 AI 的窗口开在：`' + f.palHome + '`'));
  assert.ok(summary.includes('修改 `' + path.join('src', 'app.js') + '`'), 'a project file is written relative to the project');
  assert.ok(!summary.includes(f.memory) && !summary.includes('note.md'), 'a file in the account folders is never named');
  assert.match(summary, /另有 1 个文件在上一个 AI 自己的安装或账号目录里，按规定不列出/);
  assert.match(summary, /写入文件 · 已完成 · AI 账号目录里的文件（不列出）/);
  const message = f.calls.at(-1)[1].text;
  assert.ok(message.includes('这个任务的项目在 "' + f.project + '" ，你的窗口不是在这个文件夹里打开的'));
  assert.ok(message.length <= 4000 && !/[\r\n]/.test(message));
  assert.equal(f.manager.origin({ id: 'claude-xx--' + '2'.repeat(24), conversationId: TID }).projectName, 'RealProject');
});

test('project-capable XX receives the detected desktop project using the existing-folder mode', async t => {
  const f = await fixture(t, { xxDesktopProjects: true });
  const xx = (await f.manager.options(PAL_SOURCE)).targets.find(item => item.id === 'claude-xx');
  assert.deepEqual(places(xx), [['source', false, 'TRANSFER_PROJECT_OUTSIDE_DESKTOP'], ['detected', true, undefined], ['default', true, undefined]]);
  const result = await f.run(f.request({ target: 'claude-xx', workspace: 'detected', keepSource: true }));
  assert.equal(result.state, 'completed');
  const call = f.calls.find(item => item[0] === 'start')[1];
  assert.deepEqual(call.project, { mode: 'existing-desktop', name: 'RealProject' });
  assert.equal(f.state.targetProject, f.project);
});

test('Codex continues in the detected project from its list, or in a conversation without a project', async t => {
  const f = await fixture(t);
  const listed = await f.run(f.request({ target: 'codex', workspace: 'detected', keepSource: true }));
  assert.equal(listed.state, 'completed');
  const create = f.calls.find(call => call[0] === 'create')[1];
  assert.equal(create.projectId, 'project-real'); assert.equal(create.title, '转交：RealProject');
  assert.doesNotMatch(create.prompt, /不是在这个文件夹里打开的/, 'it opens in the project itself');
  const g = await fixture(t);
  const projectless = await g.run(g.request({ target: 'codex', workspace: 'default', keepSource: true }));
  assert.equal(projectless.state, 'completed');
  const input = g.calls.find(call => call[0] === 'create')[1];
  assert.equal(Object.hasOwn(input, 'projectId'), false, 'a conversation without a project names none');
  assert.ok(input.prompt.includes('这个任务的项目在 "' + g.project + '"'));
  assert.deepEqual(projectless.target.workspace, { id: 'default', path: null });
});

test('the place is a fixed choice resolved by the bridge, refused before anything is stopped, written or closed', async t => {
  const f = await fixture(t, { codexProjects: [{ id: 'project-home', cwd: 'home' }] });
  await assert.rejects(f.manager.start(f.request({ target: 'codex', workspace: f.project })), { code: 'TRANSFER_WORKSPACE_INVALID' });
  await assert.rejects(f.manager.start(f.request({ target: 'claude-xx', workspace: 'detected' })), { code: 'TRANSFER_PROJECT_FIXED' });
  await assert.rejects(f.manager.start(f.request({ target: 'claude-xx' })), { code: 'TRANSFER_PROJECT_FIXED' }, 'no place still means the source project');
  // Codex can take the source folder itself here, so its "no project" place is
  // not offered; the detected project is not in its list and is never added.
  const plan = await f.manager.options(PAL_SOURCE);
  assert.deepEqual(places(plan.targets[2]), [['source', true, undefined], ['detected', false, 'TRANSFER_CODEX_PROJECT_UNKNOWN']]);
  await assert.rejects(f.manager.start(f.request({ target: 'codex', workspace: 'default' })), { code: 'TRANSFER_WORKSPACE_UNAVAILABLE' });
  assert.deepEqual(f.calls, []); await assert.rejects(fs.stat(path.join(f.root, 'attachments')), { code: 'ENOENT' });
  // Naming the source place explicitly is the same request as naming none.
  const first = f.request({ target: 'codex', keepSource: true });
  assert.equal((await f.run(first)).state, 'completed');
  assert.equal((await f.manager.start({ ...first, workspace: 'source' })).deduplicated, true);
  assert.equal(f.calls.filter(call => call[0] === 'create').length, 1);
  assert.equal(f.calls.find(call => call[0] === 'create')[1].projectId, 'project-home');
});

test('a target window that opens anywhere but the chosen place never receives the relay', async t => {
  const f = await fixture(t), start = f.lifecycle.start;
  f.lifecycle.start = async (...args) => { const result = await start(...args); f.state.targetProject = f.project; return result; };
  const result = await f.run(f.request({ target: 'claude-xx', workspace: 'default' }));
  assert.equal(result.error.code, 'TRANSFER_TARGET_PROJECT_MISMATCH');
  assert.equal(f.calls.some(call => call[0] === 'send'), false);
});

test('a retry after a known failure keeps the detected project and may pick another target and place', async t => {
  const f = await fixture(t), create = f.codex.create;
  f.codex.create = async () => { throw error('TARGET_UNAVAILABLE'); };
  const failed = await f.run(f.request({ target: 'codex', workspace: 'detected' }));
  assert.equal(failed.state, 'failed'); assert.equal(failed.canRetry, true);
  const offered = await f.manager.retryOptions(failed.requestId);
  assert.deepEqual(offered.source.detected, { path: f.project, name: 'RealProject' });
  assert.equal(offered.targets.find(item => item.id === 'claude-xx').workspace, 'default');
  f.codex.create = create; f.calls.length = 0;
  const retried = await f.run({ requestId: 'workspace-retry-2', retryOf: failed.requestId, target: 'claude-xx', workspace: 'default', effort: 'none' });
  assert.equal(retried.state, 'completed'); assert.equal(retried.summary.path, failed.summary.path);
  assert.deepEqual(f.calls.map(call => call[0]), ['start', 'send'], 'the closed source is not closed again and its summary is not rewritten');
  assert.ok(f.calls[1][1].text.includes('这个任务的项目在 "' + f.project + '"'));
  assert.deepEqual(retried.project, { path: f.project, name: 'RealProject' });
});

test('a conversation already in a desktop project is that project: nothing is guessed and earlier transfers look the same', async t => {
  const f = await fixture(t, { sourceProject: 'project' });
  const plan = await f.manager.options(PAL_SOURCE);
  assert.equal(plan.source.detected, null);
  assert.deepEqual(places(plan.targets[2]), [['source', true, undefined]]);
  assert.deepEqual(places(plan.targets[1]), [['source', false, 'TRANSFER_PROJECT_FIXED'], ['default', true, undefined]]);
  const result = await f.run(f.request({ target: 'codex', keepSource: true }));
  assert.equal(result.state, 'completed');
  const summary = await fs.readFile(result.summary.path, 'utf8');
  assert.doesNotMatch(summary, /推断|窗口开在/);
  assert.doesNotMatch(f.calls.find(call => call[0] === 'create')[1].prompt, /你的窗口不是在这个文件夹里打开的/);
});

test('the relay names the project only when the new conversation opens elsewhere, and refuses a project path it cannot quote', () => {
  const { relayMessage } = require('../bridge/transfer-message.cjs');
  const summaryPath = path.resolve('summary.md'), projectPath = path.resolve('Desktop', 'Project');
  const plain = relayMessage({ sourceLabel: 'Claude Pal', summaryPath });
  assert.doesNotMatch(plain, /这个任务的项目在/, 'records from before workspaces read exactly as they did');
  assert.equal(relayMessage({ sourceLabel: 'Claude Pal', summaryPath, projectPath, workdir: projectPath.toUpperCase() + path.sep }), plain);
  assert.match(relayMessage({ sourceLabel: 'Claude Pal', summaryPath, projectPath, workdir: path.resolve('home') }), /这个任务的项目在 ".*Project" ，你的窗口不是在这个文件夹里打开的/);
  assert.match(relayMessage({ sourceLabel: 'Claude Pal', summaryPath, projectPath, workdir: null }), /按完整路径读写项目里的文件/);
  assert.throws(() => relayMessage({ sourceLabel: 'Claude Pal', summaryPath, projectPath: projectPath + '"x', workdir: null }), { code: 'TRANSFER_MESSAGE_INVALID' });
  assert.throws(() => relayMessage({ sourceLabel: 'Claude Pal', summaryPath, projectPath: 'relative', workdir: null }), { code: 'TRANSFER_MESSAGE_INVALID' });
});

test('detection weighs edits over reads over names in commands, counts each call once and needs more than a passing mention', async t => {
  const root = await temporary(t), desktop = path.join(root, 'Desktop'), home = path.join(root, 'home');
  for (const name of ['Edited', 'Read', 'Named', 'Once']) await fs.mkdir(path.join(desktop, name), { recursive: true });
  await fs.mkdir(home);
  const events = [
    activity('e', { tool: 'Edit', files: [{ path: path.join(desktop, 'Edited', 'a.js'), operation: 'update' }] }),
    ...[1, 2, 3].map(index => activity('r' + index, { tool: 'Read', description: path.join(desktop, 'Read', 'f' + index + '.md') })),
    // The same call reported twice is one read.
    activity('r1', { tool: 'Read', description: path.join(desktop, 'Read', 'f1.md') }),
    activity('n1', { tool: 'PowerShell', command: 'Get-ChildItem "' + path.join(desktop, 'Named') + '"; Get-Content ' + path.join(desktop.toUpperCase(), 'Named', 'x.txt') }),
    activity('n2', { tool: 'Bash', command: 'cd ' + msys(path.join(desktop, 'Named')) + ' && ls' }),
    activity('o1', { tool: 'Bash', command: 'ls ' + msys(path.join(desktop, 'Once')) })];
  const scores = detectionScores(events, home, desktop);
  assert.deepEqual(scores.map(item => [item.name, item.score]), [['Edited', 10], ['Read', 6], ['Named', 2], ['Once', 1]]);
  assert.deepEqual(await detectProject({ events, sourcePath: home, desktopPath: desktop }), { path: path.join(desktop, 'Edited'), name: 'Edited', score: 10 });
  assert.equal(await detectProject({ events: events.slice(-1), sourcePath: home, desktopPath: desktop }), null, 'one passing mention is not a project');
  assert.equal(await detectProject({ events, sourcePath: path.join(desktop, 'Read'), desktopPath: desktop }), null, 'a desktop project source is never second-guessed');
  assert.equal(await detectProject({ events, sourcePath: home, desktopPath: null }), null);
  assert.equal(windowsPath('/c/Users/x/Desktop/A', null), 'c:\\Users\\x\\Desktop\\A');
  assert.equal(windowsPath('relative\\file.js', null), null);
});

test('detection skips folders that are gone, links and junctions, and anything that is not directly on the desktop', async t => {
  const root = await temporary(t), desktop = path.join(root, 'Desktop'), home = path.join(root, 'home'), outside = path.join(root, 'Elsewhere');
  await fs.mkdir(path.join(desktop, 'Real'), { recursive: true }); await fs.mkdir(home); await fs.mkdir(outside);
  await fs.symlink(outside, path.join(desktop, 'Linked'), 'junction');
  const edit = (id, file) => activity(id, { tool: 'Edit', files: [{ path: file, operation: 'update' }] });
  const events = [edit('gone', path.join(desktop, 'Gone', 'a.js')), edit('gone2', path.join(desktop, 'Gone', 'b.js')),
    edit('link', path.join(desktop, 'Linked', 'a.js')), edit('link2', path.join(desktop, 'Linked', 'b.js')),
    edit('out', path.join(outside, 'a.js')), edit('out2', path.join(outside, 'b.js')), edit('top', path.join(desktop, 'loose.txt')),
    edit('real', path.join(desktop, 'Real', 'a.js'))];
  assert.deepEqual(await detectProject({ events, sourcePath: home, desktopPath: desktop }), { path: path.join(desktop, 'Real'), name: 'Real', score: 10 });
  assert.equal(await detectProject({ events: events.slice(0, 6), sourcePath: home, desktopPath: desktop }), null);
});
