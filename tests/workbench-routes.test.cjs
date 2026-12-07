'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const http = require('node:http');
const https = require('node:https');
const { EventEmitter } = require('node:events');
const { spawnSync } = require('node:child_process');
const { createBridgeServer } = require('../bridge/server.cjs');
const { ClaudeWindowManager } = require('../bridge/claude-window-manager.cjs');
const { readAttachmentBody } = require('../bridge/attachments.cjs');
const { createGateway } = require('../gateway/server.cjs');
const { DeviceStore } = require('../gateway/device-store.cjs');

const PROJECT = path.resolve(__dirname, '..');
const base = path.join(__dirname, '.tmp');
const THREAD = '22222222-2222-4222-8222-222222222222', CODEX = 'codex-' + THREAD;
const WINDOW = 'claude-xx--' + 'a'.repeat(24);
const preset = { profileId: 'claude-xx', label: 'XX 专线', executable: 'D:\\ClaudeCode-XX-Independent\\bin\\claude.exe',
  configDir: 'D:\\ClaudeCode-XX-Independent\\profile\\config', pythonPath: 'D:\\Python\\python.exe', defaultPath: 'D:\\ClaudeCode-XX-Independent\\projects', cliOnly: true, autoBind: true };
const hasGit = spawnSync('git', ['--version']).status === 0;

async function project(t) {
  await fs.mkdir(base, { recursive: true });
  const root = await fs.mkdtemp(path.join(base, 'workbench-routes-'));
  await fs.mkdir(path.join(root, '.aimix-lab', 'routes'), { recursive: true }); await fs.mkdir(path.join(root, '.aimix-local'));
  t.after(async () => {
    const real = await fs.realpath(root), relative = path.relative(await fs.realpath(base), real);
    assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative));
    await fs.rm(real, { recursive: true, force: true });
  });
  return root;
}

function git(cwd, ...args) {
  const result = spawnSync('git', ['-c', 'core.hooksPath=', '-c', 'commit.gpgsign=false', '-c', 'user.name=AImix Test', '-c', 'user.email=test@example.invalid', ...args],
    { cwd, encoding: 'utf8', windowsHide: true, timeout: 15000 });
  assert.equal(result.status, 0, result.stderr);
}

async function bridge(t, root, { cwd = null, usage = null } = {}) {
  const observed = [];
  const session = new EventEmitter();
  Object.assign(session, { entry: { cwd }, protected: false, async pump() {}, readEvents: () => ({ events: [], cursor: 0 }),
    info: () => ({ id: CODEX, threadId: THREAD, source: 'codex-desktop-ipc', provider: 'codex', kind: 'real', status: 'read-only', executionStatus: 'idle',
      capabilities: { read: true }, control: { available: false, kind: 'codex-desktop', mode: 'direct', state: 'ready' } }) });
  const codex = { sessions: new Map([[CODEX, session]]), async initialize() {}, async close() {}, get(id) { return this.sessions.get(id); },
    infoProfiles() { return [session.info()]; }, async usage() { return usage; } };
  const presets = { refresh: async () => {}, has: id => id === WINDOW, infoProfiles: () => [], assertAvailable: () => {}, close: async () => {}, windowProject: () => cwd };
  const app = createBridgeServer({ projectRoot: root, directory: path.join(root, '.aimix-lab', 'routes'), productionWorkspace: true,
    codexConfig: { enabled: true }, createCodexManager: () => codex, createPresetManager: () => presets,
    createCodexReconnectManager: () => ({ refresh: async () => {}, close: async () => {} }),
    createSystemAlerts: () => ({ start() {}, async close() {} }),
    createQuotaReminders: () => ({ async start() {}, async close() {}, observe: (...args) => { observed.push(args); } }),
    attachmentsRoot: path.join(root, 'attachments') });
  const origin = await app.listen(0);
  t.after(() => app.close());
  return { origin, boot: await (await fetch(origin + '/api/bootstrap')).json(), observed };
}

