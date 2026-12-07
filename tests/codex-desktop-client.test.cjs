'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const net = require('node:net');
const { randomUUID } = require('node:crypto');
const { createCodexDesktopClient, decodeDesktopToolResult, MAX_FRAME_BYTES } = require('../bridge/codex-desktop-client.cjs');

const CALLER = '11111111-1111-4111-8111-111111111111';
const TARGET = '22222222-2222-4222-8222-222222222222';
const PIPE = '\\\\.\\pipe\\codex-app-tools-33333333-3333-4333-8333-333333333333';
const CANARY = 'private-prompt-output-token-do-not-log';
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const reply = value => ({ success: true, contentItems: [{ type: 'inputText', text: JSON.stringify(value) }] });
function frame(value) {
  const payload = Buffer.from(JSON.stringify(value));
  const result = Buffer.alloc(4 + payload.length);
  result.writeUInt32LE(payload.length); payload.copy(result, 4);
  return result;
}

function harness(handle, { autoConnect = true, timeoutMs = 200, unlockedThreadIds } = {}) {
  const sockets = [];
  const requests = [];
  const client = createCodexDesktopClient({ pipePath: PIPE, callerThreadId: CALLER, timeoutMs, ...(unlockedThreadIds ? { unlockedThreadIds } : {}),
    connect(pipe) {
      assert.equal(pipe, PIPE);
      const socket = new EventEmitter();
      socket.destroyed = false;
      socket.destroy = () => { if (!socket.destroyed) { socket.destroyed = true; socket.emit('close'); } };
      socket.write = (bytes, callback) => {
        assert.equal(bytes.readUInt32LE(0), bytes.length - 4);
        const request = JSON.parse(bytes.subarray(4).toString('utf8'));
        requests.push(request);
        handle?.(request, socket, bytes, callback);
        callback?.();
        return true;
      };
      socket.respond = value => socket.emit('data', frame(value));
      sockets.push(socket);
      if (autoConnect) queueMicrotask(() => { if (!socket.destroyed) socket.emit('connect'); });
      return socket;
    },
  });
  return { client, requests, sockets };
}

test('accepts only an explicit Codex app pipe and fixed UUID caller', () => {
  for (const pipePath of ['http://127.0.0.1:43180', '\\\\remote\\pipe\\codex-app-tools-' + TARGET,
    '\\\\.\\pipe\\other-' + TARGET, PIPE + '\\child', PIPE + ' ', PIPE.replace('33333333', 'not-uuid')]) {
    assert.throws(() => createCodexDesktopClient({ pipePath, callerThreadId: CALLER }), { code: 'INVALID_PIPE_PATH', uncertain: false });
  }
  assert.throws(() => createCodexDesktopClient({ pipePath: PIPE, callerThreadId: 'latest' }), { code: 'INVALID_CALLER_THREAD' });
  assert.throws(() => createCodexDesktopClient({ pipePath: PIPE, callerThreadId: CALLER, hostId: 'remote' }), { code: 'INVALID_CLIENT_OPTIONS' });
});

