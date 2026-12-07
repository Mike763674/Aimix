'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { createBridgeServer } = require('../bridge/server.cjs');
const { createClaudeContextTracker } = require('../bridge/claude-readouts.cjs');

test('Claude readouts stay readable during pending work and compact HTTP retains exact conversation/CSRF/field boundaries', async t => {
  const base = path.resolve(__dirname, '.tmp'); await fs.mkdir(base, { recursive: true });
  const projectRoot = await fs.mkdtemp(path.join(base, 'readout-http-'));
  const id = 'pal-cli-lab', sessionId = '11111111-1111-4111-8111-111111111111';
  const binding = { profileId: id, phase: 'read-only', pid: 987654, createdAt: '134000000000000111',
    executable: path.join(projectRoot, 'bin', 'claude.exe'), configDir: path.join(projectRoot, 'config'),
    sessionFile: path.join(projectRoot, 'config', 'projects', 'fixture', sessionId + '.jsonl'), sessionId };
  await fs.mkdir(binding.configDir); await fs.writeFile(path.join(binding.configDir, '.claude.json'), '{}');
  let verifies = 0;
  const submitted = [], tracker = createClaudeContextTracker({ sessionId });
  tracker.observe({ type: 'assistant', sessionId, timestamp: '2026-10-28T12:00:00Z', message: { role: 'assistant', usage: { input_tokens: 55 } } });
  const info = { id, conversationId: sessionId, provider: 'claude', kind: 'real', status: 'read-only', executionStatus: 'busy',
    capabilities: { read: true, write: false, contextRead: true, usageRead: true, compact: false }, control: { mode: 'direct', state: 'pending', available: true } };
  const session = { id, binding, pending: { action: 'answer' }, info: () => info,
    initialize: async () => {}, close: async () => {}, verify: async force => { assert.equal(force, true); verifies++; },
    pump: () => { throw Error('readout must not wait on the busy console control lock'); }, reader: { contextSnapshot: () => tracker.snapshot() },
    command: async body => { submitted.push(body); return { ...info, action: 'command', command: body.command, requestId: body.requestId }; } };
  const readSources = [{ id, mode: 'read-only', provider: 'claude', binding }];
  const controlSources = [{ id, mode: 'console-input', binding, approvedConsolePids: [binding.pid] }];
  const app = createBridgeServer({ projectRoot, directory: path.join(projectRoot, '.aimix-lab', 'test'), readSources, controlSources, createControlSession: () => session });
  t.after(async () => { await app.close(); const relative = path.relative(base, projectRoot); assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative)); await fs.rm(projectRoot, { recursive: true, force: true }); });
  const origin = await app.listen(0), bootstrap = await (await fetch(origin + '/api/bootstrap')).json();
  const route = origin + '/api/profiles/' + id + '/';
  for (const action of ['usage', 'context']) {
    const response = await fetch(route + action); assert.equal(response.status, 200);
    const value = await response.json(); assert.equal(value.profileId, id); assert.equal(value.conversationId, sessionId); assert.equal(value.instanceId, bootstrap.instanceId);
    if (action === 'context') { assert.equal(value.contextTokens, 55); assert.equal(value.compactAvailable, false); }
    assert.equal((await fetch(route + action + '?pid=1')).status, 405);
    assert.equal((await fetch(route + action, { method: 'POST' })).status, 405);
  }
  assert.equal(verifies, 2); assert.equal(submitted.length, 0);
  assert.equal((await fetch(origin + '/api/profiles/lab-claude/context')).status, 403);
  const post = (body, headers = {}) => fetch(route + 'command', { method: 'POST', headers: {
    Origin: origin, 'Content-Type': 'application/json', 'X-AImix-CSRF': bootstrap.csrfToken, 'X-AImix-Conversation': sessionId, ...headers }, body: JSON.stringify(body) });
  const body = { command: 'compact', requestId: 'compact-http-123' };
  assert.equal((await post(body, { 'X-AImix-CSRF': 'bad' })).status, 403);
  assert.equal((await post(body, { 'X-AImix-Conversation': '22222222-2222-4222-8222-222222222222' })).status, 409);
  assert.equal((await post({ ...body, pid: 1 })).status, 400); assert.equal(submitted.length, 0);
  const result = await post(body); assert.equal(result.status, 200); assert.equal((await result.json()).command, 'compact'); assert.deepEqual(submitted, [body]);
});
