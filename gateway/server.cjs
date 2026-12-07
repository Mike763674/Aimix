'use strict';

const https = require('node:https');
const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { DeviceStore } = require('./device-store.cjs');
const { DownloadStore } = require('./download-store.cjs');
const { loadAppRelease, publicAppRelease, readAppRelease } = require('./app-release.cjs');
const { prepareCompression, sendBody, sendPrecompressed, pipeBody } = require('./response-compression.cjs');
const { catalogPageQuery } = require('../bridge/codex-catalog-query.cjs');
const { retiredForWorkspace, isIndependentClaudeAccount } = require('../bridge/claude-profile.cjs');

const COOKIE = '__Host-aimix_device';
const REMEMBERED_COOKIE_MAX_AGE = 400 * 24 * 60 * 60;
const PUBLIC = path.join(__dirname, 'public');
// The workbench's scripts and styles, as listed once in src/workbench-assets.json.
const WORKBENCH = require('../src/workbench-assets.json');
const STATIC = new Set(['/', '/index.html', ...WORKBENCH.styles, ...WORKBENCH.scripts]);
const PUBLIC_APP = new Map([
  ['/manifest.webmanifest', ['manifest.webmanifest', 'application/manifest+json; charset=utf-8']],
  ['/assets/app-icon.svg', ['assets/app-icon.svg', 'image/svg+xml']],
  ['/sw.js', ['sw.js', 'text/javascript; charset=utf-8']],
  ['/offline.html', ['offline.html', 'text/html; charset=utf-8']],
  ['/src/offline.css', ['src/offline.css', 'text/css; charset=utf-8']]
]);
const PROFILES = new Set(['lab-claude', 'lab-codex', 'codex-local']);
const isCodexProfile = id => /^codex-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id);
const CLAUDE_DIRECT_ACTIONS = new Set(['events', 'stream', 'screen', 'messages', 'stop', 'acknowledge', 'command', 'close-panel', 'confirm-effort', 'projects', 'select-project', 'preview-project', 'questions', 'answer', 'usage', 'context', 'close-window', 'changes', 'resume', 'transfer-options', 'transfer-preview']);
// Attachments are the only raw upload: a bounded file body, never JSON or a path.
const ATTACHMENT_MAX_BYTES = 4 * 1024 * 1024;
// Bootstrap contains state for persisted selections, not just the 50-entry
// recent catalog. Keep room for the supported 4096 operation records and
// Claude windows without dropping selected or unresolved conversations.
const BOOTSTRAP_MAX_BYTES = 16 * 1024 * 1024;
// A versioned asset URL names exact bytes. The bridge alone decides whether the
// requested version is current; only then may its response leave no-store.
const VERSIONED_ASSET = /^\?v=[0-9a-f]{16}$/;
const IMMUTABLE_ASSET = 'private, max-age=31536000, immutable';
// Long-lived event streams and short requests are bounded separately, so a
// page's own streams cannot starve its startup reads. All forwards together
// stay below the listener's socket ceiling.
const STREAM_LIMIT = 4, REQUEST_LIMIT = 12, FORWARD_LIMIT = 48;
// The phone polls every 10-30 seconds; keep its paired connection across those
// gaps. A peer that has not authenticated keeps the previous short allowance.
const KEEP_ALIVE_MS = 35000, ANONYMOUS_KEEP_ALIVE_MS = 5000;
// A TCP connection that never completes TLS is closed after this. Beyond the
// pending limit, a new connection drops the oldest one that has already waited
// several seconds without a handshake: a burst of real connections completes
// within that time, silent ones cannot fill the listener and lock the phone out.
const HANDSHAKE_TIMEOUT_MS = 10000, PENDING_HANDSHAKE_LIMIT = 32, PENDING_HANDSHAKE_EVICT_MS = 3000;
// A 4 MB attachment from a slow mobile uplink needs longer than an ordinary
// request body; every other request keeps the short receive deadline.
const RECEIVE_MS = 15000, ATTACHMENT_RECEIVE_MS = 60000;
const CLAUDE_ONLY_ACTIONS = new Set(['command', 'close-panel', 'confirm-effort', 'projects', 'select-project', 'preview-project', 'usage', 'context', 'close-window', 'resume']);
const equal = (left, right) => typeof left === 'string' && typeof right === 'string' &&
  Buffer.byteLength(left) === Buffer.byteLength(right) && crypto.timingSafeEqual(Buffer.from(left), Buffer.from(right));
class GatewayError extends Error {
  constructor(code, message, status = 400) { super(message); this.code = code; this.status = status; }
}
const fail = (code, message, status) => { throw new GatewayError(code, message, status); };

function originValue(value) {
  let parsed;
  try { parsed = new URL(value); } catch { fail('INVALID_PUBLIC_ORIGIN', '需要明确的 HTTPS 入口地址。'); }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.search || parsed.hash ||
      parsed.pathname !== '/' || parsed.origin !== value) fail('INVALID_PUBLIC_ORIGIN', '入口必须是无路径、无凭据的 HTTPS origin。');
  return parsed;
}

function cookieToken(header) {
  if (typeof header !== 'string' || header.length > 8192) return null;
  const found = [];
  for (const entry of header.split(';')) {
    const split = entry.indexOf('=');
    if (split > 0 && entry.slice(0, split).trim() === COOKIE) found.push(entry.slice(split + 1).trim());
  }
  return found.length === 1 && /^[A-Za-z0-9_-]{43}$/.test(found[0]) ? found[0] : null;
}

