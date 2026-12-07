'use strict';
const { isClaudeProfileId } = require('./claude-profile.cjs');

// Read-only observations from the already selected Claude account and session.
// No keys, model calls or account settings writes occur here. OAuth material
// stays inside the narrowly scoped live-usage helper and is never returned.
const path = require('node:path');
const { metadataAccess } = require('./claude-projects.cjs');
const { BridgeError } = require('./errors.cjs');
const { fetchClaudeLiveUsage } = require('./claude-usage-live.cjs');
const liveReads = new WeakMap();

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const token = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
const percent = value => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100 ? value : null;
const date = value => typeof value === 'string' && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null;
const safeCode = value => /^[A-Z][A-Z0-9_]{0,63}$/.test(value || '') ? value : 'CLAUDE_READOUT_UNAVAILABLE';
const fail = code => new BridgeError(code, '无法核对当前原 Claude 会话的只读数据。', 409);

function createClaudeContextTracker({ sessionId } = {}) {
  const bound = UUID.test(sessionId || '') ? sessionId.toLowerCase() : null;
  let sample = null, compactCount = 0, compactAt = null, preTokens = null, resultCount = 0, lastResult = null;
  const boundaries = new Set();
  const commandResults = new Set();
  const empty = () => ({ available: false, source: 'claude-transcript', model: null, inputTokens: null,
    cacheReadTokens: null, cacheCreationTokens: null, outputTokens: null, contextTokens: null,
    contextWindow: null, usedPercent: null, capturedAt: null });
  return Object.freeze({
    observe(row) {
      if (!row || row.isSidechain === true || row.type === 'progress' ||
          (bound && typeof row.sessionId === 'string' && row.sessionId.toLowerCase() !== bound)) return;
      // Current Claude emits named local-command system records on a settled
      // slash-command failure. Ordinary chat, tool output and merely matching
      // error prose are never command receipts. Keep metadata only.
      if (bound && typeof row.sessionId === 'string' && row.sessionId.toLowerCase() === bound && row.type === 'system' && row.subtype === 'local_command' &&
          row.commandRun?.command === 'compact' && row.commandRun.args === '' && row.commandRun.plugin === undefined &&
          row.commandOutcome?.kind === 'failed' && UUID.test(row.uuid || '') && date(row.timestamp) &&
          typeof row.content === 'string' && row.content.length <= 65536 && /^<local-command-stderr>[\s\S]*<\/local-command-stderr>$/.test(row.content)) {
        const id = row.uuid.toLowerCase();
        if (!commandResults.has(id)) {
          commandResults.add(id); if (commandResults.size > 256) commandResults.delete(commandResults.values().next().value);
          resultCount++; lastResult = { id, at: date(row.timestamp), kind: 'failed', code: 'CONTEXT_COMPACTION_FAILED' };
        }
        return;
      }
      if (row.type === 'system' && row.subtype === 'compact_boundary') {
        const at = date(row.timestamp);
        const id = typeof row.uuid === 'string' && row.uuid ? row.uuid : at ? at + ':' + String(row.compactMetadata?.preTokens) : null;
        if (!id || boundaries.has(id)) return;
        boundaries.add(id); if (boundaries.size > 256) boundaries.delete(boundaries.values().next().value);
        compactCount++; compactAt = at; preTokens = token(row.compactMetadata?.preTokens); sample = null;
        return;
      }
      if (row.type !== 'assistant' || row.isMeta === true || !row.message ||
          row.message.role && row.message.role !== 'assistant') return;
      const usage = row.message.usage;
      if (!usage || typeof usage !== 'object') return;
      const inputTokens = token(usage.input_tokens), cacheReadTokens = token(usage.cache_read_input_tokens ?? 0),
        cacheCreationTokens = token(usage.cache_creation_input_tokens ?? 0), outputTokens = token(usage.output_tokens);
      if (inputTokens === null || cacheReadTokens === null || cacheCreationTokens === null) return;
      const contextTokens = inputTokens + cacheReadTokens + cacheCreationTokens;
      if (!Number.isSafeInteger(contextTokens)) return;
      // Match Claude's documented current_usage input-only context calculation.
      // Capacity is returned only when the original record supplies it; model
      // names do not prove the account's actual configured context window.
      const contextWindow = token(row.context_window?.context_window_size ?? row.message.context_window?.context_window_size ?? usage.context_window);
      const model = typeof row.message.model === 'string' && /^[a-zA-Z0-9._:[\]-]{1,100}$/.test(row.message.model) ? row.message.model : null;
      if (row.message.model === '<synthetic>') return;
      sample = { available: true, source: 'claude-transcript', model, inputTokens, cacheReadTokens, cacheCreationTokens,
        outputTokens, contextTokens, contextWindow: contextWindow > 0 ? contextWindow : null,
        usedPercent: contextWindow > 0 ? Math.min(100, contextTokens / contextWindow * 100) : null,
        capturedAt: date(row.timestamp ?? row.message.timestamp) };
    },
    snapshot() { return { ...(sample || empty()), compaction: { count: compactCount, latestAt: compactAt, preTokens, resultCount, lastResult: lastResult ? { ...lastResult } : null } }; }
  });
}