test('bridge serves read-only system status and the bound folder\'s git changes, and feeds quota reminders only from reads', { skip: !hasGit }, async t => {
  const root = await project(t), repo = path.join(root, 'repo'); await fs.mkdir(repo);
  git(repo, 'init', '-q'); await fs.writeFile(path.join(repo, 'tracked.txt'), 'one\n'); git(repo, 'add', '.'); git(repo, 'commit', '-q', '-m', 'base');
  await fs.writeFile(path.join(repo, 'tracked.txt'), 'two\n');
  const usage = { available: true, source: 'codex-account', checkedAt: 1, windows: [{ id: 'codex:primary', remainingPercent: 4, resetsAt: Date.now() + 3600000 }] };
  const env = await bridge(t, root, { cwd: repo, usage });
  const system = await (await fetch(env.origin + '/api/system')).json();
  assert.equal(system.instanceId, env.boot.instanceId);
  assert.deepEqual(system.alerts.map(item => item.code), ['certificate-unavailable', 'runtime-unavailable']);
  assert.equal((await fetch(env.origin + '/api/system?debug=1')).status, 405);
  for (const id of [WINDOW, CODEX]) {
    const changes = await (await fetch(env.origin + '/api/profiles/' + id + '/changes')).json();
    assert.equal(changes.profileId, id); assert.equal(changes.repository, true);
    assert.deepEqual(changes.files.map(item => item.status + item.path), [' Mtracked.txt']); assert.match(changes.diff, /\+two/);
  }
  assert.equal((await fetch(env.origin + '/api/profiles/' + WINDOW + '/changes?path=C:/')).status, 405);
  assert.equal((await fetch(env.origin + '/api/profiles/claude-xx--' + 'b'.repeat(24) + '/changes')).status, 403);
  assert.equal((await fetch(env.origin + '/api/profiles/lab-claude/changes')).status, 403);
  for (const id of ['claude-spare', 'claude-spare--' + 'a'.repeat(24), 'claude-moss', 'claude-desktop']) {
    assert.equal((await fetch(env.origin + '/api/profiles/' + id + '/changes')).status, 403);
  }
  assert.equal((await fetch(env.origin + '/api/profiles/' + WINDOW + '/changes', { method: 'POST',
    headers: { 'content-type': 'application/json', 'x-aimix-csrf': env.boot.csrfToken }, body: '{}' })).status, 405);
  assert.deepEqual(env.observed, [], 'nothing is read for reminders until the user reads usage');
  assert.equal((await fetch(env.origin + '/api/codex/usage')).status, 200);
  assert.deepEqual(env.observed, [['codex', usage]]);
});

test('bridge stores an attachment only with the page CSRF, as a raw file body, and refuses executables', async t => {
  const root = await project(t), env = await bridge(t, root);
  const upload = (name, body, headers = {}) => fetch(env.origin + '/api/attachments', { method: 'POST',
    headers: { 'content-type': 'application/octet-stream', 'x-aimix-filename': encodeURIComponent(name), 'x-aimix-csrf': env.boot.csrfToken, ...headers }, body });
  assert.equal((await upload('a.txt', 'x', { 'x-aimix-csrf': 'wrong' })).status, 403);
  assert.equal((await upload('a.txt', '{"x":1}', { 'content-type': 'application/json' })).status, 415);
  assert.equal((await upload('setup.exe', 'MZ')).status, 415);
  assert.equal((await fetch(env.origin + '/api/attachments')).status, 405);
  const saved = await upload('说明.txt', Buffer.from('附件内容'));
  assert.equal(saved.status, 201);
  const result = await saved.json();
  assert.ok(result.path.startsWith(path.join(root, 'attachments') + path.sep), result.path);
  assert.equal(await fs.readFile(result.path, 'utf8'), '附件内容'); assert.equal(result.instanceId, env.boot.instanceId);
});

test('the attachment reader stops at 4 MB and accepts only a raw file body', async () => {
  const request = (chunks, headers = {}) => Object.assign((async function* () { for (const chunk of chunks) yield chunk; })(),
    { headers: { 'content-type': 'application/octet-stream', ...headers } });
  await assert.rejects(readAttachmentBody(request([Buffer.alloc(3 * 1024 * 1024), Buffer.alloc(1024 * 1024 + 1)])), { code: 'ATTACHMENT_TOO_LARGE' });
  await assert.rejects(readAttachmentBody(request([], { 'content-length': String(5 * 1024 * 1024) })), { code: 'ATTACHMENT_TOO_LARGE' });
  await assert.rejects(readAttachmentBody(request([Buffer.from('x')], { 'content-type': 'text/plain' })), { code: 'ATTACHMENT_CONTENT_TYPE' });
  assert.equal((await readAttachmentBody(request([Buffer.from('ab'), Buffer.from('c')]))).toString(), 'abc');
});

