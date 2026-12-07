'use strict';
const { isClaudeProfileId } = require('./claude-profile.cjs');
const { validTranscriptBinding } = require('./codex-workspace.cjs');

const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { BridgeError } = require('./errors.cjs');
const { readPrivateJsonSnapshot, assertPrivateDirectory } = require('./private-config.cjs');
const { operationLockOwner, recoverOperationLock } = require('./operation-lock.cjs');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HASH = /^[a-f0-9]{64}$/;
const REQUEST = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const CODE = /^[A-Z][A-Z0-9_]{0,79}$/;
const DIRECTORY = 'codex-operations';
const MAX_BYTES = 32768;
const samePath = (a, b) => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
const identity = value => `${value.dev}:${value.ino}:${value.birthtimeNs}`;
const plain = value => value && typeof value === 'object' && !Array.isArray(value);
const digest = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const { isClaudeInstallationPath: protectedPath } = require('./claude-profile.cjs');
function error(code, status = 409) { return new BridgeError(code, '本地 Codex 操作状态无法安全更新。', status); }
function threadId(value) { if (typeof value !== 'string' || !UUID.test(value)) throw error('INVALID_THREAD_ID', 400); return value.toLowerCase(); }
function keys(value, names) { if (!plain(value) || Object.keys(value).some(key => !names.includes(key))) throw error('INVALID_OPERATION_RECORD'); }
function finite(value) { return Number.isSafeInteger(value) && value >= 0; }
async function lockSnapshot(file) {
  let handle;
  try {
    const before = await fs.lstat(file, { bigint: true });
    if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1n || before.size > 256n || !samePath(await fs.realpath(file), file)) throw error('OPERATION_BUSY');
    handle = await fs.open(file, 'r');
    const opened = await handle.stat({ bigint: true });
    if (identity(before) !== identity(opened)) throw error('OPERATION_BUSY');
    const bytes = Buffer.alloc(257); const read = await handle.read(bytes, 0, bytes.length, 0);
    const after = await handle.stat({ bigint: true });
    if (read.bytesRead > 256 || after.size !== opened.size || after.mtimeNs !== opened.mtimeNs) throw error('OPERATION_BUSY');
    return read.bytesRead === 0 ? { empty: true } : JSON.parse(bytes.subarray(0, read.bytesRead).toString('utf8'));
  } catch (failure) { if (failure.code === 'ENOENT') return null; throw failure; }
  finally { await handle?.close(); }
}

