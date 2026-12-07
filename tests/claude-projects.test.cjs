'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { ClaudeProjectCatalog, preflightProject, commitMovedBinding } = require('../bridge/claude-projects.cjs');
const SESSION = '00000000-0000-4000-8000-000000000555';
const HISTORY = '00000000-0000-4000-8000-000000000666';

async function setup(t) {
  const base = path.join(__dirname, '.tmp');
  await fs.mkdir(base, { recursive: true });
  const root = await fs.mkdtemp(path.join(base, 'claude-projects-'));
  t.after(async () => {
    const real = await fs.realpath(root), relative = path.relative(await fs.realpath(base), real);
    assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative));
    await fs.rm(real, { recursive: true, force: true });
  });
  const current = path.join(root, 'Current'), target = path.join(root, '目标 项目'), configDir = path.join(root, 'account', 'config');
  const currentRecords = path.join(configDir, 'projects', 'original-record-directory');
  const targetRecords = path.join(configDir, 'projects', 'opaque-record-directory');
  for (const dir of [current, target, currentRecords, targetRecords, path.join(configDir, 'sessions'), path.join(root, '.aimix-local')]) await fs.mkdir(dir, { recursive: true });
  const executable = path.join(root, 'account', 'claude.exe'); await fs.writeFile(executable, 'synthetic executable never run');
  const sessionFile = path.join(currentRecords, SESSION + '.jsonl');
  const binding = { profileId: 'pal-cli-lab', phase: 'read-only', pid: 444, createdAt: '134000000000000444', executable, configDir, sessionFile, sessionId: SESSION };
  const registryFile = path.join(configDir, 'sessions', '444.json');
  const record = (cwd, sessionId, text = 'PRIVATE_PROMPT_CANARY') => JSON.stringify({ type: 'user', cwd, sessionId, message: { role: 'user', content: text } }) + '\n';
  await fs.writeFile(sessionFile, record(current, SESSION));
  await fs.writeFile(path.join(targetRecords, HISTORY + '.jsonl'), record(target, HISTORY));
  await fs.writeFile(registryFile, JSON.stringify({ pid: 444, sessionId: SESSION, cwd: current, status: 'idle' }));
  await fs.writeFile(path.join(configDir, '.credentials.json'), 'AUTH_CANARY_MUST_NOT_BE_READ');
  const desktopPath = path.join(root, 'Desktop');
  const catalog = new ClaudeProjectCatalog({ binding, scopeBoundary: root, desktopPath });
  const settings = async (directory, value, name = 'settings.json') => {
    await fs.mkdir(path.join(directory, '.claude'), { recursive: true });
    await fs.writeFile(path.join(directory, '.claude', name), typeof value === 'string' ? value : JSON.stringify(value));
  };
  return { root, current, target, configDir, currentRecords, targetRecords, sessionFile, binding, registryFile, catalog, record, settings, desktopPath };
}

test('catalog shows bounded recorded project metadata with stable opaque account-specific IDs and no prompt content', async t => {
  const env = await setup(t), value = await env.catalog.list();
  assert.equal(value.currentPath, env.current);
  assert.equal(value.defaultPath, env.desktopPath + path.sep);
  assert.equal(value.projects.length, 2);
  assert.equal(value.projects[0].current, true);
  assert.ok(value.projects.every(item => /^project-[a-f0-9]{32}$/.test(item.id) && item.selectable));
  assert.ok(!JSON.stringify(value).includes('CANARY'));
  assert.ok(!JSON.stringify(value).includes('transcriptDirectory'));
  assert.equal(value.truncated, false);
  const target = value.projects.find(item => item.path === env.target);
  assert.equal((await env.catalog.resolve(target.id)).transcriptDirectory, env.targetRecords);
  await assert.rejects(env.catalog.resolve(env.target), { code: 'INVALID_PROJECT_ID' });
  await assert.rejects(env.catalog.resolve('project-' + 'f'.repeat(32)), { code: 'PROJECT_NOT_FOUND' });
  const other = new ClaudeProjectCatalog({ binding: { ...env.binding, profileId: 'claude-spare' }, scopeBoundary: env.root });
  assert.notEqual(other.projectId(env.target), target.id);
});