function routeFor(method, url) {
  // A retired account ID is never an alias for the spare account, including
  // previously issued window IDs and lifecycle actions from stale clients.
  if (retiredForWorkspace(/^\/api\/(?:profiles|apps)\/([^/]+)(?:\/|$)/.exec(url.pathname)?.[1], true)) {
    fail('PROTECTED_PROFILE', '旧 Claude 账号入口已退役，不接受读取或控制。', 403);
  }
  if (url.pathname === '/gateway/notifications') {
    if (method !== 'GET' || url.search) fail('METHOD_NOT_ALLOWED', '回复通知只接受无参数读取。', 405);
    return { stream: true, bootstrap: false, notifications: true, path: '/api/notifications' };
  }
  if (method === 'GET' && (STATIC.has(url.pathname) || ['/api/bootstrap', '/api/health', '/api/apps'].includes(url.pathname))) {
    // Two exact queries exist: a content version on a script/style asset, and
    // the bootstrap read that answers from the bridge's last discovery. The
    // HTML document itself is never versioned or cached.
    const versioned = STATIC.has(url.pathname) && !['/', '/index.html'].includes(url.pathname) && VERSIONED_ASSET.test(url.search);
    const snapshot = url.pathname === '/api/bootstrap' && url.search === '?snapshot=1';
    if (url.search && !versioned && !snapshot) fail('INVALID_QUERY', '此接口不接受查询参数。');
    return { stream: false, bootstrap: url.pathname === '/api/bootstrap', ...(versioned ? { versioned: true } : {}) };
  }
  if (/^\/api\/apps\/(claude-xx|claude-line02|codex-desktop)\/(start|close|show)$/.test(url.pathname)) {
    if (url.search) fail('INVALID_QUERY', '应用开关不接受查询参数。');
    if (method !== 'POST') fail('METHOD_NOT_ALLOWED', '应用开关需要明确提交。', 405);
    return { stream: false, bootstrap: false };
  }
  if (/^\/api\/apps\/(?:claude-xx|claude-line02)\/conversations$/.test(url.pathname)) {
    if (url.search || method !== 'GET') fail('METHOD_NOT_ALLOWED', '会话列表只接受无参数读取。', 405);
    return { stream: false, bootstrap: false };
  }
  if (/^\/api\/apps\/(?:claude-xx|claude-line02)\/start-options$/.test(url.pathname)) {
    if (url.search || method !== 'GET') fail('METHOD_NOT_ALLOWED', '启动项目选项只接受无参数读取。', 405);
    return { stream: false, bootstrap: false };
  }
  if (url.pathname === '/api/codex/usage') {
    if (method !== 'GET' || url.search) fail('METHOD_NOT_ALLOWED', 'Codex 额度只接受无参数读取。', 405);
    return { stream: false, bootstrap: false };
  }
  if (url.pathname === '/api/system') {
    if (method !== 'GET' || url.search) fail('METHOD_NOT_ALLOWED', '系统状态只接受无参数读取。', 405);
    return { stream: false, bootstrap: false };
  }
  if (url.pathname === '/api/attachments') {
    if (method !== 'POST' || url.search) fail('METHOD_NOT_ALLOWED', '附件只接受无参数上传。', 405);
    return { stream: false, bootstrap: false, attachment: true, timeoutMs: 30000 };
  }
  if (['/api/codex/conversations', '/api/codex/conversations/select', '/api/codex/conversations/create'].includes(url.pathname)) {
    if (url.pathname === '/api/codex/conversations' && method === 'GET') {
      try { catalogPageQuery(url); } catch (error) { fail(error.code, error.message, 400); }
    } else if (url.search) fail('INVALID_QUERY', '对话操作不接受查询参数。');
    const expectedMethod = url.pathname === '/api/codex/conversations' ? 'GET' : 'POST';
    if (method !== expectedMethod) fail('METHOD_NOT_ALLOWED', '请求方式不支持。', 405);
    return { stream: false, bootstrap: false, ...(url.pathname.endsWith('/create') ? { timeoutMs: 65000 } : url.pathname.endsWith('/select') ? { timeoutMs: 50000 } : {}) };
  }
  if (url.pathname === '/api/transfers' || /^\/api\/transfers\/[A-Za-z0-9_-]{8,80}(?:\/retry-options|\/acknowledge)?$/.test(url.pathname)) {
    if (url.search) fail('INVALID_QUERY', '转交接口不接受查询参数。');
    // Starting a transfer and releasing one the user has checked are the two
    // writes; everything else under this path is a read of a named record.
    const expected = url.pathname === '/api/transfers' || url.pathname.endsWith('/acknowledge') ? 'POST' : 'GET';
    if (method !== expected) fail('METHOD_NOT_ALLOWED', '转交接口不支持这个请求方式。', 405);
    // The bridge persists the request before executing any control step. The
    // gateway never retries a POST; reconnection only reads its request ID.
    return { stream: false, bootstrap: false, timeoutMs: 45000 };
  }
  const matched = /^\/api\/profiles\/([a-z0-9-]+)\/(events|stream|screen|messages|stop|disconnect|connect|renew|acknowledge|command|close-panel|confirm-effort|projects|select-project|preview-project|questions|answer|usage|context|close-window|changes|resume|transfer-options|transfer-preview)$/.exec(url.pathname);
  if (!matched) fail('NOT_FOUND', '接口不存在。', 404);
  if (!PROFILES.has(matched[1]) && !isIndependentClaudeAccount(matched[1]) && !isCodexProfile(matched[1])) fail('PROTECTED_PROFILE', '该入口不开放远程访问。', 403);
  const action = matched[2];
  if (['transfer-options', 'transfer-preview'].includes(action)) {
    if (!isIndependentClaudeAccount(matched[1]) && !isCodexProfile(matched[1])) fail('PROTECTED_PROFILE', '这个入口不支持任务转交。', 403);
    if (url.search) fail('INVALID_QUERY', '转交选项不接受查询参数。');
    if (method !== 'GET') fail('METHOD_NOT_ALLOWED', '转交选项只接受读取。', 405);
    return { stream: false, bootstrap: false, timeoutMs: 45000 };
  }
  // The bridge owns exact-process binding and capability checks. This gateway
  // forwards only known profile/action paths; it never discovers or selects an AI.
  if (isIndependentClaudeAccount(matched[1]) && matched[1].includes('--') && !CLAUDE_DIRECT_ACTIONS.has(action)) fail('PROTECTED_PROFILE', '此入口不开放该远程操作。', 403);
  if (action === 'acknowledge' && !isIndependentClaudeAccount(matched[1]) && !isCodexProfile(matched[1])) fail('METHOD_NOT_ALLOWED', '此入口不支持该操作。', 405);
  if (CLAUDE_ONLY_ACTIONS.has(action) && !isIndependentClaudeAccount(matched[1])) fail('METHOD_NOT_ALLOWED', '此入口不支持 Claude 本地命令。', 405);
  if (['projects', 'usage', 'context', 'changes'].includes(action) && url.search) fail('INVALID_QUERY', '此只读接口不接受查询参数。');
  if (action === 'changes' && !isIndependentClaudeAccount(matched[1]) && !isCodexProfile(matched[1])) fail('METHOD_NOT_ALLOWED', '此入口没有项目改动可查看。', 405);
  if (['questions', 'answer'].includes(action) && (!isIndependentClaudeAccount(matched[1]) && !isCodexProfile(matched[1]) || url.search)) fail('QUESTION_UNAVAILABLE', '此入口不接受该问答操作或参数。', 403);
  const read = ['events', 'stream', 'screen', 'projects', 'questions', 'usage', 'context', 'changes'].includes(action);
  if (action === 'screen' && (!isIndependentClaudeAccount(matched[1]) || url.search)) fail('SCREEN_UNAVAILABLE', '此入口不支持终端快照。', 403);
  if ((read && method !== 'GET') || (!read && method !== 'POST')) fail('METHOD_NOT_ALLOWED', '请求方式不支持。', 405);
  for (const [name, value] of url.searchParams) {
    const allowed = action === 'events' ? ['after', 'before', 'limit', 'recover'] : ['after'];
    if (!read || !allowed.includes(name) || url.searchParams.getAll(name).length !== 1 || !/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)) ||
        (name === 'limit' && (Number(value) < 1 || Number(value) > 500)) || (name === 'recover' && value !== '1')) {
      fail('INVALID_QUERY', '会话查询参数无效。');
    }
  }
  if (action === 'events' && url.searchParams.has('before') && url.searchParams.has('after')) fail('INVALID_QUERY', '历史游标不能同时向前和向后。');
  if (url.searchParams.has('recover') && (!url.searchParams.has('after') || url.searchParams.has('before') || url.searchParams.has('limit'))) {
    fail('INVALID_QUERY', '历史恢复需要单独的起始游标。');
  }
  if (['stop', 'answer'].includes(action) && isCodexProfile(matched[1])) return { stream: false, bootstrap: false, timeoutMs: action === 'answer' ? 155000 : 110000 };
  // Claude's final answer can include the option input and a separate, verified Submit.
  if (action === 'answer' && isIndependentClaudeAccount(matched[1])) return { stream: false, bootstrap: false, timeoutMs: 80000 };
  return { stream: action === 'stream', bootstrap: false, ...(action === 'usage' ? { timeoutMs: 22000 } : action === 'close-window' ? { timeoutMs: 30000 } : action === 'resume' ? { timeoutMs: 45000 } : {}) };
}