test('tools/list uses exact framing and exposes only the approved namespace tools including readonly usage', async () => {
  const h = harness((request, socket) => socket.respond({ jsonrpc: '2.0', id: request.id, result: { tools: [
    { name: 'list_threads', namespace: 'codex_app', inputSchema: { type: 'object' } },
    { name: 'get_usage_limits', namespace: 'codex_app', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
    { name: 'consume_usage_reset', namespace: 'codex_app' },
    { name: 'stop', namespace: 'codex_app' }, { name: 'read_thread', namespace: 'other' },
  ] } }));
  const result = await h.client.listTools();
  assert.deepEqual(h.requests[0], { id: 1, jsonrpc: '2.0', method: 'tools/list', params: { threadStartKind: 'all' } });
  assert.deepEqual(result, { tools: [{ name: 'list_threads', namespace: 'codex_app', inputSchema: { type: 'object' } },
    { name: 'get_usage_limits', namespace: 'codex_app', inputSchema: { type: 'object', properties: {}, additionalProperties: false } }] });
  assert.equal(h.sockets[0].destroyed, true);
});

test('desktop navigation accepts only an exact thread id and checks the desktop tool receipt', async () => {
  const h = harness((request, socket) => socket.respond({ jsonrpc: '2.0', id: request.id, result: { success: true, contentItems: [] } }));
  await h.client.navigateToThread(TARGET);
  assert.equal(h.requests[0].params.tool, 'navigate_to_codex_page');
  assert.deepEqual(h.requests[0].params.arguments, { threadId: TARGET });
  await assert.rejects(h.client.navigateToThread('codex://new'), { code: 'INVALID_TOOL_ARGUMENTS' });
  assert.equal(h.requests.length, 1);
  const failed = harness((request, socket) => socket.respond({ jsonrpc: '2.0', id: request.id, result: { success: false, contentItems: [] } }));
  await assert.rejects(failed.client.navigateToThread(TARGET), { code: 'DESKTOP_NAVIGATION_FAILED' });
});

test('call metadata is fixed, unique, and status JSON decodes without logging text', async () => {
  const h = harness((request, socket) => socket.respond({ jsonrpc: '2.0', id: String(request.id), result: reply({ status: 'idle', title: '合成😀' }) }));
  assert.deepEqual(await h.client.listThreads({ limit: 8 }), { status: 'idle', title: '合成😀' });
  await h.client.readThread({ threadId: TARGET, hostId: 'local', turnLimit: 2, includeTurns: true, includeOutputs: false });
  await assert.rejects(h.client.readThread({ threadId: TARGET, includeTurns: 'true' }), { code: 'INVALID_TOOL_ARGUMENTS' });
  for (const request of h.requests) {
    assert.equal(request.method, 'tools/call');
    assert.equal(request.params.callerSource, 'codex');
    assert.equal(request.params.hostId, 'local');
    assert.equal(request.params.namespace, 'codex_app');
    assert.equal(request.params.threadId, CALLER);
  }
  assert.notEqual(h.requests[0].params.callId, h.requests[1].params.callId);
  assert.notEqual(h.requests[0].params.turnId, h.requests[1].params.turnId);
  assert.equal(h.requests[1].params.arguments.threadId, TARGET);
});

test('local Codex history pagination preserves the desktop cursor literally', async () => {
  const h = harness((request, socket) => socket.respond({ jsonrpc: '2.0', id: request.id, result: reply({ threads: [], nextCursor: null }) }));
  const args = { mode:'history', source:'codex', hostId:'local', limit:50, cursor:'2026-11-21T12:00:00.000Z|test' };
  assert.deepEqual(await h.client.listThreads(args), { threads: [], nextCursor: null });
  assert.deepEqual(h.requests[0].params.arguments, args);
  assert.equal(h.requests[0].params.tool, 'list_threads');
});

test('usage uses one empty-argument readonly original app tool and disconnects never imply an uncertain write', async () => {
  const h = harness((request, socket) => socket.respond({ jsonrpc: '2.0', id: request.id,
    result: reply({ rateLimitsByLimitId: { codex: { primary: null } } }) }));
  assert.deepEqual(await h.client.getUsageLimits(), { rateLimitsByLimitId: { codex: { primary: null } } });
  assert.equal(h.requests.length, 1); assert.equal(h.requests[0].params.tool, 'get_usage_limits');
  assert.deepEqual(h.requests[0].params.arguments, {}); assert.equal(h.requests[0].params.threadId, CALLER);
  const dropped = harness((request, socket) => socket.destroy());
  await assert.rejects(dropped.client.getUsageLimits(), error => error.uncertain === false);
  assert.equal(dropped.requests.length, 1);
});

test('handles byte-by-byte headers, UTF-8 bodies, and complete concatenated frames', async () => {
  const h = harness((request, socket) => {
    const bytes = Buffer.concat([
      frame({ jsonrpc: '2.0', id: 999, result: reply({ ignored: true }) }),
      frame({ jsonrpc: '2.0', id: request.id, result: reply({ status: '完成中文😀' }) }),
    ]);
    for (const byte of bytes) socket.emit('data', Buffer.from([byte]));
  });
  assert.deepEqual(await h.client.listProjects(), { status: '完成中文😀' });
  assert.equal(h.requests.length, 1);
});

test('concurrent calls have separate connections and cannot cross responses', async () => {
  const h = harness((request, socket) => setTimeout(() => socket.respond({ jsonrpc: '2.0', id: request.id,
    result: reply({ tool: request.params.tool }) }), request.id === 1 ? 15 : 1));
  const result = await Promise.all([h.client.listThreads(), h.client.listProjects()]);
  assert.deepEqual(result, [{ tool: 'list_threads' }, { tool: 'list_projects' }]);
  assert.equal(h.sockets.length, 2);
  assert(h.sockets.every(socket => socket.destroyed));
});

test('argument and method allowlists reject before opening a pipe', async () => {
  const h = harness();
  for (const [tool, args] of [
    ['stop', {}], ['tools/cancel', {}], ['consume_usage_reset', {}], ['get_usage_limits', { hostId: 'remote' }], ['get_usage_limits', { idempotencyKey: 'never-reset' }], ['list_threads', { namespace: 'other' }], ['list_threads', { limit: 51 }],
    ['read_thread', { threadId: TARGET, hostId: 'remote' }],
    ['list_threads', {mode:'history',source:'codex',hostId:'remote',limit:50}],
    ['list_threads', {mode:'history',source:'chatgpt',hostId:'local',limit:50}],
    ['list_threads', {mode:'history',source:'codex',hostId:'local',archived:true}],
    ['send_message_to_thread', { threadId: CALLER, prompt: 'synthetic' }],
    ['send_message_to_thread', { threadId: TARGET, prompt: 'synthetic', callerSource: 'chatgpt' }],
    ['create_thread', { prompt: 'synthetic', target: { type: 'chatgptWorkCloud' } }],
    ['create_thread', { prompt: 'synthetic', target: { type: 'project', projectId: 'project', environment: { type: 'worktree' } } }],
    ['create_thread', { prompt: 'synthetic', target: { type: 'projectless', directoryName: '../outside' } }],
  ]) await assert.rejects(h.client.callTool(tool, args), error => error.uncertain === false);
  assert.equal(h.sockets.length, 0);
});

test('create and send preserve the local app schemas without a generic request escape', async () => {
  const h = harness((request, socket) => socket.respond({ jsonrpc: '2.0', id: request.id, result: reply({ threadId: TARGET }) }));
  await h.client.createThread({ prompt: '合成创建', title: 'Synthetic', target: { type: 'project', projectId: 'project', environment: { type: 'local' } } });
  await h.client.sendMessageToThread({ threadId: TARGET, prompt: '合成发送', hostId: 'local' });
  assert.equal(h.requests[0].params.tool, 'create_thread');
  assert.equal(h.requests[1].params.tool, 'send_message_to_thread');
  assert.equal(h.client.request, undefined);
  assert.equal(h.requests.length, 2);
});

test('pre-aborted and permanently closed clients never connect', async () => {
  const h = harness();
  const controller = new AbortController(); controller.abort();
  await assert.rejects(h.client.listThreads({}, { signal: controller.signal }), { code: 'REQUEST_CANCELLED', uncertain: false });
  h.client.close(); h.client.close();
  await assert.rejects(h.client.listProjects(), { code: 'CLIENT_CLOSED', uncertain: false });
  assert.equal(h.sockets.length, 0);
});

test('connection timeout is a definite unsent write and cannot write after a late connect', async () => {
  const h = harness(null, { autoConnect: false, timeoutMs: 15 });
  await assert.rejects(h.client.sendMessageToThread({ threadId: TARGET, prompt: 'synthetic' }), { code: 'PIPE_TIMEOUT', uncertain: false });
  h.sockets[0].emit('connect');
  assert.equal(h.requests.length, 0);
  assert.equal(h.sockets[0].destroyed, true);
});

test('disconnect after a write is unknown and is never automatically retried', async () => {
  const h = harness((_request, socket) => socket.destroy());
  await assert.rejects(h.client.sendMessageToThread({ threadId: TARGET, prompt: CANARY }), error => {
    assert.equal(error.code, 'PIPE_DISCONNECTED'); assert.equal(error.uncertain, true);
    assert(!String(error).includes(CANARY)); return true;
  });
  await delay(10);
  assert.equal(h.requests.length, 1); assert.equal(h.sockets.length, 1);
});

test('read disconnect is not classified as unknown input', async () => {
  const h = harness((_request, socket) => socket.destroy());
  await assert.rejects(h.client.readThread({ threadId: TARGET }), { code: 'PIPE_DISCONNECTED', uncertain: false });
});

test('timeout and explicit abort after send remain unknown without cancellation RPC', async () => {
  const h = harness(null, { timeoutMs: 15 });
  await assert.rejects(h.client.sendMessageToThread({ threadId: TARGET, prompt: 'synthetic' }), { code: 'PIPE_TIMEOUT', uncertain: true });
  const controller = new AbortController();
  const pending = h.client.sendMessageToThread({ threadId: TARGET, prompt: 'synthetic' }, { signal: controller.signal, timeoutMs: 200 });
  await delay(1); controller.abort();
  await assert.rejects(pending, { code: 'REQUEST_CANCELLED', uncertain: true });
  assert.equal(h.requests.length, 2);
  assert(h.requests.every(request => request.method === 'tools/call'));
});

test('close settles pending writes and only destroys this client connections', async () => {
  const h = harness();
  const pending = h.client.createThread({ prompt: 'synthetic', target: { type: 'projectless' } });
  await delay(1); h.client.close();
  await assert.rejects(pending, { code: 'CLIENT_CLOSED', uncertain: true });
  assert.equal(h.requests.length, 1); assert.equal(h.sockets[0].destroyed, true);
});

test('rejects oversized and empty frame headers without allocating their payload', async () => {
  for (const size of [0, MAX_FRAME_BYTES + 1, 0xffffffff]) {
    const h = harness((_request, socket) => { const bytes = Buffer.alloc(4); bytes.writeUInt32LE(size); socket.emit('data', bytes); });
    await assert.rejects(h.client.listProjects(), { code: 'RESPONSE_TOO_LARGE', uncertain: false });
  }
});

test('accepts an exact 8 MiB frame and no larger', async () => {
  const value = { jsonrpc: '2.0', id: 1, result: { success: true, contentItems: [{ type: 'inputText', text: '' }] } };
  const fill = MAX_FRAME_BYTES - Buffer.byteLength(JSON.stringify(value));
  value.result.contentItems[0].text = 'x'.repeat(fill);
  const h = harness((_request, socket) => socket.emit('data', frame(value)), { timeoutMs: 1000 });
  const result = await h.client.callTool('list_projects');
  assert.equal(result.contentItems[0].text.length, fill);
});

test('invalid JSON and invalid UTF-8 reject with no source data in errors', async () => {
  for (const payload of [Buffer.from(CANARY), Buffer.from([0xc3, 0x28])]) {
    const h = harness((_request, socket) => {
      const bytes = Buffer.alloc(4 + payload.length); bytes.writeUInt32LE(payload.length); payload.copy(bytes, 4); socket.emit('data', bytes);
    });
    await assert.rejects(h.client.sendMessageToThread({ threadId: TARGET, prompt: CANARY }), error => {
      assert.equal(error.code, 'INVALID_PIPE_RESPONSE'); assert.equal(error.uncertain, true);
      assert(!String(error).includes(CANARY)); return true;
    });
  }
});

test('remote JSON-RPC errors preserve only numeric code and writes remain uncertain', async () => {
  const h = harness((request, socket) => socket.respond({ jsonrpc: '2.0', id: request.id, error: { code: -32000, message: CANARY } }));
  await assert.rejects(h.client.sendMessageToThread({ threadId: TARGET, prompt: 'synthetic' }), error => {
    assert.equal(error.code, 'DESKTOP_RPC_ERROR'); assert.equal(error.remoteCode, -32000); assert.equal(error.uncertain, true);
    assert(!String(error).includes(CANARY)); return true;
  });
});

test('contentItems decoding is strict and never exposes raw failures', async () => {
  assert.deepEqual(decodeDesktopToolResult(reply({ status: 'busy' })), { status: 'busy' });
  for (const value of [
    { success: false, contentItems: [{ type: 'inputText', text: CANARY }] },
    { success: true, contentItems: [{ type: 'inputText', text: CANARY }] },
    { success: true, contentItems: [{ type: 'inputImage', imageUrl: CANARY }] },
    { success: true, contentItems: [{ type: 'inputText', text: '{}' }, { type: 'inputText', text: '{}' }] },
    { success: true, contentItems: [{ type: 'inputText', text: 'true' }] },
  ]) assert.throws(() => decodeDesktopToolResult(value, { write: true }), error => error.uncertain && !String(error).includes(CANARY));
  const h = harness((request, socket) => socket.respond({ jsonrpc: '2.0', id: request.id, result: { success: false, contentItems: [{ type: 'inputText', text: CANARY }] } }));
  await assert.rejects(h.client.createThread({ prompt: 'synthetic', target: { type: 'projectless' } }), { code: 'TOOL_FAILED', uncertain: true });
});

test('malformed dynamic result fails before returning private text', async () => {
  const h = harness((request, socket) => socket.respond({ jsonrpc: '2.0', id: request.id, result: { success: true, contentItems: [{ type: 'unknown', text: CANARY }] } }));
  await assert.rejects(h.client.listProjects(), { code: 'INVALID_TOOL_RESULT', uncertain: false });
});

test('real framing works against a newly created synthetic Windows pipe only', { skip: process.platform !== 'win32' }, async t => {
  const pipePath = '\\\\.\\pipe\\codex-app-tools-' + randomUUID();
  let requestCount = 0;
  const server = net.createServer(socket => {
    let bytes = Buffer.alloc(0);
    socket.on('data', chunk => {
      bytes = Buffer.concat([bytes, chunk]);
      if (bytes.length < 4 || bytes.length < 4 + bytes.readUInt32LE(0)) return;
      const request = JSON.parse(bytes.subarray(4).toString('utf8'));
      requestCount++;
      assert.equal(request.params.threadId, CALLER);
      const response = frame({ jsonrpc: '2.0', id: request.id, result: reply({ status: 'synthetic-only' }) });
      socket.write(response.subarray(0, 3));
      setImmediate(() => socket.end(response.subarray(3)));
    });
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(pipePath, resolve); });
  const client = createCodexDesktopClient({ pipePath, callerThreadId: CALLER, timeoutMs: 1000 });
  t.after(async () => { client.close(); await new Promise(resolve => server.close(resolve)); });
  assert.deepEqual(await client.listProjects(), { status: 'synthetic-only' });
  assert.equal(requestCount, 1);
});

test('explicit caller authorization retains the original transport caller identity',async()=>{
  const blocked=harness();await assert.rejects(blocked.client.sendMessageToThread({threadId:CALLER,hostId:'local',prompt:'synthetic'}),{code:'PROTECTED_CALLER_THREAD'});blocked.client.close();
  const allowed=harness((request,socket)=>socket.respond({id:request.id,jsonrpc:'2.0',result:reply({threadId:CALLER,sent:true})}),{unlockedThreadIds:[CALLER]});
  await allowed.client.sendMessageToThread({threadId:CALLER,hostId:'local',prompt:'synthetic'});
  assert.equal(allowed.requests.length,1);assert.equal(allowed.requests[0].params.threadId,CALLER);assert.equal(allowed.requests[0].params.arguments.threadId,CALLER);
  assert.equal(Object.hasOwn(allowed.requests[0].params.arguments,'unlockedThreadIds'),false);allowed.client.close();
});