test('a window\'s project folder is offered only for a running, bound and unrevoked window', () => {
  const sessions = new Map(), manager = new ClaudeWindowManager({ projectRoot: PROJECT, presets: [preset], sessions, controls: new Map(), createSession: () => null });
  manager.windows.set(WINDOW, { id: WINDOW, binding: {}, running: true, cwd: 'D:\\Desktop\\sample' });
  assert.equal(manager.windowProject(WINDOW), 'D:\\Desktop\\sample');
  manager.windows.get(WINDOW).cwd = null; sessions.set(WINDOW, { info: () => ({ project: { path: 'D:\\Desktop\\moved' } }) });
  assert.equal(manager.windowProject(WINDOW), 'D:\\Desktop\\moved');
  sessions.clear(); assert.throws(() => manager.windowProject(WINDOW), { code: 'PROJECT_UNAVAILABLE' });
  manager.windows.get(WINDOW).running = false; assert.throws(() => manager.windowProject(WINDOW), { code: 'CLAUDE_WINDOW_NOT_FOUND' });
  Object.assign(manager.windows.get(WINDOW), { running: true, revoked: true, cwd: 'D:\\x' }); assert.throws(() => manager.windowProject(WINDOW), { code: 'CLAUDE_WINDOW_NOT_FOUND' });
  assert.throws(() => manager.windowProject('claude-xx'), { code: 'CLAUDE_WINDOW_NOT_FOUND' });
});

