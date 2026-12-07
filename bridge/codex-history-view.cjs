'use strict';

const { createHash } = require('node:crypto');
const { EventEmitter } = require('node:events');
const { readHistoryEvents } = require('./history-pagination.cjs');
const { BridgeError } = require('./errors.cjs');

// A snapshot read from the desktop never acts as a console or supplies a
// project path to transfer/changes routes. Selection can replace it with a
// verified live reader once the original log and operation state are usable.
class CodexHistoryView extends EventEmitter {
  constructor(entry, history, protectedThread) {
    super();
    this.id = 'codex-' + entry.id;
    this.threadId = entry.id;
    this.label = entry.title;
    this.protected = protectedThread;
    this.history = history.events;
    const fingerprint = createHash('sha256');
    for (const event of this.history) fingerprint.update(JSON.stringify([event.id, event.role, event.text]));
    this.revision = fingerprint.update(JSON.stringify([history.truncated, history.noPublicText === true])).digest('hex').slice(0, 32);
    this.truncated = history.truncated;
    this.noPublicText = history.noPublicText === true;
    this.closed = false;
  }
  info() {
    return { id: this.id, threadId: this.threadId, conversationId: this.threadId, label: this.label,
      kind: 'real', provider: 'codex', source: 'codex-desktop-ipc', status: 'read-only', protected: this.protected,
      sourceStatus: 'ready', executionStatus: 'unknown', errorCode: null, historyOnly: true, historyRevision: this.revision, historyTruncated: this.truncated, historyNoText: this.noPublicText,
      capabilities: { read: !this.closed, write: false, steer: false, stop: false, answer: false, acknowledge: false,
        connect: false, renew: false, disconnect: false, screen: false },
      control: { kind: 'codex-desktop', mode: 'direct', state: 'unavailable', available: false, errorCode: 'CODEX_HISTORY_READ_ONLY' } };
  }
  readEvents(after = 0, paging) {
    return { ...this.info(), ...readHistoryEvents(this.history, after, paging), cursor: this.history.at(-1)?.seq || 0 };
  }
  pump() {}
  close() {
    if (this.closed) return;
    this.closed = true;
    this.emit('reset', { code: 'CODEX_HISTORY_SOURCE_CHANGED', threadId: this.threadId });
    this.emit('replaced');
    this.emit('close');
  }
  rejectControl() { throw new BridgeError('CODEX_HISTORY_READ_ONLY', '当前显示桌面提供的只读历史。', 403); }
  send() { this.rejectControl(); }
  stop() { this.rejectControl(); }
  acknowledge() { this.rejectControl(); }
  answer() { this.rejectControl(); }
}

module.exports = { CodexHistoryView };
