'use strict';

// The installed codex-app-tools server.mjs (26.1021.31345, lines 29982–30408)
// supplies this framing/envelope. This is a client of the existing app pipe;
// it never starts the MCP server, a Codex process, an HTTP proxy, or a daemon.
const net = require('node:net');
const { randomUUID } = require('node:crypto');
const { TextDecoder } = require('node:util');
const { validHistoryCursor } = require('./codex-catalog-query.cjs');

const MAX_FRAME_BYTES = 8 * 1024 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PIPE = /^\\\\\.\\pipe\\codex-app-tools-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TOOLS = Object.freeze(['list_threads', 'read_thread', 'list_projects', 'get_usage_limits', 'create_thread', 'send_message_to_thread', 'set_thread_title', 'navigate_to_codex_page']);
const WRITE_TOOLS = new Set(['create_thread', 'send_message_to_thread', 'set_thread_title', 'navigate_to_codex_page']);
const EFFORTS = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
const own = (value, key) => Object.prototype.hasOwnProperty.call(value, key);
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value) &&
  [Object.prototype, null].includes(Object.getPrototypeOf(value));

class CodexDesktopError extends Error {
  constructor(code, { uncertain = false, remoteCode } = {}) {
    // Never include native error messages, pipe names, arguments, or tool output.
    super(code);
    this.name = 'CodexDesktopError';
    this.code = code;
    this.uncertain = uncertain;
    if (Number.isFinite(remoteCode)) this.remoteCode = remoteCode;
  }
}

function invalid(code = 'INVALID_TOOL_ARGUMENTS') { throw new CodexDesktopError(code); }
function fields(value, allowed) {
  if (!record(value) || Object.keys(value).some(key => !allowed.includes(key))) invalid();
}
function text(value, maximum = 4096, empty = false) {
  if (typeof value !== 'string' || value.length > maximum || (!empty && !value.trim()) || value.includes('\0')) invalid();
  return value;
}
function optionalInteger(value, minimum, maximum) {
  if (value !== undefined && (!Number.isSafeInteger(value) || value < minimum || value > maximum)) invalid();
}
function uuid(value) { if (typeof value !== 'string' || !UUID.test(value)) invalid(); return value; }
function localHost(value) { if (value !== undefined && value !== 'local') invalid('REMOTE_HOST_FORBIDDEN'); }
function modelFields(args) {
  if (args.model !== undefined) text(args.model, 100);
  if (args.thinking !== undefined && !EFFORTS.has(args.thinking)) invalid();
}

function checkedArguments(tool, args, callerThreadId, unlockedThreadIds) {
  if (!TOOLS.includes(tool)) invalid('TOOL_NOT_ALLOWED');
  if (tool === 'list_threads') {
    if (args.mode === 'history') {
      fields(args, ['mode', 'source', 'hostId', 'limit', 'cursor']);
      if (args.source !== 'codex' || args.hostId !== 'local' ||
          (args.cursor !== undefined && !validHistoryCursor(args.cursor))) invalid();
    } else fields(args, ['limit']);
    optionalInteger(args.limit, 1, 50);
  } else if (tool === 'list_projects' || tool === 'get_usage_limits') fields(args, []);
  else if (tool === 'read_thread') {
    fields(args, ['threadId', 'hostId', 'cursor', 'includeTurns', 'includeOutputs', 'maxOutputCharsPerItem', 'turnLimit']);
    uuid(args.threadId); localHost(args.hostId);
    if (args.cursor !== undefined) text(args.cursor, 16384);
    if (args.includeTurns !== undefined && typeof args.includeTurns !== 'boolean') invalid();
    if (args.includeOutputs !== undefined && typeof args.includeOutputs !== 'boolean') invalid();
    optionalInteger(args.maxOutputCharsPerItem, 1, 262144);
    optionalInteger(args.turnLimit, 1, 1000);
  } else if (tool === 'send_message_to_thread') {
    fields(args, ['threadId', 'hostId', 'prompt', 'model', 'thinking']);
    uuid(args.threadId); localHost(args.hostId); text(args.prompt, 262144); modelFields(args);
    if (args.threadId.toLowerCase() === callerThreadId.toLowerCase() && !unlockedThreadIds.has(args.threadId.toLowerCase())) invalid('PROTECTED_CALLER_THREAD');
  } else if (tool === 'navigate_to_codex_page') {
    fields(args, ['threadId']); uuid(args.threadId);
  } else if (tool === 'set_thread_title') {
    fields(args, ['threadId', 'title']); uuid(args.threadId); text(args.title, 160);
    if (args.threadId.toLowerCase() === callerThreadId.toLowerCase()) invalid('PROTECTED_CALLER_THREAD');
  } else if (tool === 'create_thread') {
    fields(args, ['prompt', 'target', 'title', 'model', 'thinking']);
    text(args.prompt, 262144); modelFields(args);
    if (args.title !== undefined) text(args.title, 1000);
    const target = args.target;
    if (!record(target)) invalid();
    // A deliberate local-only subset of the app tool schema. No remote/cloud
    // task, worktree, arbitrary starting revision, or environment override.
    if (target.type === 'projectless') {
      fields(target, ['type', 'directoryName']);
      if (target.directoryName !== undefined) {
        text(target.directoryName, 100);
        if (/[\\/:]/.test(target.directoryName) || ['.', '..'].includes(target.directoryName)) invalid();
      }
    } else if (target.type === 'project') {
      fields(target, ['type', 'projectId', 'environment']);
      text(target.projectId, 512);
      fields(target.environment, ['type']);
      if (target.environment.type !== 'local') invalid('REMOTE_HOST_FORBIDDEN');
    } else invalid('REMOTE_HOST_FORBIDDEN');
  }
  // Snapshot the approved arguments before any asynchronous work.
  return JSON.parse(JSON.stringify(args));
}

