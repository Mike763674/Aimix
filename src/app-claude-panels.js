'use strict';

// The Claude usage and context panels, moved out of src/app.js unchanged. Everything it shares with the
// rest of the workbench (state, DOM helpers, other features) is reached through
// `shared`, whose getters and setters app.js defines over its own bindings.
(function (root) {
  root.AImixAppClaudePanels = Object.freeze({ create(shared) {
    let claudeContextBusy = false;
    let claudeContextVersion = 0;
    function renderClaudeUsage() {
      if (!shared.claudeUsageTarget || !shared.$('claude-usage-dialog')) return;
      const target = shared.claudeUsageTarget, session = shared.sessions.get(target.profileId), profile = shared.profileFor(target.profileId);
      if (!session || target.instanceId !== session.instanceId || target.instanceId !== shared.bridge?.instanceId) {
        shared.$('claude-usage-status').textContent = '连接实例已变化，请返回并重新同步当前账号。';
        shared.$('claude-usage-windows').replaceChildren(); shared.$('claude-usage-text').textContent = ''; shared.$('claude-usage-captured').textContent = '';
        shared.$('claude-usage-refresh').disabled = true; shared.$('claude-usage-return').disabled = shared.claudeUsageBusy; shared.$('claude-usage-close').disabled = shared.claudeUsageBusy;
        if (shared.$('claude-usage-recover')) shared.$('claude-usage-recover').hidden = true;
        return;
      }
      const panel = shared.usagePanel(session), ready = shared.gatewayExitState === 'idle' && session.transport === 'live' && !session.syncing;
      if (target.readOnly) { renderClaudeUsageReadout(target, panel, session); return; }
      shared.$('claude-usage-account').textContent = profile?.label || 'Claude';
      shared.$('claude-usage-status').textContent = target.error || (shared.claudeUsageBusy ? target.activity || '正在读取额度面板…' : panel?.state === 'open' ? '以下为当前账号的剩余额度。' :
        panel ? '额度面板状态待核对。刷新读取当前状态，不会重新执行 /usage。' : '尚未确认原终端打开了额度面板。返回后可重新同步并核对。');
      const cards = [];
      for (const [key, label] of [['session', '本次会话'], ['week', '本周 · 所有模型']]) {
        const quota = panel?.usage?.[key]; if (!quota) continue;
        const card = shared.make('section', 'claude-usage-window');
        card.append(shared.make('h3', '', label));
        const value = shared.make('div', 'claude-usage-value');
        value.append(shared.make('strong', '', String(quota.remainingPercent) + '%'), shared.make('span', '', '剩余'));
        const meter = shared.make('div', 'claude-usage-meter');
        meter.setAttribute('role', 'progressbar'); meter.setAttribute('aria-label', label + '剩余额度');
        meter.setAttribute('aria-valuemin', '0'); meter.setAttribute('aria-valuemax', '100'); meter.setAttribute('aria-valuenow', String(quota.remainingPercent));
        const fill = shared.make('span'); fill.style.width = quota.remainingPercent + '%'; meter.append(fill);
        card.append(value, meter, shared.make('p', '', '已用 ' + quota.usedPercent + '%' + (quota.resetText ? ' · 重置：' + quota.resetText : '')));
        cards.push(card);
      }
      shared.$('claude-usage-windows').replaceChildren(...cards);
      if (panel?.state === 'open' && !cards.length && !target.error && !shared.claudeUsageBusy) shared.$('claude-usage-status').textContent = '未读到额度百分比，可查看原始文字或刷新面板。';
      if (panel?.usageError && !target.error && !shared.claudeUsageBusy) shared.$('claude-usage-status').textContent = 'Claude 暂时未能刷新额度，旧数值已隐藏。可关闭面板后重新查询。';
      shared.$('claude-usage-text').textContent = panel?.screen?.text || '';
      shared.$('claude-usage-details').hidden = !panel?.screen?.text;
      shared.$('claude-usage-captured').textContent = panel?.capturedAt ? '采集于 ' + new Date(panel.capturedAt).toLocaleString('zh-CN', { hour12: false }) + (panel.screen?.clipped ? ' · 原始文字可能未完整显示' : '') : '';
      shared.$('claude-usage-refresh').disabled = !ready || shared.claudeUsageBusy || session.actionBusy;
      if (shared.$('claude-usage-recover')) {
        shared.$('claude-usage-recover').hidden = !shared.codexRecoveryId(session);
        shared.$('claude-usage-recover').disabled = !ready || shared.claudeUsageBusy || session.actionBusy || target.profileId !== shared.current;
      }
      const closingAllowed = !panel || (['open', 'unknown'].includes(panel.state) && session.capabilities?.closePanel === true);
      shared.$('claude-usage-return').textContent = panel ? '关闭面板并返回输入' : '返回对话';
      shared.$('claude-usage-return').disabled = shared.claudeUsageBusy || (panel && (!ready || !closingAllowed || session.actionBusy));
      shared.$('claude-usage-close').disabled = false;
    }
    function renderClaudeUsageReadout(target, panel, session) {
      const value = target.readout, ready = shared.gatewayExitState === 'idle';
      const live = value?.source === 'claude-account';
      shared.$('claude-usage-account').textContent = shared.profileFor(target.profileId)?.label || 'Claude';
      shared.$('claude-usage-status').textContent = target.error || (shared.claudeUsageBusy ? target.activity || '正在读取账号额度记录…' :
        value?.available ? (live ? '当前账号剩余额度，查看不会打断正在进行的任务。' : '原 Claude 保存的账号额度' + (value.stale ? '，数据可能已过期。' : '。') +
          (value.liveErrorCode ? '本次未能取得最新额度（' + value.liveErrorCode + '）。' : '查看不会打断正在进行的任务。')) :
          '暂未读到账号额度记录' + (value?.errorCode ? '（' + value.errorCode + '）' : '') + '。');
      const cards = [];
      for (const quota of value?.available ? value.windows : []) {
        const card = shared.make('section', 'claude-usage-window');
        card.append(shared.make('h3', '', quota.label || '额度'));
        const number = shared.make('div', 'claude-usage-value');
        if (quota.remainingPercent === null) {
          number.append(shared.make('strong', '', '暂不可用')); card.append(number, shared.make('p', '', quota.expired ? '这段额度周期已结束，等待最新数值。' : '未取得额度百分比。'));
          cards.push(card); continue;
        }
        number.append(shared.make('strong', '', quota.remainingPercent + '%'), shared.make('span', '', '剩余'));
        const meter = shared.make('div', 'claude-usage-meter'); meter.setAttribute('role', 'progressbar');
        meter.setAttribute('aria-label', (quota.label || '额度') + '剩余'); meter.setAttribute('aria-valuemin', '0'); meter.setAttribute('aria-valuemax', '100'); meter.setAttribute('aria-valuenow', String(quota.remainingPercent));
        const fill = shared.make('span'); fill.style.width = quota.remainingPercent + '%'; meter.append(fill);
        const reset = quota.resetAt ? new Date(quota.resetAt).toLocaleString('zh-CN', { hour12: false }) : quota.resetText;
        card.append(number, meter, shared.make('p', '', (quota.usedPercent === null ? '' : '已用 ' + quota.usedPercent + '%') + (reset ? ' · 重置：' + reset : '')));
        cards.push(card);
      }
      shared.$('claude-usage-windows').replaceChildren(...cards);
      shared.$('claude-usage-captured').textContent = value?.capturedAt ? (live ? '查询于 ' : 'Claude 更新于 ') + new Date(value.capturedAt).toLocaleString('zh-CN', { hour12: false }) + (live ? '' : ' · 当前显示为历史记录。') : '';
      shared.$('claude-usage-details').hidden = true; shared.$('claude-usage-text').textContent = '';
      shared.$('claude-usage-refresh').textContent = '刷新额度'; shared.$('claude-usage-refresh').disabled = !ready || shared.claudeUsageBusy;
      shared.$('claude-usage-close').disabled = false;
      shared.$('claude-usage-return').textContent = panel ? '关闭原额度面板并返回输入' : '返回对话';
      shared.$('claude-usage-return').disabled = Boolean(panel && (shared.claudeUsageBusy || session.actionBusy || session.capabilities?.closePanel !== true));
      if (shared.$('claude-usage-recover')) {
        shared.$('claude-usage-recover').hidden = !panel || !shared.codexRecoveryId(session);
        shared.$('claude-usage-recover').disabled = !ready || session.actionBusy || shared.claudeUsageBusy || target.profileId !== shared.current;
      }
    }
    function renderClaudeContext() {
      const target = shared.claudeContextTarget;
      if (!target || !shared.$('claude-context-dialog')) return;
      const session = shared.sessions.get(target.profileId), value = target.readout;
      const valid = session && target.instanceId === shared.bridge?.instanceId && target.instanceId === session.instanceId && target.conversationId === session.conversationId;
      const receipt = session?.control?.lastAction;
      if (valid && target.requestId && receipt?.requestId === target.requestId && ['CONTEXT_COMPACTED', 'CONTEXT_COMPACTION_FAILED'].includes(receipt.code) && receipt.state === 'confirmed') {
        target.message = receipt.code === 'CONTEXT_COMPACTION_FAILED' ? shared.compactFailedMessage : '上下文已压缩，可继续当前会话。';
        if (!target.compactRefreshed && !claudeContextBusy) { target.compactRefreshed = true; void refreshClaudeContext(); }
      }
      shared.$('claude-context-account').textContent = shared.profileFor(target.profileId)?.label || 'Claude';
      shared.$('claude-context-status').textContent = !valid ? '会话已变化，请关闭后重新查看当前会话。' : target.error || target.message ||
        (claudeContextBusy ? '正在读取当前会话上下文…' : value?.available ? '最近一轮原 Claude 记录的上下文用量。' : '暂未读到本会话的上下文用量' + (value?.errorCode ? '（' + value.errorCode + '）' : '') + '。');
      const cards = [];
      if (valid && value?.available) {
        const item = (label, number, suffix = ' tokens') => {
          if (number === null || number === undefined) return;
          const card = shared.make('section', 'claude-usage-window'); card.append(shared.make('h3', '', label), shared.make('strong', 'claude-context-value', Number(number).toLocaleString('zh-CN') + suffix)); cards.push(card);
        };
        item('当前上下文', value.contextTokens);
        item('上下文窗口', value.contextWindow);
        item('已用比例', value.usedPercent, '%');
        item('已完成压缩', value.compaction?.count, ' 次');
        if (value.contextWindow === null) cards.push(shared.make('p', 'claude-usage-captured', '原记录未提供上下文窗口上限，暂不估算剩余比例。'));
      }
      shared.$('claude-context-values').replaceChildren(...cards);
      shared.$('claude-context-captured').textContent = valid && value?.capturedAt ? (value.model ? value.model + ' · ' : '') + '记录于 ' + new Date(value.capturedAt).toLocaleString('zh-CN', { hour12: false }) : '';
      shared.$('claude-context-refresh').disabled = !valid || shared.gatewayExitState !== 'idle' || claudeContextBusy;
      const compactReady = valid && shared.gatewayExitState === 'idle' && session.transport === 'live' && !session.syncing && session.capabilities?.compact === true &&
        session.control?.state === 'ready' && !session.controlConnectionUnknown && !session.actionBusy && !session.sending && !['submitting', 'queued', 'unknown'].includes(session.palRequest?.state);
      shared.$('claude-context-compact').disabled = !compactReady;
      shared.$('claude-context-note').textContent = compactReady ? '压缩会在原会话中执行 /compact，保留当前会话继续工作。' : '上下文随时可查看；请等待任务和待回答问题结束后压缩。';
    }
    async function refreshClaudeContext() {
      const target = shared.claudeContextTarget, session = shared.sessions.get(target?.profileId);
      if (!target || !session || claudeContextBusy || shared.gatewayExitState !== 'idle') return;
      const version = ++claudeContextVersion;
      const valid = () => target === shared.claudeContextTarget && version === claudeContextVersion && target.instanceId === shared.bridge.instanceId && target.conversationId === session.conversationId;
      claudeContextBusy = true; target.error = ''; renderClaudeContext();
      try { const value = await shared.bridge.claudeContext(target.profileId); if (valid()) target.readout = value; }
      catch (error) { if (!shared.handleDeviceAuth(error) && valid()) { target.error = error.message; target.readout = null; } }
      // The newest read releases the busy flag even when its answer no longer
      // applies (the conversation or service changed meanwhile); otherwise the
      // open dialog could never refresh again. Closing the dialog releases it too.
      finally { if (version === claudeContextVersion) { claudeContextBusy = false; renderClaudeContext(); } }
    }
    async function openClaudeContext() {
      const session = shared.sessions.get(shared.current);
      if (!shared.claudeDirect(shared.profileFor(shared.current)) || !session || session.capabilities?.contextRead !== true || shared.gatewayExitState !== 'idle') return;
      claudeContextVersion++; claudeContextBusy = false;
      shared.claudeContextTarget = { profileId: shared.current, instanceId: session.instanceId, conversationId: session.conversationId, error: '', message: '', readout: null };
      shared.dialogs.opened('claude-context-dialog', { profileId: shared.current, dismiss: () => { if (shared.claudeContextTarget) closeClaudeContext(); } });
      if (shared.showClaudeDialog('claude-context-dialog')) await refreshClaudeContext();
    }
    function closeClaudeContext() {
      shared.hideClaudeDialog('claude-context-dialog'); shared.claudeContextTarget = null; claudeContextVersion++; claudeContextBusy = false;
    }
    async function compactClaudeContext() {
      const target = shared.claudeContextTarget, id = target?.profileId, session = shared.sessions.get(id);
      if (!target || id !== shared.current || !session || shared.$('claude-context-compact').disabled) return;
      const instanceId = session.instanceId, version = ++session.palVersion, requestId = crypto.randomUUID();
      const request = { action: 'command', command: 'compact', requestId, state: 'submitting' };
      const valid = () => instanceId === shared.bridge.instanceId && instanceId === session.instanceId && target.conversationId === session.conversationId && version === session.palVersion;
      session.palRequest = request; session.actionBusy = true; session.codexRecovery = null;
      target.error = ''; target.requestId = requestId; target.compactRefreshed = false; target.message = '正在原会话执行上下文压缩…'; shared.renderControls();
      try {
        const result = await shared.bridge.action(id, 'command', { command: 'compact', requestId }, instanceId);
        if (!valid()) return;
        shared.applyProfileState(id, result); shared.setSourceStatus(session, result.executionStatus || result.sourceStatus); shared.setStatus(session, result.status);
        const receipt = session.control?.lastAction;
        if (receipt?.requestId !== requestId || !['confirmed', 'queued'].includes(receipt.state) ||
            receipt.state === 'confirmed' && !['CONTEXT_COMPACTED', 'CONTEXT_COMPACTION_FAILED'].includes(receipt.code)) throw new globalThis.AImixBridge.BridgeError('压缩结果尚未确认，请同步后核对，不会自动重发。', { uncertain: true });
        request.state = receipt.state; request.code = receipt.code;
        target.message = receipt.state === 'confirmed' ? receipt.code === 'CONTEXT_COMPACTION_FAILED' ? shared.compactFailedMessage : '上下文已压缩，可继续当前会话。' : '压缩已提交，正在等待原 Claude 完成。';
        await refreshClaudeContext();
      } catch (error) {
        if (shared.handleDeviceAuth(error) || !valid()) return;
        request.state = error.uncertain ? 'unknown' : 'rejected'; target.error = error.message; target.message = '';
        if (error.uncertain) session.controlConnectionUnknown = true;
      } finally {
        if (valid()) session.actionBusy = false;
        shared.renderControls();
        if (id === shared.current && valid() && request.state === 'unknown') { shared.closeConnection(); void shared.syncAndStream(id, ++shared.generation); }
      }
    }
    async function refreshClaudeUsage() {
      const target = shared.claudeUsageTarget, session = shared.sessions.get(target?.profileId);
      if (!target || !session || shared.claudeUsageBusy || shared.gatewayExitState !== 'idle' || target.instanceId !== shared.bridge.instanceId) return;
      const version = ++shared.claudeUsageVersion;
      const valid = () => shared.claudeUsageTarget === target && version === shared.claudeUsageVersion && target.instanceId === session.instanceId && target.instanceId === shared.bridge.instanceId;
      shared.claudeUsageBusy = true; shared.claudeUsageOwner = null; target.error = ''; target.activity = target.readOnly ? '正在读取账号额度记录…' : '正在重新读取原终端额度面板…'; renderClaudeUsage();
      try {
        if (target.readOnly) {
          const result = await shared.bridge.claudeUsage(target.profileId);
          if (valid()) target.readout = result;
          return;
        }
        const state = await shared.bridge.history(target.profileId, session.cursor);
        if (!valid()) return;
        shared.applyProfileState(target.profileId, state, { fromHistory: true });
        shared.setSourceStatus(session, state.executionStatus || state.sourceStatus); shared.setStatus(session, state.status);
        if (shared.usagePanel(session)) {
          const revision = session.stateRevision;
          const snapshot = await shared.bridge.screen(target.profileId);
          if (!valid()) return;
          if (session.stateRevision === revision && snapshot.control) {
            shared.applyProfileState(target.profileId, snapshot);
            shared.setSourceStatus(session, snapshot.executionStatus);
          }
        }
      } catch (error) {
        if (shared.handleDeviceAuth(error)) return;
        if (valid()) { target.error = error.message; target.readout = null; if (!target.readOnly && session.control?.panel) session.control.panel = { ...session.control.panel, screen: null, usage: null, capturedAt: null }; }
      } finally {
        // The newest read releases the flag even when its answer no longer applies.
        if (version === shared.claudeUsageVersion) { shared.claudeUsageBusy = false; shared.renderControls(); }
      }
    }
    async function openClaudeUsage({ fromComposer = false } = {}) {
      const id = shared.current, profile = shared.profileFor(id), session = shared.sessions.get(id);
      const readOnly = session?.capabilities?.usageRead === true;
      if (!shared.claudeDirect(profile) || !session || shared.gatewayExitState !== 'idle' || (!readOnly && (session.actionBusy || session.sending || session.syncing || session.transport !== 'live'))) return;
      shared.claudeUsageVersion++; shared.claudeUsageBusy = false;
      shared.claudeUsageTarget = { profileId: id, instanceId: session.instanceId, error: '', activity: '', readOnly };
      // Moving to another window only hides this panel; no key reaches the CLI.
      shared.dialogs.opened('claude-usage-dialog', { profileId: id, dismiss: () => {
        if (!shared.claudeUsageTarget) return;
        shared.hideClaudeDialog('claude-usage-dialog'); shared.claudeUsageTarget = null; shared.claudeUsageVersion++; shared.claudeUsageBusy = false;
      } });
      if (!shared.showClaudeDialog('claude-usage-dialog')) return;
      renderClaudeUsage();
      if (readOnly) {
        const commandText = fromComposer ? shared.$('prompt').value : null;
        await refreshClaudeUsage();
        if (commandText && session.draft === commandText && shared.claudeUsageTarget?.readout?.available) {
          session.draft = ''; if (shared.current === id && shared.$('prompt').value === commandText) shared.$('prompt').value = ''; shared.saveDraft(session);
        }
        return;
      }
      if (shared.usagePanel(session) || session.palRequest?.state === 'unknown') { await refreshClaudeUsage(); return; }
      if (session.capabilities?.command !== true || session.control.state !== 'ready' || session.executionStatus !== 'idle') return;
      await shared.performClaudePanelAction('command', fromComposer ? shared.$('prompt').value : undefined);
    }
    async function closeClaudeUsage() {
      const target = shared.claudeUsageTarget, session = shared.sessions.get(target?.profileId);
      if (target?.readOnly && !shared.usagePanel(session)) { shared.dismissClaudeUsage(); shared.$('prompt')?.focus(); return; }
      if (shared.claudeUsageBusy || session?.actionBusy) return;
      if (!target || !session || target.instanceId !== shared.bridge.instanceId || !shared.usagePanel(session)) {
        shared.hideClaudeDialog('claude-usage-dialog'); shared.claudeUsageTarget = null; shared.claudeUsageVersion++; shared.$('prompt')?.focus(); return;
      }
      if (session.capabilities?.closePanel !== true || !['open', 'unknown'].includes(shared.usagePanel(session).state)) return;
      await shared.performClaudePanelAction('close-panel');
    }
    return { renderClaudeUsage, renderClaudeContext, refreshClaudeContext, openClaudeContext, closeClaudeContext, compactClaudeContext, refreshClaudeUsage, openClaudeUsage, closeClaudeUsage };
  } });
})(globalThis);
