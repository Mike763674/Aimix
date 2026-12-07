'use strict';
const { accountProfileId, isClaudeProfileId, retiredForWorkspace } = require('./claude-profile.cjs');

const { EventEmitter } = require('node:events');
const crypto = require('node:crypto');
const { BridgeError } = require('./errors.cjs');
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const CODEX = new RegExp('^codex-(' + UUID + ')$');
const CURSOR = new RegExp('^(' + UUID + '):(0|[1-9][0-9]{0,15})$');
const ACCOUNT_NAMES = { codex: 'Codex', 'pal-cli-lab': 'Pal', 'claude-xx': 'XX 专线', 'claude-line02': '专线 02' };
// Alerts use fixed templates only: no path, account data or free text.
const ALERTS = {
  'certificate-renewal': { profiles: ['system'], title: () => 'AImix 证书即将到期' },
  'quota-reset': { profiles: Object.keys(ACCOUNT_NAMES), title: profile => ACCOUNT_NAMES[profile] + ' 额度已重置' }
};

function notificationSource(info, retirePal = false) {
  if (!info || info.kind !== 'real' || retiredForWorkspace(info.id, retirePal)) return null;
  if (isClaudeProfileId(info.id) && info.provider === 'claude') {
    return { profileId: accountProfileId(info.id), sourceId: info.id, name: ACCOUNT_NAMES[accountProfileId(info.id)] };
  }
  const matched = CODEX.exec(info.id || '');
  if (matched && info.source === 'codex-desktop-ipc' && info.threadId === matched[1]) {
    return { profileId: 'codex', sourceId: info.id, threadId: info.threadId, name: 'Codex' };
  }
  return null;
}

