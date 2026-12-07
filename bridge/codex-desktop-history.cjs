'use strict';

const { createHash } = require('node:crypto');
const { BridgeError } = require('./errors.cjs');
const { normalizeCodexUserText } = require('./codex-display.cjs');

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const MAX_PAGES = 32, MAX_MESSAGES = 2000, MAX_BYTES = 4 * 1024 * 1024, MAX_TEXT = 262144;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const sameThread = (value, target) => typeof value === 'string' && value.toLowerCase() === target;
const fail = code => new BridgeError(code, '桌面会话的只读历史未能确认。', 409);

function checkPage(result, target) {
  if (!object(result) || result.schemaVersion !== 1 || !object(result.thread) || !Array.isArray(result.turns) ||
      !object(result.page) || result.page.order !== 'newest_first' || typeof result.page.hasMore !== 'boolean') {
    throw fail('CODEX_DESKTOP_HISTORY_UNAVAILABLE');
  }
  if (result.thread.kind !== 'codex' || result.thread.hostId !== 'local' || !sameThread(result.thread.id, target)) {
    throw fail('CODEX_DESKTOP_HISTORY_IDENTITY');
  }
  if (result.page.hasMore && (typeof result.page.nextCursor !== 'string' || !result.page.nextCursor || result.page.nextCursor.length > 16384)) {
    throw fail('CODEX_DESKTOP_HISTORY_UNAVAILABLE');
  }
}

function publicMessage(item, threadId) {
  if (!object(item) || !['userMessage', 'agentMessage'].includes(item.type) ||
      typeof item.id !== 'string' || !item.id || item.id.length > 512 ||
      ['sourceThreadId', 'senderThreadId', 'agentThreadId', 'threadId'].some(key =>
        item[key] !== undefined && !sameThread(item[key], threadId)) ||
      (item.hostId !== undefined && item.hostId !== 'local') ||
      (item.role !== undefined && item.role !== (item.type === 'userMessage' ? 'user' : 'assistant')) ||
      (item.channel != null && !['commentary', 'final', 'final_answer'].includes(item.channel))) return null;
  if (item.type === 'agentMessage') {
    // The desktop can present an async tool card as an agentMessage carrying
    // the underlying call ID. Its preview belongs to the tool, not the reply.
    if (/^call_/i.test(item.id) || ['tool', 'toolName', 'toolCallId', 'argumentsPreview', 'command'].some(key => key in item) ||
        !['commentary', 'final_answer'].includes(item.phase) || typeof item.text !== 'string' || !item.text.trim()) return null;
    return { role: 'assistant', text: item.text };
  }
  if (!Array.isArray(item.content) || item.phase != null) return null;
  const raw = item.content.filter(part => part?.type === 'text' && typeof part.text === 'string').map(part => part.text).join('\n');
  const text = normalizeCodexUserText(raw);
  if (!text?.trim() || /^\s*<(?:subagent_notification|inter_agent_message|system-reminder)(?:\s|>)/i.test(text)) return null;
  return { role: 'user', text };
}

// Read display messages only. No turn status, command, reasoning, tool result,
// permission or acknowledgement is exposed to the session's control pipeline.
async function readCodexDesktopHistory(client, threadId) {
  if (typeof threadId !== 'string' || !UUID.test(threadId)) throw fail('CODEX_DESKTOP_HISTORY_IDENTITY');
  if (typeof client?.readThread !== 'function') throw fail('CODEX_DESKTOP_HISTORY_UNAVAILABLE');
  const target = threadId.toLowerCase(), sourceId = 'codex-' + target;
  const events = [], turns = new Set(), cursors = new Set(), messages = new Set();
  const deadline = performance.now() + 15000;
  let cursor, truncated = false, bytes = 0, turnLimit = 8, maxOutputCharsPerItem = 8192;
  pages: for (let page = 0; page < MAX_PAGES; page++) {
    const request = () => {
      const remaining = Math.ceil(deadline - performance.now());
      if (remaining <= 0) throw fail('CODEX_DESKTOP_HISTORY_UNAVAILABLE');
      return client.readThread({ threadId: target, hostId: 'local', includeTurns: true, includeOutputs: false,
        turnLimit, maxOutputCharsPerItem, ...(cursor ? { cursor } : {}) }, { timeoutMs: remaining });
    };
    let result;
    try { result = await request(); }
    catch (error) {
      // One long tool-heavy turn can exceed the existing desktop frame limit.
      // Retry the same cursor with smaller previews, still excluding outputs.
      if (['RESPONSE_TOO_LARGE', 'TOOL_FAILED'].includes(error?.code) && turnLimit > 1) {
        turnLimit = 1; maxOutputCharsPerItem = 2048;
        try { result = await request(); } catch { /* handled below */ }
      }
      if (!result) {
        if (events.length) { truncated = true; break; }
        throw fail('CODEX_DESKTOP_HISTORY_UNAVAILABLE');
      }
    }
    checkPage(result, target);
    for (const turn of result.turns) {
      if (!object(turn) || typeof turn.id !== 'string' || !UUID.test(turn.id) || !Array.isArray(turn.items)) throw fail('CODEX_DESKTOP_HISTORY_UNAVAILABLE');
      if ((turn.threadId !== undefined && !sameThread(turn.threadId, target)) ||
          (turn.hostId !== undefined && turn.hostId !== 'local')) throw fail('CODEX_DESKTOP_HISTORY_IDENTITY');
      const turnId = turn.id.toLowerCase();
      if (turns.has(turnId)) continue;
      turns.add(turnId);
      // Pages and turns are newest first, items within a turn are oldest first.
      for (let i = turn.items.length - 1; i >= 0; i--) {
        const item = turn.items[i], message = publicMessage(item, target);
        if (!message) continue;
        const id = 'dt_' + createHash('sha256').update(JSON.stringify([target, turnId, item.id])).digest('hex').slice(0, 32);
        if (messages.has(id)) continue;
        const clipped = message.text.length > MAX_TEXT;
        const text = clipped ? message.text.slice(0, MAX_TEXT).replace(/[\uD800-\uDBFF]$/, '') : message.text;
        const size = Buffer.byteLength(text);
        if (events.length === MAX_MESSAGES || bytes + size > MAX_BYTES) { truncated = true; break pages; }
        // The native result has turn timestamps but no per-message timestamp.
        events.push({ id, threadId: target, sourceId, role: message.role, type: 'message', text, timestamp: null });
        bytes += size; messages.add(id);
        if (clipped || item.textTruncated === true || (Array.isArray(item.content) && item.content.some(part => part?.truncated === true))) truncated = true;
      }
    }
    if (!result.page.hasMore) break;
    cursor = result.page.nextCursor;
    if (cursors.has(cursor) || page + 1 === MAX_PAGES) { truncated = true; break; }
    cursors.add(cursor);
  }
  const noPublicText = turns.size > 0 && !events.length;
  events.reverse().forEach((event, index) => { event.seq = index + 1; });
  return { events, truncated, ...(noPublicText ? { noPublicText: true } : {}) };
}

module.exports = { readCodexDesktopHistory };
