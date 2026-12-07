'use strict';

// This client talks only to the HTTP origin that served this page. Loading it
// under file:// does not make a request or enable any connection.
(() => {
  const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  function isCodexDesktopProfile(profile) {
    const id = typeof profile?.id === 'string' && profile.id.startsWith('codex-') ? profile.id.slice(6) : '';
    return uuidPattern.test(id) && profile.kind === 'real' && profile.provider === 'codex' && profile.source === 'codex-desktop-ipc' &&
      profile.status === 'read-only' && profile.capabilities?.read === true &&
      (profile.threadId === undefined || (typeof profile.threadId === 'string' && profile.threadId.toLowerCase() === id.toLowerCase()));
  }
  const codexSelectionReasons = Object.freeze({
    CODEX_THREAD_IDENTITY_CHANGED: '所选对话的工作目录已变化，暂未通过原会话核对。请刷新对话列表后重试。',
    CODEX_WORKSPACE_UNVERIFIED: '所选对话的工作目录仍待核对。请稍后在对话列表中再次点选该对话。',
    CODEX_WORKSPACE_CHANGED: '核对期间工作目录再次变化，请刷新对话列表后重试。',
    CODEX_WORKSPACE_UNAVAILABLE: '当前工作目录暂不可用于输入，历史记录仍可查看。',
    SESSION_IDENTITY_MISMATCH: '记录中的线程编号与所选对话不一致，已停止读取。',
    OPERATION_BINDING_CHANGED: '原连接或未决操作的身份已变化，暂时无法切换对话。',
    CODEX_DESKTOP_UNAVAILABLE: '电脑上的 Codex 暂未连接，请打开原应用后刷新对话列表。',
    CODEX_THREAD_NOT_LISTED: '该对话已不在当前可用列表，请刷新后重新选择。',
    CODEX_CATALOG_STALE: '工作台连接已更新，请刷新对话列表后重试。',
    CODEX_PROFILE_MISMATCH: '返回的对话身份不匹配，未切换入口。',
    TRANSCRIPT_NOT_CAUGHT_UP: '原会话记录尚未同步完成，请稍后重试。',
    READ_SOURCE_REPLACED: '所选会话的记录文件已变化，需要重新核对来源。',
    AMBIGUOUS_TRANSCRIPT: '发现同一对话的多份记录，暂时无法确认读取来源。',
    TRANSCRIPT_LINK_FORBIDDEN: '所选会话的记录来源未通过检查，已停止读取。',
    CSRF_REQUIRED: '工作台连接凭据已更新，请刷新页面后重试。',
    DEVICE_CSRF_REQUIRED: '设备连接凭据已更新，请刷新页面后重试。',
    CODEX_SELECTION_FAILED: '暂时无法确认所选对话，请刷新对话列表后重试。'
  });
  const codexCatalogErrors = Object.freeze({
    TARGET_EXITED: '上次连接的 Codex 进程已退出，请刷新以连接当前桌面。',
    CODEX_APP_PIPE_UNAVAILABLE: '尚未连接到 Codex 桌面，请稍后刷新。',
    MULTIPLE_CODEX_APP_PIPES: '检测到多个 Codex 桌面连接，暂时无法确定对话目录。',
    CODEX_RECONNECT_TARGET_MISMATCH: '当前 Codex 桌面与已绑定的应用身份不一致。'
  });
  function codexCatalogEntries(entries) {
    return entries.filter((entry) => entry && uuidPattern.test(entry.id) && typeof entry.title === 'string' && typeof entry.protected === 'boolean')
        .map((entry) => ({ id: entry.id, title: entry.title, status: typeof entry.status === 'string' ? entry.status : 'unknown', protected: entry.protected,
          workspaceLabel: typeof entry.workspaceLabel === 'string' ? entry.workspaceLabel : '',
          updatedAt: Number.isSafeInteger(entry.updatedAt) && entry.updatedAt >= 0 && entry.updatedAt <= 8640000000000000 ? entry.updatedAt : null }));
  }
  function codexSelectionCode(code) {
    return typeof code === 'string' && Object.hasOwn(codexSelectionReasons, code) ? code : 'CODEX_SELECTION_FAILED';
  }
  function codexSelectionErrorMessage(error) {
    const code = codexSelectionCode(error?.code);
    // Selection diagnostics are fixed strings. Never expose an arbitrary server
    // message/code, which might contain a local path, credential or stack trace.
    return codexSelectionReasons[code] + '（' + code + '）';
  }
  const retiredClaudeAccounts = ['claude-moss', 'claude-desktop', 'claude-spare'];
  const isDedicatedClaudeAccount = id => id === 'claude-xx' || id === 'claude-line02';
  const isClaudeAccount = id => id === 'pal-cli-lab' || isDedicatedClaudeAccount(id);
  function isDesktopFolderName(name) {
    return typeof name === 'string' && name.length > 0 && name.length <= 480 &&
      !/[\\/<>:"|?*\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(name) && !/[ .]$/.test(name) &&
      !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name);
  }
  const isTransferTarget = id => id === 'codex' || isClaudeAccount(id);
  function claudeAccountProfileId(profile) {
    if (typeof profile?.id !== 'string') return null;
    const match = /^(pal-cli-lab|claude-xx|claude-line02)(?:--([a-f0-9]{24}))?$/.exec(profile.id);
    if (!match || (profile.accountProfileId !== undefined && profile.accountProfileId !== match[1])) return null;
    if (match[2] && (profile.accountProfileId !== match[1] || profile.windowId !== match[2] || profile.window?.id !== match[2])) return null;
    return match[1];
  }
  function isClaudeConsoleProfile(profile) {
    return claudeAccountProfileId(profile) !== null && profile.window?.running !== false && profile.kind === 'real' && profile.provider === 'claude' &&
      profile.source === 'explicit-local-transcript' && profile.protected !== true && profile.status === 'read-only' &&
      profile.capabilities?.read === true && profile.control?.available === true && profile.control.kind === 'claude-console' && profile.control.mode === 'direct';
  }
  // Keep the old helper names inert for callers; desktop-client access was
  // removed and must not be restored by a cached or older bootstrap.
  function claudeDesktopSource() { return false; }
  function isClaudeDesktopProfile() { return false; }
  function claudeUsagePanel(panel) {
    if (!panel || panel.command !== 'usage' || typeof panel.requestId !== 'string' || !panel.requestId || panel.requestId.length > 200 ||
        !['opening', 'open', 'closing', 'unknown'].includes(panel.state)) return null;
    const quota = (value) => value && Number.isFinite(value.usedPercent) && value.usedPercent >= 0 && value.usedPercent <= 100 ? {
      usedPercent: value.usedPercent, remainingPercent: Math.round((100 - value.usedPercent) * 100) / 100,
      resetText: typeof value.resetText === 'string' ? value.resetText.slice(0, 200) : ''
    } : null;
    const usageError = typeof panel.usageError === 'string' && panel.usageError ? panel.usageError.slice(0, 200) : null;
    return { command: 'usage', requestId: panel.requestId, state: panel.state, usageError,
      capturedAt: Number.isSafeInteger(panel.capturedAt) && panel.capturedAt >= 0 && panel.capturedAt <= 8640000000000000 ? panel.capturedAt : null,
      screen: panel.screen && typeof panel.screen.text === 'string' && panel.screen.text.length <= 24100 ? { text: panel.screen.text, clipped: panel.screen.clipped === true } : null,
      usage: { session: usageError ? null : quota(panel.usage?.session), week: usageError ? null : quota(panel.usage?.week) } };
  }
  function codexPermission(value, source = 'codex-turn-context') {
    const labels = { 'full-access': 'Full Access', 'read-only': '只读', default: '默认权限', custom: '自定义权限', unknown: '未确认' };
    const recognized = value && value.source === source && Object.hasOwn(labels, value.mode) && value.mode !== 'unknown';
    const verified = recognized && value.available === true && value.verified === true;
    const mode = verified ? value.mode : 'unknown';
    const at = typeof value?.observedAt === 'string' ? Date.parse(value.observedAt) : value?.observedAt;
    return Object.freeze({ available: Boolean(verified), verified: Boolean(verified), mode, label: labels[mode], source,
      observedAt: Number.isSafeInteger(at) && at >= 0 && at <= 8640000000000000 ? at : null,
      ...(source === 'codex-turn-context' ? {
        approvalPolicy: typeof value?.approvalPolicy === 'string' ? value.approvalPolicy.slice(0, 80) : null,
        sandboxMode: typeof value?.sandboxMode === 'string' ? value.sandboxMode.slice(0, 80) : null,
        networkAccess: typeof value?.networkAccess === 'boolean' ? value.networkAccess : null,
        turnId: uuidPattern.test(value?.turnId || '') ? value.turnId : null
      } : {}) });
  }
  function validateCodexText(text) {
    if (typeof text !== 'string' || !text.trim()) return '请输入要发给 Codex 的消息。';
    if (text.length > 4000) return 'Codex 每次最多 4000 个字符。';
    if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/.test(text)) return '输入含不支持的控制字符，已拒绝发送。';
    for (let index = 0; index < text.length; index++) {
      const unit = text.charCodeAt(index);
      if (unit >= 0xd800 && unit <= 0xdbff) {
        const next = text.charCodeAt(++index);
        if (!(next >= 0xdc00 && next <= 0xdfff)) return '输入含不完整字符，已拒绝发送。';
      } else if (unit >= 0xdc00 && unit <= 0xdfff) return '输入含不完整字符，已拒绝发送。';
    }
    return null;
  }
  function validatePalText(text) {
    if (typeof text !== 'string' || !text.trim()) return '请输入单行普通文本。';
    if (text.length > 4000) return 'Claude 每次最多 4000 个字符。';
    if (/[\r\n\u2028\u2029]/.test(text)) return 'Claude 终端仅支持单行输入，请改为单行；页面不会自动拼平。';
    if (/[\u0000-\u001f\u007f-\u009f]/.test(text)) return '输入含控制字符，已拒绝发送。';
    for (let index = 0; index < text.length; index++) {
      const unit = text.charCodeAt(index);
      if (unit >= 0xd800 && unit <= 0xdbff) {
        const next = text.charCodeAt(++index);
        if (!(next >= 0xdc00 && next <= 0xdfff)) return '输入含不完整字符，已拒绝发送。';
      } else if (unit >= 0xdc00 && unit <= 0xdfff) return '输入含不完整字符，已拒绝发送。';
    }
    return null;
  }
  // The second form asks for the last completed discovery without waiting.
  const BOOTSTRAP_PATHS = Object.freeze(['/api/bootstrap', '/api/bootstrap?snapshot=1']);
  class BridgeError extends Error {
    constructor(message, { status = 0, uncertain = false, notSubmitted = false, instanceChanged = false, code = '' } = {}) {
      super(message);
      this.name = 'BridgeError';
      this.status = status;
      this.uncertain = uncertain;
      this.notSubmitted = notSubmitted;
      this.instanceChanged = instanceChanged;
      this.code = code;
    }
  }

  class BridgeClient {
    constructor() {
      this.loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(location.hostname);
      if (!['http:', 'https:'].includes(location.protocol) || (!this.loopback && location.protocol !== 'https:')) {
        throw new BridgeError('远程连接需要 HTTPS；本机实验使用回环地址。');
      }
      this.gatewayRequired = !this.loopback;
      this.gateway = null;
      this.deviceCsrfToken = '';
      this.gatewayEpoch = 0;
      this.gatewayReadSequence = 0;
      this.gatewayAppliedSequence = 0;
      this.deviceAuthRequired = false;
      this.pairNavigationStarted = false;
      this.logoutState = 'idle';
      this.logoutRequest = null;
      this.activeStreams = new Set();
      this.csrfToken = '';
      this.instanceId = '';
      this.profiles = [];
      this.profileRevisions = new Map();
      this.bootstrapPending = null;
      this.bootstrapController = null;
      this.bootstrapSnapshot = false;
      this.snapshotUnsupported = false;
      this.historyPagination = null;
      this.historyRecovery = null;
      // Per entry: how many of its oldest events the current computer service
      // no longer keeps in memory, as reported by a page that reached them.
      this.droppedHistory = new Map();
      this.productionWorkspace = null;
      this.transfer = null;
      this.codexCatalog = null;
      this.codexReadStates = new Map();
      this.codexUnknownRequests = new Map();
      this.claudeProjectCatalogs = new Map();
      this.questionStates = new Map();
      this.questionReadVersions = new Map();
      this.answerReceipts = new Map();
    }

    isRetiredProfile(id) {
      if (typeof id !== 'string') return false;
      const account = id.split('--', 1)[0];
      return retiredClaudeAccounts.includes(account) || this.productionWorkspace?.retiredClaudeAccounts?.includes(account) === true;
    }

    assertAccess(path = '', body) {
      const target = /^\/api\/(?:profiles|apps)\/([^/?]+)/.exec(path)?.[1];
      if (this.isRetiredProfile(target) || path === '/api/transfers' && (this.isRetiredProfile(body?.target) || this.isRetiredProfile(body?.sourceProfileId))) {
        throw new BridgeError('这个 Claude 入口已退役，请选择其他工作入口。', { code: 'RETIRED_PROFILE', status: 403 });
      }
      if (this.deviceAuthRequired) throw new BridgeError('设备授权已失效，需要重新配对。', { code: 'DEVICE_AUTH_REQUIRED', status: 401 });
      if (!BOOTSTRAP_PATHS.includes(path) && this.gatewayRequired && !this.gateway?.authenticated) {
        throw new BridgeError('尚未验证安全网关，未开放会话连接。', { code: 'GATEWAY_NOT_VERIFIED' });
      }
      if (this.logoutState !== 'idle' && path !== '/gateway/logout') {
        throw new BridgeError('设备退出状态待确认，请刷新检查。', { code: 'DEVICE_LOGOUT_PENDING' });
      }
    }

    validateGateway(value) {
      const device = value?.device;
      const valid = location.protocol === 'https:' && value?.authenticated === true && value.transport === 'pc-tls' &&
        typeof value.csrfToken === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value.csrfToken) &&
        device && typeof device.id === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(device.id) &&
        typeof device.label === 'string' && Array.from(device.label).length <= 40 && !/[\u0000-\u001f\u007f-\u009f]/.test(device.label) &&
        Number.isFinite(device.createdAt) && device.createdAt >= 0 &&
        (device.expiresAt === null || (Number.isFinite(device.expiresAt) && device.expiresAt > device.createdAt));
      if (!valid) throw new BridgeError('网关配对信息无效，未开放远程连接。', { code: 'GATEWAY_NOT_VERIFIED' });
      return { gateway: Object.freeze({ authenticated: true, transport: 'pc-tls', device: Object.freeze({ id: device.id, label: device.label, createdAt: device.createdAt, expiresAt: device.expiresAt }) }), csrfToken: value.csrfToken };
    }

    requirePairing() {
      this.deviceAuthRequired = true;
      this.deviceCsrfToken = '';
      this.gatewayEpoch++;
      for (const stream of [...this.activeStreams]) stream.close();
      if (!this.pairNavigationStarted) {
        this.pairNavigationStarted = true;
        try { location.replace?.('/gateway/pair'); } catch { /* The page remains blocked if navigation is unavailable. */ }
      }
    }

    async request(path, { method = 'GET', body, signal } = {}) {
      this.assertAccess(path, body);
      if (BOOTSTRAP_PATHS.includes(path) && method !== 'GET') throw new BridgeError('bootstrap 仅允许读取。');
      if (signal?.aborted) throw new BridgeError('本页读取已取消。', { code: 'REQUEST_CANCELLED', uncertain: method === 'POST' });
      const controller = new AbortController();
      const cancel = () => controller.abort();
      signal?.addEventListener?.('abort', cancel, { once: true });
      const codexDesktopTarget = /^\/api\/profiles\/codex-([a-f0-9-]+)\/(?:stop|answer)$/.exec(path);
      // Desktop stop and answer can require navigation, UI confirmation, and a final rollout read.
      const timeout = method === 'POST' && path === '/api/codex/conversations/create' ? 60000 :
        method === 'POST' && path === '/api/codex/conversations/select' ? 55000 :
        method === 'POST' && codexDesktopTarget && uuidPattern.test(codexDesktopTarget[1]) ? (path.endsWith('/answer') ? 150000 : 105000) :
        method === 'POST' && /^\/api\/profiles\/(?:pal-cli-lab|claude-xx|claude-line02)(?:--[a-f0-9]{24})?\/answer$/.test(path) ? 75000 :
        /^\/api\/profiles\/[a-z0-9-]+\/answer$/.test(path) ? 40000 :
        method === 'POST' && /^\/api\/profiles\/[a-z0-9-]+\/close-window$/.test(path) ? 30000 :
        method === 'POST' && /^\/api\/profiles\/[a-z0-9-]+\/resume$/.test(path) ? 45000 :
        method === 'GET' && /^\/api\/profiles\/(?:pal-cli-lab|claude-xx|claude-line02)(?:--[a-f0-9]{24})?\/usage$/.test(path) ? 20000 : 15000;
      const timer = setTimeout(() => controller.abort(), timeout);
      const target = /^\/api\/profiles\/([a-z0-9-]+)\//.exec(path)?.[1];
      const profile = target ? this.profiles.find(item => item.id === target) : null;
      const identity = uuidPattern.test(profile?.conversationId || '') ? profile.conversationId.toLowerCase()
        : target?.startsWith('codex-') && uuidPattern.test(target.slice(6)) ? target.slice(6).toLowerCase() : null;
      try {
        const response = await fetch(path, {
          method,
          credentials: 'same-origin',
          cache: 'no-store',
          redirect: 'error',
          signal: controller.signal,
          headers: method === 'POST' ? {
            'Content-Type': 'application/json',
            'X-AImix-CSRF': this.csrfToken,
            ...(identity ? { 'X-AImix-Conversation': identity } : {}),
            ...(this.gateway?.authenticated ? { 'X-AImix-Device-CSRF': this.deviceCsrfToken } : {})
          } : { Accept: 'application/json' },
          ...(method === 'POST' ? { body: JSON.stringify(body ?? {}) } : {})
        });
        let result;
        try {
          result = await response.json();
        } catch {
          throw new BridgeError('服务返回了无法识别的内容。', {
            status: response.status,
            uncertain: method === 'POST' && (response.ok || response.status >= 500)
          });
        }
        // A response body can finish after pause/navigation even when the
        // transport did not reject promptly. Never install that stale read.
        if (controller.signal.aborted) {
          const cancelled = new Error('Request aborted'); cancelled.name = 'AbortError'; throw cancelled;
        }
        if (!response.ok) {
          if (response.status === 401 && result.error?.code === 'DEVICE_AUTH_REQUIRED') {
            this.requirePairing();
            throw new BridgeError('设备授权已失效，正在重新配对。操作不会自动重发。', { status: 401, code: 'DEVICE_AUTH_REQUIRED', uncertain: method === 'POST' });
          }
          if (response.status === 409 && result.error?.code === 'CONVERSATION_CHANGED') {
            // Refresh identity only. The rejected POST must never be repeated
            // against whichever new conversation now owns the fixed profile.
            try { await this.bootstrap(); } catch { /* Keep the known rejection and let the UI recover through GET. */ }
          }
          const detail = typeof result.error?.message === 'string' ? result.error.message :
            typeof result.error === 'string' ? result.error :
            (typeof result.message === 'string' ? result.message : '请求未完成。');
          const notSubmitted = method === 'POST' && result.error?.submitted === false && result.error?.uncertain !== true;
          throw new BridgeError(detail, {
            status: response.status,
            notSubmitted,
            uncertain: method === 'POST' && !notSubmitted && (response.status >= 500 || result.error?.uncertain === true),
            code: typeof result.error?.code === 'string' ? result.error.code : ''
          });
        }
        return result;
      } catch (error) {
        if (error instanceof BridgeError) throw error;
        if (signal?.aborted) throw new BridgeError('本页读取已取消。', { code: 'REQUEST_CANCELLED', uncertain: method === 'POST' });
        throw new BridgeError(error.name === 'AbortError' ? '连接超时。' : '无法连接本地服务。', {
          uncertain: method === 'POST'
        });
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener?.('abort', cancel);
      }
    }

    // snapshot: the computer answers from its last completed discovery instead
    // of waiting for a new one. The caller follows up with a full read.
    bootstrap({ signal, snapshot = false } = {}) {
      if (signal?.aborted) return Promise.reject(new BridgeError('本页读取已取消。', { code: 'REQUEST_CANCELLED' }));
      // One read serves every caller that asks while it runs, and any caller
      // with a signal may cancel it, so an obsolete request never delays the
      // next read. A caller that did not cancel (no signal, or its own signal
      // still live) is not failed by another caller's cancellation: it is
      // served by the next read instead.
      const join = (pending, controller) => {
        const cancel = () => controller.abort();
        signal?.addEventListener('abort', cancel, { once: true });
        return pending.then(value => { signal?.removeEventListener('abort', cancel); return value; }, error => {
          signal?.removeEventListener('abort', cancel);
          if (controller.signal.aborted && !signal?.aborted) return this.bootstrap({ signal, snapshot });
          throw error;
        });
      };
      if (this.bootstrapPending && !this.bootstrapController.signal.aborted) {
        if (snapshot || !this.bootstrapSnapshot) return join(this.bootstrapPending, this.bootstrapController);
        // A full read must not be answered by a snapshot still in flight.
        return this.bootstrapPending.then(() => null, () => null).then(() => this.bootstrap({ signal }));
      }
      const controller = new AbortController();
      const startedInstanceId = this.instanceId;
      const startedGatewayEpoch = this.gatewayEpoch, gatewayRequest = ++this.gatewayReadSequence;
      const startedRevisions = new Map(this.profileRevisions);
      const useSnapshot = snapshot === true && !this.snapshotUnsupported;
      const pending = (async () => {
        try {
          let result;
          try { result = await this.request(useSnapshot ? BOOTSTRAP_PATHS[1] : BOOTSTRAP_PATHS[0], { signal: controller.signal }); }
          catch (error) {
            // A gateway from before this route rejects the query unforwarded.
            if (!useSnapshot || error.status !== 400 || controller.signal.aborted) throw error;
            this.snapshotUnsupported = true;
            result = await this.request(BOOTSTRAP_PATHS[0], { signal: controller.signal });
          }
          if (result.mode !== 'lab' || typeof result.csrfToken !== 'string' || !result.csrfToken ||
              typeof result.instanceId !== 'string' || !result.instanceId || !Array.isArray(result.profiles)) {
            throw new BridgeError('电脑没有返回有效的工作台连接配置。');
          }
          if (result.gateway !== undefined) this.gatewayRequired = true;
          if (this.gatewayRequired) {
            if (startedGatewayEpoch !== this.gatewayEpoch) throw new BridgeError('设备身份已变化，请重新读取连接状态。', { code: 'GATEWAY_STATE_CHANGED' });
            let verified;
            try { verified = this.validateGateway(result.gateway); }
            catch (error) {
              if (gatewayRequest >= this.gatewayAppliedSequence) { this.gateway = null; this.deviceCsrfToken = ''; this.gatewayEpoch++; }
              throw error;
            }
            if (gatewayRequest >= this.gatewayAppliedSequence) {
              this.gateway = verified.gateway; this.deviceCsrfToken = verified.csrfToken; this.gatewayAppliedSequence = gatewayRequest;
            } else if (!this.gateway?.authenticated || verified.gateway.device.id !== this.gateway.device.id) {
              throw new BridgeError('设备身份已变化，请重新读取连接状态。', { code: 'GATEWAY_STATE_CHANGED' });
            }
          }
          this.csrfToken = result.csrfToken;
          if (this.instanceId !== result.instanceId) { this.codexReadStates.clear(); this.codexUnknownRequests.clear(); this.claudeProjectCatalogs.clear(); this.questionStates.clear(); this.questionReadVersions.clear(); this.answerReceipts.clear(); this.applicationSnapshot = null; }
          this.instanceId = result.instanceId;
          const pagination = result.historyPagination;
          this.historyPagination = pagination?.version === 1 && Number.isInteger(pagination.defaultLimit) && pagination.defaultLimit > 0 &&
            Number.isInteger(pagination.maxLimit) && pagination.maxLimit >= pagination.defaultLimit && pagination.maxLimit <= 500
            ? Object.freeze({ version: 1, defaultLimit: pagination.defaultLimit, maxLimit: pagination.maxLimit }) : null;
          const recovery = result.historyRecovery;
          this.historyRecovery = this.historyPagination && recovery?.version === 1 &&
            ['maxDeltaEvents', 'maxSnapshotEvents'].every(key => Number.isInteger(recovery[key]) && recovery[key] > 0 && recovery[key] <= 500) &&
            Number.isSafeInteger(recovery.maxBytes) && recovery.maxBytes > 0 && recovery.maxBytes <= 16 * 1024 * 1024
            ? Object.freeze({ version: 1, maxDeltaEvents: recovery.maxDeltaEvents, maxSnapshotEvents: recovery.maxSnapshotEvents, maxBytes: recovery.maxBytes }) : null;
          this.productionWorkspace = result.productionWorkspace?.enabled === true ? Object.freeze({ enabled: true,
            retiredClaudeAccounts: Object.freeze(Array.isArray(result.productionWorkspace.retiredClaudeAccounts) ? result.productionWorkspace.retiredClaudeAccounts.filter(isClaudeAccount) : []),
            preferredCodexThreadId: uuidPattern.test(result.productionWorkspace.preferredCodexThreadId || '') ? result.productionWorkspace.preferredCodexThreadId.toLowerCase() : null }) : null;
          this.claudeDesktop = null;
          const transfer = result.transfer;
          this.transfer = transfer?.available === true ? { available: true, latest:
            /^[A-Za-z0-9_-]{8,80}$/.test(transfer.latest?.requestId || '') && ['running', 'completed', 'failed', 'unknown', 'interrupted'].includes(transfer.latest.state)
              ? { requestId: transfer.latest.requestId, state: transfer.latest.state, updatedAt: transfer.latest.updatedAt } : null } : null;
          // Older bridges may still report the retired API chat alongside desktop sessions.
          const observed = new Map(result.profiles.filter(profile => profile && typeof profile.id === 'string' &&
            !profile.id.startsWith('openai-') && profile.provider !== 'openai' && profile.source !== 'openai-api' &&
            !this.isRetiredProfile(profile.id) && !this.isRetiredProfile(profile.accountProfileId)).map(profile => [profile.id, profile]));
          // Selection and SSE may finish while this older directory snapshot is
          // in flight. Preserve newer observations only within this exact
          // server instance; an explicit protection/revocation still wins.
          if (startedInstanceId && startedInstanceId === result.instanceId) {
            for (const profile of this.profiles) {
              if ((this.profileRevisions.get(profile.id) || 0) <= (startedRevisions.get(profile.id) || 0)) continue;
              const snapshot = observed.get(profile.id);
              if (isCodexDesktopProfile(profile)) {
                if (snapshot && (!isCodexDesktopProfile(snapshot) || snapshot.protected === true && profile.protected !== true ||
                    snapshot.control?.available === false && profile.control?.available !== false ||
                    snapshot.desktop?.running === false && profile.desktop?.running !== false)) continue;
                observed.set(profile.id, profile);
              } else if (claudeAccountProfileId(profile) && isClaudeConsoleProfile(snapshot) && profile.source === snapshot.source &&
                  uuidPattern.test(profile.conversationId || '') && profile.conversationId === snapshot.conversationId) {
                // Keep fresh operation results without hiding a closed window,
                // changed conversation or project metadata from discovery.
                observed.set(profile.id, { ...snapshot, status: profile.status, executionStatus: profile.executionStatus,
                  capabilities: profile.capabilities, control: profile.control,
                  errorCode: profile.errorCode, connectionRecovery: profile.connectionRecovery });
              }
            }
          }
          this.profiles = [...observed.values()].map(profile =>
            Object.freeze({ ...profile, capabilities: Object.freeze({ ...profile.capabilities }), control: Object.freeze({ ...profile.control }) }));
          for (const profile of this.profiles) this.profileRevisions.set(profile.id, (this.profileRevisions.get(profile.id) || 0) + 1);
          const discovery = result.discovery?.snapshot === true && result.discovery.refreshing === true ? Object.freeze({ snapshot: true, refreshing: true,
            ageMs: Number.isSafeInteger(result.discovery.ageMs) && result.discovery.ageMs >= 0 ? result.discovery.ageMs : null }) : null;
          return { ...result, profiles: this.profiles, discovery };
        } finally {
          if (this.bootstrapPending === pending) { this.bootstrapPending = null; this.bootstrapController = null; this.bootstrapSnapshot = false; }
        }
      })();
      this.bootstrapPending = pending; this.bootstrapController = controller; this.bootstrapSnapshot = useSnapshot;
      return join(pending, controller);
    }

    async refreshGatewaySession({ signal } = {}) {
      if (!this.gatewayRequired) return;
      const epoch = this.gatewayEpoch, sequence = ++this.gatewayReadSequence, deviceId = this.gateway?.device.id;
      const result = await this.request('/gateway/session', { signal });
      if (signal?.aborted) throw new BridgeError('本页读取已取消。', { code: 'REQUEST_CANCELLED' });
      if (epoch !== this.gatewayEpoch) throw new BridgeError('设备身份已变化，请重新读取连接状态。', { code: 'GATEWAY_STATE_CHANGED' });
      // Apply reads by their start order, not their completion order. A later
      // bootstrap/session read wins whether it finishes before or after this one.
      if (sequence < this.gatewayAppliedSequence) return;
      let verified;
      try {
        if (result?.ok !== true || result.authenticated !== true) throw new BridgeError('设备连接状态无效，请重新同步。', { code: 'GATEWAY_NOT_VERIFIED' });
        verified = this.validateGateway(result.gateway);
        if (verified.gateway.device.id !== deviceId) throw new BridgeError('设备身份已变化，请重新读取连接状态。', { code: 'GATEWAY_STATE_CHANGED' });
      } catch (error) { this.gateway = null; this.deviceCsrfToken = ''; this.gatewayEpoch++; throw error; }
      this.gateway = verified.gateway; this.deviceCsrfToken = verified.csrfToken; this.gatewayAppliedSequence = sequence;
    }

    async transferRead(path) {
      const instanceId = this.instanceId, result = await this.request(path);
      if (!instanceId || this.instanceId !== instanceId || result?.instanceId !== instanceId) {
        throw new BridgeError('电脑连接已变化，请刷新转交状态。', { code: 'TRANSFER_STATE_STALE', instanceChanged: true });
      }
      return result;
    }

    async transferOptions(profileId, { preview = false } = {}) {
      const profile = this.profiles.find(item => item.id === profileId), identity = profile?.conversationId;
      if (!profile || profile.protected === true || !uuidPattern.test(identity || '') ||
          !(isClaudeConsoleProfile(profile) || isCodexDesktopProfile(profile))) throw new BridgeError('请选择一个正在使用的 Claude 或 Codex 对话。');
      const result = await this.transferRead(this.profilePath(profileId, preview ? 'transfer-preview' : 'transfer-options'));
      const source = preview ? result : result.source;
      if (source?.profileId !== profileId || source.conversationId !== identity || this.profiles.find(item => item.id === profileId)?.conversationId !== identity) {
        throw new BridgeError('来源对话已变化，请重新打开转交。', { code: 'CONVERSATION_CHANGED' });
      }
      if (preview ? typeof result.markdown !== 'string' || result.markdown.length > 65536 : !Array.isArray(result.targets)) {
        throw new BridgeError('转交选项无法核对。', { code: 'TRANSFER_OPTIONS_INVALID' });
      }
      if (!preview) result.targets = result.targets.filter(target => isTransferTarget(target?.id) && !this.isRetiredProfile(target.id));
      return result;
    }

    transferStatus(requestId, { retryOptions = false } = {}) {
      if (!/^[A-Za-z0-9_-]{8,80}$/.test(requestId || '')) throw new BridgeError('转交编号无效。');
      return this.transferRead('/api/transfers/' + requestId + (retryOptions ? '/retry-options' : '')).then(result => {
        if (retryOptions ? result.retryOf !== requestId || !Array.isArray(result.targets) : result.transfer?.requestId !== requestId) {
          throw new BridgeError('转交记录无法核对。', { code: 'TRANSFER_RECORD_INVALID' });
        }
        if (retryOptions) result.targets = result.targets.filter(target => isTransferTarget(target?.id) && !this.isRetiredProfile(target.id));
        return retryOptions ? result : result.transfer;
      });
    }

    async startTransfer(input) {
      const instanceId = this.instanceId;
      if (!/^[A-Za-z0-9_-]{8,80}$/.test(input?.requestId || '') || !isTransferTarget(input.target)) {
        throw new BridgeError('请确认转交目标。');
      }
      if (!input.retryOf && this.profiles.find(item => item.id === input.sourceProfileId)?.conversationId !== input.sourceConversationId) {
        throw new BridgeError('来源对话已变化，请重新打开转交。', { code: 'CONVERSATION_CHANGED' });
      }
      const result = await this.request('/api/transfers', { method: 'POST', body: input });
      if (!instanceId || this.instanceId !== instanceId || result?.instanceId !== instanceId || result.transfer?.requestId !== input.requestId || result.transfer.target?.id !== input.target) {
        throw new BridgeError('转交回执无法核对，请刷新进度；不会重新发起。', { code: 'TRANSFER_RESULT_UNKNOWN', uncertain: true });
      }
      return result.transfer;
    }

    // Records that the user has checked a transfer whose outcome was unknown.
    // Nothing is sent to an AI. The same request may be repeated: the bridge
    // answers with the record it already holds.
    async acknowledgeTransfer(requestId) {
      const instanceId = this.instanceId;
      if (!/^[A-Za-z0-9_-]{8,80}$/.test(requestId || '')) throw new BridgeError('转交编号无效。');
      const result = await this.request('/api/transfers/' + requestId + '/acknowledge', { method: 'POST', body: {} });
      if (!instanceId || this.instanceId !== instanceId || result?.instanceId !== instanceId || result.transfer?.requestId !== requestId) {
        throw new BridgeError('解除结果无法核对，请刷新这条转交记录。', { code: 'TRANSFER_STATE_STALE', instanceChanged: true });
      }
      return result.transfer;
    }

    async applications() {
      // Each entry is checked against the known accounts below; the count limit
      // only bounds the size of the list.
      const instanceId = this.instanceId;
      const result = await this.request('/api/apps');
      if (!instanceId || instanceId !== this.instanceId || result?.instanceId !== instanceId || !Array.isArray(result.applications) || result.applications.length > 16) {
        this.applicationSnapshot = null;
        throw new BridgeError('应用状态已变化，请重新读取。', { code: 'APP_STATE_STALE' });
      }
      const applications = result.applications.filter(entry => !this.isRetiredProfile(entry?.id)).map(entry => {
        if (!entry || (!isClaudeAccount(entry.id) && entry.id !== 'codex-desktop') || typeof entry.label !== 'string' ||
            typeof entry.state !== 'string' || typeof entry.canStart !== 'boolean' || typeof entry.canClose !== 'boolean') {
          throw new BridgeError('应用状态格式无效。', { code: 'INVALID_APP_STATE' });
        }
        return Object.freeze({ id: entry.id, label: entry.label.slice(0, 100), state: entry.state,
          canStart: entry.canStart, canClose: entry.canClose, canShow: entry.canShow === true, shortcutName: typeof entry.shortcutName === 'string' ? entry.shortcutName.slice(0, 200) : '',
          ...(entry.id !== 'codex-desktop' && Number.isSafeInteger(entry.windows) && entry.windows >= 0 && entry.windows <= 100 ? { windows: entry.windows } : {}),
          ...(Array.isArray(entry.lingering) ? { lingering: Object.freeze(entry.lingering.slice(0, 16)
            .filter(item => item && Number.isSafeInteger(item.pid) && item.pid > 0 && typeof item.name === 'string')
            .map(item => Object.freeze({ pid: item.pid, name: item.name.slice(0, 80) }))) } : {}),
          errorCode: typeof entry.errorCode === 'string' ? entry.errorCode : null });
      });
      if (new Set(applications.map(entry => entry.id)).size !== applications.length) throw new BridgeError('应用入口重复。');
      this.applicationSnapshot = { instanceId, observedAt: Date.now(), applications };
      return this.applicationSnapshot;
    }

    async applicationStartOptions(id) {
      if (!isClaudeAccount(id)) throw new BridgeError('请选择 Claude 账号。');
      const instanceId = this.instanceId;
      const result = await this.request('/api/apps/' + id + '/start-options');
      if (this.instanceId !== instanceId || result?.instanceId !== instanceId || result.id !== id ||
          (isDedicatedClaudeAccount(id) && (!['fixed', 'existing-desktop'].includes(result.projectSelection) || result.canCreate !== false)) ||
          (result.projectSelection !== 'fixed' && (typeof result.desktopPath !== 'string' || !/^[A-Za-z]:[\\/]/.test(result.desktopPath) || result.desktopPath.length > 32767)) ||
          typeof result.defaultProjectPath !== 'string' || !/^[A-Za-z]:[\\/]/.test(result.defaultProjectPath) || result.defaultProjectPath.length > 32767 ||
          /[\u0000-\u001f]/.test((result.desktopPath || '') + result.defaultProjectPath)) throw new BridgeError('启动项目选项无法核对，请重新打开。', { code: 'APP_START_OPTIONS_INVALID' });
      return Object.freeze({ id, instanceId, desktopPath: result.desktopPath, defaultProjectPath: result.defaultProjectPath,
        projectSelection: isDedicatedClaudeAccount(id) || result.projectSelection === 'fixed' ? result.projectSelection : 'desktop',
        desktopFolders: result.projectSelection !== 'fixed' && Array.isArray(result.desktopFolders) &&
          result.desktopFolders.every(isDesktopFolderName) ? Object.freeze(result.desktopFolders) : null,
        defaultProjectName: typeof result.defaultProjectName === 'string' ? result.defaultProjectName.slice(0, 200) : '', canCreate: result.canCreate === true });
    }

    // Closes one listed Claude window by its exact bound identity on the
    // bridge. The expected conversation header stops a changed window.
    async closeClaudeWindow(profileId, requestId) {
      const instanceId = this.instanceId, profile = this.profiles.find(item => item.id === profileId);
      if (!instanceId || !claudeAccountProfileId(profile) || profile.window?.running !== true || typeof requestId !== 'string' || !/^[A-Za-z0-9_-]{8,80}$/.test(requestId)) {
        throw new BridgeError('只能关闭侧栏中正在运行的 Claude 窗口。', { code: 'WINDOW_CLOSE_TARGET_REQUIRED' });
      }
      const result = await this.request('/api/profiles/' + profileId + '/close-window', { method: 'POST', body: { requestId } });
      if (this.instanceId !== instanceId || result?.instanceId !== instanceId || result.requestId !== requestId || result.profileId !== profileId ||
          !['WINDOW_CLOSED', 'WINDOW_ALREADY_CLOSED', 'LIFECYCLE_REQUEST_RECORDED'].includes(result.code)) {
        throw new BridgeError('窗口关闭回执无法核对；不会自动重试。', { code: 'WINDOW_CLOSE_UNKNOWN', uncertain: true });
      }
      return Object.freeze({ profileId, requestId, code: result.code, launcherClosed: result.launcherClosed === true });
    }

    // Closed conversations of one account that a new window could reopen with
    // the CLI's own /resume. Read-only; titles are short plain text.
    async claudeConversations(id) {
      if (!isClaudeAccount(id)) throw new BridgeError('请选择 Claude 账号。');
      const instanceId = this.instanceId;
      const result = await this.request('/api/apps/' + id + '/conversations');
      if (this.instanceId !== instanceId || result?.instanceId !== instanceId || result.id !== id || !Array.isArray(result.conversations) || result.conversations.length > 50) {
        throw new BridgeError('会话列表无法核对，请重新打开。', { code: 'CLAUDE_CONVERSATIONS_INVALID' });
      }
      const text = (value, limit) => typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').slice(0, limit) : '';
      const conversations = result.conversations.filter(item => uuidPattern.test(item?.sessionId || '') && typeof item.projectPath === 'string' && /^[A-Za-z]:[\\/]/.test(item.projectPath))
        .map(item => Object.freeze({ sessionId: item.sessionId.toLowerCase(), title: text(item.title, 120) || '未命名会话', projectPath: text(item.projectPath, 1024),
          projectName: text(item.projectName, 200), updatedAt: Number.isSafeInteger(item.updatedAt) ? item.updatedAt : null, resumable: item.resumable === true,
          ...(item.resumable === true && (item.project?.mode === 'default' ||
            (item.project?.mode === 'existing-desktop' && isDesktopFolderName(item.project.name)) ||
            (!isDedicatedClaudeAccount(id) && item.project?.mode === 'desktop' && typeof item.project.name === 'string' && item.project.name.length <= 480)) ?
            { project: Object.freeze(item.project.mode === 'default' ? { mode: 'default' } : { mode: item.project.mode, name: item.project.name }) } : {}),
          reason: typeof item.reason === 'string' && /^[A-Z_]{1,64}$/.test(item.reason) ? item.reason : '' }));
      if (new Set(conversations.map(item => item.sessionId)).size !== conversations.length) throw new BridgeError('会话列表包含重复会话。');
      return Object.freeze({ id, instanceId, conversations: Object.freeze(conversations), truncated: result.truncated === true });
    }

    // Sends the CLI's own /resume for one listed conversation into a still-blank
    // window. The conversation header pins that blank session; never retried.
    async resumeClaudeConversation(id, sessionId, requestId) {
      const instanceId = this.instanceId, profile = this.profiles.find(item => item.id === id);
      if (!instanceId || !isClaudeConsoleProfile(profile) || profile.window?.running !== true || profile.capabilities?.resume !== true ||
          !uuidPattern.test(sessionId || '') || typeof requestId !== 'string' || !/^[A-Za-z0-9_-]{8,80}$/.test(requestId)) {
        throw new BridgeError('只能在还没有对话的新 Claude 窗口中恢复会话。', { code: 'RESUME_TARGET_REQUIRED' });
      }
      const target = sessionId.toLowerCase();
      const result = await this.request(this.profilePath(id, 'resume'), { method: 'POST', body: { requestId, sessionId: target } });
      if (this.instanceId !== instanceId || result?.instanceId !== instanceId || result.requestId !== requestId || result.sessionId !== target ||
          result.action !== 'resume' || result.resumed !== true) {
        throw new BridgeError('恢复会话回执无法核对；不会自动重试。', { code: 'RESUME_UNKNOWN', uncertain: true });
      }
      return Object.freeze({ profileId: id, requestId, sessionId: target, deduplicated: result.deduplicated === true });
    }

    async applicationAction(id, action, requestId, selection) {
      const snapshot = this.applicationSnapshot;
      const app = snapshot?.applications.find(entry => entry.id === id);
      if (!snapshot || snapshot.instanceId !== this.instanceId || Date.now() - snapshot.observedAt > 60000 || Date.now() < snapshot.observedAt ||
          !app || !['start', 'close', 'show'].includes(action) || !(action === 'start' ? app.canStart : action === 'show' ? app.canShow : app.canClose) ||
          typeof requestId !== 'string' || !/^[A-Za-z0-9_-]{8,80}$/.test(requestId)) {
        throw new BridgeError('请先刷新应用状态，再操作对应入口。', { code: 'APP_STATE_REQUIRED' });
      }
      if (selection !== undefined && (action !== 'start' || !isClaudeAccount(id) || selection.trustSelectedProject !== true ||
          !selection.project || !['default', 'desktop', 'existing-desktop'].includes(selection.project.mode) || (isDedicatedClaudeAccount(id) && selection.project.mode === 'desktop') ||
          (selection.project.mode === 'existing-desktop' && !isDesktopFolderName(selection.project.name)) ||
          (selection.project.mode === 'desktop' && (typeof selection.project.name !== 'string' || !selection.project.name.trim() || selection.project.name.length > 1024 || /[\u0000-\u001f]/.test(selection.project.name))))) {
        throw new BridgeError('请明确选择启动项目。', { code: 'APP_START_PROJECT_REQUIRED' });
      }
      this.applicationSnapshot = null;
      const project = selection?.project;
      const result = await this.request('/api/apps/' + id + '/' + action, { method: 'POST', body: { requestId,
        ...(project ? { project: { mode: project.mode, ...(project.mode === 'default' ? {} : { name: project.mode === 'desktop' ? project.name.trim() : project.name }) }, trustSelectedProject: true } : {}) } });
      if (snapshot.instanceId !== this.instanceId || result?.instanceId !== snapshot.instanceId || result.requestId !== requestId ||
          result.action !== action || (result.application?.id !== undefined && result.application.id !== id)) {
        throw new BridgeError('应用操作回执无法核对；不会自动重复操作。', { code: 'APP_RESULT_UNKNOWN', uncertain: true });
      }
      return result;
    }

    // Events of this entry the current computer service dropped from memory
    // (0 when none, or when the report came from an earlier service run).
    historyDropped(id) {
      const known = this.droppedHistory.get(id);
      return known && known.instanceId === this.instanceId ? known.events : 0;
    }

    profilePath(id, action) {
      this.assertAccess();
      if (this.isRetiredProfile(id)) throw new BridgeError('这个 Claude 入口已退役，请选择其他工作入口。', { code: 'RETIRED_PROFILE', status: 403 });
      const profile = this.profiles.find((entry) => entry.id === id);
      const codex = isCodexDesktopProfile(profile);
      const claude = isClaudeConsoleProfile(profile);
      const desktop = isClaudeDesktopProfile(profile);
      if (desktop && !['events', 'stream'].includes(action)) throw new BridgeError('Claude 客户端会话只读显示，发送和停止请在电脑上的客户端里操作。', { code: 'DESKTOP_READ_ONLY' });
      const readAction = ['events', 'stream', 'screen', 'projects', 'usage', 'context', 'transfer-options', 'transfer-preview'].includes(action);
      if (action.startsWith('transfer-') && (profile?.protected === true || !claude && !codex)) throw new BridgeError('这个对话不能转交。');
      if (['usage', 'context'].includes(action) && !claude) throw new BridgeError('仅明确绑定的 Claude 可读取账号额度和会话上下文。');
      if (action === 'projects' && !claude) throw new BridgeError('仅明确绑定的 Claude 可读取项目目录。');
      if (action === 'screen' && ((!claude && id !== 'pal-cli-lab') || profile?.capabilities?.screen !== true)) {
        throw new BridgeError('此入口未开放终端文字快照。', { code: 'SCREEN_NOT_AVAILABLE' });
      }
      const boundReal = codex || claude || desktop || (['pal-cli-lab', 'codex-local'].includes(id) && profile?.kind === 'real' && profile.protected !== true && profile.status === 'read-only' &&
        profile.capabilities?.read === true && (profile.capabilities?.write === false || (id === 'pal-cli-lab' && profile.control?.available === true)));
      const capability = { messages: 'write', stop: 'stop', connect: 'connect', disconnect: 'disconnect', renew: 'renew', command: 'command', 'close-panel': 'closePanel', 'confirm-effort': 'confirmEffort', 'select-project': 'selectProject', 'preview-project': 'previewProject', resume: 'resume' }[action];
      const allowedPalAction = id === 'pal-cli-lab' && !claude && boundReal && profile.control?.available === true &&
        capability && profile.capabilities?.[capability] === true;
      const allowedClaudeAction = claude && ((['messages', 'stop', 'command', 'close-panel', 'confirm-effort', 'select-project', 'preview-project', 'resume'].includes(action) && capability && profile.capabilities?.[capability] === true) || action === 'acknowledge');
      const allowedCodexAction = codex && profile.protected !== true && profile.control?.available === true && profile.control.kind === 'codex-desktop' && profile.control.mode === 'direct' &&
        ((['messages', 'stop'].includes(action) && capability && profile.capabilities?.[capability] === true) || action === 'acknowledge');
      if (profile?.kind === 'real' && !readAction && !allowedPalAction && !allowedCodexAction && !allowedClaudeAction) {
        throw new BridgeError('该真实会话未开放此控制动作。');
      }
      if (['pal-cli-lab', 'codex-local'].includes(id) && (!boundReal || (!readAction && !allowedPalAction && !allowedClaudeAction))) {
        throw new BridgeError('真实会话未绑定，或此动作未获授权。');
      }
      if (!['lab-claude', 'lab-codex'].includes(id) && !boundReal) {
        throw new BridgeError('该入口未开放实验操作。');
      }
      return '/api/profiles/' + encodeURIComponent(id) + '/' + action;
    }

    rememberAnswerReceipt(id, state) {
      let receipt = state?.control?.lastAction;
      if (!receipt || typeof receipt.requestId !== 'string') return;
      if (receipt.action === 'acknowledge' && receipt.state === 'confirmed' && receipt.code === 'QUESTION_NOT_SUBMITTED') {
        receipt = { ...receipt, action: 'answer', state: 'rejected' };
      }
      if (receipt.action !== 'answer' || !(receipt.state === 'rejected' || receipt.state === 'confirmed' &&
          ['CODEX_QUESTION_ANSWERED', 'QUESTION_FOLLOWUP_DELIVERED', 'QUESTION_ANSWER_CONFIRMED', 'QUESTION_CANCELLED', 'QUESTION_RESOLVED'].includes(receipt.code))) return;
      this.answerReceipts.set(JSON.stringify([this.instanceId, id, receipt.requestId]), { ...receipt });
      if (this.answerReceipts.size > 128) this.answerReceipts.delete(this.answerReceipts.keys().next().value);
      const uncertain = this.codexUnknownRequests.get(id);
      if (uncertain?.instanceId === this.instanceId && uncertain.requestId === receipt.requestId) this.codexUnknownRequests.delete(id);
    }

    updateProfile(id, state) {
      if (this.isRetiredProfile(id) || this.isRetiredProfile(state?.accountProfileId)) return false;
      if (!state || typeof state !== 'object') return;
      this.rememberAnswerReceipt(id, state);
      const observed = this.codexReadStates.get(id);
      if (state.control && observed && (state.control.state !== observed.state || state.control.lastAction?.requestId !== observed.lastAction?.requestId || state.control.lastAction?.state !== observed.lastAction?.state)) this.codexReadStates.delete(id);
      this.profiles = this.profiles.map((profile) => {
        if (profile.id !== id) return profile;
        const next = { ...profile };
        if (typeof state.status === 'string') next.status = state.status;
        if (typeof state.executionStatus === 'string') next.executionStatus = state.executionStatus;
        if (Object.hasOwn(state, 'connectionRecovery')) next.connectionRecovery = state.connectionRecovery && typeof state.connectionRecovery === 'object' ? Object.freeze({ ...state.connectionRecovery }) : null;
        if (Object.hasOwn(state, 'errorCode')) next.errorCode = state.errorCode;
        if (state.source === 'codex-desktop-ipc' || typeof state.historyOnly === 'boolean') {
          next.historyOnly = state.historyOnly === true || state.control?.errorCode === 'CODEX_HISTORY_READ_ONLY';
          next.historyTruncated = state.historyTruncated === true;
          next.historyNoText = state.historyNoText === true;
          next.historyRevision = next.historyOnly ? state.historyRevision ?? profile.historyRevision : null;
        }
        // Only an explicit exit report is carried; a restarted desktop arrives
        // as a fresh profile without it.
        if (isCodexDesktopProfile(profile) && state.desktop?.running === false) next.desktop = Object.freeze({ running: false });
        if (state.capabilities && typeof state.capabilities === 'object') next.capabilities = Object.freeze({ ...state.capabilities });
        if (state.control && typeof state.control === 'object') next.control = Object.freeze({ ...state.control });
        return Object.freeze(next);
      });
      this.profileRevisions.set(id, (this.profileRevisions.get(id) || 0) + 1);
    }

    registerCodexProfile(profile, threadId, expectedInstanceId = this.instanceId) {
      this.assertAccess();
      if (!expectedInstanceId || expectedInstanceId !== this.instanceId || !uuidPattern.test(threadId) || !isCodexDesktopProfile(profile) ||
          profile.id.slice(6).toLowerCase() !== threadId.toLowerCase() || typeof profile.label !== 'string' ||
          (profile.conversationId !== undefined && (typeof profile.conversationId !== 'string' || profile.conversationId.toLowerCase() !== threadId.toLowerCase()))) {
        throw new BridgeError('Codex 对话身份不匹配，未切换入口。', { code: 'CODEX_PROFILE_MISMATCH' });
      }
      const verified = Object.freeze({ ...profile, threadId, capabilities: Object.freeze({ ...profile.capabilities }), control: Object.freeze({ ...profile.control }) });
      this.profiles = [...this.profiles.filter((entry) => entry.id !== verified.id), verified];
      this.profileRevisions.set(verified.id, (this.profileRevisions.get(verified.id) || 0) + 1);
      return verified;
    }

    async conversations({ signal } = {}) {
      this.assertAccess();
      const instanceId = this.instanceId;
      const result = await this.request('/api/codex/conversations', { signal });
      if (signal?.aborted) throw new BridgeError('对话列表读取已取消。', { code: 'REQUEST_CANCELLED' });
      if (result?.instanceId !== instanceId || this.instanceId !== instanceId) throw new BridgeError('服务实例已变化，请刷新对话列表。', { code: 'CODEX_CATALOG_STALE' });
      if (typeof result.available !== 'boolean' || typeof result.canCreate !== 'boolean' || !Array.isArray(result.conversations) || !Array.isArray(result.projects)) {
        throw new BridgeError('Codex 对话列表格式无效。');
      }
      const conversations = codexCatalogEntries(result.conversations);
      const projects = result.projects.filter((entry) => entry && typeof entry.id === 'string' && entry.id && typeof entry.name === 'string')
        .map((entry) => ({ id: entry.id, name: entry.name }));
      const creationPermission = codexPermission(result.creationPermission, 'codex-desktop-selection');
      this.codexCatalog = { conversations, projects, available: result.available, canCreate: result.canCreate && creationPermission.available, creationPermission, instanceId,
        historyOnly: result.controlErrorCode === 'CODEX_COORDINATION_UNAVAILABLE',
        unavailableReason: !result.available && Object.hasOwn(codexCatalogErrors, result.errorCode) ? codexCatalogErrors[result.errorCode] : '',
        ...(result.desktopRunning === false ? { desktopRunning: false } : {}) };
      return this.codexCatalog;
    }

    async olderConversations(cursor = null) {
      const validCursor = value => typeof value === 'string' && value.length > 0 && value.length <= 2048 && !/[\u0000-\u001f\u007f-\u009f]/.test(value);
      if (cursor !== null && !validCursor(cursor)) throw new BridgeError('历史目录游标无效，请刷新列表。');
      const instanceId = this.instanceId;
      const result = await this.request('/api/codex/conversations?older=1' + (cursor === null ? '' : '&cursor=' + encodeURIComponent(cursor)));
      if (!instanceId || this.instanceId !== instanceId || result?.instanceId !== instanceId) throw new BridgeError('服务实例已变化，请刷新对话列表。', { code: 'CODEX_CATALOG_STALE' });
      if (!Array.isArray(result.conversations) || (result.nextCursor !== null && (!validCursor(result.nextCursor) || cursor === result.nextCursor))) throw new BridgeError('历史目录未能读取，请重试。');
      return { instanceId, conversations: codexCatalogEntries(result.conversations), nextCursor: result.nextCursor };
    }

    async selectConversation(threadId, { known = false, protectedTarget = false } = {}) {
      this.assertAccess();
      const instanceId = this.instanceId;
      const target = this.codexCatalog?.instanceId === instanceId && this.codexCatalog.available ? this.codexCatalog.conversations.find((entry) => entry.id === threadId) : null;
      if (!target && !(known && instanceId && uuidPattern.test(threadId))) throw new BridgeError('请先从当前 Codex 对话列表选择目标。');
      const result = await this.request('/api/codex/conversations/select', { method: 'POST', body: { threadId } });
      if (result?.instanceId !== instanceId || this.instanceId !== instanceId) throw new BridgeError('服务实例已变化，未切换对话。', { code: 'CODEX_CATALOG_STALE' });
      if ((target?.protected || protectedTarget) && result.profile?.protected !== true) throw new BridgeError('受保护对话的权限标记不一致，未切换。');
      const profile = result.profile, identity = threadId.toLowerCase();
      const matchingSource = typeof profile?.id === 'string' && profile.id.startsWith('codex-') && profile.id.slice(6).toLowerCase() === identity &&
        profile.kind === 'real' && profile.provider === 'codex' && profile.source === 'codex-desktop-ipc' &&
        (profile.threadId === undefined || typeof profile.threadId === 'string' && profile.threadId.toLowerCase() === identity) &&
        (profile.conversationId === undefined || typeof profile.conversationId === 'string' && profile.conversationId.toLowerCase() === identity);
      if (matchingSource && (profile.status === 'error' || profile.capabilities?.read === false)) {
        const code = codexSelectionCode(profile.errorCode);
        throw new BridgeError(codexSelectionErrorMessage({ code }), { code, status: 409 });
      }
      return { profile: this.registerCodexProfile(result.profile, threadId, instanceId), instanceId };
    }

    async createConversation({ requestId, prompt, title, projectId }) {
      this.assertAccess();
      const instanceId = this.instanceId;
      const catalog = this.codexCatalog;
      if (!catalog?.available || !catalog.canCreate || catalog.instanceId !== instanceId) throw new BridgeError('当前原桌面未开放新建对话。');
      if (!catalog.creationPermission?.available || !catalog.creationPermission.verified) throw new BridgeError('尚未确认原桌面的新会话权限，请刷新后再创建。', { code: 'CODEX_PERMISSION_UNCONFIRMED' });
      const invalid = validateCodexText(prompt);
      if (invalid) throw new BridgeError(invalid);
      if (typeof requestId !== 'string' || !requestId || (title !== undefined && (typeof title !== 'string' || title.length > 80))) throw new BridgeError('新建请求编号或标题无效。');
      if (projectId !== undefined && !catalog.projects.some((entry) => entry.id === projectId)) throw new BridgeError('请选择当前列表里的项目。');
      const body = { requestId, prompt, ...(title ? { title } : {}), ...(projectId ? { projectId } : {}) };
      const result = await this.request('/api/codex/conversations/create', { method: 'POST', body });
      if (result?.instanceId !== instanceId || this.instanceId !== instanceId) throw new BridgeError('服务实例已变化，新建结果待核对；不会自动重试。', { code: 'CODEX_CATALOG_STALE', uncertain: true });
      const actualPermission = codexPermission(result.profile?.control?.permission);
      if (!actualPermission.available || !actualPermission.verified) throw new BridgeError('新建会话的实际权限尚未确认。请核对原桌面对话和首条消息，未自动重试。', { code: 'CODEX_PERMISSION_UNCONFIRMED', uncertain: true });
      if (actualPermission.mode !== catalog.creationPermission.mode) throw new BridgeError('新建会话实际权限为“' + actualPermission.label + '”，与原桌面选择“' + catalog.creationPermission.label + '”不一致。请核对原对话，未自动重试。', { code: 'CODEX_PERMISSION_MISMATCH', uncertain: true });
      try {
        return { ...result, profile: this.registerCodexProfile({ ...result.profile, control: { ...result.profile.control, permission: actualPermission } }, result.threadId, instanceId) };
      } catch { throw new BridgeError('新建回执中的对话身份无效，结果待核对；不会自动重试。', { uncertain: true }); }
    }

    async history(id, after = 0, options, { signal, observeState = true } = {}) {
      if (!Number.isSafeInteger(after) || after < 0) throw new BridgeError('历史游标无效。', { code: 'INVALID_CURSOR' });
      let query = '?after=' + encodeURIComponent(after);
      const recovering = options?.recover === true;
      if (recovering) {
        if (!this.historyRecovery || !options || Array.isArray(options) || Object.keys(options).some(key => key !== 'recover')) {
          throw new BridgeError('当前服务未开放此恢复方式。', { code: 'HISTORY_RECOVERY_UNAVAILABLE' });
        }
        query += '&recover=1';
      } else if (options !== undefined) {
        if (!options || typeof options !== 'object' || Array.isArray(options) ||
            Object.keys(options).some(key => !['limit', 'before', 'latest'].includes(key)) ||
            !Number.isInteger(options.limit) || options.limit < 1 || options.limit > 500 ||
            (options.latest !== undefined && typeof options.latest !== 'boolean') ||
            (options.before !== undefined && (!Number.isSafeInteger(options.before) || options.before < 0 || after !== 0)) ||
            (options.latest === true && (options.before !== undefined || after !== 0))) {
          throw new BridgeError('历史分页参数无效。', { code: 'INVALID_HISTORY_PAGE' });
        }
        query = options.latest === true ? '?limit=' + options.limit : options.before !== undefined
          ? '?before=' + options.before + '&limit=' + options.limit : query + '&limit=' + options.limit;
      }
      for (let attempt = 0; attempt < 3; attempt++) {
        const path = this.profilePath(id, 'events') + query;
        const result = await this.request(path, { signal });
        if (typeof result.instanceId !== 'string' || !result.instanceId) {
          throw new BridgeError('历史记录缺少本地服务实例标识。');
        }
        if (result.instanceId !== this.instanceId) await this.bootstrap({ signal });
        if (signal?.aborted) throw new BridgeError('本页读取已取消。', { code: 'REQUEST_CANCELLED' });
        if (result.instanceId !== this.instanceId) continue;
        if (options !== undefined) {
          const page = result.page;
          const numbers = ['limit', 'total', 'returned', 'earlierCount', 'laterCount', 'nextAfter'];
          const recovery = result.recovery;
          const targetThread = id.startsWith('codex-') && uuidPattern.test(id.slice(6)) ? id.slice(6).toLowerCase() : null;
          if (recovering && (!this.historyRecovery || recovery?.version !== 1 || !['delta', 'snapshot'].includes(recovery.mode) ||
              recovery.after !== after || !Number.isSafeInteger(recovery.head) || recovery.head < 0 ||
              !Number.isSafeInteger(result.cursor) || result.cursor < recovery.head ||
              ['sourceId', 'profileId', 'id'].some(key => result[key] !== undefined && result[key] !== id) ||
              targetThread && ['threadId', 'conversationId'].some(key => result[key] !== undefined && (typeof result[key] !== 'string' || result[key].toLowerCase() !== targetThread)) ||
              (recovery.mode === 'delta' ? recovery.reason !== 'delta' : !['event_limit', 'byte_limit', 'cursor_ahead', 'cursor_missing', 'sequence_gap'].includes(recovery.reason)))) {
            throw new BridgeError('历史恢复回执无效，未跳过任何记录。', { code: 'INVALID_HISTORY_RECOVERY' });
          }
          const direction = recovering ? recovery.mode === 'snapshot' ? 'latest' : 'after' : options.before !== undefined ? 'before' : options.latest ? 'latest' : 'after';
          const limit = recovering ? this.historyRecovery[recovery.mode === 'snapshot' ? 'maxSnapshotEvents' : 'maxDeltaEvents'] : options.limit;
          const events = result.events;
          const valid = page && page.direction === direction && numbers.every(key => Number.isSafeInteger(page[key]) && page[key] >= 0) &&
            page.limit === limit && Array.isArray(events) && events.length === page.returned && events.length <= limit &&
            page.earlierCount + page.returned + page.laterCount === page.total && typeof page.hasMore === 'boolean' &&
            (page.nextBefore === null || (Number.isSafeInteger(page.nextBefore) && page.nextBefore >= 0)) &&
            events.every((event, index) => event?.sourceId === id && Number.isSafeInteger(event.seq) && event.seq >= 0 &&
              typeof event.text === 'string' && (!index || event.seq > events[index - 1].seq) &&
              (direction !== 'after' || event.seq > after) && (direction !== 'before' || event.seq < options.before)) &&
            page.nextAfter === (events.length ? events.at(-1).seq : direction === 'after' ? after : 0) &&
            page.hasMore === (direction === 'after' ? page.laterCount > 0 : page.earlierCount > 0) &&
            page.nextBefore === (page.earlierCount > 0 && events.length ? events[0].seq : null);
          if (!valid) throw new BridgeError('历史分页回执无效，未跳过任何记录。', { code: 'INVALID_HISTORY_PAGE' });
          if (recovering && (page.laterCount !== 0 || recovery.head !== page.nextAfter ||
              page.firstSeq !== (events[0]?.seq ?? null) || page.lastSeq !== (events.at(-1)?.seq ?? null) ||
              (recovery.mode === 'delta' ? recovery.head < after || events.length !== recovery.head - after ||
                events.some((event, index) => event.seq !== after + index + 1) || page.bytesLimited === true :
                !events.length && (recovery.head !== 0 || page.total !== 0)))) {
            throw new BridgeError('历史恢复范围无效，未跳过任何记录。', { code: 'INVALID_HISTORY_RECOVERY' });
          }
          if (recovering && (recovery.mode === 'delta' || events.length > 1) &&
              new TextEncoder().encode(JSON.stringify(events)).byteLength > this.historyRecovery.maxBytes) {
            throw new BridgeError('历史恢复内容超出约定范围，未跳过任何记录。', { code: 'INVALID_HISTORY_RECOVERY' });
          }
          // Only a page that starts at the oldest retained event may report
          // what the computer dropped before it; anything else is ignored.
          const dropped = page.dropped;
          if (page.earlierCount === 0 && dropped && typeof dropped === 'object' && Number.isSafeInteger(dropped.events) && dropped.events > 0 &&
              Number.isSafeInteger(dropped.throughSeq) && dropped.throughSeq >= 0 && (!events.length || dropped.throughSeq < events[0].seq)) {
            const known = this.droppedHistory.get(id);
            if (!known || known.instanceId !== result.instanceId || dropped.events > known.events) {
              this.droppedHistory.set(id, { instanceId: result.instanceId, events: dropped.events });
            }
          }
        }
        if (observeState) this.updateProfile(id, result);
        if (observeState) this.rememberDirectRead(id, result);
        this.profilePath(id, 'events');
        // A delayed history response may belong to an older server than the
        // bootstrap we just received. Never roll the client back to that server.
        return result;
      }
      throw new BridgeError('本地服务正在重启，请稍后重新同步。');
    }

    async screen(id, { signal } = {}) {
      if (id !== 'pal-cli-lab' && !isClaudeConsoleProfile(this.profiles.find((profile) => profile.id === id))) throw new BridgeError('仅已明确绑定的 Claude 可读取终端文字快照。', { code: 'SCREEN_NOT_AVAILABLE' });
      const instanceId = this.instanceId;
      const result = await this.request(this.profilePath(id, 'screen'), { signal });
      if (signal?.aborted) throw new BridgeError('本页读取已取消。', { code: 'REQUEST_CANCELLED' });
      if (instanceId !== this.instanceId || result?.instanceId !== instanceId) {
        throw new BridgeError('服务实例已变化，旧快照已丢弃。请同步后重新读取。', { code: 'SCREEN_STALE' });
      }
      if (result?.profileId !== id || (result.sourceId !== undefined && result.sourceId !== id)) {
        throw new BridgeError('快照来源不匹配，未显示内容。', { code: 'SCREEN_SOURCE_MISMATCH' });
      }
      this.profilePath(id, 'screen');
      const screen = result.screen;
      const valid = Number.isSafeInteger(result.capturedAt) && result.capturedAt >= 0 && result.capturedAt <= 8640000000000000 &&
        screen && typeof screen === 'object' && !Array.isArray(screen) && typeof screen.text === 'string' && screen.text.length <= 24100 &&
        Number.isInteger(screen.columns) && screen.columns >= 1 && screen.columns <= 240 &&
        Number.isInteger(screen.rows) && screen.rows >= 1 && screen.rows <= 100 && typeof screen.clipped === 'boolean';
      if (!valid) throw new BridgeError('终端文字快照格式无效，未显示内容。', { code: 'INVALID_SCREEN_SNAPSHOT' });
      const lines = screen.text.split('\n');
      if (lines.length > screen.rows || lines.some((line) => line.length > screen.columns)) throw new BridgeError('终端文字快照超出约定尺寸，未显示内容。', { code: 'INVALID_SCREEN_SNAPSHOT' });
      const cursor = screen.cursor;
      if (cursor !== null && (!cursor || typeof cursor !== 'object' || !Number.isInteger(cursor.x) || cursor.x < 0 || cursor.x >= screen.columns ||
          !Number.isInteger(cursor.y) || cursor.y < 0 || cursor.y >= screen.rows)) {
        throw new BridgeError('终端光标位置无效，未显示内容。', { code: 'INVALID_SCREEN_SNAPSHOT' });
      }
      const panel = claudeUsagePanel(result.panel || result.control?.panel);
      return { profileId: id, instanceId, capturedAt: result.capturedAt,
        ...(result.control ? { control: { ...result.control, ...(panel ? { panel } : {}) } } : {}),
        ...(result.capabilities ? { capabilities: { ...result.capabilities } } : {}),
        ...(typeof result.executionStatus === 'string' ? { executionStatus: result.executionStatus } : {}),
        ...(panel ? { panel } : {}),
        screen: { text: screen.text, columns: screen.columns, rows: screen.rows, clipped: screen.clipped, cursor: cursor ? { x: cursor.x, y: cursor.y } : null } };
    }

    async claudeProjects(id, { signal } = {}) {
      const instanceId = this.instanceId;
      const result = await this.request(this.profilePath(id, 'projects'), { signal });
      if (signal?.aborted) throw new BridgeError('项目目录读取已取消。', { code: 'REQUEST_CANCELLED' });
      if (result?.instanceId !== instanceId || this.instanceId !== instanceId) throw new BridgeError('服务实例已变化，请重新读取项目目录。', { code: 'CLAUDE_PROJECTS_STALE' });
      if (result.profileId !== id || typeof result.currentPath !== 'string' || !Array.isArray(result.projects) || result.projects.length > 512 || typeof result.truncated !== 'boolean') throw new BridgeError('项目目录身份或格式无效。');
      this.profilePath(id, 'projects');
      const projects = result.projects.map((entry) => {
        if (!entry || typeof entry.id !== 'string' || !/^project-[a-f0-9]{32}$/.test(entry.id) || typeof entry.name !== 'string' || typeof entry.path !== 'string' ||
            typeof entry.current !== 'boolean' || typeof entry.selectable !== 'boolean') throw new BridgeError('项目目录包含无效条目。');
        return Object.freeze({ id: entry.id, name: entry.name, path: entry.path, current: entry.current, selectable: entry.selectable,
          lastUsedAt: Number.isFinite(entry.lastUsedAt) ? entry.lastUsedAt : null, blockedReason: typeof entry.blockedReason === 'string' ? entry.blockedReason : '' });
      });
      if (new Set(projects.map((entry) => entry.id)).size !== projects.length) throw new BridgeError('项目目录包含重复编号。');
      const catalog = { profileId: id, instanceId, currentPath: result.currentPath, projects, truncated: result.truncated,
        defaultPath: typeof result.defaultPath === 'string' && result.defaultPath.length <= 32767 ? result.defaultPath : '' };
      this.claudeProjectCatalogs.set(id, catalog);
      return catalog;
    }

    async previewClaudeProject(id, path) {
      const instanceId = this.instanceId;
      if (typeof path !== 'string' || !path.trim() || path.length > 32767 || /[\u0000-\u001f\u007f]/.test(path)) throw new BridgeError('请输入电脑上的完整项目路径。');
      const result = await this.request(this.profilePath(id, 'preview-project'), { method: 'POST', body: { path: path.trim() } });
      if (result?.instanceId !== instanceId || this.instanceId !== instanceId) throw new BridgeError('服务实例已变化，项目需要重新检查。', { code: 'CLAUDE_PROJECTS_STALE' });
      const project = result.project;
      if (result.profileId !== id || !project || typeof project.id !== 'string' || !/^project-[a-f0-9]{32}$/.test(project.id) ||
          typeof project.name !== 'string' || typeof project.path !== 'string' || typeof project.current !== 'boolean' || project.selectable !== true) throw new BridgeError('项目预检回执身份或能力无效。');
      this.profilePath(id, 'projects');
      const existing = this.claudeProjectCatalogs.get(id);
      const catalog = existing?.instanceId === instanceId ? existing : { profileId: id, instanceId, currentPath: '', projects: [], truncated: false };
      const verified = { id: project.id, name: project.name, path: project.path, current: project.current, selectable: true,
        lastUsedAt: Number.isFinite(project.lastUsedAt) ? project.lastUsedAt : null, blockedReason: '' };
      this.claudeProjectCatalogs.set(id, { ...catalog, projects: [...catalog.projects.filter((entry) => entry.id !== verified.id), verified] });
      return verified;
    }

    async claudeReadout(id, kind) {
      if (!['usage', 'context'].includes(kind)) throw new BridgeError('不支持此读取。');
      const instanceId = this.instanceId, profile = this.profiles.find(item => item.id === id);
      const conversationId = profile?.conversationId || null;
      const result = await this.request(this.profilePath(id, kind));
      const current = this.profiles.find(item => item.id === id);
      if (result?.instanceId !== instanceId || this.instanceId !== instanceId || result.profileId !== id ||
          (kind === 'context' && ((current?.conversationId || null) !== conversationId || (conversationId && result.conversationId !== conversationId)))) {
        throw new BridgeError('读取来源已变化，请重新同步当前账号和会话。', { code: 'CLAUDE_READOUT_STALE' });
      }
      this.profilePath(id, kind);
      const number = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
      const stamp = value => {
        const parsed = typeof value === 'string' && /^\d{4}-\d\d-\d\dT/.test(value) && value.length <= 40 ? Date.parse(value) : value;
        return number(parsed) !== null && parsed <= 8640000000000000 ? parsed : null;
      };
      const percent = value => Number.isFinite(value) && value >= 0 && value <= 100 ? value : null;
      const common = { profileId: id, conversationId: result.conversationId || null, instanceId, available: result.available === true,
        checkedAt: stamp(result.checkedAt), capturedAt: stamp(result.capturedAt), errorCode: typeof result.errorCode === 'string' ? result.errorCode.slice(0, 100) : '' };
      if (kind === 'usage') {
        if (!['claude-cache', 'claude-account'].includes(result.source)) throw new BridgeError('Claude 额度来源无法核对。');
        return { ...common, source: result.source, stale: result.stale === true,
          liveErrorCode: typeof result.liveErrorCode === 'string' ? result.liveErrorCode.slice(0, 100) : '',
          windows: Array.isArray(result.windows) ? result.windows.slice(0, 32).map(item => ({
            id: String(item.id || '').slice(0, 200), label: String(item.label || '').slice(0, 200),
            usedPercent: percent(item.usedPercent), remainingPercent: percent(item.remainingPercent),
            resetAt: stamp(item.resetAt), resetText: typeof item.resetText === 'string' ? item.resetText.slice(0, 200) : '', expired: item.expired === true
          })) : [] };
      }
      if (result.source !== 'claude-transcript') throw new BridgeError('Claude 上下文来源无法核对。');
      return { ...common, source: result.source, model: typeof result.model === 'string' ? result.model.slice(0, 200) : '',
        inputTokens: number(result.inputTokens), cacheReadTokens: number(result.cacheReadTokens), cacheCreationTokens: number(result.cacheCreationTokens),
        outputTokens: number(result.outputTokens), contextTokens: number(result.contextTokens), contextWindow: number(result.contextWindow),
        usedPercent: percent(result.usedPercent), compactAvailable: result.compactAvailable === true,
        compaction: { count: number(result.compaction?.count), latestAt: stamp(result.compaction?.latestAt), preTokens: number(result.compaction?.preTokens) } };
    }
    claudeUsage(id) { return this.claudeReadout(id, 'usage'); }
    claudeContext(id) { return this.claudeReadout(id, 'context'); }

    async codexUsage() {
      const instanceId = this.instanceId, result = await this.request('/api/codex/usage');
      if (result.instanceId !== instanceId || this.instanceId !== instanceId || result.source !== 'codex-account') throw new BridgeError('Codex 额度来源已变化，请重新同步。', { instanceChanged: true });
      const percent = value => Number.isFinite(value) && value >= 0 && value <= 100 ? value : null;
      return { available: result.available === true, checkedAt: Number.isSafeInteger(result.checkedAt) ? result.checkedAt : null,
        errorCode: typeof result.errorCode === 'string' ? result.errorCode.slice(0, 100) : '',
        windows: Array.isArray(result.windows) ? result.windows.slice(0, 32).map(item => ({
          id: String(item.id || '').slice(0, 200), groupLabel: String(item.groupLabel || '').slice(0, 200), label: String(item.label || '').slice(0, 200),
          usedPercent: percent(item.usedPercent), remainingPercent: percent(item.remainingPercent),
          resetsAt: Number.isSafeInteger(item.resetsAt) && item.resetsAt > 0 && item.resetsAt <= 8640000000000000 ? item.resetsAt : null
        })) : [] };
    }

    // Read-only: supervisor services, the public certificate and its renewal.
    async systemStatus() {
      const instanceId = this.instanceId, result = await this.request('/api/system');
      if (result.instanceId !== instanceId || this.instanceId !== instanceId) throw new BridgeError('系统状态来源已变化，请重新同步。', { instanceChanged: true });
      const word = value => typeof value === 'string' && /^[a-z][a-z-]{0,39}$/.test(value) ? value : 'unknown';
      const code = value => typeof value === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(value) ? value : null;
      const stamp = value => typeof value === 'string' && value.length <= 40 && Number.isFinite(Date.parse(value)) ? Date.parse(value) : null;
      const count = value => Number.isSafeInteger(value) ? value : null;
      const certificate = result.certificate && typeof result.certificate === 'object' ? result.certificate : {};
      return Object.freeze({
        checkedAt: count(result.checkedAt), version: typeof result.version === 'string' ? result.version.slice(0, 40) : '', uptimeSeconds: count(result.uptimeSeconds),
        services: Array.isArray(result.runtime?.services) ? result.runtime.services.slice(0, 8).filter(item => ['bridge', 'gateway', 'frpc'].includes(item?.id))
          .map(item => Object.freeze({ id: item.id, state: word(item.state), failures: count(item.failures), errorCode: code(item.errorCode) })) : [],
        runtimeObservedAt: stamp(result.runtime?.observedAt),
        certificate: Object.freeze({ notBefore: stamp(certificate.notBefore), expiresAt: stamp(certificate.expiresAt), remainingHours: count(certificate.remainingHours), errorCode: code(certificate.errorCode) }),
        renewal: result.renewal && typeof result.renewal === 'object' ? Object.freeze({ state: word(result.renewal.state), lastSuccess: stamp(result.renewal.lastSuccess),
          finishedAt: stamp(result.renewal.finishedAt), errorCode: code(result.renewal.errorCode) }) : null,
        alerts: Array.isArray(result.alerts) ? result.alerts.slice(0, 16).filter(item => /^[a-z][a-z-]{0,39}$/.test(item?.code || ''))
          .map(item => Object.freeze({ code: item.code, level: item.level === 'error' ? 'error' : 'warning', remainingHours: count(item.remainingHours), errorCode: code(item.errorCode), state: item.state ? word(item.state) : null })) : []
      });
    }

    // Read-only git status and diff of the folder a window or thread works in.
    async projectChanges(id) {
      const instanceId = this.instanceId, profile = this.profiles.find(item => item.id === id);
      if ((!isClaudeConsoleProfile(profile) && !isCodexDesktopProfile(profile)) || profile.protected === true) throw new BridgeError('此入口没有可查看的项目目录。', { code: 'PROJECT_UNAVAILABLE' });
      const result = await this.request('/api/profiles/' + id + '/changes');
      if (result.instanceId !== instanceId || this.instanceId !== instanceId || result.profileId !== id) throw new BridgeError('项目来源已变化，请重新同步。', { code: 'PROJECT_STALE' });
      const text = (value, limit) => typeof value === 'string' ? value.slice(0, limit) : '';
      return Object.freeze({ available: result.available === true, repository: result.repository === true, errorCode: text(result.errorCode, 100),
        projectPath: text(result.projectPath, 1024), root: text(result.root, 1024), branch: text(result.branch, 200),
        files: Array.isArray(result.files) ? result.files.slice(0, 500).filter(item => /^[ MADRCUT?!]{2}$/.test(item?.status || '') && typeof item.path === 'string')
          .map(item => Object.freeze({ status: item.status, path: item.path.slice(0, 1024), ...(typeof item.from === 'string' ? { from: item.from.slice(0, 1024) } : {}) })) : [],
        filesTruncated: result.filesTruncated === true, diff: text(result.diff, 262144), diffTruncated: result.diffTruncated === true,
        checkedAt: Number.isSafeInteger(result.checkedAt) ? result.checkedAt : null });
    }

    // Stores one file under Documents\AImix-Attachments on the computer and
    // returns its path to quote in a message. Never retried automatically.
    async uploadAttachment(blob, name) {
      this.assertAccess('/api/attachments');
      const instanceId = this.instanceId;
      if (!instanceId || typeof Blob !== 'function' || !(blob instanceof Blob) || !blob.size) throw new BridgeError('没有可上传的文件内容。', { code: 'ATTACHMENT_EMPTY' });
      if (blob.size > 4 * 1024 * 1024) throw new BridgeError('附件不能超过 4 MB。', { code: 'ATTACHMENT_TOO_LARGE' });
      const filename = encodeURIComponent(String(name || 'attachment').slice(0, 200));
      // Longer than the gateway's 60-second allowance for receiving a 4 MB
      // attachment on a slow mobile uplink, so the page does not give up first.
      const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 75000);
      let response, result;
      try {
        response = await fetch('/api/attachments', { method: 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal: controller.signal,
          headers: { 'Content-Type': 'application/octet-stream', 'X-AImix-Filename': filename, 'X-AImix-CSRF': this.csrfToken,
            ...(this.gateway?.authenticated ? { 'X-AImix-Device-CSRF': this.deviceCsrfToken } : {}) }, body: blob });
        result = await response.json();
      } catch (error) {
        throw new BridgeError(error?.name === 'AbortError' ? '上传超时，附件可能已保存；请刷新后再决定是否重新上传。' : '附件上传结果未知，没有自动重试。', { code: 'ATTACHMENT_UNKNOWN', uncertain: true });
      } finally { clearTimeout(timer); }
      if (response.status === 401 && result?.error?.code === 'DEVICE_AUTH_REQUIRED') { this.requirePairing(); throw new BridgeError('设备授权已失效，正在重新配对。', { status: 401, code: 'DEVICE_AUTH_REQUIRED' }); }
      if (!response.ok) throw new BridgeError(typeof result?.error?.message === 'string' ? result.error.message : '附件未能保存。', { status: response.status, code: typeof result?.error?.code === 'string' ? result.error.code : '' });
      if (result?.instanceId !== instanceId || typeof result.path !== 'string' || !/^[A-Za-z]:\\[^\u0000-\u001f"<>|?*]{1,400}$/.test(result.path) || !Number.isSafeInteger(result.size)) {
        throw new BridgeError('附件保存回执无法核对。', { code: 'ATTACHMENT_UNKNOWN', uncertain: true });
      }
      return Object.freeze({ path: result.path, name: typeof result.name === 'string' ? result.name.slice(0, 200) : '', size: result.size });
    }

    async questions(id) {
      const profile = this.profiles.find(item => item.id === id), instanceId = this.instanceId;
      if ((!isCodexDesktopProfile(profile) && !isClaudeConsoleProfile(profile)) || profile.protected === true) throw new BridgeError('此会话未开放问答。');
      const path = this.profilePath(id, 'events').replace(/events$/, 'questions');
      const version = (this.questionReadVersions.get(id) || 0) + 1;
      this.questionReadVersions.set(id, version);
      const result = await this.request(path);
      if (result.instanceId !== instanceId || this.instanceId !== instanceId || result.profileId !== id) throw new BridgeError('问答来源已变化，请重新同步。', { instanceChanged: true });
      const requests = Array.isArray(result.requests) ? result.requests.slice(0, 16).filter(item => item && typeof item.requestId === 'string' && item.requestId.length <= 300 && Array.isArray(item.questions) &&
        item.questions.length > 0 && item.questions.length <= (isCodexDesktopProfile(profile) && item.kind === 'async' ? 64 : 8)).map(item => ({
        requestId: item.requestId, kind: item.kind, answerable: item.answerable !== false, errorCode: typeof item.errorCode === 'string' ? item.errorCode.slice(0, 100) : '',
        ...(isCodexDesktopProfile(profile) && item.kind === 'async' && uuidPattern.test(item.turnId || '') ? { turnId: item.turnId } : {}),
        ...(isCodexDesktopProfile(profile) && item.kind === 'async' && item.delivery === 'followup' ? { delivery: 'followup' } : {}),
        // A question read from the terminal is answered one visible step at a time.
        source: item.source === 'screen' ? 'screen' : '', phase: item.phase === 'review' ? 'review' : 'question',
        ...(item.source === 'screen' && item.phase === 'question' && item.finishOnReview === true ? { finishOnReview: true } : {}),
        progress: item.progress && Number.isSafeInteger(item.progress.total) && Number.isSafeInteger(item.progress.answered) && item.progress.total >= 1 && item.progress.total <= 8 &&
          item.progress.answered >= 0 && item.progress.answered <= item.progress.total ? { total: item.progress.total, answered: item.progress.answered } : null,
        review: Array.isArray(item.review) ? item.review.slice(0, 8).filter(entry => entry && typeof entry.question === 'string' && typeof entry.answer === 'string')
          .map(entry => ({ question: entry.question.slice(0, 6000), answer: entry.answer.slice(0, 6000) })) : [],
        questions: item.questions.map(question => ({ id: String(question.id || '').slice(0, 300), header: String(question.header || '').slice(0, 200),
          question: String(question.question || '').slice(0, 6000), multiSelect: isClaudeConsoleProfile(profile) && question.multiSelect === true, allowCustom: question.allowCustom !== false, isSecret: question.isSecret === true,
          options: Array.isArray(question.options) ? question.options.slice(0, 16).map(option => ({ label: String(option.label || '').slice(0, 500), description: String(option.description || '').slice(0, 2000) })) : [] }))
      })) : [];
      const waiting = result.waiting && typeof result.waiting === 'object' ? { question: result.waiting.question === true,
        reason: typeof result.waiting.reason === 'string' ? result.waiting.reason.slice(0, 40) : '' } : null;
      const value = { instanceId, available: result.available === true, errorCode: typeof result.errorCode === 'string' ? result.errorCode.slice(0, 100) : '', requests, waiting };
      if (this.questionReadVersions.get(id) !== version) return { ...value, stale: true };
      this.questionStates.set(id, value); return value;
    }
    rememberDirectRead(id, result) {
      const profile = this.profiles.find(item => item.id === id);
      if (result?.instanceId !== this.instanceId || !(isCodexDesktopProfile(profile) || isClaudeConsoleProfile(profile)) || result.control?.mode !== 'direct') return;
      this.codexReadStates.set(id, { instanceId: this.instanceId, observedAt: Date.now(), state: result.control.state, lastAction: result.control.lastAction ? { ...result.control.lastAction } : null,
        panel: isClaudeConsoleProfile(profile) && result.control.panel?.command === 'usage' ? { requestId: result.control.panel.requestId, state: result.control.panel.state } : null });
    }

    restorePendingAnswer(id, requestId) {
      if (!this.instanceId || !isCodexDesktopProfile(this.profiles.find(profile => profile.id === id)) || typeof requestId !== 'string' || !/^[A-Za-z0-9_-]{8,80}$/.test(requestId)) return;
      this.codexUnknownRequests.set(id, { requestId, action: 'answer', instanceId: this.instanceId });
    }

    async answer(id, body) {
      const state = this.questionStates.get(id), profile = this.profiles.find(item => item.id === id), instanceId = this.instanceId;
      const conversationId = profile?.conversationId || null, revision = this.profileRevisions.get(id) || 0;
      const question = state?.instanceId === instanceId && state.requests.find(item => item.requestId === body.questionRequestId);
      if (!state?.available || !question || question.answerable === false || profile?.protected === true || profile?.control?.available !== true) throw new BridgeError('请先同步当前可回答的问题。');
      if (body.delivery !== question.delivery || Object.keys(body).some(key => !['requestId', 'questionRequestId', 'answers', 'delivery'].includes(key)) || typeof body.requestId !== 'string' || !body.requestId || !body.answers || typeof body.answers !== 'object' || Array.isArray(body.answers)) throw new BridgeError('请核对当前问题卡的提交方式和回答。');
      const keys = Object.keys(body.answers);
      if (keys.length !== question.questions.length || keys.some(key => !question.questions.some(item => item.id === key))) throw new BridgeError('请回答当前卡片中的每个问题。');
      if (isCodexDesktopProfile(profile) && JSON.stringify(body.answers).length > 24000) throw new BridgeError('这组回答过长，请缩短后再提交。');
      for (const item of question.questions) {
        const answers = body.answers[item.id];
        if (!Array.isArray(answers) || !answers.length || (!item.multiSelect && answers.length !== 1) || answers.length > 16 ||
            answers.some(value => typeof value !== 'string' || !value.trim() || value.length > 4000 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value))) throw new BridgeError('请选择选项或填写有效回答。');
      }
      const path = this.profilePath(id, 'events').replace(/events$/, 'answer');
      // A read started before submission must not overwrite the question cache
      // after a confirmed answer or after the next question has been displayed.
      this.questionReadVersions.set(id, (this.questionReadVersions.get(id) || 0) + 1);
      const knownOutcome = () => {
        const current = this.profiles.find(item => item.id === id);
        const receipt = this.answerReceipts.get(JSON.stringify([instanceId, id, body.requestId]));
        if (this.instanceId !== instanceId || this.deviceAuthRequired || this.logoutState !== 'idle' ||
            (current?.conversationId || null) !== conversationId || !receipt ||
            (receipt.questionRequestId && receipt.questionRequestId !== body.questionRequestId)) return null;
        if (receipt.state === 'rejected') throw new BridgeError('回答未提交，已保留输入。', { code: receipt.code, notSubmitted: true });
        const ended = ['QUESTION_CANCELLED', 'QUESTION_RESOLVED'].includes(receipt.code);
        return { ...current, instanceId, profileId: id, sourceId: id, requestId: body.requestId, questionRequestId: body.questionRequestId,
          action: 'answer', applied: !ended, confirmed: !ended, acknowledged: true, code: receipt.code, answerReceipt: { ...receipt } };
      };
      const retireQuestion = () => {
        const current = this.questionStates.get(id);
        if (current?.instanceId === instanceId) this.questionStates.set(id, { ...current, requests: current.requests.filter(item => item.requestId !== body.questionRequestId) });
      };
      try {
        const result = await this.request(path, { method: 'POST', body });
        if (this.instanceId !== instanceId || result.instanceId !== instanceId || result.requestId !== body.requestId || result.questionRequestId !== body.questionRequestId || result.action !== 'answer') throw new BridgeError('回答回执身份不匹配，请同步后核对。', { uncertain: true });
        const observed = knownOutcome();
        if (observed) { retireQuestion(); return observed; }
        const receipt = result.control?.lastAction;
        const queued = result.applied === false && receipt?.requestId === body.requestId && receipt.action === 'answer' && receipt.state === 'queued' && result.control.state === 'pending';
        const settled = result.acknowledged === true && receipt?.requestId === body.requestId && receipt.action === 'answer' && receipt.state === 'confirmed' &&
          ['QUESTION_CANCELLED', 'QUESTION_RESOLVED'].includes(receipt.code);
        if (!(result.applied === true || result.confirmed === true || queued || settled)) throw new BridgeError('回答结果尚未确认，请同步后核对，勿重复提交。', { uncertain: true });
        this.rememberAnswerReceipt(id, result);
        if ((this.profileRevisions.get(id) || 0) === revision) this.updateProfile(id, result);
        if (!queued) retireQuestion();
        return result;
      } catch (error) {
        const observed = knownOutcome();
        if (observed) { retireQuestion(); return observed; }
        if (error.uncertain && this.instanceId === instanceId) this.codexUnknownRequests.set(id, { requestId: body.requestId, instanceId });
        throw error;
      }
    }

    action(id, action, body = {}, expectedInstanceId = this.instanceId) {
      const profile = this.profiles.find((entry) => entry.id === id);
      const codex = isCodexDesktopProfile(profile);
      const claude = isClaudeConsoleProfile(profile);
      const direct = codex || claude;
      if (claude && action === 'messages' && typeof body.text === 'string' && body.text.trim() === '/usage') {
        if (Object.keys(body).some((key) => !['text', 'requestId'].includes(key))) throw new BridgeError('操作参数无效。');
        return this.action(id, 'command', { command: 'usage', requestId: body.requestId }, expectedInstanceId);
      }
      if (!['messages', 'stop', 'disconnect', 'connect', 'renew', 'acknowledge', 'command', 'close-panel', 'confirm-effort', 'select-project'].includes(action) ||
          (action === 'renew' && id !== 'pal-cli-lab') || (action === 'acknowledge' && !direct)) throw new BridgeError('不支持此操作。');
      const path = this.profilePath(id, action);
      if (direct) {
        if (!(claude ? ['messages', 'stop', 'acknowledge', 'command', 'close-panel', 'confirm-effort', 'select-project'] : ['messages', 'stop', 'acknowledge']).includes(action) || profile.control?.mode !== 'direct') throw new BridgeError('所选对话不支持此直接操作。');
        const allowed = action === 'messages' ? ['text', 'requestId'] : action === 'command' ? ['command', 'level', 'requestId'] : action === 'confirm-effort' ? ['requestId', 'effortRequestId'] : action === 'close-panel' ? ['requestId', 'panelRequestId'] : action === 'select-project' ? ['requestId', 'projectId', 'trustSelectedProject'] : ['requestId'];
        if (Object.keys(body).some((key) => !allowed.includes(key)) || typeof body.requestId !== 'string' || !body.requestId) throw new BridgeError('操作参数无效。');
        if (action === 'select-project' && body.trustSelectedProject !== undefined && body.trustSelectedProject !== true) throw new BridgeError('项目首次信任必须对应这次明确选择。');
        if (action === 'messages') {
          const invalid = claude ? validatePalText(body.text) : validateCodexText(body.text);
          if (invalid) throw new BridgeError(invalid);
          if (claude && body.text.trimStart().startsWith('/')) throw new BridgeError('当前支持 /usage 查看额度；切换项目请使用“选择 Claude 项目”。其他终端命令尚未开放。');
          const steering = profile.executionStatus === 'busy' && profile.capabilities?.write === true && (codex ? profile.capabilities?.steer === true : claude && profile.capabilities?.busySend === true);
          if (profile.control.state !== 'ready' || (profile.executionStatus !== 'idle' && !steering)) throw new BridgeError('当前对话尚不能接收输入，请同步后再试。');
        }
        if (action === 'stop' && (profile.control.state !== 'ready' || profile.executionStatus !== 'busy')) throw new BridgeError('只有已确认正在工作的目标对话才能请求中断。');
        if (action === 'command' && (!claude || !['usage', 'effort', 'compact'].includes(body.command) || profile.control.state !== 'ready' || profile.executionStatus !== 'idle')) throw new BridgeError('请等待当前 Claude 空闲后执行终端命令。');
        if (action === 'command' && (body.command === 'effort' ? !['low', 'medium', 'high', 'xhigh', 'max', 'auto'].includes(body.level) : body.level !== undefined)) throw new BridgeError('命令参数无效。');
        if (action === 'command' && body.command === 'compact' && profile.capabilities?.compact !== true) throw new BridgeError('当前会话尚不能压缩，请等待任务或问答结束。');
        if (action === 'confirm-effort' && (profile.capabilities?.confirmEffort !== true || profile.control.effort?.confirmationRequired !== true || typeof body.effortRequestId !== 'string' || body.effortRequestId !== profile.control.effort.requestId)) throw new BridgeError('待确认的思考强度请求已变化，请重新同步。');
        if (action === 'close-panel' && (typeof body.panelRequestId !== 'string' || body.panelRequestId !== profile.control.panel?.requestId || profile.control.panel.command !== 'usage' || !['open', 'unknown'].includes(profile.control.panel.state) || profile.capabilities?.closePanel !== true)) throw new BridgeError('额度面板身份或状态已变化，请重新同步。');
        if (action === 'select-project') {
          const catalog = this.claudeProjectCatalogs.get(id);
          const selected = catalog?.instanceId === this.instanceId && catalog.projects.find((entry) => entry.id === body.projectId);
          if (!selected || !selected.selectable || selected.current || profile.control.state !== 'ready' || profile.executionStatus !== 'idle') throw new BridgeError('请从当前账号项目列表选择可切换项目，并等待原对话空闲。');
        }
        if (action === 'acknowledge') {
          const observed = this.codexReadStates.get(id);
          const unresolved = this.codexUnknownRequests.get(id);
          const fresh = observed?.instanceId === this.instanceId && Date.now() >= observed.observedAt && Date.now() - observed.observedAt <= 60000 && observed.state === profile.control.state;
          const fromServer = observed?.state === 'unknown' && ((observed.lastAction?.state === 'unknown' && observed.lastAction.requestId === body.requestId) ||
            (claude && observed.panel?.state === 'unknown' && observed.panel.requestId === body.requestId &&
              profile.control.panel?.state === 'unknown' && profile.control.panel.requestId === body.requestId));
          const fromLocal = observed?.state === 'ready' && unresolved?.instanceId === this.instanceId && unresolved.requestId === body.requestId;
          if (!fresh || (!fromServer && !fromLocal)) throw new BridgeError('请先同步当前异常记录；核对只能使用原请求编号。');
        }
        body = action === 'messages' ? { text: body.text, requestId: body.requestId } : action === 'command' ? { command: body.command, ...(body.command === 'effort' ? { level: body.level } : {}), requestId: body.requestId } :
          action === 'confirm-effort' ? { requestId: body.requestId, effortRequestId: body.effortRequestId } : action === 'close-panel' ? { requestId: body.requestId, panelRequestId: body.panelRequestId } : action === 'select-project' ? { requestId: body.requestId, projectId: body.projectId, ...(body.trustSelectedProject === true ? { trustSelectedProject: true } : {}) } : { requestId: body.requestId };
      } else if (id === 'pal-cli-lab') {
        if (action === 'connect' && body.inputReady !== true) throw new BridgeError('请先确认原 CLI 输入框为空，并由手机独占输入。');
        if (action !== 'connect' && (typeof body.controlToken !== 'string' || !body.controlToken)) throw new BridgeError('缺少本页的控制凭证，请重新启用控制。');
        if (action === 'renew' && !['active', 'expired'].includes(profile.control?.state)) throw new BridgeError('当前控制状态不能续租，请先核对或解除控制。');
        if (['messages', 'stop'].includes(action)) {
          const expiresAt = typeof profile.control.expiresAt === 'number' ? profile.control.expiresAt : Date.parse(profile.control.expiresAt);
          if (profile.control.state !== 'active' || !Number.isFinite(expiresAt) || expiresAt <= Date.now()) throw new BridgeError('控制租约无效或已到期，请重新核对后启用。');
          if (typeof body.requestId !== 'string' || !body.requestId) throw new BridgeError('缺少请求编号。');
        }
        const invalid = action === 'messages' ? validatePalText(body.text) : null;
        if (invalid) throw new BridgeError(invalid);
        if (action === 'stop' && profile.executionStatus !== 'busy') throw new BridgeError('只有已确认正在工作的目标对话才能请求中断。');
      }
      const revision = this.profileRevisions.get(id) || 0;
      if (!expectedInstanceId || expectedInstanceId !== this.instanceId) throw new BridgeError('本地服务已重启，旧请求不能在新实验中重试。', { instanceChanged: true });
      return (async () => {
        try {
          const result = await this.request(path, { method: 'POST', body });
          if (expectedInstanceId !== this.instanceId || (direct && result.instanceId !== expectedInstanceId) || (result.instanceId !== undefined && result.instanceId !== expectedInstanceId)) throw new BridgeError('本地服务已重启，旧请求结果未知。', { uncertain: true, instanceChanged: true });
          if ((result.sourceId !== undefined && result.sourceId !== id) || (result.profileId !== undefined && result.profileId !== id) || (codex && result.threadId !== undefined && result.threadId !== profile.threadId)) throw new BridgeError('操作回执来源不匹配，结果未知。', { uncertain: true });
          if (direct && (result.requestId !== body.requestId || result.action !== (action === 'messages' ? 'send' : action))) throw new BridgeError('操作回执编号或动作不匹配，结果未知。', { uncertain: true });
          if (action === 'close-panel' && result.panelRequestId !== body.panelRequestId) throw new BridgeError('关闭回执的额度面板身份不匹配，结果未知。', { uncertain: true });
          let actionReceipt = null;
          if (codex && action === 'messages') {
            const receipt = result.control?.lastAction;
            const confirmed = result.acknowledged === true && result.code === 'DESKTOP_MESSAGE_CONFIRMED' ||
              receipt?.requestId === body.requestId && receipt.action === 'send' && receipt.state === 'confirmed' && receipt.code === 'DESKTOP_MESSAGE_CONFIRMED';
            if (confirmed) {
              // The request receipt is independent of the possibly older state
              // snapshot. Only this exact, source-checked send can be settled.
              actionReceipt = { requestId: body.requestId, action: 'send', state: 'confirmed', code: 'DESKTOP_MESSAGE_CONFIRMED' };
              const unknown = this.codexUnknownRequests.get(id);
              if (unknown?.instanceId === expectedInstanceId && unknown.requestId === body.requestId) this.codexUnknownRequests.delete(id);
            }
          }
          if ((this.profileRevisions.get(id) || 0) === revision) this.updateProfile(id, result);
          if (direct && action === 'acknowledge') this.codexUnknownRequests.delete(id);
          if (action === 'select-project') this.claudeProjectCatalogs.delete(id);
          return codex && action === 'messages' ? { ...result, actionReceipt } : result;
        } catch (error) {
          if (direct && error.uncertain && expectedInstanceId === this.instanceId) this.codexUnknownRequests.set(id, { requestId: body.requestId, action, instanceId: expectedInstanceId });
          if (error.code === 'DEVICE_AUTH_REQUIRED') throw error;
          if (error.status === 403) { try { await this.bootstrap(); } catch { /* Refresh credentials without replaying the POST. */ } }
          if (expectedInstanceId !== this.instanceId) throw new BridgeError('本地服务已重启，旧请求不能在新实验中重试。', { uncertain: true, instanceChanged: true });
          throw error;
        }
      })();
    }

    logoutDevice() {
      if (this.logoutRequest) return this.logoutRequest;
      this.assertAccess();
      if (!this.gateway?.authenticated) throw new BridgeError('本机模式没有配对设备可退出。');
      this.logoutState = 'pending';
      for (const stream of [...this.activeStreams]) stream.close();
      this.logoutRequest = (async () => {
        try {
          const result = await this.request('/gateway/logout', { method: 'POST', body: {} });
          if (result?.ok !== true) throw new BridgeError('无法确认设备退出结果。', { uncertain: true });
          this.logoutState = 'done';
          return result;
        } catch (error) {
          this.logoutState = error.code === 'DEVICE_AUTH_REQUIRED' ? 'done' : 'unknown';
          throw error;
        }
      })();
      return this.logoutRequest;
    }

    stream(id, after, handlers) {
      const instanceId = this.instanceId;
      const stream = new EventSource(this.profilePath(id, 'stream') + '?after=' + encodeURIComponent(after));
      const nativeClose = stream.close.bind(stream);
      let closed = false;
      let timer = null;
      let lastSeen = Date.now();
      const document = globalThis.document;
      const foreground = () => document?.visibilityState !== 'hidden';
      const checkLiveness = () => {
        if (closed) return;
        if (foreground() && Date.now() - lastSeen >= 45000) {
          stream.close();
          handlers.error?.({ reason: 'heartbeat-timeout' });
          return;
        }
        clearTimeout(timer);
        timer = setTimeout(checkLiveness, foreground() ? Math.max(1, 45000 - (Date.now() - lastSeen)) : 45000);
        timer?.unref?.();
      };
      const touch = () => { lastSeen = Date.now(); checkLiveness(); };
      const onVisibility = () => { if (foreground()) checkLiveness(); };
      stream.close = () => {
        if (closed) return;
        closed = true;
        clearTimeout(timer);
        document?.removeEventListener?.('visibilitychange', onVisibility);
        this.activeStreams.delete(stream);
        nativeClose();
      };
      this.activeStreams.add(stream);
      document?.addEventListener?.('visibilitychange', onVisibility);
      checkLiveness();
      const sameInstance = () => {
        if (closed) return false;
        if (instanceId !== this.instanceId) {
          stream.close();
          handlers.reset?.();
          return false;
        }
        try { this.profilePath(id, 'stream'); } catch {
          stream.close();
          handlers.error?.();
          return false;
        }
        return true;
      };
      stream.onopen = () => { if (sameInstance()) { touch(); handlers.open?.(); } };
      stream.onerror = () => {
        if (closed) return;
        // Re-open only after REST catch-up. EventSource's automatic retry alone
        // would otherwise reuse the original query cursor.
        stream.close();
        handlers.error?.();
      };
      for (const type of ['transcript', 'state']) {
        stream.addEventListener(type, (message) => {
          if (!sameInstance()) return;
          try {
            const data = JSON.parse(message.data);
            if (!data || typeof data !== 'object' || (data.sourceId !== undefined && data.sourceId !== id)) return;
            if (data.instanceId !== undefined && data.instanceId !== instanceId) { stream.close(); handlers.reset?.(); return; }
            if (type === 'transcript' && (data.sourceId !== id || !Number.isSafeInteger(data.seq) || typeof data.text !== 'string')) return;
            if (type === 'state' && typeof data.status !== 'string') return;
            touch();
            if (type === 'state' && this.updateProfile(id, data) === false) return;
            handlers[type]?.(data);
          } catch {
            stream.close();
            handlers.error?.();
          }
        });
      }
      stream.addEventListener('heartbeat', (message) => {
        if (!sameInstance()) return;
        try {
          const data = JSON.parse(message.data);
          if (data?.instanceId !== instanceId) { stream.close(); handlers.reset?.(); return; }
          touch();
          handlers.heartbeat?.(data);
        } catch { stream.close(); handlers.error?.(); }
      });
      stream.addEventListener('reset', () => {
        if (closed) return;
        stream.close();
        handlers.reset?.();
      });
      return stream;
    }
  }

  globalThis.AImixBridge = Object.freeze({ BridgeClient, BridgeError, validatePalText, validateCodexText, isCodexDesktopProfile, isClaudeConsoleProfile, isClaudeDesktopProfile, claudeDesktopSource, claudeAccountProfileId, claudeUsagePanel, codexPermission, codexSelectionErrorMessage });
})();