test('shared ancestor environment does not block a move, but newly loaded environment never leaks values', async t => {
  const env = await setup(t);
  await env.settings(env.root, { env: { HTTPS_PROXY: 'SECRET_PROXY_CANARY' } });
  let result = await env.catalog.list();
  assert.equal(result.projects.find(item => item.path === env.target).selectable, true);
  await env.settings(env.target, { env: { HTTP_PROXY: 'SECRET_TARGET_PROXY_CANARY' } });
  result = await env.catalog.list();
  const project = result.projects.find(item => item.path === env.target);
  assert.equal(project.selectable, false);
  assert.ok(!JSON.stringify(result).includes('SECRET_'));
  await assert.rejects(env.catalog.resolve(project.id), { code: 'PROJECT_ENVIRONMENT_CHANGE' });
});

test('removed local environment and newly introduced ancestor hooks, MCP, plugins and malformed settings block changes', async t => {
  for (const mode of ['old-env', 'ancestor-hook', 'mcp', 'plugin', 'malformed']) {
    const env = await setup(t);
    if (mode === 'old-env') await env.settings(env.current, { env: { NO_PROXY: 'private' } });
    if (mode === 'ancestor-hook') {
      const parent = path.join(env.root, 'Branch'); await fs.mkdir(parent);
      const moved = path.join(parent, 'Nested'); await fs.mkdir(moved);
      await env.settings(parent, { hooks: { SessionStart: [] } });
      assert.equal((await preflightProject(moved, env.current, { scopeBoundary: env.root })).selectable, false);
      continue;
    }
    if (mode === 'mcp') await fs.writeFile(path.join(env.target, '.mcp.json'), JSON.stringify({ mcpServers: { test: { command: 'never-run' } } }));
    if (mode === 'plugin') await fs.mkdir(path.join(env.target, '.claude', 'plugins'), { recursive: true });
    if (mode === 'malformed') await env.settings(env.target, '{ incomplete');
    assert.equal((await preflightProject(env.target, env.current, { scopeBoundary: env.root })).selectable, false, mode);
  }
});

test('safe model/permission settings and empty MCP configuration remain selectable', async t => {
  const env = await setup(t);
  await env.settings(env.target, { model: 'sonnet', permissions: { deny: ['Write'] } });
  await fs.writeFile(path.join(env.target, '.mcp.json'), JSON.stringify({ mcpServers: {} }));
  assert.equal((await preflightProject(env.target, env.current, { scopeBoundary: env.root })).selectable, true);
});

test('linked-worktree common checkout configuration is included without executing Git or shell commands', async t => {
  const env = await setup(t), main = path.join(env.root, 'Main');
  const git = path.join(main, '.git'), worktreeGit = path.join(git, 'worktrees', 'fixture');
  await fs.mkdir(worktreeGit, { recursive: true });
  await fs.writeFile(path.join(worktreeGit, 'commondir'), '../..\n');
  await fs.writeFile(path.join(env.target, '.git'), 'gitdir: ' + worktreeGit + '\n');
  await env.settings(main, { env: { HTTPS_PROXY: 'MUST_NOT_BE_PRINTED' } }, 'settings.local.json');
  assert.equal((await preflightProject(env.target, env.current, { scopeBoundary: env.root })).selectable, false);
});

test('target and settings links are rejected before following untrusted metadata', async t => {
  const env = await setup(t), linked = path.join(env.root, 'Linked');
  try { await fs.symlink(env.target, linked, process.platform === 'win32' ? 'junction' : 'dir'); }
  catch (error) { if (['EACCES', 'EPERM'].includes(error.code)) { t.skip('symlinks unavailable'); return; } throw error; }
  await assert.rejects(preflightProject(linked, env.current, { scopeBoundary: env.root }), { code: 'PROJECT_PATH_UNSAFE' });
  await fs.mkdir(path.join(env.target, '.claude'));
  await fs.symlink(path.join(env.configDir, '.credentials.json'), path.join(env.target, '.claude', 'settings.json'), 'file');
  const list = await env.catalog.list();
  assert.equal(list.projects.find(item => item.path === env.target).selectable, false);
  assert.ok(!JSON.stringify(list).includes('AUTH_CANARY'));
});

test('moved transcript resolution uses the same UUID and registered cwd, never latest or encoded path guesses', async t => {
  const env = await setup(t), targetId = env.catalog.projectId(env.target);
  await assert.rejects(env.catalog.resolveMovedTranscript(targetId), { code: 'PROJECT_MOVE_UNCONFIRMED' });
  const movedFile = path.join(env.targetRecords, SESSION + '.jsonl');
  await fs.rename(env.sessionFile, movedFile);
  await fs.writeFile(env.registryFile, JSON.stringify({ pid: 444, sessionId: SESSION, cwd: env.target, status: 'idle' }));
  // Old cwd in the first transcript record is expected after a native /cd.
  assert.equal(await env.catalog.resolveMovedTranscript(targetId), movedFile);
  await assert.rejects(env.catalog.resolveMovedTranscript(targetId, HISTORY), { code: 'PROJECT_SESSION_MISMATCH' });
  await fs.writeFile(env.sessionFile, env.record(env.current, SESSION));
  await assert.rejects(env.catalog.resolveMovedTranscript(targetId), { code: 'PROJECT_SESSION_AMBIGUOUS' });
});

