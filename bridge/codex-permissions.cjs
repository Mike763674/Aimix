'use strict';

const { createHash } = require('node:crypto');
const { normalizeCodexUserText } = require('./codex-display.cjs');

// Observations of the original selected transcript's most recent turn only.
// This module does not read preferences, change policies or infer a new turn's
// permissions from the desktop composer's selection.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const APPROVALS = new Set(['never', 'on-request', 'on-failure', 'untrusted']);
const SANDBOXES = new Set(['danger-full-access', 'workspace-write', 'read-only']);
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const empty = () => ({ available: false, mode: 'unknown', label: '权限待确认', approvalPolicy: null,
  sandboxMode: null, networkAccess: null, observedAt: null, turnId: null, verified: false, source: 'codex-turn-context' });

function normalizeCodexPermissions(row) {
  const result = empty();
  if (!object(row) || row.type !== 'turn_context' || !object(row.payload)) return result;
  const context = row.payload;
  result.turnId = typeof context.turn_id === 'string' && UUID.test(context.turn_id) ? context.turn_id.toLowerCase() : null;
  result.observedAt = typeof row.timestamp === 'string' && Number.isFinite(Date.parse(row.timestamp)) ? new Date(row.timestamp).toISOString() : null;
  result.approvalPolicy = APPROVALS.has(context.approval_policy) ? context.approval_policy : null;
  const sandbox = object(context.sandbox_policy) ? context.sandbox_policy : null;
  result.sandboxMode = SANDBOXES.has(sandbox?.type) ? sandbox.type : null;
  result.networkAccess = typeof sandbox?.network_access === 'boolean' ? sandbox.network_access :
    result.sandboxMode === 'danger-full-access' ? true : null;
  if (!result.turnId || !result.observedAt || !result.approvalPolicy || !result.sandboxMode) return result;
  result.available = true; result.verified = true;
  if (result.approvalPolicy === 'never' && result.sandboxMode === 'danger-full-access') {
    result.mode = 'full-access'; result.label = '完全访问';
  } else if (result.sandboxMode === 'read-only') {
    result.mode = 'read-only'; result.label = '只读';
  } else if (result.approvalPolicy === 'on-request' && result.sandboxMode === 'workspace-write') {
    result.mode = 'default'; result.label = '标准审批';
  } else {
    result.mode = 'custom'; result.label = '自定义权限';
  }
  return result;
}

function createCodexPermissionTracker() {
  let latest = empty();
  return Object.freeze({
    observe(row) {
      if (!object(row) || row.type !== 'turn_context') return;
      // A malformed/unknown newer context downgrades the badge rather than
      // continuing to present an older Full Access observation as the latest.
      latest = normalizeCodexPermissions(row);
    },
    snapshot() { return { ...latest }; }
  });
}

function createCodexCreationTracker() {
  let firstPermission = null, firstPromptHash = null, firstPromptTurnId = null;
  return Object.freeze({
    observe(row) {
      if (!object(row)) return;
      if (row.type === 'turn_context' && firstPermission === null) firstPermission = normalizeCodexPermissions(row);
      if (firstPromptHash !== null || row.type !== 'event_msg' || !object(row.payload)) return;
      const event = row.payload;
      let text = null;
      if (event.type === 'user_message' && typeof event.message === 'string') text = event.message;
      else if (event.type === 'item_completed' && ['UserMessage', 'userMessage'].includes(event.item?.type) && Array.isArray(event.item.content)) {
        // Current native desktop rollouts mirror a submitted user prompt here.
        // Context/AGENTS response_item wrappers and app-tool FunctionCallOutput
        // delegations are deliberately not candidates for the creation prompt.
        text = event.item.content.filter(part => ['text', 'input_text'].includes(part?.type) && typeof part.text === 'string').map(part => part.text).join('\n');
      }
      const normalized = normalizeCodexUserText(text);
      if (typeof normalized !== 'string' || !normalized.trim()) return;
      firstPromptHash = createHash('sha256').update(normalized.trim()).digest('hex');
      firstPromptTurnId = event.turn_id === undefined ? null :
        typeof event.turn_id === 'string' && UUID.test(event.turn_id) ? event.turn_id.toLowerCase() : 'invalid';
    },
    snapshot() {
      // A missing legacy user-message turn_id can use the original log order.
      // An explicit different turn cannot inherit the first turn's permissions.
      const permission = firstPermission && (!firstPromptTurnId || firstPromptTurnId === firstPermission.turnId) ? firstPermission : empty();
      return { firstPromptHash, permission: { ...permission }, source: 'codex-native-creation' };
    }
  });
}

module.exports = Object.freeze({ normalizeCodexPermissions, createCodexPermissionTracker, createCodexCreationTracker });
