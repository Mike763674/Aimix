'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { createBridgeServer } = require('../bridge/server.cjs');

test('question HTTP binds answers to the exact session and enforces CSRF and field allowlists', { timeout: 10000 }, async t => {
  const base = path.resolve(__dirname, '.tmp'); await fs.mkdir(base, { recursive: true });
  const projectRoot = await fs.mkdtemp(path.join(base, 'question-http-'));
  const threadId = '11111111-1111-4111-8111-111111111111', id = 'codex-' + threadId, submitted = [];
  const info = { id, threadId, conversationId: threadId, provider: 'codex', kind: 'real', status: 'read-only', source: 'codex-desktop-ipc', executionStatus: 'busy',
    capabilities: { read: true, write: true, steer: true }, control: { available: true, kind: 'codex-desktop', mode: 'direct', state: 'ready' } };
  const session = { id, info: () => info, questions: async () => ({ available: true, requests: [{ requestId: 'public-question', kind: 'blocking', questions: [{ id: 'choice', question: 'Choose one', options: [{ label: 'A' }, { label: 'B' }], allowCustom: true }] }] }),
    answer: async body => { submitted.push(body); return { ...info, ...body, action: 'answer', applied: true }; } };
  const manager = { config: {}, sessions: new Map([[id, session]]), initialize: async () => {}, close: async () => {}, get: key => key === id ? session : null, infoProfiles: () => [info],
    usage: async () => ({ available: true, source: 'codex-account', checkedAt: 1000, windows: [{ id: 'weekly', usedPercent: null, remainingPercent: null, resetsAt: null }] }) };
  const app = createBridgeServer({ projectRoot, directory: path.join(projectRoot, '.aimix-lab', 'test'), codexConfig: { enabled: true }, createCodexManager: () => manager,
    createCodexReconnectManager: () => ({ refresh: async () => {}, close: async () => {} }) });
  t.after(async () => { await app.close(); const relative = path.relative(base, projectRoot); assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative)); await fs.rm(projectRoot, { recursive: true, force: true }); });
  const origin = await app.listen(0), bootstrap = await (await fetch(origin + '/api/bootstrap')).json();
  const quota = await (await fetch(origin + '/api/codex/usage')).json(); assert.equal(quota.source, 'codex-account'); assert.equal(quota.windows[0].remainingPercent, null);
  assert.equal((await fetch(origin + '/api/codex/usage?account=other')).status, 405);
  const questions = await (await fetch(origin + '/api/profiles/' + id + '/questions')).json();
  assert.equal(questions.profileId, id); assert.equal(questions.requests[0].requestId, 'public-question'); assert.equal(submitted.length, 0);
  const body = { requestId: 'answer-request-123', questionRequestId: 'public-question', answers: { choice: ['B'] } };
  const post = async (value, headers = {}) => fetch(origin + '/api/profiles/' + id + '/answer', { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json', 'X-AImix-CSRF': bootstrap.csrfToken, 'X-AImix-Conversation': threadId, ...headers }, body: JSON.stringify(value) });
  assert.equal((await post(body, { 'X-AImix-CSRF': 'wrong' })).status, 403);
  assert.equal((await post(body, { 'X-AImix-Conversation': '22222222-2222-4222-8222-222222222222' })).status, 409);
  assert.equal((await post({ ...body, pid: 1234 })).status, 400); assert.equal(submitted.length, 0);
  const success = await post(body); assert.equal(success.status, 200); assert.equal((await success.json()).applied, true);
  assert.deepEqual(submitted, [body]);
});
