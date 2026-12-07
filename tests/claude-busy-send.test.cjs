'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { createClaudeQueueTracker, queueReceipt, observeBusySend, validateBusyText, performBusySend } = require('../bridge/claude-busy-send.cjs');
const SESSION = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const hash = value => crypto.createHash('sha256').update(value).digest('hex');

function harness() {
  let clock = 1000, failed = false, sequence = 0;
  const tracker = createClaudeQueueTracker({ sessionId: SESSION });
  const calls = [], records = new Map(), persisted = [];
  const session = {
    binding: { sessionId: SESSION }, executionStatus: 'busy', unknown: false, controlFault: null, pending: null,
    reader: { queueEvidence: () => tracker.snapshot() }, now: () => clock,
    lock: async run => run(), requireToken() {}, requireHealthy() {}, flushPersistence: async () => {},
    persist: async () => { persisted.push(session.pending ? structuredClone(session.pending) : null); },
    descriptor: (action, text, requestId) => ({ action, textHash: hash(text), requestId }),
    existing: async request => { const old = records.get(request.requestId); if (old && old.textHash !== request.textHash) throw new Error('conflict'); return old; },
    prepareBusySend: async () => { calls.push({ operation: 'prepare' }); },
    reserve: async request => { const record = { ...request, state: 'reserved', since: clock, baselineSeq: sequence }; records.set(record.requestId, record); return record; },
    beforeInput: async record => { assert.equal(persisted.at(-1).busySend, true); assert.equal(persisted.at(-1).baselineQueueSeq, record.baselineQueueSeq); },
    request: (operation, fields) => ({ operation, ...fields }),
    native: async request => { calls.push(request); if (failed) throw Object.assign(new Error('lost native result'), { code: 'NATIVE_TIMEOUT', uncertain: true }); return { ok: true, code: 'INPUT_QUEUED', submitted: true, acknowledged: false, eventsWritten: (request.text.length + 1) * 2 }; },
    checkNative(result, code) { assert.equal(result.code, code); },
    actionView: record => ({ action: record.action, requestId: record.requestId, state: record.state, code: record.code }),
    responseFor: (record, deduplicated = false) => { if (record.state === 'unknown') throw Object.assign(new Error('unknown'), { uncertain: true }); return { requestId: record.requestId, code: record.code, acknowledged: record.state === 'confirmed', deduplicated }; },
    state() {}, questionRequests: () => [],
    confirm(code) { assert.equal(session.pending.state, 'queued'); session.pending.state = 'confirmed'; session.pending.code = code; session.lastAction = session.actionView(session.pending); session.pending = null; },
    markUnknown(record, code) { record.state = 'unknown'; record.code = code; session.pending = record; session.unknown = true; }
  };
  return { session, calls, records, persisted, fail: () => { failed = true; }, time: value => { clock = value; },
    enqueue: (text, options = {}) => tracker.observe({ type: 'queue-operation', operation: 'enqueue', sessionId: SESSION, timestamp: new Date(clock).toISOString(), content: text, ...options }), tracker };
}

test('queue metadata is scoped to the exact session and keeps hashes only', () => {
  const tracker = createClaudeQueueTracker({ sessionId: SESSION, limit: 2 });
  tracker.observe({ type: 'queue-operation', operation: 'enqueue', sessionId: OTHER, timestamp: new Date(1000).toISOString(), content: 'private-foreign' });
  assert.equal(tracker.snapshot().sequence, 0);
  for (let i = 1; i <= 3; i++) tracker.observe({ type: 'queue-operation', operation: 'enqueue', sessionId: SESSION, timestamp: new Date(i * 1000).toISOString(), content: 'private-' + i });
  const snapshot = tracker.snapshot(); assert.equal(snapshot.sequence, 3); assert.equal(snapshot.entries.length, 2);
  assert.equal(snapshot.entries[1].textHash, hash('private-3')); assert.equal(JSON.stringify(snapshot).includes('private-'), false);
  tracker.observe({ type: 'queue-operation', operation: 'dequeue', sessionId: SESSION }); assert.equal(tracker.snapshot().sequence, 4);
});

test('busy send queues ordinary Enter once and requires fresh original CLI queue evidence to confirm', async () => {
  const env = harness(); env.enqueue('fresh correction'); env.time(2000);
  const result = await performBusySend(env.session, 'fresh correction', 'busy-send-one');
  assert.equal(result.acknowledged, false); assert.equal(env.session.pending.baselineQueueSeq, 1);
  assert.equal(env.calls.filter(call => call.operation === 'send').length, 1);
  assert.equal(env.calls.find(call => call.operation === 'send').allowBusyInput, true);
  assert.equal(env.calls.find(call => call.operation === 'send').submit, true);
  assert.equal(env.calls.some(call => ['stop', 'cancel', 'send-now'].includes(call.operation)), false);
  assert.equal(observeBusySend(env.session), true); assert.equal(env.session.pending.state, 'queued');
  env.time(3000); env.enqueue('fresh correction'); observeBusySend(env.session);
  assert.equal(env.session.pending, null); assert.equal(env.session.lastAction.code, 'CLI_QUEUE_CONFIRMED');
  const duplicate = await performBusySend(env.session, 'fresh correction', 'busy-send-one');
  assert.equal(duplicate.deduplicated, true); assert.equal(env.calls.filter(call => call.operation === 'send').length, 1);
});