test('tail metadata supplies recent cwd without exposing or retaining a long conversation', async t => {
  const env = await setup(t), extra = path.join(env.root, 'TailProject'); await fs.mkdir(extra);
  const file = path.join(env.targetRecords, HISTORY + '.jsonl');
  await fs.writeFile(file, env.record(env.target, HISTORY) + env.record(env.target, HISTORY, 'PRIVATE'.repeat(14000)) + env.record(extra, HISTORY));
  const list = await env.catalog.list();
  assert.ok(list.projects.some(item => item.path === extra));
  assert.equal(list.projects.some(item => item.path === env.target), false);
  assert.ok(!JSON.stringify(list).includes('PRIVATE'));
});

test('registry session changes refuse catalog selection and malformed history cannot invent a project', async t => {
  const env = await setup(t);
  await fs.writeFile(path.join(env.targetRecords, HISTORY + '.jsonl'), env.record(env.target, SESSION));
  assert.equal((await env.catalog.list()).projects.length, 1);
  await fs.writeFile(env.registryFile, JSON.stringify({ pid: 444, sessionId: HISTORY, cwd: env.current }));
  await assert.rejects(env.catalog.list(), { code: 'PROJECT_REGISTRY_CHANGED' });
});

test('explicit local-path preview issues an in-session ID only after validation and rechecks settings at selection', async t => {
  const env = await setup(t), added = path.join(env.root, '新项目 空格 & 标记'); await fs.mkdir(added);
  const id = env.catalog.projectId(added);
  await assert.rejects(env.catalog.resolve(id), { code: 'PROJECT_NOT_FOUND' });
  const project = await env.catalog.preview(added);
  assert.equal(project.id, id); assert.equal(project.path, added);
  assert.equal((await env.catalog.resolve(id)).path, added);
  assert.ok((await env.catalog.list()).projects.some(item => item.id === id));
  const restarted = new ClaudeProjectCatalog({ binding: env.binding, scopeBoundary: env.root });
  await assert.rejects(restarted.resolve(id), { code: 'PROJECT_NOT_FOUND' });
  await env.settings(added, { env: { HTTPS_PROXY: 'do-not-print' } });
  await assert.rejects(env.catalog.resolve(id), { code: 'PROJECT_ENVIRONMENT_CHANGE' });
  await assert.rejects(env.catalog.preview('\\\\example.invalid\\share'), { code: 'PROJECT_PATH_INVALID' });
  await assert.rejects(env.catalog.preview(added + '\nnext'), { code: 'PROJECT_PATH_INVALID' });
});

test('moved binding commit changes only the selected source and refuses stale concurrent binding', { skip: process.platform !== 'win32' }, async t => {
  const env = await setup(t), file = path.join(env.targetRecords, SESSION + '.jsonl');
  await fs.writeFile(file, env.record(env.target, SESSION));
  const readPath = path.join(env.root, '.aimix-local/read-sources.json'), controlPath = path.join(env.root, '.aimix-local/control-sources.json');
  const other = { id: 'codex-local', provider: 'codex', mode: 'read-only', marker: 'preserve' };
  await fs.writeFile(readPath, JSON.stringify({ version: 1, sources: [other, { id: 'pal-cli-lab', provider: 'claude', mode: 'read-only', binding: env.binding }] }));
  await fs.writeFile(controlPath, JSON.stringify({ version: 1, sources: [{ id: 'pal-cli-lab', mode: 'console-input', binding: env.binding, approvedConsolePids: [444, 445] }] }));
  const next = await commitMovedBinding(env.root, env.binding, file);
  assert.equal(next.sessionFile, file);
  const read = JSON.parse(await fs.readFile(readPath, 'utf8')), control = JSON.parse(await fs.readFile(controlPath, 'utf8'));
  assert.deepEqual(read.sources[0], other);
  assert.deepEqual(read.sources[1].binding, control.sources[0].binding);
  assert.equal(read.sources[1].binding.pid, env.binding.pid);
  await assert.rejects(commitMovedBinding(env.root, env.binding, file), { code: 'CONFIG_CHANGED' });
});

