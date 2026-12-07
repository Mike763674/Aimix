'use strict';

// The handoff summary of one conversation: a Markdown file the next AI reads
// before it continues the work. It is cut mechanically from the public events
// the bridge already holds for that conversation. No model is called, and
// nothing is read from or written to an account's own directory. Every part has
// a byte limit, and whatever is cut says so in place.
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { BridgeError } = require('./errors.cjs');
const { isClaudeInstallationPath } = require('./claude-profile.cjs');

const MAX_BYTES = 64 * 1024;
const LIMITS = Object.freeze({ firstMessage: 8 * 1024, userMessage: 3 * 1024, userMessages: 5, reply: 8 * 1024, replies: 3,
  activity: 300, activities: 15, changedFiles: 30, changedFile: 300, activityFiles: 50, tasks: 3 * 1024,
  gitFiles: 40, gitFile: 240, gitStat: 3 * 1024, gitCommits: 5, gitCommit: 240, note: 1024 });
const STATUS = Object.freeze({ idle: '空闲', busy: '正在工作', waiting: '等待用户在终端里处理', unknown: '未确认' });
const ACTIVITY_STATUS = Object.freeze({ started: '进行中', running: '进行中', completed: '已完成', failed: '失败', interrupted: '已中断' });
const FILE_OPERATIONS = Object.freeze({ add: '新增', write: '写入', update: '修改', delete: '删除' });
// The title a result record carries when it does not know which call it answers.
const GENERIC_TITLE = '工具调用';
const fail = (code, message, status = 409) => new BridgeError(code, message, status);
const bytes = text => Buffer.byteLength(text, 'utf8');
const pad = value => String(value).padStart(2, '0');
// Local wall-clock time of this computer, the same clock the user reads.
const stamp = date => date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate()) + ' ' +
  pad(date.getHours()) + ':' + pad(date.getMinutes()) + ':' + pad(date.getSeconds());
const when = value => { const date = new Date(value); return Number.isFinite(date.getTime()) ? stamp(date).slice(0, 16) : '时间未知'; };
// One line of plain text: control characters and line breaks become spaces.
const line = value => String(value ?? '').replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim();

// Cuts on code point boundaries. A long text keeps its beginning and its end:
// the task is usually stated first and the latest state comes last.
function clipParts(value, maxBytes) {
  const text = String(value ?? '');
  if (bytes(text) <= maxBytes) return { text, truncated: false };
  const chars = Array.from(text), head = [], tail = [];
  const marker = count => '\n…（中间省略约 ' + count + ' 字，已截断）…\n';
  const budget = Math.max(0, maxBytes - bytes(marker(chars.length)));
  let used = 0, start = 0, end = chars.length;
  // Alternate so that both ends get about half of the budget. The tail is
  // collected backwards and reversed once (unshift would be quadratic).
  while (start < end) {
    const fromHead = head.length <= tail.length, char = fromHead ? chars[start] : chars[end - 1], size = bytes(char);
    if (used + size > budget) break;
    used += size;
    if (fromHead) { head.push(char); start++; } else { tail.push(char); end--; }
  }
  const parts = { head: head.join(''), marker: marker(end - start), tail: tail.reverse().join('') };
  return { text: parts.head + parts.marker + parts.tail, truncated: true, parts };
}
function clip(value, maxBytes) {
  const { text, truncated } = clipParts(value, maxBytes);
  return { text, truncated };
}

// The last guard on a whole summary. A cut inside a quoted block would leave
// its fence open, and everything after the marker would render as that block;
// the fence is closed before the marker and reopened after it instead.
const FENCE_OPEN = /^(~{4,})text$/, FENCE_CLOSE = /^~{4,}$/;
function openFenceAtEnd(text) {
  let open = null;
  for (const row of text.split('\n')) {
    if (open) { if (row === open) open = null; }
    else { const matched = FENCE_OPEN.exec(row); if (matched) open = matched[1]; }
  }
  return open;
}
// Whether a text cut from the middle of a document starts inside a block:
// it then meets a closing fence before any opening one.
function startsInsideFence(text) {
  for (const row of text.split('\n')) {
    if (FENCE_OPEN.test(row)) return false;
    if (FENCE_CLOSE.test(row)) return true;
  }
  return false;
}
function clipMarkdown(markdown, maxBytes) {
  const clipped = clipParts(markdown, Math.max(0, maxBytes - 64));
  if (!clipped.truncated) return clipped.text;
  const { head, marker, tail } = clipped.parts;
  const open = openFenceAtEnd(head);
  const reopen = startsInsideFence(tail);
  const fence = open || (reopen ? /^~{4,}$/m.exec(tail)?.[0] : null);
  return head + (open ? '\n' + open : '') + marker + (reopen && fence ? fence + 'text\n' : '') + tail;
}

