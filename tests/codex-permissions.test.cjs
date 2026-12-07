'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { normalizeCodexPermissions, createCodexPermissionTracker, createCodexCreationTracker } = require('../bridge/codex-permissions.cjs');
const { createTranscriptReader } = require('../bridge/transcripts.cjs');
const TURN = '11111111-1111-4111-8111-111111111111';
const NEXT = '22222222-2222-4222-8222-222222222222';
const AT = '2026-10-28T09:25:05.146Z';
const context = (approval = 'never', sandbox = 'danger-full-access', extra = {}) => ({ type: 'turn_context', timestamp: AT,
  payload: { turn_id: TURN, approval_policy: approval, sandbox_policy: { type: sandbox }, ...extra } });

test('Full Access requires both never approval and danger-full-access in an actual turn context', () => {
  const result = normalizeCodexPermissions(context());
  assert.deepEqual(result, { available: true, mode: 'full-access', label: '完全访问', approvalPolicy: 'never', sandboxMode: 'danger-full-access',
    networkAccess: true, observedAt: AT, turnId: TURN, verified: true, source: 'codex-turn-context' });
  for (const row of [context('on-request'), context('never', 'workspace-write'), context('never', 'read-only')]) assert.notEqual(normalizeCodexPermissions(row).mode, 'full-access');
});

test('workspace and read-only observations retain explicit network permissions without inventing missing values', () => {
  const workspace = normalizeCodexPermissions(context('on-request', 'workspace-write', { sandbox_policy: { type: 'workspace-write', network_access: false, writable_roots: ['PRIVATE_PATH'] } }));
  assert.equal(workspace.mode, 'default'); assert.equal(workspace.networkAccess, false); assert.equal(workspace.verified, true);
  assert.equal(JSON.stringify(workspace).includes('PRIVATE_PATH'), false);
  const readonly = normalizeCodexPermissions(context('never', 'read-only')); assert.equal(readonly.mode, 'read-only'); assert.equal(readonly.networkAccess, null);
  const custom = normalizeCodexPermissions(context('never', 'workspace-write', { sandbox_policy: { type: 'workspace-write', network_access: true } }));
  assert.equal(custom.mode, 'custom'); assert.equal(custom.networkAccess, true);
});

test('missing, unsupported and malformed policies never claim verified Full Access', () => {
  for (const row of [null, {}, { type: 'turn_context' }, context(undefined, undefined, { approval_policy: null }),
    context('future-policy'), context('never', 'future-sandbox'), context('never', 'danger-full-access', { turn_id: 'not-a-turn' }),
    { ...context(), timestamp: null }, context('never', 'workspace-write', { sandbox_policy: null, sandbox_mode: 'danger-full-access', permission_profile: { type: 'disabled' } })]) {
    const result = normalizeCodexPermissions(row); assert.equal(result.mode, 'unknown'); assert.equal(result.available, false); assert.equal(result.verified, false);
  }
});

