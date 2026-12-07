'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createBridgeServer } = require('../bridge/server.cjs');
const { BridgeError } = require('../bridge/errors.cjs');

const SOURCE = 'pal-cli-lab--' + '1'.repeat(24);
const CONVERSATION = '11111111-1111-4111-8111-111111111111';
const REQUEST = 'transfer-http-001';
async function setup(t, manager) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'aimix-transfer-http-')));
  await fs.mkdir(path.join(root, '.aimix-local'));
  const app = createBridgeServer({ projectRoot: root, directory: path.join(root, '.aimix-lab', 'run'),
    ...(manager ? { createTransferManager: () => manager } : {}) });
  t.after(async () => {
    await app.close();
    const relative = path.relative(await fs.realpath(os.tmpdir()), root);
    assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative));
    assert.match(path.basename(root), /^aimix-transfer-http-/);
    await fs.rm(root, { recursive: true, force: true });
  });
  const origin = await app.listen(0), bootstrap = await fetch(origin + '/api/bootstrap').then(r => r.json());
  async function request(route, { method = 'GET', data, csrf = bootstrap.csrfToken, claimedOrigin } = {}) {
    const response = await fetch(origin + route, { method, headers: {
      'x-aimix-csrf': csrf, ...(data === undefined ? {} : { 'content-type': 'application/json' }),
      ...(claimedOrigin ? { origin: claimedOrigin } : {})
    }, body: data === undefined ? undefined : JSON.stringify(data) });
    return { status: response.status, body: await response.json() };
  }
  return { app, request, bootstrap };
}
function fakeManager(calls) {
  const transfer = { requestId: REQUEST, state: 'running', step: 'summary' };
  return {
    initialize: async () => calls.push(['initialize']),
    close: async () => calls.push(['close']),
    activity: () => ({ requestId: REQUEST, state: 'running', updatedAt: 1 }),
    origin: () => null,
    options: async id => { calls.push(['options', id]); return { source: { profileId: id, conversationId: CONVERSATION }, targets: [] }; },
    preview: async id => { calls.push(['preview', id]); return { profileId: id, markdown: '# 合成交接摘要', bytes: 22 }; },
    start: async input => { calls.push(['start', input]); return transfer; },
    status: async id => { calls.push(['status', id]); return transfer; },
    retryOptions: async id => { calls.push(['retry-options', id]); return { retryOf: id, targets: [] }; },
    acknowledge: async id => { calls.push(['acknowledge', id]); return { ...transfer, state: 'unknown', acknowledgedAt: 2, canAcknowledge: false }; }
  };
}

test('transfer HTTP reads options, preview and durable progress without invoking an input', async t => {
  const calls = [], env = await setup(t, fakeManager(calls));
  assert.deepEqual(env.bootstrap.transfer, { available: true, latest: { requestId: REQUEST, state: 'running', updatedAt: 1 } });
  for (const [route, key] of [
    ['/api/profiles/' + SOURCE + '/transfer-options', 'source'],
    ['/api/profiles/' + SOURCE + '/transfer-preview', 'markdown'],
    ['/api/transfers/' + REQUEST, 'transfer'],
    ['/api/transfers/' + REQUEST + '/retry-options', 'retryOf']
  ]) {
    const result = await env.request(route);
    assert.equal(result.status, 200); assert.ok(result.body[key]);
    assert.equal(result.body.instanceId, env.bootstrap.instanceId);
  }
  assert.equal(calls.some(call => call[0] === 'start'), false);
  await env.app.close(); await env.app.close();
  assert.equal(calls.filter(call => call[0] === 'close').length, 1);
});

test('transfer HTTP enforces origin, CSRF, route shape and method before dispatch', async t => {
  const calls = [], env = await setup(t, fakeManager(calls));
  const data = { requestId: REQUEST, sourceProfileId: SOURCE, sourceConversationId: CONVERSATION,
    target: 'codex', effort: 'none', keepSource: false, trustSelectedProject: false, note: '接续合成任务' };
  for (const options of [{ csrf: 'wrong' }, { claimedOrigin: 'https://other.invalid' }]) {
    assert.equal((await env.request('/api/transfers', { method: 'POST', data, ...options })).status, 403);
  }
  for (const route of ['/api/transfers', '/api/transfers/' + REQUEST, '/api/transfers/' + REQUEST + '/retry-options',
    '/api/profiles/' + SOURCE + '/transfer-options', '/api/profiles/' + SOURCE + '/transfer-preview']) {
    assert.ok((await env.request(route + '?path=forged', { method: route === '/api/transfers' ? 'POST' : 'GET', ...(route === '/api/transfers' ? { data } : {}) })).status >= 400);
  }
  assert.equal((await env.request('/api/transfers')).status, 405);
  assert.equal((await env.request('/api/transfers/' + REQUEST, { method: 'POST', data })).status, 405);
  assert.equal((await env.request('/api/transfers/short')).status, 404);
  assert.equal((await env.request('/api/profiles/' + SOURCE + '/transfer-preview', { method: 'POST', data })).status, 405);
  assert.equal((await env.request('/api/profiles/claude-moss/transfer-options')).status, 403);
  assert.deepEqual(calls, [['initialize']]);
  const result = await env.request('/api/transfers', { method: 'POST', data });
  assert.equal(result.status, 202); assert.equal(result.body.transfer.requestId, REQUEST);
  assert.deepEqual(calls.at(-1), ['start', data]);
});

