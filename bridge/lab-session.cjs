'use strict';

const { EventEmitter } = require('node:events');
const { spawn } = require('node:child_process');
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { createTranscriptReader } = require('./transcripts.cjs');
const { BridgeError } = require('./errors.cjs');
const { readHistoryEvents, appendHistory, resetHistory } = require('./history-pagination.cjs');

class LabSession extends EventEmitter {
  constructor({ id, label, provider, directory }) {
    super();
    this.id = id; this.label = label; this.provider = provider; this.directory = directory;
    this.file = path.join(directory, id + '.jsonl');
    this.status = 'offline'; this.child = null; resetHistory(this); this.cursor = 0;
    this.accepted = new Map(); this.pumping = Promise.resolve(); this.reader = null; this.poll = null;
    this.connecting = null; this.closed = false; this.busyRequest = null;
  }
  info() { return { id: this.id, label: this.label, provider: this.provider, kind: 'fixture', status: this.status }; }
  state(status) { this.status = status; this.emit('state', { status }); }
  readEvents(after = 0, paging) { return { ...readHistoryEvents(this.history, after, paging, this.historyDropped), status: this.status, cursor: this.cursor }; }
  pump() {
    this.pumping = this.pumping.then(async () => {
      if (!this.reader) return;
      const { events, reset, warnings } = await this.reader.readNew();
      if (reset) { resetHistory(this); this.emit('reset', { reason: 'source-reset' }); }
      for (const event of events) { this.cursor = event.seq; appendHistory(this, event); this.emit('transcript', event); }
      if (warnings.length) this.emit('warning', { code: 'TRANSCRIPT_WARNING', count: warnings.length });
    }).catch((error) => {
      if (!this.closed) { this.state('error'); this.emit('warning', { code: error.code || 'TRANSCRIPT_READ_FAILED' }); }
    });
    return this.pumping;
  }
  async connect() {
    if (this.closed) throw new BridgeError('SESSION_CLOSED', '测试会话已关闭。', 409);
    if (this.connecting) return this.connecting;
    if (this.child && this.child.exitCode === null && !this.child.killed) return this.info();
    this.connecting = this._connect().finally(() => { this.connecting = null; });
    return this.connecting;
  }
  async _connect() {
    await fs.mkdir(this.directory, { recursive: true });
    const handle = await fs.open(this.file, 'a', 0o600); await handle.close();
    if (!this.reader) this.reader = createTranscriptReader({ root: this.directory, file: this.file, provider: this.provider, sourceId: this.id });
    await this.pump();
    const nonce = crypto.randomUUID();
    const child = spawn(process.execPath, [path.join(__dirname, 'fixture-worker.cjs'), this.file, this.provider, nonce], {
      windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'pipe'],
      env: { SystemRoot: process.env.SystemRoot || '', WINDIR: process.env.WINDIR || '', TEMP: process.env.TEMP || '', TMP: process.env.TMP || '' }
    });
    this.child = child;
    this.state('connecting');
    const pipeFailed = () => {
      if (this.child !== child) return;
      this.markUncertain();
      this.state('offline');
    };
    // A write callback alone does not consume a Writable's error event.
    child.stdin.on('error', pipeFailed);
    let buffer = '';
    const ready = new Promise((resolve, reject) => {
      const timeout = setTimeout(() => { reject(new BridgeError('WORKER_TIMEOUT', '测试进程启动超时。', 503)); child.kill(); }, 5000);
      child.once('error', () => { clearTimeout(timeout); reject(new BridgeError('WORKER_FAILED', '测试进程无法启动。', 503)); });
      child.once('exit', () => {
        clearTimeout(timeout);
        if (this.child === child) { this.markUncertain(); this.child = null; this.state('offline'); }
        reject(new BridgeError('WORKER_EXITED', '测试进程已退出。', 409));
      });
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        buffer += chunk;
        if (buffer.length > 65536) { child.kill(); return; }
        let newline;
        while ((newline = buffer.indexOf('\n')) !== -1) {
          const line = buffer.slice(0, newline); buffer = buffer.slice(newline + 1);
          let message; try { message = JSON.parse(line); } catch { continue; }
          if (message.nonce !== nonce || this.child !== child) continue;
          if (message.event === 'ready') { clearTimeout(timeout); this.state('ready'); resolve(this.info()); }
          if (message.event === 'changed') void this.pump();
          if (message.event === 'state') {
            if (message.status !== 'running') this.busyRequest = null;
            if (message.requestId && this.accepted.has(message.requestId)) this.accepted.get(message.requestId).status = message.status;
            this.state(message.status);
          }
          if (message.event === 'error') { this.busyRequest = null; this.state('error'); this.emit('warning', { code: message.code }); }
        }
      });
      // Do not log arbitrary child stderr; it may contain submitted text.
      child.stderr.on('data', () => {});
    });
    if (!this.poll) { this.poll = setInterval(() => { void this.pump(); }, 250); this.poll.unref(); }
    return ready;
  }
  assertConnected() {
    if (!this.child || this.child.exitCode !== null || this.child.killed || !this.child.stdin.writable) {
      throw new BridgeError('PROCESS_GONE', '测试进程未连接，拒绝发送。', 409);
    }
  }
  markUncertain() {
    if (this.busyRequest) {
      const entry = this.accepted.get(this.busyRequest);
      if (entry && entry.status === 'running') entry.status = 'unknown';
    }
    this.busyRequest = null;
  }
  send(text, requestId) {
    const digest = crypto.createHash('sha256').update(text).digest('hex');
    const previous = this.accepted.get(requestId);
    if (previous) {
      if (previous.digest !== digest) throw new BridgeError('REQUEST_ID_CONFLICT', '相同请求编号不能对应不同内容。', 409);
      if (previous.status === 'unknown') throw new BridgeError('REQUEST_OUTCOME_UNKNOWN', '原测试进程已退出，该请求结果无法确认；不会重新发送。', 409);
      return { requestId, status: previous.status, duplicate: true };
    }
    this.assertConnected();
    if (this.busyRequest) throw new BridgeError('SESSION_BUSY', '当前测试还未结束，请先停止或等待。', 409);
    if (this.accepted.size >= 1000) throw new BridgeError('REQUEST_LIMIT', '本次实验请求已达上限，请重启本地服务。', 429);
    this.busyRequest = requestId;
    this.accepted.set(requestId, { digest, status: 'running' });
    this.state('running');
    // Single owned pipe, never a shell or a PID supplied by the HTTP caller.
    const child = this.child;
    child.stdin.write(JSON.stringify({ op: 'send', text, requestId }) + '\n', (error) => {
      if (error && this.child === child) { this.markUncertain(); this.accepted.get(requestId).status = 'unknown'; this.state('offline'); }
    });
    return { requestId, status: 'running', duplicate: false };
  }
  stop() {
    this.assertConnected();
    const child = this.child;
    child.stdin.write(JSON.stringify({ op: 'stop' }) + '\n', (error) => {
      if (error && this.child === child) { this.markUncertain(); this.state('offline'); }
    });
    return { status: this.busyRequest ? 'stopping' : this.status };
  }
  async disconnect() {
    if (this.connecting) await this.connecting.catch(() => {});
    const child = this.child;
    if (child && child.exitCode === null) {
      await new Promise((resolve) => {
        const timeout = setTimeout(() => { child.kill(); }, 1200);
        child.once('exit', () => { clearTimeout(timeout); resolve(); });
        if (child.stdin.writable) child.stdin.end(JSON.stringify({ op: 'shutdown' }) + '\n', (error) => { if (error) child.kill(); }); else child.kill();
      });
    }
    this.child = null; this.busyRequest = null; this.state('offline');
    await this.pump();
    return { status: 'offline' };
  }
  async close() {
    this.closed = true;
    if (this.poll) clearInterval(this.poll);
    await this.disconnect();
    await this.pumping;
    if (this.reader) await this.reader.close();
  }
}
module.exports = { LabSession };

