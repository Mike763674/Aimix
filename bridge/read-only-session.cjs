'use strict';

const { readHistoryEvents, appendHistory, resetHistory } = require('./history-pagination.cjs');
const { publicConversationId } = require('./conversation-identity.cjs');

const fs = require('node:fs/promises');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { createTranscriptReader } = require('./transcripts.cjs');
const { BridgeError } = require('./errors.cjs');
const { readPrivateJsonSnapshot } = require('./private-config.cjs');
const { createPumpScheduler } = require('./pump-scheduler.cjs');
const { isProtectedClaudePath, isClaudeInstallationPath, retiredForWorkspace, isInstalledWorkspace } = require('./claude-profile.cjs');

function inside(root, file) {
  const relative = path.relative(root, file);
  return relative && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

class ReadOnlySession extends EventEmitter {
  constructor(source, options = {}) {
    super();
    if (!source || !['codex-local', 'pal-cli-lab'].includes(source.id) || source.mode !== 'read-only') {
      throw new BridgeError('INVALID_READ_SOURCE', '只接受明确指定的只读入口。');
    }
    if ((source.id === 'codex-local' && source.provider !== 'codex') || (source.id === 'pal-cli-lab' && source.provider !== 'claude')) {
      throw new BridgeError('INVALID_READ_SOURCE', '只读入口与日志类型不一致。');
    }
    for (const value of [source.root, source.file]) {
      if (typeof value !== 'string' || !path.isAbsolute(value) || (source.id === 'codex-local' ? isClaudeInstallationPath(value) : isProtectedClaudePath(value))) {
        throw new BridgeError('PROTECTED_READ_SOURCE', '源路径无效或属于保护范围。', 403);
      }
    }
    if (source.id === 'pal-cli-lab') {
      // Pal is still awaiting explicit user selection. Configuration alone
      // cannot bypass the missing native identity integration.
      throw new BridgeError('PAL_NOT_BOUND', 'Pal 只读绑定尚未完成，不能通过配置直接启用。', 403);
    }
    if (typeof source.expectedSessionId !== 'string' || !/^[a-f0-9-]{36}$/i.test(source.expectedSessionId) ||
        typeof source.expectedWorkspace !== 'string' || !path.isAbsolute(source.expectedWorkspace)) {
      throw new BridgeError('MISSING_SESSION_IDENTITY', '必须明确指定会话和工作目录。');
    }
    this.source = Object.freeze({ ...source });
    this.id = source.id;
    this.label = source.label || 'Codex · 当前项目只读';
    this.provider = source.provider;
    this.status = 'read-only';
    resetHistory(this);
    this.cursor = 0;
    this.reader = null;
    this.timer = null;
    this.closed = false;
    this.chain = Promise.resolve();
    this.errorCode = null;
    this.file = null;
    this.readLimitReached = false;
    this.scheduler = createPumpScheduler({ pump: () => this.pump(), closed: () => this.closed, paths: () => [this.file],
      catchingUp: () => this.readLimitReached && !this.errorCode,
      ...(options.changeProbeMs === undefined ? {} : { changeProbeMs: options.changeProbeMs }) });
  }
  info() {
    return { id: this.id, label: this.label, provider: this.provider, kind: 'real', status: this.status,
      conversationId: publicConversationId(this.source?.expectedSessionId),
      capabilities: { read: !this.errorCode, write: false }, source: 'explicit-local-transcript', errorCode: this.errorCode };
  }
  async initialize() {
    const root = await fs.realpath(this.source.root);
    const file = await fs.realpath(this.source.file);
    if (!inside(root, file) || path.extname(file).toLowerCase() !== '.jsonl' ||
        [root, file].some(isClaudeInstallationPath)) {
      throw new BridgeError('PROTECTED_READ_SOURCE', '只读源不在指定范围内。', 403);
    }
    const metadata = await fs.stat(file, { bigint: true });
    if (!metadata.isFile() || metadata.nlink !== 1n) throw new BridgeError('PROTECTED_READ_SOURCE', '会话文件不能是硬链接或非普通文件。', 403);
    const handle = await fs.open(file, 'r');
    try {
      const opened = await handle.stat({ bigint: true });
      if (!opened.isFile() || opened.nlink !== 1n || opened.ino !== metadata.ino || opened.dev !== metadata.dev) {
        throw new BridgeError('PROTECTED_READ_SOURCE', '会话文件身份在读取前发生变化。', 403);
      }
      // Read only a bounded first line to establish identity. Never output the
      // header's instruction/account fields or the complete source path.
      let bytes = Buffer.alloc(0);
      let offset = 0;
      while (offset < 2 * 1024 * 1024 && bytes.indexOf(10) < 0) {
        const chunk = Buffer.alloc(16384);
        const { bytesRead } = await handle.read(chunk, 0, chunk.length, offset);
        if (!bytesRead) break;
        bytes = Buffer.concat([bytes, chunk.subarray(0, bytesRead)]);
        offset += bytesRead;
      }
      const end = bytes.indexOf(10);
      if (end < 0) throw new BridgeError('SESSION_HEADER_MISSING', '会话头记录不完整。', 409);
      let header;
      try { header = JSON.parse(bytes.subarray(0, end).toString('utf8')); } catch { throw new BridgeError('SESSION_HEADER_INVALID', '会话头记录无效。', 409); }
      const samePath = (a, b) => process.platform === 'win32' ? path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase() : path.resolve(a) === path.resolve(b);
      if (header.type !== 'session_meta' || header.payload?.id !== this.source.expectedSessionId ||
          typeof header.payload.cwd !== 'string' || !samePath(header.payload.cwd, this.source.expectedWorkspace)) {
        throw new BridgeError('SESSION_IDENTITY_MISMATCH', '所选文件不是指定工作区的会话。', 403);
      }
    } finally { await handle.close(); }
    this.reader = createTranscriptReader({ root, file, provider: this.provider, sourceId: this.id,
      expectedSession: { id: this.source.expectedSessionId, cwd: this.source.expectedWorkspace } });
    this.file = file;
    await this.pump();
    this.timer = this.scheduler.start();
    return this.info();
  }
  readEvents(after = 0, paging) { return { ...readHistoryEvents(this.history, after, paging, this.historyDropped), status: this.status, cursor: this.cursor }; }
  pump() {
    this.chain = this.chain.then(async () => {
      if (this.closed || !this.reader || this.errorCode) return;
      this.readLimitReached = false;
      const result = await this.reader.readNew();
      if (result.reset) {
        // A replaced transcript must be explicitly revalidated, never silently
        // accepted as the same live conversation.
        this.errorCode = 'READ_SOURCE_REPLACED';
        this.status = 'error';
        this.emit('state', { status: this.status, code: this.errorCode });
        return;
      }
      for (const event of result.events) { appendHistory(this, event); this.cursor = event.seq; this.emit('transcript', event); }
      this.readLimitReached = result.warnings?.some((warning) => warning.code === 'READ_LIMIT_REACHED') === true;
    }).catch((error) => {
      this.errorCode = error.code || 'READ_SOURCE_UNAVAILABLE';
      this.status = 'error';
      this.emit('state', { status: this.status, code: this.errorCode });
    });
    return this.chain;
  }
  async close() {
    this.closed = true;
    clearInterval(this.timer);
    await this.chain;
    if (this.reader) await this.reader.close();
  }
}

function readSourcesFromValue(value, retirePal = false) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || value.version !== 1 ||
      !Array.isArray(value.sources) || value.sources.length > 129) throw new BridgeError('INVALID_READ_CONFIG', '本地只读配置无效。');
  return value.sources.filter(source => !retiredForWorkspace(source?.id, retirePal));
}

async function loadReadSources(projectRoot, retirePal = isInstalledWorkspace(projectRoot)) {
  const snapshot = await readPrivateJsonSnapshot(projectRoot, 'read-sources.json', { optional: true });
  return snapshot ? readSourcesFromValue(snapshot.value, retirePal) : [];
}
module.exports = { ReadOnlySession, loadReadSources, readSourcesFromValue };