function validateOperation(value, expectedThreadId, claude = false) {
  keys(value, ['version', 'threadId', 'bindingId', 'cwd', 'title', 'createdAt', 'updatedAt', 'pending', 'unknown', 'lastAction', ...(claude ? ['panel', 'effort', 'firstInputRequestId'] : ['transcriptBinding'])]);
  if (value.version !== 1 || value.threadId !== expectedThreadId || !HASH.test(value.bindingId || '') ||
      typeof value.cwd !== 'string' || !path.isAbsolute(value.cwd) || value.cwd.startsWith('\\\\') ||
      value.cwd.includes('\0') || value.cwd.split(/[\\/]/).includes('..') || protectedPath(value.cwd) ||
      typeof value.title !== 'string' || value.title.length > 160 || /[\u0000-\u001f\u007f-\u009f]/.test(value.title) ||
      !finite(value.createdAt) || !finite(value.updatedAt) || typeof value.unknown !== 'boolean') throw error('INVALID_OPERATION_RECORD');
  if (value.transcriptBinding !== undefined && (claude || !validTranscriptBinding(value.transcriptBinding))) throw error('INVALID_OPERATION_RECORD');
  if (value.pending !== null) {
    const pending = value.pending;
    keys(pending, ['requestId', 'action', 'state', 'code', 'textHash', 'extraHash', 'bindingHash', 'baselineSeq', 'expectedTurnId', 'since', 'questionRequestId', ...(claude ? ['projectId', 'continuity', 'previousSessionId', 'awaitingTranscript', 'busySend', 'baselineQueueSeq', 'compact', 'baselineCompaction', 'baselineCompactResults', 'answerSubmitted'] : ['answerProofHash', 'baselineQuestionSeq', 'questionSourceItemId', 'clientMessageId', 'questionKind', 'questionFollowupHash', 'questionProofParts', 'answerAcceptedAt'])]);
    if (pending.answerAcceptedAt !== undefined && (pending.action !== 'answer' || !finite(pending.answerAcceptedAt) || pending.answerAcceptedAt < pending.since)) throw error('INVALID_OPERATION_RECORD');
    if (!REQUEST.test(pending.requestId || '') || !['send', 'stop', 'answer', ...(claude ? ['command', 'confirm-effort', 'close-panel', 'select-project', 'resume'] : [])].includes(pending.action) ||
        !['pending', 'unknown'].includes(pending.state) || !CODE.test(pending.code || '') ||
        ![pending.textHash, pending.extraHash, pending.bindingHash].every(item => typeof item === 'string' && HASH.test(item)) ||
        !finite(pending.baselineSeq) || !finite(pending.since) ||
          !(pending.expectedTurnId === null || (typeof pending.expectedTurnId === 'string' && pending.expectedTurnId.length > 0 && pending.expectedTurnId.length <= 128))) throw error('INVALID_OPERATION_RECORD');
    if (pending.projectId !== undefined && (!claude || pending.action !== 'select-project' || !/^project-[a-f0-9]{32}$/.test(pending.projectId))) throw error('INVALID_OPERATION_RECORD');
    if (pending.previousSessionId !== undefined && (!claude || !UUID.test(pending.previousSessionId) || pending.previousSessionId === expectedThreadId)) throw error('INVALID_OPERATION_RECORD');
    if (pending.awaitingTranscript !== undefined && (!claude || pending.awaitingTranscript !== true)) throw error('INVALID_OPERATION_RECORD');
    if ((pending.busySend !== undefined || pending.baselineQueueSeq !== undefined) && (!claude || pending.action !== 'send' || pending.busySend !== true || !finite(pending.baselineQueueSeq))) throw error('INVALID_OPERATION_RECORD');
    if ((pending.compact !== undefined || pending.baselineCompaction !== undefined) && (!claude || pending.action !== 'command' || pending.compact !== true || !finite(pending.baselineCompaction))) throw error('INVALID_OPERATION_RECORD');
    if (pending.baselineCompactResults !== undefined && (!claude || pending.compact !== true || !finite(pending.baselineCompactResults))) throw error('INVALID_OPERATION_RECORD');
    if (pending.answerSubmitted !== undefined && (!claude || pending.action !== 'answer' || pending.answerSubmitted !== true)) throw error('INVALID_OPERATION_RECORD');
    if (pending.answerProofHash !== undefined && (claude || pending.action !== 'answer' || !HASH.test(pending.answerProofHash))) throw error('INVALID_OPERATION_RECORD');
    if (pending.questionProofParts !== undefined) {
      const parts = pending.questionProofParts;
      if (claude || pending.action !== 'answer' || pending.questionKind !== 'async' || !Array.isArray(parts) || parts.length < 2 || parts.length > 8 ||
          parts.some(part => !part || typeof part !== 'object' || Object.keys(part).length !== 2 ||
            !/^codex-question-[a-f0-9]{40}$/.test(part.requestId || '') || !HASH.test(part.answersHash || '')) ||
          new Set(parts.map(part => part.requestId)).size !== parts.length) throw error('INVALID_OPERATION_RECORD');
    }
    if (pending.questionFollowupHash !== undefined && (claude || pending.action !== 'answer' || pending.questionKind !== 'async' ||
        !HASH.test(pending.questionFollowupHash))) throw error('INVALID_OPERATION_RECORD');
    if (pending.baselineQuestionSeq !== undefined && (claude || pending.action !== 'answer' || !finite(pending.baselineQuestionSeq))) throw error('INVALID_OPERATION_RECORD');
    if (pending.questionSourceItemId !== undefined && (claude || pending.action !== 'answer' || typeof pending.questionSourceItemId !== 'string' || !pending.questionSourceItemId || pending.questionSourceItemId.length > 200)) throw error('INVALID_OPERATION_RECORD');
    if (pending.clientMessageId !== undefined && (claude || pending.action !== 'answer' || !UUID.test(pending.clientMessageId))) throw error('INVALID_OPERATION_RECORD');
    if (pending.questionKind !== undefined && (claude || pending.action !== 'answer' || !['async', 'blocking'].includes(pending.questionKind))) throw error('INVALID_OPERATION_RECORD');
    if (pending.questionRequestId !== undefined && (pending.action !== 'answer' || typeof pending.questionRequestId !== 'string' ||
        !(claude ? /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/ : /^codex-question-[a-f0-9]{40}$/).test(pending.questionRequestId))) throw error('INVALID_OPERATION_RECORD');
    if (pending.continuity !== undefined) {
      const item = pending.continuity;
      keys(item, ['fileName', 'identity', 'offset', 'prefixLength', 'prefixHash', 'checkpointLength', 'checkpointHash']);
      if (!claude || pending.action !== 'select-project' || !/^[0-9a-f-]{36}\.jsonl$/i.test(item.fileName || '') ||
          !/^\d+:\d+:\d+$/.test(item.identity || '') || !finite(item.offset) || item.prefixLength !== Math.min(128, item.offset) ||
          item.checkpointLength !== Math.min(128, item.offset) || !HASH.test(item.prefixHash || '') || !HASH.test(item.checkpointHash || '')) throw error('INVALID_OPERATION_RECORD');
    }
  }
  if ((value.pending?.state === 'unknown') !== value.unknown) throw error('INVALID_OPERATION_RECORD');
  if (value.lastAction !== null) {
    keys(value.lastAction, ['requestId', 'action', 'state', 'code']);
    const rejectedAnswer = !claude && value.lastAction.action === 'answer' && value.lastAction.state === 'rejected' && value.pending === null && !value.unknown;
    if (!REQUEST.test(value.lastAction.requestId || '') || !['send', 'stop', 'answer', 'acknowledge', ...(claude ? ['command', 'confirm-effort', 'close-panel', 'select-project', 'resume'] : [])].includes(value.lastAction.action) ||
        (!rejectedAnswer && !['confirmed', 'unknown'].includes(value.lastAction.state)) || !CODE.test(value.lastAction.code || '')) throw error('INVALID_OPERATION_RECORD');
  }
  if (value.panel !== undefined && value.panel !== null) {
    keys(value.panel, ['command', 'requestId', 'state', 'since']);
    if (!claude || value.panel.command !== 'usage' || !REQUEST.test(value.panel.requestId || '') ||
        !['opening', 'open', 'closing', 'unknown'].includes(value.panel.state) || !finite(value.panel.since)) throw error('INVALID_OPERATION_RECORD');
  }
  if (value.firstInputRequestId !== undefined && value.firstInputRequestId !== null && (!claude || !REQUEST.test(value.firstInputRequestId))) throw error('INVALID_OPERATION_RECORD');
  if (value.effort !== undefined && value.effort !== null) {
    const effort = value.effort, levels = ['low', 'medium', 'high', 'xhigh', 'max', 'auto'];
    keys(effort, ['level', 'requestedLevel', 'confirmed', 'limited', 'updatedAt', 'sessionOnly', 'requestId', 'confirmationRequired', 'confirmationAttempted']);
    if (!claude || !(effort.level === null || levels.includes(effort.level)) || !levels.includes(effort.requestedLevel) ||
        typeof effort.confirmed !== 'boolean' || (effort.confirmed && effort.level === null) || !finite(effort.updatedAt) ||
        typeof effort.sessionOnly !== 'boolean' || (effort.limited !== undefined && typeof effort.limited !== 'boolean') ||
        (effort.requestId !== undefined && !REQUEST.test(effort.requestId)) ||
        ['confirmationRequired', 'confirmationAttempted'].some(key => effort[key] !== undefined && typeof effort[key] !== 'boolean')) throw error('INVALID_OPERATION_RECORD');
  }
  return structuredClone(value);
}

