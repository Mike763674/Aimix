'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeCodexActivity: normalize, isOuterBatchCall, ACTIVITY_KINDS } = require('../bridge/codex-activities.cjs');

// Synthetic records only. No files, AI processes, credentials, or network access.
const TIME = '2026-10-26T01:02:03.000Z';
const response = payload => ({ type: 'response_item', timestamp: TIME, payload });
const event = (item, type = 'item_completed', timing = {}) => ({ type: 'event_msg', timestamp: TIME,
  payload: { type, thread_id: 'synthetic-thread', turn_id: 'synthetic-turn', item, ...timing } });
const assertPrivate = candidate => {
  assert.ok(!JSON.stringify(candidate).includes('PRIVATE_CANARY'));
  assert.ok(ACTIVITY_KINDS.includes(candidate.kind));
  assert.ok(['started', 'completed', 'failed', 'interrupted'].includes(candidate.status));
  assert.ok(candidate.summary.length <= 160);
};

test('a real desktop turn_aborted closes the same task activity instead of leaving it running', () => {
  const turn = '11111111-1111-4111-8111-111111111111';
  const started = normalize({ type: 'event_msg', timestamp: TIME, payload: { type: 'task_started', turn_id: turn } });
  const stopped = normalize({ type: 'event_msg', timestamp: TIME, payload: { type: 'turn_aborted', turn_id: turn, reason: 'interrupted', private: 'PRIVATE_CANARY' } });
  assert.equal(started.activityId, stopped.activityId);
  assert.equal(stopped.status, 'interrupted');
  assert.equal(stopped.title, '任务中断');
  assert.equal(stopped.summary, '任务已中断');
  assertPrivate(stopped);
});

test('thinking emits only fixed state labels, never reasoning or encrypted content', () => {
  const item = { type: 'Reasoning', id: 'reason-1', summary_text: ['PRIVATE_CANARY summary'], raw_content: 'PRIVATE_CANARY raw', encrypted_content: 'PRIVATE_CANARY encrypted' };
  const started = normalize(event(item, 'item_started'));
  const completed = normalize(event(item, 'item_completed', { started_at_ms: 1000, completed_at_ms: 4567 }));
  assert.deepEqual([started.kind, started.title, started.status, started.summary], ['thinking', '思考', 'started', '正在思考']);
  assert.deepEqual([completed.kind, completed.title, completed.status, completed.summary], ['thinking', '思考', 'completed', '思考完成']);
  assert.equal(completed.durationMs, 3567);
  assert.equal(started.activityId, completed.activityId);
  assert.deepEqual(completed.details, {});
  assertPrivate(started); assertPrivate(completed);
  const raw = normalize(response({ type: 'reasoning', id: 'r2', summary: [{ text: 'PRIVATE_CANARY' }], encrypted_content: 'PRIVATE_CANARY' }));
  assert.equal(raw, null);
  const legacy = normalize({ type: 'event_msg', timestamp: TIME, payload: { type: 'agent_reasoning', text: 'PRIVATE_CANARY' } });
  assert.equal(legacy.kind, 'thinking');
  assertPrivate(legacy);
});

test('a completed reasoning item does not invent a started event or use raw text in fallback IDs', () => {
  const first = normalize(event({ type: 'Reasoning', raw_content: 'PRIVATE_CANARY one' }));
  const other = normalize(event({ type: 'Reasoning', raw_content: 'PRIVATE_CANARY two' }));
  assert.equal(first.status, 'completed');
  assert.equal(first.activityId, other.activityId);
  assert.match(first.activityId, /^act_[a-f0-9]{32}$/);
  assertPrivate(first);
});

test('functions.exec outer batches are ignored, including code containing patch headers', () => {
  for (const payload of [
    { type: 'function_call', name: 'functions.exec', call_id: 'outer', arguments: 'await tools.apply_patch("*** Add File: fake.js\\n+PRIVATE_CANARY");' },
    { type: 'custom_tool_call', name: 'exec', namespace: 'functions', call_id: 'outer2', input: 'PRIVATE_CANARY' },
    { type: 'custom_tool_call', name: 'exec', call_id: 'observed-unqualified-outer', input: 'PRIVATE_CANARY' }
  ]) {
    const record = response(payload);
    assert.equal(isOuterBatchCall(record), true);
    assert.equal(normalize(record), null);
  }
  assert.equal(isOuterBatchCall(response({ type: 'function_call', name: 'exec_command' })), false);
  assert.equal(isOuterBatchCall(response({ type: 'function_call', name: 'exec' })), false);
  assert.equal(isOuterBatchCall(response({ type: 'custom_tool_call', name: 'exec', namespace: 'unrelated' })), false);
  assert.equal(isOuterBatchCall(response({ type: 'function_call_output', call_id: 'outer', output: 'PRIVATE_CANARY' })), false);
});

