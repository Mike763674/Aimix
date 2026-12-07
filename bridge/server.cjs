'use strict';
const { claudeAccountLabel, isClaudeProfileId, isSpareClaudeProfile, accountProfileId, retiredForWorkspace, isInstalledWorkspace,
  isIndependentClaudeAccount, matchesClaudePreset, matchesClaudeInstallation } = require('./claude-profile.cjs');

const http = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { LabSession } = require('./lab-session.cjs');
const { BridgeError } = require('./errors.cjs');
const { ReadOnlySession, loadReadSources } = require('./read-only-session.cjs');
const { PalReadOnlySession } = require('./pal-read-only-session.cjs');
const { ClaudeDirectControlSession } = require('./claude-direct-control-session.cjs');
const { loadControlSources, validateControlSources } = require('./control-sources.cjs');
const { CodexDesktopManager, loadCodexDesktopConfig } = require('./codex-desktop-manager.cjs');
const { ClaudeWindowManager } = require('./claude-window-manager.cjs');
const { CodexReconnectManager } = require('./codex-reconnect.cjs');
const { parseHistoryQuery, parseStreamCursor, HISTORY_RECOVERY } = require('./history-pagination.cjs');
const { catalogPageQuery } = require('./codex-catalog-query.cjs');
const { ReplyNotifications } = require('./reply-notifications.cjs');
const { readClaudeUsage, readClaudeContext } = require('./claude-readouts.cjs');
const { readSystemStatus, SystemAlerts } = require('./system-status.cjs');
const { QuotaReminders } = require('./quota-reminders.cjs');
const { readProjectChanges } = require('./project-changes.cjs');
const { saveAttachment, readAttachmentBody } = require('./attachments.cjs');
const { TransferManager } = require('./task-transfer.cjs');
const os = require('node:os');

const realProfiles = Object.freeze([
  Object.freeze({ id: 'pal-cli-lab', label: 'Claude Pal · 等待绑定', provider: 'claude', status: 'unbound', kind: 'real' })
]);
// A stream replay above this size is replaced by a reset (see openStream).
const STREAM_REPLAY_BYTES = 256 * 1024;
// The workbench's own scripts and styles are listed once, in
// src/workbench-assets.json (the page, gateway and Android shell must agree;
// tests/workbench-assets.test.cjs checks the copies that need literals).
const WORKBENCH = require('../src/workbench-assets.json');
const staticFiles = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/index.html', ['index.html', 'text/html; charset=utf-8']],
  ['/manifest.webmanifest', ['manifest.webmanifest', 'application/manifest+json; charset=utf-8']],
  ['/assets/app-icon.svg', ['assets/app-icon.svg', 'image/svg+xml']],
  ['/sw.js', ['sw.js', 'text/javascript; charset=utf-8']],
  ['/offline.html', ['offline.html', 'text/html; charset=utf-8']],
  ['/src/offline.css', ['src/offline.css', 'text/css; charset=utf-8']],
  ...[...WORKBENCH.styles, ...WORKBENCH.scripts].map(name => [name, [name.slice(1), name.endsWith('.css') ? 'text/css; charset=utf-8' : 'text/javascript; charset=utf-8']])
]);
// Workbench scripts and styles are addressed by content hash from the document,
// so a phone may keep them. The document itself, the service worker, the
// manifest and the offline fallback assets are never made cacheable.
const versionedFiles = new Set([...staticFiles.keys()].filter(name => name.startsWith('/src/') && name !== '/src/offline.css'));
const IMMUTABLE_CACHE = 'private, max-age=31536000, immutable';
const safeEqual = (a, b) => typeof a === 'string' && Buffer.byteLength(a) === Buffer.byteLength(b) && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