function validateNativeToolResult(value) {
  if (!record(value) || typeof value.success !== 'boolean' || !Array.isArray(value.contentItems)) {
    invalid('INVALID_TOOL_RESULT');
  }
  const contentItems = value.contentItems.map(item => {
    if (!record(item)) invalid('INVALID_TOOL_RESULT');
    if (item.type === 'inputText' && typeof item.text === 'string') return { type: 'inputText', text: item.text };
    if (item.type === 'inputImage' && typeof item.imageUrl === 'string') return { type: 'inputImage', imageUrl: item.imageUrl };
    if (item.type === 'inputAudio' && typeof item.audioUrl === 'string') return { type: 'inputAudio', audioUrl: item.audioUrl };
    invalid('INVALID_TOOL_RESULT');
  });
  return { success: value.success, contentItems };
}

function decodeDesktopToolResult(result, { write = false } = {}) {
  let value;
  try { value = validateNativeToolResult(result); }
  catch { throw new CodexDesktopError('INVALID_TOOL_RESULT', { uncertain: write }); }
  if (!value.success) throw new CodexDesktopError('TOOL_FAILED', { uncertain: write });
  if (value.contentItems.length !== 1 || value.contentItems[0].type !== 'inputText') {
    throw new CodexDesktopError('TOOL_RESULT_NOT_JSON', { uncertain: write });
  }
  try {
    const decoded = JSON.parse(value.contentItems[0].text);
    if (!decoded || typeof decoded !== 'object') throw new Error();
    return decoded;
  } catch { throw new CodexDesktopError('TOOL_RESULT_NOT_JSON', { uncertain: write }); }
}

function optionsFor(options, fallback) {
  if (!record(options) || Object.keys(options).some(key => !['signal', 'timeoutMs'].includes(key))) invalid('INVALID_REQUEST_OPTIONS');
  const timeoutMs = options.timeoutMs ?? fallback;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120000) invalid('INVALID_TIMEOUT');
  if (options.signal !== undefined && !(options.signal instanceof AbortSignal)) invalid('INVALID_REQUEST_OPTIONS');
  return { timeoutMs, signal: options.signal };
}

class CodexDesktopClient {
  #pipePath;
  #callerThreadId;
  #unlockedThreadIds;
  #timeoutMs;
  #connect;
  #nextId = 1;
  #closed = false;
  #active = new Set();

