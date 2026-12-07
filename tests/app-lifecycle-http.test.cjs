'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { createBridgeServer } = require('../bridge/server.cjs');

async function setup(t, lifecycleManager, productionWorkspace = false) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'aimix-lifecycle-http-')));
  const app = createBridgeServer({ projectRoot: root, directory: path.join(root, '.aimix-lab', 'run'), lifecycleManager, productionWorkspace });
  const origin = await app.listen(0), bootstrap = await fetch(origin + '/api/bootstrap').then(r => r.json());
  t.after(async () => {
    await app.close();
    const relative = path.relative(await fs.realpath(os.tmpdir()), root);
    assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative));
    assert.match(path.basename(root), /^aimix-lifecycle-http-/); await fs.rm(root, { recursive: true, force: true });
  });
  const request = async (route, { method = 'GET', data, csrf = bootstrap.csrfToken, origin: claimedOrigin } = {}) => {
    const res = await fetch(origin + route, { method, headers: { ...(data === undefined ? {} : { 'content-type': 'application/json' }),
      'x-aimix-csrf': csrf, ...(claimedOrigin ? { origin: claimedOrigin } : {}) }, body: data === undefined ? undefined : JSON.stringify(data) });
    return { status: res.status, body: await res.json() };
  };
  return { app, request, bootstrap };
}

test('unconfigured lifecycle returns an empty catalogue and cannot start or close an application', async t => {
  const env = await setup(t, null);
  const state = await env.request('/api/apps');
  assert.equal(state.status, 200); assert.deepEqual(state.body.applications, []); assert.equal(state.body.instanceId, env.bootstrap.instanceId);
  assert.equal((await env.request('/api/apps/pal-cli-lab/start', { method: 'POST', data: { requestId: 'unconfigured-start' } })).status, 503);
  assert.equal((await env.request('/api/apps/pal-cli-lab/close', { method: 'POST', data: { requestId: 'unconfigured-close' } })).status, 503);
});

test('lifecycle HTTP delegates only fixed application IDs and request IDs after origin and CSRF validation', async t => {
  const calls = [];
  const manager = { status: async () => ({ applications: [{ id: 'pal-cli-lab', state: 'stopped', canStart: true }], excludedClients: ['claude-desktop'] }),
    start: async (id, input) => { calls.push({ action: 'start', id, input }); return { action: 'start', application: { id }, requestId: input.requestId, code: 'TEST_STARTED' }; },
    close: async (id, input) => { calls.push({ action: 'close', id, input }); return { action: 'close', application: { id }, requestId: input.requestId, code: 'TEST_CLOSED' }; },
    show: async (id, input) => { calls.push({ action: 'show', id, input }); return { action: 'show', application: { id }, requestId: input.requestId, visible: true, foreground: false }; },
    shutdown: async () => calls.push({ action: 'shutdown' }) };
  const env = await setup(t, manager);
  assert.equal((await env.request('/api/apps')).body.applications[0].id, 'pal-cli-lab');
  for (const options of [
    { method: 'GET' }, { method: 'POST', data: { requestId: 'request-0001' }, csrf: 'wrong' },
    { method: 'POST', data: { requestId: 'request-0001' }, origin: 'https://unrelated.invalid' },
    { method: 'POST', data: { requestId: 'request-0001', pid: 123 } },
    { method: 'POST', data: { requestId: 'request-0001', shortcut: 'arbitrary' } },
    { method: 'POST', data: { requestId: 'request-0001', command: 'shell' } },
    { method: 'POST', data: { requestId: 'bad' } }
  ]) assert.ok((await env.request('/api/apps/pal-cli-lab/start', options)).status >= 400);
  assert.equal(calls.length, 0);
  for (const [id, status] of [['claude-desktop', 403], ['claude-spare', 403], ['arbitrary-pid', 404]]) {
    assert.equal((await env.request('/api/apps/' + id + '/start', { method: 'POST', data: { requestId: 'forbidden-target-001' } })).status, status);
  }
  assert.equal(calls.length, 0);
  const started = await env.request('/api/apps/pal-cli-lab/start', { method: 'POST', data: { requestId: 'start-request-001' } });
  const closed = await env.request('/api/apps/pal-cli-lab/close', { method: 'POST', data: { requestId: 'close-request-001' } });
  assert.equal(started.status, 200); assert.equal(started.body.instanceId, env.bootstrap.instanceId);
  assert.equal(closed.status, 200); assert.equal(closed.body.action, 'close');
  assert.deepEqual(calls.slice(0, 2), [{ action: 'start', id: 'pal-cli-lab', input: { requestId: 'start-request-001' } },
    { action: 'close', id: 'pal-cli-lab', input: { requestId: 'close-request-001' } }]);
  const shown = await env.request('/api/apps/pal-cli-lab/show', { method: 'POST', data: { requestId: 'show-request-001' } });
  assert.equal(shown.status, 200); assert.equal(shown.body.visible, true); assert.equal(shown.body.foreground, false);
  assert.deepEqual(calls[2], { action: 'show', id: 'pal-cli-lab', input: { requestId: 'show-request-001' } });
  await env.app.close();
  assert.equal(calls.filter(item => item.action === 'shutdown').length, 1);
  assert.equal(calls.filter(item => item.action === 'close').length, 1);
});