test('raw command call and output share an ID and only expose result metadata', () => {
  const started = normalize(response({ type: 'function_call', call_id: 'call-1', name: 'exec_command', status: 'completed', arguments: '{"cmd":"PRIVATE_CANARY"}' }));
  const completed = normalize(response({ type: 'function_call_output', call_id: 'call-1', output: JSON.stringify({ exit_code: 0, output: 'PRIVATE_CANARY' }) }));
  assert.equal(started.status, 'started');
  assert.equal(started.title, '执行命令');
  assert.equal(completed.activityId, started.activityId);
  assert.equal(completed.status, 'completed');
  assert.match(completed.summary, /退出码 0/);
  assertPrivate(started); assertPrivate(completed);
});

test('canonical command status, exit code and duration produce metadata only', () => {
  const result = normalize(event({ type: 'CommandExecution', id: 'call-1', status: 'completed', exit_code: 7,
    command: 'PRIVATE_CANARY command', aggregated_output: 'PRIVATE_CANARY output', cwd: 'PRIVATE_CANARY cwd',
    duration: { secs: 2, nanos: 250000000 } }));
  assert.equal(result.kind, 'tool');
  assert.equal(result.title, '执行命令');
  assert.equal(result.status, 'failed');
  assert.equal(result.durationMs, 2250);
  assert.match(result.summary, /退出码 7/);
  assert.equal(result.activityId, normalize(response({ type: 'function_call', call_id: 'call-1', name: 'exec_command' })).activityId);
  assertPrivate(result);
});

test('direct apply_patch extracts only Add/Update/Delete headers without interpreting input', () => {
  const patch = '*** Begin Patch\n*** Add File: src/new.js\n+PRIVATE_CANARY\n*** Update File: src/old.js\n@@\n-PRIVATE_CANARY\n+PRIVATE_CANARY\n*** Delete File: src/gone.js\n*** End Patch';
  for (const input of [patch, JSON.stringify(patch), JSON.stringify({ patch })]) {
    const result = normalize(response({ type: 'custom_tool_call', name: 'apply_patch', call_id: 'patch-1', input }));
    assert.equal(result.kind, 'file-change');
    assert.equal(result.status, 'started');
    assert.deepEqual(result.details.files, [
      { path: 'src/new.js', operation: 'add' }, { path: 'src/old.js', operation: 'update' }, { path: 'src/gone.js', operation: 'delete' }
    ]);
    assertPrivate(result);
  }
});

test('canonical FileChange maps expose paths and operations, never contents, diffs or stdout', () => {
  const result = normalize(event({ type: 'FileChange', id: 'file-item', status: 'completed', changes: {
    'X:\\Synthetic\\new.js': { type: 'add', content: 'PRIVATE_CANARY' },
    'X:\\Synthetic\\old.js': { type: 'update', unified_diff: 'PRIVATE_CANARY', move_path: 'X:\\Synthetic\\renamed.js' },
    'X:\\Synthetic\\gone.js': { type: 'delete' }
  }, stdout: 'PRIVATE_CANARY', stderr: 'PRIVATE_CANARY' }));
  assert.equal(result.status, 'completed');
  assert.deepEqual(result.details.files, [
    { path: 'X:\\Synthetic\\new.js', operation: 'add' }, { path: 'X:\\Synthetic\\old.js', operation: 'update' },
    { path: 'X:\\Synthetic\\gone.js', operation: 'delete' }
  ]);
  assertPrivate(result);
});

test('file changes support array shapes and cap metadata sizes', () => {
  const changes = Array.from({ length: 100 }, (_, n) => ({ path: `src/${n}.js`, kind: { type: 'update' }, diff: 'PRIVATE_CANARY' }));
  const result = normalize(event({ type: 'FileChange', id: 'many-files', changes, status: 'failed' }));
  assert.equal(result.details.files.length, 50);
  assert.equal(result.status, 'failed');
  assertPrivate(result);
});

