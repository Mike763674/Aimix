'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { publicConversationId } = require('../bridge/conversation-identity.cjs');
const { ReadOnlySession } = require('../bridge/read-only-session.cjs');
const { PalReadOnlySession } = require('../bridge/pal-read-only-session.cjs');
const { PalControlSession } = require('../bridge/pal-control-session.cjs');
const { ClaudeDirectControlSession } = require('../bridge/claude-direct-control-session.cjs');
const { ClaudePendingSession } = require('../bridge/claude-pending-session.cjs');
const { CodexDesktopSession } = require('../bridge/codex-desktop-manager.cjs');
const first = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
const next = 'bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb';

test('public conversation identifiers accept only exact UUID strings and normalize case', () => {
  assert.equal(publicConversationId(first.toUpperCase()), first);
  for (const input of [null, undefined, 123, '', 'x'.repeat(36), '-'.repeat(36), ' '+first, first+' ', first+'.jsonl', 'C:/account/'+first, { toString() { throw Error('must not coerce'); } }]) assert.equal(publicConversationId(input), null);
});

test('Claude read/control/pending info inherits only the currently bound session UUID', () => {
  for (const Type of [PalReadOnlySession, PalControlSession, ClaudeDirectControlSession, ClaudePendingSession]) {
    const session = Object.assign(Object.create(Type.prototype), {
      id: 'pal-cli-lab', label: 'Synthetic account', provider: 'claude', initialized: true,
      status: 'read-only', executionStatus: 'idle', closed: false, errorCode: null,
      binding: { sessionId: first.toUpperCase(), phase: 'awaiting-transcript',
        configDir: 'PRIVATE_ACCOUNT_DIRECTORY', sessionFile: 'PRIVATE_TRANSCRIPT_PATH', pid: 987654321,
        createdAt: 'PRIVATE_PROCESS_TIME', credential: 'PRIVATE_CREDENTIAL' }
    });
    const info = session.info();
    assert.equal(info.conversationId, first, Type.name);
    assert.equal(info.id, 'pal-cli-lab');
    for (const secret of ['PRIVATE_ACCOUNT_DIRECTORY','PRIVATE_TRANSCRIPT_PATH','987654321','PRIVATE_PROCESS_TIME','PRIVATE_CREDENTIAL']) assert.ok(!JSON.stringify(info).includes(secret));
    session.binding = { ...session.binding, sessionId: next };
    assert.equal(session.info().conversationId, next, 'a reopened CLI must identify its different conversation');
    session.binding = { ...session.binding, sessionId: 'PRIVATE_TRANSCRIPT_PATH' };
    assert.equal(session.info().conversationId, null);
    session.binding = null;
    assert.equal(session.info().conversationId, null);
  }
});

test('explicit readonly Codex and desktop Codex use the same opaque public conversation identity', () => {
  const readOnly = Object.assign(Object.create(ReadOnlySession.prototype), {
    id: 'codex-local', label: 'Synthetic readonly', provider: 'codex', status: 'read-only', errorCode: null,
    source: { expectedSessionId: first, root: 'PRIVATE_ROOT', file: 'PRIVATE_FILE', expectedWorkspace: 'PRIVATE_WORKSPACE' }
  });
  const desktop = Object.assign(Object.create(CodexDesktopSession.prototype), {
    id: 'codex-'+first, threadId: first, entry: { title: 'Synthetic desktop', cwd: 'PRIVATE_WORKSPACE' },
    manager: { available: true, supportsSend: true }, reader: {}, caughtUp: true,
    executionStatus: 'idle', execution: { turnId: null }, closed: false, errorCode: null
  });
  assert.equal(readOnly.info().conversationId, first);
  assert.equal(desktop.info().conversationId, first);
  assert.equal(desktop.info().threadId, first, 'the existing public threadId is preserved');
  for (const info of [readOnly.info(), desktop.info()]) {
    for (const secret of ['PRIVATE_ROOT','PRIVATE_FILE','PRIVATE_WORKSPACE']) assert.ok(!JSON.stringify(info).includes(secret));
  }
  readOnly.source = { expectedSessionId: 'not-a-uuid' }; desktop.threadId = 'not-a-uuid';
  assert.equal(readOnly.info().conversationId, null);
  assert.equal(desktop.info().conversationId, null);
});