test('production workspace exposes project choices and forwards only explicit startup selection and trust', async t => {
  const calls = [];
  const manager = {
    status: async () => ({ applications: [] }),
    startOptions: async id => ({ id, desktopPath: 'C:\\Synthetic\\Desktop\\', desktopFolders: ['已有项目'], defaultProjectPath: 'C:\\Synthetic\\Documents', defaultProjectName: 'Documents' }),
    start: async (id, input) => { calls.push({ id, input }); return { action: 'start', application: { id }, requestId: input.requestId }; }
  };
  const env = await setup(t, manager, true);
  assert.equal(env.bootstrap.productionWorkspace.enabled, true);
  const options = await env.request('/api/apps/claude-xx/start-options');
  assert.equal(options.status, 200); assert.equal(options.body.desktopPath, 'C:\\Synthetic\\Desktop\\');
  assert.deepEqual(options.body.desktopFolders, ['已有项目']);
  assert.equal((await env.request('/api/apps/claude-spare/start-options')).status, 403);
  assert.equal((await env.request('/api/apps/claude-xx/start-options?path=C:/unsafe')).status, 405);
  assert.equal((await env.request('/api/apps/claude-xx/start-options', { method: 'POST', data: {} })).status, 405);
  const data = { requestId: 'explicit-project-start', project: { mode: 'default' }, trustSelectedProject: true };
  assert.equal((await env.request('/api/apps/claude-xx/start', { method: 'POST', data })).status, 200);
  assert.deepEqual(calls, [{ id: 'claude-xx', input: data }]);
  const existing = { ...data, requestId: 'existing-project-start', project: { mode: 'existing-desktop', name: '已有项目' } };
  assert.equal((await env.request('/api/apps/claude-xx/start', { method: 'POST', data: existing })).status, 200);
  assert.deepEqual(calls[1], { id: 'claude-xx', input: existing });
  assert.equal((await env.request('/api/apps/codex-desktop/start', { method: 'POST', data })).status, 400);
  assert.equal((await env.request('/api/apps/claude-xx/close', { method: 'POST', data })).status, 400);
  assert.equal((await env.request('/api/apps/claude-xx/start', { method: 'POST', data: { ...data, executable: 'arbitrary.exe' } })).status, 400);
  const secondLine = '/api/apps/claude-line02';
  assert.equal((await env.request(secondLine + '/start-options')).body.id, 'claude-line02');
  assert.equal((await env.request(secondLine + '/start', { method: 'POST', data: existing, csrf: 'invalid' })).status, 403);
  assert.equal(calls.length, 2);
  assert.equal((await env.request(secondLine + '/start', { method: 'POST', data: existing })).status, 200);
  assert.deepEqual(calls[2], { id: 'claude-line02', input: existing });
});