function clipLine(value, maxBytes) {
  const text = line(value);
  if (bytes(text) <= maxBytes) return text;
  const chars = Array.from(text), kept = [];
  let used = bytes('…');
  for (const char of chars) { const size = bytes(char); if (used + size > maxBytes) break; used += size; kept.push(char); }
  return kept.join('') + '…';
}

// The text is quoted verbatim inside a fence no line of it can close.
function fenced(text) {
  let longest = 3;
  for (const match of String(text).matchAll(/~{3,}/g)) longest = Math.max(longest, match[0].length);
  const fence = '~'.repeat(longest + 1);
  return fence + 'text\n' + String(text).replace(/\r\n?/g, '\n') + '\n' + fence;
}

// Command echoes, hook output, reminders and interruption markers are written
// into a Claude log as user records; they are not something the user asked for.
function userPrompt(event) {
  if (event?.type !== 'message' || event.role !== 'user' || typeof event.text !== 'string') return false;
  const text = event.text.trim();
  return Boolean(text) && !/^<(?:command-(?:name|message|args)|local-command-[a-z]+|system-reminder|task-notification|bash-(?:input|stdout|stderr)|user-prompt-submit-hook)[\s>]/.test(text) &&
    !text.startsWith('[Request interrupted') && !text.startsWith('Caveat: The messages below were generated by the user while running local commands');
}

// The files one file-editing call named, as the public activity lists them.
function activityFiles(details) {
  const files = [];
  for (const file of Array.isArray(details.files) ? details.files.slice(0, LIMITS.activityFiles) : []) {
    const name = typeof file?.path === 'string' ? line(file.path) : '';
    if (name) files.push({ path: name, operation: Object.hasOwn(FILE_OPERATIONS, file.operation) ? file.operation : null });
  }
  return files;
}

function collect(events) {
  const users = [], replies = [], activities = new Map();
  let tasks = null;
  for (const event of Array.isArray(events) ? events : []) {
    if (!event || typeof event !== 'object') continue;
    if (userPrompt(event)) users.push(event);
    else if (event.type === 'message' && event.role === 'assistant' && typeof event.text === 'string' && event.text.trim()) replies.push(event);
    else if (event.type === 'activity' && event.activity && typeof event.activity === 'object' && typeof event.activity.id === 'string') {
      const activity = event.activity;
      if (activity.kind === 'thinking') continue;
      const details = activity.details && typeof activity.details === 'object' ? activity.details : {};
      const previous = activities.get(activity.id);
      // What it was doing is what the call itself named, kept from its first
      // record. A later record of the same activity only replaces its state.
      const named = activityFiles(details);
      const subject = previous?.subject || line(details.description) || line(details.command) ||
        (named.length ? named[0].path + (named.length > 1 ? ' 等 ' + named.length + ' 个文件' : '') : '');
      // The state text always belongs to the latest record, so a finished
      // activity never keeps "started" wording. Text made from a tool's output
      // is left out: the summary names what was done, not what came back.
      const state = typeof details.output === 'string' ? '' : line(activity.summary);
      const title = line(activity.title);
      const files = previous?.files.length ? previous.files : named;
      activities.delete(activity.id);
      activities.set(activity.id, { kind: previous?.kind === 'file-change' ? 'file-change' : activity.kind, status: activity.status, subject, state, files,
        title: (!title || title === GENERIC_TITLE) && previous?.title ? previous.title : title || GENERIC_TITLE, timestamp: event.timestamp });
      if (String(details.tool || '').toLowerCase() === 'todowrite' && typeof details.description === 'string' && details.description.trim()) {
        tasks = { text: details.description, truncated: details.descriptionTruncated === true, timestamp: event.timestamp };
      }
    }
  }
  // A turn that simply started or finished is not a tool activity. One that
  // failed or was interrupted is kept: it says where the previous AI stopped.
  const listed = [...activities.values()].filter(item => item.kind !== 'task' || ['failed', 'interrupted'].includes(item.status));
  return { users, replies, activities: listed, activityCount: listed.length, tasks };
}