class CodexOperationStore {
  constructor(projectRoot, { directory = DIRECTORY, pythonPath } = {}) {
    if (directory !== DIRECTORY && !(typeof directory === 'string' && directory.startsWith('claude-operations/') && isClaudeProfileId(directory.slice('claude-operations/'.length)))) throw error('OPERATION_PATH_UNSAFE', 403);
    if (typeof projectRoot !== 'string' || !path.isAbsolute(projectRoot) || projectRoot.startsWith('\\\\') ||
        protectedPath(projectRoot) || projectRoot.includes('\0') || projectRoot.split(/[\\/]/).includes('..')) throw error('OPERATION_PATH_UNSAFE', 403);
    this.projectRoot = path.resolve(projectRoot); this.queues = new Map(); this.directory = directory;
    // The interpreter for the lock helper (process identity, stale-lock recovery).
    this.lockHelper = typeof pythonPath === 'string' && pythonPath ? { pythonPath } : undefined;
  }
  async ensureDirectory() {
    const metadata = await fs.lstat(this.projectRoot);
    if (!metadata.isDirectory() || metadata.isSymbolicLink() || !samePath(await fs.realpath(this.projectRoot), this.projectRoot)) throw error('OPERATION_PATH_UNSAFE', 403);
    let directory = this.projectRoot;
    for (const segment of ['.aimix-local', ...this.directory.split('/')]) {
      directory = path.join(directory, segment);
      try { await fs.mkdir(directory, { mode: 0o700 }); } catch (failure) { if (failure.code !== 'EEXIST') throw failure; }
      const stat = await fs.lstat(directory);
      if (!stat.isDirectory() || stat.isSymbolicLink() || !samePath(await fs.realpath(directory), directory)) throw error('OPERATION_PATH_UNSAFE', 403);
    }
    return assertPrivateDirectory(this.projectRoot, this.directory);
  }
  async read(value) {
    const selected = threadId(value);
    try {
      const snapshot = await readPrivateJsonSnapshot(this.projectRoot, `${this.directory}/${selected}.json`, { optional: true, maxBytes: MAX_BYTES });
      return snapshot ? { value: validateOperation(snapshot.value, selected, this.directory.startsWith('claude-operations/')), digest: digest(snapshot.bytes) } : { value: null, digest: null };
    } catch (failure) {
      if (failure instanceof BridgeError) throw failure;
      throw error('OPERATION_READ_FAILED');
    }
  }
  async list() {
    let directory;
    try { directory = await assertPrivateDirectory(this.projectRoot, this.directory); }
    catch (failure) { if (failure.code === 'PRIVATE_CONFIG_NOT_FOUND') return []; throw failure; }
    const entries = await fs.readdir(directory, { withFileTypes: true });
    if (entries.length > 4096) throw error('OPERATION_LIST_LIMIT');
    const result = [];
    for (const entry of entries) {
      if (!entry.name.endsWith('.json') || !UUID.test(entry.name.slice(0, -5))) continue;
      const snapshot = await this.read(entry.name.slice(0, -5));
      if (snapshot.value) result.push(snapshot);
    }
    return result;
  }
  transaction(value, update) {
    const selected = threadId(value);
    if (typeof update !== 'function') throw error('INVALID_OPERATION_UPDATE');
    const previous = this.queues.get(selected) || Promise.resolve();
    const run = previous.catch(() => {}).then(() => this.commit(selected, update));
    const settled = run.catch(() => {});
    this.queues.set(selected, settled);
    void settled.then(() => { if (this.queues.get(selected) === settled) this.queues.delete(selected); });
    return run;
  }
  async commit(selected, update) {
    const directory = await this.ensureDirectory();
    const lockPath = path.join(directory, selected + '.lock');
    const owner = crypto.randomUUID();
    // Windows is the native-control host. Other platforms retain the previous
    // conservative lock behavior for the portable pure-JS readers/tests.
    const processIdentity = process.platform === 'win32' ? await operationLockOwner() : null;
    let lock; let lockIdentity; let temporary = null; let temporaryIdentity;
    try {
      for (let attempt = 0; !lock; attempt++) {
        try { lock = await fs.open(lockPath, 'wx', 0o600); }
        catch (failure) {
          if (failure.code !== 'EEXIST') throw failure;
          if (!processIdentity) throw error('OPERATION_BUSY');
          if (attempt >= 2) throw error('OPERATION_BUSY');
          let snapshot;
          try { snapshot = await lockSnapshot(lockPath); }
          catch { throw error('OPERATION_BUSY'); }
          if (!snapshot) continue;
          const held = snapshot;
          const empty = held.empty === true && Object.keys(held).length === 1;
          const legacy = Object.keys(held).length === 1 && typeof held.owner === 'string' && UUID.test(held.owner);
          if (!empty && !legacy && (held.version !== 2 || typeof held.owner !== 'string' || !UUID.test(held.owner) || !Number.isSafeInteger(held.pid) || held.pid <= 0 ||
              typeof held.createdAt !== 'string' || !/^[1-9]\d{0,19}$/.test(held.createdAt) ||
              (held.pid === processIdentity.pid && held.createdAt === processIdentity.createdAt))) throw error('OPERATION_BUSY');
          if (!await recoverOperationLock(lockPath, empty ? null : held.owner, this.lockHelper)) throw error('OPERATION_BUSY');
        }
      }
      lockIdentity = identity(await lock.stat({ bigint: true }));
      await lock.writeFile(JSON.stringify(processIdentity ? { version: 2, owner, ...processIdentity } : { owner }) + '\n'); await lock.sync();
      const before = await this.read(selected);
      const proposed = await update(before.value ? structuredClone(before.value) : null, { digest: before.digest });
      if (proposed === undefined || proposed === null) return before;
      const next = validateOperation(proposed, selected, this.directory.startsWith('claude-operations/'));
      if (before.value && JSON.stringify(next) === JSON.stringify(before.value)) return before;
      const bytes = Buffer.from(JSON.stringify(next) + '\n');
      if (bytes.length > MAX_BYTES) throw error('OPERATION_TOO_LARGE', 413);
      temporary = path.join(directory, selected + '.' + owner + '.tmp');
      const handle = await fs.open(temporary, 'wx', 0o600);
      try { temporaryIdentity = identity(await handle.stat({ bigint: true })); await handle.writeFile(bytes); await handle.sync(); }
      finally { await handle.close(); }
      await assertPrivateDirectory(this.projectRoot, this.directory);
      const current = await this.read(selected);
      if (current.digest !== before.digest) throw error('OPERATION_CHANGED');
      const lockNow = await fs.lstat(lockPath, { bigint: true });
      if (!lockNow.isFile() || lockNow.isSymbolicLink() || identity(lockNow) !== lockIdentity) throw error('OPERATION_LOCK_CHANGED');
      const tempNow = await fs.lstat(temporary, { bigint: true });
      if (!tempNow.isFile() || tempNow.isSymbolicLink() || tempNow.nlink !== 1n || identity(tempNow) !== temporaryIdentity ||
          !samePath(await fs.realpath(temporary), temporary)) throw error('OPERATION_TEMP_CHANGED');
      await fs.rename(temporary, path.join(directory, selected + '.json')); temporary = null;
      const saved = await this.read(selected);
      if (saved.digest !== digest(bytes)) throw error('OPERATION_COMMIT_UNCONFIRMED');
      return saved;
    } catch (failure) {
      if (failure instanceof BridgeError) throw failure;
      throw error('OPERATION_WRITE_FAILED');
    } finally {
      if (temporary) {
        try {
          await assertPrivateDirectory(this.projectRoot, this.directory);
          const stat = await fs.lstat(temporary, { bigint: true });
          if (stat.isFile() && !stat.isSymbolicLink() && identity(stat) === temporaryIdentity) await fs.unlink(temporary);
        } catch { /* Never remove another writer's path. */ }
      }
      await lock?.close();
      if (lock) {
        try {
          await assertPrivateDirectory(this.projectRoot, this.directory);
          const stat = await fs.lstat(lockPath, { bigint: true });
          if (stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1n && stat.size < 256n && identity(stat) === lockIdentity) {
            const bytes = await fs.readFile(lockPath);
            if (bytes.length < 256 && JSON.parse(bytes.toString('utf8')).owner === owner) await fs.unlink(lockPath);
          }
        } catch { /* A replacement or foreign lock is left intact. */ }
      }
    }
  }
}

function createCodexOperationStore(projectRoot, options) { return new CodexOperationStore(projectRoot, options); }
module.exports = { CodexOperationStore, createCodexOperationStore };