async function readAttachment(request) {
  if (!/^application\/octet-stream$/i.test(request.headers['content-type'] || '')) fail('ATTACHMENT_CONTENT_TYPE', '附件需要以文件内容上传。', 415);
  const name = request.headers['x-aimix-filename'];
  if (typeof name !== 'string' || !/^[A-Za-z0-9%._~!*'()-]{1,1024}$/.test(name)) fail('ATTACHMENT_NAME_INVALID', '附件文件名无效。');
  if (Number(request.headers['content-length']) > ATTACHMENT_MAX_BYTES) fail('ATTACHMENT_TOO_LARGE', '附件不能超过 4 MB。', 413);
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > ATTACHMENT_MAX_BYTES) fail('ATTACHMENT_TOO_LARGE', '附件不能超过 4 MB。', 413);
    chunks.push(chunk);
  }
  if (!size) fail('ATTACHMENT_EMPTY', '附件内容为空。');
  return { buffer: Buffer.concat(chunks), name };
}

async function readBody(request, maximum = 32768) {
  if (!/^application\/json(?:;|$)/i.test(request.headers['content-type'] || '')) fail('JSON_REQUIRED', '需要 JSON 请求。', 415);
  if (Number(request.headers['content-length']) > maximum) fail('BODY_TOO_LARGE', '请求内容过长。', 413);
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > maximum) fail('BODY_TOO_LARGE', '请求内容过长。', 413);
    chunks.push(chunk);
  }
  const buffer = Buffer.concat(chunks);
  let value;
  try { value = JSON.parse(buffer.toString('utf8')); } catch { fail('INVALID_JSON', '请求格式无效。'); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('INVALID_JSON', '请求必须是 JSON 对象。');
  return { value, buffer };
}