  constructor(options = {}) {
    if (!record(options) || Object.keys(options).some(key => !['pipePath', 'callerThreadId', 'timeoutMs', 'connect', 'unlockedThreadIds'].includes(key))) invalid('INVALID_CLIENT_OPTIONS');
    const pipePath = options.pipePath ?? process.env.CODEX_APP_TOOLS_PIPE_PATH;
    if (typeof pipePath !== 'string' || !PIPE.test(pipePath)) invalid('INVALID_PIPE_PATH');
    if (typeof options.callerThreadId !== 'string' || !UUID.test(options.callerThreadId)) invalid('INVALID_CALLER_THREAD');
    this.#pipePath = pipePath;
    this.#callerThreadId = options.callerThreadId;
    const unlocked = options.unlockedThreadIds ?? [];
    if (!Array.isArray(unlocked) || unlocked.length > 16 || unlocked.some(value => typeof value !== 'string' || !UUID.test(value))) invalid('INVALID_CLIENT_OPTIONS');
    this.#unlockedThreadIds = new Set(unlocked.map(value => value.toLowerCase()));
    this.#timeoutMs = optionsFor({ timeoutMs: options.timeoutMs }, 15000).timeoutMs;
    if (options.connect !== undefined && typeof options.connect !== 'function') invalid('INVALID_CLIENT_OPTIONS');
    // Tests may inject a socket constructor in code; no config/HTTP field can.
    this.#connect = options.connect ?? (pipe => net.createConnection(pipe));
  }