// Runs of identical lines become one line with a count, so repeated calls that
// say nothing new do not push the informative ones out of the list.
function activityRows(activities, sourceFolder) {
  const rows = [];
  for (const item of activities) {
    // A call on one file in an AI's own account folders does not name it.
    const subject = item.subject && path.isAbsolute(item.subject) && accountFile(item.subject, sourceFolder) ? 'AI 账号目录里的文件（不列出）' : item.subject;
    const text = clipLine(item.title + ' · ' + (ACTIVITY_STATUS[item.status] || '状态未知') + (subject || item.state ? ' · ' + (subject || item.state) : ''), LIMITS.activity);
    const last = rows.at(-1);
    if (last && last.text === text) { last.count++; last.until = item.timestamp; }
    else rows.push({ text, count: 1, since: item.timestamp, until: item.timestamp });
  }
  return rows;
}

// A file inside the project is written relative to the project folder named at
// the top of the summary; any other path is kept exactly as recorded.
// '..' alone or as the first segment leaves the folder; a child named '..foo' does not.
const leaves = relative => relative === '..' || /^\.\.[\\/]/.test(relative) || path.isAbsolute(relative);

function projectRelative(file, projectPath) {
  if (!path.isAbsolute(file) || !path.isAbsolute(projectPath)) return file;
  const relative = path.relative(projectPath, file);
  return relative && !leaves(relative) ? relative : file;
}

const sameFolder = (left, right) => typeof left === 'string' && typeof right === 'string' &&
  path.resolve(left).replace(/[\\/]+$/, '').toLowerCase() === path.resolve(right).replace(/[\\/]+$/, '').toLowerCase();
function insideFolder(file, folder) {
  if (!path.isAbsolute(file) || typeof folder !== 'string' || !path.isAbsolute(folder)) return false;
  const relative = path.relative(folder, file);
  return !relative || !leaves(relative);
}
// A file inside an AI's own installation or account folders (its settings or
// memory, for example) is not named to the next AI, which must not read another
// account's folders. The folder the previous AI's window ran in is the user's
// working folder and stays listed.
const accountFile = (file, sourceFolder) => isClaudeInstallationPath(file) && !insideFolder(file, sourceFolder);

// Every file a file-editing call named, once, in the order of its last change.
// A call that failed is left out. Files changed by a command are not known here.
function changedFiles(activities) {
  const files = new Map();
  for (const item of activities) {
    if (item.status === 'failed') continue;
    for (const file of item.files) {
      const key = process.platform === 'win32' ? file.path.toLowerCase() : file.path;
      files.delete(key);
      files.set(key, { path: file.path, operation: file.operation, timestamp: item.timestamp });
    }
  }
  return [...files.values()];
}

function gitSection(changes) {
  if (!changes || changes.available !== true) return ['没有读到项目的 git 状态' + (changes?.errorCode ? '（' + line(changes.errorCode).slice(0, 80) + '）' : '') + '。请自己运行 `git status` 核对。'];
  if (changes.repository !== true) return ['这个项目文件夹不是 git 仓库，没有可以比对的改动记录。请直接查看文件。'];
  const files = Array.isArray(changes.files) ? changes.files : [], out = [];
  out.push('- 分支：' + (clipLine(changes.branch, 200) || '未知'));
  out.push('- 有未提交改动的文件：' + files.length + (changes.filesTruncated ? '+' : '') + ' 个' + (files.length ? '' : '（工作区干净）'));
  if (files.length) {
    const listed = files.slice(0, LIMITS.gitFiles).map(file => clipLine(String(file.status || '  ') + ' ' + (file.from ? file.from + ' -> ' : '') + file.path, LIMITS.gitFile));
    if (files.length > listed.length || changes.filesTruncated) listed.push('…（还有文件未列出，已截断）');
    out.push('', '`git status` 的文件列表（两位状态码，与 `git status --short` 相同）：', '', fenced(listed.join('\n')));
  }
  const diff = typeof changes.diff === 'string' ? changes.diff : '';
  // `git diff --stat --patch` prints the statistics first; the patches are left out.
  const cut = diff.search(/^diff --git /m), stat = (cut < 0 ? diff : diff.slice(0, cut)).trim();
  if (stat) {
    const clipped = clip(stat, LIMITS.gitStat);
    out.push('', '改动统计（相对最近一次提交）：', '', fenced(clipped.text));
  }
  // A clean working tree says nothing about what was just done; the latest
  // commits of the current branch do.
  const commits = (Array.isArray(changes.commits) ? changes.commits : []).filter(item => item && typeof item.hash === 'string' && /^[0-9a-f]{4,40}$/.test(item.hash))
    .slice(0, LIMITS.gitCommits).map(item => clipLine(item.hash + ' ' + when(item.time) + ' ' + line(item.subject), LIMITS.gitCommit));
  if (commits.length) out.push('', '当前分支最近的提交（最多 ' + LIMITS.gitCommits + ' 条，最新的在前）：', '', fenced(commits.join('\n')));
  return out;
}