test('long-running native queues do not turn unknown after the old 30-second deadline', async () => {
  const env = harness(); await performBusySend(env.session, 'continue this task', 'long-task');
  env.time(600000); observeBusySend(env.session); assert.equal(env.session.pending.state, 'queued'); assert.equal(env.session.unknown, false);
  env.session.executionStatus = 'idle'; observeBusySend(env.session); assert.equal(env.session.pending.state, 'queued');
  env.time(630001); observeBusySend(env.session); assert.equal(env.session.pending.code, 'CLI_QUEUE_CONFIRMATION_TIMEOUT'); assert.equal(env.session.unknown, true);
});

test('fresh matching queue proof recovers a persisted unknown without retyping while mismatches cannot', async () => {
  const env = harness(); await performBusySend(env.session, 'specific correction', 'restart-task');
  env.session.pending.state = 'unknown'; env.session.pending.code = 'CONTROL_RESTARTED'; env.session.unknown = true;
  env.time(2000); env.enqueue('other correction'); observeBusySend(env.session); assert.equal(env.session.unknown, true);
  env.enqueue('specific correction', { sessionId: OTHER }); observeBusySend(env.session); assert.equal(env.session.unknown, true);
  env.enqueue('specific correction'); assert.ok(queueReceipt(env.session, env.session.pending)); observeBusySend(env.session);
  assert.equal(env.session.unknown, false); assert.equal(env.session.pending, null); assert.equal(env.calls.filter(call => call.operation === 'send').length, 1);
});

test('waiting questions, panels, malformed text and unknown input do not cause another injection', async () => {
  for (const patch of [{ executionStatus: 'waiting' }, { panel: { command: 'usage' } }, { questionRequests: () => [{ requestId: 'question' }] }]) {
    const env = harness(); Object.assign(env.session, patch);
    await assert.rejects(performBusySend(env.session, 'ordinary', 'blocked'), { code: 'CLAUDE_INPUT_UNAVAILABLE' }); assert.equal(env.calls.length, 0);
  }
  for (const text of ['/compact', '! dangerous', 'line\nbreak', '\ud800', '', 'x'.repeat(4001)]) assert.throws(() => validateBusyText(text));
  const env = harness(); env.fail(); await assert.rejects(performBusySend(env.session, 'valid', 'lost-native'), { uncertain: true });
  assert.equal(env.session.pending.state, 'unknown'); await assert.rejects(performBusySend(env.session, 'valid', 'lost-native'));
  assert.equal(env.calls.filter(call => call.operation === 'send').length, 1);
});

test('busy frame stability ignores streaming output but never hides editor, size or cursor-row changes', () => {
  const script = String.raw`
import importlib.util,sys
spec=importlib.util.spec_from_file_location('busy',sys.argv[1]);m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
def frame(top='working output',text='❯ 建议提示',y=2):
 return {'text':top+'\n'+'─'*40+'\n'+text+'\n'+'─'*40+'\nfooter','columns':40,'rows':5,'clipped':False,'cursor':{'x':2,'y':y}}
before=frame(); assert m.same_editor(before,frame('new tool progress'))
assert m.same_editor(before,dict(frame(),cursor={'x':10,'y':2})), 'Ctrl+E x must be inspected independently'
assert not m.same_editor(before,frame(text='❯ actual concurrent draft'))
assert not m.same_editor(before,dict(frame(),clipped=True))
assert not m.same_editor(before,dict(frame(),columns=30))
assert not m.same_editor(before,dict(frame(),cursor={'x':2,'y':0}))
assert not m.same_editor(before,dict(frame(),text='question menu'))
shifted={'text':'another row\n'+before['text'],'columns':40,'rows':5,'clipped':False,'cursor':{'x':2,'y':3}}
assert m.same_editor(before,shifted), 'frame may move with outside transcript output'
print('8 busy frame cases passed')
`;
  const result = spawnSync('python', ['-I', '-B', '-c', script, path.join(__dirname, '../bridge/native/claude_busy_input.py')], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
  assert.equal(result.status, 0, result.stderr); assert.match(result.stdout, /8 busy frame cases passed/);
});
