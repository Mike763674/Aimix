'use strict';
const { isClaudeProfileId } = require('./claude-profile.cjs');

// A first interactive prompt can precede Claude's first JSONL file. Only the
// explicitly registered UUID may become this reader's source. A durable marker
// prevents later loss/replacement from being mistaken for another blank CLI.
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { BridgeError } = require('./errors.cjs');
const { createTranscriptReader } = require('./transcripts.cjs');
const { metadataAccess } = require('./claude-projects.cjs');
const { readPrivateJsonSnapshot, assertPrivateDirectory } = require('./private-config.cjs');
const { bindingStore } = require('./binding-store.cjs');
const { acquireFileLock } = require('./file-lock.cjs');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HASH = /^[a-f0-9]{64}$/;
const hash = value => crypto.createHash('sha256').update(value).digest('hex');
const identity = stat => `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
const same = (left, right) => process.platform === 'win32' ? path.resolve(left).toLowerCase() === path.resolve(right).toLowerCase() : path.resolve(left) === path.resolve(right);
const fail = (code, message) => new BridgeError(code, message, 409);
const CHECKPOINT = 128;
const fields = ['version', 'profileId', 'sessionId', 'configDir', 'seen', 'file', 'identity', 'size', 'prefixLength', 'prefixHash', 'checkpointLength', 'checkpointHash'];

function key(profileId, sessionId) {
  if (!isClaudeProfileId(profileId) || !UUID.test(sessionId || '')) throw fail('FIRST_TRANSCRIPT_ID_INVALID', '首条日志需要明确账户和会话 UUID。');
  return `claude-first-transcripts/${profileId}/${sessionId.toLowerCase()}.json`;
}

function within(root, file) {
  const relative = path.relative(root, file);
  return relative && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

function transcriptPath(configDir, sessionId, file) {
  const result = metadataAccess.localPath(file);
  if (!within(path.join(configDir, 'projects'), result) || path.basename(result).toLowerCase() !== sessionId.toLowerCase() + '.jsonl') throw fail('FIRST_TRANSCRIPT_PATH_INVALID', '只能读取本账户配置目录中原 UUID 的日志。');
  return result;
}

function validateMarker(value, profileId, sessionId) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(name => !fields.includes(name)) ||
      fields.some(name => !Object.hasOwn(value, name)) || value.version !== 1 || value.profileId !== profileId ||
      value.sessionId !== sessionId.toLowerCase() || value.seen !== true || typeof value.identity !== 'string' || !/^\d+:\d+:\d+$/.test(value.identity) ||
      !Number.isSafeInteger(value.size) || value.size < 0 || value.prefixLength !== Math.min(CHECKPOINT, value.size) ||
      value.checkpointLength !== Math.min(CHECKPOINT, value.size) || !HASH.test(value.prefixHash || '') || !HASH.test(value.checkpointHash || '')) {
    throw fail('FIRST_TRANSCRIPT_MARKER_INVALID', '首条日志状态记录无效，未恢复为空白会话。');
  }
  const configDir = metadataAccess.localPath(value.configDir);
  transcriptPath(configDir, sessionId, value.file);
  return Object.freeze({ ...value });
}

async function markerSnapshot(projectRoot, profileId, sessionId) {
  const snapshot = await readPrivateJsonSnapshot(projectRoot, key(profileId, sessionId), { optional: true, maxBytes: 16384 });
  return snapshot ? { value: validateMarker(snapshot.value, profileId, sessionId), digest: hash(snapshot.bytes) } : { value: null, digest: null };
}

async function hasSeenTranscript(projectRoot, profileId, sessionId) {
  return Boolean((await markerSnapshot(projectRoot, profileId, sessionId)).value);
}

async function ensureMarkerDirectory(projectRoot, profileId) {
  await metadataAccess.directory(projectRoot);
  let directory = projectRoot;
  for (const part of ['.aimix-local', 'claude-first-transcripts', profileId]) {
    directory = path.join(directory, part);
    try { await fs.mkdir(directory, { mode: 0o700 }); } catch (error) { if (error.code !== 'EEXIST') throw error; }
    await metadataAccess.directory(directory);
  }
  return assertPrivateDirectory(projectRoot, 'claude-first-transcripts/' + profileId);
}

async function capture(file, configDir, sessionId, previous, { checkSession = true } = {}) {
  transcriptPath(configDir, sessionId, file);
  await metadataAccess.directory(path.join(configDir, 'projects'));
  await metadataAccess.directory(path.dirname(file));
  let handle;
  try {
    const before = await fs.lstat(file, { bigint: true });
    if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1n || !same(await fs.realpath(file), file) || before.size > BigInt(Number.MAX_SAFE_INTEGER)) throw fail('FIRST_TRANSCRIPT_UNSAFE', '原日志不是可核对的普通单链接文件。');
    handle = await fs.open(file, 'r');
    const opened = await handle.stat({ bigint: true });
    if (identity(opened) !== identity(before) || !opened.isFile() || opened.nlink !== 1n) throw fail('FIRST_TRANSCRIPT_CHANGED', '日志在打开期间被替换。');
    const read = async (length, offset) => {
      const bytes = Buffer.alloc(length), result = await handle.read(bytes, 0, length, offset);
      if (result.bytesRead !== length) throw fail('FIRST_TRANSCRIPT_CHANGED', '日志在读取期间被截断。');
      return bytes;
    };
    if (previous) {
      if (identity(opened) !== previous.identity || Number(opened.size) < previous.size) throw fail('FIRST_TRANSCRIPT_CHANGED', '已经见过的日志被替换或截断，未降级为空白会话。');
      if (hash(await read(previous.prefixLength, 0)) !== previous.prefixHash ||
          hash(await read(previous.checkpointLength, previous.size - previous.checkpointLength)) !== previous.checkpointHash) throw fail('FIRST_TRANSCRIPT_CHANGED', '原日志已观察到的内容发生变化。');
    }
    const size = Number(opened.size), count = Math.min(CHECKPOINT, size);
    const prefixHash = hash(await read(count, 0)), checkpointHash = hash(await read(count, size - count));
    // Metadata validation is bounded and never returns prompt/tool content.
    const headLength = Math.min(32768, size), head = await read(headLength, 0);
    const tailOffset = Math.max(headLength, size - 32768), tail = size > headLength ? await read(size - tailOffset, tailOffset) : null;
    for (const [index, bytes] of [head, ...(tail ? [tail] : [])].entries()) {
      let text = bytes.toString('utf8');
      if (index) text = text.slice(text.indexOf('\n') + 1);
      const rows = text.split('\n'); if (!index && size > headLength) rows.pop();
      for (const row of rows) {
        let record; try { record = JSON.parse(row); } catch { continue; }
        if (checkSession && record && Object.hasOwn(record, 'sessionId') && (typeof record.sessionId !== 'string' || record.sessionId.toLowerCase() !== sessionId.toLowerCase())) throw fail('FIRST_TRANSCRIPT_SESSION_MISMATCH', '日志中的会话身份与原注册 UUID 不一致。');
      }
    }
    const after = await fs.lstat(file, { bigint: true });
    if (identity(after) !== identity(opened) || after.nlink !== 1n || after.size < opened.size || after.isSymbolicLink() || !same(await fs.realpath(file), file)) throw fail('FIRST_TRANSCRIPT_CHANGED', '日志在读取期间失去原身份。');
    return { file, identity: identity(opened), size, prefixLength: count, prefixHash, checkpointLength: count, checkpointHash };
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') throw fail('FIRST_TRANSCRIPT_MISSING', '已经选定的原日志不可用，未降级为空白会话。');
    throw error;
  } finally { await handle?.close(); }
}

function createFirstTranscriptReader({ projectRoot, profileId, configDir, sessionId, cwd, sourceId = profileId, onFile = async () => {}, expectedFile = null } = {}) {
  key(profileId, sessionId);
  projectRoot = metadataAccess.localPath(projectRoot); configDir = metadataAccess.localPath(configDir);
  sessionId = sessionId.toLowerCase();
  if (expectedFile) expectedFile = transcriptPath(configDir, sessionId, expectedFile);
  cwd = cwd == null && expectedFile ? null : metadataAccess.localPath(cwd);
  if (typeof onFile !== 'function' || sourceId !== profileId) throw fail('FIRST_TRANSCRIPT_OPTIONS_INVALID', '首条日志来源必须属于明确的账户入口。');
  let marker = null, digest = null, loaded = false, closed = false, reader = null, callbackDone = false;
  let queue = Promise.resolve();
  const enqueue = operation => {
    const run = queue.then(async () => { if (closed) throw fail('READER_CLOSED', '首条日志读取器已关闭。'); return operation(); });
    queue = run.catch(() => {}); return run;
  };
  const load = async (relocation = false) => {
    if (loaded) return;
    const saved = await markerSnapshot(projectRoot, profileId, sessionId); marker = saved.value; digest = saved.digest;
    if (marker && (!same(marker.configDir, configDir) || (!relocation && expectedFile && !same(marker.file, expectedFile)))) throw fail('FIRST_TRANSCRIPT_BINDING_CHANGED', '持久首条日志记录与明确绑定不一致。');
    loaded = true;
  };
  const persist = async snapshot => {
    const value = { version: 1, profileId, sessionId, configDir, seen: true, ...snapshot };
    if (marker && JSON.stringify(marker) === JSON.stringify(value)) {
      if ((await markerSnapshot(projectRoot, profileId, sessionId)).digest !== digest) throw fail('FIRST_TRANSCRIPT_STATE_CHANGED', '首条日志状态已被另一服务更新。');
      return;
    }
    const directory = await ensureMarkerDirectory(projectRoot, profileId), lockFile = path.join(directory, sessionId + '.lock');
    // A lock left by a bridge that stopped while saving is recovered (its PID
    // gone, a reused PID or a never-completed lock); a live holder is not.
    const lock = await acquireFileLock(lockFile, {
      busy: () => fail('FIRST_TRANSCRIPT_BUSY', '另一个服务正在记录首条日志状态。'),
      unsafe: () => fail('FIRST_TRANSCRIPT_BUSY', '首条日志状态锁无法安全核对。'),
      changed: () => fail('FIRST_TRANSCRIPT_STATE_CHANGED', '首条日志状态锁已被替换。') });
    try {
      const current = await markerSnapshot(projectRoot, profileId, sessionId);
      if (current.digest !== digest) throw fail('FIRST_TRANSCRIPT_STATE_CHANGED', '首条日志状态已被另一服务更新。');
      await bindingStore.replaceJson(projectRoot, path.join(directory, sessionId + '.json'), value);
      const saved = await markerSnapshot(projectRoot, profileId, sessionId); marker = saved.value; digest = saved.digest;
    } finally { await lock.release().catch(() => {}); }
  };
  const discover = async () => {
    if (expectedFile) { await capture(expectedFile, configDir, sessionId, null, { checkSession: false }); return expectedFile; }
    const root = path.join(configDir, 'projects');
    try { await metadataAccess.directory(root); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
    const children = await metadataAccess.listBounded(root, 128);
    if (children.truncated) throw fail('FIRST_TRANSCRIPT_SCAN_LIMIT', '项目目录超出首条日志扫描上限。');
    const found = [];
    for (const child of children.entries) {
      if (!child.isDirectory() || child.isSymbolicLink()) continue;
      const file = path.join(root, child.name, sessionId + '.jsonl');
      try { await fs.lstat(file); } catch (error) { if (error.code === 'ENOENT') continue; throw error; }
      await capture(file, configDir, sessionId, null, { checkSession: false }); found.push(file);
    }
    if (found.length > 1) {
      // Latch that a transcript existed without adopting any candidate or
      // invoking onFile. Deleting the ambiguous files cannot reopen blank mode.
      await persist(await capture(found[0], configDir, sessionId, null, { checkSession: false }));
      throw fail('FIRST_TRANSCRIPT_AMBIGUOUS', '原 UUID 有多个日志位置，未选择最新文件。');
    }
    return found[0] || null;
  };
  const ensure = async () => {
    await load();
    if ((await markerSnapshot(projectRoot, profileId, sessionId)).digest !== digest) throw fail('FIRST_TRANSCRIPT_STATE_CHANGED', '持久首条日志状态已变化，未继续读取。');
    if (!marker) {
      const file = await discover();
      if (!file) return false;
      await persist(await capture(file, configDir, sessionId, null, { checkSession: false }));
    }
    await capture(marker.file, configDir, sessionId, marker);
    if (!callbackDone) { await onFile(marker.file); callbackDone = true; }
    if (!reader) reader = createTranscriptReader({ root: path.join(configDir, 'projects'), file: marker.file, provider: 'claude', sourceId });
    return true;
  };
  return Object.freeze({
    state() { return { seen: Boolean(marker), file: marker?.file || null }; },
    questions() { return closed ? [] : reader?.questions?.() || []; },
    questionResolutions() { return closed ? [] : reader?.questionResolutions?.() || []; },
    completion() { return closed ? null : reader?.completion?.() || null; },
    queueEvidence() { return closed ? { sequence: 0, entries: [] } : reader?.queueEvidence?.() || { sequence: 0, entries: [] }; },
    contextSnapshot() { return closed || !reader?.contextSnapshot ? require('./claude-readouts.cjs').createClaudeContextTracker().snapshot() : reader.contextSnapshot(); },
    setCwd(value) { return enqueue(async () => { await load(); if (marker) throw fail('FIRST_TRANSCRIPT_ALREADY_SEEN', '日志已建立，目录移动必须核对原文件连续性。'); cwd = await metadataAccess.directory(value); }); },
    readNew() { return enqueue(async () => {
      if (!(await ensure())) return { events: [], warnings: [], reset: false, cursor: 0 };
      const result = await reader.readNew();
      if (result.reset) throw fail('FIRST_TRANSCRIPT_CHANGED', '原日志发生重置，未暴露替换内容。');
      await persist(await capture(marker.file, configDir, sessionId, marker));
      return result;
    }); },
    continuity() { return enqueue(async () => { await load(); if (!marker) return null; await ensure(); return reader.continuity(); }); },
    verifyRelocation(file, evidence) { return enqueue(async () => {
      await load(true); transcriptPath(configDir, sessionId, file);
      if (marker) await capture(file, configDir, sessionId, marker);
      const temporary = createTranscriptReader({ root: path.join(configDir, 'projects'), file, provider: 'claude', sourceId });
      try { return await temporary.verifyRelocation(file, evidence); } finally { await temporary.close(); }
    }); },
    relocate(file) { return enqueue(async () => {
      await load(true); if (!marker) throw fail('RELOCATION_UNSUPPORTED', '尚未建立日志，不能迁移不存在的文件。');
      const snapshot = await capture(file, configDir, sessionId, marker);
      if (reader) await reader.relocate(file);
      await persist(snapshot); expectedFile = file;
      return { relocated: true, verified: true };
    }); },
    async close() { closed = true; await queue; await reader?.close(); }
  });
}

module.exports = { createFirstTranscriptReader, hasSeenTranscript };