function createGateway({ projectRoot = path.join(__dirname, '..'), publicOrigin, backendPort = 43180, key, cert,
  store, now = Date.now, keepAliveTimeoutMs = KEEP_ALIVE_MS, anonymousKeepAliveTimeoutMs = ANONYMOUS_KEEP_ALIVE_MS } = {}) {
  const publicUrl = originValue(publicOrigin);
  if (!Number.isInteger(backendPort) || backendPort < 1 || backendPort > 65535 || !key || !cert) fail('INVALID_GATEWAY_CONFIG', '需要本机后端端口和明确的 TLS 证书。');
  if (![keepAliveTimeoutMs, anonymousKeepAliveTimeoutMs].every(value => Number.isSafeInteger(value) && value >= 1000 && value <= 120000)) fail('INVALID_GATEWAY_CONFIG', '连接保持时间必须在 1 到 120 秒之间。');
  const deviceStore = store || new DeviceStore({ projectRoot, now });
  const downloadStore = new DownloadStore({ projectRoot, now });
  const csrfSecret = crypto.randomBytes(32);
  const backendOrigin = 'http://127.0.0.1:' + backendPort;
  const connections = new Map();
  const sockets = new Set();
  const rates = new Map();
  let sweeping, startPromise, closePromise, closing = false;
  let healthPending = null;
  const deviceCsrf = device => crypto.createHmac('sha256', csrfSecret).update(device.id).digest('base64url');
  function bridgeHealth() {
    if (healthPending) return healthPending;
    healthPending = new Promise(resolve => {
      let settled = false;
      const finish = online => { if (!settled) { settled = true; resolve({ online }); } };
      const probe = http.get({ hostname: '127.0.0.1', port: backendPort, path: '/api/health', agent: false }, incoming => {
        let text = '';
        incoming.on('data', chunk => { text += chunk; if (text.length > 8192) incoming.destroy(); });
        incoming.once('end', () => {
          try { finish(incoming.statusCode === 200 && JSON.parse(text).ok === true); } catch { finish(false); }
        });
        incoming.once('error', () => finish(false));
        incoming.once('aborted', () => finish(false));
      });
      probe.setTimeout(2000, () => probe.destroy());
      probe.once('error', () => finish(false));
    }).finally(() => { healthPending = null; });
    return healthPending;
  }
  function rememberDevice(response, token, device) {
    const maxAge = device.expiresAt === null ? REMEMBERED_COOKIE_MAX_AGE
      : Math.max(0, Math.min(REMEMBERED_COOKIE_MAX_AGE, Math.floor((device.expiresAt - now()) / 1000)));
    response.setHeader('Set-Cookie', COOKIE + '=' + token + '; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=' + maxAge);
  }

  function responseHeaders(response) {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('X-Frame-Options', 'DENY');
    response.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    response.setHeader('Strict-Transport-Security', 'max-age=86400');
    response.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    response.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; font-src 'none'; worker-src 'self'; manifest-src 'self'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'; form-action 'self'");
  }
  function json(response, status, value) {
    if (response.destroyed || response.writableEnded) return;
    sendBody(response, status, 'application/json; charset=utf-8', JSON.stringify(value));
  }
  function throttle(key, maximum, interval = 60000) {
    const current = now();
    let item = rates.get(key);
    if (!item || current < item.start || current - item.start >= interval) { item = { start: current, count: 0 }; rates.set(key, item); }
    if (++item.count > maximum) fail('RATE_LIMITED', '请求过于频繁，请稍后再试。', 429);
  }
  const staticCache = new Map();
  async function readStaticCached(filePath) {
    const stat = await fs.stat(filePath);
    const cached = staticCache.get(filePath);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached;
    const raw = await fs.readFile(filePath);
    const gzip = raw.length >= 1024 ? require('node:zlib').gzipSync(raw) : null;
    const entry = { mtimeMs: stat.mtimeMs, size: stat.size, raw, gzip };
    staticCache.set(filePath, entry);
    return entry;
  }
  async function page(response, filename, contentType) {
    const entry = await readStaticCached(path.join(PUBLIC, filename));
    sendPrecompressed(response, 200, contentType, entry.raw, entry.gzip);
  }
  // Node applies server.keepAliveTimeout when a response finishes and clears it
  // when the next request starts. A socket keeps that long allowance only after
  // a paired device has used it; every other peer gets the short one and is
  // told so, which keeps unauthenticated idle sockets from filling the listener.
  const paired = new Map(), watched = new WeakSet(), shortened = new WeakSet();
  function pairSocket(socket, id) {
    if (!watched.has(socket)) { watched.add(socket); socket.once('close', () => paired.delete(socket)); }
    paired.set(socket, id);
  }
  function shortenIdle(socket) {
    if (socket.destroyed) return;
    shortened.add(socket); socket.setTimeout(anonymousKeepAliveTimeoutMs);
  }
  function idleAllowance(socket, response) {
    if (shortened.delete(socket)) socket.setTimeout(server.timeout || 0);
    if (anonymousKeepAliveTimeoutMs >= keepAliveTimeoutMs) return;
    if (!paired.has(socket)) response.setHeader('Keep-Alive', 'timeout=' + Math.floor(anonymousKeepAliveTimeoutMs / 1000));
    // Registered after Node's own finish handler, so this replaces its timer.
    // Pairing is read again here: this request may have authenticated the
    // socket, or revoked its device.
    response.once('finish', () => { if (!paired.has(socket)) shortenIdle(socket); });
  }
  function revokeConnections({ id }) {
    for (const connection of connections.get(id) || []) {
      connection.upstream?.destroy();
      connection.response.destroy();
    }
    connections.delete(id);
    rates.delete('read:' + id); rates.delete('write:' + id);
    // Idle sockets of that device lose the paired allowance at once.
    for (const [socket, owner] of paired) if (owner === id) { paired.delete(socket); shortenIdle(socket); }
  }
  deviceStore.on('revoked', revokeConnections);

  async function forward(request, response, route, device, url, bytes) {
    if (closing || request.aborted || response.destroyed || response.writableEnded) {
      fail('GATEWAY_CLOSING', '连接已关闭，操作没有继续转发。', 503);
    }
    // The page stream and the app's notification stream stay open for hours.
    // Count them apart from short reads and writes; revocation still walks
    // every entry of the device regardless of its kind.
    const lasting = Boolean(route.stream || route.notifications);
    const owned = connections.get(device.id) || new Set();
    let peers = 0, total = 0;
    for (const entry of owned) if (entry.lasting === lasting) peers++;
    for (const entries of connections.values()) total += entries.size;
    if (peers >= (lasting ? STREAM_LIMIT : REQUEST_LIMIT) || total >= FORWARD_LIMIT) {
      fail('CONNECTION_LIMIT', '此设备的连接数量已达上限。', 429);
    }
    const connection = { response, upstream: null, lasting };
    connections.set(device.id, owned); owned.add(connection);
    return new Promise(resolve => {
      let settled = false;
      // A revoked set is already detached; never drop the set that replaced it.
      const complete = () => { if (settled) return; settled = true; owned.delete(connection); if (!owned.size && connections.get(device.id) === owned) connections.delete(device.id); resolve(); };
      // Construct a fresh header set. Never forward device cookies, forwarded
      // identity headers, proxy authentication, or an arbitrary destination.
      const headers = { Host: '127.0.0.1:' + backendPort, Accept: route.stream ? 'text/event-stream' : '*/*' };
      if (route.notifications && request.headers['last-event-id'] !== undefined) {
        const cursor = request.headers['last-event-id'];
        if (typeof cursor !== 'string' || cursor.length > 160 || !/^[0-9a-f-]{36}:(0|[1-9][0-9]{0,15})$/.test(cursor)) {
          json(response, 400, { error: { code: 'INVALID_NOTIFICATION_CURSOR', message: '通知游标无效。' } }); complete(); return;
        }
        headers['Last-Event-ID'] = cursor;
      }
      if (request.method === 'POST') {
        headers.Origin = backendOrigin;
        headers['Content-Type'] = route.attachment ? 'application/octet-stream' : 'application/json';
        if (route.attachment) headers['X-AImix-Filename'] = route.filename;
        headers['Content-Length'] = bytes.length;
        headers['X-AImix-CSRF'] = request.headers['x-aimix-csrf'];
        if (request.headers['x-aimix-conversation'] !== undefined) headers['X-AImix-Conversation'] = request.headers['x-aimix-conversation'];
      }
      const upstream = http.request({ hostname: '127.0.0.1', port: backendPort, method: request.method,
        path: route.path || url.pathname + url.search, headers, agent: false }, async incoming => {
        try {
          if (route.bootstrap && incoming.statusCode === 200) {
            const chunks = []; let size = 0;
            for await (const chunk of incoming) {
              size += chunk.length;
              if (size > BOOTSTRAP_MAX_BYTES) throw new Error('Invalid bootstrap size');
              chunks.push(chunk);
            }
            const bootstrap = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            if (bootstrap?.mode !== 'lab' || !Array.isArray(bootstrap.profiles) || typeof bootstrap.csrfToken !== 'string') throw new Error('Invalid bootstrap');
            // Recheck pairing after the asynchronous upstream request so a
            // revoked device cannot receive a fresh bootstrap credential.
            const fresh = await deviceStore.authenticate(cookieToken(request.headers.cookie));
            if (!fresh || fresh.id !== device.id) { json(response, 401, { error: { code: 'DEVICE_AUTH_REQUIRED', message: '设备连接已失效，请重新配对。' } }); return; }
            // Refresh the browser's bounded cookie lifetime after successful
            // reauthentication. The trusted device itself has no fixed expiry.
            rememberDevice(response, cookieToken(request.headers.cookie), fresh);
            json(response, 200, { ...bootstrap, gateway: { authenticated: true, transport: 'pc-tls', csrfToken: deviceCsrf(fresh), device: fresh } });
          } else {
            const type = incoming.headers['content-type'] || 'application/octet-stream';
            // Only the bridge's exact answer for a matching version lifts the
            // default policy. Documents, APIs, errors, unversioned or stale
            // assets and any other upstream cache header remain no-store.
            if (route.versioned && incoming.statusCode === 200 && incoming.headers['cache-control'] === IMMUTABLE_ASSET) {
              response.setHeader('Cache-Control', IMMUTABLE_ASSET); response.setHeader('Vary', 'Accept-Encoding');
              const tag = incoming.headers.etag;
              if (typeof tag === 'string' && /^"[0-9a-f]{16}"$/.test(tag)) response.setHeader('ETag', tag);
            }
            pipeBody(response, incoming, type, { stream: route.stream });
            await new Promise(done => { response.once('finish', done); response.once('close', done); });
          }
        } catch {
          if (!response.headersSent) json(response, 502, { error: { code: 'BRIDGE_UNAVAILABLE', message: '本机服务返回异常，请重新同步状态。' } });
          else response.destroy();
        } finally { complete(); }
      });
      connection.upstream = upstream;
      // A transport failure never triggers another request. For a POST the
      // caller must treat this as unknown even if no response bytes arrived.
      upstream.on('error', () => {
        if (!response.headersSent) json(response, 502, { error: { code: request.method === 'POST' ? 'CONTROL_OUTCOME_UNKNOWN' : 'BRIDGE_UNAVAILABLE',
          message: request.method === 'POST' ? '操作结果未知，没有重发，请重新核对状态。' : '本机服务暂时不可用。' } });
        else response.destroy();
        complete();
      });
      upstream.setTimeout(route.notifications ? 90000 : route.stream ? 45000 : route.timeoutMs || 18000, () => upstream.destroy());
      response.once('close', () => { upstream.destroy(); complete(); });
      request.once('aborted', () => { upstream.destroy(); complete(); });
      upstream.end(bytes);
    });
  }

  const server = https.createServer({ key, cert, minVersion: 'TLSv1.2', maxHeaderSize: 16384, handshakeTimeout: HANDSHAKE_TIMEOUT_MS }, async (request, response) => {
    // IncomingMessage may be complete without emitting "end" until consumed
    // (notably a bodyless GET whose SSE response stays open). Time out only
    // unfinished request bodies, never the long-lived response itself.
    const receiveExpired = () => { if (!request.complete) request.destroy(); };
    const uploadAllowance = request.method === 'POST' && request.url === '/api/attachments' ? ATTACHMENT_RECEIVE_MS : RECEIVE_MS;
    const receiveDeadline = setTimeout(receiveExpired, uploadAllowance);
    const received = () => clearTimeout(receiveDeadline);
    request.once('end', received); request.once('close', received);
    responseHeaders(response);
    prepareCompression(request, response);
    idleAllowance(request.socket, response);
    try {
      if (closing) fail('GATEWAY_CLOSING', '连接服务正在关闭。', 503);
      if (request.headers.host !== publicUrl.host) fail('INVALID_HOST', '入口地址不匹配。', 403);
      if (request.headers.origin && request.headers.origin !== publicOrigin) fail('INVALID_ORIGIN', '拒绝跨站请求。', 403);
      if (typeof request.url !== 'string' || !request.url.startsWith('/') || request.url.startsWith('//') || /[\\#\u0000-\u0020]/.test(request.url)) fail('INVALID_TARGET', '请求目标无效。');
      const url = new URL(request.url, publicOrigin);
      if (url.origin !== publicOrigin) fail('INVALID_TARGET', '请求目标无效。');
      if (request.headers['sec-fetch-site'] === 'cross-site') {
        // A saved link may be opened from a different app or website. Only
        // serve the public landing document here, even if cookies are present.
        // Its subsequent same-origin session check restores existing trust;
        // this branch never exposes the workbench, APIs or device credentials.
        const publicEntry = request.method === 'GET' && ['/', '/gateway/pair', '/download'].includes(request.url) &&
          request.headers['sec-fetch-mode'] === 'navigate' && request.headers['sec-fetch-dest'] === 'document';
        if (publicEntry) return await page(response, request.url === '/download' ? 'download.html' : 'pair.html', 'text/html; charset=utf-8');
        fail('CROSS_SITE', '拒绝跨站请求。', 403);
      }
      const sessionRequest = url.pathname === '/gateway/session';
      const healthRequest = url.pathname === '/gateway/status';
      const downloadSession = url.pathname === '/gateway/download-session';
      const appReleaseRequest = ['/gateway/app-release', '/gateway/app-update.apk'].includes(url.pathname);
      const downloadAction = /^\/gateway\/download-(info|claim)$/.exec(url.pathname)?.[1];
      if (url.pathname === '/download/aimix.apk') fail('DOWNLOAD_LINK_REQUIRED', '请使用专属的一次性下载链接。', 410);
      if (['GET', 'HEAD'].includes(request.method) && url.pathname === '/download' && !url.search) {
        if (request.method === 'HEAD') { response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); response.end(); return; }
        return await page(response, 'download.html', 'text/html; charset=utf-8');
      }
      if (downloadAction && (request.method !== 'POST' || url.search || request.headers.range || request.headers['if-range'])) fail('INVALID_DOWNLOAD_REQUEST', '领取请求无效。', 400);
      if (sessionRequest || healthRequest || downloadSession || appReleaseRequest) {
        if (url.search) fail('INVALID_QUERY', '设备连接检查不接受查询参数。');
        if (request.method !== 'GET') fail('METHOD_NOT_ALLOWED', '设备连接检查只接受读取请求。', 405);
      }
      if (request.method === 'GET' && PUBLIC_APP.has(url.pathname) && !url.search) {
        const [file, type] = PUBLIC_APP.get(url.pathname);
        const entry = await readStaticCached(path.join(__dirname, '..', file));
        if (url.pathname === '/sw.js') response.setHeader('Service-Worker-Allowed', '/');
        sendPrecompressed(response, 200, type, entry.raw, entry.gzip);
        return;
      }
      if (request.method === 'POST' && request.headers.origin !== publicOrigin) fail('ORIGIN_REQUIRED', '写操作需要同源校验。', 403);
      if (request.method === 'GET' && ['/gateway/pair.css', '/gateway/pair.js', '/gateway/download.css', '/gateway/download.js'].includes(url.pathname) && !url.search) {
        return await page(response, path.basename(url.pathname), url.pathname.endsWith('.css') ? 'text/css; charset=utf-8' : 'text/javascript; charset=utf-8');
      }
      if (request.method === 'GET' && url.pathname === '/gateway/pair' && !url.search) return await page(response, 'pair.html', 'text/html; charset=utf-8');
      if (request.method === 'POST' && url.pathname === '/gateway/pair' && !url.search) {
        const { value } = await readBody(request, 2048);
        if (Object.keys(value).some(name => !['code', 'label'].includes(name))) fail('INVALID_FIELDS', '配对请求包含不支持的字段。');
        // Only failed attempts are limited. A code that is currently issued is
        // never refused by the limit, so a flood of wrong codes cannot keep
        // the owner from pairing; the 256-bit codes cannot be guessed anyway.
        if (!deviceStore.isPairingCode?.(value.code)) throttle('pair', 10);
        let paired;
        try { paired = await deviceStore.pair(value.code, value.label || '我的手机'); }
        catch (error) {
          const status = error.code === 'MAX_DEVICES' ? 409 : error.code === 'INVALID_LABEL' ? 400 : error.code === 'PAIRING_CODE_INVALID' ? 403 : 503;
          throw new GatewayError(status === 503 ? 'DEVICE_STORE_UNAVAILABLE' : error.code, status === 503 ? '设备存储暂时不可用。' : '配对未完成，请核对或重新生成配对码。', status);
        }
        rememberDevice(response, paired.token, paired.device);
        return json(response, 200, { ok: true });
      }
      const token = cookieToken(request.headers.cookie);
      const device = token ? await deviceStore.authenticate(token) : null;
      if (!device) {
        if (request.method === 'GET' && url.pathname === '/' && !url.search) return await page(response, 'pair.html', 'text/html; charset=utf-8');
        fail('DEVICE_AUTH_REQUIRED', '此设备尚未配对或连接已失效。', 401);
      }
      pairSocket(request.socket, device.id); response.removeHeader('Keep-Alive');
      const logoutAction = request.method === 'POST' && url.pathname === '/gateway/logout' && !url.search;
      if (request.method === 'POST') {
        if (request.headers['x-aimix-conversation'] !== undefined &&
            (typeof request.headers['x-aimix-conversation'] !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(request.headers['x-aimix-conversation']))) fail('INVALID_CONVERSATION', '会话身份无效。', 400);
        if (!equal(request.headers['x-aimix-device-csrf'], deviceCsrf(device))) fail('DEVICE_CSRF_REQUIRED', '设备请求验证失败，请重新载入页面。', 403);
        if (!downloadAction && !logoutAction && (typeof request.headers['x-aimix-csrf'] !== 'string' || !request.headers['x-aimix-csrf'])) fail('CSRF_REQUIRED', '需要本机服务的请求验证。', 403);
        throttle('write:' + device.id, 60);
      } else throttle('read:' + device.id, 300);
      if (sessionRequest) {
        rememberDevice(response, token, device);
        // A gateway restart rotates this token without changing the bridge's
        // instance. Foreground recovery refreshes it alongside current history
        // so the next explicit action need not fail once before recovering.
        return json(response, 200, { ok: true, authenticated: true,
          gateway: { authenticated: true, transport: 'pc-tls', csrfToken: deviceCsrf(device), device } });
      }
      if (downloadSession) return json(response, 200, { ok: true, csrfToken: deviceCsrf(device) });
      if (appReleaseRequest) {
        if (request.headers.range || request.headers['if-range']) fail('INVALID_UPDATE_REQUEST', '更新包需完整下载并校验。', 400);
        let release;
        try { release = url.pathname.endsWith('.apk') ? await readAppRelease(projectRoot) : await loadAppRelease(projectRoot); }
        catch (error) { throw new GatewayError(/^APP_RELEASE_[A-Z_]+$/.test(error.code || '') ? error.code : 'APP_RELEASE_UNAVAILABLE', '更新版本暂不可用，请稍后重试。', error.status === 409 ? 409 : 503); }
        const stillPaired = await deviceStore.authenticate(token);
        if (!stillPaired || stillPaired.id !== device.id) fail('DEVICE_AUTH_REQUIRED', '设备连接已失效。', 401);
        if (!release.bytes) return json(response, 200, publicAppRelease(release));
        response.writeHead(200, { 'Content-Type': 'application/vnd.android.package-archive', 'Content-Length': release.bytes.length,
          'Content-Disposition': 'attachment; filename="' + release.filename + '"', 'Accept-Ranges': 'none' });
        response.end(release.bytes); return;
      }
      if (downloadAction) {
        const { value } = await readBody(request, 1024);
        if (Object.keys(value).length !== 1 || typeof value.token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(value.token)) fail('INVALID_DOWNLOAD_REQUEST', '下载链接信息无效。');
        let download;
        try {
          await downloadStore.initialize();
          download = await downloadStore[downloadAction === 'claim' ? 'claim' : 'inspect'](value.token, device.id);
        } catch (error) {
          const code = /^DOWNLOAD_[A-Z_]+$/.test(error.code || '') ? error.code : 'DOWNLOAD_UNAVAILABLE';
          throw new GatewayError(code, '下载链接暂不可用。', [400, 403, 404, 409, 410, 503].includes(error.status) ? error.status : 503);
        }
        const stillPaired = await deviceStore.authenticate(token);
        if (!stillPaired || stillPaired.id !== device.id) fail('DEVICE_AUTH_REQUIRED', '设备连接已失效。', 401);
        if (downloadAction === 'info') return json(response, 200, download);
        response.writeHead(200, { 'Content-Type': 'application/vnd.android.package-archive',
          'Content-Disposition': 'attachment; filename="' + download.filename + '"', 'Content-Length': download.bytes.length, 'Accept-Ranges': 'none' });
        response.end(download.bytes);
        return;
      }
      if (healthRequest) {
        const health = await bridgeHealth();
        const stillPaired = await deviceStore.authenticate(token);
        if (!stillPaired || stillPaired.id !== device.id) fail('DEVICE_AUTH_REQUIRED', '设备连接已失效。', 401);
        return json(response, 200, { ok: true, checkedAt: now(), gateway: { online: true }, bridge: health });
      }
      if (request.method === 'POST' && url.pathname === '/gateway/logout' && !url.search) {
        const { value } = await readBody(request, 512);
        if (Object.keys(value).length) fail('INVALID_FIELDS', '退出设备不接受额外参数。');
        await deviceStore.revoke(device.id);
        response.setHeader('Set-Cookie', COOKIE + '=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0');
        return json(response, 200, { ok: true });
      }
      const route = routeFor(request.method, url);
      let bytes;
      if (route.attachment) { const upload = await readAttachment(request); bytes = upload.buffer; route.filename = upload.name; }
      else if (request.method === 'POST') {
        const payload = await readBody(request);
        if (url.pathname === '/api/transfers' && [payload.value.sourceProfileId, payload.value.target].some(id => retiredForWorkspace(id, true))) {
          fail('PROTECTED_PROFILE', '旧 Claude 工作入口已退役，不能转交。', 403);
        }
        bytes = payload.buffer;
      }
      // Authentication may expire or be revoked while a phone uploads the
      // request body. Revalidate immediately before creating the tracked local
      // request; there is no network retry or asynchronous gap after this check.
      if (request.method === 'POST') {
        const currentDevice = await deviceStore.authenticate(token);
        if (!currentDevice || currentDevice.id !== device.id) fail('DEVICE_AUTH_REQUIRED', '设备授权已失效，操作没有继续转发。', 401);
      }
      return await forward(request, response, route, device, url, bytes);
    } catch (error) {
      if (response.headersSent) { response.destroy(); return; }
      const known = error instanceof GatewayError;
      json(response, known ? error.status : 503, { error: { code: known ? error.code : 'GATEWAY_UNAVAILABLE', message: known ? error.message : '连接服务暂时不可用，请稍后重试。' } });
    }
  });
  // Bodies are bounded per request above (RECEIVE_MS / ATTACHMENT_RECEIVE_MS);
  // this outer limit only has to allow the longest of them.
  server.requestTimeout = ATTACHMENT_RECEIVE_MS + 5000;
  server.headersTimeout = 10000;
  // Idle sockets are bounded only by this value: Node's headers and request
  // timers run while a request is being received, not between requests.
  server.keepAliveTimeout = keepAliveTimeoutMs;
  // Paired traffic stays far below this (see FORWARD_LIMIT); the headroom is
  // for connections still in their TLS handshake, which are bounded below.
  server.maxConnections = 256;
  const pendingHandshakes = new Map();
  const handshakeKey = socket => socket.remoteAddress + ':' + socket.remotePort;
  server.on('connection', socket => {
    sockets.add(socket);
    const pendingKey = handshakeKey(socket);
    pendingHandshakes.set(pendingKey, { socket, since: Date.now() });
    socket.on('close', () => { sockets.delete(socket); if (pendingHandshakes.get(pendingKey)?.socket === socket) pendingHandshakes.delete(pendingKey); });
    trimPendingHandshakes();
  });
  // Also on a timer: a burst of silent connections that arrived together is
  // trimmed once it has waited, even if no further connection arrives.
  function trimPendingHandshakes() {
    const now = Date.now();
    for (const [pendingKey, pending] of pendingHandshakes) {
      if (pendingHandshakes.size <= PENDING_HANDSHAKE_LIMIT || now - pending.since < PENDING_HANDSHAKE_EVICT_MS) break;
      pendingHandshakes.delete(pendingKey); pending.socket.destroy();
    }
  }
  const handshakeSweep = setInterval(trimPendingHandshakes, 1000); handshakeSweep.unref();
  server.once('close', () => clearInterval(handshakeSweep));
  server.on('secureConnection', tlsSocket => { pendingHandshakes.delete(handshakeKey(tlsSocket)); });
  server.on('connect', (_request, socket) => socket.end('HTTP/1.1 405 Method Not Allowed\r\nConnection: close\r\n\r\n'));
  server.on('upgrade', (_request, socket) => socket.end('HTTP/1.1 405 Method Not Allowed\r\nConnection: close\r\n\r\n'));
  server.on('clientError', (_error, socket) => { if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n'); });
  return {
    server, deviceStore, downloadStore,
    listen(port = 43181) {
      if (closing) return Promise.reject(new GatewayError('GATEWAY_CLOSING', '已关闭的网关不能重新监听。', 503));
      if (startPromise) return startPromise;
      startPromise = (async () => {
        await deviceStore.initialize();
        if (closing) fail('GATEWAY_CLOSING', '启动已取消，网关保持关闭。', 503);
        await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', () => { server.off('error', reject); resolve(); }); });
        if (closing) fail('GATEWAY_CLOSING', '启动期间收到关闭请求。', 503);
        sweeping = setInterval(() => { void deviceStore.sweepExpired().catch(() => {
          for (const id of connections.keys()) revokeConnections({ id });
        }); }, 5000);
        sweeping.unref();
        return 'https://127.0.0.1:' + server.address().port;
      })();
      return startPromise;
    },
    close() {
      if (closePromise) return closePromise;
      closing = true; clearInterval(sweeping);
      closePromise = (async () => {
        await startPromise?.catch(() => {});
        clearInterval(sweeping);
        deviceStore.off('revoked', revokeConnections);
        for (const id of connections.keys()) revokeConnections({ id });
        for (const socket of sockets) socket.destroy();
        await new Promise(resolve => { if (!server.listening) return resolve(); server.close(resolve); });
      })();
      return closePromise;
    }
  };
}

module.exports = { createGateway, GatewayError, cookieToken, routeFor };
