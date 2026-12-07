'use strict';

// Task transfer (handing a conversation's task to another AI), moved out of src/app.js unchanged. Everything it shares with the
// rest of the workbench (state, DOM helpers, other features) is reached through
// `shared`, whose getters and setters app.js defines over its own bindings.
(function (root) {
  root.AImixAppTransfer = Object.freeze({ create(shared) {
    const TRANSFER_PENDING_KEY = 'aimix.transfer.pending.v1';
    let transferReadBusy = false;
    let transferReadSequence = 0;
    let transferObserved = '';
    let transferNavigating = false;
    let transferAcknowledging = false;
    function transferSourceAvailable(profile) {
      return profile?.protected !== true && shared.UUID.test(profile?.conversationId || '') &&
        (shared.claudeConsoleSource(profile) && profile.window?.running === true || shared.codexDesktop(profile));
    }
    function rememberTransfer() {
      try {
        if (shared.transferJob && (!shared.transferJob.record || shared.transferJob.record.state === 'running')) {
          localStorage.setItem(TRANSFER_PENDING_KEY, JSON.stringify({ requestId: shared.transferJob.requestId, sourceProfileId: shared.transferJob.sourceProfileId || null,
            startInstanceId: shared.transferJob.startInstanceId || null }));
        } else localStorage.removeItem(TRANSFER_PENDING_KEY);
      } catch { /* The bridge also retains the latest operation for reconnects. */ }
    }
    function restoreTransfer() {
      try {
        const value = JSON.parse(localStorage.getItem(TRANSFER_PENDING_KEY) || 'null');
        if (/^[A-Za-z0-9_-]{8,80}$/.test(value?.requestId || '')) shared.transferJob = { requestId: value.requestId, sourceProfileId: value.sourceProfileId,
          startInstanceId: typeof value.startInstanceId === 'string' && value.startInstanceId.length <= 200 ? value.startInstanceId : null,
          record: null, autoNavigate: false, error: '正在核对上次转交；不会重新发起。' };
      } catch { /* Invalid local hints never initiate an operation. */ }
    }
    function renderTransferEntry() {
      const available = shared.bridge?.transfer?.available === true, busy = shared.transferPosting || shared.transferJob && (!shared.transferJob.record || shared.transferJob.record.state === 'running');
      if (shared.$('transfer-open')) {
        shared.$('transfer-open').hidden = !available || !transferSourceAvailable(shared.profileFor(shared.current));
        shared.$('transfer-open').disabled = shared.gatewayExitState !== 'idle' || Boolean(busy) || !shared.foreground();
      }
      if (shared.$('transfer-progress-open')) {
        shared.$('transfer-progress-open').hidden = !available || !shared.transferJob;
        shared.$('transfer-progress-open').disabled = shared.gatewayExitState !== 'idle';
        shared.$('transfer-progress-open').textContent = busy ? '转交中…' : shared.transferJob?.record?.state === 'completed' ? '转交完成' : '转交记录';
      }
    }
    function observeTransferActivity() {
      if (!shared.$('transfer-dialog') || !shared.bridge?.transfer?.available || !shared.foreground() || shared.gatewayExitState !== 'idle') return;
      const latest = shared.bridge.transfer.latest, key = shared.bridge.instanceId + ':' + (latest ? latest.requestId + ':' + latest.updatedAt : '');
      if (latest && !shared.transferPosting && (!shared.transferJob || !shared.$('transfer-dialog').open && shared.transferJob.record && shared.transferJob.record.state !== 'running' &&
          latest.requestId !== shared.transferJob.requestId && Number(latest.updatedAt) >= Number(shared.transferJob.record.updatedAt))) {
        shared.transferJob = { requestId: latest.requestId, record: null, autoNavigate: false, error: '' };
      }
      if (!shared.transferJob || shared.transferPosting || transferObserved === key) return;
      transferObserved = key;
      // Reconnection only reads the durable record. A lost POST is never replayed.
      void refreshTransfer();
    }
    // Where a target would continue: one of the fixed places the computer offered
    // for it. A computer that offers none means the source's own project.
    function transferWorkspaces(option) { return Array.isArray(option?.workspaces) ? option.workspaces : []; }
    function transferWorkspaceNote(option, space) {
      if (!space || space.id === 'source') return '';
      if (space.id === 'detected') return '新窗口直接在这个项目里打开。项目是根据对话里读写过的文件推断的，请确认没有选错。';
      return option?.kind === 'codex' ? 'Codex 会新建一个不挂项目的对话，接力消息会写明项目在哪。它能不能改项目里的文件，取决于 Codex 自己的权限设置。' :
        '新窗口在它自己的默认文件夹里打开，接力消息会写明项目在哪，它按完整路径去改项目里的文件，可能会多问几次权限。';
    }
    function renderTransferWorkspace(draft, selected, ready) {
      if (!shared.$('transfer-workspace-row')) return null;
      const spaces = transferWorkspaces(selected), space = spaces.find(item => item.id === draft.workspace) || null, choose = spaces.length > 1;
      shared.$('transfer-workspace-row').hidden = !choose;
      // Rebuilt only when the target changes, so an open picker keeps its state.
      if (choose && draft.workspaceFor !== selected.id) {
        draft.workspaceFor = selected.id;
        shared.$('transfer-workspace').replaceChildren(...spaces.map(item => {
          const option = shared.make('option', '', item.available ? item.label : item.label + '（不可用：' + (item.reason || '暂时不可选') + '）');
          option.value = item.id; option.disabled = !item.available; return option;
        }));
      }
      if (choose) shared.$('transfer-workspace').value = draft.workspace || '';
      shared.$('transfer-workspace').disabled = !ready;
      shared.$('transfer-workspace-note').textContent = choose ? [space?.path ? '位置：' + space.path : '', transferWorkspaceNote(selected, space)].filter(Boolean).join(' ') : '';
      return space;
    }
    function renderTransferForm() {
      const draft = shared.transferDraft, data = draft?.data;
      if (!shared.$('transfer-form') || !data) return;
      const selected = data.targets.find(item => item.id === draft.target), claude = selected?.kind === 'claude';
      const ready = shared.gatewayExitState === 'idle' && draft.instanceId === shared.bridge?.instanceId && !shared.transferPosting && shared.foreground();
      const space = renderTransferWorkspace(draft, selected, ready);
      if (draft.instanceId !== shared.bridge?.instanceId) shared.$('transfer-status').textContent = '电脑连接已变化，请收起后重新打开转交，核对当前来源和目标。';
      else if (data.blockedRequestId) shared.$('transfer-status').textContent = data.blockedReason || '这个来源还有未核对的转交，请先查看原记录。';
      shared.$('transfer-blocked-open').hidden = !data.blockedRequestId;
      shared.$('transfer-blocked-open').disabled = !ready;
      shared.$('transfer-effort-row').hidden = !claude;
      shared.$('transfer-trust-row').hidden = !claude;
      shared.$('transfer-keep-row').hidden = Boolean(data.retryOf) || !data.source.canClose;
      shared.$('transfer-source-note').textContent = data.retryOf ? '沿用已保存的摘要；已关闭的原窗口不会重开。' : !data.source.canClose ?
        'Codex 原对话会保留。请勿同时让原对话继续修改这个项目。' : shared.$('transfer-keep').checked ?
        '原窗口会保留，两个 AI 可能同时修改这个项目。' : data.source.closeBlocked ||
        '默认先停止正在工作的原任务，再关闭这个窗口。原对话记录保留；窗口中的后台命令也会结束。';
      shared.$('transfer-submit').disabled = !ready || !selected?.available || Boolean(data.active) || Boolean(data.blockedRequestId) ||
        Boolean(data.source.closeBlocked && !shared.$('transfer-keep').checked && !data.retryOf) || Boolean(space && !space.available);
      for (const button of Array.from(shared.$('transfer-targets').children)) {
        const option = data.targets.find(item => item.id === button.dataset.transferTarget);
        button.disabled = !ready || !option?.available;
        button.setAttribute('aria-pressed', String(option?.id === draft.target));
      }
      for (const id of ['transfer-effort', 'transfer-keep', 'transfer-trust', 'transfer-note', 'transfer-preview']) shared.$(id).disabled = !ready;
      shared.$('transfer-preview').hidden = Boolean(data.retryOf);
    }
    async function openTransfer(profileId = shared.current, retryOf = null) {
      if (!shared.bridge?.transfer?.available || shared.transferPosting || shared.gatewayExitState !== 'idle') return;
      if (shared.transferJob && (!shared.transferJob.record || shared.transferJob.record.state === 'running')) return openTransferProgress();
      if (!retryOf && !transferSourceAvailable(shared.profileFor(profileId))) return;
      const draft = { profileId, instanceId: shared.bridge.instanceId, data: null, target: null }; shared.transferDraft = draft;
      shared.$('transfer-form').hidden = true; shared.$('transfer-progress').hidden = true; shared.$('transfer-preview-text').hidden = true;
      shared.$('transfer-status').textContent = '正在核对来源和可接手的入口…';
      shared.showClaudeDialog('transfer-dialog');
      try {
        const data = retryOf ? await shared.bridge.transferStatus(retryOf, { retryOptions: true }) : await shared.bridge.transferOptions(profileId);
        if (shared.transferDraft !== draft || shared.gatewayExitState !== 'idle') return;
        // Targets that can take the task now come first, each at its recommended place.
        const ordered = [...data.targets.filter(item => item.available), ...data.targets.filter(item => !item.available)];
        draft.data = data; draft.target = ordered.find(item => item.available)?.id || null;
        draft.workspace = ordered.find(item => item.available)?.workspace || null; draft.workspaceFor = null;
        shared.$('transfer-source').textContent = data.source.label + ' · ' + data.source.projectName;
        shared.$('transfer-path').textContent = data.source.projectPath || '';
        if (shared.$('transfer-detected')) {
          const detected = data.source.detected;
          shared.$('transfer-detected').hidden = !detected?.name;
          shared.$('transfer-detected').textContent = detected?.name ? '对话里主要在做：' + detected.name + '（根据读写过的文件推断）' : '';
        }
        shared.$('transfer-note').value = data.note || ''; shared.$('transfer-keep').checked = false; shared.$('transfer-trust').checked = false;
        const levels = [['inherit', data.source.effortLevel ? '沿用来源 · ' + data.source.effortLevel : '沿用来源（强度未知，不设置）'], ['none', '不设置'],
          ...(data.effortLevels || []).map(level => [level, ({ low: 'Low · 低', medium: 'Medium · 中', high: 'High · 高', xhigh: 'Extra high · 很高', max: 'Max · 最大', auto: 'Auto · 默认' })[level] || level])];
        shared.$('transfer-effort').replaceChildren(...levels.map(([value, label]) => { const item = shared.make('option', '', label); item.value = value; return item; }));
        shared.$('transfer-effort').value = data.defaults?.effort || 'none';
        shared.$('transfer-targets').replaceChildren(...ordered.map(item => {
          const button = shared.make('button', 'transfer-target'); button.type = 'button'; button.dataset.transferTarget = item.id;
          const quotas = item.quota?.windows?.filter(window => Number.isFinite(window.remainingPercent)).map(window => window.label + ' 剩余 ' + window.remainingPercent + '%') || [];
          const where = transferWorkspaces(item).find(space => space.id === item.workspace);
          button.append(shared.make('strong', '', item.label), shared.make('small', '', item.available ? [where && where.id !== 'source' ? '接手位置：' + where.label : '',
            quotas.length ? quotas.join(' · ') + '（最近读取）' : '额度未知'].filter(Boolean).join(' · ') : item.reason || '暂时不可选'));
          button.addEventListener('click', () => {
            if (shared.transferDraft === draft && !button.disabled) { draft.target = item.id; draft.workspace = item.workspace || null; renderTransferForm(); }
          }); return button;
        }));
        shared.$('transfer-status').textContent = data.active ? '另一项转交仍在进行，请先查看转交进度。' : data.targets.some(item => item.available) ? '选择目标后，确认才会开始转交。' : '当前没有可用目标，原因见各入口。';
        shared.$('transfer-form').hidden = false; renderTransferForm();
      } catch (error) { if (shared.transferDraft === draft && !shared.handleDeviceAuth(error)) shared.$('transfer-status').textContent = error.message; }
    }
    async function previewTransfer() {
      const draft = shared.transferDraft;
      if (!draft?.data || draft.data.retryOf || draft.instanceId !== shared.bridge?.instanceId) return;
      shared.$('transfer-preview').disabled = true;
      try {
        const result = await shared.bridge.transferOptions(draft.profileId, { preview: true });
        if (shared.transferDraft !== draft) return;
        shared.$('transfer-preview-text').textContent = result.markdown + '\n\n（预览仅供核对；正式摘要会包含确认时的目标和补充说明。）';
        shared.$('transfer-preview-text').hidden = false;
      } catch (error) { if (shared.transferDraft === draft && !shared.handleDeviceAuth(error)) shared.$('transfer-status').textContent = error.message; }
      finally { if (shared.transferDraft === draft) renderTransferForm(); }
    }
    async function submitTransfer(event) {
      event.preventDefault();
      const draft = shared.transferDraft, data = draft?.data;
      if (!data || shared.transferPosting || shared.$('transfer-submit').disabled || draft.instanceId !== shared.bridge?.instanceId || shared.gatewayExitState !== 'idle') return;
      const requestId = crypto.randomUUID(), note = shared.$('transfer-note').value.trim();
      if (note.length > 300 || /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(note)) { shared.$('transfer-status').textContent = '补充说明请使用 300 字符以内的单行文字。'; return; }
      // The source's own project is the default and is not named.
      const input = { requestId, target: draft.target, ...(draft.workspace && draft.workspace !== 'source' ? { workspace: draft.workspace } : {}),
        effort: shared.$('transfer-effort').value, trustSelectedProject: shared.$('transfer-trust').checked === true, note,
        ...(data.retryOf ? { retryOf: data.retryOf } : { sourceProfileId: data.source.profileId, sourceConversationId: data.source.conversationId, keepSource: shared.$('transfer-keep').checked === true }) };
      shared.transferPosting = true;
      shared.transferJob = { requestId, sourceProfileId: data.source.profileId, startInstanceId: shared.bridge.instanceId, record: null, autoNavigate: true, error: '正在提交转交…' };
      rememberTransfer(); shared.transferDraft = null; renderTransferProgress(); renderTransferEntry();
      try { acceptTransfer(await shared.bridge.startTransfer(input)); }
      catch (error) {
        if (shared.handleDeviceAuth(error)) return;
        if (error.uncertain) { shared.transferJob.error = error.message + ' 正在按原编号核对；不会重新发起。'; }
        else {
          shared.transferJob = null; rememberTransfer(); shared.transferDraft = draft; shared.$('transfer-form').hidden = false; shared.$('transfer-progress').hidden = true; shared.$('transfer-status').textContent = error.message;
          if (error.code === 'TRANSFER_SOURCE_PENDING') {
            try {
              const updated = data.retryOf ? await shared.bridge.transferStatus(data.retryOf, { retryOptions: true }) : await shared.bridge.transferOptions(draft.profileId);
              if (shared.transferDraft === draft) { draft.data = updated; draft.workspaceFor = null; }
            } catch { /* Keep the explicit refusal; closing and reopening rechecks. */ }
          }
        }
      } finally {
        shared.transferPosting = false; renderTransferEntry();
        if (shared.transferDraft) renderTransferForm();
        else { renderTransferProgress(); if (shared.transferJob) void refreshTransfer(); }
      }
    }
    function acceptTransfer(record) {
      if (!shared.transferJob || record.requestId !== shared.transferJob.requestId) return;
      if (shared.transferJob.record && Number(record.updatedAt) < Number(shared.transferJob.record.updatedAt)) return;
      shared.transferJob.record = record; shared.transferJob.error = ''; rememberTransfer(); renderTransferEntry(); renderTransferProgress();
      if (record.state === 'completed' && shared.transferJob.autoNavigate && !transferNavigating && !shared.bridge?.isRetiredProfile?.(record.source?.profileId)) {
        shared.transferJob.autoNavigate = false;
        if (shared.current === shared.transferJob.sourceProfileId || shared.$('transfer-dialog')?.open) void openTransferTarget();
      }
    }
    function renderTransferProgress() {
      if (shared.transferDraft || !shared.transferJob || !shared.$('transfer-progress')) return;
      const record = shared.transferJob.record;
      shared.$('transfer-form').hidden = true; shared.$('transfer-progress').hidden = false;
      // Once the user has checked an unknown outcome, the record says so instead
      // of asking again; its steps keep what the computer could and could not confirm.
      const checked = Number.isSafeInteger(record?.acknowledgedAt);
      shared.$('transfer-status').textContent = shared.transferJob.error || (checked ? '你已核对并解除这次转交；没有重新发送任何内容。' : '') ||
        ({ running: '正在转交，电脑会继续执行。', completed: '任务已交给目标 AI。', failed: '转交未完成。', unknown: '这一步的结果未知，请核对目标窗口。', interrupted: '转交已中断，需要核对已执行的步骤。' })[record?.state] || '正在读取转交记录…';
      const away = record?.target?.workspace?.id === 'default' ? (record.target.kind === 'codex' ? ' · 不挂项目的新对话' : ' · 在它自己的默认文件夹接手') : '';
      shared.$('transfer-route').textContent = record ? record.source.label + ' → ' + record.target.label + ' · ' + (record.project?.name || record.source.projectName) + away : '';
      shared.$('transfer-steps').replaceChildren(...(record?.steps || []).map((step, index) => {
        const row = shared.make('li', 'transfer-step'); row.dataset.state = step.state;
        row.append(shared.make('span', 'transfer-step-mark', step.state === 'done' ? '✓' : step.state === 'unknown' || step.state === 'failed' ? '!' : String(index + 1)),
          shared.make('span', '', step.label), shared.make('small', '', ({ pending: '等待', running: '进行中', done: '已完成', failed: '未完成', unknown: checked ? '你已核对' : '待核对' })[step.state] || ''));
        return row;
      }));
      shared.$('transfer-result-note').textContent = record?.error?.message || ({ EFFORT_SOURCE_UNKNOWN: '来源强度未知，未更改目标的思考强度。',
        EFFORT_NOT_SUPPORTED: '目标不支持所选档位，已保留目标原强度并继续转交。', EFFORT_LIMITED: '目标已按 CLI 支持的强度继续' + (record?.effort?.applied ? '（' + record.effort.applied + '）' : '') + '。' })[record?.effort?.note] || '';
      shared.$('transfer-summary-path').textContent = record?.summary ? '摘要保存在：' + record.summary.path : '';
      const targetAvailable = record?.target?.id === 'codex' || shared.activeClaudeAccount(record?.target?.id);
      const retiredSource = shared.bridge?.isRetiredProfile?.(record?.source?.account) || shared.bridge?.isRetiredProfile?.(record?.source?.profileId);
      shared.$('transfer-target-open').hidden = !targetAvailable || !record?.target?.profileId;
      shared.$('transfer-target-open').disabled = transferNavigating || shared.gatewayExitState !== 'idle';
      shared.$('transfer-copy').hidden = !record?.message;
      shared.$('transfer-message-details').hidden = !record?.message;
      shared.$('transfer-message').textContent = record?.message || '';
      shared.$('transfer-retry').hidden = record?.canRetry !== true || !targetAvailable || retiredSource;
      shared.$('transfer-retry').disabled = shared.gatewayExitState !== 'idle';
      // Offered only for an outcome the computer could not confirm. It records
      // the user's own check and sends nothing.
      if (shared.$('transfer-acknowledge')) {
        shared.$('transfer-acknowledge').hidden = record?.canAcknowledge !== true;
        shared.$('transfer-acknowledge').disabled = transferAcknowledging || shared.transferPosting || shared.gatewayExitState !== 'idle' || !shared.foreground();
      }
      shared.$('transfer-refresh').disabled = transferReadBusy || shared.transferPosting || shared.gatewayExitState !== 'idle';
    }
    async function acknowledgeTransfer() {
      const job = shared.transferJob;
      if (!job?.record || job.record.canAcknowledge !== true || transferAcknowledging || shared.transferPosting || shared.gatewayExitState !== 'idle' || !shared.foreground()) return;
      transferAcknowledging = true; renderTransferProgress();
      try {
        const record = await shared.bridge.acknowledgeTransfer(job.requestId);
        if (shared.transferJob === job) { job.error = ''; acceptTransfer(record); shared.notify('已解除这次转交的未决状态；没有重新发送任何内容。'); }
      } catch (error) { if (shared.transferJob === job && !shared.handleDeviceAuth(error)) job.error = error.message; }
      finally { transferAcknowledging = false; renderTransferProgress(); renderTransferEntry(); }
    }
    async function refreshTransfer() {
      const job = shared.transferJob;
      if (!job || !shared.bridge?.transfer?.available || transferReadBusy || shared.transferPosting || !shared.foreground() || shared.gatewayExitState !== 'idle' || shared.networkDisconnected) return;
      clearTimeout(shared.transferTimer); shared.transferTimer = null;
      const sequence = ++transferReadSequence; transferReadBusy = true; renderTransferProgress();
      try {
        const result = await shared.bridge.transferStatus(job.requestId);
        if (shared.transferJob === job && sequence === transferReadSequence && shared.gatewayExitState === 'idle') acceptTransfer(result);
      } catch (error) {
        if (shared.transferJob === job && sequence === transferReadSequence && !shared.handleDeviceAuth(error)) {
          // Only a confirmed new bridge instance can rule out the old process
          // still being in preflight. A same-instance 404 stays unresolved.
          if (error.code === 'TRANSFER_NOT_FOUND' && job.startInstanceId && shared.bridge.instanceId && job.startInstanceId !== shared.bridge.instanceId && !job.record) {
            acceptTransfer({ requestId: job.requestId, state: 'failed', updatedAt: Date.now(), source: { label: '原入口', projectName: '转交任务' },
              target: { label: '未启动' }, steps: [], summary: null, message: null, canRetry: false,
              error: { uncertain: false, message: '电脑服务已重新启动，未找到这次已登记的转交。没有自动重发；可以回到原对话重新选择转交。' } });
          } else job.error = error.code === 'TRANSFER_NOT_FOUND' ?
            '暂未查到这次转交。提交结果仍未确认，请刷新进度或核对电脑；不会重新发起。' : error.message;
        }
      } finally {
        if (sequence === transferReadSequence) transferReadBusy = false;
        renderTransferProgress(); renderTransferEntry();
        if (shared.transferJob === job && shared.foreground() && shared.gatewayExitState === 'idle' && (!job.record || job.record.state === 'running')) {
          shared.transferTimer = setTimeout(() => { shared.transferTimer = null; void refreshTransfer(); }, job.error ? 5000 : 1500);
        }
      }
    }
    function openTransferProgress() {
      if (!shared.transferJob || shared.gatewayExitState !== 'idle') return;
      shared.transferDraft = null; renderTransferProgress(); shared.showClaudeDialog('transfer-dialog'); void refreshTransfer();
    }
    async function openTransferTarget() {
      const job = shared.transferJob, target = job?.record?.target;
      if ((target?.id !== 'codex' && !shared.activeClaudeAccount(target?.id)) || !target?.profileId || !shared.UUID.test(target.conversationId || '') || transferNavigating || shared.gatewayExitState !== 'idle') return;
      const selectedBefore = shared.current, selectionGeneration = shared.generation;
      transferNavigating = true; renderTransferProgress();
      try {
        const data = await shared.bridge.bootstrap();
        if (shared.gatewayExitState !== 'idle' || shared.transferJob !== job || !shared.foreground() || shared.current !== selectedBefore || shared.generation !== selectionGeneration) return;
        shared.installProfiles(data.profiles, data.instanceId);
        if (shared.current !== selectedBefore || shared.generation !== selectionGeneration) return;
        const profile = shared.profileFor(target.profileId);
        if (!profile || profile.conversationId !== target.conversationId ||
            (target.id === 'codex' ? !shared.codexDesktop(profile) : shared.claudeAccount(profile) !== target.id)) {
          throw new Error('目标账号与对话暂未在列表中核对成功，请刷新后再打开。');
        }
        shared.selectProfile(target.profileId); shared.hideClaudeDialog('transfer-dialog'); shared.notify('已打开转交的目标对话。');
        if (target.id === 'codex') void shared.refreshCodexDirectory({ background: true });
      } catch (error) { if (shared.transferJob === job && !shared.handleDeviceAuth(error)) { job.error = error.message; renderTransferProgress(); } }
      finally { transferNavigating = false; renderTransferProgress(); }
    }
    async function copyTransferMessage() {
      const message = shared.transferJob?.record?.message;
      if (!message) return;
      try { await navigator.clipboard.writeText(message); shared.notify('接力消息已复制。请先核对目标中是否已有这条消息。'); }
      catch { shared.$('transfer-message-details').open = true; shared.notify('无法自动复制，请在下方接力消息中长按复制。'); }
    }
    return { transferSourceAvailable, restoreTransfer, renderTransferEntry, observeTransferActivity, renderTransferForm, openTransfer, previewTransfer, submitTransfer, acknowledgeTransfer, refreshTransfer, openTransferProgress, openTransferTarget, copyTransferMessage };
  } });
})(globalThis);