// Reuse the explicitly bound readers. No model calls, extra transcript polling,
// text previews, or account discovery are performed for notifications.
class ReplyNotifications extends EventEmitter {
  constructor({ getSessions, now = Date.now, limit = 512, heartbeatMs = 60000, retirePal = false }) {
    super();
    this.retirePal = retirePal;
    this.getSessions = getSessions; this.now = now; this.limit = limit; this.heartbeatMs = heartbeatMs;
    this.epoch = crypto.randomUUID(); this.sequence = 0; this.events = []; this.tracked = new Map();
    this.responses = new Set(); this.timer = null; this.closed = false;
    this.setMaxListeners(32);
  }
  cursor() { return this.epoch + ':' + this.sequence; }
  start() {
    this.refresh();
    this.timer = setInterval(() => this.refresh(), 2000); this.timer.unref();
  }
  refresh() {
    if (this.closed) return;
    const live = new Set(this.getSessions());
    for (const [session, tracking] of this.tracked) {
      if (!live.has(session) || session.closed) { this.tracked.delete(session); }
    }
    for (const session of live) {
      if (session.closed) continue;
      let info; try { info = session.info(); } catch { continue; }
      const source = notificationSource(info, this.retirePal); if (!source) continue;
      if (!this.tracked.has(session)) this.tracked.set(session, { source, notBefore: this.now(), seen: new Set() });
      try { this.observe(session, this.tracked.get(session), info); } catch { /* An unreadable source cannot generate a notification. */ }
    }
  }
  observe(session, tracking, info) {
    if (this.closed || session.closed) return;
    if (!info.capabilities?.read || info.errorCode || info.protected === true || !notificationSource(info, this.retirePal)) return;
    // These are local reader metadata getters, never async CLI probes. Ordinary
    // assistant messages, progress, tools and manual aborts cannot notify.
    const questions = session.reader?.questions?.() || [];
    for (const question of questions) {
      if (typeof question.requestId === 'string' && question.questions?.length) this.publish(tracking, 'question', question.requestId);
    }
    // A question that only the terminal holds (newer CLIs log it after the
    // answer) notifies once per wizard, not once per step of it.
    const screen = typeof session.screenQuestionRequests === 'function' ? session.screenQuestionRequests() : [];
    const waiting = info.control?.waiting;
    if (screen.length && Number.isSafeInteger(waiting?.since)) this.publish(tracking, 'question', 'screen-' + waiting.since);
    // An unrecognized prompt that needs the user's input still gets the same
    // notice after it has stayed for a moment; local dialogs never do.
    else if (!questions.length && waiting && waiting.question === false && waiting.reason === 'input needed' && Number.isSafeInteger(waiting.since) &&
        this.now() - waiting.since >= 8000) this.publish(tracking, 'question', 'waiting-' + waiting.since);
    const completed = session.reader?.completion?.();
    const timestamp = Date.parse(completed?.observedAt);
    if (!completed || completed.reason !== 'completed' || questions.length || screen.length || info.executionStatus !== 'idle' || !Number.isFinite(timestamp) ||
        timestamp < tracking.notBefore || timestamp > this.now() + 300000) return;
    this.publish(tracking, 'completed', completed.id);
  }
  publish(tracking, kind, sourceKey) {
    const key = kind + ':' + sourceKey;
    if (tracking.seen.has(key)) return;
    tracking.seen.add(key);
    if (tracking.seen.size > this.limit) tracking.seen.delete(tracking.seen.values().next().value);
    const { name, ...source } = tracking.source;
    const value = Object.freeze({ id: this.epoch + ':' + (++this.sequence), ...source, kind,
      title: name + (kind === 'completed' ? ' 任务已完成' : ' 需要你回答'), createdAt: this.now() });
    this.events.push(value); if (this.events.length > this.limit) this.events.shift();
    this.emit('reply', value);
  }
  alert(alertCode, profileId, { hours } = {}) {
    const spec = Object.hasOwn(ALERTS, alertCode) ? ALERTS[alertCode] : null;
    if (this.closed || !spec || !spec.profiles.includes(profileId) || retiredForWorkspace(profileId, this.retirePal)) return null;
    const value = Object.freeze({ id: this.epoch + ':' + (++this.sequence), profileId, sourceId: profileId, kind: 'alert', alertCode,
      ...(Number.isSafeInteger(hours) && hours >= 0 && hours <= 10000 ? { hours } : {}), title: spec.title(profileId), createdAt: this.now() });
    this.events.push(value); if (this.events.length > this.limit) this.events.shift();
    this.emit('reply', value);
    return value;
  }
  replay(after) {
    if (after === undefined || after === '') return { events: [], reset: false };
    if (typeof after !== 'string' || after.length > 160 || !CURSOR.test(after)) throw new BridgeError('INVALID_NOTIFICATION_CURSOR', '通知游标无效。', 400);
    const split = after.lastIndexOf(':'), epoch = after.slice(0, split), seq = Number(after.slice(split + 1));
    if (!Number.isSafeInteger(seq)) throw new BridgeError('INVALID_NOTIFICATION_CURSOR', '通知游标无效。', 400);
    const oldest = this.events.length ? Number(this.events[0].id.split(':')[1]) : this.sequence + 1;
    if (epoch !== this.epoch || seq > this.sequence || seq < oldest - 1) return { events: [], reset: true };
    return { events: this.events.filter(item => Number(item.id.split(':')[1]) > seq), reset: false };
  }
  open(request, response) {
    if (this.closed || response.closed || response.destroyed || request.destroyed) {
      if (!response.headersSent && !response.destroyed) response.writeHead(503).end();
      else response.destroy();
      return;
    }
    const replay = this.replay(request.headers['last-event-id']);
    response.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    this.responses.add(response);
    let cleaned = false;
    let heartbeat = null;
    const send = (name, value) => {
      if (cleaned || response.destroyed || response.writableEnded) return false;
      if (response.writableLength > 64 * 1024) { response.destroy(); return false; }
      response.write('id: ' + value.id + '\nevent: ' + name + '\ndata: ' + JSON.stringify(value) + '\n\n');
      return true;
    };
    const listener = event => send('reply', event);
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      clearInterval(heartbeat);
      this.off('reply', listener);
      this.responses.delete(response);
    };
    response.once('close', cleanup);
    this.on('reply', listener);
    try {
      for (const event of replay.events) { if (!send('reply', event)) break; }
      send('cursor', { id: this.cursor(), createdAt: this.now(), ...(replay.reset ? { reset: true } : {}) });
      if (!cleaned && !response.closed && !response.destroyed) {
        heartbeat = setInterval(() => {
          if (response.writableLength > 64 * 1024) { response.destroy(); return; }
          if (!response.destroyed && !response.writableEnded) response.write(': keepalive\n\n');
        }, this.heartbeatMs); heartbeat.unref();
      } else cleanup();
    } catch (error) {
      cleanup();
      throw error;
    }
  }
  close() {
    this.closed = true; clearInterval(this.timer);
    this.tracked.clear();
    for (const response of this.responses) response.end();
    this.responses.clear();
  }
}
module.exports = { ReplyNotifications, notificationSource };
