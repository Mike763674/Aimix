'use strict';

// Read-only list of one account's closed Claude conversations, so the phone can
// reopen one with the CLI's own `/resume <id>` in a fresh window. Only transcript
// edges and the CLI's session registry are read; nothing in Claude's own
// directories is written, and no conversation is ever resumed from here.
const fs = require('node:fs/promises');
const path = require('node:path');
const { metadataAccess } = require('./claude-projects.cjs');
const { selection, prepareSelection, startupProjectMode } = require('./claude-start-project.cjs');
const { BridgeError } = require('./errors.cjs');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Share the former 128 × 512 name budget across the account. A busy project
// may hold most of the history; directory order must not decide what is recent.
const LIMITS = Object.freeze({ directories: 128, entries: 65536, registry: 128, listed: 20, reads: 60, chunk: 262144, title: 80 });
const canonical = value => path.resolve(value).toLowerCase();
const plain = value => value && typeof value === 'object' && !Array.isArray(value);
const fail = (code, message, status = 409) => new BridgeError(code, message, status);
const incomplete = () => fail('RESUME_SCAN_INCOMPLETE', '会话目录尚未完整核对，暂时无法确认可恢复的会话；请稍后重试。');
const short = value => Array.from(String(value).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim()).slice(0, LIMITS.title).join('');

function promptText(message) {
  if (!plain(message) || message.role !== 'user') return '';
  const content = typeof message.content === 'string' ? message.content : Array.isArray(message.content) ?
    message.content.filter(part => plain(part) && part.type === 'text' && typeof part.text === 'string').map(part => part.text).join(' ') : '';
  // Command echoes, hook output and reminders are wrapped in tags; they are not prompts.
  const text = short(content);
  return text && !text.startsWith('<') && !text.startsWith('[Request interrupted') ? text : '';
}