function createBridgeServer({ directory = path.join(__dirname, '..', '.aimix-lab', crypto.randomUUID()), projectRoot = path.join(__dirname, '..'), readSources = [], controlSources = [], codexConfig = null, claudePresets = [], lifecycleManager = null, productionWorkspace = false,
  createCodexManager = options => new CodexDesktopManager(options),
  createPresetManager = options => new ClaudeWindowManager(options),
  createCodexReconnectManager = options => new CodexReconnectManager(options),
  createControlSession = (binding, options) => new ClaudeDirectControlSession(binding, options),
  createSystemAlerts = options => new SystemAlerts(options), createQuotaReminders = options => new QuotaReminders(options),
  createTransferManager = options => new TransferManager(options),
  desktopConfig = null, createDesktopManager = null,
  attachmentsRoot = path.join(os.homedir(), 'Documents', 'AImix-Attachments') } = {}) {
  const labRelative = path.relative(path.resolve(projectRoot, '.aimix-lab'), path.resolve(directory));
  if (!labRelative || labRelative === '..' || labRelative.startsWith('..' + path.sep) || path.isAbsolute(labRelative)) {
    throw new BridgeError('INVALID_LAB_DIRECTORY', '测试日志必须保存在本项目的实验子目录中。');
  }
  const instanceId = crypto.randomUUID();
  const retirePal = productionWorkspace || isInstalledWorkspace(projectRoot);
  const retired = id => retiredForWorkspace(id, retirePal);
  // Retired metadata can remain on disk for audit. Filter before validation or
  // constructing any reader/controller, including injected historical sources.
  readSources = readSources.filter(source => !retired(source?.id));
  controlSources = controlSources.filter(source => !retired(source?.id));
  claudePresets = claudePresets.filter(preset => !retired(preset?.profileId));
  // A saved binding from another installation, or from an account whose
  // preset was removed, must never create a reader for that process on boot.
  const accountPresets = new Map(claudePresets.map(preset => [preset.profileId, preset]));
  readSources = readSources.filter(source => {
    if (!isIndependentClaudeAccount(source.id)) return true;
    const preset = accountPresets.get(accountProfileId(source.id));
    return matchesClaudePreset(source.binding, preset) && matchesClaudeInstallation(source.id, source.binding.executable, source.binding.configDir) &&
      typeof source.pythonPath === 'string' && typeof preset.pythonPath === 'string' &&
      path.win32.normalize(source.pythonPath).toLowerCase() === path.win32.normalize(preset.pythonPath).toLowerCase();
  });
  const restoredIds = new Set(readSources.map(source => source.id));
  controlSources = controlSources.filter(source => !isIndependentClaudeAccount(source.id) || restoredIds.has(source.id));
  const controls = new Map(validateControlSources(controlSources, readSources).map(source => [source.id, source]));
  const csrfToken = crypto.randomBytes(32).toString('base64url');
  const lab = new Map([
    ['lab-claude', new LabSession({ id: 'lab-claude', label: 'Claude 格式实验', provider: 'claude', directory })],
    ['lab-codex', new LabSession({ id: 'lab-codex', label: 'Codex 格式实验', provider: 'codex', directory })]
  ]);
  const streams = new Set();
  let codex = codexConfig?.enabled === true ? createCodexManager({ projectRoot, config: codexConfig }) : null;
  const readOnly = new Map();
  for (const source of readSources) {
    if (readOnly.has(source.id)) throw new BridgeError('DUPLICATE_READ_SOURCE', '只读入口重复。');
    if (isClaudeProfileId(source.id)) {
      if (source.mode !== 'read-only' || source.provider !== 'claude' || !source.binding ||
          source.binding.profileId !== source.id ||
          Object.keys(source).some((key) => !['id', 'label', 'mode', 'provider', 'binding', 'pythonPath'].includes(key))) {
        throw new BridgeError('INVALID_PAL_BINDING', 'Pal 只接受明确的只读绑定。', 403);
      }
      const control = controls.get(source.id);
      const options = {
        label: control ? claudeAccountLabel(source.id) + ' · 原进程控制' : source.label,
        pythonPath: source.pythonPath, projectRoot, allowSpareAccount: isSpareClaudeProfile(source.id),
        ...(control ? { control: { approvedConsolePids: control.approvedConsolePids,
          receiptDirectory: path.join(projectRoot, '.aimix-local', 'control-receipts') } } : {})
      };
      // Dependency injection is an in-process testing seam, never a field in a
      // local binding or an HTTP request. Production uses direct Claude control.
      readOnly.set(source.id, control ? createControlSession(source.binding, options) : new PalReadOnlySession(source.binding, options));
    } else readOnly.set(source.id, new ReadOnlySession(source));
  }
  // Claude updates the shared source list; Codex binding validates that same
  // list before saving its separate config. Keep just those transactions in
  // one lane while allowing their read-only discovery to run independently.
  let bindingChanges = Promise.resolve();
  const coordinateBinding = task => {
    const run = bindingChanges.then(task); bindingChanges = run.catch(() => {}); return run;
  };
  const presets = createPresetManager({ projectRoot, presets: claudePresets, sessions: readOnly, controls, createSession: createControlSession, coordinateBinding });
  const codexReconnect = createCodexReconnectManager({ projectRoot, lifecycleManager, getManager: () => codex,
    setManager: manager => { codex = manager; }, createManager: createCodexManager, coordinateBinding });
  // The usage each account last returned to a read the user started, kept in
  // memory for the transfer dialog. Nothing here asks an account for anything.
  const lastUsage = new Map();
  const rememberUsage = (account, result) => {
    if (result?.available !== true || !Array.isArray(result.windows)) return;
    lastUsage.set(account, { capturedAt: [result.capturedAt, result.checkedAt].find(Number.isSafeInteger) ?? Date.now(), stale: result.stale === true, windows: result.windows });
  };
  // Task transfer strings existing operations together on the user's request.
  // It exists only where original Claude windows are managed; otherwise its
  // routes answer that the feature is not available here.
  let transfers = null;
  if (typeof presets.profile === 'function') {
    transfers = createTransferManager({ projectRoot, attachmentsRoot, retirePal, getSession: id => readOnly.get(id) || null, windows: presets,
      lifecycle: lifecycleManager, getCodex: () => codex, refreshCodex: () => codexReconnect.refresh(), usage: account => lastUsage.get(account) || null });
  }
  const requireTransfers = () => { if (!transfers) throw new BridgeError('TRANSFER_UNAVAILABLE', '这台电脑上没有可以转交的入口。', 503); return transfers; };
  const transferMark = profile => { const origin = transfers?.origin(profile); return origin ? { ...profile, transfer: origin } : profile; };
  // Completion time of the last combined AI discovery. A cold page may start
  // from that window list while a refresh runs behind it; every session still
  // reports its own live state and re-verifies its identity before any input.
  let discoveredAt = null;
  const discover = () => Promise.all([presets.refresh(), codexReconnect.refresh()]).then(() => { discoveredAt = Date.now(); });
  const staticCache = new Map();
  let documentCache = null;
  async function staticAsset(file) {
    // Stat on every request: an edited file is served, and re-addressed, at once.
    const target = path.join(projectRoot, file), stat = await fs.stat(target), cached = staticCache.get(file);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.ctimeMs === stat.ctimeMs && cached.size === stat.size) return cached;
    const bytes = await fs.readFile(target);
    const entry = { mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, size: stat.size, bytes, hash: crypto.createHash('sha256').update(bytes).digest('hex').slice(0, 16) };
    staticCache.set(file, entry); return entry;
  }
  async function workbenchDocument(entry) {
    const hashes = new Map();
    await Promise.all([...versionedFiles].map(async name => {
      // A missing script still fails on its own request; its reference stays plain.
      try { hashes.set(name, (await staticAsset(staticFiles.get(name)[0])).hash); } catch { /* unversioned */ }
    }));
    const signature = entry.hash + [...versionedFiles].map(name => hashes.get(name) || '-').join('');
    if (documentCache?.signature !== signature) {
      // Only the served copy carries versions; index.html on disk is not changed.
      const html = entry.bytes.toString('utf8').replace(/(\s(?:src|href)=")([^"?#\s]+)(")/g, (match, open, reference, close) => {
        const hash = hashes.get('/' + reference.replace(/^\.?\//, ''));
        return hash ? open + reference + '?v=' + hash + close : match;
      });
      documentCache = { signature, bytes: Buffer.from(html, 'utf8') };
    }
    return documentCache.bytes;
  }
  let origin = null;
  let closePromise = null;
  const notifications = new ReplyNotifications({ retirePal, getSessions: () => [...readOnly.values(), ...(codex?.sessions.values() || [])] });
  const startedAt = Date.now();
  const readStatus = () => readSystemStatus({ projectRoot, version: require('../package.json').version, startedAt });
  // Phone alerts come only from local status files and usage the user already read.
  const systemAlerts = productionWorkspace ? createSystemAlerts({ projectRoot, notifications, readStatus }) : null;
  const quotaReminders = productionWorkspace ? createQuotaReminders({ projectRoot, notifications, retirePal }) : null;

  function headers(response) {
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    response.setHeader('X-Frame-Options', 'DENY');
    response.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; font-src 'none'; worker-src 'self'; manifest-src 'self'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'; form-action 'none'");
  }
  function json(response, status, data) { response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }); response.end(JSON.stringify(data)); }
  async function body(request, maximum = 32768) {
    if (!/^application\/json(?:;|$)/i.test(request.headers['content-type'] || '')) throw new BridgeError('JSON_REQUIRED', '请求必须使用 JSON。', 415);
    if (Number(request.headers['content-length']) > maximum) throw new BridgeError('BODY_TOO_LARGE', '输入内容过长。', 413);
    const chunks = []; let size = 0;
    for await (const chunk of request) { size += chunk.length; if (size > maximum) throw new BridgeError('BODY_TOO_LARGE', '输入内容过长。', 413); chunks.push(chunk); }
    try { const value = JSON.parse(Buffer.concat(chunks).toString('utf8')); if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(); return value; }
    catch { throw new BridgeError('INVALID_JSON', 'JSON 内容无效。'); }
  }
  function sessionFor(id) {
    if (retired(id)) throw new BridgeError('PROTECTED_PROFILE', '该工作入口已退役，拒绝读取或控制。', 403);
    presets.assertAvailable(id);
    if (readOnly.has(id)) return readOnly.get(id);
    const desktop = codex?.get(id);
    if (desktop) return desktop;
    if (id === 'pal-cli-lab') throw new BridgeError('UNBOUND_PROFILE', '等待用户明确指定 Pal CLI；当前没有实机绑定。', 403);
    const session = lab.get(id);
    if (!session) throw new BridgeError('UNKNOWN_PROFILE', '工具入口不存在。', 404);
    return session;
  }
  function openStream(request, response, session, after) {
    if (closePromise || response.closed || response.destroyed || request.destroyed) {
      if (!response.headersSent && !response.destroyed) response.writeHead(503).end();
      else response.destroy();
      return;
    }
    response.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    streams.add(response);
    let cleaned = false;
    let heartbeat = null;
    const frame = (event, value, id) => (id === undefined ? '' : 'id: ' + id + '\n') + 'event: ' + event + '\ndata: ' + JSON.stringify(value) + '\n\n';
    const write = (text) => {
      if (cleaned || response.destroyed || response.writableEnded) return false;
      if (response.writableLength > 512 * 1024) { response.destroy(); return false; }
      response.write(text);
      return true;
    };
    const send = (event, value, id) => write(frame(event, value, id));
    const onTranscript = (event) => send('transcript', { ...event, conversationId: session.info().conversationId ?? null }, event.seq);
    const onState = (state) => send('state', { ...state, conversationId: session.info().conversationId ?? null });
    const onReset = (reset) => send('reset', reset);
    // A window rebound to a resumed conversation ends its old stream; the phone
    // reconnects and reads the new conversation from its start.
    const onReplaced = () => response.end();
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      clearInterval(heartbeat);
      streams.delete(response);
      session.off('transcript', onTranscript); session.off('state', onState); session.off('reset', onReset); session.off('replaced', onReplaced);
    };
    response.once('close', cleanup);
    session.on('transcript', onTranscript); session.on('state', onState); session.on('reset', onReset); session.on('replaced', onReplaced);
    try {
      // The replay and the first state are written in one synchronous pass, so a
      // single snapshot gives every one of them the same conversation identity.
      const replay = session.readEvents(after).events, initial = session.info(), conversationId = initial.conversationId ?? null;
      // A cursor far behind the live history would make one replay larger than
      // the stream's send buffer; that stream would be dropped and reopened at
      // the same cursor forever. Such a client resynchronizes through the
      // paginated history instead, and reopens the stream at its new cursor.
      // The frames are built once and measured as they will be sent.
      const frames = [];
      let replayBytes = 0;
      for (const event of replay) {
        const text = frame('transcript', { ...event, conversationId }, event.seq);
        replayBytes += Buffer.byteLength(text, 'utf8');
        if (replayBytes > STREAM_REPLAY_BYTES) break;
        frames.push(text);
      }
      if (replayBytes > STREAM_REPLAY_BYTES) {
        send('reset', { code: 'STREAM_REPLAY_TOO_LARGE' });
        response.end(); cleanup(); return;
      }
      for (const text of frames) { if (!write(text)) break; }
      send('state', { status: initial.status, capabilities: initial.capabilities, control: initial.control,
        executionStatus: initial.executionStatus, sourceStatus: initial.sourceStatus, code: initial.errorCode,
        connectionRecovery: initial.connectionRecovery ?? null, conversationId,
        ...(initial.historyOnly ? { historyOnly: true, historyRevision: initial.historyRevision,
          historyTruncated: initial.historyTruncated, historyNoText: initial.historyNoText } : {}) });
      if (!cleaned && !response.closed && !response.destroyed) {
        heartbeat = setInterval(() => send('heartbeat', { instanceId }), 15000); heartbeat.unref();
      } else cleanup();
    } catch (error) {
      cleanup();
      throw error;
    }
  }
  const server = http.createServer(async (request, response) => {
    headers(response);
    try {
      if (closePromise) throw new BridgeError('BRIDGE_CLOSING', '本地服务正在关闭。', 503);
      const allowedHost = new URL(origin).host;
      if (request.headers.host !== allowedHost) throw new BridgeError('INVALID_HOST', '仅允许本机服务地址。', 403);
      if (request.headers.origin && request.headers.origin !== origin) throw new BridgeError('INVALID_ORIGIN', '拒绝跨站请求。', 403);
      if (request.headers['sec-fetch-site'] === 'cross-site') throw new BridgeError('CROSS_SITE', '拒绝跨站请求。', 403);
      const url = new URL(request.url, origin);
      if (request.method === 'GET' && staticFiles.has(url.pathname)) {
        const [file, type] = staticFiles.get(url.pathname);
        const entry = await staticAsset(file);
        const content = file === 'index.html' ? await workbenchDocument(entry) : entry.bytes;
        if (url.pathname === '/sw.js') response.setHeader('Service-Worker-Allowed', '/');
        // Only the exact current content address is long-lived. A stale, missing
        // or different query keeps the default no-store and gets today's bytes.
        if (versionedFiles.has(url.pathname) && url.search === '?v=' + entry.hash) {
          response.setHeader('Cache-Control', IMMUTABLE_CACHE); response.setHeader('ETag', '"' + entry.hash + '"');
        }
        response.writeHead(200, { 'Content-Type': type, 'Content-Length': content.length }); return response.end(content);
      }
      if (retired(/^\/api\/(?:profiles|apps)\/([^/]+)(?:\/|$)/.exec(url.pathname)?.[1])) {
        throw new BridgeError('PROTECTED_PROFILE', '该工作入口已退役，拒绝读取或控制。', 403);
      }
      if (url.pathname === '/api/notifications') {
        if (request.method !== 'GET' || url.search) throw new BridgeError('METHOD_NOT_ALLOWED', '回复通知只接受无参数读取。', 405);
        notifications.refresh();
        return notifications.open(request, response);
      }
      if (request.method === 'GET' && url.pathname === '/api/bootstrap') {
        const snapshot = url.search === '?snapshot=1';
        if (url.search && !snapshot) throw new BridgeError('INVALID_QUERY', '工作台连接配置只接受 snapshot=1 查询。');
        // The three providers own separate state and retain their own single-
        // flight refreshes. One slow scan need not delay starting the others.
        let discovery = null;
        if (snapshot && discoveredAt !== null) {
          // A cold page asks for the last completed discovery and follows with
          // the plain route. The refresh it starts (or joins) here is not awaited
          // and cannot fail this response; nothing below skips a session check.
          discovery = { snapshot: true, ageMs: Math.max(0, Date.now() - discoveredAt), refreshing: true };
          void discover().catch(() => {});
        } else await discover();
        return json(response, 200, { mode: 'lab', version: require('../package.json').version, instanceId, csrfToken,
          historyPagination: { version: 1, defaultLimit: 200, maxLimit: 500 },
          historyRecovery: HISTORY_RECOVERY,
          ...(discovery ? { discovery } : {}),
          ...(productionWorkspace ? { productionWorkspace: { enabled: true, retiredClaudeAccounts: ['pal-cli-lab'], preferredCodexThreadId: codex?.config?.preferredThreadId || codexConfig?.preferredThreadId || null } } : {}),
          // The retired desktop-client reader keeps its disabled protocol shape.
          claudeDesktop: { enabled: false },
          // Whether transfers exist here, and the latest one, so a page that
          // reconnects can show where it stands.
          ...(transfers ? { transfer: { available: true, latest: transfers.activity() } } : {}),
          profiles: [...lab.values(), ...[...readOnly.values()].filter(session => !presets.has(session.id))].map(session => session.info())
            .concat(realProfiles.filter(profile => !readOnly.has(profile.id) && !presets.has(profile.id)), presets.infoProfiles().map(transferMark), (codex?.infoProfiles() || []).map(transferMark))
            .filter(profile => !retired(profile.id)) });
      }
      if (request.method === 'GET' && url.pathname === '/api/health') {
        // This is bridge liveness, including the gateway's two-second probe.
        // AI discovery belongs to bootstrap, not the health response path.
        return json(response, 200, { ok: true, mode: 'lab', realControlEnabled: [...readOnly.values(), ...(codex?.sessions.values() || [])].some(session => session.info().capabilities.write || session.info().capabilities.stop), readOnlySources: readOnly.size, controlSources: controls.size, codexDesktopConfigured: Boolean(codex) });
      }
      if (url.pathname === '/api/apps') {
        if (request.method !== 'GET' || url.search) throw new BridgeError('METHOD_NOT_ALLOWED', '应用状态只接受无参数 GET。', 405);
        // The Codex identity read takes the same per-application lock as the
        // Codex status check, so the two stay serialized while they overlap the
        // other applications. The read-only client view depends on neither.
        const status = lifecycleManager ? lifecycleManager.status() : Promise.resolve({ applications: [] });
        const independent = codexReconnect.refresh();
        independent.catch(() => {});
        const state = await status;
        // Claude discovery stays behind status(): a start that status() has just
        // assisted must be visible to the discovery of this same request.
        await Promise.all([presets.refresh(), independent]); discoveredAt = Date.now();
        return json(response, 200, { ...state, applications: state.applications.filter(item => !retired(item.id)), instanceId });
      }
      const startOptions = /^\/api\/apps\/(pal-cli-lab|claude-xx|claude-line02)\/start-options$/.exec(url.pathname);
      if (startOptions) {
        if (request.method !== 'GET' || url.search) throw new BridgeError('METHOD_NOT_ALLOWED', '启动项目选项只接受无参数 GET。', 405);
        if (!lifecycleManager || typeof lifecycleManager.startOptions !== 'function') throw new BridgeError('APP_LIFECYCLE_UNAVAILABLE', '尚未配置原应用快捷方式。', 503);
        return json(response, 200, { ...await lifecycleManager.startOptions(startOptions[1]), instanceId });
      }
      const conversationList = /^\/api\/apps\/(pal-cli-lab|claude-xx|claude-line02)\/conversations$/.exec(url.pathname);
      if (conversationList) {
        // Closed conversations a new window of this account could /resume.
        if (request.method !== 'GET' || url.search) throw new BridgeError('METHOD_NOT_ALLOWED', '会话列表只接受无参数读取。', 405);
        if (!lifecycleManager || typeof lifecycleManager.startOptions !== 'function' || typeof presets.conversations !== 'function') throw new BridgeError('APP_LIFECYCLE_UNAVAILABLE', '尚未配置原应用快捷方式。', 503);
        const options = await lifecycleManager.startOptions(conversationList[1], { includeDesktopFolders: false });
        await presets.refresh();
        return json(response, 200, { ...await presets.conversations(conversationList[1], { desktopPath: options.desktopPath, defaultProject: options.defaultProjectPath,
          ...(options.projectSelection ? { projectSelection: options.projectSelection } : {}) }), id: conversationList[1], instanceId });
      }
      const applicationAction = /^\/api\/apps\/(pal-cli-lab|claude-xx|claude-line02|codex-desktop)\/(start|close|show)$/.exec(url.pathname);
      if (applicationAction) {
        if (request.method !== 'POST' || url.search) throw new BridgeError('METHOD_NOT_ALLOWED', '应用启停只接受无查询参数 POST。', 405);
        if (!safeEqual(request.headers['x-aimix-csrf'], csrfToken)) throw new BridgeError('CSRF_REQUIRED', '请求验证失败，请刷新本地页面。', 403);
        if (!lifecycleManager) throw new BridgeError('APP_LIFECYCLE_UNAVAILABLE', '尚未配置原应用快捷方式，未执行启停。', 503);
        const input = await body(request);
        const [, id, action] = applicationAction;
        const startWithProject = action === 'start' && id !== 'codex-desktop';
        const allowedFields = startWithProject ? ['requestId', 'project', 'trustSelectedProject'] : ['requestId'];
        if (Object.keys(input).some(key => !allowedFields.includes(key)) || typeof input.requestId !== 'string' || !/^[a-zA-Z0-9_-]{8,80}$/.test(input.requestId)) {
          throw new BridgeError('INVALID_FIELDS', '启停请求仅允许有效的请求编号，不能指定进程、路径或命令。');
        }
        const result = await lifecycleManager[action](id, { requestId: input.requestId,
          ...(startWithProject && input.project !== undefined ? { project: input.project } : {}),
          ...(startWithProject && input.trustSelectedProject !== undefined ? { trustSelectedProject: input.trustSelectedProject } : {}) });
        await presets.refresh({ force: true });
        await codexReconnect.refresh({ force: true });
        return json(response, 200, { ...result, instanceId });
      }
      if (url.pathname === '/api/system') {
        if (request.method !== 'GET' || url.search) throw new BridgeError('METHOD_NOT_ALLOWED', '系统状态只接受无参数读取。', 405);
        return json(response, 200, { ...await readStatus(), instanceId });
      }
      if (url.pathname === '/api/attachments') {
        if (request.method !== 'POST' || url.search) throw new BridgeError('METHOD_NOT_ALLOWED', '附件只接受无参数上传。', 405);
        if (!safeEqual(request.headers['x-aimix-csrf'], csrfToken)) throw new BridgeError('CSRF_REQUIRED', '请求验证失败，请刷新本地页面。', 403);
        const bytes = await readAttachmentBody(request);
        return json(response, 201, { ...await saveAttachment(bytes, request.headers['x-aimix-filename'], { root: attachmentsRoot }), instanceId });
      }
      if (url.pathname === '/api/codex/usage') {
        if (request.method !== 'GET' || url.search) throw new BridgeError('METHOD_NOT_ALLOWED', 'Codex 额度只接受无参数读取。', 405);
        await codexReconnect.refresh();
        const usage = codex && typeof codex.usage === 'function' ? await codex.usage() : { available: false, source: 'codex-account', windows: [], checkedAt: Date.now(), errorCode: 'CODEX_UNAVAILABLE' };
        void quotaReminders?.observe('codex', usage); rememberUsage('codex', usage);
        return json(response, 200, { ...usage, instanceId });
      }
      if (url.pathname === '/api/codex/conversations' || ['/api/codex/conversations/select', '/api/codex/conversations/create'].includes(url.pathname)) {
        const listing = url.pathname === '/api/codex/conversations' && request.method === 'GET';
        if (!listing && url.search) throw new BridgeError('INVALID_QUERY', '对话操作不接受额外查询参数。', 400);
        const page = listing ? catalogPageQuery(url) : null;
        await codexReconnect.refresh();
        if (!codex) {
          if (page) throw new BridgeError('CODEX_DESKTOP_UNAVAILABLE', '尚未绑定当前 Codex 桌面实例。', 503);
          if (request.method === 'GET' && url.pathname === '/api/codex/conversations') return json(response, 200, { available: false, canCreate: false, conversations: [], projects: [], instanceId });
          throw new BridgeError('CODEX_DESKTOP_UNAVAILABLE', '尚未绑定当前 Codex 桌面实例。', 503);
        }
        if (listing) return json(response, 200, { ...await (page ? codex.historyCatalogPage(page.cursor) : codex.catalog()), instanceId });
        if (request.method !== 'POST' || url.pathname === '/api/codex/conversations') throw new BridgeError('METHOD_NOT_ALLOWED', '不支持此请求方式。', 405);
        if (!safeEqual(request.headers['x-aimix-csrf'], csrfToken)) throw new BridgeError('CSRF_REQUIRED', '请求验证失败，请刷新本地页面。', 403);
        const input = await body(request);
        if (url.pathname.endsWith('/select')) {
          if (Object.keys(input).some(key => key !== 'threadId')) throw new BridgeError('INVALID_FIELDS', '选择对话只能指定已列出的对话编号。');
          const session = await codex.select(input.threadId);
          return json(response, 200, { profile: session.info(), instanceId });
        }
        if (Object.keys(input).some(key => !['requestId', 'prompt', 'title', 'projectId'].includes(key))) throw new BridgeError('INVALID_FIELDS', '新建对话不能指定进程、路径、模型或网络环境。');
        const created = await codex.create(input);
        return json(response, 201, { profile: created.session.info(), threadId: created.threadId, instanceId });
      }
      if (url.pathname === '/api/transfers' || url.pathname.startsWith('/api/transfers/')) {
        // A transfer names a listed conversation and a fixed target entry.
        // It never carries a path, a process or a command; the manager checks
        // the rest against the original windows itself.
        if (url.search) throw new BridgeError('INVALID_QUERY', '转交接口不接受查询参数。');
        if (url.pathname === '/api/transfers') {
          if (request.method !== 'POST') throw new BridgeError('METHOD_NOT_ALLOWED', '发起转交需要明确提交。', 405);
          if (!safeEqual(request.headers['x-aimix-csrf'], csrfToken)) throw new BridgeError('CSRF_REQUIRED', '请求验证失败，请刷新本地页面。', 403);
          const manager = requireTransfers();
          return json(response, 202, { transfer: await manager.start(await body(request)), instanceId });
        }
        const selected = /^\/api\/transfers\/([A-Za-z0-9_-]{8,80})(\/retry-options|\/acknowledge)?$/.exec(url.pathname);
        if (!selected) throw new BridgeError('NOT_FOUND', '该接口不存在。', 404);
        if (selected[2] === '/acknowledge') {
          // The user says they checked a transfer whose outcome was unknown.
          // It names that transfer only; nothing is sent, repeated or closed.
          if (request.method !== 'POST') throw new BridgeError('METHOD_NOT_ALLOWED', '解除未决转交需要明确提交。', 405);
          if (!safeEqual(request.headers['x-aimix-csrf'], csrfToken)) throw new BridgeError('CSRF_REQUIRED', '请求验证失败，请刷新本地页面。', 403);
          if (Object.keys(await body(request)).length) throw new BridgeError('INVALID_FIELDS', '解除未决转交不接受其他内容。', 400);
          const manager = requireTransfers();
          return json(response, 200, { transfer: await manager.acknowledge(selected[1]), instanceId });
        }
        if (request.method !== 'GET') throw new BridgeError('METHOD_NOT_ALLOWED', '转交进度只接受读取。', 405);
        const manager = requireTransfers();
        return json(response, 200, selected[2] ? { ...await manager.retryOptions(selected[1]), instanceId } : { transfer: await manager.status(selected[1]), instanceId });
      }
      const match = /^\/api\/profiles\/([a-z0-9-]+)\/(events|stream|screen|messages|stop|disconnect|connect|renew|acknowledge|command|close-panel|confirm-effort|projects|select-project|preview-project|questions|answer|usage|context|close-window|changes|resume|transfer-options|transfer-preview)$/.exec(url.pathname);
      if (!match) throw new BridgeError('NOT_FOUND', '该接口不存在。', 404);
      // While a reconnect swaps Codex managers, the old one is already closed.
      // A conversation request waits (bounded) for the replacement instead of
      // failing on the closed manager or attaching a stream to a dead session.
      if (match[1].startsWith('codex-')) await codexReconnect.settled?.();
      if (['transfer-options', 'transfer-preview'].includes(match[2])) {
        // Read-only: who could take this conversation's task over, and what the
        // handoff summary would say. Nothing is written, stopped or sent.
        if (request.method !== 'GET' || url.search) throw new BridgeError('METHOD_NOT_ALLOWED', '转交选项只接受无参数读取。', 405);
        const manager = requireTransfers();
        return json(response, 200, { ...await (match[2] === 'transfer-options' ? manager.options(match[1]) : manager.preview(match[1])), instanceId });
      }
      if (match[2] === 'changes') {
        // Read-only git status/diff of the folder this window or thread works in.
        // It needs no console control, so a window being re-verified still answers.
        if (request.method !== 'GET' || url.search) throw new BridgeError('METHOD_NOT_ALLOWED', '项目改动只接受无参数读取。', 405);
        let projectPath = null;
        if (isClaudeProfileId(match[1])) {
          if (typeof presets.windowProject !== 'function' || !presets.has(match[1])) throw new BridgeError('PROJECT_UNAVAILABLE', '此入口没有可查看的项目目录。', 403);
          projectPath = presets.windowProject(match[1]);
        } else {
          const desktop = codex?.get(match[1]);
          if (!desktop || desktop.protected || !desktop.entry?.cwd) throw new BridgeError('PROJECT_UNAVAILABLE', '此入口没有可查看的项目目录。', 403);
          projectPath = desktop.entry.cwd;
        }
        return json(response, 200, { ...await readProjectChanges(projectPath), profileId: match[1], instanceId });
      }
      if (match[2] === 'close-window') {
        // Handled before sessionFor: a window whose connection check failed can
        // still be closed, but only by the exact process bound to this route.
        if (request.method !== 'POST' || url.search) throw new BridgeError('METHOD_NOT_ALLOWED', '关闭窗口只接受无查询参数的 POST。', 405);
        if (!safeEqual(request.headers['x-aimix-csrf'], csrfToken)) throw new BridgeError('CSRF_REQUIRED', '请求验证失败，请刷新本地页面。', 403);
        if (!isClaudeProfileId(match[1]) || typeof presets.windowTarget !== 'function' || typeof lifecycleManager?.closeWindow !== 'function') {
          throw new BridgeError('WINDOW_CLOSE_UNAVAILABLE', '此入口不支持单独关闭窗口。', 403);
        }
        const input = await body(request);
        if (Object.keys(input).some(key => key !== 'requestId') || typeof input.requestId !== 'string' || !/^[a-zA-Z0-9_-]{8,80}$/.test(input.requestId)) {
          throw new BridgeError('INVALID_FIELDS', '关闭窗口只接受请求编号，不能指定进程或路径。');
        }
        const selected = presets.windowTarget(match[1]), expected = request.headers['x-aimix-conversation'];
        if (expected !== undefined && (typeof expected !== 'string' || expected.toLowerCase() !== String(selected.sessionId).toLowerCase())) {
          throw new BridgeError('CONVERSATION_CHANGED', '原窗口的会话已变化，未关闭任何进程。请重新核对目标。', 409);
        }
        const result = await lifecycleManager.closeWindow(accountProfileId(match[1]), { requestId: input.requestId, target: selected.target, consolePids: selected.consolePids });
        await presets.refresh({ force: true });
        return json(response, 200, { ...result, profileId: match[1], instanceId });
      }
      const session = sessionFor(match[1]);
      const action = match[2];
      if (['usage', 'context'].includes(action)) {
        if (request.method !== 'GET' || url.search) throw new BridgeError('METHOD_NOT_ALLOWED', '只读额度与上下文只接受无参数读取。', 405);
        if (!isClaudeProfileId(match[1]) || !controls.has(match[1])) throw new BridgeError('CLAUDE_READOUT_UNAVAILABLE', '此入口未绑定原 Claude。', 403);
        const result = await (action === 'usage' ? readClaudeUsage(session) : readClaudeContext(session));
        if (action === 'usage') { void quotaReminders?.observe(accountProfileId(match[1]), result); rememberUsage(accountProfileId(match[1]), result); }
        return json(response, 200, { ...result, profileId: session.id, conversationId: session.info().conversationId ?? null, instanceId });
      }
      if (action === 'questions') {
        if (request.method !== 'GET' || url.search) throw new BridgeError('METHOD_NOT_ALLOWED', '待回答问题只接受无参数读取。', 405);
        const result = typeof session.questions === 'function' ? await session.questions() : { requests: [], available: false };
        return json(response, 200, { ...result, profileId: session.id, conversationId: session.info().conversationId ?? null, instanceId });
      }
      if (request.method === 'GET' && action === 'events') {
        const { after, paging } = parseHistoryQuery(url);
        // An older page is retained history and never advances a live cursor,
        // so it does not wait for a fresh poll behind the session's own queue.
        if (paging?.before === undefined) await session.pump();
        return json(response, 200, { ...session.readEvents(after, paging), conversationId: session.info().conversationId ?? null, instanceId });
      }
      if (request.method === 'GET' && action === 'stream') { const after = parseStreamCursor(url); await session.pump(); return openStream(request, response, session, after); }
      if (request.method === 'GET' && action === 'projects') {
        if (url.search || !controls.has(match[1]) || typeof session.projects !== 'function') throw new BridgeError('PROJECTS_UNAVAILABLE', '此入口不支持项目目录。', 403);
        return json(response, 200, { ...await session.projects(), instanceId });
      }
      if (request.method === 'GET' && action === 'screen') {
        if (url.search) throw new BridgeError('INVALID_QUERY', '终端快照不接受额外参数。');
        if (!controls.has(match[1]) || typeof session.screen !== 'function') throw new BridgeError('SCREEN_UNAVAILABLE', '此入口尚未开放终端快照。', 403);
        return json(response, 200, { ...await session.screen(), instanceId });
      }
      const desktopControl = Boolean(codex?.get(match[1]));
      const realControl = controls.has(match[1]) || desktopControl;
      const directControl = desktopControl || (controls.has(match[1]) && session.info().control?.mode === 'direct');
      const claudeDirect = directControl && !desktopControl;
      if (readOnly.has(match[1]) && !realControl) throw new BridgeError('READ_ONLY_PROFILE', '此入口只读显示，未开放输入或进程控制。', 403);
      if (request.method !== 'POST' || !(directControl ? ['messages', 'stop', 'acknowledge', 'answer', ...(claudeDirect ? ['command', 'close-panel', 'confirm-effort', 'select-project', 'preview-project', 'resume'] : [])] : realControl ? ['messages', 'stop', 'disconnect', 'connect', 'renew'] : ['messages', 'stop', 'disconnect', 'connect']).includes(action)) throw new BridgeError('METHOD_NOT_ALLOWED', '不支持此请求方式。', 405);
      if (!safeEqual(request.headers['x-aimix-csrf'], csrfToken)) throw new BridgeError('CSRF_REQUIRED', '请求验证失败，请刷新本地页面。', 403);
      const input = await body(request);
      const expectedConversation = request.headers['x-aimix-conversation'];
      if (expectedConversation !== undefined) {
        if (typeof expectedConversation !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(expectedConversation)) throw new BridgeError('INVALID_CONVERSATION', '会话身份无效。', 400);
        if (sessionFor(match[1]) !== session || session.info().conversationId?.toLowerCase() !== expectedConversation.toLowerCase()) {
          throw new BridgeError('CONVERSATION_CHANGED', '原会话已变化，已停止本次操作。请重新核对目标，旧草稿不会自动发送。', 409);
        }
      }
      if (action === 'messages') {
        if (Object.keys(input).some((key) => !(realControl && !directControl ? ['text', 'requestId', 'controlToken'] : ['text', 'requestId']).includes(key))) throw new BridgeError('INVALID_FIELDS', '发送请求不能指定进程或文件路径。');
        if (typeof input.text !== 'string' || !input.text.trim() || Array.from(input.text).length > 4000 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(input.text)) throw new BridgeError('INVALID_TEXT', '请输入不超过 4000 字符的普通文字。');
        if (typeof input.requestId !== 'string' || !/^[a-zA-Z0-9_-]{8,80}$/.test(input.requestId)) throw new BridgeError('INVALID_REQUEST_ID', '需要有效的请求编号。');
        return json(response, 202, { ...await session.send(input.text.replace(/\r\n?/g, '\n'), input.requestId, ...(realControl && !directControl ? [{ controlToken: input.controlToken }] : [])), instanceId });
      }
      if (realControl) {
        const fields = directControl ? action === 'answer' ? ['requestId', 'questionRequestId', 'answers', ...(desktopControl ? ['delivery'] : [])] : action === 'confirm-effort' ? ['requestId', 'effortRequestId'] : action === 'command' ? ['requestId', 'command', 'level'] : action === 'close-panel' ? ['requestId', 'panelRequestId'] : action === 'select-project' ? ['requestId', 'projectId', 'trustSelectedProject'] : action === 'preview-project' ? ['path'] : action === 'resume' ? ['requestId', 'sessionId'] : ['requestId'] : { connect: ['inputReady'], stop: ['requestId', 'controlToken'], disconnect: ['controlToken'], renew: ['controlToken'] }[action];
        if (Object.keys(input).some(key => !fields.includes(key))) throw new BridgeError('INVALID_FIELDS', '控制请求只能包含当前操作的必要字段。');
        const result = await session[action](input);
        // Discovery then binds the window to the resumed conversation right away;
        // a refresh already under way when the CLI switched is followed by one more.
        for (let pass = 0; action === 'resume' && pass < 2 && readOnly.get(match[1])?.info()?.conversationId?.toLowerCase() !== result.sessionId; pass++) {
          await presets.refresh({ force: true });
        }
        return json(response, 200, { ...result, instanceId });
      }
      if (Object.keys(input).length) throw new BridgeError('INVALID_FIELDS', '此操作不接受额外参数。');
      if (action === 'stop') return json(response, 200, session.stop());
      if (action === 'disconnect') return json(response, 200, await session.disconnect());
      if (action === 'connect') return json(response, 200, await session.connect());
    } catch (error) {
      if (response.headersSent) return response.destroy();
      const status = error instanceof BridgeError ? error.status : 500;
      json(response, status, { error: { code: error instanceof BridgeError ? error.code : 'INTERNAL_ERROR', message: error instanceof BridgeError ? error.message : '本地服务暂时无法完成操作。',
        ...(error.uncertain === true ? { uncertain: true } : error instanceof BridgeError && error.submitted === false ? { submitted: false } : {}) } });
    }
  });
  server.requestTimeout = 15000;
  server.headersTimeout = 10000;
  return {
    server, sessions: lab, readOnlySessions: readOnly, get codexManager() { return codex; }, codexReconnectManager: codexReconnect, presetManager: presets, lifecycleManager, directory,
    get origin() { return origin; },
    async listen(port = 43180) {
      await Promise.all([...readOnly.values()].map(async (session) => {
        try { await session.initialize(); }
        catch (error) {
          session.errorCode = error.code || 'READ_SOURCE_UNAVAILABLE';
          session.status = 'error';
        }
      }));
      // The provider groups own separate state and already refresh together for
      // bootstrap; binding writes still pass through coordinateBinding. Every
      // group settles before a failure is reported, so nothing is still
      // initializing when the caller closes the bridge.
      const groups = await Promise.allSettled([
        presets.refresh({ force: true }),
        Promise.all([...lab.values()].map((session) => session.connect())),
        (async () => { if (codex) await codex.initialize(); await codexReconnect.refresh({ force: true }); })()
      ]);
      const failed = groups.find(group => group.status === 'rejected');
      if (failed) throw failed.reason;
      discoveredAt = Date.now();
      // Loads which conversations a transfer created, and closes a transfer
      // that an earlier bridge left unfinished. It never continues one.
      await transfers?.initialize();
      if (closePromise) return origin;
      notifications.start();
      systemAlerts?.start();
      // Reminders are a convenience; a transient write failure while loading
      // them must not keep the bridge from starting.
      await Promise.resolve(quotaReminders?.start()).catch(() => {});
      if (closePromise) return origin;
      await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', () => { server.off('error', reject); origin = 'http://127.0.0.1:' + server.address().port; resolve(); }); });
      return origin;
    },
    close() {
      if (closePromise) return closePromise;
      closePromise = (async () => {
        const closedServer = new Promise((resolve) => { if (!server.listening) return resolve(); server.close(resolve); server.closeIdleConnections(); });
        await systemAlerts?.close(); await quotaReminders?.close(); notifications.close();
        for (const response of [...streams]) response.end();
        // A transfer in progress is marked interrupted at its next step and is
        // waited for, before the windows and sessions it uses are closed.
        await transfers?.close(); await presets.close(); await codexReconnect.close(); await lifecycleManager?.shutdown?.();
        await Promise.all([...lab.values(), ...readOnly.values()].map((session) => session.close()).concat(codex ? [codex.close()] : []));
        for (const response of [...streams]) response.destroy();
        // Every session is closed now. A request still open on a kept-alive
        // socket can no longer be answered and must not hold the close forever.
        if (server.listening) { server.closeIdleConnections(); server.closeAllConnections?.(); }
        await closedServer;
      })();
      return closePromise;
    }
  };
}