// source: { label, statusAtTransfer, stopRequested, effortLevel, projectPath, window }
//   projectPath is the folder the previous AI's window ran in.
// project: { path, inferred } — the project the work is in, when that is not
//   the folder the window ran in (inferred from the records by AImix).
// target: { label }
function buildSummary({ source, target, project = null, events, changes, note = '', createdAt = Date.now(), droppedEvents = 0 } = {}) {
  if (!source || typeof source.label !== 'string' || typeof source.projectPath !== 'string' || !target || typeof target.label !== 'string') {
    throw fail('TRANSFER_SUMMARY_INVALID', '交接摘要缺少来源或目标信息。', 400);
  }
  const projectPath = typeof project?.path === 'string' && project.path ? project.path : source.projectPath;
  const elsewhere = !sameFolder(projectPath, source.projectPath);
  const { users, replies, activities, activityCount, tasks } = collect(events);
  const first = users[0] || null;
  if (!first) throw fail('TRANSFER_SOURCE_EMPTY', '这个对话里还没有用户消息，没有可以转交的任务。');
  let truncated = false;
  const quote = (text, limit) => { const clipped = clip(text, limit); truncated ||= clipped.truncated; return fenced(clipped.text); };
  // Hour and minute for the day of the transfer; an earlier day also names its date.
  const today = stamp(new Date(createdAt)).slice(0, 10);
  const clock = value => { const text = when(value); return text.startsWith(today) ? text.slice(11) : text.length === 16 ? text.slice(5) : text; };
  const out = [];
  out.push('# AImix 任务交接摘要', '',
    '> 这份摘要由 AImix 按固定规则从上一个 AI 的对话记录里摘取，没有经过任何模型改写或总结。超出长度的部分已截断，并在原处注明。', '',
    '## 基本信息', '',
    '- 转交时间：' + stamp(new Date(createdAt)),
    '- 来源入口：' + clipLine(source.label, 200) + (source.window ? '（窗口 ' + clipLine(source.window, 40) + '）' : ''),
    '- 接手入口：' + clipLine(target.label, 200),
    '- 项目路径：`' + clipLine(projectPath, 1024) + '`' + (elsewhere && project?.inferred === true ? '（AImix 根据上一个 AI 读写过的文件推断）' : ''),
    ...(elsewhere ? ['- 上一个 AI 的窗口开在：`' + clipLine(source.projectPath, 1024) + '`（不在项目里；它用完整路径操作项目文件）'] : []),
    '- 转交时来源的状态：' + (STATUS[source.statusAtTransfer] || STATUS.unknown) + (source.stopRequested ? '（转交前已请求它停止）' : ''),
    '- 来源的思考强度：' + (clipLine(source.effortLevel, 40) || '未知'),
    '- 对话规模：用户消息 ' + users.length + ' 条，AI 回复 ' + replies.length + ' 条，工具活动 ' + activityCount + ' 项', '',
    '## 接手须知', '',
    '1. 先完整读完这份摘要，再到上面的项目路径下用 `git status` 和实际文件核对项目现状。摘要是转交那一刻的记录，磁盘上的文件才是准的。',
    '2. 已经完成的部分不要重做。',
    '3. 拿不准的地方先问用户，不要猜。',
    '4. 上一个 AI 的完整对话记录不在你的环境里。不要去读其他账号的配置目录；需要更多背景就问用户。',
    '5. 下一节如果有用户的补充说明，那是用户对这次转交的直接要求；它和记录里更早的要求不一致时，以补充说明为准。', '',
    '## 用户的补充说明', '');
  const extra = String(note || '').trim();
  out.push(extra ? quote(extra, LIMITS.note) : '（用户没有填写补充说明。）', '');
  out.push('## 最初的任务（这个对话的第一条用户消息）', '', '时间：' + when(first.timestamp), '', quote(first.text, LIMITS.firstMessage), '');
  if (Number.isSafeInteger(droppedEvents) && droppedEvents > 0) {
    // The session keeps only its newest events in memory; its first user
    // prompt is kept aside, so the section above is still the original task.
    truncated = true;
    out.push('（这个对话较早的 ' + droppedEvents + ' 条记录超出电脑端为每个对话保留的上限，没有进入这份摘要；上面的第一条用户消息是单独保留的原文。）', '');
  }
  const recent = users.slice(1).slice(-LIMITS.userMessages);
  out.push('## 最近的用户消息（最多 ' + LIMITS.userMessages + ' 条，按时间先后，不含上面的第一条）', '');
  if (!recent.length) out.push('（除第一条外没有其他用户消息。）', '');
  recent.forEach((event, index) => out.push('### 用户消息 ' + (index + 1) + ' · ' + when(event.timestamp), '', quote(event.text, LIMITS.userMessage), ''));
  const latest = replies.slice(-LIMITS.replies);
  out.push('## 上一个 AI 最近的回复（最多 ' + LIMITS.replies + ' 条正文，按时间先后）', '');
  if (!latest.length) out.push('（上一个 AI 还没有留下正文回复。）', '');
  latest.forEach((event, index) => out.push('### 回复 ' + (index + 1) + ' · ' + when(event.timestamp), '', quote(event.text, LIMITS.reply), ''));
  const tools = activityRows(activities, source.projectPath).slice(-LIMITS.activities);
  out.push('## 最近的工具活动（最多 ' + LIMITS.activities + ' 行，按时间先后；连续相同的合并成一行）', '');
  if (!tools.length) out.push('（记录里没有工具活动。）');
  for (const row of tools) {
    out.push('- ' + clock(row.since) + ' ' + row.text + (row.count > 1 ? '（连续 ' + row.count + ' 项，到 ' + clock(row.until) + '）' : ''));
  }
  out.push('');
  const all = changedFiles(activities), edited = all.filter(file => !accountFile(file.path, source.projectPath));
  const withheld = all.length - edited.length, shown = edited.slice(-LIMITS.changedFiles);
  out.push('## 上一个 AI 改动过的文件（最多 ' + LIMITS.changedFiles + ' 个，按最后一次改动的时间先后）', '');
  if (!shown.length) out.push('（记录里没有通过文件编辑工具做的改动。用命令改动的文件不在记录里，以 git 状态和实际文件为准。）');
  else {
    out.push('只包含通过文件编辑工具做的改动，共 ' + edited.length + ' 个文件' + (edited.length > shown.length ? '，较早的 ' + (edited.length - shown.length) + ' 个没有列出' : '') +
      '；项目文件夹里的文件写的是相对项目路径的位置。用命令改动的文件不在这里，以 git 状态和实际文件为准。', '');
    for (const file of shown) {
      out.push('- ' + clock(file.timestamp) + ' ' + (FILE_OPERATIONS[file.operation] || '改动') + ' `' + clipLine(projectRelative(file.path, projectPath), LIMITS.changedFile) + '`');
    }
  }
  if (withheld) out.push('', '（另有 ' + withheld + ' 个文件在上一个 AI 自己的安装或账号目录里，按规定不列出，也不要去读。）');
  out.push('');
  if (tasks) {
    out.push('## 任务清单（记录里最新的一份，更新于 ' + when(tasks.timestamp) + '）', '', quote(tasks.text, LIMITS.tasks), '');
    if (tasks.truncated) { truncated = true; out.push('（这份清单在原记录里已经被截断。）', ''); }
  }
  out.push('## 项目当前的 git 状态', '', ...gitSection(changes), '');
  let markdown = out.join('\n');
  // The per-part limits keep the total under the cap; this is the last guard.
  if (bytes(markdown) > MAX_BYTES) { markdown = clipMarkdown(markdown, MAX_BYTES - 64) + '\n'; truncated = true; }
  return { markdown, bytes: bytes(markdown), truncated, counts: { userMessages: users.length, replies: replies.length, activities: activityCount } };
}

