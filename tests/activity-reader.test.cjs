'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { createTranscriptReader } = require('../bridge/transcripts.cjs');
const parent = path.resolve(__dirname, '..', '.aimix-lab');
const stamp = '2026-10-26T00:00:00.000Z';
const line = (value) => JSON.stringify(value) + '\n';
const response = (payload) => ({ type: 'response_item', timestamp: stamp, payload });
const canonical = (item) => ({ type: 'event_msg', timestamp: stamp, payload: { type: 'item_completed', item, started_at_ms: 100, completed_at_ms: 1200 } });

test('mixed transcript preserves messages, merges public activity, hides outer batches and all reasoning payloads', async () => {
  await fs.mkdir(parent, { recursive: true });
  const directory = await fs.mkdtemp(path.join(parent, 'activities-'));
  const file = path.join(directory, 'synthetic.jsonl');
  const records = [
    response({ type: 'function_call', name: 'functions.exec', call_id: 'outer', arguments: 'PRIVATE_CANARY' }),
    response({ type: 'function_call_output', call_id: 'outer', output: 'PRIVATE_CANARY' }),
    canonical({ type: 'FileChange', id: 'inner-file', status: 'completed', changes: { 'demo.js': { type: 'add', content: 'PRIVATE_CANARY' } } }),
    response({ type: 'function_call', name: 'collaboration.spawn_agent', call_id: 'agent-call', arguments: '{"task_name":"review","message":"PRIVATE_CANARY"}' }),
    canonical({ type: 'SubAgentActivity', id: 'agent-call', kind: 'started', agent_path: '/root/review', agent_thread_id: 'agent-1' }),
    response({ type: 'function_call_output', call_id: 'agent-call', output: '{"ok":true}' }),
    canonical({ type: 'Reasoning', id: 'thinking', summary: 'PRIVATE_CANARY', encrypted_content: 'PRIVATE_CANARY' }),
    response({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '可读的回复' }] })
  ];
  await fs.writeFile(file, records.map(line).join(''));
  const reader = createTranscriptReader({ root: directory, file, provider: 'codex', sourceId: 'codex-local' });
  try {
    const before = await fs.readFile(file);
    const result = await reader.readNew();
    assert.equal(JSON.stringify(result.events).includes('PRIVATE_CANARY'), false);
    assert.equal(result.events.filter(e => e.type === 'message').length, 1);
    assert.equal(result.events.filter(e => e.activity?.kind === 'file-change').length, 1);
    assert.deepEqual(result.events.find(e => e.activity?.kind === 'file-change').activity.details.files, [{ path: 'demo.js', operation: 'add' }]);
    const agents = result.events.filter(e => e.activity?.kind === 'subagent');
    assert.ok(agents.length >= 1);
    assert.equal(new Set(agents.map(e => e.activity.id)).size, 1);
    assert.equal(agents.at(-1).activity.status, 'started');
    assert.deepEqual(result.events.map(e => e.seq), result.events.map((_, i) => i + 1));
    assert.equal((await reader.readNew()).events.length, 0);
    assert.deepEqual(await fs.readFile(file), before);
  } finally {
    await reader.close();
    const resolved = await fs.realpath(directory);
    assert.ok(resolved.startsWith((await fs.realpath(parent)) + path.sep) && path.basename(resolved).startsWith('activities-'));
    await fs.rm(resolved, { recursive: true, force: true });
  }
});
