'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const http = require('node:http');
const { createBridgeServer } = require('../bridge/server.cjs');

const parent = path.resolve(__dirname, '..', '.aimix-lab');
let app, origin, token, directory;
async function api(route, { method = 'GET', data, headers = {} } = {}) {
  const response = await fetch(origin + route, { method, headers: { ...(data === undefined ? {} : { 'content-type': 'application/json', 'x-aimix-csrf': token }), ...headers }, body: data === undefined ? undefined : JSON.stringify(data) });
  return { status: response.status, body: await response.json() };
}
async function until(check, timeout = 5000) {
  const deadline = Date.now() + timeout;
  do { const result = await check(); if (result) return result; await new Promise((resolve) => setTimeout(resolve, 30)); } while (Date.now() < deadline);
  throw new Error('condition timed out');
}
before(async () => {
  await fs.mkdir(parent, { recursive: true });
  directory = await fs.mkdtemp(path.join(parent, 'integration-'));
  app = createBridgeServer({ directory });
  origin = await app.listen(0);
  token = (await api('/api/bootstrap')).body.csrfToken;
});
after(async () => {
  if (app) await app.close();
  if (directory) {
    const resolved = await fs.realpath(directory);
    assert.ok(resolved.startsWith((await fs.realpath(parent)) + path.sep) && path.basename(resolved).startsWith('integration-'));
    await fs.rm(resolved, { recursive: true, force: true });
  }
});

test('only loopback fixture service is enabled; real profiles never expose reads or control', async () => {
  assert.equal(app.server.address().address, '127.0.0.1');
  const bootstrap = (await api('/api/bootstrap')).body;
  assert.equal(bootstrap.mode, 'lab');
  assert.equal(bootstrap.profiles.some((profile) => profile.id === 'claude-spare'), false);
  assert.equal(bootstrap.profiles.some((profile) => profile.id === 'pal-cli-lab'), false);
  for (const id of ['claude-spare', 'pal-cli-lab']) {
    for (const action of ['events', 'stream']) assert.equal((await api('/api/profiles/' + id + '/' + action)).status, 403);
    for (const action of ['connect', 'stop', 'disconnect', 'messages']) assert.equal((await api('/api/profiles/' + id + '/' + action, { method: 'POST', data: {} })).status, 403);
  }
});
test('retired OpenAI chat is absent from bootstrap and its old read and write routes', async () => {
  const { body } = await api('/api/bootstrap');
  assert.equal(Object.hasOwn(body, 'openai'), false);
  assert.equal(body.profiles.some(profile => profile.id.startsWith('openai-')), false);
  assert.ok(body.profiles.some(profile => profile.id === 'lab-codex'));

  const chat = '/api/profiles/openai-11111111-1111-4111-8111-111111111111';
  for (const route of ['/openai.html', '/src/openai-tools-ui.js', '/api/openai/conversations', chat + '/events']) {
    assert.equal((await fetch(origin + route)).status, 404, route);
  }
  for (const route of ['/api/openai/conversations', chat + '/messages', chat + '/approve']) {
    assert.equal((await api(route, { method: 'POST', data: {} })).status, 404, route);
  }
});

