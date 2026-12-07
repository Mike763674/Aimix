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
  function isClaudeConsoleProfile(profile) {
    return ['pal-cli-lab', 'claude-moss'].includes(profile?.id) && profile.kind === 'real' && profile.provider === 'claude' &&
      profile.source === 'explicit-local-transcript' && profile.protected !== true && profile.status === 'read-only' &&
      profile.capabilities?.read === true && profile.control?.available === true && profile.control.kind === 'claude-console' && profile.control.mode === 'direct';
  }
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
  class BridgeError extends Error {
    constructor(message, { status = 0, uncertain = false, instanceChanged = false, code = '' } = {}) {
      super(message);
      this.name = 'BridgeError';
      this.status = status;
      this.uncertain = uncertain;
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
      this.codexCatalog = null;
      this.codexReadStates = new Map();
      this.codexUnknownRequests = new Map();
      this.claudeProjectCatalogs = new Map();
    }

    assertAccess(path = '') {
      if (this.deviceAuthRequired) throw new BridgeError('设备授权已失效，需要重新配对。', { code: 'DEVICE_AUTH_REQUIRED', status: 401 });
      if (path !== '/api/bootstrap' && this.gatewayRequired && !this.gateway?.authenticated) {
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
      for (const stream of [...this.activeStreams]) stream.close();
      if (!this.pairNavigationStarted) {
        this.pairNavigationStarted = true;
        try { location.replace?.('/gateway/pair'); } catch { /* The page remains blocked if navigation is unavailable. */ }
      }
    }

    async request(path, { method = 'GET', body, signal } = {}) {
      this.assertAccess(path);
      if (path === '/api/bootstrap' && method !== 'GET') throw new BridgeError('bootstrap 仅允许读取。');
      if (signal?.aborted) throw new BridgeError('本页读取已取消。', { code: 'REQUEST_CANCELLED', uncertain: method === 'POST' });
      const controller = new AbortController();
      const cancel = () => controller.abort();
      signal?.addEventListener?.('abort', cancel, { once: true });
      const timer = setTimeout(() => controller.abort(), 15000);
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
        if (!response.ok) {
          if (response.status === 401 && result.error?.code === 'DEVICE_AUTH_REQUIRED') {
            this.requirePairing();
            throw new BridgeError('设备授权已失效，正在重新配对。操作不会自动重发。', { status: 401, code: 'DEVICE_AUTH_REQUIRED', uncertain: method === 'POST' });
          }
          const detail = typeof result.error?.message === 'string' ? result.error.message :
            typeof result.error === 'string' ? result.error :
            (typeof result.message === 'string' ? result.message : '请求未完成。');
          throw new BridgeError(detail, {
            status: response.status,
            uncertain: method === 'POST' && (response.status >= 500 || result.error?.uncertain === true),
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

    bootstrap() {
      if (this.bootstrapPending) return this.bootstrapPending;
      this.bootstrapPending = (async () => {
        try {
          const result = await this.request('/api/bootstrap');
          if (result.mode !== 'lab' || typeof result.csrfToken !== 'string' || !result.csrfToken ||
              typeof result.instanceId !== 'string' || !result.instanceId || !Array.isArray(result.profiles)) {
            throw new BridgeError('本地服务没有返回有效的实验连接配置。');
          }
          if (result.gateway !== undefined) this.gatewayRequired = true;
          if (this.gatewayRequired) {
            this.gateway = null;
            this.deviceCsrfToken = '';
            const verified = this.validateGateway(result.gateway);
            this.gateway = verified.gateway;
            this.deviceCsrfToken = verified.csrfToken;
          }
          this.csrfToken = result.csrfToken;
          if (this.instanceId !== result.instanceId) { this.codexReadStates.clear(); this.codexUnknownRequests.clear(); this.claudeProjectCatalogs.clear(); this.applicationSnapshot = null; }
          this.instanceId = result.instanceId;
          this.profiles = result.profiles.filter((profile) => profile && typeof profile.id === 'string').map((profile) =>
            Object.freeze({ ...profile, capabilities: Object.freeze({ ...profile.capabilities }), control: Object.freeze({ ...profile.control }) }));
          for (const profile of this.profiles) this.profileRevisions.set(profile.id, (this.profileRevisions.get(profile.id) || 0) + 1);
          return result;
        } finally {
          this.bootstrapPending = null;
        }
      })();
      return this.bootstrapPending;
    }

    async applications() {
      const instanceId = this.instanceId;
      const result = await this.request('/api/apps');
      if (!instanceId || instanceId !== this.instanceId || result?.instanceId !== instanceId || !Array.isArray(result.applications) || result.applications.length > 3) {
        this.applicationSnapshot = null;
        throw new BridgeError('应用状态已变化，请重新读取。', { code: 'APP_STATE_STALE' });
      }
      const applications = result.applications.map(entry => {
        if (!entry || !['pal-cli-lab', 'claude-moss', 'codex-desktop'].includes(entry.id) || typeof entry.label !== 'string' ||
            typeof entry.state !== 'string' || typeof entry.canStart !== 'boolean' || typeof entry.canClose !== 'boolean') {
          throw new BridgeError('应用状态格式无效。', { code: 'INVALID_APP_STATE' });
        }
        return Object.freeze({ id: entry.id, label: entry.label.slice(0, 100), state: entry.state,
          canStart: entry.canStart, canClose: entry.canClose, canShow: entry.canShow === true, shortcutName: typeof entry.shortcutName === 'string' ? entry.shortcutName.slice(0, 200) : '',
          errorCode: typeof entry.errorCode === 'string' ? entry.errorCode : null });
      });
      if (new Set(applications.map(entry => entry.id)).size !== applications.length) throw new BridgeError('应用入口重复。');
      this.applicationSnapshot = { instanceId, observedAt: Date.now(), applications };
      return this.applicationSnapshot;
    }

    async applicationAction(id, action, requestId) {
      const snapshot = this.applicationSnapshot;
      const app = snapshot?.applications.find(entry => entry.id === id);
      if (!snapshot || snapshot.instanceId !== this.instanceId || Date.now() - snapshot.observedAt > 60000 || Date.now() < snapshot.observedAt ||
          !app || !['start', 'close', 'show'].includes(action) || !(action === 'start' ? app.canStart : action === 'show' ? app.canShow : app.canClose) ||
          typeof requestId !== 'string' || !/^[A-Za-z0-9_-]{8,80}$/.test(requestId)) {
        throw new BridgeError('请先刷新应用状态，再操作对应入口。', { code: 'APP_STATE_REQUIRED' });
      }
      this.applicationSnapshot = null;
      const result = await this.request('/api/apps/' + id + '/' + action, { method: 'POST', body: { requestId } });
      if (snapshot.instanceId !== this.instanceId || result?.instanceId !== snapshot.instanceId || result.requestId !== requestId ||
          result.action !== action || (result.application?.id !== undefined && result.application.id !== id)) {
        throw new BridgeError('应用操作回执无法核对；不会自动重复操作。', { code: 'APP_RESULT_UNKNOWN', uncertain: true });
      }
      return result;
    }

    profilePath(id, action) {
      this.assertAccess();
      const profile = this.profiles.find((entry) => entry.id === id);
      const codex = isCodexDesktopProfile(profile);
      const claude = isClaudeConsoleProfile(profile);
      if (id === 'claude-moss' && !claude) throw new BridgeError('Moss 尚未明确绑定，禁止连接。');
      const readAction = ['events', 'stream', 'screen', 'projects'].includes(action);
      if (action === 'projects' && !claude) throw new BridgeError('仅明确绑定的 Claude 可读取项目目录。');
      if (action === 'screen' && ((!claude && id !== 'pal-cli-lab') || profile?.capabilities?.screen !== true)) {
        throw new BridgeError('此入口未开放终端文字快照。', { code: 'SCREEN_NOT_AVAILABLE' });
      }
      const boundReal = codex || claude || (['pal-cli-lab', 'codex-local'].includes(id) && profile?.kind === 'real' && profile.protected !== true && profile.status === 'read-only' &&
        profile.capabilities?.read === true && (profile.capabilities?.write === false || (id === 'pal-cli-lab' && profile.control?.available === true)));
      const capability = { messages: 'write', stop: 'stop', connect: 'connect', disconnect: 'disconnect', renew: 'renew', command: 'command', 'close-panel': 'closePanel', 'select-project': 'selectProject', 'preview-project': 'previewProject' }[action];
      const allowedPalAction = id === 'pal-cli-lab' && !claude && boundReal && profile.control?.available === true &&
        capability && profile.capabilities?.[capability] === true;
      const allowedClaudeAction = claude && ((['messages', 'stop', 'command', 'close-panel', 'select-project', 'preview-project'].includes(action) && capability && profile.capabilities?.[capability] === true) || action === 'acknowledge');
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

    updateProfile(id, state) {
      if (!state || typeof state !== 'object') return;
      const observed = this.codexReadStates.get(id);
      if (state.control && observed && (state.control.state !== observed.state || state.control.lastAction?.requestId !== observed.lastAction?.requestId || state.control.lastAction?.state !== observed.lastAction?.state)) this.codexReadStates.delete(id);
      this.profiles = this.profiles.map((profile) => {
        if (profile.id !== id) return profile;
        const next = { ...profile };
        if (typeof state.status === 'string') next.status = state.status;
        if (typeof state.executionStatus === 'string') next.executionStatus = state.executionStatus;
        if (state.capabilities && typeof state.capabilities === 'object') next.capabilities = Object.freeze({ ...state.capabilities });
        if (state.control && typeof state.control === 'object') next.control = Object.freeze({ ...state.control });
        return Object.freeze(next);
      });
      this.profileRevisions.set(id, (this.profileRevisions.get(id) || 0) + 1);
    }

    registerCodexProfile(profile, threadId, expectedInstanceId = this.instanceId) {
      this.assertAccess();
      if (!expectedInstanceId || expectedInstanceId !== this.instanceId || !uuidPattern.test(threadId) || !isCodexDesktopProfile(profile) ||
          profile.id.slice(6).toLowerCase() !== threadId.toLowerCase() || typeof profile.label !== 'string') {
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
      const conversations = result.conversations.filter((entry) => entry && uuidPattern.test(entry.id) && typeof entry.title === 'string' && typeof entry.protected === 'boolean')
        .map((entry) => ({ id: entry.id, title: entry.title, status: typeof entry.status === 'string' ? entry.status : 'unknown', protected: entry.protected,
          workspaceLabel: typeof entry.workspaceLabel === 'string' ? entry.workspaceLabel : '' }));
      const projects = result.projects.filter((entry) => entry && typeof entry.id === 'string' && entry.id && typeof entry.name === 'string')
        .map((entry) => ({ id: entry.id, name: entry.name }));
      this.codexCatalog = { conversations, projects, available: result.available, canCreate: result.canCreate, instanceId };
      return this.codexCatalog;
    }

    async selectConversation(threadId) {
      this.assertAccess();
      const instanceId = this.instanceId;
      const target = this.codexCatalog?.instanceId === instanceId && this.codexCatalog.available ? this.codexCatalog.conversations.find((entry) => entry.id === threadId) : null;
      if (!target) throw new BridgeError('请先从当前 Codex 对话列表选择目标。');
      const result = await this.request('/api/codex/conversations/select', { method: 'POST', body: { threadId } });
      if (result?.instanceId !== instanceId || this.instanceId !== instanceId) throw new BridgeError('服务实例已变化，未切换对话。', { code: 'CODEX_CATALOG_STALE' });
      if (target.protected && result.profile?.protected !== true) throw new BridgeError('受保护对话的权限标记不一致，未切换。');
      return { profile: this.registerCodexProfile(result.profile, threadId, instanceId), instanceId };
    }

    async createConversation({ requestId, prompt, title, projectId }) {
      this.assertAccess();
      const instanceId = this.instanceId;
      const catalog = this.codexCatalog;
      if (!catalog?.available || !catalog.canCreate || catalog.instanceId !== instanceId) throw new BridgeError('当前原桌面未开放新建对话。');
      const invalid = validateCodexText(prompt);
      if (invalid) throw new BridgeError(invalid);
      if (typeof requestId !== 'string' || !requestId || (title !== undefined && (typeof title !== 'string' || title.length > 80))) throw new BridgeError('新建请求编号或标题无效。');
      if (projectId !== undefined && !catalog.projects.some((entry) => entry.id === projectId)) throw new BridgeError('请选择当前列表里的项目。');
      const body = { requestId, prompt, ...(title ? { title } : {}), ...(projectId ? { projectId } : {}) };
      const result = await this.request('/api/codex/conversations/create', { method: 'POST', body });
      if (result?.instanceId !== instanceId || this.instanceId !== instanceId) throw new BridgeError('服务实例已变化，新建结果待核对；不会自动重试。', { code: 'CODEX_CATALOG_STALE', uncertain: true });
      try {
        return { ...result, profile: this.registerCodexProfile(result.profile, result.threadId, instanceId) };
      } catch { throw new BridgeError('新建回执中的对话身份无效，结果待核对；不会自动重试。', { uncertain: true }); }
    }

    async history(id, after) {
      for (let attempt = 0; attempt < 3; attempt++) {
        const path = this.profilePath(id, 'events') + '?after=' + encodeURIComponent(after);
        const result = await this.request(path);
        if (typeof result.instanceId !== 'string' || !result.instanceId) {
          throw new BridgeError('历史记录缺少本地服务实例标识。');
        }
        if (result.instanceId !== this.instanceId) await this.bootstrap();
        if (result.instanceId !== this.instanceId) continue;
        this.updateProfile(id, result);
        const profile = this.profiles.find((profile) => profile.id === id);
        if ((isCodexDesktopProfile(profile) || isClaudeConsoleProfile(profile)) && result.control?.mode === 'direct') {
          this.codexReadStates.set(id, { instanceId: this.instanceId, observedAt: Date.now(), state: result.control.state, lastAction: result.control.lastAction ? { ...result.control.lastAction } : null,
            panel: isClaudeConsoleProfile(profile) && result.control.panel?.command === 'usage' ? { requestId: result.control.panel.requestId, state: result.control.panel.state } : null });
        }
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

    action(id, action, body = {}, expectedInstanceId = this.instanceId) {
      const profile = this.profiles.find((entry) => entry.id === id);
      const codex = isCodexDesktopProfile(profile);
      const claude = isClaudeConsoleProfile(profile);
      const direct = codex || claude;
      if (claude && action === 'messages' && typeof body.text === 'string' && body.text.trim() === '/usage') {
        if (Object.keys(body).some((key) => !['text', 'requestId'].includes(key))) throw new BridgeError('操作参数无效。');
        return this.action(id, 'command', { command: 'usage', requestId: body.requestId }, expectedInstanceId);
      }
      if (!['messages', 'stop', 'disconnect', 'connect', 'renew', 'acknowledge', 'command', 'close-panel', 'select-project'].includes(action) ||
          (action === 'renew' && id !== 'pal-cli-lab') || (action === 'acknowledge' && !direct)) throw new BridgeError('不支持此操作。');
      const path = this.profilePath(id, action);
      if (direct) {
        if (!(claude ? ['messages', 'stop', 'acknowledge', 'command', 'close-panel', 'select-project'] : ['messages', 'stop', 'acknowledge']).includes(action) || profile.control?.mode !== 'direct') throw new BridgeError('所选对话不支持此直接操作。');
        const allowed = action === 'messages' ? ['text', 'requestId'] : action === 'command' ? ['command', 'requestId'] : action === 'close-panel' ? ['requestId', 'panelRequestId'] : action === 'select-project' ? ['requestId', 'projectId'] : ['requestId'];
        if (Object.keys(body).some((key) => !allowed.includes(key)) || typeof body.requestId !== 'string' || !body.requestId) throw new BridgeError('操作参数无效。');
        if (action === 'messages') {
          const invalid = claude ? validatePalText(body.text) : validateCodexText(body.text);
          if (invalid) throw new BridgeError(invalid);
          if (claude && body.text.trimStart().startsWith('/')) throw new BridgeError('当前支持 /usage 查看额度；切换项目请使用“选择 Claude 项目”。其他终端命令尚未开放。');
          if (profile.control.state !== 'ready' || profile.executionStatus !== 'idle') throw new BridgeError('当前对话尚未空闲，请等待或中断后再发送。');
        }
        if (action === 'stop' && (profile.control.state !== 'ready' || profile.executionStatus !== 'busy')) throw new BridgeError('只有已确认正在工作的目标对话才能请求中断。');
        if (action === 'command' && (body.command !== 'usage' || profile.control.state !== 'ready' || profile.executionStatus !== 'idle')) throw new BridgeError('仅空闲的当前 Claude 支持查看 /usage 额度。');
        if (action === 'close-panel' && (typeof body.panelRequestId !== 'string' || body.panelRequestId !== profile.control.panel?.requestId || profile.control.panel.command !== 'usage' || profile.control.panel.state !== 'open')) throw new BridgeError('额度面板身份或状态已变化，请重新同步。');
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
        body = action === 'messages' ? { text: body.text, requestId: body.requestId } : action === 'command' ? { command: 'usage', requestId: body.requestId } :
          action === 'close-panel' ? { requestId: body.requestId, panelRequestId: body.panelRequestId } : action === 'select-project' ? { requestId: body.requestId, projectId: body.projectId } : { requestId: body.requestId };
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
          if ((this.profileRevisions.get(id) || 0) === revision) this.updateProfile(id, result);
          if (direct && action === 'acknowledge') this.codexUnknownRequests.delete(id);
          if (action === 'select-project') this.claudeProjectCatalogs.delete(id);
          return result;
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
            if (type === 'state') this.updateProfile(id, data);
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

  globalThis.AImixBridge = Object.freeze({ BridgeClient, BridgeError, validatePalText, validateCodexText, isCodexDesktopProfile, isClaudeConsoleProfile, claudeUsagePanel });
})();