function parseClaudeUsageCache(value, checkedAt = Date.now()) {
  const result = { available: false, source: 'claude-cache', checkedAt, capturedAt: null, stale: true, windows: [] };
  const cache = value?.cachedUsageUtilization, account = value?.oauthAccount?.accountUuid;
  if (!UUID.test(account || '') || !UUID.test(cache?.accountUuid || '') || account.toLowerCase() !== cache.accountUuid.toLowerCase()) {
    return { ...result, errorCode: 'USAGE_ACCOUNT_UNCONFIRMED' };
  }
  if (!Number.isSafeInteger(cache.fetchedAtMs) || cache.fetchedAtMs < 0 || cache.fetchedAtMs > checkedAt + 60000 || !cache.utilization || typeof cache.utilization !== 'object') {
    return { ...result, errorCode: 'USAGE_CACHE_UNAVAILABLE' };
  }
  result.capturedAt = cache.fetchedAtMs;
  result.stale = checkedAt - cache.fetchedAtMs > 300000;
  const usage = cache.utilization;
  for (const [id, label] of [['five_hour', '当前 5 小时'], ['seven_day', '本周（全部模型）'], ['seven_day_opus', '本周（Opus）'], ['seven_day_sonnet', '本周（Sonnet）']]) {
    const window = usage[id]; if (!window || typeof window !== 'object') continue;
    const resetAt = date(window.resets_at), expired = resetAt !== null && Date.parse(resetAt) <= checkedAt;
    const usedPercent = expired ? null : percent(window.utilization);
    result.windows.push({ id, label, usedPercent, remainingPercent: usedPercent === null ? null : 100 - usedPercent,
      resetAt, resetText: resetAt, expired });
    if (expired) result.stale = true;
  }
  // New CLI releases may return named limits instead of the legacy windows.
  if (!result.windows.length && Array.isArray(usage.limits)) {
    for (const item of usage.limits.slice(0, 16)) {
      const mapping = { session: ['five_hour', '当前 5 小时'], weekly_all: ['seven_day', '本周（全部模型）'] }[item?.kind];
      if (!mapping || result.windows.some(window => window.id === mapping[0])) continue;
      const resetAt = date(item.resets_at), expired = resetAt !== null && Date.parse(resetAt) <= checkedAt;
      const usedPercent = expired ? null : percent(item.percent);
      result.windows.push({ id: mapping[0], label: mapping[1], usedPercent, remainingPercent: usedPercent === null ? null : 100 - usedPercent,
        resetAt, resetText: resetAt, expired });
      if (expired) result.stale = true;
    }
  }
  result.available = result.windows.length > 0;
  return result.available ? result : { ...result, errorCode: 'USAGE_CACHE_UNAVAILABLE' };
}

async function verifyReadout(session) {
  if (!session || !isClaudeProfileId(session.id) || !session.binding ||
      session.closed || session.controlClosing || session.errorCode || typeof session.verify !== 'function') throw fail('CLAUDE_READOUT_UNAVAILABLE');
  await session.verify(true);
  if (session.closed || session.controlClosing || session.errorCode) throw fail('CLAUDE_READOUT_UNAVAILABLE');
}

async function readClaudeUsage(session, { now = Date.now, readMetadata = metadataAccess.metadata, fetchLive = fetchClaudeLiveUsage } = {}) {
  const checkedAt = now();
  try {
    await verifyReadout(session);
    const binding = session.binding;
    const snapshot = await readMetadata(path.join(binding.configDir, '.claude.json'), 2 * 1024 * 1024, { optional: true });
    if (session.binding !== binding || session.closed || session.errorCode) throw fail('CLAUDE_READOUT_CHANGED');
    let value; try { value = snapshot ? JSON.parse(snapshot.parts[0].toString('utf8')) : null; } catch { throw fail('USAGE_CACHE_INVALID'); }
    const cached = parseClaudeUsageCache(value, checkedAt), account = value?.oauthAccount?.accountUuid;
    if (!fetchLive || !UUID.test(account || '')) return cached;
    const key = [binding.pid, binding.createdAt, binding.configDir, binding.sessionId, account].join('\n');
    let live = liveReads.get(session);
    if (!live || live.key !== key || checkedAt < live.at || (!live.pending && checkedAt - live.at >= 60000)) {
      live = { key, at: checkedAt, pending: null, result: null, errorCode: null };
      liveReads.set(session, live);
      // Concurrent refreshes share one account read. This is independent of the
      // console write lock and never repeats a failed GET within one minute.
      live.pending = Promise.resolve().then(() => fetchLive(session)).then(result => { live.result = result; }, error => { live.errorCode = safeCode(error.code); }).finally(() => { live.pending = null; });
    }
    if (live.pending) await live.pending;
    if (session.binding !== binding || session.closed || session.errorCode) throw fail('CLAUDE_READOUT_CHANGED');
    if (live.result) {
      const result = parseClaudeUsageCache({ oauthAccount: { accountUuid: account }, cachedUsageUtilization: {
        accountUuid: account, fetchedAtMs: live.result.capturedAt, utilization: live.result.utilization } }, now());
      return { ...result, source: 'claude-account', cached: checkedAt > live.at };
    }
    return { ...cached, stale: true, liveErrorCode: live.errorCode || 'USAGE_READ_FAILED',
      ...(cached.available ? {} : { errorCode: live.errorCode || cached.errorCode }) };
  } catch (error) {
    return { available: false, source: 'claude-cache', checkedAt, capturedAt: null, stale: true, windows: [], errorCode: safeCode(error.code) };
  }
}

async function readClaudeContext(session, { now = Date.now } = {}) {
  try {
    await verifyReadout(session);
    // The normal transcript observer updates this snapshot. Waiting on pump()
    // would wait behind the control lock while a native question is answering.
    if (session.closed || session.errorCode || typeof session.reader?.contextSnapshot !== 'function') throw fail('CONTEXT_UNAVAILABLE');
    return { ...session.reader.contextSnapshot(), checkedAt: now(), compactAvailable: session.info().capabilities?.compact === true };
  } catch (error) {
    return { ...createClaudeContextTracker().snapshot(), checkedAt: now(), compactAvailable: false, errorCode: safeCode(error.code) };
  }
}

module.exports = { createClaudeContextTracker, parseClaudeUsageCache, readClaudeUsage, readClaudeContext };
