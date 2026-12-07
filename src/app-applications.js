'use strict';

// The application switches and the Claude start/resume dialogs, moved out of src/app.js unchanged. Everything it shares with the
// rest of the workbench (state, DOM helpers, other features) is reached through
// `shared`, whose getters and setters app.js defines over its own bindings.
(function (root) {
  root.AImixAppApplications = Object.freeze({ create(shared) {
    let claudeStartBusy = false;
    let claudeStartVersion = 0;
    let applicationLastEntries = [];
    let applicationShown = null;
    let applicationTarget = null;
    let applicationPendingUi = null;
    let claudeNewWindow = null;
    const samePath = (left, right) => typeof left === 'string' && typeof right === 'string' &&
    left.replace(/[\\/]+$/, '').toLowerCase() === right.replace(/[\\/]+$/, '').toLowerCase();
    const RESUME_REASONS = { PROJECT_FIXED: '当前启动器仅支持默认项目，请在电脑上恢复', PROJECT_MISSING: '项目文件夹已不存在', PROJECT_OUTSIDE_DESKTOP: '项目不在桌面或默认目录，请在电脑上恢复', PROJECT_NOT_TOP_LEVEL: '项目位于桌面文件夹的子目录，请在电脑上恢复', PROJECT_NAME_UNSUPPORTED: '项目名无法由启动器输入，请在电脑上恢复' };
    function presetNotice(profile) {
      if (profile?.preset?.configured !== true || profile.preset.cliOnly !== true) return '';
      return { waiting: '尚未运行；打开原 CLI 后刷新即可接入', ambiguous: '发现多个原会话，未自动选择', blocked: '原进程身份或会话未通过核对',
        binding: '正在核对原 CLI 会话', ready: '原 CLI 已接入' }[profile.preset.state] || '已保存 CLI 配置，等待原会话';
    }
    function applicationEntry(id) {
      return shared.applicationSnapshot?.instanceId === shared.bridge?.instanceId ? shared.applicationSnapshot.applications.find(entry => entry.id === id) || null : null;
    }
    function codexStopped() {
      return (shared.codexCatalog?.instanceId === shared.bridge?.instanceId && shared.codexCatalog.desktopRunning === false) || applicationEntry('codex-desktop')?.state === 'stopped';
    }
    // Like a newly created Codex conversation, the window opened from the start
    // dialog becomes current once discovery lists it, unless the reader has
    // moved elsewhere meanwhile. Only one unseen window of that account counts.
    function adoptNewClaudeWindow() {
      const pending = claudeNewWindow;
      if (!pending) return;
      if (Date.now() > pending.until || pending.instanceId !== shared.bridge?.instanceId || shared.current !== pending.current) { claudeNewWindow = null; return; }
      const fresh = shared.profiles.filter(profile => shared.claudeAccount(profile) === pending.account && shared.runningClaudeWindow(profile) && !pending.known.has(profile.id));
      if (fresh.length !== 1) return;
      claudeNewWindow = null;
      shared.selectProfile(fresh[0].id);
      if (pending.resume) scheduleClaudeResume(fresh[0].id, pending.resume);
    }
    function applicationAffects(id) {
      return shared.applicationBusy && (applicationTarget === id || applicationTarget === shared.claudeAccount(shared.profileFor(id)) ||
        (applicationTarget === 'codex-desktop' && (id === 'codex-local' || id?.startsWith('codex-'))));
    }
    function renderApplications() {
      const list = shared.$('app-lifecycle-list');
      if (!list) return;
      const entries = (shared.applicationSnapshot?.applications || applicationLastEntries).filter(entry => !shared.bridge?.isRetiredProfile?.(entry.id));
      shared.$('app-lifecycle').hidden = shared.gatewayExitState !== 'idle' || !entries.length;
      const available = Boolean(shared.gatewayExitState === 'idle' && shared.bridge && shared.applicationSnapshot?.instanceId === shared.bridge.instanceId && !shared.applicationBusy);
      shared.$('app-lifecycle-refresh').disabled = shared.applicationBusy || shared.gatewayExitState !== 'idle';
      // renderControls() runs on every live event. The cards are rebuilt only
      // when what they show changes: replacing a button between the finger going
      // down and coming up would drop that tap.
      const shown = JSON.stringify([available, Boolean(shared.applicationSnapshot), entries.map(entry => [entry.id, entry.label, entry.state, entry.windows,
        entry.canStart, entry.canShow, entry.canClose, entry.shortcutName, entry.errorCode, entry.lingering])]);
      if (applicationShown === shown && list.children.length === entries.length) return;
      const names = { stopped: '未运行', running: '运行中', starting: '正在启动', closing: '正在关闭', ambiguous: '多个实例，待核对', unknown: '结果待核对', blocked: '暂不可操作', error: '状态异常' };
      const rows = entries.map(entry => {
        const card = shared.make('div', 'app-lifecycle-card');
        const heading = shared.make('div', 'app-lifecycle-row');
        const windows = Number.isSafeInteger(entry.windows) ? entry.windows : 0;
        heading.append(shared.make('strong', '', entry.label), shared.make('span', '', !shared.applicationSnapshot ? '状态待核对' :
          entry.state === 'running' && windows > 1 ? '运行中 · ' + windows + ' 个窗口' : (names[entry.state] || entry.state)));
        const buttons = shared.make('div', 'app-lifecycle-buttons');
        for (const [action, label] of [['start', windows ? '新建会话' : '启动'], ['show', '显示窗口'], ['close', '彻底关闭']]) {
          const button = shared.make('button', action === 'close' ? 'app-close' : 'app-start', label);
          button.type = 'button'; button.setAttribute('aria-label', label + ' ' + entry.label);
          button.disabled = !available || !(action === 'start' ? entry.canStart : action === 'show' ? entry.canShow : entry.canClose);
          button.addEventListener('click', () => applicationAction(entry.id, action)); buttons.append(button);
        }
        card.append(heading, buttons);
        if (entry.shortcutName) card.append(shared.make('small', '', entry.shortcutName));
        const lingering = entry.lingering?.length ? entry.lingering.map(item => item.name + '（PID ' + item.pid + '）').join('、') : '';
        if (entry.errorCode) card.append(shared.make('small', 'app-lifecycle-error', lingering && ['PROCESS_CLOSE_FAILED', 'PROCESS_CLOSE_TIMEOUT'].includes(entry.errorCode) ?
          '关闭后仍未退出：' + lingering + '。可稍后刷新核对，不会自动重复关闭。' : ({
          ENOENT: '原启动文件不存在，无法核对应用位置。',
          LIFECYCLE_SHORTCUT_MISSING: '已绑定的桌面快捷方式不存在。请在电脑上重新绑定当前使用的桌面快捷方式。',
          LIFECYCLE_SCRIPT_MISSING: '已绑定的启动脚本不存在。请在电脑上核对脚本位置，再重新绑定可用的桌面快捷方式。',
          CODEX_INSTALLATION_UNAVAILABLE: '暂未读到 Codex 的安装信息，可稍后刷新。',
          CODEX_INSTALLATION_AMBIGUOUS: '发现多个 Codex 安装记录，需要核对当前安装。',
          CODEX_INSTALLATION_UNTRUSTED: 'Codex 安装状态异常，请先在电脑上核对。',
          CODEX_INSTALLATION_RESPONSE_INVALID: 'Codex 安装信息暂不完整，可稍后刷新。',
          CODEX_INSTALLATION_IDENTITY_INVALID: 'Codex 安装身份与原入口不一致，需要重新核对。',
          CODEX_UPGRADE_RESTART_PENDING: 'Codex 已更新，旧版本仍在运行。请在电脑上正常退出后重新打开。',
          LIFECYCLE_FILE_CHANGED: '快捷方式或启动脚本已变化，需要重新核对。',
          PROCESS_CLOSE_DENIED: '后台进程未能关闭，请核对状态。',
          LAUNCHER_EXITED: '原启动程序已退出，可以重新启动。',
          START_UNCONFIRMED: '上次启动没有出现新窗口，可以重新启动。'
        })[entry.errorCode] || '状态需要核对，可先刷新。'));
        return card;
      });
      list.replaceChildren(...rows);
      applicationShown = shown;
    }
    async function refreshApplications({ refreshProfiles = false } = {}) {
      if (!shared.$('app-lifecycle-list') || !shared.bridge || shared.applicationBusy || shared.gatewayExitState !== 'idle') return;
      clearTimeout(shared.applicationTimer); shared.applicationTimer = null;
      // A hidden or offline page does not poll; it reads the list again once it
      // is back in front (see resumeConnection).
      if (!shared.foreground() || shared.networkDisconnected) { shared.applicationRefreshMissed = true; return; }
      shared.applicationRefreshMissed = false;
      try {
        if (refreshProfiles) {
          const data = await shared.bridge.bootstrap();
          const available = shared.installProfiles(data.profiles, data.instanceId);
          if (shared.current && !available.some(profile => profile.id === shared.current)) shared.selectProfile(shared.preferredProfile(available));
          adoptNewClaudeWindow();
          await shared.resumeRecoveredClaudeSource();
        }
        shared.applicationSnapshot = await shared.bridge.applications(); applicationLastEntries = shared.applicationSnapshot.applications; renderApplications();
        // The sidebar's new-session buttons and Codex status follow this list.
        shared.renderWorkspaceSidebar();
        if (applicationPendingUi) {
          const pendingApp = shared.applicationSnapshot.applications.find(entry => entry.id === applicationPendingUi);
          if (pendingApp && !['starting', 'closing'].includes(pendingApp.state)) {
            shared.$('app-lifecycle-status').textContent = pendingApp.state === 'running' ? pendingApp.label + ' 已通过原快捷方式启动。' :
              pendingApp.state === 'stopped' ? pendingApp.label + ' 尚未运行，可重新核对后启动。' : pendingApp.label + ' 的启动结果待核对，请刷新状态。';
            applicationPendingUi = null;
          }
        }
        if (shared.applicationSnapshot.applications.some(entry => ['starting', 'closing'].includes(entry.state))) {
          shared.applicationTimer = setTimeout(() => refreshApplications({ refreshProfiles: true }), 3000);
        }
      } catch (error) {
        if (shared.handleDeviceAuth(error)) return;
        shared.applicationSnapshot = null; renderApplications(); shared.renderWorkspaceSidebar();
        if (shared.$('app-lifecycle-status')) shared.$('app-lifecycle-status').textContent = error.message;
      }
    }
    function closeClaudeStart() {
      claudeStartVersion++;
      shared.claudeStartTarget = null;
      shared.hideClaudeDialog('claude-start-dialog');
    }
    function renderClaudeStart() {
      const target = shared.claudeStartTarget, dialog = shared.$('claude-start-dialog');
      if (!target || !dialog) return;
      const name = (shared.$('claude-start-name').value || '').trim();
      const safeName = Boolean(name && name.length <= 1024 && !/^[\\/]|^[A-Za-z]:|[\u0000-\u001f<>:"|?*]/.test(name) &&
        !name.split(/[\\/]/).some(part => !part || part === '.' || part === '..'));
      const ready = Boolean(target.options && target.instanceId === shared.bridge?.instanceId && !claudeStartBusy && !shared.applicationBusy);
      const fixed = target.options?.projectSelection === 'fixed';
      const canCreate = !fixed && target.options?.canCreate === true;
      const folders = target.options?.desktopFolders;
      const hasFolders = !fixed && Boolean(folders?.length);
      const folder = shared.$('claude-start-folder');
      shared.$('claude-start-existing-form').hidden = !hasFolders;
      folder.disabled = !ready || !hasFolders;
      shared.$('claude-start-existing-submit').disabled = folder.disabled || !folders?.includes(folder.value);
      shared.$('claude-start-manual').hidden = !canCreate;
      shared.$('claude-start-form').hidden = !canCreate;
      shared.$('claude-start-name').disabled = !ready || !canCreate;
      shared.$('claude-start-submit').disabled = !ready || !canCreate || !safeName;
      shared.$('claude-start-default').disabled = !ready;
      if (shared.$('claude-resume-open')) shared.$('claude-resume-open').disabled = !ready || !shared.bridge?.claudeConversations;
      shared.$('claude-start-close').disabled = shared.applicationBusy;
      shared.$('claude-start-prefix').textContent = target.options?.desktopPath || '正在读取桌面路径…';
      shared.$('claude-start-preview').textContent = name && target.options ? '即将进入：' + target.options.desktopPath + name.replace(/\//g, '\\') + '（目录不存在时会新建）' : '目录不存在时会在桌面新建。';
      shared.$('claude-start-default-path').textContent = target.options ? '默认项目：' + target.options.defaultProjectPath : '';
    }
    async function openClaudeStart(id) {
      if (!shared.activeClaudeAccount(id) || !shared.bridge || shared.applicationBusy || shared.gatewayExitState !== 'idle') return;
      const entry = applicationEntry(id);
      if (entry && !entry.canStart) return;
      const version = ++claudeStartVersion;
      shared.claudeStartTarget = { id, instanceId: shared.bridge.instanceId, options: null }; claudeStartBusy = true;
      const name = shared.claudeAccounts[id];
      shared.$('claude-start-title').textContent = entry?.windows ? '新建 ' + name + ' 会话' : '启动 ' + name;
      shared.$('claude-start-name').value = '';
      shared.$('claude-start-folder').replaceChildren();
      shared.$('claude-start-manual').open = false;
      shared.$('claude-start-status').textContent = '正在读取原启动器的项目选项…';
      renderClaudeStart();
      if (!shared.showClaudeDialog('claude-start-dialog')) { claudeStartBusy = false; return; }
      try {
        const options = await shared.bridge.applicationStartOptions(id);
        if (version !== claudeStartVersion || shared.claudeStartTarget?.id !== id) return;
        shared.claudeStartTarget.options = options;
        if (options.projectSelection === 'fixed') {
          shared.$('claude-start-status').textContent = '此快捷方式使用固定的默认项目。启动时会确认该项目首次出现的信任提示。';
        } else if (options.desktopFolders?.length) {
          const choices = document.createDocumentFragment();
          const placeholder = shared.make('option', '', '请选择桌面文件夹');
          placeholder.value = ''; placeholder.disabled = true; choices.append(placeholder);
          for (const folder of options.desktopFolders) {
            const option = shared.make('option', '', folder);
            option.value = folder; choices.append(option);
          }
          shared.$('claude-start-folder').replaceChildren(choices);
          shared.$('claude-start-folder').value = '';
          shared.$('claude-start-status').textContent = '启动时会确认所选项目首次出现的信任提示。';
        } else {
          shared.$('claude-start-manual').open = options.canCreate;
          const reason = options.desktopFolders ? '桌面上没有可选文件夹。' : '暂时无法读取桌面文件夹列表。';
          shared.$('claude-start-status').textContent = reason + (options.canCreate ? '可以手动填写路径或使用默认项目。' : '可以使用默认项目。');
        }
      } catch (error) {
        if (shared.handleDeviceAuth(error)) return;
        if (version === claudeStartVersion) shared.$('claude-start-status').textContent = error.message;
      } finally {
        if (version === claudeStartVersion) {
          claudeStartBusy = false; renderClaudeStart();
          if (shared.claudeStartTarget?.options) shared.$(shared.$('claude-start-folder').disabled ? 'claude-start-default' : 'claude-start-folder').focus();
        }
      }
    }
    async function startClaudeProject(mode) {
      const target = shared.claudeStartTarget;
      if (!target?.options || target.instanceId !== shared.bridge?.instanceId || claudeStartBusy || shared.applicationBusy) return;
      const name = mode === 'existing-desktop' ? shared.$('claude-start-folder').value : (shared.$('claude-start-name').value || '').trim();
      if (mode === 'desktop' && shared.$('claude-start-submit').disabled) return;
      if (mode === 'existing-desktop' && (shared.$('claude-start-existing-submit').disabled || !target.options.desktopFolders?.includes(name))) return;
      claudeStartBusy = true; renderClaudeStart();
      shared.$('claude-start-status').textContent = '正在通过原快捷方式进入所选项目…';
      const known = new Set(shared.profiles.filter(profile => shared.claudeAccount(profile) === target.id).map(profile => profile.id));
      try {
        const result = await applicationAction(target.id, 'start', { project: mode === 'default' ? { mode } : { mode, name }, trustSelectedProject: true });
        claudeNewWindow = result && !result.deduplicated ? { account: target.id, known, current: shared.current, instanceId: shared.bridge?.instanceId, until: Date.now() + 180000 } : null;
        adoptNewClaudeWindow();
      } finally { claudeStartBusy = false; renderClaudeStart(); }
    }
    function claudeResumeAvailable(profile) {
      const capabilities = shared.sessions.get(profile?.id)?.capabilities || profile?.capabilities;
      return Boolean(shared.claudeConsoleSource(profile) && profile.window?.running === true && capabilities?.resume === true);
    }
    async function openClaudeResume(account, windowId = null) {
      if (!shared.activeClaudeAccount(account) || !shared.bridge?.claudeConversations || shared.gatewayExitState !== 'idle' || shared.claudeResumeBusy) return;
      const version = ++shared.claudeResumeVersion;
      shared.claudeResumeTarget = { account, windowId, instanceId: shared.bridge.instanceId, list: null };
      shared.$('claude-resume-account').textContent = 'CLAUDE ' + shared.claudeAccounts[account].toUpperCase();
      shared.$('claude-resume-title').textContent = windowId ? '在此窗口恢复会话' : '恢复已关闭的会话';
      shared.$('claude-resume-note').textContent = windowId ? '在这个还没有对话的窗口中用原 CLI 自带的 /resume 进入所选会话，只能选同一项目的会话。' :
        '会用原快捷方式在该会话的项目中新开一个窗口，再用原 CLI 自带的 /resume 进入，不改启动脚本。正在其他窗口打开的会话不会列出。';
      shared.$('claude-resume-list').replaceChildren();
      if (!windowId) closeClaudeStart();
      if (!shared.showClaudeDialog('claude-resume-dialog')) { shared.claudeResumeTarget = null; return; }
      await refreshClaudeResume(version);
    }
    function closeClaudeResume() {
      if (shared.claudeResumeBusy) return;
      shared.claudeResumeVersion++; shared.claudeResumeTarget = null; shared.hideClaudeDialog('claude-resume-dialog');
    }
    async function refreshClaudeResume(version = shared.claudeResumeVersion) {
      const target = shared.claudeResumeTarget;
      if (!target || shared.claudeResumeBusy || !shared.bridge) return;
      shared.claudeResumeBusy = true; renderClaudeResume(); shared.$('claude-resume-status').textContent = '正在读取最近关闭的会话…';
      try {
        const list = await shared.bridge.claudeConversations(target.account);
        if (version !== shared.claudeResumeVersion || shared.claudeResumeTarget !== target) return;
        target.list = list;
        shared.$('claude-resume-status').textContent = !list.conversations.length ? '没有可以恢复的已关闭会话。' :
          target.windowId ? '选择同一项目中要进入的会话。' : '选择一个会话，会在它的项目中新开窗口并恢复。';
      } catch (error) {
        if (!shared.handleDeviceAuth(error) && version === shared.claudeResumeVersion) shared.$('claude-resume-status').textContent = error.message;
      } finally { shared.claudeResumeBusy = false; if (version === shared.claudeResumeVersion) renderClaudeResume(); shared.renderControls(); }
    }
    function renderClaudeResume() {
      const target = shared.claudeResumeTarget;
      if (!target || !shared.$('claude-resume-list')) return;
      const window = target.windowId ? shared.profileFor(target.windowId) : null;
      const rows = (target.list?.conversations || []).map(item => {
        const button = shared.make('button', 'claude-resume-choice'); button.type = 'button';
        button.append(shared.make('strong', '', item.title), shared.make('span', '', [item.projectName, item.updatedAt ? shared.localTime(item.updatedAt) : ''].filter(Boolean).join(' · ')));
        const usable = item.reason !== 'PROJECT_FIXED' && (target.windowId ? samePath(item.projectPath, window?.projectPath) && claudeResumeAvailable(window) : item.resumable && Boolean(item.project));
        if (!usable) button.append(shared.make('small', '', target.windowId && item.reason !== 'PROJECT_FIXED' ? (samePath(item.projectPath, window?.projectPath) ? '这个窗口暂时不能恢复，请等它空闲' : '属于其他项目') : RESUME_REASONS[item.reason] || '暂不能从手机恢复'));
        button.disabled = !usable || shared.claudeResumeBusy || shared.applicationBusy || target.instanceId !== shared.bridge?.instanceId;
        button.addEventListener('click', () => { void chooseClaudeResume(item); });
        const row = shared.make('li', 'claude-resume-item'); row.append(button); return row;
      });
      shared.$('claude-resume-list').replaceChildren(...rows);
      shared.$('claude-resume-refresh').disabled = shared.claudeResumeBusy || shared.applicationBusy;
      shared.$('claude-resume-close').disabled = shared.claudeResumeBusy;
    }
    async function chooseClaudeResume(item) {
      const target = shared.claudeResumeTarget;
      if (!target || item.reason === 'PROJECT_FIXED' || shared.claudeResumeBusy || shared.applicationBusy || target.instanceId !== shared.bridge?.instanceId) return;
      if (target.windowId) { await resumeInWindow(target.windowId, item.sessionId); return; }
      if (!item.resumable || !item.project) return;
      shared.claudeResumeBusy = true; renderClaudeResume();
      shared.$('claude-resume-status').textContent = '正在通过原快捷方式在 ' + item.projectName + ' 中新开窗口…';
      const known = new Set(shared.profiles.filter(profile => shared.claudeAccount(profile) === target.account).map(profile => profile.id));
      let result = null;
      try { result = await applicationAction(target.account, 'start', { project: item.project, trustSelectedProject: true }); }
      finally { shared.claudeResumeBusy = false; }
      if (shared.claudeResumeTarget !== target) return;
      if (!result || result.deduplicated) {
        shared.$('claude-resume-status').textContent = result ? '这次启动已经提交过，请刷新应用状态核对。' : (shared.$('app-lifecycle-status')?.textContent || '新窗口未能启动。');
        renderClaudeResume(); return;
      }
      claudeNewWindow = { account: target.account, known, current: shared.current, instanceId: shared.bridge?.instanceId, until: Date.now() + 180000, resume: { sessionId: item.sessionId, title: item.title } };
      shared.$('claude-resume-status').textContent = '新窗口已启动，出现后会自动用 /resume 进入“' + item.title + '”。';
      renderClaudeResume();
      adoptNewClaudeWindow();
    }
    // The new window must first be idle with an empty input; until then this
    // waits, and it gives up quietly after a while without sending anything.
    function scheduleClaudeResume(windowId, resume) {
      clearTimeout(shared.claudeResumeQueued?.timer);
      shared.claudeResumeQueued = { windowId, sessionId: resume.sessionId, instanceId: shared.bridge?.instanceId, until: Date.now() + 90000, timer: null };
      void continueClaudeResume();
    }
    async function continueClaudeResume() {
      const queued = shared.claudeResumeQueued;
      if (!queued) return;
      clearTimeout(queued.timer); queued.timer = null;
      const profile = shared.profileFor(queued.windowId);
      if (queued.instanceId !== shared.bridge?.instanceId || !profile || profile.window?.running === false || Date.now() > queued.until) {
        shared.claudeResumeQueued = null;
        if (profile && Date.now() > queued.until) shared.notify('新窗口还没有准备好恢复会话，可在该窗口点“恢复会话”重试。');
        return;
      }
      // /resume is typed into the console only while this page is in front and
      // online; a hidden page keeps waiting within the same deadline.
      if (!shared.foreground() || shared.networkDisconnected || !claudeResumeAvailable(profile) || shared.claudeResumeBusy || shared.applicationBusy) { queued.timer = setTimeout(() => { void continueClaudeResume(); }, 2000); return; }
      shared.claudeResumeQueued = null;
      await resumeInWindow(queued.windowId, queued.sessionId);
    }
    async function resumeInWindow(windowId, sessionId) {
      const profile = shared.profileFor(windowId);
      if (!claudeResumeAvailable(profile) || shared.claudeResumeBusy || !shared.bridge?.resumeClaudeConversation || shared.gatewayExitState !== 'idle') return false;
      shared.claudeResumeBusy = true; renderClaudeResume(); shared.renderControls();
      if (shared.$('claude-resume-status')) shared.$('claude-resume-status').textContent = '正在用原 CLI 的 /resume 进入所选会话…';
      try {
        await shared.bridge.resumeClaudeConversation(windowId, sessionId, crypto.randomUUID());
        shared.claudeResumeVersion++; shared.claudeResumeTarget = null; shared.hideClaudeDialog('claude-resume-dialog');
        shared.notify('已在原窗口中恢复会话，正在载入它的记录。');
        return true;
      } catch (error) {
        if (shared.handleDeviceAuth(error)) return false;
        const message = error.uncertain ? '恢复结果待核对，不会再次发送 /resume。请稍后刷新窗口列表。' : error.message;
        shared.notify(message);
        if (shared.claudeResumeTarget && shared.$('claude-resume-status')) shared.$('claude-resume-status').textContent = message;
        return false;
      } finally {
        shared.claudeResumeBusy = false; renderClaudeResume();
        // The window is rebound to the resumed conversation on the bridge.
        await refreshApplications({ refreshProfiles: true });
        shared.renderControls();
      }
    }
    async function applicationAction(id, action, selection) {
      // The start dialog shows why nothing was started instead of staying on
      // its "starting" line; nothing here starts anything by itself.
      const refuse = text => { if (selection !== undefined && shared.$('claude-start-status')) shared.$('claude-start-status').textContent = text; };
      if (shared.applicationBusy || !shared.bridge || shared.gatewayExitState !== 'idle') { refuse(shared.applicationBusy ? '另一个应用操作还在进行，请稍后再试；没有新开窗口。' : '电脑连接暂不可用，没有新开窗口。'); return; }
      if (shared.bridge.isRetiredProfile?.(id)) return;
      if (action === 'start' && shared.activeClaudeAccount(id) && selection === undefined && shared.productionMode()) { await openClaudeStart(id); return; }
      // The dialog can stay open while the application list's last read failed;
      // it is read once more before the one explicit start.
      if (selection !== undefined && !shared.applicationSnapshot?.applications.some(app => app.id === id)) {
        try { shared.applicationSnapshot = await shared.bridge.applications(); applicationLastEntries = shared.applicationSnapshot.applications; renderApplications(); }
        catch (error) { if (shared.handleDeviceAuth(error)) return null; }
        if (shared.applicationBusy || shared.gatewayExitState !== 'idle') { refuse('另一个应用操作还在进行，请稍后再试；没有新开窗口。'); return; }
      }
      const entry = shared.applicationSnapshot?.applications.find(app => app.id === id);
      if (!entry || !(action === 'start' ? entry.canStart : action === 'show' ? entry.canShow : entry.canClose)) {
        refuse(entry ? entry.label + ' 现在不能新开窗口，请刷新应用状态后再试。' : '应用状态暂未读到，请刷新应用状态后再试；没有新开窗口。');
        return;
      }
      shared.applicationBusy = true; applicationTarget = id; clearTimeout(shared.applicationTimer); renderApplications(); shared.renderControls();
      shared.$('app-lifecycle-status').textContent = action === 'start' ? '正在通过原快捷方式启动 ' + entry.label + '…' : action === 'show' ? '正在显示 ' + entry.label + ' 的原窗口…' : '正在彻底关闭 ' + entry.label + '…';
      try {
        // A page may remain open for hours. Re-read the original application's
        // current identity/capabilities before the user's one explicit action.
        shared.applicationSnapshot = await shared.bridge.applications();
        const result = await shared.bridge.applicationAction(id, action, crypto.randomUUID(), selection);
        applicationPendingUi = result.application?.state === 'starting' ? id : null;
        if (selection) closeClaudeStart();
        shared.$('app-lifecycle-status').textContent = action === 'show' ? (result.visible === true ? '原应用窗口已显示。' : '显示请求已记录，请核对原桌面窗口。') : result.application?.state === 'starting' ? '原快捷方式已启动，正在等待程序就绪。' :
          action === 'start' ? '已提交原快捷方式启动，正在核对程序。' : result.application?.state === 'stopped' ? '已彻底关闭该 AI，后台进程已核对。' : '关闭操作已提交，正在核对后台进程。';
        return result;
      } catch (error) {
        if (shared.handleDeviceAuth(error)) return null;
        shared.$('app-lifecycle-status').textContent = error.uncertain ? '操作结果待核对，没有自动重复启动或关闭。请刷新状态。' : error.message;
        if (selection && shared.$('claude-start-status')) shared.$('claude-start-status').textContent = error.uncertain ? '启动结果待核对，请先刷新应用状态，不会重复启动。' : error.message;
        return null;
      } finally {
        shared.applicationBusy = false; applicationTarget = null;
        await refreshApplications({ refreshProfiles: true });
        shared.renderControls();
      }
    }
    return { presetNotice, applicationEntry, codexStopped, adoptNewClaudeWindow, applicationAffects, renderApplications, refreshApplications, closeClaudeStart, renderClaudeStart, startClaudeProject, claudeResumeAvailable, openClaudeResume, closeClaudeResume, refreshClaudeResume, continueClaudeResume, applicationAction };
  } });
})(globalThis);
