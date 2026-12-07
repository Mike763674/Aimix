'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createClaudeActivityNormalizer, normalizeClaudeActivities } = require('../bridge/claude-activities.cjs');
const TIME = '2026-10-26T10:00:00.000Z';
const message = (role, content, extra = {}) => ({ type: role, timestamp: TIME, uuid: 'record-1', message: { role, id: 'message-1', content }, ...extra });
const use = (id, name, input = {}) => ({ type: 'tool_use', id, name, input });
const result = (id, is_error = false) => ({ type: 'tool_result', tool_use_id: id, is_error, content: 'PUBLIC_TOOL_OUTPUT' });
const safe = values => assert.ok(!JSON.stringify(values).includes('PRIVATE_CANARY'));

test('one record yields public tool details while excluding hidden reasoning and arbitrary input fields', () => {
  const activities = normalizeClaudeActivities(message('assistant', [
    { type: 'text', text: 'public message remains the reader responsibility' },
    { type: 'thinking', thinking: 'PRIVATE_CANARY_THINKING', signature: 'PRIVATE_CANARY_SIGNATURE' },
    use('bash-1', 'Bash', { command: 'echo PUBLIC_COMMAND', description: '检查类型' }),
    use('edit-1', 'Edit', { file_path: 'src/app.js', old_string: 'PRIVATE_CANARY_OLD', new_string: 'PRIVATE_CANARY_NEW' })
  ]));
  assert.deepEqual(activities.map(value => [value.kind, value.status]), [['thinking', 'completed'], ['tool', 'started'], ['file-change', 'started']]);
  assert.equal(activities[1].title, '执行命令');
  assert.equal(activities[1].details.command, 'echo PUBLIC_COMMAND');
  assert.equal(activities[1].details.description, '检查类型');
  assert.deepEqual(activities[2].details.files, [{ path: 'src/app.js', operation: 'update' }]);
  assert.equal(activities[2].details.publicSource, 'claude-cli');
  safe(activities);
});

test('tool_use ID joins public text results and uses only is_error for failure', () => {
  const parser = createClaudeActivityNormalizer();
  const start = parser.normalize(message('assistant', [use('edit-1', 'Edit', { file_path: 'src/app.js', new_string: 'PRIVATE_CANARY' })]))[0];
  const finish = parser.normalize(message('user', [result('edit-1', true)], { timestamp: '2026-10-26T10:00:01.250Z' }))[0];
  assert.equal(finish.activityId, start.activityId);
  assert.equal(finish.kind, 'file-change');
  assert.equal(finish.status, 'failed');
  assert.equal(finish.durationMs, 1250);
  assert.deepEqual(finish.details.files, start.details.files);
  safe([start, finish]);
});

test('unknown result IDs stay generic even if the result claims a filename or tool name', () => {
  const resultOnly = normalizeClaudeActivities(message('user', [{ ...result('unseen'), name: 'Edit', input: { file_path: 'PRIVATE_CANARY_PATH' },
    content: [{ type: 'text', text: 'PUBLIC_RESULT' }] }]))[0];
  assert.equal(resultOnly.kind, 'tool');
  assert.equal(resultOnly.status, 'completed');
  assert.deepEqual(resultOnly.details, { publicSource: 'claude-cli', output: 'PUBLIC_RESULT', outputTruncated: false });
  safe(resultOnly);
});

test('Write remains write rather than falsely claiming creation; explicit editor create is add', () => {
  const values = normalizeClaudeActivities(message('assistant', [
    use('write', 'Write', { file_path: 'src/maybe-existing.js', content: 'PRIVATE_CANARY_CONTENT' }),
    use('create', 'str_replace_based_edit_tool', { command: 'create', path: 'src/new.js', file_text: 'PUBLIC_RESULT' }),
    use('multi', 'MultiEdit', { file_path: 'src/multi.js', edits: [{ old_string: 'PRIVATE_CANARY', new_string: 'PRIVATE_CANARY' }] }),
    use('notebook', 'NotebookEdit', { notebook_path: 'data/example.ipynb', new_source: 'PRIVATE_CANARY' })
  ]));
  assert.deepEqual(values.map(value => value.details.files[0].operation), ['write', 'add', 'update', 'update']);
  safe(values);
});