  async #request(method, params, write, options) {
    if (!['tools/list', 'tools/call'].includes(method)) invalid('METHOD_NOT_ALLOWED');
    if (this.#closed) throw new CodexDesktopError('CLIENT_CLOSED');
    if (this.#active.size >= 16) throw new CodexDesktopError('TOO_MANY_REQUESTS');
    const { timeoutMs, signal } = optionsFor(options, this.#timeoutMs);
    if (signal?.aborted) throw new CodexDesktopError('REQUEST_CANCELLED');
    const id = this.#nextId++;
    const payload = Buffer.from(JSON.stringify({ id, jsonrpc: '2.0', method, params }), 'utf8');
    if (payload.length > MAX_FRAME_BYTES) throw new CodexDesktopError('REQUEST_TOO_LARGE');
    const frame = Buffer.allocUnsafe(4 + payload.length);
    frame.writeUInt32LE(payload.length, 0); payload.copy(frame, 4);

    // One request owns one connection. No implicit retry/reconnect and no
    // cancellation RPC that could be confused with stopping a Codex turn.
    return new Promise((resolve, reject) => {
      let socket;
      let settled = false;
      let attempted = false;
      let connected = false;
      let pending = Buffer.alloc(4);
      let length = 0;
      let header = true;
      const decoder = new TextDecoder('utf-8', { fatal: true });
      const entry = { close: () => finish('CLIENT_CLOSED') };
      const onAbort = () => finish('REQUEST_CANCELLED');
      const timer = setTimeout(() => finish('PIPE_TIMEOUT'), timeoutMs);
      const finish = (code, value, remoteCode) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        this.#active.delete(entry);
        socket?.destroy();
        if (code) reject(new CodexDesktopError(code, { uncertain: write && attempted, remoteCode }));
        else resolve(value);
      };
      this.#active.add(entry);
      signal?.addEventListener('abort', onAbort, { once: true });
      const handleResponse = bytes => {
        let response;
        try { response = JSON.parse(decoder.decode(bytes)); }
        catch { return finish('INVALID_PIPE_RESPONSE'); }
        const responseId = typeof response?.id === 'string' && /^[1-9]\d*$/.test(response.id) ? Number(response.id) : response?.id;
        if (!record(response) || response.jsonrpc !== '2.0' || !Number.isSafeInteger(responseId) || responseId < 1 ||
            own(response, 'result') === own(response, 'error')) return finish('INVALID_PIPE_RESPONSE');
        if (responseId !== id) return;
        if (own(response, 'error')) {
          if (!record(response.error) || !Number.isFinite(response.error.code) || typeof response.error.message !== 'string') return finish('INVALID_PIPE_RESPONSE');
          return finish('DESKTOP_RPC_ERROR', undefined, response.error.code);
        }
        finish(null, response.result);
      };
      try {
        socket = this.#connect(this.#pipePath);
        socket.on('data', chunk => {
          if (settled) return;
          if (!Buffer.isBuffer(chunk)) return finish('INVALID_PIPE_RESPONSE');
          let offset = 0;
          while (offset < chunk.length && !settled) {
            const copied = chunk.copy(pending, length, offset);
            length += copied; offset += copied;
            if (length < pending.length) break;
            length = 0;
            if (header) {
              const size = pending.readUInt32LE(0);
              if (size < 1 || size > MAX_FRAME_BYTES) return finish('RESPONSE_TOO_LARGE');
              pending = Buffer.allocUnsafe(size); header = false;
            } else {
              const bytes = pending;
              pending = Buffer.alloc(4); header = true;
              handleResponse(bytes);
            }
          }
        });
        socket.on('error', () => finish(connected ? 'PIPE_DISCONNECTED' : 'PIPE_CONNECT_FAILED'));
        socket.on('end', () => finish('PIPE_DISCONNECTED'));
        socket.on('close', () => finish(connected ? 'PIPE_DISCONNECTED' : 'PIPE_CONNECT_FAILED'));
        socket.once('connect', () => {
          connected = true;
          if (settled) return;
          if (this.#closed) return finish('CLIENT_CLOSED');
          if (signal?.aborted) return finish('REQUEST_CANCELLED');
          attempted = true;
          try { socket.write(frame, error => { if (error) finish('PIPE_WRITE_FAILED'); }); }
          catch { finish('PIPE_WRITE_FAILED'); }
        });
        if (signal?.aborted) finish('REQUEST_CANCELLED');
      } catch { finish('PIPE_CONNECT_FAILED'); }
    });
  }

  async listTools(options = {}) {
    const result = await this.#request('tools/list', { threadStartKind: 'all' }, false, options);
    if (!record(result) || !Array.isArray(result.tools)) throw new CodexDesktopError('INVALID_TOOL_CATALOG');
    return { tools: result.tools.filter(tool => record(tool) && TOOLS.includes(tool.name) && tool.namespace === 'codex_app')
      .map(tool => ({ name: tool.name, namespace: 'codex_app', ...(record(tool.inputSchema) ? { inputSchema: tool.inputSchema } : {}) })) };
  }

  async callTool(tool, args = {}, options = {}) {
    const argumentsValue = checkedArguments(tool, args, this.#callerThreadId, this.#unlockedThreadIds);
    const write = WRITE_TOOLS.has(tool);
    const result = await this.#request('tools/call', {
      arguments: argumentsValue, callerSource: 'codex', callId: 'aimix-call-' + randomUUID(),
      hostId: 'local', namespace: 'codex_app', threadId: this.#callerThreadId,
      tool, turnId: 'aimix-turn-' + randomUUID(),
    }, write, options);
    try { return validateNativeToolResult(result); }
    catch { throw new CodexDesktopError('INVALID_TOOL_RESULT', { uncertain: write }); }
  }

  async callJson(tool, args = {}, options = {}) {
    return decodeDesktopToolResult(await this.callTool(tool, args, options), { write: WRITE_TOOLS.has(tool) });
  }
  listThreads(args = {}, options = {}) { return this.callJson('list_threads', args, options); }
  readThread(args, options = {}) { return this.callJson('read_thread', args, options); }
  listProjects(options = {}) { return this.callJson('list_projects', {}, options); }
  getUsageLimits(options = {}) { return this.callJson('get_usage_limits', {}, options); }
  createThread(args, options = {}) { return this.callJson('create_thread', args, options); }
  setThreadTitle(args, options = {}) { return this.callJson('set_thread_title', args, options); }
  sendMessageToThread(args, options = {}) { return this.callJson('send_message_to_thread', args, options); }
  async navigateToThread(threadId) {
    const result = await this.callTool('navigate_to_codex_page', { threadId });
    if (!result.success) throw new CodexDesktopError('DESKTOP_NAVIGATION_FAILED');
  }
  close() {
    if (this.#closed) return;
    this.#closed = true;
    for (const entry of [...this.#active]) entry.close();
  }
}

function createCodexDesktopClient(options) { return new CodexDesktopClient(options); }

module.exports = Object.freeze({ CodexDesktopClient, CodexDesktopError, createCodexDesktopClient,
  decodeDesktopToolResult, MAX_FRAME_BYTES, ALLOWED_TOOLS: TOOLS });
