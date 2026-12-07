'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createActivityState } = require('../bridge/activity-state.cjs');

test('tool completion preserves file metadata and never marks a subagent finished', () => {
  const state = createActivityState('source');
  state.merge({ activityId: 'agent-1', kind: 'subagent', title: '启动子代理', status: 'started', summary: '子代理已启动', details: { agents: [{ id: '/root/example', status: 'started' }] } });
  const returned = state.merge({ activityId: 'agent-1', kind: 'tool', title: '工具调用结束', status: 'completed', summary: '调用已结束', details: {} });
  assert.equal(returned.kind, 'subagent');
  assert.equal(returned.status, 'started');
  assert.equal(returned.details.agents[0].status, 'started');
  state.merge({ activityId: 'file-1', kind: 'file-change', title: '文件修改', status: 'started', summary: '请求修改文件', details: { files: [{ path: 'demo.txt', operation: 'update' }] } });
  const completed = state.merge({ activityId: 'file-1', kind: 'tool', title: '工具调用结束', status: 'completed', summary: '调用已结束', details: {}, durationMs: 1200 });
  assert.equal(completed.kind, 'file-change');
  assert.equal(completed.status, 'completed');
  assert.equal(completed.details.files[0].path, 'demo.txt');
  assert.equal(completed.durationMs, 1200);
});
test('thinking state cannot expose free-form details or reasoning text', () => {
  const state = createActivityState('source');
  const value = state.merge({ activityId: 'thinking', kind: 'thinking', title: 'DO_NOT_EXPOSE', status: 'completed', summary: 'DO_NOT_EXPOSE', details: { raw: 'DO_NOT_EXPOSE' }, durationMs: 300 });
  assert.equal(value.summary, '思考完成');
  assert.equal(JSON.stringify(value).includes('DO_NOT_EXPOSE'), false);
  assert.equal(value.durationMs, 300);
});
test('canonical agent metadata replaces a provisional task-name descriptor within one call', () => {
  const state = createActivityState('source');
  state.merge({ activityId: 'spawn', kind: 'subagent', title: '启动子代理', status: 'started', summary: '已请求启动', details: { tool: 'collaboration.spawn_agent', agents: [{ id: 'review', name: 'review', status: 'pending' }] } });
  const value = state.merge({ activityId: 'spawn', kind: 'subagent', title: '子代理活动', status: 'started', summary: '子代理已启动', details: { agents: [{ id: 'agent-uuid', name: '/root/review', status: 'started' }] } });
  assert.equal(value.title, '启动子代理');
  assert.deepEqual(value.details.agents, [{ id: 'agent-uuid', name: '/root/review', status: 'started' }]);
});
test('a short follow-up target is replaced by canonical agent identity, not displayed twice', () => {
  const state = createActivityState('source');
  state.merge({ activityId: 'follow', kind: 'subagent', title: '追加子代理任务', status: 'started', summary: '已请求追加', details: { tool: 'collaboration.followup_task', agents: [{ id: 'review', status: 'interacted' }] } });
  const value = state.merge({ activityId: 'follow', kind: 'subagent', title: '子代理活动', status: 'completed', summary: '子代理有新交互', details: { agents: [{ id: 'uuid', name: '/root/review', status: 'interacted' }] } });
  assert.deepEqual(value.details.agents, [{ id: 'uuid', name: '/root/review', status: 'interacted' }]);
});