test('unknown tools and shell commands never imply file changes from arbitrary inputs', () => {
  const values = normalizeClaudeActivities(message('assistant', [
    use('bash', 'Bash', { command: 'rm temporary.txt', file_path: 'PRIVATE_CANARY' }),
    use('custom', 'mcp__example__Write', { file_path: 'PRIVATE_CANARY', content: 'PRIVATE_CANARY' }),
    use('read', 'Read', { file_path: 'src/public.txt' })
  ]));
  assert.ok(values.every(value => value.kind === 'tool' && !value.details.files));
  safe(values);
});

test('subagent calls expose descriptions and public output but not private prompts; background return is not task completion', () => {
  const parser = createClaudeActivityNormalizer();
  const values = parser.normalize(message('assistant', [
    use('foreground', 'Agent', { prompt: 'PRIVATE_CANARY', description: '核对测试', name: 'PRIVATE_CANARY' }),
    use('background', 'Task', { prompt: 'PRIVATE_CANARY', run_in_background: true })
  ]));
  assert.ok(values.every(value => value.kind === 'subagent' && value.status === 'started'));
  const finished = parser.normalize(message('user', [result('foreground'), result('background')]));
  assert.equal(finished[0].status, 'completed');
  assert.equal(finished[0].summary, '结果：PUBLIC_TOOL_OUTPUT');
  assert.equal(values[0].details.description, '核对测试');
  assert.equal(finished[0].details.output, 'PUBLIC_TOOL_OUTPUT');
  assert.equal(finished[1].status, 'started');
  assert.match(finished[1].summary, /完成状态未提供/);
  safe([...values, ...finished]);
});

test('progress, sidechain, meta and wrong-role blocks cannot manufacture completion', () => {
  const parser = createClaudeActivityNormalizer();
  parser.normalize(message('assistant', [use('pending', 'Bash', { command: 'echo public-progress' })]));
  const skipped = [
    { type: 'progress', data: { type: 'agent_progress', message: message('user', [result('pending')]), text: 'PRIVATE_CANARY' } },
    message('user', [result('pending')], { isSidechain: true }),
    message('user', [result('pending')], { isMeta: true }),
    message('assistant', [result('pending')]),
    message('user', [use('other', 'Bash', { command: 'PRIVATE_CANARY' })])
  ];
  for (const record of skipped) assert.deepEqual(parser.normalize(record), []);
  const realResult = parser.normalize(message('user', [result('pending')]));
  assert.equal(realResult[0].status, 'completed');
  safe(realResult);
});

test('duplicate starts, results and reasoning snapshots never repeat or regress', () => {
  const parser = createClaudeActivityNormalizer();
  const started = message('assistant', [{ type: 'thinking', thinking: 'PRIVATE_CANARY', signature: 'PRIVATE_CANARY' }, use('one', 'Bash')]);
  assert.equal(parser.normalize(started).length, 2);
  assert.deepEqual(parser.normalize(started), []);
  assert.equal(parser.normalize(message('user', [result('one')])).length, 1);
  assert.deepEqual(parser.normalize(started), []);
  assert.deepEqual(parser.normalize(message('user', [result('one', true)])), []);
  parser.clear();
  assert.equal(parser.normalize(started).length, 2);
});

test('redacted thinking emits only a completed marker; missing tool IDs and malformed blocks are skipped', () => {
  const values = normalizeClaudeActivities(message('assistant', [
    { type: 'redacted_thinking', data: 'PRIVATE_CANARY_ENCRYPTED', signature: 'PRIVATE_CANARY' },
    { type: 'tool_use', name: 'Bash', input: { command: 'PRIVATE_CANARY' } }, null
  ]));
  assert.equal(values.length, 1);
  assert.deepEqual([values[0].kind, values[0].status, values[0].summary], ['thinking', 'completed', '思考完成']);
  assert.deepEqual(values[0].details, {});
  safe(values);
  assert.deepEqual(normalizeClaudeActivities(message('user', [{ type: 'tool_result', content: 'PRIVATE_CANARY' }])), []);
});