test('gateway forwards system status, project changes and raw attachments only on their exact routes and with device CSRF for uploads', { timeout: 30000 }, async t => {
  const root = await project(t);
  const key = await fs.readFile(path.join(__dirname, 'fixtures', 'tls-localhost-key.pem'));
  const cert = await fs.readFile(path.join(__dirname, 'fixtures', 'tls-localhost-cert.pem'));
  const calls = [];
  const backend = http.createServer(async (request, response) => {
    const chunks = []; for await (const chunk of request) chunks.push(chunk);
    calls.push({ method: request.method, path: request.url, headers: { ...request.headers }, body: Buffer.concat(chunks) });
    response.writeHead(request.url === '/api/attachments' ? 201 : 200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify(request.url === '/api/bootstrap' ? { mode: 'lab', instanceId: 'synthetic', csrfToken: 'synthetic-page-csrf', profiles: [] } : { ok: true, instanceId: 'synthetic' }));
  });
  await new Promise(resolve => backend.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => backend.close(resolve)));
  const store = new DeviceStore({ projectRoot: root });
  const gateway = createGateway({ projectRoot: PROJECT, publicOrigin: 'https://localhost', backendPort: backend.address().port, key, cert, store });
  await gateway.listen(0);
  t.after(() => gateway.close());
  const port = gateway.server.address().port;
  const request = (target, { method = 'GET', headers = {}, body, contentLength } = {}) => new Promise((resolve, reject) => {
    const bytes = body === undefined ? undefined : Buffer.from(body);
    const req = https.request({ hostname: '127.0.0.1', port, servername: 'localhost', ca: cert, path: target, method, agent: false,
      headers: { Host: 'localhost', ...(bytes ? { 'Content-Length': contentLength ?? bytes.length } : {}), ...headers } }, response => {
      const chunks = []; response.on('data', chunk => chunks.push(chunk));
      response.once('end', () => { let parsed = null; try { parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch {} resolve({ status: response.statusCode, body: parsed }); req.destroy(); });
    });
    req.once('error', error => { if (error.code !== 'ECONNRESET' && error.code !== 'EPIPE') reject(error); });
    req.setTimeout(8000, () => req.destroy(new Error('request timeout')));
    if (contentLength !== undefined) req.flushHeaders(); else req.end(bytes);
  });
  const issued = await store.mintPairing({ label: '路由测试' });
  const paired = await new Promise((resolve, reject) => {
    const data = Buffer.from(JSON.stringify({ code: issued.code, label: '路由测试' }));
    const req = https.request({ hostname: '127.0.0.1', port, servername: 'localhost', ca: cert, path: '/gateway/pair', method: 'POST', agent: false,
      headers: { Host: 'localhost', Origin: 'https://localhost', 'Content-Type': 'application/json', 'Content-Length': data.length } }, response => {
      response.resume(); response.once('end', () => resolve(response.headers['set-cookie'].find(value => value.startsWith('__Host-aimix_device=')).split(';')[0]));
    });
    req.once('error', reject); req.end(data);
  });
  const boot = await request('/api/bootstrap', { headers: { Cookie: paired } });
  const device = boot.body.gateway.csrfToken;
  const read = target => request(target, { headers: { Cookie: paired } });
  assert.equal((await read('/api/system')).status, 200);
  assert.equal((await read('/api/system?x=1')).status, 405);
  assert.equal((await read('/api/profiles/' + WINDOW + '/changes')).status, 200);
  assert.equal((await read('/api/profiles/' + CODEX + '/changes')).status, 200);
  assert.equal((await read('/api/profiles/lab-claude/changes')).status, 405);
  assert.equal((await read('/api/profiles/' + WINDOW + '/changes?path=x')).status, 400);
  assert.equal((await read('/api/attachments')).status, 405);
  assert.equal((await read('/api/apps/claude-xx/conversations')).status, 200);
  assert.equal((await read('/api/apps/claude-xx/conversations?all=1')).status, 405);
  const beforeRetiredReads = calls.length;
  for (const id of ['claude-spare', 'claude-spare--' + 'a'.repeat(24), 'claude-moss', 'claude-desktop']) {
    assert.equal((await read('/api/apps/' + id + '/conversations')).status, 403);
    assert.equal((await read('/api/profiles/' + id + '/changes')).status, 403);
  }
  assert.equal(calls.length, beforeRetiredReads, 'retired read routes never reach the backend');
  assert.equal((await read('/api/apps/codex-desktop/conversations')).status, 404);
  assert.equal((await read('/api/profiles/' + WINDOW + '/resume')).status, 405);
  const write = { Cookie: paired, Origin: 'https://localhost', 'X-AImix-Device-CSRF': device, 'X-AImix-CSRF': 'synthetic-page-csrf' };
  const resume = target => request(target, { method: 'POST', headers: { ...write, 'Content-Type': 'application/json' }, body: JSON.stringify({ requestId: 'resume-route-0001', sessionId: THREAD }) });
  assert.equal((await resume('/api/profiles/' + WINDOW + '/resume')).status, 200);
  assert.equal((await resume('/api/profiles/' + CODEX + '/resume')).status, 405);
  const file = Buffer.from([0, 1, 2, 255]);
  const upload = (headers, body = file, options = {}) => request('/api/attachments', { method: 'POST', headers: { ...write, 'Content-Type': 'application/octet-stream', 'X-AImix-Filename': encodeURIComponent('图 1.png'), ...headers }, body, ...options });
  assert.equal((await upload({ 'X-AImix-Device-CSRF': 'wrong' })).status, 403);
  assert.equal((await upload({ 'Content-Type': 'application/json' }, '{}')).status, 415);
  assert.equal((await upload({ 'X-AImix-Filename': 'a b/c' })).status, 400);
  assert.equal((await upload({}, file, { contentLength: 4 * 1024 * 1024 + 1 })).status, 413);
  const accepted = await upload({});
  assert.equal(accepted.status, 201);
  const forwarded = calls.filter(call => call.path === '/api/attachments');
  assert.equal(forwarded.length, 1, 'only the valid upload reaches the bridge');
  assert.equal(forwarded[0].headers['content-type'], 'application/octet-stream');
  assert.equal(forwarded[0].headers['x-aimix-filename'], encodeURIComponent('图 1.png'));
  assert.equal(forwarded[0].headers['x-aimix-csrf'], 'synthetic-page-csrf');
  assert.equal(forwarded[0].headers.cookie, undefined); assert.equal(forwarded[0].headers['x-aimix-device-csrf'], undefined);
  assert.deepEqual(forwarded[0].body, file);
  assert.deepEqual(calls.filter(call => call.path.endsWith('/changes')).map(call => call.method), ['GET', 'GET']);
  assert.deepEqual(calls.filter(call => call.path.endsWith('/conversations')).map(call => call.method), ['GET']);
  const resumed = calls.filter(call => call.path.endsWith('/resume'));
  assert.deepEqual(resumed.map(call => [call.method, call.path]), [['POST', '/api/profiles/' + WINDOW + '/resume']]);
  assert.deepEqual(JSON.parse(resumed[0].body.toString('utf8')), { requestId: 'resume-route-0001', sessionId: THREAD });
});