test('acknowledging a checked transfer is an explicit, empty, CSRF-protected POST that names only its record', async t => {
  const calls = [], env = await setup(t, fakeManager(calls)), route = '/api/transfers/' + REQUEST + '/acknowledge';
  for (const options of [{ csrf: 'wrong' }, { claimedOrigin: 'https://other.invalid' }]) {
    assert.equal((await env.request(route, { method: 'POST', data: {}, ...options })).status, 403);
  }
  assert.equal((await env.request(route)).status, 405);
  assert.ok((await env.request(route + '?force=1', { method: 'POST', data: {} })).status >= 400);
  for (const data of [{ target: 'codex' }, { requestId: REQUEST }, { resend: true }]) {
    const refused = await env.request(route, { method: 'POST', data });
    assert.equal(refused.status, 400); assert.equal(refused.body.error.code, 'INVALID_FIELDS');
  }
  assert.equal((await env.request('/api/transfers/' + REQUEST + '/acknowledge/again', { method: 'POST', data: {} })).status, 404);
  assert.equal((await env.request('/api/transfers/short/acknowledge', { method: 'POST', data: {} })).status, 404);
  assert.deepEqual(calls, [['initialize']]);
  const result = await env.request(route, { method: 'POST', data: {} });
  assert.equal(result.status, 200); assert.equal(result.body.transfer.acknowledgedAt, 2); assert.equal(result.body.instanceId, env.bootstrap.instanceId);
  assert.deepEqual(calls, [['initialize'], ['acknowledge', REQUEST]]);
});

test('transfer HTTP preserves actionable manager refusal codes', async t => {
  const manager = fakeManager([]);
  manager.start = async () => { throw new BridgeError('TRANSFER_BUSY', '另一次转交还在进行。', 409); };
  manager.status = async () => { throw new BridgeError('TRANSFER_NOT_FOUND', '没有找到这次转交。', 404); };
  const env = await setup(t, manager);
  const rejected = await env.request('/api/transfers', { method: 'POST', data: { requestId: REQUEST } });
  assert.equal(rejected.status, 409); assert.equal(rejected.body.error.code, 'TRANSFER_BUSY');
  assert.equal((await env.request('/api/transfers/' + REQUEST)).status, 404);
});

test('real transfer manager refuses invented sources, extra control fields and empty fixtures through HTTP', async t => {
  const env = await setup(t);
  const data = { requestId: REQUEST, sourceProfileId: SOURCE, sourceConversationId: CONVERSATION, target: 'codex' };
  for (const addition of [{ path: 'C:\\arbitrary' }, { pid: 123 }, { command: 'arbitrary' }]) {
    const result = await env.request('/api/transfers', { method: 'POST', data: { ...data, ...addition } });
    assert.equal(result.status, 400); assert.equal(result.body.error.code, 'INVALID_FIELDS');
  }
  assert.equal((await env.request('/api/transfers', { method: 'POST', data })).body.error.code, 'TRANSFER_SOURCE_UNAVAILABLE');
  assert.equal((await env.request('/api/profiles/lab-claude/transfer-options')).body.error.code, 'TRANSFER_SOURCE_UNSUPPORTED');
  assert.equal((await env.request('/api/transfers/' + REQUEST)).body.error.code, 'TRANSFER_NOT_FOUND');
  const missing = await env.request('/api/transfers/' + REQUEST + '/acknowledge', { method: 'POST', data: {} });
  assert.equal(missing.status, 404); assert.equal(missing.body.error.code, 'TRANSFER_NOT_FOUND');
  assert.equal((await env.request('/api/bootstrap')).body.transfer.latest, null);
});