test('interrupted second binding commit fails closed and an explicit bind can repair the exact moved session without input', { skip: process.platform !== 'win32' }, async t => {
  const { validateControlSources } = require('../bridge/control-sources.cjs');
  const { bindClaudeControl } = require('../tools/bind-claude-control.cjs');
  const env = await setup(t), moved = path.join(env.targetRecords, SESSION + '.jsonl');
  await fs.rename(env.sessionFile, moved);
  const readPath = path.join(env.root, '.aimix-local/read-sources.json'), controlPath = path.join(env.root, '.aimix-local/control-sources.json');
  await fs.writeFile(readPath, JSON.stringify({ version: 1, sources: [{ id: 'pal-cli-lab', provider: 'claude', mode: 'read-only', binding: env.binding }] }));
  await fs.writeFile(controlPath, JSON.stringify({ version: 1, sources: [{ id: 'pal-cli-lab', mode: 'console-input', binding: env.binding, approvedConsolePids: [444, 445] }] }));
  const rename = fs.rename;
  fs.rename = async (from, to) => {
    if (to === controlPath) throw Object.assign(new Error('synthetic interrupted commit'), { code: 'EACCES' });
    return rename(from, to);
  };
  try { await assert.rejects(commitMovedBinding(env.root, env.binding, moved), { code: 'EACCES' }); }
  finally { fs.rename = rename; }
  let read = JSON.parse(await fs.readFile(readPath, 'utf8')), control = JSON.parse(await fs.readFile(controlPath, 'utf8'));
  assert.equal(read.sources[0].binding.sessionFile, moved);
  assert.equal(control.sources[0].binding.sessionFile, env.sessionFile);
  assert.throws(() => validateControlSources(control.sources, read.sources), { code: 'INVALID_CONTROL_SOURCE' });
  assert.equal((await fs.readdir(path.join(env.root, '.aimix-local'))).some(name => name.endsWith('.lock') || name.endsWith('.tmp')), false);
  const calls = [];
  const repaired = await bindClaudeControl({ projectRoot: env.root, profileId: 'pal-cli-lab', pid: 444,
    executable: env.binding.executable, configDir: env.configDir, sessionFile: moved, approvedConsolePids: [444, 445], apply: true }, {
    readRegistry: async () => ({ pid: 444, sessionId: SESSION, status: 'idle' }),
    invokeNative: async request => { calls.push(request.operation); return { ok: true, code: request.operation === 'identify' ? 'IDENTIFY_OK' : 'PROBE_OK',
      pid: 444, identity: { exe: env.binding.executable, createdAt: env.binding.createdAt }, consolePids: [444, 445] }; }
  });
  assert.equal(repaired.written, true);
  assert.deepEqual(calls, ['identify', 'probe']);
  read = JSON.parse(await fs.readFile(readPath, 'utf8')); control = JSON.parse(await fs.readFile(controlPath, 'utf8'));
  assert.equal(validateControlSources(control.sources, read.sources).length, 1);
});

test('reader relocation preserves sequence and a partial line, and refuses a same-UUID replacement file', async t => {
  const { createTranscriptReader } = require('../bridge/transcripts.cjs');
  const env = await setup(t), moved = path.join(env.targetRecords, SESSION + '.jsonl');
  const reader = createTranscriptReader({ root: path.join(env.configDir, 'projects'), file: env.sessionFile, provider: 'claude', sourceId: 'pal-cli-lab' });
  try {
    const before = await reader.readNew();
    assert.deepEqual(before.events.map(event => event.seq), [1]);
    const second = env.record(env.target, SESSION, 'second after move');
    const split = Math.floor(second.length / 2);
    await fs.appendFile(env.sessionFile, second.slice(0, split));
    assert.equal((await reader.readNew()).events.length, 0);
    await fs.rename(env.sessionFile, moved);
    await reader.relocate(moved);
    await fs.appendFile(moved, second.slice(split));
    const after = await reader.readNew();
    assert.equal(after.reset, false);
    assert.deepEqual(after.events.map(event => [event.seq, event.text]), [[2, 'second after move']]);
    assert.equal((await reader.readNew()).events.length, 0);
    const impostorDir = path.join(env.configDir, 'projects', 'same-uuid-impostor'); await fs.mkdir(impostorDir);
    const impostor = path.join(impostorDir, SESSION + '.jsonl'); await fs.copyFile(moved, impostor);
    await assert.rejects(reader.relocate(impostor), { code: 'RELOCATION_IDENTITY_MISMATCH' });
    assert.equal((await reader.readNew()).events.length, 0);
  } finally { await reader.close(); }
});