test('later UI settings and new task events cannot replace the most recent actual turn observation', () => {
  const tracker = createCodexPermissionTracker(); assert.equal(tracker.snapshot().mode, 'unknown');
  tracker.observe(context('on-request', 'workspace-write', { sandbox_policy: { type: 'workspace-write', network_access: false } }));
  const original = tracker.snapshot();
  tracker.observe({ type: 'event_msg', timestamp: '2026-10-28T10:13:17.436Z', payload: { type: 'thread_settings_applied',
    thread_settings: { approval_policy: 'never', permission_profile: { type: 'disabled' } } } });
  tracker.observe({ type: 'event_msg', payload: { type: 'task_started', turn_id: NEXT } });
  tracker.observe({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Full Access' }] } });
  assert.deepEqual(tracker.snapshot(), original);
  tracker.observe(context('never', 'danger-full-access', { turn_id: NEXT })); assert.equal(tracker.snapshot().mode, 'full-access'); assert.equal(tracker.snapshot().turnId, NEXT);
});

test('an unsupported newer turn context downgrades prior evidence and snapshots cannot mutate tracker state', () => {
  const tracker = createCodexPermissionTracker(); tracker.observe(context());
  const copy = tracker.snapshot(); copy.mode = 'custom'; assert.equal(tracker.snapshot().mode, 'full-access');
  tracker.observe(context('future-policy', 'danger-full-access', { turn_id: NEXT }));
  assert.equal(tracker.snapshot().mode, 'unknown'); assert.equal(tracker.snapshot().turnId, NEXT); assert.equal(tracker.snapshot().verified, false);
});

test('checked Codex transcript exposes permission snapshots, resets stale state and leaves source bytes unchanged', async t => {
  const base = path.resolve(__dirname, '.tmp'); await fs.mkdir(base, { recursive: true }); const root = await fs.mkdtemp(path.join(base, 'codex-permission-'));
  const file = path.join(root, 'selected.jsonl'), bytes = JSON.stringify(context()) + '\n'; await fs.writeFile(file, bytes);
  const reader = createTranscriptReader({ root, file, provider: 'codex', sourceId: 'codex-test' });
  t.after(async () => { await reader.close(); const rel = path.relative(base, root); assert.ok(rel && !rel.startsWith('..') && !path.isAbsolute(rel)); await fs.rm(root, { recursive: true, force: true }); });
  assert.equal(reader.permissionSnapshot().mode, 'unknown'); assert.equal((await reader.readNew()).events.length, 0); assert.equal(reader.permissionSnapshot().mode, 'full-access');
  assert.equal(await fs.readFile(file, 'utf8'), bytes);
  await fs.writeFile(file, '{}\n'); assert.equal((await reader.readNew()).reset, true); assert.equal(reader.permissionSnapshot().mode, 'unknown');
});

test('Claude transcript rows cannot provide Codex permission evidence', async t => {
  const base = path.resolve(__dirname, '.tmp'); await fs.mkdir(base, { recursive: true }); const root = await fs.mkdtemp(path.join(base, 'claude-not-codex-permission-'));
  const file = path.join(root, 'selected.jsonl'); await fs.writeFile(file, JSON.stringify(context()) + '\n');
  const reader = createTranscriptReader({ root, file, provider: 'claude', sourceId: 'pal-cli-lab' });
  t.after(async () => { await reader.close(); const rel = path.relative(base, root); assert.ok(rel && !rel.startsWith('..') && !path.isAbsolute(rel)); await fs.rm(root, { recursive: true, force: true }); });
  await reader.readNew(); assert.equal(reader.permissionSnapshot().mode, 'unknown');
});

test('creation proof ignores preceding response wrappers and tool-output delegation, then accepts the native UserMessage mirror', () => {
  const tracker = createCodexCreationTracker();
  const payload = { type: 'message', role: 'user', content: [{ type: 'input_text', text: '# AGENTS.md instructions\nPRIVATE_CONTEXT' }] };
  tracker.observe({ type: 'response_item', payload }); tracker.observe(context());
  tracker.observe({ type: 'response_item', payload: { type: 'function_call_output', name: 'create_thread', namespace: 'codex_app', output: '<codex_delegation><input>PRIVATE_TOOL_TEXT</input></codex_delegation>' } });
  tracker.observe({ type: 'event_msg', payload: { type: 'item_started', turn_id: TURN, item: { type: 'UserMessage', content: [{ type: 'text', text: 'not yet completed' }] } } });
  assert.equal(tracker.snapshot().firstPromptHash, null);
  tracker.observe({ type: 'event_msg', payload: { type: 'item_completed', turn_id: TURN, item: { type: 'UserMessage', id: 'native-id', client_id: 'native-client', content: [
    { type: 'text', text: '<environment_context>PRIVATE_CONTEXT</environment_context>\n## My request:\n  首条任务 😀  ' }] } } });
  assert.equal(tracker.snapshot().firstPromptHash, createHash('sha256').update('首条任务 😀').digest('hex'));
  assert.equal(tracker.snapshot().permission.mode, 'full-access'); assert.equal(tracker.snapshot().source, 'codex-native-creation');
  assert.equal(JSON.stringify(tracker.snapshot()).includes('PRIVATE_'), false); assert.equal(JSON.stringify(tracker.snapshot()).includes('首条任务'), false);
});

test('creation prompt and first actual permissions cannot be replaced by a later prompt or Full Access turn', () => {
  const tracker = createCodexCreationTracker(); tracker.observe(context('on-request', 'workspace-write'));
  tracker.observe({ type: 'event_msg', payload: { type: 'user_message', message: ' first task ' } });
  const first = tracker.snapshot();
  tracker.observe(context('never', 'danger-full-access', { turn_id: NEXT }));
  tracker.observe({ type: 'event_msg', payload: { type: 'user_message', message: 'second task', turn_id: NEXT } });
  assert.deepEqual(tracker.snapshot(), first); assert.equal(first.permission.mode, 'default'); assert.equal(first.permission.turnId, TURN);
  assert.equal(first.firstPromptHash, createHash('sha256').update('first task').digest('hex'));
});

test('creation proof supports legacy missing prompt turn_id but does not pair an explicitly different turn', () => {
  const tracker = createCodexCreationTracker();
  tracker.observe({ type: 'event_msg', payload: { type: 'user_message', message: '<environment_context>only context</environment_context>' } });
  assert.equal(tracker.snapshot().firstPromptHash, null);
  tracker.observe({ type: 'event_msg', payload: { type: 'user_message', message: 'task before context' } }); tracker.observe(context());
  assert.equal(tracker.snapshot().permission.mode, 'full-access');
  const different = createCodexCreationTracker(); different.observe(context());
  different.observe({ type: 'event_msg', payload: { type: 'item_completed', turn_id: NEXT, item: { type: 'userMessage', content: [{ type: 'text', text: 'new turn task' }] } } });
  assert.equal(different.snapshot().permission.verified, false); assert.equal(different.snapshot().permission.mode, 'unknown');
  const broken = createCodexCreationTracker(); broken.observe({ type: 'turn_context', payload: {} }); broken.observe(context());
  broken.observe({ type: 'event_msg', payload: { type: 'user_message', message: 'first task' } }); assert.equal(broken.snapshot().permission.verified, false);
});

test('transcript creation proof follows the checked source and resets both first-message and first-permission observations', async t => {
  const base = path.resolve(__dirname, '.tmp'); await fs.mkdir(base, { recursive: true }); const root = await fs.mkdtemp(path.join(base, 'codex-creation-proof-'));
  const file = path.join(root, 'selected.jsonl'); await fs.writeFile(file, [context(), { type: 'event_msg', payload: { type: 'item_completed', turn_id: TURN,
    item: { type: 'UserMessage', content: [{ type: 'text', text: 'first task' }] } } }].map(row => JSON.stringify(row)).join('\n') + '\n');
  const reader = createTranscriptReader({ root, file, provider: 'codex', sourceId: 'codex-test' });
  t.after(async () => { await reader.close(); const rel = path.relative(base, root); assert.ok(rel && !rel.startsWith('..') && !path.isAbsolute(rel)); await fs.rm(root, { recursive: true, force: true }); });
  await reader.readNew(); assert.equal(reader.creationSnapshot().permission.mode, 'full-access'); assert.match(reader.creationSnapshot().firstPromptHash, /^[a-f0-9]{64}$/);
  const value = reader.creationSnapshot(); value.permission.mode = 'custom'; assert.equal(reader.creationSnapshot().permission.mode, 'full-access');
  await fs.writeFile(file, '{}\n'); assert.equal((await reader.readNew()).reset, true);
  assert.equal(reader.creationSnapshot().firstPromptHash, null); assert.equal(reader.creationSnapshot().permission.mode, 'unknown');
});