test('Chinese multiline input makes a real round trip through owned process and JSONL reader', async () => {
  const text = '中文输入第一行\n第二行：仅测试，不执行。😀';
  const sent = await api('/api/profiles/lab-claude/messages', { method: 'POST', data: { text, requestId: 'roundtrip-claude-01' } });
  assert.equal(sent.status, 202);
  const result = await until(async () => {
    const { body } = await api('/api/profiles/lab-claude/events');
    return body.events.some((event) => event.role === 'assistant' && event.text.includes(text)) && body;
  });
  assert.equal(result.events.filter((event) => event.role === 'user' && event.text === text).length, 1);
  assert.equal(result.events.find((event) => event.text === text).sourceId, 'lab-claude');
  const other = await api('/api/profiles/lab-codex/events');
  assert.equal(other.body.events.some((event) => event.text.includes(text)), false);
  const log = await fs.readFile(path.join(directory, 'lab-claude.jsonl'), 'utf8');
  assert.match(log, /roundtrip-claude-01/);
});
test('request IDs are idempotent and content changes with reused IDs are rejected', async () => {
  const input = { text: '中文输入第一行\n第二行：仅测试，不执行。😀', requestId: 'roundtrip-claude-01' };
  const duplicate = await api('/api/profiles/lab-claude/messages', { method: 'POST', data: input });
  assert.equal(duplicate.status, 202); assert.equal(duplicate.body.duplicate, true);
  const conflict = await api('/api/profiles/lab-claude/messages', { method: 'POST', data: { ...input, text: '另一条内容' } });
  assert.equal(conflict.status, 409); assert.equal(conflict.body.error.code, 'REQUEST_ID_CONFLICT');
  assert.equal((await api('/api/profiles/lab-claude/events')).body.events.filter((event) => event.role === 'user' && event.text === input.text).length, 1);
});
test('SSE sends Codex format messages with resumable sequence IDs', async () => {
  const controller = new AbortController();
  const response = await fetch(origin + '/api/profiles/lab-codex/stream?after=0', { signal: controller.signal });
  assert.equal(response.status, 200);
  const reader = response.body.getReader();
  const send = await api('/api/profiles/lab-codex/messages', { method: 'POST', data: { text: 'SSE 回环测试', requestId: 'sse-codex-001' } });
  assert.equal(send.status, 202);
  let captured = ''; const decoder = new TextDecoder();
  const timeout = setTimeout(() => controller.abort(), 5000);
  try {
    while (!captured.includes('SSE 回环测试')) { const { value, done } = await reader.read(); if (done) break; captured += decoder.decode(value, { stream: true }); }
    assert.match(captured, /event: transcript/); assert.match(captured, /id: \d+/); assert.match(captured, /SSE 回环测试/);
  } finally { clearTimeout(timeout); await reader.cancel(); controller.abort(); }
  const complete = await until(async () => { const result = await api('/api/profiles/lab-codex/events'); return result.body.events.some((event) => event.role === 'assistant') && result.body; });
  const catchup = await api('/api/profiles/lab-codex/events?after=' + complete.cursor);
  assert.equal(catchup.body.events.length, 0);
});
test('stop cancels pending response and disconnect fails closed without auto-restarting', async () => {
  await api('/api/profiles/lab-claude/messages', { method: 'POST', data: { text: '这条应被停止', requestId: 'stop-claude-001' } });
  const stopped = await api('/api/profiles/lab-claude/stop', { method: 'POST', data: {} });
  assert.equal(stopped.status, 200);
  await until(async () => (await api('/api/profiles/lab-claude/events')).body.status === 'stopped');
  await new Promise((resolve) => setTimeout(resolve, 1000));
  const history = (await api('/api/profiles/lab-claude/events')).body.events;
  assert.equal(history.some((event) => event.role === 'assistant' && event.text.includes('回显：\n这条应被停止')), false);
  assert.equal((await api('/api/profiles/lab-claude/disconnect', { method: 'POST', data: {} })).body.status, 'offline');
  const refused = await api('/api/profiles/lab-claude/messages', { method: 'POST', data: { text: '不应启动新进程', requestId: 'after-disconnect-001' } });
  assert.equal(refused.status, 409); assert.equal(refused.body.error.code, 'PROCESS_GONE');
  assert.equal(app.sessions.get('lab-claude').child, null);
  assert.equal((await api('/api/profiles/lab-claude/connect', { method: 'POST', data: {} })).body.status, 'ready');
});
test('host, origin, CSRF, body fields and file access are bounded', async () => {
  const post = { method: 'POST', data: { text: 'test', requestId: 'security-test-01' } };
  assert.equal((await api('/api/profiles/lab-claude/messages', { ...post, headers: { 'x-aimix-csrf': 'wrong' } })).status, 403);
  assert.equal((await api('/api/profiles/lab-claude/messages', { ...post, headers: { origin: 'https://other.invalid' } })).status, 403);
  assert.equal((await api('/api/profiles/lab-claude/messages', { method: 'POST', data: { ...post.data, pid: 27260 } })).status, 400);
  assert.equal((await api('/api/profiles/lab-claude/messages', { method: 'POST', data: { text: '\u001b[A', requestId: 'security-escape-01' } })).status, 400);
  assert.equal((await api('/api/profiles/lab-claude/events?after=-1')).status, 400);
  assert.equal((await api('/.aimix-lab/anything')).status, 404);
  const status = await new Promise((resolve, reject) => {
    const request = http.get(origin + '/api/bootstrap', { headers: { Host: 'other.invalid' } }, (response) => { response.resume(); response.once('end', () => resolve(response.statusCode)); }); request.on('error', reject);
  });
  assert.equal(status, 403);
});
test('owned process exit marks an unfinished request unknown and never resends it', async () => {
  const input = { text: '退出竞态，仅操作测试进程', requestId: 'exit-race-owned-01' };
  assert.equal((await api('/api/profiles/lab-claude/messages', { method: 'POST', data: input })).status, 202);
  const session = app.sessions.get('lab-claude');
  const child = session.child;
  assert.ok(child && child.pid);
  const exited = new Promise((resolve) => child.once('exit', resolve));
  child.kill(); // Only the exact ChildProcess this test created and owns.
  await exited;
  assert.equal(session.accepted.get(input.requestId).status, 'unknown');
  assert.equal(session.status, 'offline');
  const retry = await api('/api/profiles/lab-claude/messages', { method: 'POST', data: input });
  assert.equal(retry.status, 409);
  assert.equal(retry.body.error.code, 'REQUEST_OUTCOME_UNKNOWN');
  assert.equal((await api('/api/health')).status, 200);
  await api('/api/profiles/lab-claude/connect', { method: 'POST', data: {} });
  const fresh = session.child;
  child.stdin.emit('error', Object.assign(new Error('synthetic old pipe error'), { code: 'EPIPE' }));
  assert.equal(session.child, fresh);
  assert.equal(session.status, 'ready');
});

