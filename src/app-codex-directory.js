'use strict';

// The Codex conversation directory (choosing and creating conversations), moved out of src/app.js unchanged. Everything it shares with the
// rest of the workbench (state, DOM helpers, other features) is reached through
// `shared`, whose getters and setters app.js defines over its own bindings.
(function (root) {
  root.AImixAppCodexDirectory = Object.freeze({ create(shared) {
    function codexFeedback(text) {
      if (shared.$('codex-directory-status')) shared.$('codex-directory-status').textContent = text;
    }
    function renderCodexDirectory() {
      shared.renderWorkspaceSidebar();
      const ready = shared.bridge && shared.gatewayExitState === 'idle' && shared.codexCatalog?.instanceId === shared.bridge.instanceId;
      const permission = ready ? shared.codexCatalog.creationPermission : null;
      if (shared.$('codex-catalog-refresh')) shared.$('codex-catalog-refresh').disabled = shared.codexDialogBusy || !shared.bridge || shared.gatewayExitState !== 'idle';
      if (shared.$('codex-create-submit')) shared.$('codex-create-submit').disabled = shared.codexDialogBusy || !ready || !shared.codexCatalog.available || !shared.codexCatalog.canCreate || !permission?.available || !permission.verified || shared.codexCreateUnknown;
      if (shared.$('codex-create-permission')) shared.$('codex-create-permission').textContent = permission?.available && permission.verified ?
        '原桌面新会话设置：' + permission.label + '。创建时会重新读取，并核对实际回合权限。' :
        shared.codexDialogBusy ? '正在读取原桌面的新会话权限…' : '新会话权限尚未确认，请刷新列表后再创建。';
      if (shared.$('codex-create-reset')) shared.$('codex-create-reset').hidden = !shared.codexCreateUnknown;
      if (shared.$('codex-directory-close')) shared.$('codex-directory-close').disabled = shared.codexDialogBusy;
      const list = shared.$('codex-conversation-list'), more = shared.$('codex-catalog-older');
      const older = shared.codexOlder?.instanceId === shared.bridge?.instanceId ? shared.codexOlder : null;
      if (more) {
        more.hidden = !ready || !shared.codexCatalog?.available || older?.cursor === null;
        more.disabled = shared.codexDialogBusy || older?.loading === true;
        more.textContent = older?.loading ? '正在读取…' : older?.error ? '重试读取更早对话' : '加载更早对话';
      }
      if (!list) return;
      list.replaceChildren();
      if (!ready) return;
      if (!shared.codexCatalog.available) return;
      const entries = new Map(shared.codexCatalog.conversations.map(item => [item.id, item]));
      for (const [id, item] of older?.items || []) if (!entries.has(id)) entries.set(id, item);
      if (!entries.size) list.append(shared.make('p', 'codex-empty', '没有可选择的原桌面对话。'));
      for (const item of entries.values()) {
        const button = shared.make('button', 'codex-conversation');
        button.type = 'button';
        button.dataset.threadId = item.id;
        button.disabled = shared.codexDialogBusy;
        const title = shared.make('strong', '', item.title || '未命名对话');
        const status = ({ busy: '正在工作', running: '正在工作', idle: '空闲', completed: '已完成', active: '会话已打开', notLoaded: '最近对话' })[item.status] || '最近对话';
        const note = shared.make('span', '', [item.workspaceLabel, status, item.id === shared.codexWorkspaceRetryId ? '工作目录待核对 · 点按重试' : item.protected ? '开发对话受保护 · 只读' : shared.codexCatalog.historyOnly ? '只读' : '选择后直接操作'].filter(Boolean).join(' · '));
        const identity = shared.make('small', '', item.id);
        button.append(title, note, identity);
        button.addEventListener('click', () => chooseCodexConversation(item.id, { known: true, protectedTarget: item.protected }));
        list.append(button);
      }
    }
    async function loadOlderCodexConversations() {
      if (!shared.bridge || !shared.codexCatalog?.available || shared.codexCatalog.instanceId !== shared.bridge.instanceId || shared.gatewayExitState !== 'idle') return;
      if (shared.codexOlder?.instanceId !== shared.bridge.instanceId) shared.codexOlder = { instanceId: shared.bridge.instanceId, items: new Map(), cursors: new Set() };
      const older = shared.codexOlder;
      if (older.loading || older.cursor === null || shared.codexDialogBusy) return;
      older.loading = true; older.error = false; renderCodexDirectory();
      try {
        const page = await shared.bridge.olderConversations(older.cursor);
        if (older !== shared.codexOlder || page.instanceId !== shared.bridge.instanceId) return;
        if (page.nextCursor && older.cursors.has(page.nextCursor)) throw new Error('历史目录游标重复，请刷新列表。');
        for (const item of page.conversations) older.items.set(item.id, item);
        if (page.nextCursor) older.cursors.add(page.nextCursor);
        older.cursor = page.nextCursor;
      } catch (error) {
        if (shared.handleDeviceAuth(error) || older !== shared.codexOlder) return;
        older.error = true; codexFeedback('更早的对话暂未载入，可重试。');
      } finally {
        older.loading = false; if (older === shared.codexOlder) renderCodexDirectory();
      }
    }
    async function refreshCodexDirectory({ background = false } = {}) {
      if (!shared.bridge || shared.gatewayExitState !== 'idle' || shared.codexDialogBusy || shared.codexDirectoryRead) return;
      const version = ++shared.codexCatalogVersion;
      const blocking = !background || !shared.codexCatalog?.available || shared.codexCatalog.instanceId !== shared.bridge.instanceId;
      const read = { version, blocking, controller: new AbortController() }; shared.codexDirectoryRead = read;
      if (blocking) shared.codexDialogBusy = true;
      codexFeedback('正在读取原桌面的最近对话…');
      renderCodexDirectory();
      try {
        const result = await shared.bridge.conversations({ signal: read.controller.signal });
        if (version !== shared.codexCatalogVersion || result.instanceId !== shared.bridge.instanceId || shared.gatewayExitState !== 'idle') return;
        shared.codexCatalog = result;
        const projects = shared.$('codex-create-project');
        if (projects) {
          const selected = projects.value;
          const blank = shared.make('option', '', '不指定项目'); blank.value = '';
          projects.replaceChildren(blank);
          for (const item of result.projects) { const option = shared.make('option', '', item.name); option.value = item.id; projects.append(option); }
          projects.value = result.projects.some((item) => item.id === selected) ? selected : '';
        }
        codexFeedback(shared.codexCreateUnknown ? '上次新建结果未知。请检查列表；不会自动重发创建请求。' :
          !result.available ? result.unavailableReason || '原桌面连接暂不可用，可稍后手动刷新。' :
          result.historyOnly ? '选择对话即可查看记录。桌面控制连接暂不可用。' : '选择原桌面对话后，可按该会话当前状态发送或中断。');
      } catch (error) {
        if (shared.handleDeviceAuth(error)) return;
        if (version !== shared.codexCatalogVersion) return;
        shared.codexCatalog = null;
        codexFeedback(error.message + ' 可手动刷新目录。');
      } finally {
        if (shared.codexDirectoryRead === read) shared.codexDirectoryRead = null;
        if (version === shared.codexCatalogVersion) { if (blocking) shared.codexDialogBusy = false; renderCodexDirectory(); }
      }
    }
    function openCodexDirectory(create = false) {
      if (!shared.bridge || shared.gatewayExitState !== 'idle') return;
      const dialog = shared.$('codex-directory-dialog');
      if (!dialog) return;
      globalThis.AImixUIShell?.mount(document, window)?.closeNavigation(false);
      if (!dialog.open) {
        if (typeof dialog.showModal === 'function') dialog.showModal();
        else { dialog.hidden = false; dialog.setAttribute('open', ''); }
      }
      if (shared.$('codex-create-section')) shared.$('codex-create-section').open = create;
      if (!shared.codexDialogBusy) refreshCodexDirectory();
      if (create) shared.$('codex-create-prompt')?.focus();
    }
    function closeCodexDirectory() {
      if (shared.codexDialogBusy) return;
      const dialog = shared.$('codex-directory-dialog');
      if (typeof dialog?.close === 'function') dialog.close();
      else { dialog?.removeAttribute?.('open'); if (dialog) dialog.hidden = true; }
    }
    function enterCodexProfile(profile, instanceId, shouldSelect) {
      if (instanceId !== shared.bridge.instanceId || !shared.codexDesktop(profile)) return;
      const session = shouldSelect && shared.current === profile.id ? shared.sessions.get(shared.current) : null;
      const recoverCurrent = session && session.codexHistorySource === shared.codexHistorySource(profile) && (!shared.stream || session.transport !== 'live' || session.status === 'error' ||
        session.capabilities?.read === false || session.control?.state === 'error');
      shared.selectedCodexProfileId = shouldSelect || !shared.codexDesktop(shared.profileFor(shared.current)) ? profile.id : shared.current;
      shared.installProfiles([...shared.profiles.filter((entry) => entry.id !== profile.id), profile], instanceId);
      if (recoverCurrent && shared.current === profile.id && shared.sessions.get(shared.current) === session) {
        // The backend may replace a failed reader without changing the thread ID.
        // Keep this conversation's draft/reading window, but require fresh history
        // and a new stream before restoring controls. Healthy reselections stay put.
        shared.checkpointCurrent({ input: true, flush: true });
        session.controlConnectionUnknown = true; shared.closeConnection(); shared.retryDelay = 1000;
        void shared.syncAndStream(profile.id, ++shared.generation);
      } else if (shouldSelect) shared.selectProfile(profile.id);
    }
    async function chooseCodexConversation(threadId, selection = {}) {
      if (!shared.bridge || shared.codexDialogBusy || shared.gatewayExitState !== 'idle') return;
      shared.cancelCodexDirectoryRead();
      const version = ++shared.codexCatalogVersion;
      const currentGeneration = shared.generation;
      shared.codexDialogBusy = true;
      codexFeedback('正在打开指定对话的记录…');
      // The drawer closes on this tap, so acknowledge it in the reading pane at
      // once. The pane itself changes only after the computer confirms the target.
      const opening = { threadId, title: shared.codexCatalog?.conversations?.find(item => item.id === threadId)?.title || shared.profileFor('codex-' + threadId)?.label || '所选对话' };
      if (shared.current !== 'codex-' + threadId) shared.codexOpening = opening;
      renderCodexDirectory();
      shared.renderControls();
      try {
        const result = await shared.bridge.selectConversation(threadId, selection);
        if (version !== shared.codexCatalogVersion || shared.gatewayExitState !== 'idle' || result.instanceId !== shared.bridge.instanceId) return;
        if (shared.codexOpening === opening) shared.codexOpening = null;
        if (shared.codexWorkspaceRetryId === threadId) shared.codexWorkspaceRetryId = null;
        enterCodexProfile(result.profile, result.instanceId, shared.generation === currentGeneration);
        codexFeedback(shared.codexWorkspacePending(result.profile) ? '已打开历史记录，正在核对新工作目录。' : shared.codexHistoryOnly(result.profile) ? '已打开对话记录，当前只读。' : '已连接电脑，操作所选对话。');
        shared.codexDialogBusy = false;
        closeCodexDirectory();
      } catch (error) {
        if (shared.handleDeviceAuth(error)) return;
        if (version === shared.codexCatalogVersion) {
          const reason = globalThis.AImixBridge.codexSelectionErrorMessage?.(error) || '暂时无法确认所选对话，请刷新对话列表后重试。（CODEX_SELECTION_FAILED）';
          const workspacePending = error.code === 'CODEX_WORKSPACE_UNVERIFIED' || error.code === 'CODEX_WORKSPACE_CHANGED';
          if (workspacePending) shared.codexWorkspaceRetryId = threadId;
          else if (shared.codexWorkspaceRetryId === threadId) shared.codexWorkspaceRetryId = null;
          if (shared.current === 'codex-' + threadId && shared.generation === currentGeneration &&
              (workspacePending || error.code === 'SESSION_IDENTITY_MISMATCH')) {
            shared.checkpointCurrent({ input: true, flush: true });
            shared.closeConnection();
            const session = shared.sessions.get(shared.current);
            session.transport = 'offline'; session.syncing = false; session.controlConnectionUnknown = true; session.error = reason;
          }
          codexFeedback('未打开指定对话：' + reason);
          if (!shared.$('codex-directory-dialog')?.open) shared.notify('未打开指定对话：' + reason);
        }
      } finally {
        if (shared.codexOpening === opening) shared.codexOpening = null;
        if (version === shared.codexCatalogVersion) { shared.codexDialogBusy = false; renderCodexDirectory(); }
        shared.renderControls();
      }
    }
    async function createCodexConversation() {
      if (!shared.bridge || shared.codexDialogBusy || shared.codexCreateUnknown || shared.gatewayExitState !== 'idle' || !shared.codexCatalog?.canCreate || !shared.codexCatalog.creationPermission?.verified) return;
      shared.cancelCodexDirectoryRead();
      const prompt = shared.$('codex-create-prompt')?.value || '';
      const title = shared.$('codex-create-title')?.value || '';
      const projectId = shared.$('codex-create-project')?.value || '';
      const error = globalThis.AImixBridge.validateCodexText(prompt);
      if (error) { codexFeedback(error); return; }
      const version = ++shared.codexCatalogVersion;
      const currentGeneration = shared.generation;
      shared.codexDialogBusy = true;
      codexFeedback('正在新建并发送首条消息；等待结果时请勿重复提交。');
      renderCodexDirectory();
      try {
        const result = await shared.bridge.createConversation({ requestId: crypto.randomUUID(), prompt, ...(title.trim() ? { title: title.trim() } : {}), ...(projectId ? { projectId } : {}) });
        if (version !== shared.codexCatalogVersion || shared.gatewayExitState !== 'idle' || result.instanceId !== shared.bridge.instanceId) return;
        if (shared.$('codex-create-prompt').value === prompt) shared.$('codex-create-prompt').value = '';
        if (shared.$('codex-create-title')?.value === title) shared.$('codex-create-title').value = '';
        enterCodexProfile(result.profile, result.instanceId, shared.generation === currentGeneration);
        const permission = globalThis.AImixBridge.codexPermission(result.profile?.control?.permission);
        codexFeedback('已新建并提交首条消息。最近回合权限：' + permission.label + '。');
        shared.notify('已新建 Codex 对话 · ' + permission.label);
        shared.codexDialogBusy = false;
        closeCodexDirectory();
      } catch (error) {
        if (shared.handleDeviceAuth(error)) return;
        if (version !== shared.codexCatalogVersion) return;
        shared.codexCreateUnknown = error.uncertain === true || error.instanceChanged === true;
        codexFeedback(shared.codexCreateUnknown ? (['CODEX_PERMISSION_UNCONFIRMED', 'CODEX_PERMISSION_MISMATCH'].includes(error.code) ? error.message + ' 首条消息草稿已保留。' :
          '新建结果未知，文字已保留，没有自动重发。请刷新列表，核对是否已创建并收到首条消息。') : '没有完成新建：' + error.message + ' 文字已保留。');
      } finally {
        if (version === shared.codexCatalogVersion) { shared.codexDialogBusy = false; renderCodexDirectory(); }
        shared.renderControls();
      }
    }
    return { codexFeedback, renderCodexDirectory, loadOlderCodexConversations, refreshCodexDirectory, openCodexDirectory, closeCodexDirectory, chooseCodexConversation, createCodexConversation };
  } });
})(globalThis);