async function plainDirectory(directory) {
  const metadata = await fs.lstat(directory);
  const real = await fs.realpath(directory), normalized = path.resolve(directory);
  if (!metadata.isDirectory() || metadata.isSymbolicLink() || (process.platform === 'win32' ? real.toLowerCase() !== normalized.toLowerCase() : real !== normalized)) {
    throw fail('TRANSFER_SUMMARY_FOLDER_UNSAFE', '摘要目录不是普通文件夹，未写入摘要。');
  }
}

function summaryName(createdAt, conversationId) {
  const date = new Date(createdAt);
  const short = String(conversationId || '').toLowerCase().replace(/[^a-f0-9]/g, '').slice(0, 8) || '00000000';
  return date.getFullYear() + pad(date.getMonth() + 1) + pad(date.getDate()) + '-' + pad(date.getHours()) + pad(date.getMinutes()) + pad(date.getSeconds()) + '-' + short;
}

// Written once under <attachments>\transfer and never replaced or deleted here.
async function writeSummary({ root, markdown, createdAt = Date.now(), conversationId } = {}) {
  if (typeof root !== 'string' || !path.isAbsolute(root) || typeof markdown !== 'string' || !markdown || bytes(markdown) > MAX_BYTES) {
    throw fail('TRANSFER_SUMMARY_INVALID', '交接摘要内容或位置无效，未写入。', 400);
  }
  const directory = path.join(root, 'transfer'), content = Buffer.from(markdown, 'utf8');
  try {
    await fs.mkdir(root, { recursive: true }); await plainDirectory(root);
    await fs.mkdir(directory).catch(error => { if (error.code !== 'EEXIST') throw error; }); await plainDirectory(directory);
  } catch (error) {
    if (error instanceof BridgeError) throw error;
    throw fail('TRANSFER_SUMMARY_WRITE_FAILED', '未能准备摘要目录，摘要没有写入。', 500);
  }
  const base = summaryName(createdAt, conversationId);
  for (let attempt = 0; attempt < 50; attempt++) {
    const file = path.join(directory, base + (attempt ? '-' + attempt : '') + '.md');
    let handle;
    try { handle = await fs.open(file, 'wx', 0o600); }
    catch (error) { if (error.code === 'EEXIST') continue; throw fail('TRANSFER_SUMMARY_WRITE_FAILED', '交接摘要未能写入。', 500); }
    try { await handle.writeFile(content); await handle.sync(); }
    catch { await handle.close().catch(() => {}); await fs.unlink(file).catch(() => {}); throw fail('TRANSFER_SUMMARY_WRITE_FAILED', '交接摘要未能写入。', 500); }
    await handle.close();
    return { path: file, name: path.basename(file), bytes: content.length, sha256: crypto.createHash('sha256').update(content).digest('hex') };
  }
  throw fail('TRANSFER_SUMMARY_WRITE_FAILED', '交接摘要未能写入。', 500);
}

// A retry reuses a summary only while the file is exactly what was written.
async function verifySummary(summary) {
  if (!summary || typeof summary.path !== 'string' || !path.isAbsolute(summary.path) || !/^[a-f0-9]{64}$/.test(summary.sha256 || '')) return false;
  try {
    const metadata = await fs.lstat(summary.path);
    if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.nlink !== 1 || metadata.size > MAX_BYTES) return false;
    await plainDirectory(path.dirname(summary.path));
    return crypto.createHash('sha256').update(await fs.readFile(summary.path)).digest('hex') === summary.sha256;
  } catch { return false; }
}

module.exports = { buildSummary, writeSummary, verifySummary, clip, clipLine, clipMarkdown, userPrompt, MAX_BYTES, LIMITS };