test('a stream cursor too far behind the history is answered with a reset, never with an oversized replay', async t => {
  const isolated = await fs.mkdtemp(path.join(parent, 'integration-'));
  const second = createBridgeServer({ directory: isolated });
  t.after(async () => {
    await second.close();
    const resolved = await fs.realpath(isolated);
    assert.ok(resolved.startsWith((await fs.realpath(parent)) + path.sep) && path.basename(resolved).startsWith('integration-'));
    await fs.rm(resolved, { recursive: true, force: true });
  });
  const base = await second.listen(0);
  // A long history read by nobody: 40 records of about 12 KB each.
  const session = second.sessions.get('lab-codex');
  for (let seq = 1; seq <= 40; seq++) session.history.push({ seq, sourceId: 'lab-codex', role: 'assistant', text: '长'.repeat(4000) });
  session.cursor = 40;
  // The whole history as one replay would exceed the stream's send buffer and
  // be dropped on every reconnect. The client is told to read the paged history.
  const far = await fetch(base + '/api/profiles/lab-codex/stream?after=0');
  assert.equal(far.status, 200);
  const refused = await far.text();
  assert.match(refused, /^event: reset\ndata: \{"code":"STREAM_REPLAY_TOO_LARGE"\}\n\n$/);
  // The paged history still serves that client, and a stream at its cursor replays normally.
  const page = await (await fetch(base + '/api/profiles/lab-codex/events?limit=5')).json();
  assert.equal(page.cursor, 40); assert.deepEqual(page.events.map(event => event.seq), [36, 37, 38, 39, 40]);
  const controller = new AbortController();
  const near = await fetch(base + '/api/profiles/lab-codex/stream?after=38', { signal: controller.signal });
  const reader = near.body.getReader(), decoder = new TextDecoder();
  let captured = '';
  const timeout = setTimeout(() => controller.abort(), 5000);
  try {
    while (!captured.includes('event: state')) { const { value, done } = await reader.read(); if (done) break; captured += decoder.decode(value, { stream: true }); }
  } finally { clearTimeout(timeout); await reader.cancel().catch(() => {}); controller.abort(); }
  assert.deepEqual([...captured.matchAll(/^id: (\d+)$/gm)].map(match => Number(match[1])), [39, 40]);
  assert.doesNotMatch(captured, /event: reset/);
});
