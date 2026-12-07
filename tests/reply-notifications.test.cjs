'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { ReplyNotifications } = require('../bridge/reply-notifications.cjs');
const ID = '11111111-1111-4111-8111-111111111111';
function fixture() {
  let clock = 1000000, completion = null, questions = [], status = 'idle';
  const session = { info: () => ({ id: 'codex-' + ID, threadId: ID, kind: 'real', source: 'codex-desktop-ipc', executionStatus: status, capabilities: { read: true } }),
    reader: { completion: () => completion, questions: () => questions } };
  const list = [session]; const hub = new ReplyNotifications({ getSessions: () => list, now: () => clock, limit: 3 });
  hub.refresh();
  return { hub, session, list, advance: () => { clock += 1000; }, questions: value => { questions = value; },
    finish(id, reason = 'completed') { completion = { id, reason, observedAt: new Date(clock).toISOString() }; hub.refresh(); }, status: value => { status = value; } };
}
test('notifications require explicit task completion; progress, busy states and aborts do not notify', () => {
  const env = fixture(); const out = []; env.hub.on('reply', item => out.push(item));
  env.advance(); env.status('busy'); env.hub.refresh(); assert.equal(out.length, 0);
  env.finish('aborted', 'aborted'); env.status('idle'); env.hub.refresh(); assert.equal(out.length, 0);
  env.advance(); env.status('busy'); env.finish('completed'); assert.equal(out.length, 0);
  env.status('idle'); env.hub.refresh(); env.hub.refresh(); assert.equal(out.length, 1);
  assert.equal(out[0].kind, 'completed'); assert.equal(out[0].title, 'Codex 任务已完成');
  assert.equal(out[0].threadId, ID); assert.equal('text' in out[0], false); env.hub.close();
});
test('pending questions notify once and block a stale completion until answered and idle', () => {
  const env = fixture(); const out = []; env.hub.on('reply', item => out.push(item));
  env.questions([{ requestId: 'ask-one', questions: [{ id: 'q1', question: 'Synthetic choice' }] }]);
  env.hub.refresh(); env.hub.refresh(); assert.equal(out.length, 1); assert.equal(out[0].kind, 'question');
  env.advance(); env.finish('finished'); assert.equal(out.length, 1);
  env.status('busy'); env.questions([]); env.hub.refresh(); assert.equal(out.length, 1);
  env.status('idle'); env.hub.refresh(); assert.equal(out.length, 2); env.hub.close();
});
test('first connection has a baseline, reconnect replays once by cursor, old epochs reset without old messages', () => {
  const env = fixture(); const baseline = env.hub.cursor(); env.advance(); env.finish('one');
  assert.deepEqual(env.hub.replay().events, []); assert.equal(env.hub.replay(baseline).events.length, 1);
  assert.equal(env.hub.replay(env.hub.cursor()).events.length, 0);
  assert.equal(env.hub.replay(ID + ':0').reset, true);
  assert.throws(() => env.hub.replay('bad\nid: injected'), { code: 'INVALID_NOTIFICATION_CURSOR' });
  for (let i = 0; i < 4; i++) { env.advance(); env.finish('more-' + i); }
  assert.equal(env.hub.events.length, 3); assert.equal(env.hub.replay(baseline).reset, true); env.hub.close();
});
test('historical completion, experimental profiles and identity failures do not produce notifications', () => {
  const env = fixture(); const out = []; env.hub.on('reply', item => out.push(item));
  env.session.reader.completion = () => ({ id: 'old', reason: 'completed', observedAt: new Date(100).toISOString() });
  env.hub.refresh(); assert.equal(out.length, 0);
  env.session.info = () => ({ id: 'lab-claude', kind: 'fixture', provider: 'claude', capabilities: { read: true } });
  env.advance(); env.finish('fixture'); assert.equal(out.length, 0);
  env.list.length = 0; env.hub.refresh(); assert.equal(env.hub.tracked.size, 0); env.hub.close();
});