// A first prompt with long pasted text can run past the chunk. Its record starts with
// the prompt, so the readable beginning of that one string is decoded on its own.
function partialPrompt(row) {
  const head = row.slice(0, 600);
  if (!head.includes('"type":"user"') || head.includes('"isSidechain":true')) return '';
  const match = /"message":\{"role":"user","content":(?:"|\[\{"type":"text","text":")((?:[^"\\]|\\.){1,1200})/.exec(row);
  if (!match) return '';
  try { return promptText({ role: 'user', content: JSON.parse('"' + match[1].replace(/\\(u[0-9a-fA-F]{0,3})?$/, '') + '"') }); }
  catch { return ''; }
}

// Identity, project and a short title from the first and last chunk of a log.
function describe(snapshot, sessionId) {
  const ids = new Set();
  let cwd = null, customTitle = '', summary = '', prompt = '', lastPrompt = '', conversation = false;
  for (let index = 0; index < snapshot.parts.length; index++) {
    let chunk = snapshot.parts[index].toString('utf8');
    if (index > 0 && snapshot.tailOffset > 0) chunk = chunk.slice(chunk.indexOf('\n') + 1);
    const rows = chunk.split('\n');
    const cut = index === 0 && snapshot.size > snapshot.parts[0].length ? rows.pop() : '';
    if (cut && !prompt) prompt = partialPrompt(cut);
    for (const row of rows) {
      if (!row.trim()) continue;
      let value;
      try { value = JSON.parse(row); } catch { continue; }
      if (!plain(value)) continue;
      if (typeof value.sessionId === 'string' && UUID.test(value.sessionId)) ids.add(value.sessionId.toLowerCase());
      // The latest working directory wins: a /cd moves the log with the session.
      if (typeof value.cwd === 'string') { try { cwd = metadataAccess.localPath(value.cwd); } catch { /* Ignore invalid paths. */ } }
      if (value.isSidechain === true) continue;
      if (value.type === 'custom-title' && typeof value.customTitle === 'string') customTitle = short(value.customTitle) || customTitle;
      else if (value.type === 'summary' && typeof value.summary === 'string') summary = short(value.summary) || summary;
      else if (value.type === 'assistant') conversation = true;
      else if (value.type === 'user' && value.isMeta !== true && value.isCompactSummary !== true) {
        const text = promptText(value.message);
        if (text) { conversation = true; if (index === 0) prompt ||= text; lastPrompt = text; }
      }
    }
  }
  if (ids.size !== 1 || !ids.has(sessionId)) return null;
  if (prompt) conversation = true;
  return { cwd, conversation, title: customTitle || summary || prompt || lastPrompt || '未命名会话' };
}

// Conversations a running CLI of this account still holds. A record whose
// process cannot be proven gone counts as live, so it is never offered.
async function liveSessions(configDir) {
  const live = new Set(), root = path.join(configDir, 'sessions');
  try { await metadataAccess.directory(root); } catch (error) { if (error.code === 'ENOENT') return live; throw error; }
  const listed = await metadataAccess.listBounded(root, LIMITS.registry);
  if (listed.truncated) throw incomplete();
  for (const entry of listed.entries) {
    if (!entry.isFile() || entry.isSymbolicLink() || !/^\d{1,10}\.json$/.test(entry.name)) continue;
    let value;
    try { value = JSON.parse((await metadataAccess.metadata(path.join(root, entry.name), 65536, { optional: true }))?.parts[0].toString('utf8') ?? 'null'); }
    catch { continue; }
    if (!plain(value) || !UUID.test(value.sessionId || '') || !Number.isSafeInteger(value.pid) || value.pid <= 0) continue;
    try { process.kill(value.pid, 0); live.add(value.sessionId.toLowerCase()); }
    catch (error) { if (error.code !== 'ESRCH') live.add(value.sessionId.toLowerCase()); }
  }
  return live;
}

async function transcriptFiles(configDir) {
  const root = path.join(configDir, 'projects'), files = [];
  try { await metadataAccess.directory(root); } catch (error) { if (error.code === 'ENOENT') return { files, truncated: false }; throw error; }
  const directories = await metadataAccess.listBounded(root, LIMITS.directories);
  if (directories.truncated) throw incomplete();
  let remaining = LIMITS.entries;
  for (const entry of directories.entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    const folder = path.join(root, entry.name);
    try { await metadataAccess.directory(folder); }
    catch (error) { if (error.code === 'ENOENT') continue; throw incomplete(); }
    const listed = await metadataAccess.listBounded(folder, remaining);
    if (listed.truncated) throw incomplete();
    remaining -= listed.entries.length;
    for (const file of listed.entries) {
      if (!file.isFile() || file.isSymbolicLink() || !file.name.endsWith('.jsonl') || !UUID.test(file.name.slice(0, -6))) continue;
      const full = path.join(folder, file.name);
      let stat;
      try { stat = await fs.lstat(full); }
      catch (error) { if (error.code === 'ENOENT') continue; throw incomplete(); }
      if (stat.isFile() && stat.size > 0) files.push({ sessionId: file.name.slice(0, -6).toLowerCase(), file: full, mtimeMs: stat.mtimeMs });
    }
  }
  // Partial enumeration cannot establish either recency or UUID uniqueness.
  return { files, truncated: false };
}

// How the launcher would reopen this project: the default project, or a folder
// on the desktop typed into its project prompt. Anything else is listed only.
async function startProject(cwd, { account, desktopPath, defaultProject, projectSelection }) {
  const source = { id: account, defaultProject, ...(projectSelection === 'existing-desktop' ? { projectArgument: '-ProjectPath' } : {}) };
  const mode = startupProjectMode(source);
  const isDefault = typeof cwd === 'string' && typeof defaultProject === 'string' && canonical(cwd) === canonical(defaultProject);
  if (mode === 'fixed' && !isDefault) return { resumable: false, reason: 'PROJECT_FIXED' };
  try { await metadataAccess.directory(cwd); } catch { return { resumable: false, reason: 'PROJECT_MISSING' }; }
  if (isDefault) return { resumable: true, project: { mode: 'default' } };
  if (typeof desktopPath !== 'string') return { resumable: false, reason: 'PROJECT_OUTSIDE_DESKTOP' };
  const relative = path.relative(desktopPath, cwd);
  if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) return { resumable: false, reason: 'PROJECT_OUTSIDE_DESKTOP' };
  if (mode === 'existing-desktop' && relative.includes(path.sep)) return { resumable: false, reason: 'PROJECT_NOT_TOP_LEVEL' };
  const project = { mode, name: relative.split(path.sep).join('\\') };
  try { selection(source, project, { desktopPath }); } catch { return { resumable: false, reason: 'PROJECT_NAME_UNSUPPORTED' }; }
  return { resumable: true, project };
}

async function listConversations({ account, configDir, desktopPath, defaultProject, projectSelection, exclude = new Set() } = {}) {
  const { files, truncated: scanTruncated } = await transcriptFiles(configDir);
  const live = await liveSessions(configDir);
  // A conversation logged in two project folders is ambiguous; it is not offered.
  const counts = new Map();
  for (const item of files) counts.set(item.sessionId, (counts.get(item.sessionId) || 0) + 1);
  const conversations = [];
  let truncated = scanTruncated, reads = 0;
  for (const item of files.sort((left, right) => right.mtimeMs - left.mtimeMs)) {
    if (counts.get(item.sessionId) !== 1 || exclude.has(item.sessionId) || live.has(item.sessionId)) continue;
    if (conversations.length >= LIMITS.listed || reads >= LIMITS.reads) { truncated = true; break; }
    reads++;
    let described;
    try { described = describe(await metadataAccess.metadata(item.file, LIMITS.chunk, { edges: true }), item.sessionId); }
    catch { continue; }
    if (!described?.conversation || !described.cwd) continue;
    let start = await startProject(described.cwd, { account, desktopPath, defaultProject, projectSelection });
    if (start.project?.mode === 'existing-desktop') {
      try { await prepareSelection({ defaultProject }, { mode: 'existing-desktop', path: described.cwd, desktopPath }); }
      catch (failure) { start = { resumable: false, reason: failure.code === 'START_PROJECT_MISSING' ? 'PROJECT_MISSING' : 'PROJECT_ENVIRONMENT_CHANGE' }; }
    }
    conversations.push({ sessionId: item.sessionId, title: described.title, projectPath: described.cwd,
      projectName: path.win32.basename(described.cwd.replace(/[\\/]+$/, '')) || described.cwd, updatedAt: Math.round(item.mtimeMs),
      ...start });
  }
  return { conversations, truncated };
}

// The exact closed log a blank window in `cwd` may resume. It must be this
// account's only log for that UUID, belong to the same project, and no live
// CLI may hold it; the CLI itself refuses a conversation open elsewhere too.
async function findResumableConversation({ configDir, sessionId, cwd }) {
  if (typeof sessionId !== 'string' || !UUID.test(sessionId)) throw fail('RESUME_TARGET_INVALID', '需要明确的会话编号。', 400);
  const target = sessionId.toLowerCase();
  const matches = (await transcriptFiles(configDir)).files.filter(item => item.sessionId === target);
  if (!matches.length) throw fail('RESUME_CONVERSATION_NOT_FOUND', '没有找到这个会话的原日志。', 404);
  if (matches.length > 1) throw fail('RESUME_CONVERSATION_AMBIGUOUS', '这个会话有多个日志位置，未自动选择。');
  const described = describe(await metadataAccess.metadata(matches[0].file, LIMITS.chunk, { edges: true }), target);
  if (!described?.conversation || !described.cwd) throw fail('RESUME_CONVERSATION_UNCONFIRMED', '这个会话的原日志无法核对。');
  if (canonical(described.cwd) !== canonical(cwd)) throw fail('RESUME_PROJECT_MISMATCH', '这个会话属于其他项目，请在它的项目中新建窗口后恢复。');
  if ((await liveSessions(configDir)).has(target)) throw fail('RESUME_CONVERSATION_OPEN', '这个会话仍在另一个 Claude 窗口中打开。');
  return { file: matches[0].file, cwd: described.cwd };
}

module.exports = { listConversations, findResumableConversation, describeConversation: describe, startProject };