test('MCP result.isError and error object override a completed status without leaking result content', () => {
  for (const extra of [
    { result: { isError: true, content: [{ type: 'text', text: 'PRIVATE_CANARY' }] } },
    { error: { message: 'PRIVATE_CANARY' }, result: null }
  ]) {
    const result = normalize(event({ type: 'McpToolCall', id: 'mcp-1', server: 'synthetic', tool: 'search', status: 'completed', arguments: { secret: 'PRIVATE_CANARY' }, ...extra }));
    assert.equal(result.status, 'failed');
    assert.equal(result.details.tool, 'synthetic.search');
    assertPrivate(result);
  }
});

test('structured output errors and array-wrapped JSON status are recognized without output echo', () => {
  const outputs = [
    { isError: true, content: 'PRIVATE_CANARY' },
    JSON.stringify({ exit_code: 1, output: 'PRIVATE_CANARY' }),
    [{ type: 'input_text', text: JSON.stringify({ exit_code: 9, output: 'PRIVATE_CANARY' }) }],
    JSON.stringify([{ type: 'text', text: JSON.stringify({ isError: true, detail: 'PRIVATE_CANARY' }) }])
  ];
  for (const output of outputs) {
    const result = normalize(response({ type: 'custom_tool_call_output', call_id: 'output-1', output }));
    assert.equal(result.status, 'failed');
    assertPrivate(result);
  }
  const unknown = normalize(response({ type: 'function_call_output', call_id: 'out-unknown', output: 'PRIVATE_CANARY plain text' }));
  assert.equal(unknown.summary, '工具已返回结果');
  assertPrivate(unknown);
});

test('subagent item kinds are distinct from function-call return success', () => {
  for (const [kind, status, summary] of [
    ['started', 'started', '子代理已启动'], ['interacted', 'completed', '子代理有新交互'],
    ['completed', 'completed', '子代理任务完成'], ['interrupted', 'interrupted', '子代理已中断']
  ]) {
    const result = normalize(event({ type: 'SubAgentActivity', id: 'agent-item-' + kind, agent_path: '/root/synthetic', agent_thread_id: 'agent-123', kind,
      prompt: 'PRIVATE_CANARY', model: 'PRIVATE_CANARY', reasoning_effort: 'PRIVATE_CANARY' }));
    assert.equal(result.kind, 'subagent');
    assert.equal(result.status, status);
    assert.equal(result.summary, summary);
    assert.deepEqual(result.details.agents, [{ id: 'agent-123', name: '/root/synthetic', status: kind }]);
    assertPrivate(result);
  }
});

test('known collaboration tool intents distinguish messages, follow-up tasks and waits', () => {
  for (const [name, title] of [['spawn_agent', '启动子代理'], ['send_message', '发送子代理消息'], ['followup_task', '追加子代理任务'], ['wait_agent', '等待子代理']]) {
    const result = normalize(response({ type: 'function_call', call_id: 'collab-' + name, name: 'collaboration.' + name, status: 'completed',
      arguments: JSON.stringify({ task_name: 'synthetic-task', target: 'agent-123', message: 'PRIVATE_CANARY', prompt: 'PRIVATE_CANARY' }) }));
    assert.equal(result.kind, 'subagent');
    assert.equal(result.status, 'started');
    assert.equal(result.title, title);
    assertPrivate(result);
  }
});

test('explicit agent task names supply a stable ID and functions.wait stays a generic tool', () => {
  const spawn = normalize(response({ type: 'function_call', name: 'collaboration.spawn_agent', call_id: 'named-spawn',
    arguments: JSON.stringify({ task_name: '/root/synthetic-worker', message: 'PRIVATE_CANARY' }) }));
  assert.deepEqual(spawn.details.agents, [{ id: '/root/synthetic-worker', name: '/root/synthetic-worker', status: 'pending' }]);
  const ordinaryWait = normalize(response({ type: 'function_call', name: 'functions.wait', call_id: 'ordinary-wait',
    arguments: JSON.stringify({ cell_id: 'synthetic-cell', message: 'PRIVATE_CANARY' }) }));
  assert.equal(ordinaryWait.kind, 'tool');
  assert.equal(ordinaryWait.title, '工具调用');
  assert.equal(Object.hasOwn(ordinaryWait.details, 'agents'), false);
  const agentWait = normalize(response({ type: 'function_call', name: 'collaboration.wait', call_id: 'agent-wait' }));
  assert.equal(agentWait.kind, 'subagent');
  assert.equal(agentWait.title, '等待子代理');
  assertPrivate(spawn); assertPrivate(ordinaryWait); assertPrivate(agentWait);
});