if (require.main === module) {
  let app = null;
  let shuttingDown = false;
  const start = async () => {
    try {
      const projectRoot = path.join(__dirname, '..');
      const readSources = await loadReadSources(projectRoot);
      const controlSources = await loadControlSources(projectRoot, readSources);
      const codexConfig = await loadCodexDesktopConfig(projectRoot);
      const claudePresets = await require('./claude-presets.cjs').loadClaudePresets(projectRoot);
      const { AppLifecycleManager, loadLifecycleSources } = require('./app-lifecycle.cjs');
      const lifecycleSources = await loadLifecycleSources(projectRoot);
      const lifecycleManager = lifecycleSources.length ? new AppLifecycleManager({ projectRoot, sources: lifecycleSources }) : null;
      if (shuttingDown) return;
      app = createBridgeServer({ projectRoot, readSources, controlSources, codexConfig, claudePresets, lifecycleManager, productionWorkspace: true, ...(process.env.AIMIX_LAB_DIRECTORY ? { directory: process.env.AIMIX_LAB_DIRECTORY } : {}) });
      const origin = await app.listen();
      console.log('AImix ' + require('../package.json').version + ' 本机工作台：' + origin);
      console.log('显式会话数量：' + readSources.length + '；已绑定 Claude 控制入口：' + controlSources.length + '；未绑定入口保持保护。');
      console.log('Codex 原桌面绑定：' + (codexConfig ? '已配置，按会话核验控制权限。' : '未配置。'));
      console.log('实验输入写入本项目 .aimix-lab；只读来源仅限本地显式配置。');
    } catch (error) { console.error('启动失败：' + (error.code || 'START_FAILED')); if (app) await app.close(); process.exitCode = 1; }
  };
  void start();
  const shutdown = () => { shuttingDown = true; if (app) void app.close().then(() => { process.exitCode = 0; }); };
  process.once('SIGINT', shutdown); process.once('SIGTERM', shutdown);
}
module.exports = { createBridgeServer };
