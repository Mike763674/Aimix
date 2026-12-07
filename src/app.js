'use strict';

// The HTTP lab reads fixture output and explicitly bound Pal/Codex transcripts.
// Fixtures are not AI models. Explicitly bound Pal and selected desktop Codex
// sessions operate through their original processes. Claude controls require an
// explicit server binding; no profile name alone enables a real connection.
(() => {
  if (location.protocol === 'file:') return;

  const $ = (id) => document.getElementById(id);
  const make = (tag, className, text) => {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (text !== undefined) element.textContent = text;
    return element;
  };
  const sessions = new Map();
  // Dialogs that act on one entry are dismissed when the selection moves on.
  const dialogs = globalThis.AImixDialogLifecycle.create();
  let profiles = [];
  let current = null;
  let bridge = null;
  let stream = null;
  let liveBatch = null;
  let retryTimer = null;
  let generation = 0;
  let syncAttempt = 0;
  let syncController = null;
  let readingRecovery = null;
  let retryDelay = 1000;
  let toastTimer = null;
  let largeFont = false;
  let booting = false;
  let bootstrapTask = null;
  let bootstrapController = null;
  let bootstrapVersion = 0;
  let bootstrapRetryTimer = null;
  let bootstrapRetryDelay = 1000;
  let controlConfirmProfile = null;
  let selectedCodexProfileId = null;
  let codexCatalog = null;
  let codexOlder = null;
  let codexCatalogVersion = 0;
  let codexDialogBusy = false;
  let codexOpening = null;
  let codexWorkspaceRetryId = null;
  let codexDirectoryRead = null;
  let codexCreateUnknown = false;
  let sidebarRefreshing = false;
  let sidebarSignature = '';
  let sidebarRefreshError = '';
  let gatewayExitState = 'idle';
  let shellHintApplied = false;
  let windowRevision = 0;
  const sessionMemory = globalThis.AImixSessionMemory?.createMemory({
    origin: location.origin || location.protocol + '//' + location.hostname + (location.port ? ':' + location.port : ''),
    storage: () => globalThis.localStorage
  }) || null;
  const connectionHealth = globalThis.AImixConnectionHealth?.mount(document, window) || null;
  const PAGE_LIMIT = 200, CACHE_ROWS = 600, CACHE_EVENTS = 800, CACHE_BYTES = 8 * 1024 * 1024, CATCHUP_PAGES = 4;
  const PREVIOUS_HISTORY_BYTES = 2 * 1024 * 1024;
  let previousHistoryId = null;
  const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
  let checkpointFrame = null;
  let pageSuspended = false;
  // Task transfer (handing a conversation's task to another AI) lives in src/app-transfer.js; these accessors are all it shares.
  const transferFeature = globalThis.AImixAppTransfer.create({
    get $() { return $; },
    get activeClaudeAccount() { return activeClaudeAccount; },
    get bridge() { return bridge; },
    get claudeAccount() { return claudeAccount; },
    get claudeConsoleSource() { return claudeConsoleSource; },
    get codexDesktop() { return codexDesktop; },
    get current() { return current; },
    get foreground() { return foreground; },
    get gatewayExitState() { return gatewayExitState; },
    get generation() { return generation; },
    get handleDeviceAuth() { return handleDeviceAuth; },
    get hideClaudeDialog() { return hideClaudeDialog; },
    get installProfiles() { return installProfiles; },
    get make() { return make; },
    get networkDisconnected() { return networkDisconnected; },
    get notify() { return notify; },
    get profileFor() { return profileFor; },
    get refreshCodexDirectory() { return refreshCodexDirectory; },
    get selectProfile() { return selectProfile; },
    get showClaudeDialog() { return showClaudeDialog; },
    get transferDraft() { return transferDraft; }, set transferDraft(value) { transferDraft = value; },
    get transferJob() { return transferJob; }, set transferJob(value) { transferJob = value; },
    get transferPosting() { return transferPosting; }, set transferPosting(value) { transferPosting = value; },
    get transferTimer() { return transferTimer; }, set transferTimer(value) { transferTimer = value; },
    get UUID() { return UUID; }
  });
  function transferSourceAvailable(...args) { return transferFeature.transferSourceAvailable(...args); }
  function restoreTransfer(...args) { return transferFeature.restoreTransfer(...args); }
  function renderTransferEntry(...args) { return transferFeature.renderTransferEntry(...args); }
  function observeTransferActivity(...args) { return transferFeature.observeTransferActivity(...args); }
  function renderTransferForm(...args) { return transferFeature.renderTransferForm(...args); }
  function openTransfer(...args) { return transferFeature.openTransfer(...args); }
  function previewTransfer(...args) { return transferFeature.previewTransfer(...args); }
  function submitTransfer(...args) { return transferFeature.submitTransfer(...args); }
  function acknowledgeTransfer(...args) { return transferFeature.acknowledgeTransfer(...args); }
  function refreshTransfer(...args) { return transferFeature.refreshTransfer(...args); }
  function openTransferProgress(...args) { return transferFeature.openTransferProgress(...args); }
  function openTransferTarget(...args) { return transferFeature.openTransferTarget(...args); }
  function copyTransferMessage(...args) { return transferFeature.copyTransferMessage(...args); }
  let transferJob = null, transferDraft = null, transferPosting = false, transferTimer = null;
  let resumeVersion = 0;
  let resumePending = null;
  let lastSyncStartedAt = -Infinity;
  let lastNetworkResumeAt = -Infinity;
  let networkDisconnected = globalThis.navigator?.onLine === false;
  let recoveryPreview = null;
  largeFont = sessionMemory?.preferences().largeFont === true;

  function scopeFor(profile) {
    if (!profile || typeof profile.id !== 'string') return null;
    const embedded = profile.id.startsWith('codex-') && UUID.test(profile.id.slice(6)) ? profile.id.slice(6).toLowerCase() : null;
    const identity = typeof profile.conversationId === 'string' && UUID.test(profile.conversationId) ? profile.conversationId.toLowerCase() : embedded;
    if ((embedded && identity !== embedded) || (profile.kind === 'real' && !identity)) return null;
    return { profileId: profile.id, conversationId: identity || null };
  }
  const scopeKey = scope => scope ? scope.profileId + ':' + (scope.conversationId || '') : '';
  const foreground = () => !pageSuspended && document.visibilityState !== 'hidden';
  function storageNotice() {
    const node = $('draft-storage-status');
    if (!node || !sessionMemory) return;
    const state = sessionMemory.status();
    node.hidden = state.persistent && !state.errorCode;
    node.textContent = node.hidden ? '' : '草稿暂存在本页；设备存储不可用或已满，退出前请保留未发送内容。';
  }
  function saveDraft(session) {
    if (!sessionMemory || !session?.memoryScope || session.draft === session.lastSavedDraft) return;
    if (sessionMemory.write(session.memoryScope, { draft: session.draft })) session.lastSavedDraft = session.draft;
    storageNotice();
  }
  function checkpointCurrent({ flush = false, input = false } = {}) {
    const session = sessions.get(current);
    if (session) {
      if (input) session.draft = $('prompt').value;
      saveDraft(session);
      const reading = session.restoreReadingPending ? null : $('conversation').aimixScroll?.captureReading?.();
      if (reading) session.savedReading = reading;
      if (sessionMemory && session.memoryScope) {
        const patch = { filter: ['all', 'messages', 'activities'].includes($('conversation').dataset.filter) ? $('conversation').dataset.filter : 'all' };
        if (session.codexHistorySource?.startsWith('desktop')) patch.reading = null;
        else if (session.savedReading) patch.reading = session.savedReading;
        sessionMemory.write(session.memoryScope, patch);
      }
    }
    if (flush) { for (const cached of sessions.values()) saveDraft(cached); sessionMemory?.flush(); storageNotice(); }
  }
  function scheduleCheckpoint() {
    if (checkpointFrame !== null) return;
    if (typeof window.requestAnimationFrame !== 'function') { checkpointCurrent(); return; }
    checkpointFrame = window.requestAnimationFrame(() => { checkpointFrame = null; checkpointCurrent(); });
  }
  function releaseHistory(session) {
    if (previousHistoryId === session.profileId) previousHistoryId = null;
    session.events.clear(); resetTimeline(session); session.activities.clear(); session.activityOpen.clear();
    session.cursor = 0; session.windowPage = null; session.historyReady = false; session.restoreReadingPending = session.savedReading; session.cachedView = null;
  }
  function codexHistorySource(profile) {
    if (profile?.source !== 'codex-desktop-ipc' && typeof profile?.historyOnly !== 'boolean') return null;
    if (profile.historyOnly !== true && profile.control?.errorCode !== 'CODEX_HISTORY_READ_ONLY') return 'journal';
    return /^[0-9a-f]{32}$/.test(profile.historyRevision || '') ? 'desktop:' + profile.historyRevision : 'desktop';
  }
  function resyncCodexHistorySource(session, profile) {
    const source = codexHistorySource(profile);
    if (!session?.codexHistorySource || !source || source === session.codexHistorySource || (source === 'desktop' && session.codexHistorySource.startsWith('desktop:'))) return false;
    const id = session.profileId, active = current === id;
    if (active) {
      session.draft = $('prompt').value; saveDraft(session);
      closeConnection(); discardRecoveryPreview(true);
      $('conversation').replaceChildren();
      session.controlConnectionUnknown = true; session.transport = 'connecting';
    }
    session.codexHistorySource = source;
    session.savedReading = null; session.pageRequest++; session.pageLoading = false;
    releaseHistory(session);
    if (session.memoryScope) sessionMemory?.write(session.memoryScope, { reading: null });
    if (active) void syncAndStream(id, ++generation, true);
    return true;
  }
  function retainPreviousHistory(session, nextId) {
    const previous = sessions.get(previousHistoryId);
    if (previous && previous !== session && previous.profileId !== nextId) releaseHistory(previous);
    previousHistoryId = null;
    const saved = session.savedReading;
    if (!session.historyReady || session.instanceId !== bridge.instanceId || !Number.isFinite(session.cacheBytes) || session.cacheBytes > PREVIOUS_HISTORY_BYTES ||
        saved?.followLatest === false && saved.rowKey && !session.timelineRows.has(saved.rowKey)) { releaseHistory(session); return; }
    session.cachedView = { followLatest: saved?.followLatest ?? nearConversationBottom(), startKey: session.visibleKeys[0] || null, scrollTop: $('conversation').scrollTop };
    session.restoreReadingPending = saved;
    // Retain bounded data and reading coordinates, never detached DOM trees.
    session.renderedRows.clear(); session.activities.clear(); session.loadMore = null; session.loadNewer = null; session.emptyNode = null;
    previousHistoryId = session.profileId;
  }
  function createSession(profile, instanceId) {
    const memoryScope = scopeFor(profile), saved = memoryScope ? sessionMemory?.read(memoryScope) : null;
    const draft = saved?.draft || '';
    const source = codexHistorySource(profile), reading = source?.startsWith('desktop') ? null : saved?.reading || null;
    return { profileId: profile.id, instanceId, memoryScope, conversationId: memoryScope?.conversationId || null,
      events: new Map(), timelineRows: new Map(), timelineOrder: [], renderedRows: new Map(), visibleKeys: [],
      windowPinned: false, windowStartKey: null, windowFilter: saved?.filter || 'all', loadMore: null, loadNewer: null, emptyNode: null,
      activities: new Map(), activityOpen: new Map(), cursor: 0, windowPage: null, historyReady: false, pageLoading: false, pageRequest: 0,
      liveWindowExact: false, latestPage: null, readingWindowKeys: null, livePinned: false, liveWindowIncomplete: false,
      codexHistorySource: source, savedReading: reading, restoreReadingPending: reading,
      status: profile.status, executionStatus: profile.executionStatus || 'unknown', draft, lastSavedDraft: draft,
      pending: null, inFlightRequest: null, sendVersion: 0, actionVersion: 0, palVersion: 0, control: { ...profile.control }, capabilities: { ...profile.capabilities },
      controlToken: null, leaseTimer: null, palRequest: null, controlNotice: '', controlConnectionUnknown: false,
      sending: false, actionBusy: false, stateRevision: 0, transport: 'connecting', syncing: false, error: '', restartNotice: '',
      needsSourceSync: claudeConsoleSource(profile) && !claudeDirect(profile) };
  }
  const originalWindowNodes = Array.from($('window-preview').childNodes || $('window-preview').children || []);
  const windowButton = Array.from(document.querySelectorAll('[data-view]')).find((button) => button.dataset.view === 'window');
  const originalWindowButtonNodes = Array.from(windowButton?.childNodes || windowButton?.children || []);
  let screenIdentity = '';
  let screenNodes = null;
  let screenVersion = 0;
  let screenController = null;
  let screenPending = false;
  let claudeUsageTarget = null;
  let claudeUsageBusy = false;
  // The panel request that set claudeUsageBusy; only it releases the flag.
  let claudeUsageOwner = null;
  let claudeUsageVersion = 0;
  let claudeContextTarget = null;
  // The Claude usage and context panels lives in src/app-claude-panels.js; these accessors are all it shares.
  const claudePanelsFeature = globalThis.AImixAppClaudePanels.create({
    get dialogs() { return dialogs; },
    get $() { return $; },
    get applyProfileState() { return applyProfileState; },
    get bridge() { return bridge; },
    get claudeContextTarget() { return claudeContextTarget; }, set claudeContextTarget(value) { claudeContextTarget = value; },
    get claudeDirect() { return claudeDirect; },
    get claudeUsageBusy() { return claudeUsageBusy; }, set claudeUsageBusy(value) { claudeUsageBusy = value; },
    get claudeUsageOwner() { return claudeUsageOwner; }, set claudeUsageOwner(value) { claudeUsageOwner = value; },
    get claudeUsageTarget() { return claudeUsageTarget; }, set claudeUsageTarget(value) { claudeUsageTarget = value; },
    get claudeUsageVersion() { return claudeUsageVersion; }, set claudeUsageVersion(value) { claudeUsageVersion = value; },
    get closeConnection() { return closeConnection; },
    get codexRecoveryId() { return codexRecoveryId; },
    get compactFailedMessage() { return compactFailedMessage; },
    get current() { return current; },
    get dismissClaudeUsage() { return dismissClaudeUsage; },
    get gatewayExitState() { return gatewayExitState; },
    get generation() { return generation; }, set generation(value) { generation = value; },
    get handleDeviceAuth() { return handleDeviceAuth; },
    get hideClaudeDialog() { return hideClaudeDialog; },
    get make() { return make; },
    get performClaudePanelAction() { return performClaudePanelAction; },
    get profileFor() { return profileFor; },
    get renderControls() { return renderControls; },
    get saveDraft() { return saveDraft; },
    get sessions() { return sessions; },
    get setSourceStatus() { return setSourceStatus; },
    get setStatus() { return setStatus; },
    get showClaudeDialog() { return showClaudeDialog; },
    get syncAndStream() { return syncAndStream; },
    get usagePanel() { return usagePanel; }
  });
  function renderClaudeUsage(...args) { return claudePanelsFeature.renderClaudeUsage(...args); }
  function renderClaudeContext(...args) { return claudePanelsFeature.renderClaudeContext(...args); }
  function refreshClaudeContext(...args) { return claudePanelsFeature.refreshClaudeContext(...args); }
  function openClaudeContext(...args) { return claudePanelsFeature.openClaudeContext(...args); }
  function closeClaudeContext(...args) { return claudePanelsFeature.closeClaudeContext(...args); }
  function compactClaudeContext(...args) { return claudePanelsFeature.compactClaudeContext(...args); }
  function refreshClaudeUsage(...args) { return claudePanelsFeature.refreshClaudeUsage(...args); }
  function openClaudeUsage(...args) { return claudePanelsFeature.openClaudeUsage(...args); }
  function closeClaudeUsage(...args) { return claudePanelsFeature.closeClaudeUsage(...args); }
  const compactFailedMessage = '压缩未完成，可查看原 Claude 提示，当前会话仍可继续。';
  let claudeProjectsTarget = null;
  let claudeProjectsCatalog = null;
  let claudeProjectsBusy = false;
  let claudeProjectsVersion = 0;
  let claudeProjectsController = null;
  let claudeStartTarget = null;
  // The application switches and the Claude start/resume dialogs lives in src/app-applications.js; these accessors are all it shares.
  const applicationsFeature = globalThis.AImixAppApplications.create({
    get $() { return $; },
    get activeClaudeAccount() { return activeClaudeAccount; },
    get applicationBusy() { return applicationBusy; }, set applicationBusy(value) { applicationBusy = value; },
    get applicationRefreshMissed() { return applicationRefreshMissed; }, set applicationRefreshMissed(value) { applicationRefreshMissed = value; },
    get applicationSnapshot() { return applicationSnapshot; }, set applicationSnapshot(value) { applicationSnapshot = value; },
    get applicationTimer() { return applicationTimer; }, set applicationTimer(value) { applicationTimer = value; },
    get bridge() { return bridge; },
    get claudeAccount() { return claudeAccount; },
    get claudeAccounts() { return claudeAccounts; },
    get claudeConsoleSource() { return claudeConsoleSource; },
    get claudeResumeBusy() { return claudeResumeBusy; }, set claudeResumeBusy(value) { claudeResumeBusy = value; },
    get claudeResumeQueued() { return claudeResumeQueued; }, set claudeResumeQueued(value) { claudeResumeQueued = value; },
    get claudeResumeTarget() { return claudeResumeTarget; }, set claudeResumeTarget(value) { claudeResumeTarget = value; },
    get claudeResumeVersion() { return claudeResumeVersion; }, set claudeResumeVersion(value) { claudeResumeVersion = value; },
    get claudeStartTarget() { return claudeStartTarget; }, set claudeStartTarget(value) { claudeStartTarget = value; },
    get codexCatalog() { return codexCatalog; },
    get current() { return current; },
    get foreground() { return foreground; },
    get gatewayExitState() { return gatewayExitState; },
    get handleDeviceAuth() { return handleDeviceAuth; },
    get hideClaudeDialog() { return hideClaudeDialog; },
    get installProfiles() { return installProfiles; },
    get localTime() { return localTime; },
    get make() { return make; },
    get networkDisconnected() { return networkDisconnected; },
    get notify() { return notify; },
    get preferredProfile() { return preferredProfile; },
    get productionMode() { return productionMode; },
    get profileFor() { return profileFor; },
    get profiles() { return profiles; },
    get renderControls() { return renderControls; },
    get renderWorkspaceSidebar() { return renderWorkspaceSidebar; },
    get resumeRecoveredClaudeSource() { return resumeRecoveredClaudeSource; },
    get runningClaudeWindow() { return runningClaudeWindow; },
    get selectProfile() { return selectProfile; },
    get sessions() { return sessions; },
    get showClaudeDialog() { return showClaudeDialog; }
  });
  function presetNotice(...args) { return applicationsFeature.presetNotice(...args); }
  function applicationEntry(...args) { return applicationsFeature.applicationEntry(...args); }
  function codexStopped(...args) { return applicationsFeature.codexStopped(...args); }
  function adoptNewClaudeWindow(...args) { return applicationsFeature.adoptNewClaudeWindow(...args); }
  function applicationAffects(...args) { return applicationsFeature.applicationAffects(...args); }
  function renderApplications(...args) { return applicationsFeature.renderApplications(...args); }
  function refreshApplications(...args) { return applicationsFeature.refreshApplications(...args); }
  function closeClaudeStart(...args) { return applicationsFeature.closeClaudeStart(...args); }
  function renderClaudeStart(...args) { return applicationsFeature.renderClaudeStart(...args); }
  function startClaudeProject(...args) { return applicationsFeature.startClaudeProject(...args); }
  function claudeResumeAvailable(...args) { return applicationsFeature.claudeResumeAvailable(...args); }
  function openClaudeResume(...args) { return applicationsFeature.openClaudeResume(...args); }
  function closeClaudeResume(...args) { return applicationsFeature.closeClaudeResume(...args); }
  function refreshClaudeResume(...args) { return applicationsFeature.refreshClaudeResume(...args); }
  function continueClaudeResume(...args) { return applicationsFeature.continueClaudeResume(...args); }
  function applicationAction(...args) { return applicationsFeature.applicationAction(...args); }
  let claudeWindowCloseTarget = null;
  let claudeResumeTarget = null, claudeResumeBusy = false, claudeResumeVersion = 0, claudeResumeQueued = null;
  let claudeWindowCloseBusy = false;

  const dedicatedClaudeAccounts = Object.freeze({ 'claude-xx': 'XX 专线', 'claude-line02': '专线 02' });
  const claudeAccounts = Object.freeze({ 'pal-cli-lab': 'Pal', ...dedicatedClaudeAccounts });
  function activeClaudeAccount(id) { return Object.hasOwn(claudeAccounts, id) && !bridge?.isRetiredProfile?.(id); }
  function visibleClaudeAccounts() {
    return Object.entries(claudeAccounts).filter(([id]) => activeClaudeAccount(id) && (id === 'pal-cli-lab' || profiles.some(profile => claudeAccount(profile) === id)));
  }
  function productionMode() { return bridge?.productionWorkspace?.enabled === true; }
  function claudeAccount(profile) {
    if (bridge?.isRetiredProfile?.(profile?.id) || bridge?.isRetiredProfile?.(profile?.accountProfileId)) return null;
    if (globalThis.AImixBridge.claudeAccountProfileId) return globalThis.AImixBridge.claudeAccountProfileId(profile);
    return Object.hasOwn(claudeAccounts, profile?.id) ? profile.id : null;
  }
  // Structural recognition is used only to retain status for an unavailable
  // source. Reads and writes still require the full live capability checks.
  function claudeConsoleSource(profile) {
    return Boolean(claudeAccount(profile) && profile.kind === 'real' && profile.provider === 'claude' &&
      profile.source === 'explicit-local-transcript' && profile.control?.kind === 'claude-console' && profile.control.mode === 'direct');
  }
  // Mirrors the bridge's automatically retried read-only checks. Any other code
  // keeps the window shown as a failed verification that needs a person.
  const claudeRetriedCodes = ['PAL_IDENTIFY_TIMEOUT', 'PAL_IDENTIFY_START_FAILED', 'PAL_IDENTIFY_PIPE_FAILED',
    'PAL_RECOVERY_HELPER_TIMEOUT', 'PAL_RECOVERY_HELPER_START_FAILED', 'PAL_RECOVERY_HELPER_PIPE_FAILED',
    'PAL_REGISTRY_MISSING', 'PAL_REGISTRY_INVALID', 'PAL_REGISTRY_UNAVAILABLE'];
  function claudeConnectionRetrying(profile) {
    const recovery = profile?.connectionRecovery;
    return claudeConsoleSource(profile) && profile.window?.running !== false && recovery?.state === 'retrying' &&
      claudeRetriedCodes.includes(recovery.code) &&
      Number.isSafeInteger(recovery.retryAt) && recovery.retryAt >= 0 && Number.isSafeInteger(recovery.attempts) && recovery.attempts >= 0;
  }
  function productionSlot(profile) { return productionMode() && (claudeAccount(profile) || profile?.id === 'codex-workspace' || codexDesktop(profile) || claudeDesktopListed(profile)); }
  function toolName(profile) { return claudeDesktopListed(profile) ? '客户端' : (claudeAccounts[claudeAccount(profile)] || 'Codex'); }
  function selectableProfile(profile) { return readable(profile) || productionSlot(profile); }
  function toolStatus(profile) {
    if (codexDesktop(profile)) return profile.label;
    if (claudeDesktopListed(profile)) {
      if (profile.window?.running === false) return '会话已结束';
      if (!claudeDesktop(profile)) return profile.connectionRecovery?.state === 'retrying' ? '正在重新核对' : '正在读取记录';
      return (profile.executionStatus === 'busy' ? '正在工作' : profile.executionStatus === 'waiting' ? '等待处理' : '空闲') + ' · 只读';
    }
    if (profile.window?.running === false) return '窗口已关闭';
    if (claudeConnectionRetrying(profile)) return '正在重新核对连接';
    if (!readable(profile)) return profile.window?.running === true ? '连接需要核对' : (Object.hasOwn(dedicatedClaudeAccounts, claudeAccount(profile)) ? '未启动' : '未启动 · 选择项目后启动');
    if (profile.control?.state === 'unknown') return '上次操作待核对';
    if (profile.control?.state === 'error' || profile.control?.available !== true) return '连接需要核对';
    return profile.executionStatus === 'busy' ? '正在工作' : '原会话 · 可操作';
  }
  function claudeProjectName(profile) {
    return profile?.projectName || profile?.projectPath?.split(/[\\/]/).filter(Boolean).at(-1) || profile?.label || '当前项目';
  }
  function runningClaudeWindow(profile) {
    return Boolean(claudeAccount(profile) && (profile.window?.running === true || (!profile.window && readOnlyReal(profile))));
  }
  function recentCodexConversations() {
    if (codexCatalog?.instanceId !== bridge?.instanceId || !codexCatalog.available) return [];
    return [...codexCatalog.conversations].sort((a, b) => (Number.isFinite(b.updatedAt) ? b.updatedAt : 0) - (Number.isFinite(a.updatedAt) ? a.updatedAt : 0)).slice(0, 3);
  }
  function renderWorkspaceSidebar() {
    if (!productionMode()) return;
    const list = document.querySelector('.profiles'), recents = recentCodexConversations();
    const signature = JSON.stringify([current, gatewayExitState, codexDialogBusy, codexOpening?.threadId, codexWorkspaceRetryId, sidebarRefreshing, sidebarRefreshError, recents, codexStopped(), codexCatalog?.available, codexCatalog?.historyOnly, codexCatalog?.unavailableReason, applicationBusy, claudeWindowCloseBusy, bridge?.claudeDesktop,
      (applicationSnapshot?.instanceId === bridge?.instanceId ? applicationSnapshot?.applications || [] : []).map(entry => [entry.id, entry.state, entry.canStart]),
      profiles.map(profile => [profile.id, profile.label, profile.sessionName, profile.projectName, profile.projectPath, profile.windowId, profile.window?.running, profile.status, profile.executionStatus, profile.control?.state, profile.control?.available, claudeConnectionRetrying(profile), profile.desktop?.running, profile.transfer])]);
    if (signature === sidebarSignature) return;
    sidebarSignature = signature;
    const activeKey = document.activeElement?.dataset?.sidebarKey;
    const nodes = [];
    function header(group, title, note, target) {
      const node = make(target ? 'button' : 'div', 'profile workspace-group-heading');
      if (target) { node.type = 'button'; node.dataset.profile = target; node.addEventListener('click', () => selectProfile(target)); node.disabled = gatewayExitState !== 'idle'; }
      node.dataset.sidebarKey = 'group-' + group;
      const mark = make('span', 'profile-mark ' + (group === 'codex' ? 'codex-mark' : 'claude-mark'), group === 'codex' ? '⌘' : '✳');
      mark.setAttribute('aria-hidden', 'true');
      const copy = make('span', 'profile-copy'); copy.append(make('strong', '', title), make('span', '', note)); node.append(mark, copy); return node;
    }
    function row(id, title, detail, active, click, disabled = false) {
      const node = make('button', 'sidebar-conversation' + (active ? ' selected' : ''));
      node.type = 'button'; node.dataset.sidebarKey = id; node.dataset.profile = id;
      node.disabled = disabled || gatewayExitState !== 'idle'; node.setAttribute('aria-pressed', String(active));
      const origin = profileFor(id)?.transfer;
      const heading = make('strong', '', title);
      if (origin?.from) { const mark = make('span', 'transfer-origin', '转交'); mark.title = '转交自 ' + origin.from; heading.append(mark); }
      node.append(heading, make('span', '', detail + (origin?.from ? ' · 来自 ' + origin.from : ''))); node.addEventListener('click', click); return node;
    }
    const codexGroup = make('section', 'workspace-group'); codexGroup.dataset.account = 'codex'; codexGroup.setAttribute('aria-label', 'Codex 最近对话');
    const codexTarget = profiles.find(profile => profile.id === selectedCodexProfileId) || profiles.find(profile => profile.id === 'codex-workspace');
    codexGroup.append(header('codex', 'Codex', '最近三个对话', codexTarget?.id));
    const codexList = make('div', 'workspace-group-items');
    for (const item of recents) {
      const status = ({ busy: '正在工作', running: '正在工作', idle: '空闲', completed: '已完成', active: '会话已打开', notLoaded: '最近对话' })[item.status] || '最近对话';
      const opening = codexOpening?.threadId === item.id;
      const button = row('codex-' + item.id, item.title || '未命名对话', opening ? '正在打开…' : [item.workspaceLabel, item.id === codexWorkspaceRetryId ? '工作目录待核对 · 点按重试' : status, item.protected || codexCatalog.historyOnly ? '只读' : ''].filter(Boolean).join(' · '),
        codexOpening ? opening : current === 'codex-' + item.id, () => chooseCodexConversation(item.id, { known: true, protectedTarget: item.protected }), codexDialogBusy);
      button.dataset.threadId = item.id; button.title = item.title || '未命名对话'; codexList.append(button);
    }
    if (!recents.length) codexList.append(make('p', 'sidebar-empty', codexDialogBusy ? '正在读取最近对话…' : codexCatalog?.available ? '暂无最近对话' :
      codexStopped() ? 'Codex 未运行，可在应用开关中启动' : codexCatalog?.unavailableReason || '暂未读取到对话，可刷新列表'));
    const actions = $('codex-directory-actions');
    codexGroup.append(codexList); if (actions) { actions.hidden = false; codexGroup.append(actions); }
    nodes.push(codexGroup);
    for (const [account, name] of visibleClaudeAccounts()) {
      const windows = profiles.filter(profile => claudeAccount(profile) === account && runningClaudeWindow(profile));
      const group = make('section', 'workspace-group'); group.dataset.account = account;
      group.setAttribute('aria-label', 'Claude ' + name + ' 项目窗口');
      group.append(header(account, name, windows.length ? windows.length + ' 个项目窗口' : '暂无运行窗口', windows.length ? null : account));
      const items = make('div', 'workspace-group-items');
      for (const profile of windows) {
        const shortId = (profile.windowId || profile.window?.id || profile.conversationId || '').slice(-6);
        const button = row(profile.id, claudeProjectName(profile), [toolStatus(profile), shortId ? '窗口 ' + shortId : ''].filter(Boolean).join(' · '), current === profile.id, () => selectProfile(profile.id));
        button.title = [profile.projectPath, shortId ? '窗口 ' + shortId : ''].filter(Boolean).join('\n');
        // Same confirmation as the conversation tool; it names this window and
        // never switches the reader before the close is confirmed.
        const close = make('button', 'sidebar-window-close', '×');
        close.type = 'button'; close.dataset.sidebarKey = 'close-' + profile.id; close.dataset.closeWindow = profile.id;
        close.disabled = !bridge || gatewayExitState !== 'idle' || claudeWindowCloseBusy || applicationBusy || !claudeConsoleSource(profile);
        close.setAttribute('aria-label', '关闭窗口 ' + claudeProjectName(profile) + (shortId ? ' ' + shortId : ''));
        close.addEventListener('click', () => openClaudeWindowClose(profile.id));
        const line = make('div', 'sidebar-window'); line.append(button, close); items.append(line);
      }
      if (!windows.length) items.append(make('p', 'sidebar-empty', '在电脑打开原 CLI 后会显示在这里'));
      group.append(items);
      // The dialog loads this account's project choices from its registered launcher.
      const entry = applicationEntry(account);
      if (entry) {
        const actions = make('div', 'workspace-group-actions');
        const start = make('button', '', windows.length ? '新建会话' : Object.hasOwn(dedicatedClaudeAccounts, account) ? '启动会话' : '启动并选择项目');
        start.type = 'button'; start.dataset.sidebarKey = 'new-session-' + account; start.dataset.newSession = account;
        start.disabled = !entry.canStart || applicationBusy || gatewayExitState !== 'idle';
        start.setAttribute('aria-label', (windows.length ? '新建 ' : '启动 ') + name + ' 会话');
        start.addEventListener('click', () => { void applicationAction(account, 'start'); });
        actions.append(start); group.append(actions);
      }
      nodes.push(group);
    }
    list.replaceChildren(...nodes);
    if (activeKey) for (const node of list.querySelectorAll?.('[data-sidebar-key]') || []) if (node.dataset.sidebarKey === activeKey) { node.focus?.({ preventScroll: true }); break; }
    const refresh = $('workspace-list-refresh'); if (refresh) { refresh.hidden = false; refresh.disabled = sidebarRefreshing || gatewayExitState !== 'idle'; }
    const status = $('workspace-list-status'); if (status) { status.hidden = !sidebarRefreshError; status.textContent = sidebarRefreshError; }
  }

  const retrySend = make('button', '', '重试上条发送（同一请求）');
  retrySend.type = 'button';
  retrySend.id = 'retry-send';
  retrySend.hidden = true;
  $('task-state').before(retrySend);
  const existingCodexAcknowledge = $('codex-acknowledge');
  const acknowledgeCodex = existingCodexAcknowledge || make('button', '', '我已核对记录，继续操作');
  acknowledgeCodex.type = 'button';
  acknowledgeCodex.id = 'codex-acknowledge';
  acknowledgeCodex.hidden = true;
  if (!existingCodexAcknowledge) $('task-state').before(acknowledgeCodex);
  const notice = make('div', 'lab-notice');
  notice.id = 'connection-notice';
  notice.setAttribute('role', 'status');
  notice.hidden = true;
  $('composer').before(notice);

  function notify(text) {
    $('toast').textContent = text;
    $('toast').hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { $('toast').hidden = true; }, 3500);
  }

  function renderGatewayInfo() {
    const gateway = bridge?.gateway;
    const connected = gateway?.authenticated === true && !bridge.deviceAuthRequired && gatewayExitState !== 'done';
    if ($('gateway-device')) $('gateway-device').hidden = !connected;
    document.querySelector('.topbar')?.classList.toggle('gateway-mode', connected);
    if (connected && $('gateway-device-label')) {
      const label = gateway.device.label.trim() || '当前设备';
      $('gateway-device-label').textContent = label;
      $('gateway-device-label').setAttribute('title', '已配对设备：' + label);
    }
    if ($('gateway-logout')) $('gateway-logout').disabled = !connected || gatewayExitState !== 'idle';
    if ($('gateway-exit-note')) $('gateway-exit-note').hidden = !connected;
    if ($('gateway-check')) $('gateway-check').hidden = gatewayExitState !== 'unknown';
    const text = {
      pending: '正在退出此设备。电脑上的 AI 任务会继续运行。',
      unknown: '无法确认退出结果，没有重试。当前页面已暂停操作，请刷新检查设备连接。',
      'auth-required': '设备授权已失效，正在转到配对页。操作不会自动重发。',
      done: '此设备已退出，正在返回配对页。'
    }[gatewayExitState] || '';
    if ($('gateway-auth-status')) { $('gateway-auth-status').textContent = text; $('gateway-auth-status').hidden = !text; }
  }

  function freezeGatewayPage(state) {
    clearQuestionDraft();
    discardRecoveryPreview(true);
    gatewayExitState = state;
    clearTimeout(transferTimer); transferTimer = null; transferDraft = null; hideClaudeDialog('transfer-dialog');
    codexCatalogVersion++; codexOlder = null; codexWorkspaceRetryId = null;
    codexDialogBusy = false;
    closeConnection();
    generation++;
    closeControlConfirm();
    closeClaudeStart();
    if (!claudeWindowCloseBusy) { claudeWindowCloseTarget = null; hideClaudeDialog('claude-window-close-dialog'); }
    clearScreen('设备连接已结束，旧快照已清除。');
    claudeUsageVersion++;
    claudeUsageBusy = false;
    closeClaudeContext();
    claudeProjectsVersion++;
    claudeProjectsController?.abort();
    claudeProjectsBusy = false;
    if ($('claude-usage-status')) $('claude-usage-status').textContent = '设备连接已结束。重新连接后核对原额度面板。';
    renderCodexDirectory();
    for (const session of sessions.values()) {
      session.palVersion++;
      session.sendVersion++;
      session.actionVersion++;
      session.controlConnectionUnknown = true;
    }
  }

  function handleDeviceAuth(error) {
    if (error?.code === 'CONVERSATION_CHANGED') {
      discardRecoveryPreview(true);
      checkpointCurrent({ input: true, flush: true });
      closeConnection();
      const available = installProfiles(bridge.profiles, bridge.instanceId);
      if (!current || !available.some(profile => profile.id === current)) selectProfile(preferredProfile(available));
      else void resumeConnection({ refreshDirectory: true });
      notify('原会话已经变化，旧草稿已保留；没有向新会话重发。');
      return true;
    }
    if (error?.code !== 'DEVICE_AUTH_REQUIRED') return false;
    freezeGatewayPage('auth-required');
    for (const session of sessions.values()) forgetControl(session);
    renderControls();
    return true;
  }

  function isActive(id, token) {
    return current === id && generation === token;
  }

  function closeConnection() {
    syncAttempt++;
    syncController?.abort(); syncController = null;
    discardLiveEvents();
    cancelReadingRecovery();
    if (stream) stream.close();
    stream = null;
    clearTimeout(retryTimer);
    retryTimer = null;
  }

  function cancelInitialization() {
    clearTimeout(bootstrapRetryTimer); bootstrapRetryTimer = null;
    bootstrapVersion++;
    bootstrapController?.abort(); bootstrapController = null;
    bootstrapTask = null; booting = false;
  }
  function cancelReadingRecovery(forgetIntent = false) {
    const previous = readingRecovery; readingRecovery = null; previous?.controller.abort();
    if (!forgetIntent || !bridge?.historyRecovery) return;
    const session = sessions.get(current);
    if (!session?.restoreReadingPending) return;
    session.restoreReadingPending = null;
    if (session.restartNotice === '当前状态已恢复，正在找回上次阅读位置。') session.restartNotice = '';
    checkpointCurrent({ flush: true });
  }
  function cancelCodexDirectoryRead() {
    const read = codexDirectoryRead;
    if (!read) return;
    codexDirectoryRead = null; read.controller.abort();
    if (codexCatalogVersion === read.version) { codexCatalogVersion++; if (read.blocking) codexDialogBusy = false; }
  }

  function profileFor(id) { return profiles.find((profile) => profile.id === id); }
  function conversationChanged(id, state) {
    const session = sessions.get(id), profile = profileFor(id);
    if (!session || profile?.kind !== 'real' || !Object.hasOwn(state, 'conversationId')) return false;
    const identity = typeof state.conversationId === 'string' && UUID.test(state.conversationId) ? state.conversationId.toLowerCase() : null;
    if (identity === session.conversationId) { session.identityRecovery = null; return false; }
    if (recoveryPreview?.profileId === id) discardRecoveryPreview(true);
    const now = Date.now(), repeated = session.identityRecovery?.identity === identity && now - session.identityRecovery.requestedAt < 1000;
    if (!repeated) session.identityRecovery = { identity, requestedAt: now };
    checkpointCurrent({ input: true, flush: true });
    session.controlConnectionUnknown = true; closeConnection();
    if (repeated) queueReconnect(id, generation);
    else void resumeConnection({ refreshDirectory: true });
    return true;
  }

  function writable(profile) {
    return profile && profile.kind === 'fixture' && ['lab-claude', 'lab-codex'].includes(profile.id);
  }

  function readOnlyReal(profile) {
    if (codexDesktop(profile)) return true;
    if (claudeDirect(profile)) return true;
    if (claudeDesktop(profile)) return true;
    return ['pal-cli-lab', 'codex-local'].includes(profile?.id) && profile.kind === 'real' && profile.protected !== true && profile.status === 'read-only' &&
      profile.capabilities?.read === true && (profile.capabilities?.write === false || (profile.id === 'pal-cli-lab' && profile.control?.available === true));
  }

  function claudeDirect(profile) { return globalThis.AImixBridge.isClaudeConsoleProfile?.(profile) === true; }
  // Claude desktop client Code sessions: a read-only view, never a control target.
  function claudeDesktop(profile) { return globalThis.AImixBridge.isClaudeDesktopProfile?.(profile) === true; }
  function claudeDesktopListed(profile) { return globalThis.AImixBridge.claudeDesktopSource?.(profile) === true; }

  function palAvailable(profile) {
    return claudeDirect(profile) || (profile?.id === 'pal-cli-lab' && readOnlyReal(profile) && profile.control?.available === true);
  }

  function codexDesktop(profile) {
    return globalThis.AImixBridge.isCodexDesktopProfile?.(profile) === true;
  }

  function codexDesktopStopped(profile) { return codexDesktop(profile) && profile.desktop?.running === false; }

  function codexWorkspacePending(profile) {
    return codexDesktop(profile) && profile.control?.errorCode === 'CODEX_WORKSPACE_UNVERIFIED';
  }

  function codexHistoryOnly(profile) {
    return codexDesktop(profile) && (profile.historyOnly === true || ['CODEX_COORDINATION_UNAVAILABLE', 'CODEX_HISTORY_READ_ONLY'].includes(profile.control?.errorCode));
  }

  function codexAvailable(profile) {
    return codexDesktop(profile) && profile.protected !== true && profile.control?.available === true && profile.control?.kind === 'codex-desktop' && profile.control?.mode === 'direct';
  }

  function controlAvailable(profile) { return palAvailable(profile) || codexAvailable(profile); }
  function directAvailable(profile) { return claudeDirect(profile) || codexAvailable(profile); }

  function controlConfirmed(profile) {
    return palAvailable(profile) && $('pal-input-ready')?.checked === true && $('pal-exclusive-ready')?.checked === true;
  }

  function screenAvailable(profile) {
    return (profile?.id === 'pal-cli-lab' || claudeDirect(profile)) && readOnlyReal(profile) && profile.capabilities?.screen === true;
  }

  // No terminal snapshot exists for these sources, so only the conversation view.
  function codexConversationOnly(profile) {
    return profile?.provider === 'codex' || profile?.id === 'codex-workspace' || /^codex-/.test(profile?.id || '') || claudeDesktopListed(profile);
  }

  function setReaderView(view) {
    $('conversation').hidden = view !== 'text';
    $('window-preview').hidden = view !== 'window';
    document.querySelectorAll('[data-view]').forEach(button => {
      button.classList.toggle('active', button.dataset.view === view);
      button.setAttribute('aria-pressed', String(button.dataset.view === view));
    });
  }

  function clearScreen(message = '') {
    screenVersion++;
    screenController?.abort();
    screenController = null;
    screenPending = false;
    if (screenNodes) {
      screenNodes.text.textContent = '';
      screenNodes.meta.textContent = '';
      screenNodes.status.textContent = message;
      screenNodes.cancel.hidden = true;
      screenNodes.read.textContent = '读取文字快照';
    }
  }

  function updateScreenPane() {
    const profile = profileFor(current);
    const session = sessions.get(current);
    const available = screenAvailable(profile);
    const identity = available ? [current, session.instanceId, session.conversationId || ''].join(':') : '';
    const conversationOnly = codexConversationOnly(profile);
    $('window-preview').dataset.profile = current || '';
    $('window-preview').dataset.screenIdentity = identity;
    if (windowButton) { windowButton.hidden = conversationOnly; windowButton.disabled = conversationOnly || gatewayExitState !== 'idle'; }
    if (conversationOnly) setReaderView('text');
    if (identity !== screenIdentity) {
      clearScreen();
      screenIdentity = identity;
      $('window-preview').classList.toggle('screen-mode', available);
      if (available) {
        if (!screenNodes) {
          const panel = make('div', 'screen-panel');
          const heading = make('h3', '', '终端文字快照');
          const note = make('p', 'screen-note', '读取当前绑定 Claude 终端的可见文字。这不是图片，也不是实时画面；仅在你点击时读取。');
          const actions = make('div', 'screen-actions');
          const read = make('button', '', '读取文字快照'); read.id = 'screen-read'; read.type = 'button';
          const cancel = make('button', '', '取消读取'); cancel.id = 'screen-cancel'; cancel.type = 'button'; cancel.hidden = true;
          const meta = make('p', 'screen-meta'); meta.id = 'screen-meta';
          const status = make('p', 'screen-status', '尚未读取快照。'); status.id = 'screen-status'; status.setAttribute('role', 'status');
          const text = make('pre', 'screen-text'); text.id = 'screen-text'; text.setAttribute('tabindex', '0'); text.setAttribute('aria-label', 'Claude 终端文字快照，非实时');
          actions.append(read, cancel); panel.append(heading, note, actions, meta, status, text);
          read.addEventListener('click', readScreen);
          cancel.addEventListener('click', () => { clearScreen('已取消本页读取，晚到的结果不会显示。'); updateScreenPane(); });
          screenNodes = { panel, read, cancel, meta, status, text };
        }
        $('window-preview').replaceChildren(screenNodes.panel);
        $('window-preview').setAttribute('aria-label', profile.label + ' 终端文字快照');
        if (windowButton) windowButton.textContent = '终端快照';
      } else {
        $('window-preview').replaceChildren(...originalWindowNodes);
        $('window-preview').setAttribute('aria-label', '未开放窗口捕捉');
        if (windowButton) {
          if (originalWindowButtonNodes.length) windowButton.replaceChildren(...originalWindowButtonNodes);
          else windowButton.textContent = '窗口示意';
        }
      }
    }
    if (available && screenNodes) {
      screenNodes.read.disabled = screenPending || gatewayExitState !== 'idle' || session.transport !== 'live' || session.syncing || session.instanceId !== bridge.instanceId;
      screenNodes.cancel.hidden = !screenPending;
    }
  }

  async function readScreen() {
    const id = current;
    const session = sessions.get(id);
    if (screenPending || gatewayExitState !== 'idle' || !screenAvailable(profileFor(id)) || session?.transport !== 'live' || session.syncing) return;
    clearScreen();
    const version = screenVersion;
    const instanceId = session.instanceId;
    const conversationId = session.conversationId;
    screenPending = true;
    screenController = new AbortController();
    const signal = screenController.signal;
    const valid = () => version === screenVersion && current === id && sessions.get(id) === session && session.conversationId === conversationId &&
      session.instanceId === instanceId && bridge.instanceId === instanceId &&
      gatewayExitState === 'idle' && screenAvailable(profileFor(id)) && !signal.aborted;
    screenNodes.status.textContent = '正在读取指定 Claude 终端的可见文字…';
    updateScreenPane();
    try {
      const result = await bridge.screen(id, { signal });
      if (!valid()) return;
      screenNodes.text.textContent = result.screen.text;
      screenNodes.meta.textContent = '采集于 ' + new Date(result.capturedAt).toLocaleString('zh-CN', { hour12: false }) + ' · ' +
        result.screen.columns + ' 列 × ' + result.screen.rows + ' 行 · ' + (result.screen.clipped ? '内容已裁剪' : '未裁剪');
      screenNodes.status.textContent = '这是上述时间点的文字快照，不会自动更新。';
      screenNodes.read.textContent = '刷新文字快照';
    } catch (error) {
      if (handleDeviceAuth(error)) return;
      if (!valid()) return;
      screenNodes.text.textContent = '';
      screenNodes.meta.textContent = '';
      screenNodes.status.textContent = '未获得当前快照：' + error.message + ' 请同步后手动重试。';
    } finally {
      if (version === screenVersion) { screenPending = false; screenController = null; updateScreenPane(); }
    }
  }

  function cleanupLegacyCodexControl() {
    for (const name of ['localStorage', 'sessionStorage']) {
      try {
        const storage = globalThis[name];
        if (!storage) continue;
        for (let index = storage.length - 1; index >= 0; index--) {
          const key = storage.key(index);
          if (key?.startsWith('aimix:codex-control:')) storage.removeItem(key);
        }
      } catch { /* Removing obsolete Codex-only credentials is best-effort. */ }
    }
  }

  function leaseValid(session) {
    return Boolean(session?.profileId === 'pal-cli-lab' && session.controlToken && Number.isFinite(session.control?.expiresAt) && session.control.expiresAt > Date.now());
  }
  const leasePrefix = 'aimix:pal-control:';
  function leaseKey(session) { return leasePrefix + encodeURIComponent(session.instanceId) + ':pal-cli-lab'; }
  function leaseStorage() { try { return globalThis.sessionStorage || null; } catch { return null; } }
  function clearStaleLeases(instanceId) {
    try {
      const storage = leaseStorage();
      if (!storage) return;
      const keep = leasePrefix + encodeURIComponent(instanceId) + ':pal-cli-lab';
      for (let index = storage.length - 1; index >= 0; index--) {
        const key = storage.key(index);
        if (key?.startsWith(leasePrefix) && key !== keep) storage.removeItem(key);
      }
    } catch { /* Storage is optional for the original Pal flow. */ }
  }
  function saveLease(session) {
    if (session.profileId !== 'pal-cli-lab' || !session.controlToken || !Number.isFinite(session.control?.expiresAt)) return;
    try { leaseStorage()?.setItem(leaseKey(session), JSON.stringify({ controlToken: session.controlToken, expiresAt: session.control.expiresAt })); } catch { /* Never fall back to localStorage for Pal. */ }
  }
  function restoreLease(session) {
    const recoverableError = session.control?.state === 'error' && session.capabilities?.read === true && session.capabilities?.disconnect === true;
    if (session.profileId !== 'pal-cli-lab' || session.controlToken || session.control?.available !== true ||
        (!['active', 'pending', 'unknown', 'expired'].includes(session.control?.state) && !recoverableError)) return;
    try {
      const storage = leaseStorage();
      const saved = JSON.parse(storage?.getItem(leaseKey(session)) || 'null');
      if (saved && typeof saved.controlToken === 'string' && saved.controlToken.length > 0 && saved.controlToken.length <= 1024 &&
          Number.isFinite(saved.expiresAt) && saved.expiresAt === session.control.expiresAt) {
        session.controlToken = saved.controlToken;
        scheduleLease(session.profileId, session);
      } else if (saved) storage?.removeItem(leaseKey(session));
    } catch { /* Malformed or unavailable storage grants no Pal control. */ }
  }
  function forgetControl(session) {
    clearTimeout(session.leaseTimer);
    session.leaseTimer = null;
    session.controlToken = null;
    if (session.profileId === 'pal-cli-lab') { try { leaseStorage()?.removeItem(leaseKey(session)); } catch { /* No storage fallback. */ } }
  }
  function scheduleLease(id, session) {
    clearTimeout(session.leaseTimer);
    session.leaseTimer = null;
    if (!leaseValid(session)) return;
    const token = session.controlToken;
    const instance = session.instanceId;
    session.leaseTimer = setTimeout(() => {
      if (session.controlToken !== token || session.instanceId !== instance) return;
      session.leaseTimer = null;
      session.controlNotice = '控制租约已到期；可由原控制页面显式延长，续租前不能发送或中断。';
      if (current === id) { closeConnection(); syncAndStream(id, ++generation); renderControls(); }
    }, Math.max(1, Math.min(2147483647, session.control.expiresAt - Date.now())));
  }

  function applyProfileState(id, state, { fromHistory = false } = {}) {
    const session = sessions.get(id);
    if (!session || !state || typeof state !== 'object') return;
    bridge.updateProfile?.(id, state);
    profiles = profiles.map((profile) => profile.id !== id ? profile : {
      ...profile,
      ...(typeof state.status === 'string' ? { status: state.status } : {}),
      ...(codexHistorySource(state) ? { historyOnly: codexHistorySource(state).startsWith('desktop'), historyRevision: state.historyRevision ?? profile.historyRevision, historyTruncated: state.historyTruncated === true, historyNoText: state.historyNoText === true } : {}),
      ...(typeof state.executionStatus === 'string' ? { executionStatus: state.executionStatus } : {}),
      ...(typeof state.sourceStatus === 'string' ? { sourceStatus: state.sourceStatus } : {}),
      ...(Object.hasOwn(state, 'connectionRecovery') ? { connectionRecovery: state.connectionRecovery } : {}),
      ...(Object.hasOwn(state, 'errorCode') ? { errorCode: state.errorCode } : state.status === 'error' && typeof state.code === 'string' ? { errorCode: state.code } : {}),
      ...(codexDesktop(profile) && state.desktop?.running === false ? { desktop: { running: false } } : {}),
      ...(state.capabilities ? { capabilities: { ...state.capabilities } } : {}),
      ...(state.control ? { control: { ...state.control } } : {})
    });
    const codex = profileFor(id)?.source === 'codex-desktop-ipc';
    const claudeSource = claudeConsoleSource(profileFor(id));
    const direct = codex || claudeSource;
    if (id !== 'pal-cli-lab' && !direct) return;
    if (state.control) {
      if (!direct) {
        const changedLease = session.controlToken && Number.isFinite(session.control?.expiresAt) && state.control.expiresAt !== session.control.expiresAt;
        const ownRenewal = session.palRequest?.action === 'renew' && ['submitting', 'unknown'].includes(session.palRequest.state);
        const ownConnect = session.palRequest?.action === 'connect' && session.palRequest.state === 'submitting';
        if (changedLease && !ownRenewal && !ownConnect) forgetControl(session);
      }
      session.control = { ...state.control };
    }
    if (state.capabilities) session.capabilities = { ...state.capabilities };
    if (claudeSource && !claudeDirect(profileFor(id))) {
      session.needsSourceSync = true;
      session.controlConnectionUnknown = true;
      if (id === current && (stream || session.syncing)) closeConnection();
      session.transport = 'offline'; session.syncing = false;
    } else if (!session.needsSourceSync || fromHistory) session.controlConnectionUnknown = false;
    if (!direct) {
      const recoverableError = session.control?.state === 'error' && session.capabilities?.read === true && session.capabilities?.disconnect === true;
      if (session.control?.available !== true || session.control?.state === 'disconnected' ||
          (session.control?.state === 'error' && !recoverableError)) forgetControl(session);
      restoreLease(session);
    }
    const request = session.palRequest;
    if (!direct && request?.state === 'unknown' && ['connect', 'disconnect'].includes(request.action) && ['disconnected', 'expired'].includes(session.control?.state) && !session.controlToken) {
      session.palRequest = null;
      session.error = '';
      session.controlNotice = request.action === 'disconnect' ? '已确认手机控制解除；原会话任务不会因此终止。' : '已确认当前没有启用控制，可重新核对后启用。';
    }
    const receipt = session.control?.lastAction;
    if (request?.action === 'answer' && answerWasRejected(request, receipt)) rejectQuestionAnswer(session, request, receipt);
    if (direct && receipt?.action === 'acknowledge' && receipt.state === 'confirmed') forgetQuestionSubmission(session, receipt.requestId);
    if (request && receipt && typeof request.requestId === 'string' && receipt.requestId === request.requestId && receipt.action === request.action && (!receipt.questionRequestId || request.action !== 'answer' || request.questionRequestId === receipt.questionRequestId) && request.state !== 'confirmed') {
      if (receipt.state === 'confirmed' && ((codex && ['send', 'stop', 'answer'].includes(request.action)) ||
          (request.action === 'answer' && session.control?.state === 'ready') ||
          (request.action === 'send' && ['TRANSCRIPT_CONFIRMED', 'CLI_QUEUE_CONFIRMED'].includes(receipt.code)) || (request.action === 'stop' && receipt.code === 'CLI_IDLE_OBSERVED') ||
          (request.action === 'command' && (session.control?.panel?.state === 'open' || ['CONTEXT_COMPACTED', 'CONTEXT_COMPACTION_FAILED'].includes(receipt.code))) || (request.action === 'close-panel' && !session.control?.panel && session.control?.state === 'ready') ||
          (request.action === 'select-project' && session.control?.state === 'ready'))) {
        request.state = 'confirmed';
        if (['answer', 'command'].includes(request.action)) request.code = receipt.code;
        session.error = '';
        if (['send', 'command'].includes(request.action) && typeof request.text === 'string' && session.draft === request.text) {
          session.draft = '';
          if (current === id && $('prompt').value === request.text) $('prompt').value = '';
        }
      } else if (receipt.state === 'unknown') request.state = 'unknown';
      else if (receipt.state === 'queued' && session.control?.state !== 'unknown') request.state = 'queued';
    }
    if (direct && request?.action === 'answer' && request.state === 'confirmed' && receipt?.requestId === request.requestId && receipt.action === 'answer' && receipt.state === 'confirmed') {
      settleQuestionAnswer(id, request, receipt);
    }
    if (direct) {
      if (fromHistory) {
        session.codexRecovery = null;
        if (session.control?.mode === 'direct' && session.control.state === 'unknown' && receipt?.state === 'unknown' && typeof receipt.requestId === 'string') {
          session.codexRecovery = { requestId: receipt.requestId, instanceId: session.instanceId, observedAt: Date.now(), source: 'server' };
        } else if (claudeDirect(profileFor(id)) && session.control.state === 'unknown' && session.control.panel?.state === 'unknown' && typeof session.control.panel.requestId === 'string') {
          session.codexRecovery = { requestId: session.control.panel.requestId, instanceId: session.instanceId, observedAt: Date.now(), source: 'panel' };
        } else if (session.control?.mode === 'direct' && session.control.state === 'ready' && request?.state === 'unknown' && ['send', 'stop', 'acknowledge', 'command', 'close-panel', 'select-project', 'answer'].includes(request.action)) {
          session.codexRecovery = { requestId: request.requestId, instanceId: session.instanceId, observedAt: Date.now(), source: 'local' };
        }
        if (['ready', 'panel'].includes(session.control.state) && request?.action === 'acknowledge' && (request.state === 'queued' ||
            (receipt?.requestId === request.requestId && receipt?.action === 'acknowledge' && receipt?.state === 'confirmed'))) {
          session.palRequest = null;
          session.codexRecovery = null;
          session.error = '';
          session.controlNotice = '已核对并恢复操作；没有重新发送原消息。';
          if (questionUnknown?.id === id && questionUnknown.requestId === request.requestId) questionUnknown = null;
        }
      } else if (session.codexRecovery && (session.control.state === 'pending' ||
          (session.control.state === 'unknown' && receipt?.requestId !== session.codexRecovery.requestId))) session.codexRecovery = null;
    }
    if (!direct && session.controlToken) { saveLease(session); scheduleLease(id, session); }
    // A window opened to resume a conversation continues as soon as it is ready.
    if (claudeResumeQueued?.windowId === id && claudeResumeAvailable(profileFor(id))) void continueClaudeResume();
  }

  function closeControlConfirm() {
    controlConfirmProfile = null;
    if ($('pal-control-confirm')) $('pal-control-confirm').hidden = true;
    if ($('pal-input-ready')) $('pal-input-ready').checked = false;
    if ($('pal-exclusive-ready')) $('pal-exclusive-ready').checked = false;
  }

  function readable(profile) { return writable(profile) || readOnlyReal(profile); }

  function preferredProfile(available) {
    if (productionMode()) {
      const saved = sessionMemory?.selected()?.profileId;
      if (available.some(profile => profile.id === saved)) return saved;
      return available.find(profile => profile.id === selectedCodexProfileId && codexDesktop(profile))?.id || available.find(codexDesktop)?.id || available.find(profile => profile.id === 'codex-workspace')?.id || available[0].id;
    }
    const remembered = sessionMemory?.selected();
    if (remembered && available.some(profile => profile.id === remembered.profileId && scopeKey(scopeFor(profile)) === scopeKey(remembered))) return remembered.profileId;
    try {
      const saved = leaseStorage()?.getItem('aimix:last-profile');
      if (available.some(profile => profile.id === saved)) return saved;
    } catch { /* An unavailable tab store never blocks the initial view. */ }
    return available.find((profile) => profile.id === 'codex-local')?.id ||
      available.find((profile) => profile.id === 'lab-claude')?.id || available[0].id;
  }
  function emptyText(id) {
    const profile = profileFor(id);
    if (profile?.historyOnly === true) {
      if (sessions.get(id)?.error || profile.status === 'error') return '桌面对话记录暂未读取成功。';
      if (!sessions.get(id)?.historyReady) return '正在读取桌面对话记录…';
      if (profile.historyNoText) return '桌面记录中没有可显示的文字消息。';
      return profile.historyTruncated ? '当前返回的近期记录中没有消息。' : '这个对话还没有消息。';
    }
    if (codexAvailable(profileFor(id))) return '等待原 Codex 对话记录。已连接电脑，操作所选对话。';
    if (claudeDirect(profileFor(id))) return '等待原 Claude 会话记录。已连接电脑，可操作当前绑定的对话。';
    if (palAvailable(profileFor(id))) return '等待原 Pal 会话记录。启用控制后可以发送，收到的原会话记录会显示在这里。';
    return readOnlyReal(profileFor(id)) ? '仅核对会话，不会发送指令。正在等待已绑定会话的记录。' :
      '尚无测试记录。输入一段文字，可验证本地进程、历史记录与停止操作；不会调用 AI。';
  }

  function setStatus(session, status) {
    if (typeof status !== 'string') return;
    session.status = status;
    session.stateRevision++;
  }
  function setSourceStatus(session, status) {
    if (['busy', 'idle', 'unknown'].includes(status)) session.executionStatus = status;
  }

  function previewMatches(id) {
    const preview = recoveryPreview, profile = profileFor(id);
    return Boolean(preview && current === id && preview.profileId === id && preview.targetInstance === bridge?.instanceId &&
      profile?.provider === preview.provider && profile?.source === preview.source && codexHistorySource(profile) === preview.codexHistorySource && scopeKey(scopeFor(profile)) === preview.scope);
  }
  function discardRecoveryPreview(clear = false) {
    const preview = recoveryPreview; if (!preview) return;
    recoveryPreview = null;
    const container = $('conversation');
    if (clear) container.replaceChildren();
    container.inert = preview.inert;
    if (preview.inert) container.setAttribute('inert', ''); else container.removeAttribute?.('inert');
    delete container.dataset.recoveryPreview;
    for (const entry of preview.controls) entry.node.disabled = entry.disabled;
  }
  function beginRecoveryPreview(instanceId) {
    // A second epoch cannot promote an already-stale presentation into a new
    // snapshot. The old cache is invalidated independently below.
    if (recoveryPreview) { discardRecoveryPreview(true); return false; }
    const session = sessions.get(current), previous = profileFor(current), next = bridge.profiles.find(item => item.id === current), container = $('conversation');
    if (gatewayExitState !== 'idle' || !session?.historyReady || !previous || !next || !readable(next) || container.hidden ||
        previous.kind !== next.kind || previous.provider !== next.provider || previous.source !== next.source || codexHistorySource(previous) !== codexHistorySource(next) ||
        scopeKey(session.memoryScope) !== scopeKey(scopeFor(next)) || !Array.from(container.children || []).some(node => node.dataset?.rowKey)) return false;
    const controls = [...document.querySelectorAll('[data-timeline-filter]'), $('jump-latest')].filter(Boolean).map(node => ({ node, disabled: node.disabled }));
    recoveryPreview = { profileId: current, targetInstance: instanceId, provider: previous.provider, source: previous.source, codexHistorySource: codexHistorySource(previous), scope: scopeKey(session.memoryScope),
      inert: container.inert === true || container.getAttribute?.('inert') === '', controls };
    container.inert = true; container.setAttribute('inert', ''); container.dataset.recoveryPreview = 'true';
    for (const entry of controls) entry.node.disabled = true;
    return true;
  }
  function reconcileInstance(instanceId) {
    if (!instanceId || instanceId !== bridge.instanceId) return false;
    if (![...sessions.values()].some((session) => session.instanceId !== instanceId)) return false;
    beginRecoveryPreview(instanceId);
    cancelCodexDirectoryRead();
    clearScreen('服务实例已变化，旧快照已清除。');
    claudeUsageVersion++; claudeUsageBusy = false;
    closeClaudeContext();
    claudeProjectsVersion++; claudeProjectsBusy = false; claudeProjectsController?.abort(); claudeProjectsController = null;
    codexCatalog = null; codexOlder = null; codexWorkspaceRetryId = null;
    clearStaleLeases(instanceId);
    const available = installProfiles(bridge.profiles, instanceId);
    let changed = false;
    for (const [id, session] of sessions) {
      if (session.instanceId === instanceId) continue;
      changed = true;
      const unresolved = session.pending || session.inFlightRequest || (session.palRequest?.state !== 'confirmed' ? session.palRequest : null);
      if (unresolved?.text && session.draft.trim() !== unresolved.text.trim()) {
        session.draft = session.draft ? session.draft + '\n\n' + unresolved.text : unresolved.text;
      }
      session.restartNotice = '本地服务重启，本轮实验已更新。' + (unresolved ?
        '旧请求结果未知，旧编号已禁用重试；文字已保留为草稿，请核对后自行决定是否作为新请求发送。' : '');
      session.instanceId = instanceId;
      releaseHistory(session);
      session.pending = null;
      session.inFlightRequest = null;
      forgetControl(session);
      session.palRequest = null;
      session.palVersion++;
      session.control = { ...profileFor(id)?.control };
      session.capabilities = { ...profileFor(id)?.capabilities };
      session.sendVersion++;
      session.actionVersion++;
      session.sending = false;
      session.actionBusy = false;
      session.transport = 'connecting';
      session.error = '';
      session.stateRevision++;
      if (id === current) $('prompt').value = session.draft;
    }
    if (!changed) return false;
    closeConnection();
    notify('本地服务重启，本轮实验已更新');
    if (current && readable(profileFor(current))) {
      if (!previewMatches(current)) { discardRecoveryPreview(true); renderHistory(current); }
      syncAndStream(current, ++generation, true);
    } else {
      discardRecoveryPreview(true);
      current = null;
      selectProfile(preferredProfile(available));
    }
    return true;
  }

  function renderControls() {
    renderTransferEntry();
    if (transferDraft) renderTransferForm();
    renderApplications();
    renderWorkspaceSidebar();
    const session = sessions.get(current);
    const profile = profileFor(current);
    if ($('question-panel') && (questionTarget?.id !== current || questionTarget?.instanceId !== bridge?.instanceId)) { $('question-panel').hidden = true; if ($('question-reopen')) $('question-reopen').hidden = true; }
    if ($('codex-usage-open')) {
      $('codex-usage-open').hidden = !codexDesktop(profile);
      $('codex-usage-open').disabled = !bridge || gatewayExitState !== 'idle';
    }
    saveDraft(session);
    connectionHealth?.setAi({ label: profile?.label || '', state: session?.status === 'offline' ? 'offline' : session?.executionStatus || 'unknown' });
    if (session?.loadMore) session.loadMore.button.disabled = Boolean(session.pageLoading || session.syncing);
    if (session?.loadNewer) session.loadNewer.button.disabled = Boolean(session.pageLoading || session.syncing);
    const enabled = writable(profile);
    const real = readOnlyReal(profile);
    const controlled = controlAvailable(profile);
    const readOnly = real && !controlled;
    document.querySelector('.session')?.classList.toggle('read-only', readOnly);
    document.querySelector('.session')?.classList.toggle('pal-control', controlled);
    const sending = Boolean(session?.sending);
    const running = ['running', 'stopping'].includes(session?.status);
    const usable = enabled && session?.instanceId === bridge?.instanceId && session?.transport === 'live' && !session?.syncing &&
      ['ready', 'stopped'].includes(session.status);

    // Real controls set their final input state below. Temporarily disabling a
    // focused WebView textarea here would dismiss the IME on every refresh.
    if (!controlled) $('prompt').disabled = !enabled;
    $('send').textContent = readOnly ? '只读，未开放输入' : productionMode() ? '发送 ↑' : '发送到测试程序 ↑';
    $('send').hidden = running;
    $('send').disabled = !usable || sending || Boolean(session?.pending) || Boolean(session?.actionBusy);
    $('stop').textContent = session?.status === 'stopping' ? '正在停止…' : productionMode() ? '停止 ■' : '停止测试程序 ■';
    $('clear-demo').hidden = productionMode();
    $('stop').hidden = readOnly || !running;
    $('stop').disabled = !enabled || session?.status === 'stopping' || Boolean(session?.actionBusy);
    $('replay').disabled = booting || Boolean(session?.syncing);
    $('clear-demo').textContent = readOnly ? '只读连接' : session?.status === 'offline' ? '重新连接' : '断开连接';
    $('clear-demo').disabled = !enabled || Boolean(session?.actionBusy) || sending;
    retrySend.hidden = !session?.pending || sending;
    retrySend.disabled = !enabled || session?.pending?.instanceId !== session?.instanceId || session?.instanceId !== bridge?.instanceId || session?.transport !== 'live' || session?.status === 'offline' || Boolean(session?.actionBusy);

    const statusNames = { ready: '就绪', running: '测试程序运行中', stopping: '正在停止', stopped: '已停止', offline: '已断开', 'read-only': '只读显示，未开放输入', unbound: '未绑定', protected: '受保护', error: '程序出错' };
    $('task-state').textContent = !session ? (booting ? '正在连接本地服务' : '本地服务未连接') :
      session.syncing ? '正在补齐记录' : sending ? '正在提交' :
      session.transport === 'retrying' ? '连接中断，正在重连' :
      session.transport === 'connecting' ? '正在连接事件流' :
      (readOnly && profile.id === 'pal-cli-lab' && session.status === 'read-only' ?
        (session.executionStatus === 'busy' ? 'Pal 正在工作 · 只读' : session.executionStatus === 'idle' ? 'Pal 空闲 · 只读' : '来源状态待确认 · 只读') :
        readOnly && claudeDesktop(profile) && session.status === 'read-only' ?
        (session.executionStatus === 'busy' ? '客户端正在工作 · 只读' : session.executionStatus === 'idle' ? '客户端空闲 · 只读' : session.executionStatus === 'waiting' ? '客户端等待处理 · 只读' : '来源状态待确认 · 只读') :
        (statusNames[session.status] || session.status));
    notice.hidden = !session?.error && !session?.pending && !session?.restartNotice;
    notice.textContent = session?.pending ?
      '上条发送结果尚未确认。请先检查记录；需要重试时点击「重试上条发送」，将沿用同一请求编号，不会自动重复发送。' :
      (session?.error || session?.restartNotice || (readOnly && claudeDesktop(profile) ? '客户端会话只读：可查看进度和回复；发送和停止请在电脑上的 Claude 客户端里操作。' :
        readOnly ? '仅核对会话，不会发送指令。只读显示，未开放输入。' : ''));
    renderPalControls(profile, session);
    renderClaudeShortcuts(profile, session);
    renderQuestionControls();
    renderGatewayInfo();
    updateScreenPane();
    if (productionMode() && session && !readable(profile)) {
      $('prompt').disabled = true; $('send').disabled = true; $('stop').hidden = true;
      const retrying = claudeConnectionRetrying(profile);
      document.querySelector('.demo-pill').textContent = toolName(profile) + ' · ' + (profile?.window?.running === false ? '窗口已关闭' : retrying ? '正在重新核对连接' : profile?.window?.running === true ? '连接核验未通过' : '待连接');
      document.querySelector('.sample-label').textContent = profile?.window?.running === false ? '原窗口已关闭' : retrying ? '正在恢复原窗口连接' : '等待连接';
      $('task-state').textContent = profile?.window?.running === false ? '项目窗口已关闭' : retrying ? '正在重新核对连接' : profile?.window?.running === true || profile?.preset?.state === 'error' ? '原窗口核验未通过' : '尚未启动或连接';
      notice.hidden = false;
      notice.textContent = profile?.window?.running === false ? '此项目窗口已关闭，原草稿已保留。请在侧边栏选择仍在运行的窗口。' :
        retrying ? '正在重新核对这个原窗口的连接，暂时不能发送；确认后会自动恢复。草稿已保留。' :
        profile?.window?.running === true ? '原窗口核验未通过，连接已暂停。请核对原窗口身份后刷新，草稿已保留。' :
        profile?.id === 'codex-workspace' ? '请先启动 Codex，或点击“全部对话”。' :
        '请在应用开关中启动 ' + toolName(profile) + '，选择桌面项目或默认项目。';
      if (claudeDesktopListed(profile)) {
        const ended = profile.window?.running === false;
        document.querySelector('.demo-pill').textContent = '客户端 · ' + (ended ? '会话已结束' : '正在核对');
        document.querySelector('.sample-label').textContent = ended ? '客户端会话已结束' : '正在读取记录';
        $('task-state').textContent = ended ? '客户端会话已结束' : '正在核对客户端会话';
        notice.textContent = ended ? '这个客户端会话已结束或不再可核对。请在侧边栏选择其他会话。' : '正在核对 Claude 客户端和会话记录，核对通过后自动显示。';
      }
    }
    // The record stays readable, but nothing can reach a desktop that exited.
    if (productionMode() && session && codexDesktopStopped(profile)) {
      $('prompt').disabled = true; $('send').disabled = true; $('stop').hidden = true; $('send').hidden = false;
      $('send').textContent = '发送 ↑';
      document.querySelector('.demo-pill').textContent = 'Codex · 已退出';
      document.querySelector('.sample-label').textContent = '原桌面已退出';
      $('task-state').textContent = 'Codex 已退出';
      notice.hidden = false;
      notice.textContent = 'Codex 已退出，草稿已保留。请在应用开关中启动 Codex，启动后会自动重新连接这个对话。';
    } else if (productionMode() && codexWorkspacePending(profile)) {
      $('prompt').disabled = true; $('send').disabled = true; $('send').hidden = false; $('stop').hidden = true;
      $('send').textContent = '等待工作目录核对'; $('task-state').textContent = '历史可读 · 工作目录待核对';
      document.querySelector('.sample-label').textContent = '原桌面对话 · 只读';
      document.querySelector('.demo-pill').textContent = 'Codex · 只读';
      notice.hidden = false;
      notice.textContent = '可以查看历史记录。正在核对这个对话的新工作目录，核对完成后会恢复输入。';
    } else if (productionMode() && codexHistoryOnly(profile) && (profile.sourceStatus === 'ready' || profile.historyOnly === true || profile.control?.errorCode === 'CODEX_HISTORY_READ_ONLY')) {
      $('prompt').disabled = true; $('send').disabled = true; $('stop').hidden = true;
      $('prompt').placeholder = '当前对话只读';
      document.querySelector('.demo-pill').textContent = 'Codex · 只读';
      document.querySelector('.sample-label').textContent = '原桌面对话 · 只读';
      if (notice.hidden) {
        notice.hidden = false;
        notice.textContent = profile.historyOnly === true || profile.control?.errorCode === 'CODEX_HISTORY_READ_ONLY' ?
          (profile.historyTruncated ? '当前只读，仅显示桌面返回的近期记录。' : '当前只读，显示桌面返回的对话记录。') :
          '可以查看对话记录。Codex 桌面控制连接暂不可用，发送和停止请在电脑上操作。';
      }
    }
    // A tapped conversation is acknowledged here while the computer confirms
    // it; what is on screen still belongs to the previous conversation.
    $('conversation').setAttribute('aria-busy', String(Boolean(codexOpening)));
    if (codexOpening) $('task-state').textContent = '正在打开「' + codexOpening.title + '」…';
    $('send').setAttribute('aria-busy', String(Boolean(session?.sending)));
    renderWorkbenchTools(profile);
    if (gatewayExitState !== 'idle') {
      for (const id of ['prompt', 'send', 'stop', 'replay', 'clear-demo', 'retry-send', 'pal-control-toggle', 'pal-control-enable', 'pal-control-renew', 'pal-control-release', 'codex-acknowledge', 'codex-conversations-open', 'codex-new-open', 'codex-create-submit', 'codex-catalog-refresh', 'claude-usage-open', 'claude-usage-close', 'claude-usage-return', 'claude-usage-refresh', 'claude-usage-recover', 'claude-projects-open', 'claude-projects-refresh', 'claude-project-preview-submit', 'claude-project-path', 'claude-window-close-open', 'claude-window-close-submit', 'claude-resume-here', 'claude-resume-open', 'claude-resume-refresh']) {
        if ($(id)) $(id).disabled = true;
      }
    }
  }

  function renderPalControls(profile, session) {
    const direct = directAvailable(profile);
    const pal = palAvailable(profile) && !direct;
    const enable = $('pal-control-toggle');
    const release = $('pal-control-release');
    const renew = $('pal-control-renew');
    const state = $('pal-control-state');
    if (enable) enable.hidden = !pal;
    if (release) release.hidden = !pal || !session?.controlToken;
    if (renew) renew.hidden = !pal || !session?.controlToken;
    if (state) state.hidden = !pal && !direct;
    acknowledgeCodex.hidden = true;
    if (!pal) {
      closeControlConfirm();
      if (direct) renderDirectControls(profile, session);
      return;
    }
    if (session.controlToken && !leaseValid(session)) session.controlNotice = '控制租约已到期；可显式延长，续租前不能发送或中断。';
    const caps = session.capabilities || profile.capabilities || {};
    const validLease = leaseValid(session);
    const ready = session.transport === 'live' && !session.syncing && session.instanceId === bridge.instanceId && !applicationAffects(profile.id);
    const pending = ['submitting', 'queued', 'unknown'].includes(session.palRequest?.state);
    const active = validLease && session.control?.state === 'active' && !session.controlConnectionUnknown;
    const ownsLease = validLease && ['active', 'pending'].includes(session.control?.state) && !session.controlConnectionUnknown;
    const busy = session.executionStatus === 'busy';
    $('prompt').disabled = false;
    $('prompt').maxLength = 4000;
    $('send').textContent = '发送到真实 Pal ↑';
    $('send').hidden = false;
    $('send').disabled = !ready || !active || caps.write !== true || session.executionStatus !== 'idle' || pending || session.sending || session.actionBusy;
    $('stop').textContent = '请求中断 Pal ■';
    $('stop').hidden = !busy;
    $('stop').disabled = !ready || !active || caps.stop !== true || !busy || session.actionBusy || session.sending || pending;
    retrySend.hidden = true;
    $('clear-demo').disabled = true;
    if (enable) {
      enable.textContent = session.control?.state === 'expired' ? '重新启用 Pal 控制' : '启用 Pal 控制';
      enable.hidden = validLease;
      enable.disabled = !ready || caps.connect !== true || session.executionStatus !== 'idle' || session.actionBusy || session.sending;
    }
    if (release) { release.textContent = '解除 Pal 控制'; release.disabled = !ready || !session.controlToken || caps.disconnect !== true || session.actionBusy || session.sending; }
    if (renew) renew.disabled = !ready || !session.controlToken || caps.renew !== true || !['active', 'expired'].includes(session.control?.state) || session.actionBusy || session.sending || session.palRequest?.state === 'unknown';
    if ($('pal-control-enable')) $('pal-control-enable').disabled = controlConfirmProfile !== current || !ready || caps.connect !== true || !controlConfirmed(profile) || session.actionBusy;
    if ($('pal-control-title')) $('pal-control-title').textContent = '启用当前 Pal 的手机独占输入';
    if ($('pal-control-description')) $('pal-control-description').textContent = '仅控制已绑定的原 Pal CLI，租期 15 分钟。请先核对：';
    if ($('pal-input-ready-row')) $('pal-input-ready-row').hidden = false;
    if ($('pal-exclusive-ready-row')) $('pal-exclusive-ready-row').hidden = false;
    let description = session.controlNotice || '当前只读。确认原 CLI 输入框为空后，可启用 15 分钟手机独占输入。';
    const request = session.palRequest || (['queued', 'unknown'].includes(session.control?.lastAction?.state) ? session.control.lastAction : null);
    if (request?.state === 'submitting') description = request.action === 'connect' ? '正在启用手机独占输入…' : request.action === 'disconnect' ? '正在解除手机控制…' : request.action === 'renew' ? '正在延长控制租约，不发送输入…' : request.action === 'stop' ? '正在提交中断请求…' : '正在提交输入；草稿暂时保留。';
    else if (request?.state === 'queued') description = request.action === 'stop' ? '已请求中断，等待 CLI 状态。只发送一次 Escape，不代表工具或子任务已取消。' : '已入队，等待原 CLI 日志确认；草稿暂时保留。';
    else if (request?.state === 'unknown' || session.control?.state === 'unknown') description = '操作结果未知，没有自动重发。请核对原会话记录，解除控制后重新确认；草稿已保留。';
    else if (request?.state === 'confirmed') description = request.action === 'stop' ? '已观察到 CLI 空闲；不代表所有工具或子任务已终止。' : '原 CLI 日志已确认收到该输入。';
    else if (active) description = '手机独占输入已启用，仅发送单行普通文本。';
    else if (!session.controlToken && ['active', 'pending'].includes(session.control?.state)) description = '控制租约已被占用，本页没有控制凭证，保持只读。';
    if (session.controlToken && !validLease) description = '控制租约已到期；点击「延长控制」重新取得 15 分钟权限，续租前不能发送或中断。';
    if (session.control?.state === 'error') description = '控制校验未通过，输入与中断已暂停。请先解除控制，再重新核对原会话。';
    if (request?.action === 'connect' && request.state === 'unknown' && !session.controlToken) description = '启用结果未知，本页未取得控制凭证，不会发送输入。请等待租约到期，或由持有凭证的页面解除控制。';
    if (session.controlConnectionUnknown) description = '连接状态未知，已暂停发送和中断；正在重读本地状态。';
    if (validLease) description += ' 租约至 ' + new Date(session.control.expiresAt).toLocaleTimeString('zh-CN', { hour12: false }) + '。';
    if (state) state.textContent = description;
    $('task-state').textContent = session.sending || session.actionBusy ? '正在提交操作' : session.controlConnectionUnknown ? '控制状态待确认' : busy ? 'Pal 正在工作' : session.executionStatus === 'idle' ? 'Pal 空闲' : '来源状态待确认';
    const controlLabel = session.controlConnectionUnknown || session.control?.state === 'unknown' ? '控制待确认' : session.control?.state === 'error' ? '控制校验失败' : session.control?.state === 'expired' || (session.controlToken && !validLease) ? '控制已到期' : ['active', 'pending'].includes(session.control?.state) ? '控制已启用' : session.control?.state === 'disconnected' ? '控制未启用' : '控制状态待确认';
    document.querySelector('.demo-pill').textContent = '真实 Pal · ' + controlLabel;
    document.querySelector('.sample-label').textContent = ownsLease ? '原 Pal CLI · 手机独占输入' : '原 Pal CLI · 只读';
    $('prompt').placeholder = '单行普通文本，最多 4000 字符；启用控制后发送…';
    $('target-label').textContent = '发送目标：已绑定的真实 Pal CLI';
    document.querySelector('label[for="prompt"]').textContent = '发送到已绑定的真实 Pal CLI，仅支持单行普通文本';
    document.querySelector('.composer-footnote').textContent = '只控制绑定的原 Pal CLI；解除控制不会终止任务。其他入口分别操作各自的原会话。';
  }

  function codexRecoveryId(session) {
    const recovery = session?.codexRecovery;
    if (!recovery || recovery.instanceId !== session.instanceId || recovery.instanceId !== bridge.instanceId ||
        Date.now() - recovery.observedAt > 60000 || Date.now() < recovery.observedAt) return null;
    const control = session.control;
    if (control?.mode !== 'direct') return null;
    if (recovery.source === 'server' && control.state === 'unknown' && control.lastAction?.state === 'unknown' && control.lastAction.requestId === recovery.requestId) return recovery.requestId;
    if (recovery.source === 'panel' && control.kind === 'claude-console' && control.state === 'unknown' && control.panel?.state === 'unknown' && control.panel.requestId === recovery.requestId) return recovery.requestId;
    if (recovery.source === 'local' && control.state === 'ready' && session.palRequest?.state === 'unknown' && session.palRequest.requestId === recovery.requestId) return recovery.requestId;
    return null;
  }

  function renderDirectControls(profile, session) {
    const claude = claudeDirect(profile);
    const name = claude ? 'Claude ' + toolName(profile) : 'Codex';
    const caps = session.capabilities || {};
    const ready = session.transport === 'live' && !session.syncing && session.instanceId === bridge.instanceId && !applicationAffects(profile.id);
    const blocked = ['submitting', 'queued', 'unknown'].includes(session.palRequest?.state);
    const healthy = session.control?.mode === 'direct' && session.control.state === 'ready' && !session.controlConnectionUnknown;
    const busy = session.executionStatus === 'busy';
    const busyDraft = productionMode() && busy && profile.protected !== true && session.control?.available === true &&
      UUID.test(session.conversationId || '') && scopeKey(session.memoryScope) === scopeKey(scopeFor(profile));
    const canSteer = busy && caps.write === true && (claude ? caps.busySend === true : caps.steer === true);
    const hasDraft = Boolean($('prompt').value.trim());
    // Editing is local. A read refresh, an in-flight send, or an open native
    // question must not steal keyboard focus or prevent writing the next draft.
    const draftReady = profile.protected !== true && session.control?.available === true &&
      session.instanceId === bridge.instanceId && !applicationAffects(profile.id) && !session.controlConnectionUnknown &&
      !['unknown', 'error'].includes(session.control?.state) &&
      UUID.test(session.conversationId || '') && scopeKey(session.memoryScope) === scopeKey(scopeFor(profile));
    $('prompt').disabled = productionMode() && !draftReady;
    if ($('prompt').maxLength !== 4000) $('prompt').maxLength = 4000;
    if ($('prompt').getAttribute?.('enterkeyhint') !== 'send') $('prompt').setAttribute('enterkeyhint', 'send');
    $('prompt').placeholder = canSteer && draftReady ? '补充要求或纠正方向，发送后继续当前工作…' : busyDraft && draftReady ? '先写下草稿，当前轮次结束后再手动发送…' :
      claude ? '发给当前 ' + name + '，回车发送…' : '发给所选 Codex 对话，回车发送…';
    $('send').textContent = '发送到 ' + name + ' ↑';
    $('send').hidden = busy && !(canSteer && hasDraft);
    $('send').disabled = !ready || !healthy || caps.write !== true || (session.executionStatus !== 'idle' && !canSteer) || blocked || session.sending || session.actionBusy;
    $('stop').textContent = claude ? '请求中断 ' + name + ' ■' : '中断当前轮次 ■';
    $('stop').hidden = !busy || (canSteer && hasDraft);
    $('stop').disabled = !ready || !healthy || caps.stop !== true || !busy || blocked || session.sending || session.actionBusy;
    retrySend.hidden = true;
    $('clear-demo').disabled = true;
    const request = session.palRequest || session.control?.lastAction;
    let description = claude ? '已连接原 Claude 终端，可直接发送单行文本；请勿与电脑同时输入。' : '已连接电脑，操作所选对话。';
    if (claude && session.control?.firstTranscriptPending) description = '新 Claude 会话已连接，可先选择项目、查看额度或直接发送首条任务。';
    if (request?.state === 'submitting') description = request.action === 'acknowledge' ? '正在核对并恢复操作；不会重新发送原消息。' : request.action === 'stop' ? '正在提交指定轮次的中断请求…' : '正在发送；原草稿暂时保留。';
    else if (request?.state === 'queued') description = request.action === 'acknowledge' ? '核对已受理，正在读取恢复结果。' : request.action === 'stop' ? (claude ? '已请求中断，等待 CLI 状态。只发送一次 Escape，不代表工具或子任务已取消。' : '已请求中断所选对话的当前轮次，等待桌面确认。') : (claude ? '已入队，等待原 CLI 日志确认；草稿暂时保留。' : 'Codex 已受理，正在等待原对话记录确认；草稿暂时保留，请勿重复发送。');
    else if (request?.state === 'confirmed') description = request.action === 'acknowledge' ? '已核对记录，可继续操作；原请求不会重发。' : request.action === 'stop' ? (claude ? '已观察到 CLI 空闲；不代表所有工具或子任务已终止。' : '原桌面已确认中断指定轮次；其他对话不受影响。') : (claude ? '原 CLI 日志已确认收到该输入。' : '原 Codex 对话记录已确认收到该输入。');
    else if (request?.state === 'unknown' || session.control?.state === 'unknown') description = '操作结果未知，草稿已保留，没有自动重发。请核对记录，再继续操作。';
    if (request?.state === 'confirmed' && request.action === 'answer') description =
      ['QUESTION_CANCELLED', 'QUESTION_RESOLVED'].includes(request.code || session.control?.lastAction?.code) ? '原问题已结束，可继续操作。' :
      (request.code || session.control?.lastAction?.code) === 'QUESTION_STEP_ANSWERED' ? '这一步已提交，请继续回答下一项。' :
      (request.code || session.control?.lastAction?.code) === 'QUESTION_FOLLOWUP_DELIVERED' ? '补答已作为聊天消息送达。' : '回答已提交，原任务继续。';
    if (claude && request?.state === 'confirmed' && session.control?.lastAction?.code === 'CLI_QUEUE_CONFIRMED') description = '原 Claude 已接收补充，将在安全点处理；当前任务继续。';
    if (claude && request?.state === 'confirmed' && request.action === 'close-panel') description = '已关闭原额度面板，可继续输入。';
    if (claude && request?.state === 'confirmed' && request.action === 'command') {
      const code = request.code || session.control?.lastAction?.code;
      description = code === 'CONTEXT_COMPACTION_FAILED' ? compactFailedMessage : request.command === 'compact' || code === 'CONTEXT_COMPACTED' ? '当前会话上下文已压缩。' : request.command === 'effort' ? '原 Claude 已确认思考强度设置。' : '已在原终端执行 /usage，可查看额度面板。';
    }
    if (claude && session.control?.panel?.state === 'open') description = '额度面板已打开，关闭面板后可继续输入。';
    // The original CLI waits for its user. Say so plainly: either the question
    // card can answer it, or it has to be handled at the computer.
    if (claude && session.executionStatus === 'waiting' && session.control?.waiting && !session.control.panel && session.control.state !== 'unknown' &&
        !['submitting', 'queued', 'unknown'].includes(request?.state)) description = session.control.waiting.question ?
      '原 Claude 正在向你提问，请在问题卡中回答；回答前任务不会继续。' :
      '原 Claude 正在等待你在电脑终端里处理（例如权限确认或对话框），手机暂时无法代为操作；可读取终端文字快照查看。';
    if (claude && session.control?.firstInputAwaitingLog && !session.control?.panel) description = '首条输入已尝试，正在等待原 Claude 生成会话记录，不会重复发送。';
    if (session.control?.state === 'error') description = '原进程状态校验失败，暂时不能发送或中断；请重新同步。';
    if (!claude && session.control?.state === 'unknown') description = '当前还有操作结果未知，正在核对原 Codex 记录；草稿已保留，请勿重复发送。';
    if (session.controlConnectionUnknown || !ready) description = '正在核对电脑连接，暂时不能发送或中断。';
    const recoverable = Boolean(codexRecoveryId(session));
    acknowledgeCodex.hidden = !recoverable;
    acknowledgeCodex.disabled = !ready || session.actionBusy || session.sending;
    if (!recoverable && ready && (request?.state === 'unknown' || session.control?.state === 'unknown')) description += ' 请先重新同步，取得当前异常记录。';
    if (!claude) {
      const permission = globalThis.AImixBridge.codexPermission?.(session.control?.permission);
      description += ' 最近回合权限：' + (permission?.verified ? permission.label : '未确认') + '。';
    }
    if ($('pal-control-state')) $('pal-control-state').textContent = description;
    $('task-state').textContent = session.actionBusy || session.sending ? '正在提交操作' : busy ? name + ' 正在工作' : session.executionStatus === 'idle' ? name + ' 空闲' :
      session.executionStatus === 'waiting' ? name + (session.control?.panel ? ' 面板已打开' : ' 等待你处理') : '来源状态待确认';
    document.querySelector('.demo-pill').textContent = name + ' · ' + (!ready ? '连接待确认' : session.control.state === 'unknown' ? '结果待核对' : '已连接');
    document.querySelector('.sample-label').textContent = claude ? '原 Claude CLI · 直接操作' : '原桌面对话 · 直接操作';
    const windowSuffix = claude && profile.windowId ? ' · 窗口 ' + profile.windowId.slice(-6) : '';
    $('target-label').textContent = '发送目标：' + (claude && productionMode() ? name + ' · ' + claudeProjectName(profile) + windowSuffix : profile.label);
    if (claude && productionMode()) $('session-title').textContent = toolName(profile) + ' · ' + claudeProjectName(profile);
    document.querySelector('label[for="prompt"]').textContent = '发送到当前 ' + name + '，回车发送';
    document.querySelector('.composer-footnote').textContent = canSteer && draftReady ? (claude ? '补充消息交给原 Claude；接收和排队方式遵循当前 CLI 模式。' : '有输入时发送补充要求，清空输入后显示停止；发送不会中断当前工作。') : busyDraft && draftReady ? '草稿自动保存在本设备；当前轮次结束后，点击发送才会提交。' :
      '键盘回车即发送；输入法选字不会发送。';
  }

  function showClaudeDialog(id) {
    const dialog = $(id);
    if (!dialog) return false;
    globalThis.AImixUIShell?.mount(document, window)?.closeNavigation(false);
    if (!dialog.open) {
      if (typeof dialog.showModal === 'function') dialog.showModal();
      else { dialog.hidden = false; dialog.setAttribute('open', ''); }
    }
    return true;
  }

  function hideClaudeDialog(id) {
    const dialog = $(id);
    if (typeof dialog?.close === 'function') dialog.close();
    else { dialog?.removeAttribute?.('open'); if (dialog) dialog.hidden = true; }
  }

  function usagePanel(session) { return globalThis.AImixBridge.claudeUsagePanel?.(session?.control?.panel) || null; }


  function renderClaudeShortcuts(profile, session) {
    const available = claudeDirect(profile);
    const ready = available && session?.transport === 'live' && !session.syncing && session.instanceId === bridge?.instanceId && gatewayExitState === 'idle';
    const panel = usagePanel(session);
    if ($('claude-usage-open')) {
      $('claude-usage-open').hidden = !available;
      $('claude-usage-open').textContent = panel ? '返回额度面板' : '查看额度';
      $('claude-usage-open').disabled = !available || !session || !bridge || gatewayExitState !== 'idle' ||
        (session.capabilities?.usageRead !== true && (!ready || session.actionBusy || session.sending ||
          (!panel && session.capabilities?.command !== true && !['command', 'close-panel'].includes(session.palRequest?.action))));
    }
    if ($('claude-context-open')) {
      $('claude-context-open').hidden = !available;
      $('claude-context-open').disabled = !bridge || gatewayExitState !== 'idle' || session?.capabilities?.contextRead !== true;
    }
    if ($('claude-projects-open')) {
      $('claude-projects-open').hidden = !available;
      $('claude-projects-open').disabled = !ready || session.actionBusy || session.sending || !bridge?.claudeProjects;
    }
    if ($('claude-effort-open')) {
      $('claude-effort-open').hidden = !available;
      $('claude-effort-open').disabled = !ready || session.actionBusy || session.sending || (session.capabilities?.command !== true && session.capabilities?.confirmEffort !== true);
      $('claude-effort-open').textContent = '思考强度' + (session?.control?.effort?.confirmed ? ' · ' + session.control.effort.level : '');
    }
    if ($('claude-resume-here')) {
      $('claude-resume-here').hidden = !(productionMode() && claudeResumeAvailable(profile));
      $('claude-resume-here').disabled = !bridge || gatewayExitState !== 'idle' || claudeResumeBusy || applicationBusy;
    }
    if ($('claude-window-close-open')) {
      // Offered for any running window, including one whose connection check
      // failed: closing it needs only the exact bound process identity.
      $('claude-window-close-open').hidden = !(productionMode() && claudeConsoleSource(profile) && profile.window?.running === true);
      $('claude-window-close-open').disabled = !bridge || gatewayExitState !== 'idle' || claudeWindowCloseBusy || applicationBusy;
    }
    renderClaudeWindowClose();
    renderClaudeUsage();
    renderClaudeContext();
    renderClaudeProjects();
  }

  function openClaudeWindowClose(profileId = current) {
    const profile = profileFor(profileId);
    if (!productionMode() || !bridge || gatewayExitState !== 'idle' || claudeWindowCloseBusy || applicationBusy || !claudeConsoleSource(profile) || profile.window?.running !== true) return;
    claudeWindowCloseTarget = { profileId: profile.id, instanceId: bridge.instanceId };
    const shortId = (profile.windowId || profile.window?.id || '').slice(-6);
    $('claude-window-close-title').textContent = '关闭这个 ' + toolName(profile) + ' 窗口？';
    $('claude-window-close-target').textContent = [claudeProjectName(profile), shortId ? '窗口 ' + shortId : ''].filter(Boolean).join(' · ');
    $('claude-window-close-status').textContent = profile.executionStatus === 'busy' ? '这个窗口正在工作，关闭会中止当前任务。' : '';
    renderClaudeWindowClose();
    showClaudeDialog('claude-window-close-dialog');
    // It names one window; while that window is being closed the dialog stays.
    dialogs.opened('claude-window-close-dialog', { profileId: profile.id, dismiss: () => {
      if (!claudeWindowCloseTarget) return;
      if (claudeWindowCloseBusy) return false;
      cancelClaudeWindowClose();
    } });
  }
  function cancelClaudeWindowClose() {
    if (claudeWindowCloseBusy) return;
    claudeWindowCloseTarget = null; hideClaudeDialog('claude-window-close-dialog');
  }
  function renderClaudeWindowClose() {
    const target = claudeWindowCloseTarget;
    if (!target || !$('claude-window-close-dialog')) return;
    const valid = target.instanceId === bridge?.instanceId && profileFor(target.profileId)?.window?.running === true && gatewayExitState === 'idle';
    $('claude-window-close-submit').disabled = !valid || claudeWindowCloseBusy;
    $('claude-window-close-submit').textContent = claudeWindowCloseBusy ? '正在关闭…' : '关闭这个窗口';
    $('claude-window-close-cancel').disabled = claudeWindowCloseBusy; $('claude-window-close-x').disabled = claudeWindowCloseBusy;
  }
  async function submitClaudeWindowClose() {
    const target = claudeWindowCloseTarget;
    if (!target || claudeWindowCloseBusy || applicationBusy || target.instanceId !== bridge?.instanceId || $('claude-window-close-submit').disabled) return;
    const account = claudeAccount(profileFor(target.profileId));
    claudeWindowCloseBusy = true; renderClaudeWindowClose(); renderControls();
    $('claude-window-close-status').textContent = '正在关闭这个原窗口…';
    let closed = false;
    try {
      const result = await bridge.closeClaudeWindow(target.profileId, crypto.randomUUID());
      closed = true; claudeWindowCloseTarget = null; hideClaudeDialog('claude-window-close-dialog');
      notify(result.code === 'WINDOW_ALREADY_CLOSED' ? '这个窗口已经关闭。' : '已关闭这个窗口，其他窗口不受影响。');
    } catch (error) {
      if (handleDeviceAuth(error)) return;
      $('claude-window-close-status').textContent = error.uncertain ? '关闭结果待核对，请刷新窗口列表；不会自动重试。' : error.message;
    } finally { claudeWindowCloseBusy = false; renderClaudeWindowClose(); renderControls(); }
    if (!closed) return;
    await refreshApplications({ refreshProfiles: true });
    // Leave the closed window for another running window of the same account.
    if (current === target.profileId) {
      const next = profiles.find(profile => claudeAccount(profile) === account && runningClaudeWindow(profile) && profile.id !== target.profileId);
      selectProfile(next?.id || preferredProfile(profiles.filter(profile => selectableProfile(profile) && profile.id !== target.profileId)));
    }
  }











  let codexUsageBusy = false;
  async function refreshCodexUsage() {
    if (!bridge?.codexUsage || codexUsageBusy || gatewayExitState !== 'idle') return;
    codexUsageBusy = true; $('codex-usage-refresh').disabled = true;
    $('codex-usage-status').textContent = '正在读取当前 Codex 账号额度…';
    try {
      const result = await bridge.codexUsage();
      $('codex-usage-windows').replaceChildren();
      if (!result.available) { $('codex-usage-status').textContent = '暂时无法读取额度' + (result.errorCode ? '（' + result.errorCode + '）' : '') + '，可稍后刷新。'; return; }
      $('codex-usage-status').textContent = result.windows.length ? '这是当前账号共享的额度，查看不会影响正在进行的任务。' : '原 Codex 暂未返回额度窗口，未按零额度显示。';
      for (const item of result.windows) {
        const card = make('section', 'claude-usage-window'); card.append(make('h3', '', [item.groupLabel, item.label].filter(Boolean).join(' · ') || '额度'));
        const value = make('div', 'claude-usage-value');
        value.append(make('strong', '', item.remainingPercent === null ? '暂不可用' : String(Math.round(item.remainingPercent * 100) / 100) + '%'));
        if (item.remainingPercent !== null) value.append(make('span', '', '剩余'));
        card.append(value);
        if (item.remainingPercent !== null) {
          const meter = make('div', 'claude-usage-meter'), fill = make('span'); fill.style.width = item.remainingPercent + '%';
          meter.setAttribute('role', 'progressbar'); meter.setAttribute('aria-label', '剩余额度'); meter.setAttribute('aria-valuemin', '0'); meter.setAttribute('aria-valuemax', '100'); meter.setAttribute('aria-valuenow', String(item.remainingPercent)); meter.append(fill); card.append(meter);
        }
        card.append(make('p', '', item.resetsAt ? '重置：' + new Date(item.resetsAt).toLocaleString('zh-CN', { hour12: false }) : '重置时间暂不可用'));
        $('codex-usage-windows').append(card);
      }
      $('codex-usage-captured').textContent = result.checkedAt ? '采集于 ' + new Date(result.checkedAt).toLocaleString('zh-CN', { hour12: false }) : '';
    } catch (error) {
      if (!handleDeviceAuth(error)) { $('codex-usage-windows').replaceChildren(); $('codex-usage-status').textContent = error.message; }
    } finally { codexUsageBusy = false; $('codex-usage-refresh').disabled = gatewayExitState !== 'idle'; }
  }

  // Workbench tools: system status, quota overview, project changes,
  // attachments. Every read here is started by the user.
  const localTime = value => value ? new Date(value).toLocaleString('zh-CN', { hour12: false }) : '—';
  const elapsed = seconds => seconds >= 86400 ? Math.floor(seconds / 86400) + ' 天 ' + Math.floor(seconds % 86400 / 3600) + ' 小时' :
    seconds >= 3600 ? Math.floor(seconds / 3600) + ' 小时 ' + Math.floor(seconds % 3600 / 60) + ' 分钟' : Math.max(1, Math.floor(seconds / 60)) + ' 分钟';
  const SERVICE_NAMES = { bridge: '本机工作台', gateway: '安全网关', frpc: '公网通道' };
  const SERVICE_STATES = { listening: '运行中', running: '运行中', starting: '正在启动', 'start-failed': '启动失败', stopped: '已停止', stopping: '正在停止', unknown: '未知' };
  const SYSTEM_ALERTS = {
    'certificate-expiring': item => '公网证书将在 ' + item.remainingHours + ' 小时内到期，自动续期还没有成功。',
    'certificate-unavailable': () => '无法读取公网证书。',
    'renewal-failed': item => '最近一次自动续期失败' + (item.errorCode ? '（' + item.errorCode + '）' : '') + '，当前证书仍在使用。',
    'runtime-unavailable': () => '远程守护程序的状态记录不可用。',
    'runtime-stale': () => '远程守护程序超过 2 分钟没有更新状态。'
  };
  let systemStatusBusy = false;
  async function refreshSystemStatus() {
    if (!bridge?.systemStatus || systemStatusBusy || gatewayExitState !== 'idle') return;
    systemStatusBusy = true; $('system-status-refresh').disabled = true; $('system-status-summary').textContent = '正在读取…';
    try {
      const status = await bridge.systemStatus();
      const alerts = status.alerts.map(item => SYSTEM_ALERTS[item.code]?.(item) ||
        (item.code.startsWith('service-') ? (SERVICE_NAMES[item.code.slice(8)] || item.code.slice(8)) + '：' + (SERVICE_STATES[item.state] || item.state || '未知') + '。' : item.code));
      $('system-status-summary').textContent = alerts.length ? alerts.join(' ') : '一切正常。';
      $('system-status-summary').classList.toggle('system-status-warning', alerts.length > 0);
      const rows = [];
      const row = (term, value) => { const item = make('div'); item.append(make('dt', '', term), make('dd', '', value)); rows.push(item); };
      for (const service of status.services) row(SERVICE_NAMES[service.id], (SERVICE_STATES[service.state] || service.state) + (service.failures ? ' · 已重启 ' + service.failures + ' 次' : ''));
      row('公网证书', status.certificate.expiresAt ? '到期 ' + localTime(status.certificate.expiresAt) + (status.certificate.remainingHours !== null ? ' · 剩余约 ' + status.certificate.remainingHours + ' 小时' : '') : '无法读取');
      row('自动续期', status.renewal ? ({ ok: '正常', running: '正在检查', error: '失败' }[status.renewal.state] || status.renewal.state) + ' · 上次成功 ' + localTime(status.renewal.lastSuccess) : '暂无记录');
      row('工作台', [status.version ? '版本 ' + status.version : '', status.uptimeSeconds !== null ? '已运行 ' + elapsed(status.uptimeSeconds) : ''].filter(Boolean).join(' · ') || '—');
      $('system-status-list').replaceChildren(...rows);
      $('system-status-checked').textContent = status.checkedAt ? '读取于 ' + localTime(status.checkedAt) : '';
    } catch (error) {
      if (!handleDeviceAuth(error)) { $('system-status-list').replaceChildren(); $('system-status-summary').textContent = error.message; }
    } finally { systemStatusBusy = false; $('system-status-refresh').disabled = gatewayExitState !== 'idle'; }
  }

  const QUOTA_LOW_PERCENT = 10;
  let quotaOverviewBusy = false;
  function quotaCard(item) {
    const resetAt = item.resetsAt ?? item.resetAt ?? null, low = item.remainingPercent !== null && item.remainingPercent <= QUOTA_LOW_PERCENT;
    const card = make('section', 'claude-usage-window' + (low ? ' quota-low' : ''));
    card.append(make('h3', '', [item.groupLabel, item.label].filter(Boolean).join(' · ') || '额度'));
    const value = make('div', 'claude-usage-value');
    value.append(make('strong', '', item.remainingPercent === null ? '暂不可用' : String(Math.round(item.remainingPercent * 10) / 10) + '%'));
    if (item.remainingPercent !== null) value.append(make('span', '', '剩余'));
    card.append(value);
    if (item.remainingPercent !== null) {
      const meter = make('div', 'claude-usage-meter'), fill = make('span'); fill.style.width = item.remainingPercent + '%';
      meter.setAttribute('role', 'progressbar'); meter.setAttribute('aria-label', '剩余额度'); meter.setAttribute('aria-valuemin', '0'); meter.setAttribute('aria-valuemax', '100'); meter.setAttribute('aria-valuenow', String(item.remainingPercent));
      meter.append(fill); card.append(meter);
    }
    card.append(make('p', '', resetAt ? '重置：' + localTime(resetAt) : '重置时间暂不可用'));
    if (low && resetAt && resetAt > Date.now()) card.append(make('p', 'quota-low-note', '额度不足，重置时会推送提醒。'));
    return card;
  }
  function quotaSource(account) {
    if (account === 'codex') return profiles.some(profile => codexDesktop(profile) && !codexDesktopStopped(profile)) ? () => bridge.codexUsage() : null;
    const window = profiles.find(profile => claudeAccount(profile) === account && claudeDirect(profile) && profile.window?.running === true && profile.capabilities?.usageRead === true);
    return window ? () => bridge.claudeUsage(window.id) : null;
  }
  function appendQuotaTransferAction(section, account, result) {
    if (!bridge?.transfer?.available || !result.windows?.some(item => Number.isFinite(item.remainingPercent) && item.remainingPercent <= 0)) return;
    const candidates = profiles.filter(profile => transferSourceAvailable(profile) && (account === 'codex' ? codexDesktop(profile) : claudeAccount(profile) === account));
    const selected = candidates.find(profile => profile.id === current), choices = selected ? [selected] : candidates.slice(0, 8);
    for (const profile of choices) {
      const button = make('button', '', '转交' + (choices.length > 1 ? '「' + (claudeAccount(profile) ? claudeProjectName(profile) : profile.sessionName || profile.label) + '」' : '任务'));
      button.type = 'button'; button.dataset.transferSource = profile.id;
      button.addEventListener('click', () => {
        for (const id of ['quota-overview-dialog', 'claude-usage-dialog', 'codex-usage-dialog']) hideClaudeDialog(id);
        void openTransfer(profile.id);
      });
      section.append(button);
    }
  }
  async function refreshQuotaOverview() {
    if (!bridge || quotaOverviewBusy || gatewayExitState !== 'idle') return;
    quotaOverviewBusy = true; $('quota-overview-refresh').disabled = true; $('quota-overview-status').textContent = '正在读取账号额度…';
    try {
      const sections = await Promise.all([['codex', 'Codex'], ...visibleClaudeAccounts()].map(async ([account, name]) => {
        const section = make('section', 'quota-account'); section.append(make('h3', 'quota-account-name', name));
        const read = quotaSource(account);
        if (!read) { section.append(make('p', 'claude-dialog-note', '没有正在运行、可读取额度的窗口。')); return section; }
        try {
          const result = await read();
          if (!result.available) { section.append(make('p', 'claude-dialog-note', '暂时无法读取' + (result.errorCode ? '（' + result.errorCode + '）' : '') + '，可稍后刷新。')); return section; }
          const grid = make('div', 'claude-usage-windows'); grid.append(...result.windows.map(quotaCard)); section.append(grid);
          appendQuotaTransferAction(section, account, result);
          if (result.stale) section.append(make('p', 'claude-dialog-note', '显示的是本机最近一次记录的额度。'));
        } catch (error) { if (!handleDeviceAuth(error)) section.append(make('p', 'claude-dialog-note', error.message)); }
        return section;
      }));
      $('quota-overview-list').replaceChildren(...sections);
      $('quota-overview-status').textContent = '读取于 ' + localTime(Date.now()) + '。';
    } finally { quotaOverviewBusy = false; $('quota-overview-refresh').disabled = gatewayExitState !== 'idle'; }
  }

  const CHANGE_LABELS = { M: '修改', A: '新增', D: '删除', R: '重命名', C: '复制', U: '冲突', T: '类型变化', '?': '未跟踪', '!': '已忽略' };
  let projectChangesTarget = null, projectChangesBusy = false;
  function projectChangesAvailable(profile) {
    return productionMode() && ((claudeConsoleSource(profile) && profile.window?.running === true) || (codexDesktop(profile) && profile.protected !== true));
  }
  function renderDiff(text) {
    const fragment = document.createDocumentFragment();
    for (const line of text.split('\n').slice(0, 6000)) {
      const kind = line.startsWith('+++') || line.startsWith('---') ? 'meta' : line.startsWith('+') ? 'add' : line.startsWith('-') ? 'del' : line.startsWith('@@') ? 'hunk' : line.startsWith('diff ') ? 'file' : '';
      fragment.append(make('span', kind ? 'diff-' + kind : '', line + '\n'));
    }
    $('project-changes-diff').replaceChildren(fragment);
  }
  async function refreshProjectChanges() {
    const target = projectChangesTarget;
    if (!target || !bridge?.projectChanges || projectChangesBusy || gatewayExitState !== 'idle') return;
    projectChangesBusy = true; $('project-changes-refresh').disabled = true; $('project-changes-status').textContent = '正在读取项目改动…';
    const clear = () => { $('project-changes-files').replaceChildren(); $('project-changes-diff').replaceChildren(); $('project-changes-diff-details').hidden = true; };
    try {
      const result = await bridge.projectChanges(target);
      if (projectChangesTarget !== target) return;
      $('project-changes-project').textContent = result.root || result.projectPath || '项目';
      if (!result.available) { clear(); $('project-changes-status').textContent = '暂时无法读取' + (result.errorCode ? '（' + result.errorCode + '）' : '') + '。'; return; }
      if (!result.repository) { clear(); $('project-changes-status').textContent = '这个项目还不是 git 仓库，没有可显示的改动。'; return; }
      const branch = result.branch.replace(/\.\.\..*$/, '');
      $('project-changes-status').textContent = (branch ? '分支 ' + branch + ' · ' : '') +
        (result.files.length ? result.files.length + (result.filesTruncated ? '+' : '') + ' 个文件有改动' : '工作区没有未提交的改动') + '。';
      $('project-changes-files').replaceChildren(...result.files.map(file => {
        const item = make('li', 'project-change'), key = file.status[0] !== ' ' ? file.status[0] : file.status[1];
        item.append(make('span', 'project-change-kind change-' + (CHANGE_LABELS[key] ? key.replace('?', 'untracked').replace('!', 'ignored') : 'other'), CHANGE_LABELS[key] || file.status.trim()),
          make('span', 'project-change-path', file.from ? file.from + ' → ' + file.path : file.path));
        return item;
      }));
      renderDiff(result.diff + (result.diffTruncated ? '\n…（差异过长，只显示前 256 KB）' : ''));
      $('project-changes-diff-details').hidden = !result.diff;
    } catch (error) {
      if (!handleDeviceAuth(error) && projectChangesTarget === target) { clear(); $('project-changes-status').textContent = error.message; }
    } finally {
      projectChangesBusy = false; $('project-changes-refresh').disabled = gatewayExitState !== 'idle'; renderControls();
      // Opened for another conversation while this read ran: that read was
      // refused as busy, so it runs now instead of leaving the old status.
      if (projectChangesTarget && projectChangesTarget !== target) void refreshProjectChanges();
    }
  }
  function openProjectChanges() {
    if (!projectChangesAvailable(profileFor(current)) || !showClaudeDialog('project-changes-dialog')) return;
    projectChangesTarget = current; $('project-changes-project').textContent = claudeProjectName(profileFor(current));
    // A late answer for this project is ignored once the target is cleared.
    dialogs.opened('project-changes-dialog', { profileId: current, dismiss: () => {
      if (projectChangesTarget === null) return;
      projectChangesTarget = null; hideClaudeDialog('project-changes-dialog');
    } });
    void refreshProjectChanges();
  }

  // The composer sends to an original AI: a running Claude window or a Codex thread.
  function composerTarget(profile) {
    return productionMode() && ((claudeDirect(profile) && profile.window?.running === true) || (codexDesktop(profile) && profile.protected !== true && !codexDesktopStopped(profile)));
  }
  let attachmentBusy = false;
  // Photos are downscaled on the phone so an upload stays small on the relay.
  async function shrinkImage(file) {
    if (!/^image\/(jpeg|png|webp)$/.test(file.type) || typeof createImageBitmap !== 'function') return file;
    let bitmap;
    try { bitmap = await createImageBitmap(file); } catch { return file; }
    try {
      const scale = Math.min(1, 1600 / Math.max(bitmap.width, bitmap.height));
      if (scale === 1 && file.size <= 1536 * 1024) return file;
      const canvas = document.createElement('canvas'); canvas.width = Math.max(1, Math.round(bitmap.width * scale)); canvas.height = Math.max(1, Math.round(bitmap.height * scale));
      const context = canvas.getContext('2d'); context.fillStyle = '#ffffff'; context.fillRect(0, 0, canvas.width, canvas.height);
      context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.85));
      return blob && blob.size < file.size ? blob : file;
    } finally { bitmap.close?.(); }
  }
  async function attachFile(file) {
    const id = current, profile = profileFor(id), session = sessions.get(id);
    if (!file || attachmentBusy || !session || !composerTarget(profile) || !bridge?.uploadAttachment) return;
    const instanceId = session.instanceId, conversationId = session.conversationId;
    attachmentBusy = true; renderControls(); notify('正在上传附件…');
    try {
      const upload = await shrinkImage(file);
      const name = upload === file ? file.name : (file.name || 'photo').replace(/\.[^.]*$/, '') + '.jpg';
      if (upload.size > 4 * 1024 * 1024) throw new Error('附件不能超过 4 MB。');
      const saved = await bridge.uploadAttachment(upload, name);
      // A window ID survives /resume; only the original conversation may
      // receive this attachment. Never write through a retired session.
      if (sessions.get(id) !== session || session.conversationId !== conversationId ||
          session.instanceId !== instanceId || bridge.instanceId !== instanceId || gatewayExitState !== 'idle') {
        notify('附件已保存，但原会话已变化，未插入输入框：' + saved.path); return;
      }
      const line = '[附件] ' + saved.path;
      const draft = current === id ? $('prompt').value : session.draft || '';
      // Preserve edits made during the upload. Claude accepts a single line;
      // only the separator we add differs, never the user's existing text.
      const next = draft ? draft + (claudeDirect(profile) ? ' ' : '\n') + line : line;
      // The same ceiling as the input box itself (4000 for a controllable
      // conversation), so a path that fits in the box is not refused here.
      if (next.length > (controlAvailable(profileFor(id)) ? 4000 : 2000)) { notify('附件已保存，但输入框已满，未插入路径：' + saved.path); return; }
      session.draft = next; saveDraft(session);
      if (current === id) { $('prompt').value = next; $('prompt').dispatchEvent(new Event('input', { bubbles: true })); }
      notify('附件已保存到电脑，路径已填入输入框：' + saved.name);
    } catch (error) { if (!handleDeviceAuth(error)) notify(error.message); }
    finally { attachmentBusy = false; renderControls(); }
  }

  function renderWorkbenchTools(profile) {
    const idle = Boolean(bridge) && gatewayExitState === 'idle';
    if ($('workspace-tools')) $('workspace-tools').hidden = !productionMode();
    for (const id of ['system-status-open', 'quota-overview-open']) if ($(id)) $(id).disabled = !idle;
    if ($('project-changes-open')) { $('project-changes-open').hidden = !projectChangesAvailable(profile); $('project-changes-open').disabled = !idle || projectChangesBusy; }
    if ($('attach-file')) { $('attach-file').hidden = !composerTarget(profile); $('attach-file').disabled = !idle || attachmentBusy || $('prompt').disabled; }
  }

  let effortTarget = null;
  function openClaudeEffort() {
    const session = sessions.get(current);
    if (!claudeDirect(profileFor(current)) || !session || session.actionBusy || (session.capabilities?.command !== true && session.capabilities?.confirmEffort !== true)) return;
    effortTarget = { id: current, instanceId: session.instanceId };
    dialogs.opened('claude-effort-dialog', { profileId: current, dismiss: () => {
      if (!effortTarget) return;
      hideClaudeDialog('claude-effort-dialog'); effortTarget = null;
    } });
    const effort = session.control?.effort;
    const confirmation = effort?.confirmationRequired === true && session.capabilities?.confirmEffort === true;
    $('claude-effort-level').value = confirmation ? effort.requestedLevel || effort.level : effort?.confirmed ? effort.level : 'max';
    $('claude-effort-level').disabled = confirmation;
    $('claude-effort-submit').textContent = confirmation ? '确认 ' + $('claude-effort-level').value + ' 并继续' : '应用到当前 Claude';
    $('claude-effort-status').textContent = confirmation ? '原 Claude 正等待确认这次强度切换。继续只确认原请求，不重复执行命令。' : effort?.confirmed ? '当前已确认：' + effort.level : '当前强度尚未读取。选择后由原 CLI 确认。';
    $('claude-effort-submit').disabled = false;
    showClaudeDialog('claude-effort-dialog');
  }
  async function changeClaudeEffort(level, commandText) {
    const target = effortTarget, id = target?.id, session = sessions.get(id);
    const confirmation = session?.capabilities?.confirmEffort === true && session.control?.effort?.confirmationRequired === true;
    if (!target || current !== id || target.instanceId !== bridge?.instanceId || !session || session.actionBusy || session.sending ||
        session.transport !== 'live' || session.syncing || (!confirmation && session.capabilities?.command !== true) || !['low', 'medium', 'high', 'xhigh', 'max', 'auto'].includes(level)) return;
    // A pending confirmation can only confirm the level the original command
    // asked for. A different level typed meanwhile is never confirmed in its place.
    const pendingLevel = session.control?.effort?.requestedLevel;
    if (confirmation && pendingLevel && level !== pendingLevel) {
      $('claude-effort-status').textContent = '原 Claude 正在等待确认 /effort ' + pendingLevel + '。请先确认或在电脑上取消这一档，未改成 ' + level + '。';
      return;
    }
    const requestId = crypto.randomUUID(), instanceId = session.instanceId, version = ++session.palVersion;
    const action = confirmation ? 'confirm-effort' : 'command';
    const request = { action, command: 'effort', requestId, state: 'submitting' };
    const valid = () => instanceId === bridge.instanceId && instanceId === session.instanceId && version === session.palVersion;
    session.palRequest = request; session.actionBusy = true; session.error = ''; session.codexRecovery = null;
    $('claude-effort-submit').disabled = true; $('claude-effort-status').textContent = '正在原 Claude 设置 /effort ' + level + '…'; renderControls();
    try {
      const result = await bridge.action(id, action, confirmation ? { requestId, effortRequestId: session.control.effort.requestId } : { command: 'effort', level, requestId }, instanceId);
      if (!valid()) return;
      applyProfileState(id, result);
      if (result.applied !== true) {
        request.state = 'rejected'; session.error = result.effortError || '当前 Claude 未接受此强度。';
        $('claude-effort-status').textContent = session.error; return;
      }
      const confirmed = session.control?.effort;
      if (!confirmed?.confirmed) throw new globalThis.AImixBridge.BridgeError('未收到原 CLI 的强度确认，请先同步状态。', { uncertain: true });
      request.state = 'confirmed'; session.controlConnectionUnknown = false;
      $('claude-effort-status').textContent = '已设置为 ' + confirmed.level + (confirmed.limited ? '（当前模型限制了所选档位）' : '') + (confirmed.sessionOnly ? ' · 仅本次会话' : '');
      if (commandText && session.draft === commandText) { session.draft = ''; if (current === id) $('prompt').value = ''; saveDraft(session); }
    } catch (error) {
      if (handleDeviceAuth(error) || !valid()) return;
      request.state = error.uncertain ? 'unknown' : 'rejected'; session.error = error.message;
      if (error.uncertain) session.controlConnectionUnknown = true;
      $('claude-effort-status').textContent = error.message;
    } finally {
      if (valid()) { session.actionBusy = false; $('claude-effort-submit').disabled = session.control?.state !== 'ready'; }
      renderControls();
    }
  }

  async function performClaudePanelAction(action, commandText) {
    const target = claudeUsageTarget, id = target?.profileId, session = sessions.get(id);
    if (!target || !session || session.actionBusy || session.sending || claudeUsageBusy || gatewayExitState !== 'idle' || target.instanceId !== bridge.instanceId) return;
    const instanceId = session.instanceId, version = ++session.palVersion, requestId = crypto.randomUUID();
    const panelRequestId = usagePanel(session)?.requestId;
    const request = { action, requestId, state: 'submitting', ...(typeof commandText === 'string' ? { text: commandText } : {}) };
    const body = action === 'command' ? { command: 'usage', requestId } : { requestId, panelRequestId };
    const valid = () => instanceId === bridge.instanceId && instanceId === session.instanceId && version === session.palVersion;
    session.palRequest = request; session.actionBusy = true; session.error = ''; session.codexRecovery = null;
    claudeUsageBusy = true; claudeUsageOwner = requestId; target.error = ''; target.activity = action === 'command' ? '正在原 Claude 终端打开 /usage…' : '正在关闭原额度面板…'; renderControls();
    let reread = false;
    try {
      const result = await bridge.action(id, action, body, instanceId);
      if (!valid()) { reconcileInstance(bridge.instanceId); return; }
      applyProfileState(id, result); setSourceStatus(session, result.executionStatus || result.sourceStatus); setStatus(session, result.status);
      const panel = usagePanel(session);
      const confirmed = action === 'command' ? panel?.requestId === requestId && panel.state === 'open' : !panel && session.control.state === 'ready';
      if (!confirmed) throw new globalThis.AImixBridge.BridgeError('原终端面板状态尚未确认，没有自动重试。', { uncertain: true });
      request.state = 'confirmed'; session.error = '';
      if (action === 'command' && typeof commandText === 'string' && session.draft === commandText) {
        session.draft = ''; if (current === id && $('prompt').value === commandText) $('prompt').value = '';
      }
      if (action === 'close-panel') { session.palRequest = null; hideClaudeDialog('claude-usage-dialog'); claudeUsageTarget = null; $('prompt')?.focus(); }
    } catch (error) {
      if (handleDeviceAuth(error)) return;
      if (!valid() || error.instanceChanged) { reconcileInstance(bridge.instanceId); return; }
      const uncertain = error.uncertain || /UNKNOWN|TIMEOUT|INDETERMINATE|PARTIAL/.test(error.code || '');
      request.state = uncertain ? 'unknown' : 'rejected'; session.error = error.message; target.error = error.message;
      if (uncertain) session.controlConnectionUnknown = true;
      reread = true;
    } finally {
      if (valid()) session.actionBusy = false;
      // A request whose conversation was replaced meanwhile (/resume, a new
      // service instance) still releases the dialog it locked, so the usage
      // dialog of the new conversation is not stuck on "busy".
      if (claudeUsageOwner === requestId) { claudeUsageBusy = false; claudeUsageOwner = null; }
      if (current === id && valid()) {
        if (reread) { closeConnection(); syncAndStream(id, ++generation); }
        renderControls();
      }
    }
  }

  function renderClaudeProjects() {
    if (!claudeProjectsTarget || !$('claude-projects-dialog')) return;
    const target = claudeProjectsTarget, session = sessions.get(target.profileId), profile = profileFor(target.profileId);
    $('claude-projects-account').textContent = profile?.label || 'Claude';
    $('claude-projects-note').textContent = '显示当前账号使用过的项目。进入所选项目会保留当前对话，并在原终端确认该目录的首次 Trust 提示。';
    const valid = session && target.instanceId === session.instanceId && target.instanceId === bridge?.instanceId;
    const ready = valid && gatewayExitState === 'idle' && session.transport === 'live' && !session.syncing;
    $('claude-projects-refresh').disabled = !ready || claudeProjectsBusy || session.actionBusy;
    $('claude-projects-close').disabled = claudeProjectsBusy && session?.actionBusy === true;
    if ($('claude-project-preview-submit')) $('claude-project-preview-submit').disabled = !ready || claudeProjectsBusy || session.actionBusy || session.capabilities?.previewProject !== true || session.capabilities?.selectProject !== true || session.palRequest?.state === 'unknown';
    if ($('claude-project-path')) $('claude-project-path').disabled = claudeProjectsBusy;
    const catalog = valid && claudeProjectsCatalog?.profileId === target.profileId && claudeProjectsCatalog.instanceId === target.instanceId ? claudeProjectsCatalog : null;
    $('claude-projects-status').textContent = target.error || (claudeProjectsBusy ? target.activity || '正在读取项目…' : !valid ? '连接实例已变化，请关闭并重新打开项目列表。' :
      catalog ? (catalog.truncated ? '显示有界读取到的最近项目，当前列表可能不完整。' : '当前目录：' + catalog.currentPath) : '尚未读取项目。');
    const list = $('claude-project-list'); list.replaceChildren();
    if (!catalog) return;
    const query = ($('claude-project-search')?.value || '').trim().toLocaleLowerCase();
    const items = catalog.projects.filter((project) => !query || (project.name + '\n' + project.path).toLocaleLowerCase().includes(query));
    if (!items.length) { list.append(make('p', 'claude-project-empty', query ? '没有匹配的项目。' : '当前账号尚无可显示的项目。')); return; }
    for (const project of items) {
      const card = make('section', 'claude-project');
      const heading = make('div', 'claude-project-heading');
      heading.append(make('strong', '', project.name));
      if (project.current) heading.append(make('span', 'claude-project-current', '当前项目'));
      card.append(heading, make('span', 'claude-project-path', project.path));
      if (!project.current) {
        const actions = make('div', 'claude-project-conversations');
        const button = make('button', 'claude-project-conversation', '进入此项目'); button.type = 'button'; button.dataset.projectId = project.id;
        button.disabled = !project.selectable || !ready || claudeProjectsBusy || session.actionBusy || session.sending || session.capabilities?.selectProject !== true || session.control?.state !== 'ready' || session.palRequest?.state === 'unknown';
        button.addEventListener('click', () => selectClaudeProject(project.id));
        actions.append(button); card.append(actions);
      }
      if (!project.selectable && project.blockedReason) card.append(make('p', 'claude-project-empty', project.blockedReason));
      list.append(card);
    }
  }

  async function refreshClaudeProjects() {
    const target = claudeProjectsTarget;
    if (!target || !bridge || claudeProjectsBusy || gatewayExitState !== 'idle') return;
    const version = ++claudeProjectsVersion;
    claudeProjectsController?.abort(); claudeProjectsController = new AbortController();
    const controller = claudeProjectsController;
    const valid = () => claudeProjectsTarget === target && version === claudeProjectsVersion && target.instanceId === bridge.instanceId;
    claudeProjectsBusy = true; target.error = ''; target.activity = '正在读取当前账号项目…'; renderClaudeProjects();
    try {
      const result = await bridge.claudeProjects(target.profileId, { signal: controller.signal });
      if (!valid()) return;
      claudeProjectsCatalog = result;
      const pathInput = $('claude-project-path');
      if (pathInput && !target.pathEdited && !pathInput.value && result.defaultPath) {
        pathInput.value = result.defaultPath;
        sessions.get(target.profileId).projectPathDraft = result.defaultPath;
        pathInput.focus(); pathInput.setSelectionRange?.(pathInput.value.length, pathInput.value.length);
      }
    } catch (error) {
      if (handleDeviceAuth(error)) return;
      if (valid()) { target.error = error.message; claudeProjectsCatalog = null; }
    } finally { if (valid()) { claudeProjectsBusy = false; claudeProjectsController = null; renderClaudeProjects(); } }
  }

  async function openClaudeProjects() {
    const profile = profileFor(current), session = sessions.get(current);
    if (!claudeDirect(profile) || !session || gatewayExitState !== 'idle' || session.transport !== 'live' || session.syncing || session.actionBusy) return;
    claudeProjectsTarget = { profileId: current, instanceId: session.instanceId, error: '', activity: '', pathEdited: Boolean(session.projectPathDraft) };
    // A project selection still running for this window keeps the dialog open.
    dialogs.opened('claude-projects-dialog', { profileId: current, dismiss: () => {
      if (!claudeProjectsTarget) return;
      closeClaudeProjects();
      return claudeProjectsTarget === null;
    } });
    claudeProjectsCatalog = null;
    if ($('claude-project-search')) $('claude-project-search').value = '';
    if ($('claude-project-path')) $('claude-project-path').value = session.projectPathDraft || '';
    if (!showClaudeDialog('claude-projects-dialog')) return;
    await refreshClaudeProjects();
  }

  function closeClaudeProjects() {
    if (claudeProjectsBusy && sessions.get(claudeProjectsTarget?.profileId)?.actionBusy) return;
    claudeProjectsVersion++; claudeProjectsController?.abort(); claudeProjectsController = null;
    claudeProjectsTarget = null; claudeProjectsCatalog = null; claudeProjectsBusy = false;
    hideClaudeDialog('claude-projects-dialog');
  }

  async function previewAndSelectClaudeProject() {
    const target = claudeProjectsTarget, session = sessions.get(target?.profileId);
    if (!target || !session || claudeProjectsBusy || session.actionBusy || gatewayExitState !== 'idle' || session.capabilities?.previewProject !== true || session.capabilities?.selectProject !== true) return;
    const path = $('claude-project-path')?.value || '';
    if (!path.trim()) { target.error = '请输入电脑上的完整项目路径。'; renderClaudeProjects(); return; }
    const version = ++claudeProjectsVersion;
    const valid = () => claudeProjectsTarget === target && version === claudeProjectsVersion && target.instanceId === bridge.instanceId;
    claudeProjectsBusy = true; target.error = ''; target.activity = '正在检查目标项目…'; renderClaudeProjects();
    let selected;
    try {
      selected = await bridge.previewClaudeProject(target.profileId, path);
      if (!valid()) return;
      const catalog = claudeProjectsCatalog || { profileId: target.profileId, instanceId: target.instanceId, currentPath: '', projects: [], truncated: false };
      claudeProjectsCatalog = { ...catalog, projects: [...catalog.projects.filter((entry) => entry.id !== selected.id), selected] };
      if ($('claude-project-search')) $('claude-project-search').value = '';
      if (selected.current) target.error = '当前已在此项目，无需切换。';
    } catch (error) {
      if (handleDeviceAuth(error)) return;
      if (valid()) target.error = error.message;
    } finally { if (valid()) { claudeProjectsBusy = false; renderClaudeProjects(); } }
    if (valid() && selected && !selected.current) await selectClaudeProject(selected.id);
  }

  async function selectClaudeProject(projectId) {
    const target = claudeProjectsTarget, id = target?.profileId, session = sessions.get(id);
    const selected = claudeProjectsCatalog?.projects.find((project) => project.id === projectId);
    if (!target || !session || !selected?.selectable || selected.current || session.actionBusy || session.sending || claudeProjectsBusy || gatewayExitState !== 'idle' || target.instanceId !== bridge.instanceId) return;
    if (session.capabilities?.selectProject !== true || session.control.state !== 'ready' || session.executionStatus !== 'idle' || session.palRequest?.state === 'unknown') return;
    const instanceId = session.instanceId, version = ++session.palVersion, requestId = crypto.randomUUID();
    const request = { action: 'select-project', requestId, state: 'submitting' };
    const valid = () => instanceId === bridge.instanceId && instanceId === session.instanceId && version === session.palVersion;
    session.palRequest = request; session.actionBusy = true; session.error = ''; session.codexRecovery = null;
    claudeProjectsBusy = true; target.error = ''; target.activity = '正在切换到 ' + selected.name + '…'; renderControls();
    let reread = false;
    try {
      const result = await bridge.action(id, 'select-project', { requestId, projectId, trustSelectedProject: true }, instanceId);
      if (!valid()) { reconcileInstance(bridge.instanceId); return; }
      applyProfileState(id, result); setSourceStatus(session, result.executionStatus || result.sourceStatus); setStatus(session, result.status);
      if (session.control?.state !== 'ready') throw new globalThis.AImixBridge.BridgeError('原终端项目切换结果尚未确认。', { uncertain: true });
      request.state = 'confirmed'; session.palRequest = null; session.error = '';
      session.controlNotice = '已切换到 ' + selected.name + '，保留原对话。';
      if (claudeProjectsTarget === target) { claudeProjectsBusy = false; closeClaudeProjects(); }
      reread = true;
    } catch (error) {
      if (handleDeviceAuth(error)) return;
      if (!valid() || error.instanceChanged) { reconcileInstance(bridge.instanceId); return; }
      const uncertain = error.uncertain || /UNKNOWN|TIMEOUT|INDETERMINATE|PARTIAL/.test(error.code || '');
      request.state = uncertain ? 'unknown' : 'rejected'; session.error = error.message; target.error = error.message;
      if (uncertain) session.controlConnectionUnknown = true;
      reread = true;
    } finally {
      if (valid()) { session.actionBusy = false; claudeProjectsBusy = false; }
      if (current === id && valid()) { if (reread) { closeConnection(); renderHistory(id); syncAndStream(id, ++generation); } renderControls(); }
    }
  }

  function emptyMessage(text) {
    $('conversation').replaceChildren(make('p', 'lab-empty', text));
  }

  function liveWindowPage(sequences, total, limit = PAGE_LIMIT) {
    const first = sequences[0] ?? null, last = sequences.at(-1) ?? null, earlier = Math.max(0, total - sequences.length);
    return { direction: 'latest', limit, total, returned: sequences.length, earlierCount: earlier, laterCount: 0,
      hasMore: earlier > 0, nextBefore: earlier && first !== null ? first : null, nextAfter: last ?? 0, firstSeq: first, lastSeq: last };
  }

  function installRecoveryWindow(session, history, initial) {
    let prefix = [];
    if (history.recovery.mode === 'delta' && !initial) {
      if (session.liveWindowExact) prefix = (session.liveSequences || []).filter(seq => seq <= history.recovery.after);
      else {
        const cached = [...session.events.keys()].filter(seq => seq <= history.recovery.after).sort((a, b) => b - a);
        let expected = history.recovery.after;
        for (const seq of cached) { if (seq !== expected || prefix.length >= PAGE_LIMIT) break; prefix.unshift(seq); expected--; }
      }
    }
    const count = Math.min(PAGE_LIMIT, history.page.total);
    session.liveSequences = count ? [...new Set([...prefix, ...history.events.map(event => event.seq)])].sort((a, b) => a - b).slice(-count) : [];
    session.liveWindowExact = true; session.liveWindowIncomplete = false;
    session.latestPage = history.recovery.mode === 'snapshot' ? { ...history.page } : liveWindowPage(session.liveSequences, history.page.total);
    if (!session.windowPinned) session.windowPage = session.latestPage;
  }

  // draw: false records a live event and its window bookkeeping but leaves the
  // single renderTimeline call to the caller; it then returns the follow state.
  function appendEvent(id, event, { scroll = true, render = true, draw = true } = {}) {
    const session = sessions.get(id);
    if (id !== current || !session || !event || event.sourceId !== id || !Number.isSafeInteger(event.seq) || event.seq < 0 || typeof event.text !== 'string') return;
    const cached = session.events.has(event.seq);
    if (cached && (!render || event.seq <= session.cursor)) return;
    session.cursor = Math.max(session.cursor, event.seq);
    if (!cached) {
    session.events.set(event.seq, event);
    const timeline = globalThis.AImixTimelineWindow;
    const key = timeline.rowKey(event);
    const previous = session.timelineRows.get(key);
    const row = timeline.mergeRow(previous, event, id);
    session.timelineRows.set(key, row);
    if (!previous || row.firstSeq !== previous.firstSeq) {
      if (previous) session.timelineOrder.splice(session.timelineOrder.indexOf(key), 1);
      let lower = 0, upper = session.timelineOrder.length;
      while (lower < upper) {
        const middle = (lower + upper) >> 1;
        if (session.timelineRows.get(session.timelineOrder[middle]).firstSeq <= row.firstSeq) lower = middle + 1;
        else upper = middle;
      }
      session.timelineOrder.splice(lower, 0, key);
    }
    }
    if (!render) return;
    const follow = scroll && nearConversationBottom();
    // A pin taken on the live window (a finger was down, or the reader paused
    // just above the end) must not outlive that pause. Historical pages stay.
    if (follow && session.windowPinned && session.livePinned && !session.liveWindowIncomplete) releaseLivePin(session);
    if (session.liveWindowExact && event.seq > (session.latestPage?.lastSeq ?? 0)) {
      session.liveSequences = [...new Set([...(session.liveSequences || []), event.seq])].sort((a, b) => a - b).slice(-PAGE_LIMIT);
      session.latestPage = liveWindowPage(session.liveSequences, Math.max(session.liveSequences.length, (session.latestPage?.total || 0) + 1));
      if (follow && !session.windowPinned) session.windowPage = session.latestPage;
    } else if (!session.liveWindowExact && follow && bridge?.historyPagination && session.windowPage) {
      const sequences = [...new Set([...(session.liveSequences || []), event.seq])].sort((a, b) => a - b).slice(-PAGE_LIMIT);
      session.liveSequences = sequences;
      const total = Math.max(sequences.length, session.windowPage.total + (event.seq > (session.windowPage.lastSeq || 0) ? 1 : 0));
      session.windowPage = { ...session.windowPage, direction: 'latest', total, firstSeq: sequences[0], lastSeq: sequences.at(-1),
        nextBefore: total > sequences.length ? sequences[0] : null, nextAfter: sequences.at(-1), earlierCount: Math.max(0, total - sequences.length), laterCount: 0 };
    }
    if (!follow && !session.windowPinned && session.visibleKeys.length) {
      session.windowPinned = true; session.livePinned = true;
      session.windowStartKey = session.visibleKeys[0];
      if (session.liveWindowExact) session.readingWindowKeys = [...session.visibleKeys];
    }
    if (!draw) return follow;
    renderTimeline(id, { follow });
    trimHistoryCache(session);
  }

  // Records that arrive in one burst are drawn once per frame instead of once
  // each. Without requestAnimationFrame, or while the page is not in front,
  // they are drawn as they arrive. A dropped batch is read again from the
  // cursor, which only advances when a record is actually applied.
  function queueLiveEvent(id, token, event) {
    if (typeof window.requestAnimationFrame !== 'function' || !foreground()) { flushLiveEvents(); appendEvent(id, event); connectionHealth?.markSynced(); return; }
    if (liveBatch && (liveBatch.id !== id || liveBatch.token !== token)) flushLiveEvents();
    if (!liveBatch) liveBatch = { id, token, events: [], frame: window.requestAnimationFrame(flushLiveEvents) };
    liveBatch.events.push(event);
  }
  function flushLiveEvents() {
    const batch = liveBatch; liveBatch = null;
    if (!batch) return;
    window.cancelAnimationFrame?.(batch.frame);
    if (!isActive(batch.id, batch.token)) return;
    let follow, applied = false;
    for (const event of batch.events) {
      const result = appendEvent(batch.id, event, { draw: false });
      if (result !== undefined) { follow = result; applied = true; }
    }
    if (applied) { renderTimeline(batch.id, { follow }); trimHistoryCache(sessions.get(batch.id)); }
    connectionHealth?.markSynced();
  }
  function discardLiveEvents() {
    const batch = liveBatch; liveBatch = null;
    if (batch) window.cancelAnimationFrame?.(batch.frame);
  }

  // Ends a pin that was taken on the live window. The newest rows are already
  // in memory from the stream, so showing them needs no request.
  function releaseLivePin(session) {
    session.windowPinned = false; session.livePinned = false;
    session.windowStartKey = null; session.readingWindowKeys = null;
    if (session.liveWindowExact && session.latestPage) session.windowPage = session.latestPage;
  }
  function liveWindowAvailable(session) {
    return Boolean(session && bridge?.historyPagination && session.liveWindowExact && session.latestPage && !session.liveWindowIncomplete &&
      session.historyReady && session.transport === 'live' && stream && !session.pageLoading && !session.syncing);
  }

  function resetTimeline(session) {
    session.timelineRows.clear();
    session.timelineOrder = [];
    session.renderedRows.clear();
    session.visibleKeys = [];
    session.windowPinned = false; session.livePinned = false;
    session.windowStartKey = null;
    session.loadMore = null;
    session.loadNewer = null;
    session.emptyNode = null;
    session.rowCosts = new Map();
    session.liveWindowExact = false; session.latestPage = null; session.readingWindowKeys = null; session.liveSequences = []; session.liveWindowIncomplete = false;
  }

  function trimHistoryCache(session) {
    // An older backend cannot retrieve a discarded prefix on demand. Preserve
    // its existing in-memory history and activity identity until it advertises
    // the paging contract; the deployed mobile backend opts into bounded caches.
    if (!bridge?.historyPagination) {
      session.cacheBytes = session.timelineOrder.reduce((sum, key) => sum + rowFootprint(session, session.timelineRows.get(key)), 0);
      return;
    }
    const protectedKeys = new Set(session.visibleKeys);
    const costs = session.rowCosts || (session.rowCosts = new Map());
    let bytes = 0, live = null;
    for (const key of session.timelineOrder) {
      const row = session.timelineRows.get(key);
      if (!row) continue;
      bytes += rowFootprint(session, row);
    }
    for (const key of [...session.timelineOrder]) {
      if (session.timelineRows.size <= CACHE_ROWS && bytes <= CACHE_BYTES) break;
      if (protectedKeys.has(key)) continue;
      // Once a row of the newest window has been dropped, only a fresh read
      // can show that window again; local resume is refused until then.
      if (session.liveWindowExact && !session.liveWindowIncomplete) {
        live ||= new Set(session.liveSequences || []);
        if (live.has(session.timelineRows.get(key)?.lastSeq)) session.liveWindowIncomplete = true;
      }
      bytes -= costs.get(key)?.bytes || 0;
      costs.delete(key); session.timelineRows.delete(key); session.renderedRows.delete(key); session.activities.delete(key); session.activityOpen.delete(key);
    }
    session.timelineOrder = session.timelineOrder.filter(key => session.timelineRows.has(key));
    // The merged row already retains firstSeq and older metadata. Raw duplicate
    // activity updates need not remain in memory after their newer state arrived.
    for (const [seq, event] of session.events) {
      const row = session.timelineRows.get(globalThis.AImixTimelineWindow.rowKey(event));
      if (!row || row.lastSeq !== seq) session.events.delete(seq);
    }
    while (session.events.size > CACHE_EVENTS) session.events.delete(session.events.keys().next().value);
    session.cacheBytes = bytes;
  }
  function rowFootprint(session, row) {
    const costs = session.rowCosts || (session.rowCosts = new Map());
    const previous = costs.get(row.key);
    if (!previous || previous.event !== row.event) costs.set(row.key, { event: row.event, bytes: JSON.stringify(row.event).length * 2 + 128 });
    return costs.get(row.key).bytes;
  }

  function restoreSessionReading(session) {
    const saved = session.restoreReadingPending;
    if (!saved) return;
    if (saved.followLatest) { session.restoreReadingPending = null; return; }
    const restored = $('conversation').aimixScroll?.restoreReading?.(saved);
    if (restored) session.restoreReadingPending = null;
  }

  // The rows a rendered window is chosen from: the cached rows, limited to the
  // page being read (or the live tail) while the exact live window is kept.
  function windowRows(session) {
    let rows = session.timelineOrder.map((key) => session.timelineRows.get(key));
    if (session.liveWindowExact) {
      const reading = session.windowPinned && session.readingWindowKeys ? new Set(session.readingWindowKeys) : null;
      const latest = new Set(session.liveSequences || []);
      rows = rows.filter(row => reading ? reading.has(row.key) : latest.has(row.lastSeq));
    }
    return rows;
  }
  // A window cut to the memory budget (see renderTimeline) leaves rows of the
  // same raw page in memory but not shown. Paging shows those rows first; the
  // raw page cursors would jump over them, and at the start or end of the
  // history they could never be reached. Returns the start key of that local
  // window, or null when the next rows must be read from the computer.
  function localWindowStart(session, direction) {
    const page = session.windowPage, filter = session.windowFilter;
    if (!page || !session.visibleKeys.length) return null;
    const rows = windowRows(session).filter(row => row && (filter === 'messages' ? row.type === 'message' : filter === 'activities' ? row.type === 'activity' : true));
    const first = rows.findIndex(row => row.key === session.visibleKeys[0]);
    const last = rows.findIndex(row => row.key === session.visibleKeys.at(-1));
    if (first < 0 || last < 0) return null;
    if (direction === 'newer') {
      const next = rows[last + 1];
      return next && Number.isSafeInteger(page.lastSeq) && next.lastSeq <= page.lastSeq ? next.key : null;
    }
    if (direction !== 'older' || first === 0 || !Number.isSafeInteger(page.firstSeq) || rows[first - 1].lastSeq < page.firstSeq) return null;
    // Walk back from the row above the window while the rows still fit in one rendered window.
    let start = first - 1, bytes = rowFootprint(session, rows[start]);
    while (start > 0 && first - start < PAGE_LIMIT && rows[start - 1].lastSeq >= page.firstSeq) {
      const cost = rowFootprint(session, rows[start - 1]);
      if (bytes + cost > CACHE_BYTES / 2) break;
      bytes += cost; start--;
    }
    return rows[start].key;
  }

  async function loadHistoryWindow(direction) {
    const id = current, session = sessions.get(id), token = generation;
    if (!session || session.pageLoading || session.syncing || gatewayExitState !== 'idle') return;
    cancelReadingRecovery(true);
    const request = ++session.pageRequest;
    const valid = () => isActive(id, token) && session.pageRequest === request && sessions.get(id) === session;
    if (!bridge.historyPagination) {
      const view = globalThis.AImixTimelineWindow.selectWindow(session.timelineOrder.map(key => session.timelineRows.get(key)), {
        filter: session.windowFilter, startKey: session.windowStartKey, pinned: session.windowPinned, expandBy: direction === 'older' ? PAGE_LIMIT : 0 });
      session.windowPinned = direction !== 'latest'; session.livePinned = false;
      session.windowStartKey = direction === 'newer' ? view.nextStartKey : view.startKey;
      renderTimeline(id, { follow: direction === 'latest', preserve: direction !== 'latest', reason: direction === 'latest' ? 'latest' : 'load-more' });
      trimHistoryCache(session); return;
    }
    const local = localWindowStart(session, direction);
    if (local) {
      session.windowPinned = true; session.livePinned = false; session.windowStartKey = local; session.restoreReadingPending = null;
      renderTimeline(id, { reason: 'load-more' });
      if (direction === 'newer') $('conversation').scrollTop = 0;
      else landOnPageEnd(session);
      trimHistoryCache(session); checkpointCurrent();
      return;
    }
    const visible = session.visibleKeys.map(key => session.timelineRows.get(key)).filter(Boolean);
    // A merged activity can start thousands of events before its latest state.
    // Only the raw response boundaries are valid pagination cursors; row
    // firstSeq/lastSeq would silently jump over the intermediate source pages.
    const before = session.windowPage?.firstSeq ?? (visible.length ? Math.min(...visible.map(row => row.firstSeq)) : null);
    const after = session.windowPage?.lastSeq ?? (visible.length ? Math.max(...visible.map(row => row.lastSeq)) : null);
    if (direction === 'older' && !Number.isSafeInteger(before)) return;
    if (direction === 'newer' && !Number.isSafeInteger(after)) return;
    session.pageLoading = true; renderTimeline(id, { preserve: true });
    try {
      const history = await bridge.history(id, direction === 'newer' ? after : 0,
        { limit: PAGE_LIMIT, ...(direction === 'older' ? { before } : direction === 'latest' ? { latest: true } : {}) });
      if (!valid()) return;
      if (reconcileInstance(history.instanceId) || resyncCodexHistorySource(session, history)) return;
      const coveredCursor = session.cursor;
      for (const event of history.events) appendEvent(id, event, { scroll: false, render: false });
      if (session.liveWindowExact && direction !== 'latest') session.cursor = coveredCursor;
      session.windowPage = history.page;
      if (direction === 'latest') session.liveSequences = history.events.map(event => event.seq);
      session.windowPinned = direction !== 'latest'; session.livePinned = false;
      if (session.liveWindowExact) {
        session.readingWindowKeys = direction === 'latest' ? null : [...new Set(history.events.map(event => globalThis.AImixTimelineWindow.rowKey(event)))];
        if (direction === 'latest') { session.latestPage = { ...history.page }; session.liveWindowIncomplete = false; }
      }
      session.windowStartKey = direction === 'latest' ? null : history.events.length ? globalThis.AImixTimelineWindow.rowKey(history.events[0]) : session.windowStartKey;
      session.restoreReadingPending = null;
      renderTimeline(id, { follow: direction === 'latest', reason: direction === 'latest' ? 'latest' : 'load-more' });
      if (direction === 'newer') $('conversation').scrollTop = 0;
      else if (direction === 'older') landOnPageEnd(session);
      trimHistoryCache(session); connectionHealth?.markSynced(); checkpointCurrent();
    } catch (error) {
      if (handleDeviceAuth(error)) return;
      if (valid()) { session.error = error.message; renderControls(); }
    } finally {
      session.pageLoading = false;
      if (valid()) renderTimeline(id, { preserve: true });
    }
  }

  function readingAnchor(container) {
    const fallback = { scrollTop: container.scrollTop, scrollHeight: container.scrollHeight };
    if (typeof container.getBoundingClientRect !== 'function') return fallback;
    const rows = Array.from(container.children || []).filter((node) => node.dataset?.rowKey && typeof node.getBoundingClientRect === 'function');
    const viewport = container.getBoundingClientRect();
    let lower = 0, upper = rows.length;
    while (lower < upper) {
      const middle = (lower + upper) >> 1;
      if (rows[middle].getBoundingClientRect().bottom <= viewport.top) lower = middle + 1;
      else upper = middle;
    }
    const node = rows[lower];
    return node ? { ...fallback, node, offset: node.getBoundingClientRect().top - viewport.top } : fallback;
  }

  function restoreReading(container, anchor, prepend = false) {
    if (anchor?.node?.parentNode === container) {
      container.scrollTop += anchor.node.getBoundingClientRect().top - container.getBoundingClientRect().top - anchor.offset;
    } else if (anchor) container.scrollTop = anchor.scrollTop + (prepend ? container.scrollHeight - anchor.scrollHeight : 0);
  }

  // An older page continues upward from what was being read, so it opens at
  // its end. The newer-records button under the last row keeps the view off
  // the exact bottom, which the shell reserves for following the live tail.
  function landOnPageEnd(session) {
    const container = $('conversation');
    const last = session.renderedRows.get(session.visibleKeys.at(-1))?.node;
    if (last?.parentNode === container && typeof last.getBoundingClientRect === 'function' && typeof container.getBoundingClientRect === 'function') {
      container.scrollTop += last.getBoundingClientRect().bottom - container.getBoundingClientRect().bottom;
    } else container.scrollTop = Math.max(0, container.scrollHeight - container.clientHeight - 1);
  }

  function reconcileTimelineNodes(container, nodes) {
    if (typeof container.insertBefore !== 'function') { container.replaceChildren(...nodes); return; }
    const desired = new Set(nodes);
    for (const node of Array.from(container.childNodes || container.children)) if (!desired.has(node)) node.remove();
    let cursor = container.firstChild;
    for (const node of nodes) {
      if (cursor === node) cursor = cursor.nextSibling;
      else container.insertBefore(node, cursor);
    }
    while (cursor) { const next = cursor.nextSibling; cursor.remove(); cursor = next; }
  }

  function renderTimeline(id, { follow = false, preserve = false, reason = '', anchorBefore, recoveryReady = false } = {}) {
    if (current !== id) return;
    const session = sessions.get(id);
    if (recoveryPreview) {
      if (!previewMatches(id)) discardRecoveryPreview(true);
      else if (!recoveryReady || !session.historyReady || session.instanceId !== recoveryPreview.targetInstance) return;
    }
    const container = $('conversation');
    const filter = ['messages', 'activities'].includes(container.dataset.filter) ? container.dataset.filter : 'all';
    if (session.windowFilter !== filter) { session.windowFilter = filter; session.windowPinned = false; session.livePinned = false; session.windowStartKey = null; }
    const anchor = preserve ? (anchorBefore || readingAnchor(container)) : null;
    const anchorRow = anchor?.node ? session.timelineRows.get(anchor.node.dataset.rowKey) : null;
    const rows = windowRows(session);
    const selected = globalThis.AImixTimelineWindow.selectWindow(rows, {
      filter, startKey: session.windowStartKey, pinned: session.windowPinned
    });
    // Large source messages remain intact, but fewer rows are rendered when a
    // page would exceed the normal memory budget. The rest stay pageable.
    let visibleBytes = 0, visibleCount = 0;
    const candidates = session.windowPinned ? selected.rows : [...selected.rows].reverse();
    for (const row of candidates) {
      const cost = rowFootprint(session, row);
      if (visibleCount && visibleBytes + cost > CACHE_BYTES / 2) break;
      visibleBytes += cost; visibleCount++;
    }
    if (visibleCount < selected.rows.length) {
      const removed = selected.rows.length - visibleCount;
      if (session.windowPinned) { selected.rows = selected.rows.slice(0, visibleCount); selected.laterCount += removed; }
      else { selected.rows = selected.rows.slice(-visibleCount); selected.earlierCount += removed; }
      selected.startKey = selected.rows[0]?.key || null;
    }
    const desiredKeys = new Set(selected.rows.map((row) => row.key));
    for (const [key] of session.renderedRows) {
      if (!desiredKeys.has(key)) { session.renderedRows.delete(key); session.activities.delete(key); }
    }
    const nodes = [];
    const remoteEarlier = session.windowPage?.earlierCount || 0;
    if (selected.earlierCount > 0 || remoteEarlier > 0) {
      if (!session.loadMore) {
        const instance = session.instanceId;
        const element = make('div', 'timeline-load-more');
        const button = make('button', '', '显示更早的记录');
        button.id = 'timeline-older';
        button.type = 'button';
        button.addEventListener('click', () => {
          if (current !== id || session.instanceId !== instance) return;
          void loadHistoryWindow('older');
        });
        element.append(button);
        session.loadMore = { element, button };
      }
      const label = session.pageLoading ? '正在读取记录…' : '显示更早的记录';
      if (session.loadMore.button.textContent !== label) session.loadMore.button.textContent = label;
      session.loadMore.button.disabled = session.pageLoading || session.syncing;
      nodes.push(session.loadMore.element);
    } else {
      // The window starts at the oldest event the computer still keeps for
      // this entry; say plainly that older ones exist but cannot be shown.
      const dropped = bridge.historyDropped?.(id) || 0;
      if (dropped > 0) {
        if (!session.droppedNotice) session.droppedNotice = make('p', 'timeline-dropped');
        const text = '更早的 ' + dropped + ' 条记录超出电脑端为每个对话保留的上限，手机上无法查看；电脑上的原始记录没有改动。';
        if (session.droppedNotice.textContent !== text) session.droppedNotice.textContent = text;
        nodes.push(session.droppedNotice);
      }
    }
    for (const row of selected.rows) {
      let rendered = session.renderedRows.get(row.key);
      if (!rendered || rendered.seq !== row.lastSeq || rendered.event !== row.event) {
        let node;
        if (row.type === 'activity') {
          appendEventNode(session, profileFor(id), row.event, document.createDocumentFragment());
          node = session.activities.get(row.key).card.element;
        } else {
          node = eventElement(profileFor(id), row.event);
        }
        node.dataset.rowKey = row.key;
        rendered = { node, seq: row.lastSeq, event: row.event };
        session.renderedRows.set(row.key, rendered);
      }
      rendered.node.dataset.seq = String(row.lastSeq);
      rendered.node.dataset.firstSeq = String(row.firstSeq);
      nodes.push(rendered.node);
    }
    if (selected.laterCount > 0 || (session.windowPinned && (session.windowPage?.laterCount > 0 || session.cursor > (session.windowPage?.lastSeq || 0)))) {
      if (!session.loadNewer) {
        const element = make('div', 'timeline-load-more'), button = make('button', '', '显示更新的记录');
        button.type = 'button'; button.id = 'timeline-newer'; button.addEventListener('click', () => { void loadHistoryWindow('newer'); });
        element.append(button); session.loadNewer = { element, button };
      }
      session.loadNewer.button.disabled = session.pageLoading || session.syncing;
      nodes.push(session.loadNewer.element);
    }
    if (!selected.rows.length) {
      if (!session.emptyNode) session.emptyNode = make('p', 'lab-empty');
      session.emptyNode.textContent = session.events.size ? '当前筛选下暂无记录。' : emptyText(id);
      nodes.push(session.emptyNode);
    }
    session.visibleKeys = selected.rows.map((row) => row.key);
    session.windowStartKey = selected.startKey;
    if (reason) {
      container.dataset.windowReason = reason;
      container.dataset.windowRevision = String(++windowRevision);
    }
    reconcileTimelineNodes(container, nodes);
    if (recoveryPreview && recoveryReady && previewMatches(id)) discardRecoveryPreview(false);
    if (anchorRow && anchor.node?.parentNode !== container && selected.rows.length) {
      const nearest = selected.rows.reduce((best, row) => Math.abs(row.firstSeq - anchorRow.firstSeq) < Math.abs(best.firstSeq - anchorRow.firstSeq) ? row : best);
      anchor.node = session.renderedRows.get(nearest.key)?.node;
      if (anchor.node?.getBoundingClientRect) {
        const rect = anchor.node.getBoundingClientRect();
        anchor.offset = Math.max(anchor.offset, -Math.max(0, rect.bottom - rect.top - 24));
      }
    }
    if (anchor) restoreReading(container, anchor, reason === 'load-more');
    if (follow) followConversation();
    restoreSessionReading(session);
  }

  const activityKinds = Object.freeze({ task: '任务', thinking: '思考', tool: '工具调用', 'file-change': '文件变更', subagent: '子代理' });
  const activityStatuses = Object.freeze({ started: '已开始', running: '进行中', completed: '已完成', failed: '失败', interrupted: '已中断', cancelled: '已取消', unknown: '状态未知' });

  function activityDuration(milliseconds) {
    if (!Number.isFinite(milliseconds) || milliseconds < 0) return '';
    if (milliseconds < 1000) return Math.round(milliseconds) + ' 毫秒';
    if (milliseconds < 60000) return (milliseconds / 1000).toFixed(1).replace(/\.0$/, '') + ' 秒';
    return Math.floor(milliseconds / 60000) + ' 分 ' + Math.floor((milliseconds % 60000) / 1000) + ' 秒';
  }

  function boundedActivityText(value, limit, truncated = false) {
    if (typeof value !== 'string') return { text: '', truncated: false };
    const normalized = value.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, '');
    let text = normalized.slice(0, limit);
    if (/[\uD800-\uDBFF]$/.test(text)) text = text.slice(0, -1);
    return { text, truncated: truncated === true || normalized.length > limit };
  }

  function publicActivityDetails(activity) {
    const details = activity?.details;
    if (!details || details.publicSource !== 'claude-cli' || !['tool', 'file-change', 'subagent', 'task'].includes(activity.kind)) return null;
    return {
      description: boundedActivityText(details.description, 800, details.descriptionTruncated),
      command: boundedActivityText(details.command, 4000, details.commandTruncated),
      inputText: boundedActivityText(details.inputLabel === '代理消息内容' ? details.inputText : '', 4000, details.inputTruncated),
      output: boundedActivityText(details.output, 6000, details.outputTruncated)
    };
  }

  function activityPreview(text, limit = 220) {
    const normalized = text.replace(/\s+/g, ' ').trim();
    const value = boundedActivityText(normalized, limit);
    return value.text + (value.truncated ? '…' : '');
  }

  function appendPublicActivityText(body, label, value, { code = false } = {}) {
    if (!value.text) return;
    body.append(make('p', 'activity-detail-label', label));
    if (code) {
      const pre = make('pre', 'activity-public-text');
      pre.setAttribute('tabindex', '0'); pre.setAttribute('role', 'region'); pre.setAttribute('aria-label', label + '，可滚动阅读');
      pre.append(make('code', '', value.text)); body.append(pre);
    } else body.append(make('p', 'activity-public-description', value.text));
    if (value.truncated) body.append(make('p', 'activity-truncated', label + '较长，此处显示节选。'));
  }

  function updateActivityCard(card, event) {
    const activity = event.activity || {};
    const kind = Object.hasOwn(activityKinds, activity.kind) ? activity.kind : 'unknown';
    const status = Object.hasOwn(activityStatuses, activity.status) ? activity.status : 'unknown';
    const title = kind === 'thinking' ? '思考' : kind === 'unknown' ? '活动' :
      (typeof activity.title === 'string' && activity.title ? activity.title : activityKinds[kind]);
    card.element.dataset.seq = String(event.seq);
    card.element.dataset.kind = kind;
    card.element.dataset.status = status;
    card.title.textContent = title;
    card.status.textContent = activityStatuses[status];
    card.duration.textContent = activityDuration(activity.durationMs ?? event.durationMs);
    card.duration.hidden = !card.duration.textContent;
    card.source.hidden = true;
    card.preview.hidden = true;
    card.preview.replaceChildren();
    card.element.dataset.publicDetails = 'false';
    card.body.replaceChildren();

    // Thinking events expose lifecycle only, never their free-form payload.
    if (kind === 'thinking' || kind === 'unknown') {
      card.body.append(make('p', 'activity-note', kind === 'thinking' ? '仅显示思考状态，不展示推理内容。' : '没有可显示的活动详情。'));
      return;
    }
    const summary = typeof activity.summary === 'string' ? activity.summary : event.text;
    const publicDetails = publicActivityDetails(activity);
    if (publicDetails) {
      card.source.hidden = false;
      card.element.dataset.publicDetails = 'true';
      const description = publicDetails.description.text || (typeof summary === 'string' ? summary : '');
      if (description) card.preview.append(make('span', 'activity-preview-description', activityPreview(description)));
      if (publicDetails.output.text) card.preview.append(make('span', 'activity-preview-output', '输出：' + activityPreview(publicDetails.output.text)));
      card.preview.hidden = !card.preview.children.length;
      card.body.append(make('p', 'activity-source-note', '以下为原 Claude CLI 的工具记录。'));
      appendPublicActivityText(card.body, '工具说明', publicDetails.description);
      if (summary && summary !== publicDetails.description.text) card.body.append(make('p', 'activity-description', summary));
      appendPublicActivityText(card.body, '代理消息内容', publicDetails.inputText, { code: true });
      appendPublicActivityText(card.body, '命令', publicDetails.command, { code: true });
      appendPublicActivityText(card.body, '工具输出', publicDetails.output, { code: true });
    } else if (summary) card.body.append(make('p', 'activity-description', summary));
    const details = activity.details && typeof activity.details === 'object' ? activity.details : {};
    if (typeof details.tool === 'string' && details.tool) card.body.append(make('p', 'activity-tool', '工具：' + details.tool));
    if (Array.isArray(details.files)) {
      const list = make('ul', 'activity-files');
      const operations = { add: '新增', update: '修改', delete: '删除', write: '写入' };
      for (const file of details.files) {
        if (!file || typeof file.path !== 'string') continue;
        const item = make('li');
        item.append(make('span', 'activity-operation', Object.hasOwn(operations, file.operation) ? operations[file.operation] : '变更'), make('code', 'activity-path', file.path));
        list.append(item);
      }
      if (list.children.length) {
        card.body.append(make('p', 'activity-detail-label', '文件'), list);
      }
    }
    if (Array.isArray(details.agents)) {
      const list = make('ul', 'activity-agents');
      const statuses = { ...activityStatuses, pending: '等待启动', interacted: '有新交互', closed: '已关闭', idle: '空闲', waiting: '等待中', stopped: '已停止', cancelled: '已取消' };
      for (const agent of details.agents) {
        if (!agent || typeof agent.id !== 'string') continue;
        const item = make('li');
        const pathName = typeof agent.name === 'string' && agent.name ? agent.name : agent.id;
        const friendlyName = pathName === '/root' ? '主代理' : pathName.startsWith('/root/') ? pathName.split('/').filter(Boolean).at(-1) : (agent.name || '子代理');
        item.append(make('strong', 'activity-agent-name', friendlyName));
        item.append(make('code', 'activity-agent-id', agent.id));
        item.append(make('span', 'activity-agent-status', Object.hasOwn(statuses, agent.status) ? statuses[agent.status] : '状态未知'));
        list.append(item);
      }
      if (list.children.length) card.body.append(make('p', 'activity-detail-label', '参与代理'), list);
    }
    if (!card.body.children.length) card.body.append(make('p', 'activity-note', '暂无更多活动详情。'));
  }

  function appendEventNode(session, profile, event, parent) {
    if (event.type !== 'activity') {
      parent.append(eventElement(profile, event));
      return true;
    }
    const activity = event.activity;
    const key = typeof activity?.id === 'string' && activity.id ? 'activity:' + activity.id : 'event:' + event.seq;
    let record = session.activities.get(key);
    if (record && (record.seq > event.seq || record.seq === event.seq && record.event === event)) return false;
    if (!record) {
      const element = make('details', 'activity-card');
      element.dataset.activityId = typeof activity?.id === 'string' ? activity.id : '';
      element.open = session.activityOpen.get(key) === true;
      const summary = make('summary', 'activity-heading');
      const title = make('span', 'activity-title');
      const status = make('span', 'activity-status');
      status.setAttribute('role', 'status');
      status.setAttribute('aria-live', 'polite');
      const duration = make('span', 'activity-duration');
      const source = make('span', 'activity-source', 'Claude CLI'); source.hidden = true;
      const preview = make('span', 'activity-preview'); preview.hidden = true;
      summary.append(title, source, status, duration, preview);
      const body = make('div', 'activity-body');
      element.append(summary, body);
      const instance = session.instanceId;
      element.addEventListener('toggle', () => { if (session.instanceId === instance) session.activityOpen.set(key, element.open); });
      record = { seq: event.seq, card: { element, title, source, status, duration, preview, body } };
      session.activities.set(key, record);
      parent.append(element);
    }
    record.seq = event.seq;
    record.event = event;
    // Completion may only supply a new status. Keep previously advertised
    // file/agent metadata unless the new event explicitly replaces it.
    const nextActivity = event.activity || {};
    record.activity = record.activity?.kind === nextActivity.kind ? {
      ...record.activity,
      ...nextActivity,
      details: { ...record.activity.details, ...nextActivity.details }
    } : nextActivity;
    updateActivityCard(record.card, { ...event, activity: record.activity });
    return true;
  }

  function nearConversationBottom() {
    const container = $('conversation');
    if (typeof container.aimixScroll?.isFollowing === 'function') return container.aimixScroll.isFollowing();
    return container.scrollHeight - container.scrollTop - container.clientHeight <= 1;
  }

  function followConversation() {
    const container = $('conversation');
    container.scrollTop = container.scrollHeight;
  }

  // Same output as toLocaleTimeString('zh-CN', { hour12: false }), built once.
  const rowTime = new Intl.DateTimeFormat('zh-CN', { hour12: false, hour: 'numeric', minute: 'numeric', second: 'numeric' });
  function updateMessageCopy(article, profile, event) {
    if (!['user', 'assistant'].includes(event.role) || typeof globalThis.AImixMessageRenderer?.attachCopyControl !== 'function') return;
    const session = sessions.get(profile.id), instance = session?.instanceId, conversationId = session?.conversationId, key = globalThis.AImixTimelineWindow.rowKey(event);
    const copyText = () => (session?.timelineRows.get(key)?.event || event).text;
    globalThis.AImixMessageRenderer.attachCopyControl(article, { document, window, text: copyText(), getText: copyText, scopeKey: [profile.id, instance, conversationId, key].join(':'),
      isCurrent: () => current === profile.id && sessions.get(profile.id) === session && session?.instanceId === instance && session?.conversationId === conversationId, onFeedback: notify });
  }
  function eventElement(profile, event) {
    const role = event.role === 'user' ? 'user' : 'assistant';
    const article = make('article', 'message ' + role);
    article.dataset.seq = String(event.seq);
    const label = make('div', 'message-label');
    const author = readOnlyReal(profile) ? (role === 'user' ? '你' : event.role === 'assistant' ? (profile.provider === 'codex' ? 'Codex' : 'Claude') : '会话记录') :
      (role === 'user' ? '你 · 发往测试程序' : '本地测试程序 · 无 AI');
    label.append(make('span', 'author', author), make('span', '', '·'), make('span', '', '#' + event.seq));
    if (event.timestamp) {
      const time = new Date(event.timestamp);
      if (!Number.isNaN(time.getTime())) label.append(make('time', '', rowTime.format(time)));
    }
    article.append(label);
    if (role === 'user') article.append(make('div', 'user-bubble', event.text));
    else {
      const content = make('div', 'message-content');
      if (readOnlyReal(profile) && event.role === 'assistant' && globalThis.AImixMessageRenderer) {
        globalThis.AImixMessageRenderer.renderRichText(content, event.text);
      } else content.append(make('p', '', event.text));
      article.append(content);
    }
    updateMessageCopy(article, profile, event);
    return article;
  }

  function renderHistory(id) {
    const session = sessions.get(id);
    session.renderedRows.clear();
    session.activities.clear();
    const cached = session.cachedView, saved = session.restoreReadingPending;
    const follow = saved ? saved.followLatest !== false : cached?.followLatest !== false;
    const startKey = saved?.rowKey && session.timelineRows.has(saved.rowKey) ? saved.rowKey : cached?.startKey;
    const wasPinned = session.windowPinned, wasLive = session.livePinned;
    session.windowPinned = Boolean(cached && !follow && startKey && session.timelineRows.has(startKey));
    // A retained historical page stays historical; a reader who had only
    // paused inside the newest window resumes there once back at its end.
    session.livePinned = session.windowPinned && (wasPinned ? wasLive : true);
    session.windowStartKey = session.windowPinned ? startKey : null;
    $('conversation').dataset.filter = session.windowFilter || 'all';
    for (const button of document.querySelectorAll('[data-timeline-filter]')) button.setAttribute('aria-pressed', String(button.dataset.timelineFilter === $('conversation').dataset.filter));
    renderTimeline(id, { follow, reason: 'profile' });
    if (cached && !follow && !$('conversation').aimixScroll?.restoreReading) $('conversation').scrollTop = cached.scrollTop;
    session.cachedView = null;
  }

  function queueReconnect(id, token) {
    if (!isActive(id, token) || gatewayExitState !== 'idle') return;
    if (stream) stream.close();
    stream = null;
    clearTimeout(retryTimer);
    const session = sessions.get(id);
    if (screenAvailable(profileFor(id))) clearScreen('连接中断，旧快照已清除。重新同步后请手动读取。');
    if (controlAvailable(profileFor(id))) session.controlConnectionUnknown = true;
    session.transport = 'retrying';
    session.syncing = false;
    connectionHealth?.refresh();
    renderControls();
    if (!foreground() || networkDisconnected) { session.transport = 'paused'; return; }
    retryTimer = setTimeout(() => {
      if (isActive(id, token)) syncAndStream(id, token, false, true);
    }, retryDelay);
    retryDelay = Math.min(retryDelay * 2, 10000);
  }

  function historyControlKey(state) {
    const control = state?.control || {}, caps = state?.capabilities || {}, receipt = control.lastAction, pending = control.pending, permission = control.permission;
    return JSON.stringify([state?.status, state?.executionStatus, state?.protected === true, state?.desktop?.running === false, state?.errorCode || null,
      ['read', 'write', 'steer', 'busySend', 'stop', 'answer', 'command', 'compact', 'connect', 'disconnect', 'renew'].map(key => caps[key] === true),
      control.available === true, control.kind || null, control.mode || null, control.state || null, control.errorCode || null, control.expiresAt || null,
      pending ? [pending.requestId, pending.action, pending.state] : null, receipt ? [receipt.requestId, receipt.action, receipt.state, receipt.code] : null,
      permission ? [permission.mode, permission.verified, permission.approvalPolicy, permission.sandboxMode, permission.networkAccess] : null]);
  }

  async function restoreReadingAfterRecovery(job) {
    if (job.started) return; job.started = true;
    const { id, session, saved, controller } = job;
    const valid = () => readingRecovery === job && !controller.signal.aborted && job.valid() && sessions.get(id) === session && session.restoreReadingPending === saved;
    const historical = { signal: controller.signal, observeState: false };
    try {
      const [older, newer] = await Promise.all([
        bridge.history(id, 0, { limit: PAGE_LIMIT, before: Math.min(Number.MAX_SAFE_INTEGER, saved.seq + 1) }, historical),
        bridge.history(id, saved.seq, { limit: PAGE_LIMIT }, historical)
      ]);
      if (!valid()) return;
      if (reconcileInstance(bridge.instanceId)) return;
      if (older.instanceId !== session.instanceId || newer.instanceId !== session.instanceId) throw new Error('阅读记录的服务实例已变化。');
      if (conversationChanged(id, older) || conversationChanged(id, newer) || resyncCodexHistorySource(session, older) || resyncCodexHistorySource(session, newer)) return;
      const currentState = bridge.profiles.find(profile => profile.id === id);
      if (!currentState) throw new Error('所选会话已变化。');
      // Old pages cannot grant control rights. A disagreement only requests a
      // fresh state observation, which must not overwrite a newer SSE event.
      if ([older, newer].some(state => historyControlKey(state) !== historyControlKey(currentState))) {
        const revision = session.stateRevision;
        const fresh = await bridge.history(id, session.cursor, { limit: 1 }, historical);
        if (!valid()) return;
        if (reconcileInstance(fresh.instanceId) || conversationChanged(id, fresh) || resyncCodexHistorySource(session, fresh)) return;
        if (fresh.instanceId !== session.instanceId || fresh.cursor < session.cursor) { closeConnection(); void syncAndStream(id, ++generation, true); return; }
        if (session.stateRevision === revision) { applyProfileState(id, fresh); setSourceStatus(session, fresh.executionStatus || fresh.sourceStatus); setStatus(session, fresh.status); }
        if (!valid()) return;
      }
      const coveredCursor = session.cursor, events = [...older.events, ...newer.events];
      for (const event of events.sort((a, b) => a.seq - b.seq)) appendEvent(id, event, { scroll: false, render: false });
      session.cursor = coveredCursor;
      session.readingWindowKeys = [...new Set(events.map(event => globalThis.AImixTimelineWindow.rowKey(event)))];
      session.windowPinned = true; session.livePinned = false;
      session.windowStartKey = session.timelineRows.has(saved.rowKey) ? saved.rowKey : session.readingWindowKeys.find(key => session.timelineRows.get(key)?.firstSeq >= saved.seq) || session.readingWindowKeys[0] || null;
      session.windowPage = older.page;
      if (session.restartNotice === '当前状态已恢复，正在找回上次阅读位置。') session.restartNotice = '';
      renderTimeline(id, { follow: false, reason: 'reading-restored' }); trimHistoryCache(session); renderControls();
    } catch (error) {
      if (!valid()) return;
      if (handleDeviceAuth(error)) return;
      session.restartNotice = '当前连接已恢复，上次阅读位置暂未取回；更早的记录仍可向前翻页查看。';
      renderControls();
    } finally {
      controller.abort(); if (readingRecovery === job) readingRecovery = null;
    }
  }

  function transientRecoveryNotice(session) {
    return ['已恢复当前状态；更早的记录仍可向前翻页查看。', '离线期间新增记录较多，已补齐最新状态；更早的内容可向前翻页查看。'].includes(session.restartNotice);
  }
  async function syncAndStream(id, token, reset = false, recoverDirectory = false) {
    if (productionMode() && !readable(profileFor(id))) {
      const waiting = sessions.get(id); if (waiting) { waiting.transport = 'offline'; waiting.syncing = false; }
      renderControls(); return;
    }
    if (!isActive(id, token) || gatewayExitState !== 'idle' || !foreground() || networkDisconnected) return;
    syncController?.abort();
    const controller = new AbortController(); syncController = controller;
    const readOptions = { signal: controller.signal };
    const attempt = ++syncAttempt;
    const valid = () => isActive(id, token) && attempt === syncAttempt && !controller.signal.aborted && foreground() && !networkDisconnected;
    lastSyncStartedAt = Date.now();
    clearTimeout(retryTimer);
    retryTimer = null;
    flushLiveEvents();
    if (stream) stream.close();
    stream = null;
    const session = sessions.get(id);
    session.syncing = true;
    renderControls();
    // Gateway credentials rotate independently of the bridge process. Refresh
    // them alongside history, and keep controls blocked until both reads finish.
    const gatewayRefresh = recoverDirectory && bridge.gatewayRequired
      ? bridge.refreshGatewaySession(readOptions).then(() => null, error => error) : null;
    try {
      const paginated = Boolean(bridge.historyPagination), initial = reset || !session.historyReady;
      const recovering = Boolean(bridge.historyRecovery);
      let history, events = [];
      if (recovering) {
        history = await bridge.history(id, initial ? 0 : session.cursor, { recover: true }, readOptions);
        history = { ...history, cursor: history.recovery.head };
        events = history.events;
        if (history.recovery.mode === 'snapshot' && (!session.restartNotice || transientRecoveryNotice(session))) {
          session.restartNotice = history.page.earlierCount > 0 ? '已恢复当前状态；更早的记录仍可向前翻页查看。' : '';
        }
      } else if (!paginated) {
        history = await bridge.history(id, reset ? 0 : session.cursor, undefined, readOptions);
        events = history.events;
      } else if (initial) {
        history = await bridge.history(id, 0, { limit: PAGE_LIMIT, latest: true }, readOptions); events = history.events;
      } else {
        let after = session.cursor;
        for (let page = 0; page < CATCHUP_PAGES; page++) {
          history = await bridge.history(id, after, { limit: PAGE_LIMIT }, readOptions);
          if (!valid() || resyncCodexHistorySource(session, history)) return;
          events.push(...history.events);
          if (!history.page.hasMore || history.cursor < session.cursor) break;
          // The first validated page already tells us whether the bounded
          // catch-up budget can finish. Avoid downloading pages we would discard.
          if (page === 0 && history.page.returned + history.page.laterCount > PAGE_LIMIT * CATCHUP_PAGES) break;
          if (history.page.nextAfter <= after) throw new Error('历史补读游标未前进，已停止自动重试。');
          after = history.page.nextAfter;
        }
        if (history.page.hasMore) {
          history = await bridge.history(id, 0, { limit: PAGE_LIMIT, latest: true }, readOptions); events = history.events;
          session.restartNotice = '离线期间新增记录较多，已补齐最新状态；更早的内容可向前翻页查看。';
        }
      }
      const historyRevision = bridge.profileRevisions.get(id);
      if (gatewayRefresh) { const error = await gatewayRefresh; if (error) throw error; }
      if (reconcileInstance(history.instanceId)) return;
      if (!valid()) return;
      if (conversationChanged(id, history) || resyncCodexHistorySource(session, history)) return;
      if (historyRevision !== bridge.profileRevisions.get(id)) {
        const latest = bridge.profiles.find(profile => profile.id === id);
        if (!latest) throw new Error('所选来源已变化，正在重新同步。');
        if (resyncCodexHistorySource(session, latest)) return;
        // Gateway verification can outlast history. Keep any newer revocation,
        // pending receipt or identity discovery instead of restoring old rights.
        history = { ...history, ...latest };
      }
      if (history.instanceId !== session.instanceId || history.instanceId !== bridge.instanceId) {
        throw new Error('本地服务实例已变化，正在重新同步。');
      }
      if (!Array.isArray(history.events) || !Number.isSafeInteger(history.cursor) || history.cursor < 0) {
        throw new Error('历史记录格式无效。');
      }
      if (conversationChanged(id, history)) return;
      // A request can finish after the reader has already started scrolling.
      // Use current intent before changing the DOM, not intent at request time.
      const followHistory = session.restoreReadingPending?.followLatest === false ? false : nearConversationBottom();
      // A lifecycle interruption can end a stationary touch after the stream
      // pinned the live tail. A fresh history read may release that temporary
      // pin when following resumed; genuine historical pages remain pinned.
      if (followHistory && session.windowPinned && session.livePinned) releaseLivePin(session);
      applyProfileState(id, history, { fromHistory: true });
      if (!valid()) return;
      if (reset || history.cursor < session.cursor) {
        session.events.clear();
        resetTimeline(session);
        session.activities.clear();
        session.activityOpen.clear();
        session.cursor = 0;
        if (!previewMatches(id)) $('conversation').replaceChildren();
        // A restarted backend may have a shorter log. Fetch from the beginning
        // instead of treating a response to an old cursor as a full snapshot.
        if (!reset && !(recovering && history.recovery.mode === 'snapshot')) return syncAndStream(id, token, true);
      }
      let readingPage = null, deferredReading = null;
      const saved = initial ? session.restoreReadingPending : null;
      if (paginated && saved?.followLatest === false && Number.isSafeInteger(saved.seq) && !events.some(event => event.seq === saved.seq || globalThis.AImixTimelineWindow.rowKey(event) === saved.rowKey)) {
        if (recovering) deferredReading = saved;
        else {
        const anchorController = new AbortController(), cancelAnchor = () => anchorController.abort();
        controller.signal.addEventListener('abort', cancelAnchor, { once: true });
        try {
          const [older, newer] = await Promise.all([
            bridge.history(id, 0, { limit: PAGE_LIMIT, before: Math.min(Number.MAX_SAFE_INTEGER, saved.seq + 1) }, { signal: anchorController.signal, observeState: false }),
            bridge.history(id, saved.seq, { limit: PAGE_LIMIT }, { signal: anchorController.signal, observeState: false })
          ]);
          if (!valid()) return;
          if (reconcileInstance(bridge.instanceId)) return;
          if (older.instanceId !== history.instanceId || newer.instanceId !== history.instanceId) throw new Error('阅读记录的服务实例已变化，请重新同步。');
          if (conversationChanged(id, older) || conversationChanged(id, newer) || resyncCodexHistorySource(session, older) || resyncCodexHistorySource(session, newer)) return;
          const latest = bridge.profiles.find(profile => profile.id === id);
          if (!latest) throw new Error('所选会话已变化，请重新同步。');
          if (conversationChanged(id, latest)) return;
          const expected = historyControlKey(history);
          if ([older, newer, latest].some(state => historyControlKey(state) !== expected)) {
            // Parallel pages are historical content, never competing control
            // authorities. Recheck conflicting state once after both finish.
            const fresh = await bridge.history(id, history.cursor, { limit: 1 }, readOptions);
            if (!valid()) return;
            if (reconcileInstance(fresh.instanceId) || conversationChanged(id, fresh) || resyncCodexHistorySource(session, fresh)) return;
            if (fresh.instanceId !== history.instanceId) throw new Error('阅读记录的服务实例已变化，请重新同步。');
            if (fresh.cursor < history.cursor) return syncAndStream(id, token, true);
            // The single-row state check must not advance the stream past any
            // intervening messages. SSE still catches up from the original page.
            history = { ...history, ...fresh, events: history.events, cursor: history.cursor, page: history.page };
          }
          applyProfileState(id, history, { fromHistory: true }); if (!valid()) return;
          events = [...older.events, ...newer.events, ...events]; readingPage = older.page;
        } catch (error) { anchorController.abort(); throw error; }
        finally { controller.signal.removeEventListener('abort', cancelAnchor); }
        }
      }
      if (!followHistory && session.visibleKeys.length) {
        if (!session.windowPinned) session.livePinned = true;
        session.windowPinned = true; session.windowStartKey = session.visibleKeys[0];
        if (recovering) session.readingWindowKeys = [...session.visibleKeys];
      }
      for (const event of [...events].sort((a, b) => a.seq - b.seq)) appendEvent(id, event, { scroll: false, render: false });
      if (saved?.followLatest === false) {
        // Anchor pages fetched around an old position are history; a position
        // inside the window just read is only a pause within the live tail.
        session.windowPinned = true; session.livePinned = !readingPage;
        session.windowStartKey = session.timelineRows.has(saved.rowKey) ? saved.rowKey : session.timelineOrder.find(key => session.timelineRows.get(key).firstSeq >= saved.seq) || session.timelineOrder[0] || null;
      }
      if (initial || !session.windowPinned) session.windowPage = readingPage || history.page || null;
      session.historyReady = true;
      if (recovering) installRecoveryWindow(session, history, initial);
      else session.liveSequences = [...new Set([...(initial ? [] : session.liveSequences || []), ...events.map(event => event.seq)])].sort((a, b) => a - b).slice(-PAGE_LIMIT);
      if (!recovering && !session.windowPinned && history.page && session.liveSequences.length) {
        session.windowPage = { ...history.page, direction: 'latest', firstSeq: session.liveSequences[0], lastSeq: session.liveSequences.at(-1),
          nextBefore: history.page.total > session.liveSequences.length ? session.liveSequences[0] : null,
          nextAfter: session.liveSequences.at(-1), earlierCount: Math.max(0, history.page.total - session.liveSequences.length), laterCount: 0 };
      }
      renderTimeline(id, { follow: followHistory, recoveryReady: true });
      trimHistoryCache(session);
      session.cursor = Math.max(session.cursor, history.cursor);
      connectionHealth?.markSynced();
      setSourceStatus(session, history.executionStatus || history.sourceStatus);
      setStatus(session, history.status);
      session.syncing = false;
      session.error = '';
      session.transport = 'connecting';
      if (stream) stream.close();
      if (deferredReading) {
        cancelReadingRecovery();
        readingRecovery = { id, session, saved: deferredReading, controller: new AbortController(), valid, started: false };
        session.restartNotice = '当前状态已恢复，正在找回上次阅读位置。';
      }
      const instanceId = session.instanceId;
      const streamIsCurrent = () => valid() && session.instanceId === instanceId && bridge.instanceId === instanceId && stream === connection;
      const connection = bridge.stream(id, session.cursor, {
        open: () => {
          if (!streamIsCurrent()) return;
          session.transport = 'live';
          session.needsSourceSync = false;
          retryDelay = 1000;
          if (transientRecoveryNotice(session)) session.restartNotice = '';
          renderControls();
          void refreshQuestions();
          if (readingRecovery?.id === id) void restoreReadingAfterRecovery(readingRecovery);
        },
        transcript: (event) => {
          if (!streamIsCurrent()) return;
          if (conversationChanged(id, event)) return;
          queueLiveEvent(id, token, event);
        },
        state: (event) => {
          if (!streamIsCurrent()) return;
          if (conversationChanged(id, event) || resyncCodexHistorySource(session, event)) return;
          // Keep the stream's order: records sent before this state come first.
          flushLiveEvents();
          applyProfileState(id, event);
          setSourceStatus(session, event.executionStatus || event.sourceStatus);
          setStatus(session, event.status);
          connectionHealth?.markSynced();
          const sourceError = event.errorCode || event.code;
          if (event.status === 'error' && profileFor(id)?.source === 'codex-desktop-ipc' &&
              ['SESSION_IDENTITY_MISMATCH', 'CODEX_WORKSPACE_UNVERIFIED', 'CODEX_WORKSPACE_CHANGED'].includes(sourceError)) {
            session.error = globalThis.AImixBridge.codexSelectionErrorMessage({ code: sourceError });
          } else if (event.code) session.error = '只读读取已停止（' + event.code + '），需要重新核对来源。';
          renderControls();
          if (event.control?.lastAction?.action === 'answer' && event.control.lastAction.state === 'confirmed') void refreshQuestions();
          const waitingKey = event.control?.waiting ? String(event.control.waiting.question) + ':' + String(event.control.waiting.since) : '';
          if (waitingKey !== (session.waitingKey || '')) { session.waitingKey = waitingKey; void refreshQuestions(); }
        },
        error: () => { if (streamIsCurrent()) { flushLiveEvents(); queueReconnect(id, token); } },
        heartbeat: () => { if (streamIsCurrent()) connectionHealth?.markSynced(); },
        reset: () => {
          discardLiveEvents();
          if (reconcileInstance(bridge.instanceId)) return;
          if (streamIsCurrent()) syncAndStream(id, token, true);
        }
      });
      stream = connection;
      renderControls();
    } catch (error) {
      if (controller.signal.aborted || !valid()) return;
      if (handleDeviceAuth(error)) return;
      if (reconcileInstance(bridge.instanceId)) return;
      if (recoverDirectory) {
        try {
          const data = await bridge.bootstrap(readOptions);
          if (!valid()) return;
          if (reconcileInstance(data.instanceId)) return;
          const available = installProfiles(data.profiles, data.instanceId);
          if (!valid()) return;
          if (!available.some(profile => profile.id === id)) { selectProfile(preferredProfile(available)); return; }
          // This retry is deliberately bounded. An unavailable or malformed
          // target cannot cause an immediate bootstrap/history loop.
          return syncAndStream(id, token, false, false);
        } catch (refreshError) {
          if (!valid()) return;
          if (handleDeviceAuth(refreshError)) return;
          error = refreshError;
        }
      }
      session.error = error.message;
      queueReconnect(id, token);
    } finally {
      if (syncController === controller) syncController = null;
    }
  }

  function selectProfile(id) {
    const profile = profileFor(id);
    if (!selectableProfile(profile) || id === current) return;
    discardRecoveryPreview(true);
    clearScreen();
    // A dialog that acts on one window never follows the selection to another:
    // each one bound elsewhere is dismissed by its own step (src/app-dialogs.js).
    dialogs.leaveProfile(id);
    if (current) {
      const previous = sessions.get(current);
      previous.draft = $('prompt').value;
      checkpointCurrent({ flush: true });
      if (bridge.historyPagination) retainPreviousHistory(previous, id);
      else { previous.renderedRows.clear(); previous.activities.clear(); }
    }
    closeControlConfirm();
    closeConnection();
    const token = ++generation;
    current = id;
    try { leaseStorage()?.setItem('aimix:last-profile', id); } catch { /* Selection remains in memory. */ }
    $('conversation').dataset.profile = id;
    retryDelay = 1000;
    const session = sessions.get(id);
    session.transport = 'connecting'; session.syncing = true;
    if (session.memoryScope) sessionMemory?.select(session.memoryScope);
    $('prompt').value = session.draft;
    $('prompt').maxLength = controlAvailable(profile) ? 4000 : 2000;
    $('session-title').textContent = profile.label;
    const readOnly = readOnlyReal(profile) && !controlAvailable(profile);
    document.querySelector('.demo-pill').textContent = readOnly ? '只读会话 · 本机' : '测试程序 · 本机';
    $('session-overline').textContent = String(profile.provider || 'LOCAL').toUpperCase() + (controlAvailable(profile) ? ' / ORIGINAL PROCESS' : readOnly ? ' / READ-ONLY SESSION' : ' / LOCAL PROCESS LAB');
    $('target-label').textContent = (readOnly ? '当前查看：' : '发送目标：') + profile.label + (readOnly ? '（只读）' : '（非 AI）');
    $('prompt').placeholder = readOnly ? '只读验证：仅核对会话，不会发送指令' : '输入文字，发送到本地测试程序（非 AI）…';
    document.querySelector('label[for="prompt"]').textContent = readOnly ? '真实会话只读显示，输入未开放' : '输入文本并发送到本地测试程序，不会发送给 AI';
    $('conversation').setAttribute('aria-label', controlAvailable(profile) ? '当前已绑定的原会话记录' : readOnly ? '已绑定会话的只读记录' : '本地测试程序记录');
    document.querySelector('.sample-label').textContent = readOnly ? '只读连接' : '测试程序 · 非 AI';
    document.querySelector('.composer-footnote').textContent = readOnly ? '仅显示当前明确绑定的只读会话，不发送指令。' :
      '测试文本保存在项目 .aimix-lab 日志；未发送草稿按会话保存在此设备。无 AI 调用。';
    if (productionMode()) {
      document.querySelector('.demo-pill').textContent = toolName(profile) + (readable(profile) ? ' · 已连接' : ' · 待连接');
      const project = runningClaudeWindow(profile) || profile.window ? claudeProjectName(profile) : '';
      $('session-title').textContent = codexDesktop(profile) ? profile.label : toolName(profile) + (project ? ' · ' + project : '');
      $('session-overline').textContent = toolName(profile).toUpperCase() + ' / WORKSPACE';
      $('target-label').textContent = '发送目标：' + toolName(profile) + (codexDesktop(profile) ? ' · ' + profile.label : project ? ' · ' + project : '');
      $('prompt').placeholder = readable(profile) ? '输入要发送给 ' + toolName(profile) + ' 的任务…' : (Object.hasOwn(dedicatedClaudeAccounts, claudeAccount(profile)) ? '启动会话后即可发送…' : '启动并选择项目后即可发送…');
      document.querySelector('label[for="prompt"]').textContent = '输入发送给当前 ' + toolName(profile) + ' 会话的任务';
      document.querySelector('.sample-label').textContent = readable(profile) ? '原会话连接' : '等待连接';
      document.querySelector('.composer-footnote').textContent = '草稿自动保存在本设备，恢复时不会自动发送。';
      if (claudeDesktopListed(profile)) {
        $('session-title').textContent = '客户端 · ' + (profile.sessionName || claudeProjectName(profile));
        $('target-label').textContent = '当前查看：Claude 客户端 · ' + claudeProjectName(profile) + '（只读）';
        $('prompt').placeholder = '客户端会话只读：请在电脑上的 Claude 客户端里输入';
        document.querySelector('label[for="prompt"]').textContent = 'Claude 客户端会话只读显示，输入未开放';
        document.querySelector('.sample-label').textContent = '客户端 · 只读';
        document.querySelector('.composer-footnote').textContent = '只读取经专用网络启动的 Claude 客户端里的 Code 会话记录；不向客户端输入，也不改变它的网络。';
      }
    }
    document.querySelectorAll('[data-profile]').forEach((button) => {
      const selected = button.dataset.profile === id;
      button.classList.toggle('selected', selected);
      button.setAttribute('aria-pressed', String(selected));
    });
    saveShellHint(profile);
    if (!readable(profile)) { session.transport = 'offline'; session.syncing = false; emptyMessage(toolName(profile) + ' 尚未启动或连接。'); renderControls(); return; }
    renderHistory(id);
    if (session.instanceId !== bridge.instanceId) { reconcileInstance(bridge.instanceId); return; }
    syncAndStream(id, token);
  }

  async function sendMessage(retry = false) {
    if (gatewayExitState !== 'idle') return;
    const profile = profileFor(current);
    if (claudeDirect(profile) && $('prompt').value.trim() === '/usage') { if (!retry) await openClaudeUsage({ fromComposer: true }); return; }
    if (claudeDirect(profile) && ['/context', '/compact'].includes($('prompt').value.trim())) { if (!retry) await openClaudeContext(); return; }
    if (claudeDirect(profile) && /^\/effort(?:\s+(?:low|medium|high|xhigh|max|auto))?\s*$/.test($('prompt').value.trim())) {
      const text = $('prompt').value, level = text.trim().split(/\s+/)[1]; openClaudeEffort();
      if (level) await changeClaudeEffort(level, text);
      return;
    }
    if (directAvailable(profile)) { if (!retry) await performDirectAction('send'); return; }
    if (palAvailable(profile)) { if (!retry) await performPalAction('send'); return; }
    if (!writable(profile)) return;
    const id = current;
    const token = generation;
    const session = sessions.get(id);
    const instanceId = session.instanceId;
    if (instanceId !== bridge.instanceId) { reconcileInstance(bridge.instanceId); return; }
    if (session.sending || session.actionBusy || session.transport !== 'live' || session.status === 'offline') return;
    if (!retry && (session.pending || !['ready', 'stopped'].includes(session.status))) return;
    const text = retry ? session.pending?.text : $('prompt').value.trim();
    if (!text) { $('prompt').focus(); return; }
    const request = retry ? session.pending : { text, requestId: crypto.randomUUID(), instanceId };
    if (!request) return;
    if (request.instanceId !== instanceId) return;
    const sendVersion = ++session.sendVersion;
    const sameRequest = () => session.instanceId === instanceId && bridge.instanceId === instanceId && session.sendVersion === sendVersion;
    session.inFlightRequest = request;
    session.sending = true;
    session.error = '';
    session.restartNotice = '';
    const revision = session.stateRevision;
    renderControls();
    try {
      const result = await bridge.action(id, 'messages', { text: request.text, requestId: request.requestId }, instanceId);
      if (!sameRequest()) { reconcileInstance(bridge.instanceId); return; }
      session.pending = null;
      if (session.draft.trim() === request.text) session.draft = '';
      if (isActive(id, token)) {
        if ($('prompt').value.trim() === request.text) $('prompt').value = '';
        if (session.stateRevision === revision) setStatus(session, result.status);
      }
    } catch (error) {
      if (handleDeviceAuth(error)) return;
      if (!sameRequest() || error.instanceChanged) { reconcileInstance(bridge.instanceId); return; }
      if (error.uncertain) session.pending = request;
      else session.pending = null;
      session.error = error.message;
      if (isActive(id, token)) notify(error.uncertain ? '发送结果未知，没有自动重发。' : error.message);
    } finally {
      if (sameRequest()) {
        session.sending = false;
        session.inFlightRequest = null;
      }
      if (current === id) renderControls();
    }
  }

  async function control(action) {
    if (gatewayExitState !== 'idle') return;
    const profile = profileFor(current);
    if (directAvailable(profile)) { if (action === 'stop') await performDirectAction('stop'); return; }
    if (palAvailable(profile)) { if (action === 'stop') await performPalAction('stop'); return; }
    if (!writable(profile)) return;
    const id = current;
    const token = generation;
    const session = sessions.get(id);
    const instanceId = session.instanceId;
    if (instanceId !== bridge.instanceId) { reconcileInstance(bridge.instanceId); return; }
    if (session.actionBusy) return;
    const actionVersion = ++session.actionVersion;
    const sameAction = () => session.instanceId === instanceId && bridge.instanceId === instanceId && session.actionVersion === actionVersion;
    session.actionBusy = true;
    session.error = '';
    const revision = session.stateRevision;
    renderControls();
    try {
      const result = await bridge.action(id, action, {}, instanceId);
      if (!sameAction()) { reconcileInstance(bridge.instanceId); return; }
      if (isActive(id, token)) {
        if (session.stateRevision === revision) setStatus(session, result.status);
        notify(action === 'stop' ? '已请求停止本地测试程序' : action === 'connect' ? '已重新连接测试入口' : '已断开测试入口');
      }
    } catch (error) {
      if (handleDeviceAuth(error)) return;
      if (!sameAction() || error.instanceChanged) { reconcileInstance(bridge.instanceId); return; }
      session.error = error.message;
      if (isActive(id, token)) notify(error.message);
    } finally {
      if (sameAction()) session.actionBusy = false;
      if (current === id) renderControls();
    }
  }

  async function performPalAction(action) {
    if (gatewayExitState !== 'idle') return;
    const id = current, profile = profileFor(id), session = sessions.get(id);
    if (!palAvailable(profile) || directAvailable(profile) || !session || session.sending || session.actionBusy || session.syncing || session.transport !== 'live') return;
    const instanceId = session.instanceId;
    if (instanceId !== bridge.instanceId) { reconcileInstance(bridge.instanceId); return; }
    const caps = session.capabilities || profile.capabilities || {};
    let body, request;
    if (action === 'connect') {
      if (controlConfirmProfile !== id || !controlConfirmed(profile) || caps.connect !== true || session.executionStatus !== 'idle') return;
      body = { inputReady: true }; request = { action, state: 'submitting' }; closeControlConfirm();
    } else if (action === 'disconnect' || action === 'renew') {
      if (!session.controlToken || caps[action] !== true) return;
      if (action === 'renew' && (!['active', 'expired'].includes(session.control?.state) || session.palRequest?.state === 'unknown')) return;
      body = { controlToken: session.controlToken }; request = { action, state: 'submitting' };
    } else {
      if (!leaseValid(session) || session.control?.state !== 'active' || session.controlConnectionUnknown || ['submitting', 'queued', 'unknown'].includes(session.palRequest?.state)) return;
      if (action === 'send' && (caps.write !== true || session.executionStatus !== 'idle')) return;
      if (action === 'stop' && (caps.stop !== true || session.executionStatus !== 'busy')) return;
      if (!['send', 'stop'].includes(action)) return;
      const text = action === 'send' ? $('prompt').value : undefined;
      const textError = action === 'send' ? globalThis.AImixBridge.validatePalText(text) : null;
      if (textError) { session.error = textError; notify(textError); renderControls(); return; }
      request = { requestId: crypto.randomUUID(), action, state: 'submitting', ...(action === 'send' ? { text } : {}) };
      body = { requestId: request.requestId, controlToken: session.controlToken, ...(action === 'send' ? { text } : {}) };
    }
    const version = ++session.palVersion;
    const stillCurrent = () => session.instanceId === instanceId && bridge.instanceId === instanceId && session.palVersion === version;
    const revision = session.stateRevision;
    session.palRequest = request; session.actionBusy = true; session.sending = action === 'send';
    session.error = ''; session.controlNotice = ''; session.restartNotice = '';
    renderControls(); let reread = false;
    try {
      const result = await bridge.action(id, action === 'send' ? 'messages' : action, body, instanceId);
      if (!stillCurrent()) { reconcileInstance(bridge.instanceId); return; }
      if (session.stateRevision === revision) { applyProfileState(id, result); setSourceStatus(session, result.executionStatus || result.sourceStatus); setStatus(session, result.status); }
      if (action === 'connect') {
        if (typeof result.controlToken !== 'string' || !result.controlToken || !Number.isFinite(result.control?.expiresAt)) throw new globalThis.AImixBridge.BridgeError('启用结果不完整，未取得有效控制凭证。', { uncertain: true });
        session.controlToken = result.controlToken; session.palRequest = null;
        session.controlNotice = '手机独占输入已启用；租期内不要在电脑同时输入。'; saveLease(session); scheduleLease(id, session);
      } else if (action === 'disconnect') {
        forgetControl(session); session.palRequest = null; session.controlNotice = '已解除手机控制，原 Pal CLI 和正在进行的任务不会因此终止。';
      } else if (action === 'renew') {
        session.palRequest = null; session.controlNotice = '控制租约已延长 15 分钟；没有向原会话发送输入。'; saveLease(session); scheduleLease(id, session);
      } else {
        if (result.requestId !== request.requestId || result.action !== action) throw new globalThis.AImixBridge.BridgeError('操作回执不匹配，结果未知。', { uncertain: true });
        if (request.state === 'submitting') request.state = 'queued';
      }
    } catch (error) {
      if (handleDeviceAuth(error)) return;
      if (!stillCurrent() || error.instanceChanged) { reconcileInstance(bridge.instanceId); return; }
      if (request.state === 'confirmed') return;
      const uncertain = error.uncertain || /UNKNOWN|TIMEOUT|INDETERMINATE|PARTIAL/.test(error.code || '');
      if (['CONTROL_TOKEN_INVALID', 'CONTROL_NOT_CONNECTED'].includes(error.code)) forgetControl(session);
      request.state = uncertain ? 'unknown' : 'rejected'; session.error = error.message; session.controlNotice = error.message;
      if (uncertain) session.controlConnectionUnknown = true;
      reread = true;
      if (current === id) notify(uncertain ? '结果未知，没有自动重发；正在重读状态。' : error.message);
    } finally {
      if (stillCurrent()) { session.actionBusy = false; session.sending = false; }
      if (current === id) { if (reread && stillCurrent()) { closeConnection(); syncAndStream(id, ++generation); } renderControls(); }
    }
  }

  function settleCodexSend(session, request, receipt) {
    if (session.palRequest !== request || request.action !== 'send' || receipt?.requestId !== request.requestId ||
        receipt.action !== 'send' || receipt.state !== 'confirmed' || receipt.code !== 'DESKTOP_MESSAGE_CONFIRMED') return false;
    request.state = 'confirmed'; request.code = receipt.code;
    if (session.control?.state === 'ready' || session.control?.lastAction?.requestId === request.requestId) session.error = '';
    if (session.codexRecovery?.requestId === request.requestId) session.codexRecovery = null;
    if (typeof request.text === 'string' && session.draft === request.text) {
      session.draft = '';
      if (current === session.profileId && $('prompt').value === request.text) $('prompt').value = '';
      saveDraft(session);
    }
    return true;
  }

  async function performDirectAction(action) {
    if (gatewayExitState !== 'idle') return;
    const id = current, profile = profileFor(id), session = sessions.get(id);
    if (!directAvailable(profile) || !session || session.sending || session.actionBusy || session.syncing || session.transport !== 'live') return;
    const instanceId = session.instanceId;
    if (instanceId !== bridge.instanceId) { reconcileInstance(bridge.instanceId); return; }
    let requestId, text;
    if (action === 'acknowledge') {
      requestId = codexRecoveryId(session);
      if (!requestId) { session.error = '请先重新同步当前异常记录，再核对继续操作。'; renderControls(); return; }
    } else {
      if (!['send', 'stop'].includes(action) || session.control.state !== 'ready' || session.controlConnectionUnknown || ['submitting', 'queued', 'unknown'].includes(session.palRequest?.state)) return;
      const steering = session.executionStatus === 'busy' && (codexDesktop(profile) ? session.capabilities?.steer === true : claudeDirect(profile) && session.capabilities?.busySend === true);
      if (action === 'send' && (session.capabilities?.write !== true || (session.executionStatus !== 'idle' && !steering))) return;
      if (action === 'stop' && (session.capabilities?.stop !== true || session.executionStatus !== 'busy')) return;
      text = action === 'send' ? $('prompt').value : undefined;
      const invalid = action === 'send' ? (claudeDirect(profile) ? globalThis.AImixBridge.validatePalText(text) : globalThis.AImixBridge.validateCodexText(text)) : null;
      if (invalid) { session.error = invalid; notify(invalid); renderControls(); return; }
      requestId = crypto.randomUUID();
    }
    const body = { requestId, ...(action === 'send' ? { text } : {}) };
    const request = { requestId, action, state: 'submitting', ...(action === 'send' ? { text } : {}) };
    const version = ++session.palVersion;
    const stillCurrent = () => session.instanceId === instanceId && bridge.instanceId === instanceId && session.palVersion === version;
    const revision = session.stateRevision;
    session.palRequest = request; session.codexRecovery = null;
    session.actionBusy = true; session.sending = action === 'send'; session.error = ''; session.controlNotice = ''; session.restartNotice = '';
    renderControls(); let reread = action === 'acknowledge';
    try {
      const result = await bridge.action(id, action === 'send' ? 'messages' : action, body, instanceId);
      if (!stillCurrent()) { reconcileInstance(bridge.instanceId); return; }
      if (result.requestId !== requestId || result.action !== action) throw new globalThis.AImixBridge.BridgeError('操作回执不匹配，结果未知。', { uncertain: true });
      if (session.stateRevision === revision) { applyProfileState(id, result); setSourceStatus(session, result.executionStatus || result.sourceStatus); setStatus(session, result.status); }
      if (codexDesktop(profile) && action === 'send' && settleCodexSend(session, request, result.actionReceipt)) {
        const ownPending = session.control?.pending?.requestId === requestId || session.control?.lastAction?.requestId === requestId;
        // Preserve the receipt without copying an old HTTP capability snapshot
        // over newer SSE state. A still-pending view needs a fresh read first.
        if (ownPending && ['pending', 'unknown'].includes(session.control?.state)) reread = true;
      }
      if (request.state === 'submitting') request.state = 'queued';
    } catch (error) {
      if (handleDeviceAuth(error)) return;
      if (!stillCurrent() || error.instanceChanged) { reconcileInstance(bridge.instanceId); return; }
      if (request.state === 'confirmed') return;
      const uncertain = !error.notSubmitted && (error.uncertain || /UNKNOWN|TIMEOUT|INDETERMINATE|PARTIAL/.test(error.code || ''));
      request.state = uncertain ? 'unknown' : 'rejected'; session.error = error.message;
      if (uncertain) session.controlConnectionUnknown = true;
      reread = true;
      if (current === id) notify(uncertain ? '结果未知，草稿已保留，没有自动重发。' : error.message);
    } finally {
      if (stillCurrent()) { session.actionBusy = false; session.sending = false; }
      if (current === id) { if (reread && stillCurrent()) { closeConnection(); syncAndStream(id, ++generation); } renderControls(); }
    }
  }

  function configureLabLabels() {
    document.title = 'AImix · AI 工作台';
    document.querySelector('.demo-pill').textContent = '本地实验连接';
    document.querySelector('.count').textContent = '02 本地实验';
    document.querySelector('.sidebar-intro').textContent = '测试程序不调用 AI。真实会话仅在明确绑定后开放只读显示。';
    document.querySelector('.sidebar-foot').textContent = '发送的测试文本保存在项目 .aimix-lab 日志。未发送的草稿仅在当前页面内存。';
    document.querySelector('.sample-label').textContent = '真实本地进程输出 · 非 AI';
    document.querySelector('.profiles').setAttribute('aria-label', '选择本地测试程序');
    $('conversation').setAttribute('aria-label', '本地测试程序记录');
    document.querySelector('label[for="prompt"]').textContent = '输入文本并发送到本地测试程序，不会发送给 AI';
    $('prompt').placeholder = '输入文字，发送到本地测试程序（非 AI）…';
    document.querySelector('.composer-footnote').textContent = '测试文本保存在项目 .aimix-lab 日志；未发送的草稿仅在页面内存。无 AI 调用。';
    document.querySelector('.window-note').textContent = '当前实验只验证文本通道，尚未实现真实窗口捕获。';
    $('replay').textContent = '↻ 重新同步记录';
    $('clear-demo').textContent = '断开连接';
    $('session-title').textContent = '正在连接本机实验服务';
    $('session-overline').textContent = 'LOCAL CONNECTION / LOADING';
    $('target-label').textContent = '尚未选择测试程序';
    document.querySelectorAll('[data-profile]').forEach((button) => { button.disabled = true; });
    if ($('codex-directory-actions')) $('codex-directory-actions').hidden = false;
  }

  // Wording for the first paint only: that this device last opened the real
  // workspace, and the title then on screen. It grants nothing, enables no
  // control, and every label is replaced once the computer answers.
  const SHELL_HINT_KEY = 'aimix:shell-hint';
  function readShellHint() {
    try {
      const value = JSON.parse(globalThis.localStorage?.getItem(SHELL_HINT_KEY) || 'null');
      if (value?.version !== 1 || value.production !== true || (value.tool !== 'Codex' && !Object.values(dedicatedClaudeAccounts).includes(value.tool))) return null;
      return { title: typeof value.title === 'string' ? value.title.slice(0, 80) : '',
        tool: value.tool };
    } catch { return null; }
  }
  function saveShellHint(profile) {
    try {
      const storage = globalThis.localStorage;
      if (!storage) return;
      if (!productionMode()) { storage.removeItem(SHELL_HINT_KEY); return; }
      storage.setItem(SHELL_HINT_KEY, JSON.stringify({ version: 1, production: true, tool: toolName(profile), title: String($('session-title').textContent || '').slice(0, 80) }));
    } catch { /* The first screen falls back to the neutral wording. */ }
  }
  function forgetShellHint() { try { globalThis.localStorage?.removeItem(SHELL_HINT_KEY); } catch { /* Nothing stored. */ } }
  function applyShellHint() {
    const hint = readShellHint();
    if (!hint) return false;
    document.querySelector('.demo-pill').textContent = '正在连接电脑…';
    document.querySelector('.count').textContent = '正在读取';
    document.querySelector('.sidebar-intro').textContent = '选择对话或项目窗口，操作电脑中的对应原程序。';
    document.querySelector('.sidebar-foot').textContent = '草稿和阅读位置按会话保存在本设备。';
    document.querySelector('.sample-label').textContent = '正在连接';
    document.querySelector('.profiles').replaceChildren(make('p', 'sidebar-empty', '正在读取对话和项目窗口…'));
    for (const selector of ['.real-profiles', '.reserved-profile', '.protected-profile']) { const node = document.querySelector(selector); if (node) node.hidden = true; }
    if ($('codex-directory-actions')) $('codex-directory-actions').hidden = true;
    document.querySelector('label[for="prompt"]').textContent = '连接电脑后输入任务';
    $('prompt').placeholder = '连接电脑后即可输入…';
    document.querySelector('.composer-footnote').textContent = '草稿自动保存在本设备，恢复时不会自动发送。';
    $('session-title').textContent = hint.title || '正在连接电脑';
    $('session-overline').textContent = (hint.tool ? hint.tool.toUpperCase() : 'AIMIX') + ' / WORKSPACE';
    $('target-label').textContent = '正在连接电脑…';
    return true;
  }

  function installProfiles(nextProfiles, instanceId) {
    let replacedCurrent = null;
    const previousCurrent = profileFor(current);
    const previousProfiles = new Map(profiles.map(profile => [profile.id, profile]));
    profiles = nextProfiles.filter((profile) => profile && typeof profile.id === 'string' && typeof profile.label === 'string' &&
      !bridge?.isRetiredProfile?.(profile.id) && !bridge?.isRetiredProfile?.(profile.accountProfileId));
    if (productionMode()) {
      const candidates = profiles.filter(codexDesktop);
      const remembered = sessionMemory?.selected()?.profileId;
      const preferred = bridge.productionWorkspace.preferredCodexThreadId ? 'codex-' + bridge.productionWorkspace.preferredCodexThreadId : null;
      const chosen = candidates.find(profile => profile.id === selectedCodexProfileId) || candidates.find(profile => profile.id === current) ||
        candidates.find(profile => profile.id === remembered) || candidates.find(profile => profile.id === preferred) || candidates[0];
      selectedCodexProfileId = chosen?.id || null;
      const waiting = (id, label, provider) => ({ id, label, provider, kind: 'real', status: 'unbound', source: 'workspace-slot', capabilities: { read: false, write: false, stop: false } });
      const claudeProfiles = profiles.filter(profile => claudeAccount(profile));
      for (const [id, label] of visibleClaudeAccounts()) {
        if (!claudeProfiles.some(profile => profile.id === id)) claudeProfiles.push(waiting(id, label, 'claude'));
      }
      // A closed window must never move an unsent draft to another live window.
      if (previousCurrent?.window && claudeAccount(previousCurrent) && !claudeProfiles.some(profile => profile.id === current)) {
        claudeProfiles.push({ ...previousCurrent, status: 'unbound', window: { ...previousCurrent.window, running: false },
          capabilities: { read: false, write: false, stop: false }, control: { ...previousCurrent.control, available: false, state: 'error' } });
      }
      profiles = [...(candidates.length ? candidates : [waiting('codex-workspace', 'Codex', 'codex')]), ...claudeProfiles];
    }
    const available = profiles.filter(selectableProfile);
    if (!available.length) throw new Error('服务没有开放可用的测试或只读入口。');
    if (!available.some((profile) => profile.id === selectedCodexProfileId && codexDesktop(profile))) {
      let saved;
      try { saved = leaseStorage()?.getItem('aimix:last-profile'); } catch { /* Optional tab state. */ }
      selectedCodexProfileId = available.find((profile) => codexDesktop(profile) && (profile.id === current || profile.id === saved))?.id ||
        available.find(codexDesktop)?.id || null;
    }
    const list = document.querySelector('.profiles');
    if (!productionMode()) list.replaceChildren();
    if (shellHintApplied) {
      // The first paint assumed the real workspace. A test service restores
      // the blocks that wording had hidden; the real one re-renders them below.
      shellHintApplied = false;
      if (!productionMode()) {
        const real = document.querySelector('.real-profiles'); if (real) real.hidden = false;
        if ($('codex-directory-actions')) $('codex-directory-actions').hidden = false;
      }
    }
    for (const profile of available) {
      const previous = sessions.get(profile.id), nextScope = scopeFor(profile);
      if (previous && scopeKey(previous.memoryScope) !== scopeKey(nextScope)) {
        if (recoveryPreview?.profileId === profile.id) discardRecoveryPreview(true);
        if (current === profile.id) { checkpointCurrent({ input: true, flush: true }); closeConnection(); generation++; replacedCurrent = profile.id; current = null; }
        else { saveDraft(previous); sessionMemory?.flush(); }
        previous.sendVersion++; previous.actionVersion++; previous.palVersion++; previous.instanceId = '';
        forgetControl(previous); releaseHistory(previous); sessions.delete(profile.id);
      }
      if (!sessions.has(profile.id)) {
        sessions.set(profile.id, createSession(profile, instanceId));
        restoreLease(sessions.get(profile.id));
      }
      const session = sessions.get(profile.id);
      if (previous) resyncCodexHistorySource(session, profile);
      if (previous && claudeConsoleSource(profile) && (session.needsSourceSync || !claudeDirect(profile) || !claudeDirect(previousProfiles.get(profile.id)))) {
        applyProfileState(profile.id, profile);
        setSourceStatus(session, profile.executionStatus || profile.sourceStatus);
        setStatus(session, profile.status);
      }
      if (claudeDirect(profile)) forgetControl(sessions.get(profile.id));
      if (productionMode()) continue;
      if (codexDesktop(profile) && profile.id !== selectedCodexProfileId) continue;
      const button = make('button', 'profile' + (profile.id === current ? ' selected' : ''));
      button.type = 'button';
      button.dataset.profile = profile.id;
      button.setAttribute('aria-pressed', String(profile.id === current));
      const mark = make('span', 'profile-mark ' + (profile.provider === 'claude' ? 'claude-mark' : 'codex-mark'), profile.provider === 'claude' ? '✳' : '⌘');
      mark.setAttribute('aria-hidden', 'true');
      const copy = make('span', 'profile-copy');
      copy.append(make('strong', '', productionMode() ? toolName(profile) : profile.label), make('span', '', productionMode() ?
        toolStatus(profile) :
        codexDesktop(profile) ? (profile.protected ? '开发对话受保护 · 只读' : '原桌面对话 · 直接操作') : claudeDirect(profile) ? '原 Claude CLI · 直接操作' : palAvailable(profile) ? '原 CLI · 控制默认关闭' : readOnlyReal(profile) ? '指定会话 · 仅核对，不发送' : '本地测试程序 · 无 AI'));
      button.append(mark, copy);
      button.addEventListener('click', () => selectProfile(profile.id));
      list.append(button);
    }
    const pal = profileFor('pal-cli-lab');
    document.querySelector('.reserved-profile').hidden = !pal || Boolean(readOnlyReal(pal));
    const realSection = document.querySelector('.real-profiles');
    if (realSection) realSection.hidden = !pal || Boolean(readOnlyReal(pal));
    if (pal) document.querySelector('.reserved-profile strong').textContent = pal.label;
    const palNote = document.querySelector('.reserved-profile small');
    if (palNote) palNote.textContent = presetNotice(pal) || (pal?.status === 'error' ? '登记信息不可用，读取已停止' : '等待你指定，当前未连接');
    if (document.querySelector('.protected-profile')) document.querySelector('.protected-profile').hidden = true;
    const fixtures = available.filter(writable).length;
    const shownProfiles = available.filter((profile) => !codexDesktop(profile) || profile.id === selectedCodexProfileId);
    const realCount = shownProfiles.filter(readOnlyReal).length;
    const controlCount = shownProfiles.filter(controlAvailable).length;
    const hasCodex = available.some((profile) => profile.id === 'codex-local' && readOnlyReal(profile));
    document.querySelector('.demo-pill').textContent = hasCodex ? '本机功能验证 · Codex 只读' : realCount ? '本机功能验证 · 会话只读' : '本地实验连接 · 测试程序';
    document.querySelector('.sidebar-intro').textContent = available.some(directAvailable) ? '选择已绑定的 Claude 或 Codex 对话，即可直接操作原进程；各账号记录和草稿独立。' : palAvailable(pal) ? 'Pal 保持原有控制流程；Codex 可选择原桌面对话。实验入口仍是测试程序。' : hasCodex ? 'Codex 显示原有会话记录；选择原桌面对话后直接操作。实验入口仍是测试程序。' :
      realCount ? '已绑定会话仅用于只读核对；实验入口仍是测试程序。' : '实验入口均为本地测试程序；真实会话仅在明确绑定后开放只读显示。';
    document.querySelector('.sidebar-foot').textContent = controlCount ? '操作当前选择的原对话，草稿与记录分别保留。' : hasCodex ? 'Codex 当前入口只读。测试文本保存在项目 .aimix-lab 日志。' :
      '测试文本保存在项目 .aimix-lab 日志；真实会话仅在明确绑定后只读展示。';
    document.querySelector('.count').textContent = String(fixtures).padStart(2, '0') + ' 实验' + (realCount - controlCount ? ' · ' + (realCount - controlCount) + ' 只读' : '') + (controlCount ? ' · ' + controlCount + ' 控制' : '');
    document.querySelector('.profiles').setAttribute('aria-label', '选择测试或已绑定会话');
    if (productionMode()) {
      document.querySelector('.reserved-profile').hidden = true;
      if (document.querySelector('.protected-profile')) document.querySelector('.protected-profile').hidden = true;
      if (document.querySelector('.real-profiles')) document.querySelector('.real-profiles').hidden = true;
      document.querySelector('.count').textContent = (visibleClaudeAccounts().length + 1) + ' 个工作入口';
      document.querySelector('.sidebar-intro').textContent = '选择对话或项目窗口，在当前工作台继续交流。';
      document.querySelector('.sidebar-foot').textContent = '草稿和阅读位置按会话保存在本设备。';
      document.querySelector('.profiles').setAttribute('aria-label', '选择 AI 工作入口');
      const windowNote = document.querySelector('.window-note');
      if (windowNote) windowNote.textContent = '终端快照来自明确选中的原 Claude CLI。';
      renderWorkspaceSidebar();
    }
    if (replacedCurrent && available.some(profile => profile.id === replacedCurrent)) {
      selectProfile(replacedCurrent);
      notify('原应用已切换到另一个会话，旧草稿保留在原会话中。');
    }
    observeTransferActivity();
    return available;
  }

  // The Codex conversation directory (choosing and creating conversations) lives in src/app-codex-directory.js; these accessors are all it shares.
  const codexDirectoryFeature = globalThis.AImixAppCodexDirectory.create({
    get $() { return $; },
    get bridge() { return bridge; },
    get cancelCodexDirectoryRead() { return cancelCodexDirectoryRead; },
    get checkpointCurrent() { return checkpointCurrent; },
    get closeConnection() { return closeConnection; },
    get codexCatalog() { return codexCatalog; }, set codexCatalog(value) { codexCatalog = value; },
    get codexCatalogVersion() { return codexCatalogVersion; }, set codexCatalogVersion(value) { codexCatalogVersion = value; },
    get codexCreateUnknown() { return codexCreateUnknown; }, set codexCreateUnknown(value) { codexCreateUnknown = value; },
    get codexDesktop() { return codexDesktop; },
    get codexDialogBusy() { return codexDialogBusy; }, set codexDialogBusy(value) { codexDialogBusy = value; },
    get codexDirectoryRead() { return codexDirectoryRead; }, set codexDirectoryRead(value) { codexDirectoryRead = value; },
    get codexHistoryOnly() { return codexHistoryOnly; },
    get codexHistorySource() { return codexHistorySource; },
    get codexOlder() { return codexOlder; }, set codexOlder(value) { codexOlder = value; },
    get codexOpening() { return codexOpening; }, set codexOpening(value) { codexOpening = value; },
    get codexWorkspacePending() { return codexWorkspacePending; },
    get codexWorkspaceRetryId() { return codexWorkspaceRetryId; }, set codexWorkspaceRetryId(value) { codexWorkspaceRetryId = value; },
    get current() { return current; },
    get gatewayExitState() { return gatewayExitState; },
    get generation() { return generation; }, set generation(value) { generation = value; },
    get handleDeviceAuth() { return handleDeviceAuth; },
    get installProfiles() { return installProfiles; },
    get make() { return make; },
    get notify() { return notify; },
    get profileFor() { return profileFor; },
    get profiles() { return profiles; },
    get renderControls() { return renderControls; },
    get renderWorkspaceSidebar() { return renderWorkspaceSidebar; },
    get retryDelay() { return retryDelay; }, set retryDelay(value) { retryDelay = value; },
    get selectedCodexProfileId() { return selectedCodexProfileId; }, set selectedCodexProfileId(value) { selectedCodexProfileId = value; },
    get selectProfile() { return selectProfile; },
    get sessions() { return sessions; },
    get stream() { return stream; },
    get syncAndStream() { return syncAndStream; }
  });
  function codexFeedback(...args) { return codexDirectoryFeature.codexFeedback(...args); }
  function renderCodexDirectory(...args) { return codexDirectoryFeature.renderCodexDirectory(...args); }
  function loadOlderCodexConversations(...args) { return codexDirectoryFeature.loadOlderCodexConversations(...args); }
  function refreshCodexDirectory(...args) { return codexDirectoryFeature.refreshCodexDirectory(...args); }
  function openCodexDirectory(...args) { return codexDirectoryFeature.openCodexDirectory(...args); }
  function closeCodexDirectory(...args) { return codexDirectoryFeature.closeCodexDirectory(...args); }
  function chooseCodexConversation(...args) { return codexDirectoryFeature.chooseCodexConversation(...args); }
  function createCodexConversation(...args) { return codexDirectoryFeature.createCodexConversation(...args); }




  // afterSnapshot: the first screen came from the computer's last discovery;
  // this full read confirms which windows and conversations exist right now.
  async function refreshWorkspaceSidebar({ afterSnapshot = false } = {}) {
    if ((!productionMode() && !afterSnapshot) || !foreground() || networkDisconnected || gatewayExitState !== 'idle' || sidebarRefreshing || booting || applicationBusy) return;
    sidebarRefreshing = true; sidebarRefreshError = ''; renderWorkspaceSidebar();
    const client = bridge;
    try {
      const data = await client.bootstrap();
      if (client !== bridge || !foreground() || gatewayExitState !== 'idle') return;
      if (reconcileInstance(data.instanceId)) return;
      const available = installProfiles(data.profiles, data.instanceId);
      if (!current || !available.some(profile => profile.id === current)) selectProfile(preferredProfile(available));
      adoptNewClaudeWindow();
      renderControls();
      await resumeRecoveredClaudeSource();
      if (productionMode() && !afterSnapshot && !codexDialogBusy) await refreshCodexDirectory({ background: true });
    } catch (error) {
      if (!handleDeviceAuth(error)) sidebarRefreshError = '列表更新失败，可点击刷新重试。';
    } finally {
      sidebarRefreshing = false; renderWorkspaceSidebar();
    }
  }

  async function resumeRecoveredClaudeSource() {
    const session = sessions.get(current), profile = profileFor(current);
    if (!session?.needsSourceSync || !claudeDirect(profile) || session.syncing || !foreground() || gatewayExitState !== 'idle' || session.instanceId !== bridge.instanceId) return;
    closeConnection();
    await syncAndStream(current, ++generation);
  }







  let applicationSnapshot = null;
  // A list read skipped while the page was hidden or offline.
  let applicationRefreshMissed = false;
  let applicationBusy = false;
  let applicationTimer = null;





  let questionTarget = null, questionUnknown = null;
  // Answering an AI's questions from the phone lives in src/app-questions.js; these accessors are all it shares.
  const questionsFeature = globalThis.AImixAppQuestions.create({
    get $() { return $; },
    get answerRefusalReasons() { return answerRefusalReasons; },
    get applyProfileState() { return applyProfileState; },
    get bridge() { return bridge; },
    get closeConnection() { return closeConnection; },
    get codexDesktop() { return codexDesktop; },
    get codexDesktopStopped() { return codexDesktopStopped; },
    get conversationChanged() { return conversationChanged; },
    get current() { return current; },
    get directAvailable() { return directAvailable; },
    get dismissedQuestions() { return dismissedQuestions; },
    get foreground() { return foreground; },
    get gatewayExitState() { return gatewayExitState; },
    get generation() { return generation; }, set generation(value) { generation = value; },
    get handleDeviceAuth() { return handleDeviceAuth; },
    get make() { return make; },
    get networkDisconnected() { return networkDisconnected; },
    get notify() { return notify; },
    get profileFor() { return profileFor; },
    get questionKey() { return questionKey; },
    get questionTarget() { return questionTarget; }, set questionTarget(value) { questionTarget = value; },
    get questionUnknown() { return questionUnknown; }, set questionUnknown(value) { questionUnknown = value; },
    get removeInsertedLineBreak() { return removeInsertedLineBreak; },
    get renderControls() { return renderControls; },
    get sessions() { return sessions; },
    get syncAndStream() { return syncAndStream; }
  });
  function clearQuestionDraft(...args) { return questionsFeature.clearQuestionDraft(...args); }
  function forgetQuestionSubmission(...args) { return questionsFeature.forgetQuestionSubmission(...args); }
  function answerWasRejected(...args) { return questionsFeature.answerWasRejected(...args); }
  function rejectQuestionAnswer(...args) { return questionsFeature.rejectQuestionAnswer(...args); }
  function settleQuestionAnswer(...args) { return questionsFeature.settleQuestionAnswer(...args); }
  function renderQuestionControls(...args) { return questionsFeature.renderQuestionControls(...args); }
  function dismissQuestion(...args) { return questionsFeature.dismissQuestion(...args); }
  function refreshQuestions(...args) { return questionsFeature.refreshQuestions(...args); }
  function submitQuestion(...args) { return questionsFeature.submitQuestion(...args); }
  const dismissedQuestions = new Set();
  const answerRefusalReasons = new Map([
    ['电脑的前台窗口或输入焦点已切换。', ['UI_ANSWER_WINDOW_CHANGED', 'UI_STOP_WINDOW_CHANGED', 'UI_STOP_WINDOW_NOT_FOREGROUND', 'CREATE_WINDOW_CHANGED', 'CREATE_WINDOW_NOT_FOREGROUND']],
    ['暂时无法定位 Codex 窗口。', ['CREATE_WINDOW_UNCONFIRMED', 'CODEX_DESKTOP_UNAVAILABLE']],
    ['电脑上的问题卡尚未加载。', ['UI_ANSWER_CARD_UNAVAILABLE', 'CODEX_QUESTION_NAVIGATION_UNAVAILABLE', 'QUESTION_SNAPSHOT_UNAVAILABLE']],
    ['电脑上的问题内容或步骤已变化，请重新同步问题。', ['UI_ANSWER_CARD_CHANGED', 'QUESTION_CHANGED']],
    ['电脑已切换到另一段对话或回合，请重新同步。', ['UI_ANSWER_THREAD_CHANGED', 'UI_STOP_THREAD_CHANGED', 'QUESTION_TURN_CHANGED', 'QUESTION_OWNER_CHANGED', 'CODEX_STATE_CHANGED', 'CONVERSATION_CHANGED']],
    ['桌面问题卡里已有不同的草稿。', ['UI_ANSWER_DRAFT_CHANGED']],
    ['桌面问题卡的提交按钮尚未启用。', ['UI_ANSWER_SUBMIT_DISABLED']],
    ['电脑上的鼠标或键盘正在使用，请稍后再试。', ['UI_ANSWER_POINTER_BUSY', 'UI_STOP_KEYBOARD_BUSY']],
    ['电脑上的鼠标位置已变化。', ['UI_ANSWER_POINTER_CHANGED']],
    ['桌面答题按钮被遮挡或无法点击。', ['UI_ANSWER_POINTER_OBSCURED', 'UI_ANSWER_POINTER_UNAVAILABLE', 'UI_ANSWER_POINTER_FAILED']],
    ['有多个匹配的问题或选项，暂时无法确定提交目标。', ['QUESTION_AMBIGUOUS', 'UI_ANSWER_OPTIONS_AMBIGUOUS']],
    ['当前回合或工作目录尚待核对。', ['QUESTION_TURN_UNCONFIRMED', 'QUESTION_CONTEXT_UNCONFIRMED', 'CODEX_WORKSPACE_UNVERIFIED']],
    ['答案与目前的问题格式不匹配，请重新同步后核对各项。', ['INVALID_QUESTION_ANSWERS', 'INVALID_UI_ANSWER_REQUEST']]
  ].flatMap(([reason, codes]) => codes.map(code => [code, reason])));
  answerRefusalReasons.set('UI_ANSWER_LINK_SHORTCUT_UNAVAILABLE', '电脑没有完成 Codex 的复制聊天链接快捷键。');
  answerRefusalReasons.set('UI_ANSWER_LINK_NOT_COPIED', 'Codex 窗口没有生成新的聊天链接，当前聊天编号无法核对。');
  const questionKey = target => target ? target.id + ':' + target.instanceId + ':' + target.request.requestId : '';


  // final: false while a snapshot's background discovery is still running. A
  // window that discovery has not reported yet keeps its notification target,
  // which is opened (or reported unavailable) once the discovery has finished.
  async function openNotificationTarget({ final = true } = {}) {
    const hash = typeof location.hash === 'string' ? location.hash : '';
    if (!hash.startsWith('#notify=')) return;
    const params = new URLSearchParams(hash.slice(1)), selected = params.get('notify'), thread = params.get('thread'), source = params.get('source');
    // Alert notifications open a fixed read-only view, never a conversation.
    if (['system', 'quota'].includes(selected) && [...params.keys()].every(key => key === 'notify')) {
      try { window.history?.replaceState?.(null, '', location.pathname + location.search); } catch { /* Navigation remains safe without URL cleanup. */ }
      if (selected === 'system') { if (showClaudeDialog('system-status-dialog')) void refreshSystemStatus(); }
      else if (showClaudeDialog('quota-overview-dialog')) void refreshQuotaOverview();
      return;
    }
    if ([...params.keys()].some(key => !['notify', 'thread', 'source'].includes(key)) || (selected !== 'codex' && !activeClaudeAccount(selected)) || (thread && !UUID.test(thread))) return;
    if (source && (selected === 'codex' || !/^(?:pal-cli-lab|claude-xx|claude-line02)(?:--[a-f0-9]{24})?$/.test(source) || source.split('--')[0] !== selected)) return;
    const clearTarget = () => { try { window.history?.replaceState?.(null, '', location.pathname + location.search); } catch { /* Navigation remains safe without URL cleanup. */ } };
    if (selected === 'codex' && thread) {
      clearTarget();
      await chooseCodexConversation(thread, { known: true });
    }
    else {
      const profile = selected === 'codex' ? profiles.find(codexDesktop) : profileFor(source || selected);
      const available = profile && profile.window?.running !== false && (!thread || profile.conversationId === thread);
      if (!available && !final) return;
      clearTarget();
      if (available) selectProfile(profile.id);
      else notify('该通知对应的原窗口已关闭或当前不可用。');
    }
    void refreshQuestions();
  }
  // A notification tapped while the page is already open changes only its
  // hash (or the Android shell signals it). It is opened once the page is in
  // the foreground and not starting up; a starting page handles it itself.
  let notificationQueued = false;
  function notificationArrived() {
    if (!String(location.hash || '').startsWith('#notify=') || notificationQueued) return;
    notificationQueued = true;
    const run = () => {
      if (!notificationQueued) return;
      if (booting) { setTimeout(run, 250); return; }
      if (!foreground()) {
        document.addEventListener?.('visibilitychange', run, { once: true });
        window.addEventListener('aimix:resume', run, { once: true });
        return;
      }
      notificationQueued = false;
      if (bridge?.instanceId && gatewayExitState === 'idle') void openNotificationTarget();
    };
    run();
  }
  window.addEventListener('hashchange', notificationArrived);
  window.addEventListener('aimix:notification', notificationArrived);

  function bootstrap() {
    if (booting) return bootstrapTask;
    if (gatewayExitState !== 'idle' || !foreground() || networkDisconnected) return;
    void refreshTransfer();
    clearTimeout(bootstrapRetryTimer); bootstrapRetryTimer = null;
    const version = ++bootstrapVersion, controller = new AbortController();
    bootstrapController = controller;
    const valid = () => version === bootstrapVersion && !controller.signal.aborted && foreground() && !networkDisconnected && gatewayExitState === 'idle';
    booting = true;
    renderControls();
    let confirmDirectory = false;
    const task = (async () => { try {
      if (!globalThis.AImixTimelineWindow) throw new Error('历史显示组件未加载，请刷新页面。');
      if (!bridge) bridge = new globalThis.AImixBridge.BridgeClient();
      // Open from the computer's last completed discovery, then confirm the
      // current windows in the background instead of waiting for a new scan.
      const data = await bridge.bootstrap({ signal: controller.signal, snapshot: true });
      if (!valid()) return;
      confirmDirectory = data.discovery?.refreshing === true;
      clearStaleLeases(data.instanceId);
      const remembered = sessionMemory?.selected();
      if (remembered?.profileId.startsWith('codex-') && UUID.test(remembered.profileId.slice(6)) && !bridge.profiles.some(profile => profile.id === remembered.profileId)) {
        try {
          if (remembered.profileId === 'codex-' + remembered.conversationId) await bridge.selectConversation(remembered.conversationId, { known: true });
        } catch (error) {
          if (handleDeviceAuth(error)) return;
          if (valid() && (error.code === 'CODEX_WORKSPACE_UNVERIFIED' || error.code === 'CODEX_WORKSPACE_CHANGED')) codexWorkspaceRetryId = remembered.conversationId;
        }
      }
      if (!valid()) return;
      const available = installProfiles(bridge.profiles, data.instanceId);
      selectProfile(preferredProfile(available));
      await openNotificationTarget({ final: !confirmDirectory });
      if (!valid()) return;
      bootstrapRetryDelay = 1000;
      if (productionMode()) void refreshCodexDirectory();
      connectionHealth?.refresh(); storageNotice();
      void refreshApplications();
    } catch (error) {
      if (!valid()) return;
      if (handleDeviceAuth(error)) return;
      emptyMessage('本地服务未连接：' + error.message + ' 正在自动重连，也可点击「重新同步记录」重试。');
      notify(error.message);
      bootstrapRetryTimer = setTimeout(() => { bootstrapRetryTimer = null; void bootstrap(); }, bootstrapRetryDelay);
      bootstrapRetryDelay = Math.min(bootstrapRetryDelay * 2, 10000);
    } finally {
      const active = version === bootstrapVersion;
      if (active) { booting = false; bootstrapTask = null; bootstrapController = null; renderControls(); }
      if (active && confirmDirectory) void refreshWorkspaceSidebar({ afterSnapshot: true }).then(() => openNotificationTarget());
    } })();
    bootstrapTask = task;
    return task;
  }

  $('transfer-open')?.addEventListener('click', () => { void openTransfer(); });
  $('transfer-progress-open')?.addEventListener('click', openTransferProgress);
  $('transfer-close')?.addEventListener('click', () => { transferDraft = null; hideClaudeDialog('transfer-dialog'); });
  $('transfer-dialog')?.addEventListener('cancel', event => { event.preventDefault(); transferDraft = null; hideClaudeDialog('transfer-dialog'); });
  $('transfer-form')?.addEventListener('submit', submitTransfer);
  $('transfer-keep')?.addEventListener('change', renderTransferForm);
  $('transfer-workspace')?.addEventListener('change', () => {
    if (!transferDraft?.data || $('transfer-workspace').disabled) return;
    transferDraft.workspace = $('transfer-workspace').value || null; renderTransferForm();
  });
  $('transfer-preview')?.addEventListener('click', previewTransfer);
  $('transfer-blocked-open')?.addEventListener('click', () => {
    const requestId = transferDraft?.data?.blockedRequestId;
    if (!/^[A-Za-z0-9_-]{8,80}$/.test(requestId || '') || transferPosting) return;
    transferJob = { requestId, record: null, autoNavigate: false, error: '' }; openTransferProgress();
  });
  $('transfer-refresh')?.addEventListener('click', () => { void refreshTransfer(); });
  $('transfer-target-open')?.addEventListener('click', openTransferTarget);
  $('transfer-copy')?.addEventListener('click', copyTransferMessage);
  $('transfer-acknowledge')?.addEventListener('click', () => { void acknowledgeTransfer(); });
  $('transfer-retry')?.addEventListener('click', () => { if (!$('transfer-retry').hidden && transferJob?.record?.canRetry === true) void openTransfer(current, transferJob.requestId); });
  $('composer').addEventListener('submit', (event) => { event.preventDefault(); sendMessage(); });
  $('question-form')?.addEventListener('submit', submitQuestion);
  $('question-submit')?.addEventListener('click', event => {
    if ($('question-submit').type === 'button' && questionTarget?.request.delivery === 'followup') void submitQuestion(event, true);
  });
  $('question-refresh')?.addEventListener('click', () => { void refreshQuestions(); });
  $('question-dismiss')?.addEventListener('click', dismissQuestion);
  $('question-reopen')?.addEventListener('click', () => { if (questionTarget?.id === current) { dismissedQuestions.delete(questionKey(questionTarget)); $('question-panel').hidden = false; $('question-reopen').hidden = true; } void refreshQuestions(); });
  window.addEventListener('hashchange', () => { void openNotificationTarget(); });
  setInterval(() => { void refreshQuestions(); }, 10000);
  setInterval(() => { void refreshWorkspaceSidebar(); }, 15000);
  $('workspace-list-refresh')?.addEventListener('click', () => { void refreshWorkspaceSidebar(); });
  $('conversation').aimixTimeline = Object.freeze({
    prepareFilter(value, { follow = false } = {}) {
      if (!current) return { follow };
      return { profile: current, instanceId: sessions.get(current).instanceId, follow, anchor: follow ? null : readingAnchor($('conversation')) };
    },
    setFilter(value, transition = {}) {
      if (!current) return;
      cancelReadingRecovery(true);
      const session = sessions.get(current);
      if ((transition.profile && transition.profile !== current) || (transition.instanceId && transition.instanceId !== session.instanceId)) return;
      session.windowPinned = false; session.livePinned = false;
      session.windowStartKey = null;
      renderTimeline(current, { follow: transition.follow === true, preserve: transition.follow !== true, anchorBefore: transition.anchor, reason: 'filter' });
      checkpointCurrent();
    },
    showLatest() {
      if (!current) return;
      cancelReadingRecovery(true);
      const session = sessions.get(current);
      // The stream keeps the newest window in memory. Read it again only when
      // that window is not complete or the connection is not live.
      const cachedLatest = liveWindowAvailable(session);
      session.windowPinned = false; session.livePinned = false;
      session.windowStartKey = null;
      session.restoreReadingPending = null;
      session.savedReading = { rowKey: null, seq: null, offset: 0, followLatest: true };
      if (cachedLatest) {
        session.readingWindowKeys = null; session.windowPage = session.latestPage; session.pageRequest++;
        renderTimeline(current, { follow: true, reason: 'latest' });
        trimHistoryCache(session); checkpointCurrent();
        return;
      }
      if (bridge.historyPagination) { void loadHistoryWindow('latest'); return; }
      renderTimeline(current, { follow: true, reason: 'latest' });
      checkpointCurrent();
    },
    // Called by the shell when the reader is back at the end. Releases only a
    // pause taken inside the newest window, keeps the reading position, and
    // reports whether newer rows were revealed below it.
    resumeLatest({ follow = false } = {}) {
      const session = sessions.get(current);
      if (!session?.windowPinned || !session.livePinned || session.liveWindowIncomplete || session.pageLoading || session.syncing) return false;
      const before = session.visibleKeys.join('\n'), newer = Boolean(session.loadNewer?.element?.parentNode);
      releaseLivePin(session);
      // follow: the reader only tapped while following, so go straight to the
      // newest row. Otherwise rows appear below and reading continues from here.
      renderTimeline(current, follow === true ? { follow: true } : { preserve: true });
      trimHistoryCache(session);
      return newer || before !== session.visibleKeys.join('\n');
    },
    stats() {
      const session = sessions.get(current);
      return session ? { events: session.events.size, rows: session.timelineRows.size, rendered: session.visibleKeys.length, bytes: session.cacheBytes || 0 } : null;
    }
  });
  let composerComposing = false;
  function removeInsertedLineBreak(input) {
    const at = input.selectionStart;
    if (!Number.isInteger(at) || at <= 0 || input.value[at - 1] !== '\n') return;
    const count = at > 1 && input.value[at - 2] === '\r' ? 2 : 1;
    input.value = input.value.slice(0, at - count) + input.value.slice(at);
    input.setSelectionRange?.(at - count, at - count);
  }
  $('prompt').addEventListener('compositionstart', () => { composerComposing = true; });
  $('prompt').addEventListener('compositionend', () => { composerComposing = false; });
  const directKeyboardSend = event => {
    if (composerComposing || event.isComposing || event.keyCode === 229 || !directAvailable(profileFor(current))) return false;
    if (event.cancelable === false) return false;
    event.preventDefault();
    if (!$('prompt').disabled && !$('send').disabled && $('prompt').value.trim()) void sendMessage();
    return true;
  };
  // Shift+Enter keeps its line break where the target takes several lines
  // (Codex). A Claude terminal takes one line, so there Enter in any form sends.
  let composerLineBreak = false;
  $('prompt').addEventListener('keydown', event => {
    composerLineBreak = event.key === 'Enter' && event.shiftKey === true && codexAvailable(profileFor(current));
    if (event.key === 'Enter' && !composerLineBreak) directKeyboardSend(event);
  });
  $('prompt').addEventListener('beforeinput', event => {
    if (['insertLineBreak', 'insertParagraph'].includes(event.inputType) && !composerLineBreak) directKeyboardSend(event);
  });
  $('prompt').addEventListener('input', event => {
    if (!current) return;
    const lineBreak = !composerComposing && !event.isComposing && !composerLineBreak && directAvailable(profileFor(current)) && ['insertLineBreak', 'insertParagraph'].includes(event.inputType);
    composerLineBreak = false;
    if (lineBreak) removeInsertedLineBreak($('prompt'));
    const session = sessions.get(current); session.draft = $('prompt').value; saveDraft(session);
    const profile = profileFor(current);
    if (directAvailable(profile) && session.executionStatus === 'busy') {
      const steering = session.capabilities?.write === true && (codexDesktop(profile) ? session.capabilities?.steer === true : session.capabilities?.busySend === true);
      const sendingDraft = steering && Boolean(session.draft.trim());
      $('send').hidden = !sendingDraft; $('stop').hidden = sendingDraft;
    }
    if (lineBreak && !$('prompt').disabled && !$('send').disabled && session.draft.trim()) void sendMessage();
  });
  $('conversation').addEventListener('scroll', scheduleCheckpoint, { passive: true });
  for (const event of ['wheel', 'touchmove', 'pointerdown']) $('conversation').addEventListener(event, () => cancelReadingRecovery(true), { passive: true });
  $('conversation').addEventListener('keydown', event => { if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(event.key)) cancelReadingRecovery(true); });
  $('app-lifecycle-refresh')?.addEventListener('click', () => refreshApplications({ refreshProfiles: true }));
  $('claude-start-form')?.addEventListener('submit', event => { event.preventDefault(); void startClaudeProject('desktop'); });
  $('claude-start-folder')?.addEventListener('change', renderClaudeStart);
  $('claude-start-existing-form')?.addEventListener('submit', event => { event.preventDefault(); void startClaudeProject('existing-desktop'); });
  $('claude-start-default')?.addEventListener('click', () => { void startClaudeProject('default'); });
  $('claude-start-name')?.addEventListener('input', renderClaudeStart);
  $('claude-start-close')?.addEventListener('click', closeClaudeStart);
  $('claude-start-dialog')?.addEventListener('cancel', event => { event.preventDefault(); if (!applicationBusy) closeClaudeStart(); });
  $('claude-window-close-open')?.addEventListener('click', () => openClaudeWindowClose());
  $('claude-resume-open')?.addEventListener('click', () => { const account = claudeStartTarget?.id; if (account) void openClaudeResume(account); });
  $('claude-resume-here')?.addEventListener('click', () => { const profile = profileFor(current); if (claudeResumeAvailable(profile)) void openClaudeResume(claudeAccount(profile), profile.id); });
  $('claude-resume-close')?.addEventListener('click', closeClaudeResume);
  $('claude-resume-refresh')?.addEventListener('click', () => { void refreshClaudeResume(); });
  $('claude-resume-dialog')?.addEventListener('cancel', event => { if (claudeResumeBusy) event.preventDefault(); else { claudeResumeVersion++; claudeResumeTarget = null; } });
  $('claude-window-close-submit')?.addEventListener('click', () => { void submitClaudeWindowClose(); });
  $('claude-window-close-cancel')?.addEventListener('click', cancelClaudeWindowClose);
  $('claude-window-close-x')?.addEventListener('click', cancelClaudeWindowClose);
  $('claude-window-close-dialog')?.addEventListener('cancel', event => { event.preventDefault(); cancelClaudeWindowClose(); });
  retrySend.addEventListener('click', () => sendMessage(true));
  $('stop').addEventListener('click', () => control('stop'));
  $('clear-demo').addEventListener('click', () => {
    if (current && !controlAvailable(profileFor(current))) control(sessions.get(current).status === 'offline' ? 'connect' : 'disconnect');
  });
  $('pal-control-toggle')?.addEventListener('click', () => {
    if (gatewayExitState !== 'idle' || !palAvailable(profileFor(current)) || directAvailable(profileFor(current))) return;
    closeControlConfirm();
    controlConfirmProfile = current;
    if ($('pal-control-confirm')) $('pal-control-confirm').hidden = false;
    renderControls();
  });
  $('pal-control-cancel')?.addEventListener('click', () => { closeControlConfirm(); renderControls(); });
  $('pal-input-ready')?.addEventListener('change', renderControls);
  $('pal-exclusive-ready')?.addEventListener('change', renderControls);
  $('pal-control-enable')?.addEventListener('click', () => performPalAction('connect'));
  $('pal-control-release')?.addEventListener('click', () => performPalAction('disconnect'));
  $('pal-control-renew')?.addEventListener('click', () => performPalAction('renew'));
  acknowledgeCodex.addEventListener('click', () => performDirectAction('acknowledge'));
  $('claude-usage-open')?.addEventListener('click', () => openClaudeUsage());
  $('claude-usage-refresh')?.addEventListener('click', refreshClaudeUsage);
  $('claude-usage-recover')?.addEventListener('click', () => {
    if (claudeUsageTarget?.profileId !== current) return;
    claudeUsageTarget.error = ''; performDirectAction('acknowledge');
  });
  function dismissClaudeUsage() {
    const session = sessions.get(claudeUsageTarget?.profileId);
    if (claudeUsageTarget?.readOnly) {
      hideClaudeDialog('claude-usage-dialog'); claudeUsageTarget = null; claudeUsageVersion++; claudeUsageBusy = false; return;
    }
    if (!claudeUsageBusy && !session?.actionBusy && usagePanel(session) && session.capabilities?.closePanel === true) return closeClaudeUsage();
    hideClaudeDialog('claude-usage-dialog');
  }
  $('claude-usage-close')?.addEventListener('click', dismissClaudeUsage);
  $('claude-usage-return')?.addEventListener('click', closeClaudeUsage);
  $('claude-usage-dialog')?.addEventListener('cancel', (event) => { event.preventDefault(); void dismissClaudeUsage(); });
  $('claude-context-open')?.addEventListener('click', openClaudeContext);
  $('claude-context-close')?.addEventListener('click', closeClaudeContext);
  $('claude-context-refresh')?.addEventListener('click', refreshClaudeContext);
  $('claude-context-compact')?.addEventListener('click', compactClaudeContext);
  $('claude-context-dialog')?.addEventListener('cancel', event => { event.preventDefault(); closeClaudeContext(); });
  $('claude-effort-open')?.addEventListener('click', openClaudeEffort);
  $('claude-effort-close')?.addEventListener('click', () => hideClaudeDialog('claude-effort-dialog'));
  $('claude-effort-form')?.addEventListener('submit', event => { event.preventDefault(); void changeClaudeEffort($('claude-effort-level').value); });
  $('system-status-open')?.addEventListener('click', () => { if (showClaudeDialog('system-status-dialog')) void refreshSystemStatus(); });
  $('system-status-refresh')?.addEventListener('click', () => { void refreshSystemStatus(); });
  $('system-status-close')?.addEventListener('click', () => hideClaudeDialog('system-status-dialog'));
  $('quota-overview-open')?.addEventListener('click', () => { if (showClaudeDialog('quota-overview-dialog')) void refreshQuotaOverview(); });
  $('quota-overview-refresh')?.addEventListener('click', () => { void refreshQuotaOverview(); });
  $('quota-overview-close')?.addEventListener('click', () => hideClaudeDialog('quota-overview-dialog'));
  $('project-changes-open')?.addEventListener('click', openProjectChanges);
  $('project-changes-refresh')?.addEventListener('click', () => { void refreshProjectChanges(); });
  $('project-changes-close')?.addEventListener('click', () => { projectChangesTarget = null; hideClaudeDialog('project-changes-dialog'); });
  $('project-changes-dialog')?.addEventListener('close', () => { projectChangesTarget = null; });
  $('attach-file')?.addEventListener('click', () => { if (!attachmentBusy && composerTarget(profileFor(current))) $('attach-input').click(); });
  $('attach-input')?.addEventListener('change', event => {
    const file = event.target.files?.[0]; event.target.value = '';
    if (file) void attachFile(file);
  });
  $('codex-usage-open')?.addEventListener('click', () => { if (showClaudeDialog('codex-usage-dialog')) void refreshCodexUsage(); });
  $('codex-usage-close')?.addEventListener('click', () => hideClaudeDialog('codex-usage-dialog'));
  $('codex-usage-refresh')?.addEventListener('click', () => { void refreshCodexUsage(); });
  $('claude-projects-open')?.addEventListener('click', openClaudeProjects);
  $('claude-projects-refresh')?.addEventListener('click', refreshClaudeProjects);
  $('claude-projects-close')?.addEventListener('click', closeClaudeProjects);
  $('claude-project-search')?.addEventListener('input', renderClaudeProjects);
  $('claude-projects-dialog')?.addEventListener('cancel', (event) => { event.preventDefault(); closeClaudeProjects(); });
  $('claude-project-preview-form')?.addEventListener('submit', (event) => { event.preventDefault(); previewAndSelectClaudeProject(); });
  $('claude-project-path')?.addEventListener('input', () => {
    if (!claudeProjectsTarget) return;
    claudeProjectsTarget.pathEdited = true;
    const session = sessions.get(claudeProjectsTarget.profileId); if (session) session.projectPathDraft = $('claude-project-path').value;
  });
  $('codex-conversations-open')?.addEventListener('click', () => openCodexDirectory());
  $('codex-new-open')?.addEventListener('click', () => openCodexDirectory(true));
  $('codex-directory-close')?.addEventListener('click', closeCodexDirectory);
  $('codex-directory-dialog')?.addEventListener('cancel', (event) => { if (codexDialogBusy) event.preventDefault(); });
  $('codex-catalog-refresh')?.addEventListener('click', () => { codexOlder = null; void refreshCodexDirectory(); });
  $('codex-catalog-older')?.addEventListener('click', loadOlderCodexConversations);
  $('codex-create-form')?.addEventListener('submit', (event) => { event.preventDefault(); createCodexConversation(); });
  $('codex-create-reset')?.addEventListener('click', () => {
    if (codexDialogBusy || gatewayExitState !== 'idle') return;
    codexCreateUnknown = false;
    codexFeedback('已允许下一次明确的新建操作。再次点击「新建并发送」会创建另一个对话，不是重试上次请求。');
    renderCodexDirectory();
  });
  $('gateway-logout')?.addEventListener('click', async () => {
    if (gatewayExitState !== 'idle' || bridge?.gateway?.authenticated !== true) return;
    freezeGatewayPage('pending');
    renderControls();
    try {
      await bridge.logoutDevice();
      checkpointCurrent({ input: true, flush: true });
      for (const session of sessions.values()) forgetControl(session);
      forgetShellHint();
      gatewayExitState = 'done';
      renderControls();
      location.replace('/gateway/pair');
    } catch (error) {
      if (handleDeviceAuth(error)) return;
      gatewayExitState = 'unknown';
      renderControls();
    }
  });
  $('gateway-check')?.addEventListener('click', () => { if (gatewayExitState === 'unknown') location.replace('/'); });
  $('replay').addEventListener('click', () => {
    if (!current) { bootstrap(); return; }
    if (productionMode() && !readable(profileFor(current))) { void resumeConnection(); return; }
    closeConnection();
    retryDelay = 1000;
    syncAndStream(current, ++generation);
  });
  document.querySelectorAll('[data-view]').forEach((button) => button.addEventListener('click', () => {
    const view = button.dataset.view;
    if (!['text', 'window'].includes(view) || button.hidden || button.disabled || (view === 'window' && codexConversationOnly(profileFor(current)))) return;
    if (view === 'text') { clearScreen(); updateScreenPane(); }
    setReaderView(view);
  }));
  $('font-toggle').addEventListener('click', () => {
    largeFont = !largeFont;
    document.documentElement.style.setProperty('--chat-size', largeFont ? '20px' : '16px');
    $('font-toggle').setAttribute('aria-label', largeFont ? '切换为标准字体' : '切换为大号字体');
    $('font-toggle').setAttribute('aria-pressed', String(largeFont));
    sessionMemory?.setPreferences({ largeFont });
  });
  window.addEventListener('pagehide', () => { pauseConnection(); clearScreen(); });
  window.addEventListener('pageshow', (event) => {
    pageSuspended = false;
    if (event.persisted) resumeConnection();
  });
  function resumeConnection({ networkChanged = false, refreshDirectory = false } = {}) {
    const wasSuspended = pageSuspended;
    pageSuspended = false;
    if (globalThis.navigator?.onLine === true) networkDisconnected = false;
    if (gatewayExitState !== 'idle' || !foreground() || networkDisconnected) return;
    void refreshTransfer();
    if (applicationRefreshMissed) void refreshApplications({ refreshProfiles: true });
    const now = Date.now(), repeatedNetwork = networkChanged && now - lastNetworkResumeAt < 1000;
    if (resumePending && !refreshDirectory && (!networkChanged || repeatedNetwork)) return resumePending;
    if (networkChanged && !repeatedNetwork) lastNetworkResumeAt = now;
    if (refreshDirectory && booting) cancelInitialization();
    if (!current) {
      if (networkChanged && !repeatedNetwork && booting) cancelInitialization();
      return bootstrap();
    }
    if (booting) return bootstrapTask;
    const session = sessions.get(current);
    // Android emits its resume slightly after WebView visibility. Coalesce that
    // burst, while an older APK's later network-handoff resume still reconnects.
    if (!refreshDirectory && !wasSuspended && (!networkChanged || repeatedNetwork) && now - lastSyncStartedAt < 1000 &&
        (session?.syncing || stream && ['live', 'connecting'].includes(session?.transport))) return;
    const version = ++resumeVersion, previousGeneration = generation, id = current;
    if (controlAvailable(profileFor(current))) sessions.get(current).controlConnectionUnknown = true;
    closeConnection();
    retryDelay = 1000;
    connectionHealth?.refresh();
    const task = (async () => { try {
      // An authenticated, known source can verify its own state and history
      // immediately. Global process discovery remains a background directory
      // refresh; missing targets and changed instances take the full path.
      if (!refreshDirectory && readable(profileFor(id)) && bridge.instanceId && (!bridge.gatewayRequired || bridge.gateway?.authenticated)) {
        return await syncAndStream(id, ++generation, false, true);
      }
      const controller = new AbortController(); syncController = controller;
      const data = await bridge.bootstrap({ signal: controller.signal });
      if (controller.signal.aborted) return;
      if (version !== resumeVersion || previousGeneration !== generation || !foreground() || gatewayExitState !== 'idle') return;
      const available = installProfiles(data.profiles, data.instanceId);
      if (previousGeneration !== generation) return; // A new conversation was already selected safely.
      if (!available.some(profile => profile.id === current)) { selectProfile(preferredProfile(available)); return; }
      if (reconcileInstance(data.instanceId)) return;
      await syncAndStream(current, ++generation);
    } catch (error) {
      if (handleDeviceAuth(error)) return;
      if (version === resumeVersion && isActive(id, previousGeneration) && foreground()) queueReconnect(id, previousGeneration);
    } finally { if (version === resumeVersion) resumePending = null; } })();
    resumePending = task;
    return task;
  }
  function pauseConnection() {
    checkpointCurrent({ input: true, flush: true });
    pageSuspended = true; resumeVersion++; resumePending = null; generation++; cancelInitialization(); cancelCodexDirectoryRead(); closeConnection(); clearTimeout(applicationTimer);
    clearTimeout(transferTimer); transferTimer = null;
    const session = sessions.get(current); if (session) { session.transport = 'paused'; session.syncing = false; }
    renderControls();
  }
  document.addEventListener?.('visibilitychange', () => { if (document.visibilityState === 'hidden') pauseConnection(); else resumeConnection(); });
  function networkRecovered() { networkDisconnected = false; void resumeConnection({ networkChanged: true }); }
  window.addEventListener('online', networkRecovered);
  window.addEventListener('aimix:networkchange', networkRecovered);
  window.addEventListener('offline', () => { networkDisconnected = true; lastNetworkResumeAt = -Infinity; resumeVersion++; resumePending = null; cancelInitialization(); cancelCodexDirectoryRead(); checkpointCurrent({ input: true, flush: true }); closeConnection(); const session = sessions.get(current); if (session) { session.transport = 'retrying'; session.syncing = false; } connectionHealth?.refresh(); renderControls(); });
  window.addEventListener('blur', () => checkpointCurrent({ input: true, flush: true }));
  window.addEventListener('aimix:checkpoint', () => checkpointCurrent({ input: true, flush: true }));
  window.addEventListener('aimix:pause', pauseConnection);
  window.addEventListener('aimix:resume', () => { networkDisconnected = globalThis.navigator?.onLine === false; void resumeConnection(); });
  document.documentElement.style.setProperty('--chat-size', largeFont ? '20px' : '16px');
  $('font-toggle').setAttribute('aria-pressed', String(largeFont));
  cleanupLegacyCodexControl();
  restoreTransfer();
  configureLabLabels();
  shellHintApplied = applyShellHint();
  emptyMessage(shellHintApplied ? '正在连接电脑…' : '正在读取本地服务状态…');
  bootstrap();
})();