test('legacy known collab item names produce only agent metadata', () => {
  for (const type of ['collabAgentSpawn', 'collabAgentSendMessage', 'collabAgentWait', 'collabAgentClose']) {
    const result = normalize(event({ type, id: 'legacy-' + type, senderThreadId: 'parent-agent', receiverThreadId: 'child-agent', prompt: 'PRIVATE_CANARY' }));
    assert.equal(result.kind, 'subagent');
    assert.equal(result.details.agents.length, 2);
    assertPrivate(result);
  }
});

test('agent communication exposes author/recipient whitelist only, not body or prompt', () => {
  const result = normalize(response({ type: 'agent_message', id: 'communication-1', author: { task_name: 'worker', id: 'agent-1', body: 'PRIVATE_CANARY' },
    recipient: '/root', content: 'PRIVATE_CANARY', body: 'PRIVATE_CANARY', prompt: 'PRIVATE_CANARY' }));
  assert.equal(result.kind, 'subagent');
  assert.equal(result.title, '子代理消息');
  assert.deepEqual(result.details.agents, [{ id: 'agent-1', name: 'worker', status: 'interacted' }, { id: '/root', status: 'interacted' }]);
  assertPrivate(result);
});

test('ordinary user/assistant messages and unknown internal items are not activities', () => {
  for (const item of [
    { type: 'AgentMessage', id: 'ordinary', text: 'PRIVATE_CANARY' },
    { type: 'UserMessage', id: 'user', text: 'PRIVATE_CANARY' },
    { type: 'Extension', value: 'PRIVATE_CANARY' },
    { type: 'message', role: 'assistant', content: 'PRIVATE_CANARY' },
    { type: 'agent_message', message: 'PRIVATE_CANARY' }
  ]) {
    assert.equal(normalize(event(item)), null);
    assert.equal(normalize(response(item)), null);
  }
  assert.equal(normalize({ type: 'assistant', message: { content: 'PRIVATE_CANARY' } }), null);
  assert.equal(normalize(null), null);
});

test('task start and completion share a stable turn ID', () => {
  const start = normalize({ type: 'event_msg', timestamp: TIME, payload: { type: 'task_started', turn_id: 'task-turn' } });
  const end = normalize({ type: 'event_msg', timestamp: TIME, payload: { type: 'task_complete', turn_id: 'task-turn', last_agent_message: 'PRIVATE_CANARY' } });
  assert.equal(start.kind, 'task');
  assert.equal(start.status, 'started');
  assert.equal(end.status, 'completed');
  assert.equal(start.activityId, end.activityId);
  assertPrivate(start); assertPrivate(end);
  const interrupted = normalize({ type: 'event_msg', timestamp: TIME, payload: { type: 'task_interrupted', turn_id: 'task-turn', reason: 'PRIVATE_CANARY' } });
  assert.equal(interrupted.status, 'interrupted');
  assert.equal(interrupted.activityId, start.activityId);
  assert.equal(interrupted.summary, '任务已中断');
  assertPrivate(interrupted);
});

test('invalid timing is omitted and fallback IDs are deterministic metadata hashes', () => {
  const item = { type: 'CommandExecution', command: 'PRIVATE_CANARY', duration_ms: -5, status: 'completed' };
  const first = normalize(event(item, 'item_completed', { started_at_ms: 2000, completed_at_ms: 1000 }));
  assert.equal(Object.hasOwn(first, 'durationMs'), false);
  const repeat = normalize(event({ ...item, command: 'PRIVATE_CANARY changed' }, 'item_completed', { started_at_ms: 2000, completed_at_ms: 1000 }));
  assert.equal(first.activityId, repeat.activityId);
  const next = normalize({ ...event(item), timestamp: '2026-10-26T01:02:04.000Z' });
  assert.notEqual(first.activityId, next.activityId);
  assertPrivate(first);
});
