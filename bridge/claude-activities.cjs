'use strict';

// Public CLI presentation only. Project allowlisted input fields and text-only
// results through bounded sanitization; never inspect reasoning or raw objects.
const { createHash } = require('node:crypto');
const { publicText, publicResult } = require('./claude-public-text.cjs');
const LIMIT = 10000;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const digest = value => createHash('sha256').update(value).digest('hex').slice(0, 32);
const idOf = value => typeof value === 'string' && value.trim() && value.length <= 512 ? value : null;
const statusLabel = value => ({ pending: '等待中', in_progress: '进行中', completed: '已完成', deleted: '已删除' })[value] || '';
const plainField = value => typeof value === 'string' ? value : '';

function timestamp(record) {
  const value = record.timestamp ?? record.message?.timestamp;
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function filePath(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 4096 || /[\u0000-\u001f\u007f-\u009f]/.test(value)) return null;
  const chars = Array.from(value.trim());
  return chars.length > 512 ? chars.slice(0, 511).join('') + '…' : value.trim();
}

function publicTool(block) {
  const tool = typeof block.name === 'string' && /^[A-Za-z0-9_:.\/-]{1,128}$/.test(block.name) ? block.name : 'unknown';
  const name = tool.toLowerCase();
  const input = object(block.input) ? block.input : {};
  let kind = 'tool', title = tool === 'unknown' ? '工具调用' : tool, summary = '工具调用已开始';
  const details = { tool, publicSource: 'claude-cli' };
  let operation = null, selectedPath = null;
  let description = typeof input.description === 'string' ? input.description : '';
  if (['bash', 'powershell'].includes(name)) {
    title = name === 'powershell' ? '执行 PowerShell' : '执行命令'; summary = '命令调用已开始';
    const command = publicText(input.command, 4000);
    if (command.text) { details.command = command.text; details.commandTruncated = command.truncated; }
  }
  else if (name === 'read') { title = '读取文件'; summary = '文件读取调用已开始'; }
  else if (name === 'write') {
    kind = 'file-change'; title = '写入文件'; summary = '请求写入文件（可能新增或覆盖）';
    operation = 'write'; selectedPath = filePath(input.file_path);
  } else if (['edit', 'multiedit', 'notebookedit'].includes(name)) {
    kind = 'file-change'; title = '修改文件'; summary = '请求修改文件';
    operation = 'update'; selectedPath = filePath(name === 'notebookedit' ? input.notebook_path : input.file_path);
  } else if (['str_replace_based_edit_tool', 'str_replace_editor'].includes(name)) {
    if (input.command === 'create') {
      kind = 'file-change'; title = '新增文件'; summary = '请求新增文件'; operation = 'add'; selectedPath = filePath(input.path);
    } else if (['str_replace', 'insert', 'undo_edit'].includes(input.command)) {
      kind = 'file-change'; title = '修改文件'; summary = '请求修改文件'; operation = 'update'; selectedPath = filePath(input.path);
    } else if (input.command === 'view') { title = '读取文件'; summary = '文件读取调用已开始'; }
  } else if (['agent', 'task', 'taskoutput', 'taskstop'].includes(name)) {
    kind = 'subagent';
    title = name === 'taskoutput' ? '读取子代理结果' : name === 'taskstop' ? '请求结束子代理' : '子代理调用';
    summary = name === 'taskoutput' ? '请求读取子代理结果' : name === 'taskstop' ? '请求结束子代理调用' : '子代理调用已开始';
  } else if (name === 'websearch') { title = '搜索网页'; description ||= typeof input.query === 'string' ? '搜索：' + input.query : ''; }
  else if (name === 'toolsearch') { title = '查找工具'; description ||= typeof input.query === 'string' ? '查找：' + input.query : ''; }
  else if (name === 'webfetch') { title = '读取网页'; description ||= typeof input.url === 'string' ? input.url : ''; }
  else if (name === 'sendmessage') {
    title = '发送代理消息';
    const recipient = plainField(input.to) || plainField(input.recipient);
    const content = plainField(input.message) || plainField(input.content), visibleInput = publicText(content, 4000);
    description = [recipient ? '发给 ' + recipient : '', plainField(input.summary) || content].filter(Boolean).join('\n') || description;
    if (visibleInput.text) {
      details.inputText = visibleInput.text; details.inputLabel = '代理消息内容'; details.inputTruncated = visibleInput.truncated;
    }
  }
  else if (name === 'listagents') { title = '查看子代理'; summary = '查看当前子代理状态'; }
  else if (name === 'taskcreate') {
    title = '创建任务';
    description = [plainField(input.subject), plainField(input.activeForm), plainField(input.description)].filter(Boolean).join('\n');
  }
  else if (name === 'taskupdate') {
    title = '更新任务';
    description = [[plainField(input.subject), plainField(input.taskId) ? '任务 ' + input.taskId : '',
      statusLabel(input.status)].filter(Boolean).join(' · '), plainField(input.activeForm), plainField(input.description)].filter(Boolean).join('\n');
  } else if (name === 'todowrite') {
    title = '更新任务清单';
    if (Array.isArray(input.todos)) description = input.todos.slice(0, 50).flatMap(todo => {
      if (!object(todo)) return [];
      const text = plainField(todo.content) || plainField(todo.activeForm);
      return text ? [(statusLabel(todo.status) ? statusLabel(todo.status) + ' · ' : '') + text] : [];
    }).join('\n');
  } else if (name === 'tasklist') { title = '查看任务列表'; summary = '读取任务列表'; }
  else if (name === 'taskget') { title = '查看任务'; description ||= typeof input.taskId === 'string' ? '任务 ' + input.taskId : ''; }
  else if (name === 'grep') { title = '搜索文件内容'; description ||= typeof input.pattern === 'string' ? '搜索：' + input.pattern : ''; }
  else if (name === 'glob') { title = '查找文件'; description ||= typeof input.pattern === 'string' ? input.pattern : ''; }
  if (!description) {
    const target = selectedPath || (['read'].includes(name) ? filePath(input.file_path) : null) ||
      (['str_replace_based_edit_tool', 'str_replace_editor'].includes(name) && input.command === 'view' ? filePath(input.path) : null);
    if (target) description = target;
  }
  if (selectedPath && operation) details.files = [{ path: selectedPath, operation }];
  const visible = publicText(description, 800);
  if (visible.text) {
    details.description = visible.text; details.descriptionTruncated = visible.truncated;
    summary = publicText(visible.text, 500).text;
  } else if (details.command) summary = publicText(details.command, 500).text;
  else if (tool !== 'unknown' && summary === '工具调用已开始') summary = title + '已开始';
  return { kind, title, summary, details,
    background: ['agent', 'task'].includes(name) && input.run_in_background === true };
}

function toolCandidate(id, entry, status, time, summary, durationMs) {
  const candidate = { activityId: 'cla_' + digest('tool\0' + id), kind: entry.kind, title: entry.title,
    status, summary, details: { ...entry.details, ...(entry.details.files ? { files: entry.details.files.map(file => ({ ...file })) } : {}) }, timestamp: time };
  if (Number.isFinite(durationMs) && durationMs >= 0) candidate.durationMs = durationMs;
  return candidate;
}

function createClaudeActivityNormalizer() {
  // Only bounded public projections and timestamps are retained, never a raw
  // input/result object or hidden reasoning block.
  const tools = new Map();
  const thinking = new Set();
  function remember(map, key, value) {
    map.set(key, value);
    if (map.size > LIMIT) map.delete(map.keys().next().value);
  }
  return Object.freeze({
    normalize(record) {
      if (!object(record) || record.isSidechain === true || record.isMeta === true ||
          !['assistant', 'user'].includes(record.type) || !object(record.message) ||
          (record.message.role && record.message.role !== record.type) || !Array.isArray(record.message.content)) return [];
      const output = [];
      const time = timestamp(record);
      for (const [index, block] of record.message.content.entries()) {
        if (!object(block)) continue;
        if (record.type === 'assistant' && ['thinking', 'redacted_thinking'].includes(block.type)) {
          const messageId = idOf(record.message.id) || idOf(record.uuid) || idOf(record.id);
          const identity = digest(JSON.stringify(['thinking', messageId, messageId ? null : time, index]));
          if (thinking.has(identity)) continue;
          thinking.add(identity);
          if (thinking.size > LIMIT) thinking.delete(thinking.values().next().value);
          // A stored complete content block is evidence of completed thinking,
          // not a reliable live-start event or a source of public reasoning.
          output.push({ activityId: 'cla_' + identity, kind: 'thinking', title: '思考', status: 'completed',
            summary: '思考完成', details: {}, timestamp: time });
          continue;
        }
        if (record.type === 'assistant' && block.type === 'tool_use') {
          const id = idOf(block.id);
          if (!id || tools.has(id)) continue;
          const entry = { ...publicTool(block), startedAt: time, resultSeen: false };
          remember(tools, id, entry);
          output.push(toolCandidate(id, entry, 'started', time, entry.summary));
          continue;
        }
        if (record.type === 'user' && block.type === 'tool_result') {
          const id = idOf(block.tool_use_id);
          if (!id || tools.get(id)?.resultSeen) continue;
          const entry = tools.get(id) || { kind: 'tool', title: '工具调用', details: { publicSource: 'claude-cli' }, startedAt: null, background: false };
          const failed = block.is_error === true;
          const status = failed ? 'failed' : entry.background ? 'started' : 'completed';
          let summary = failed ? '工具调用失败' : '工具调用已返回';
          if (entry.kind === 'file-change') summary = failed ? '文件变更调用失败' : '文件变更调用已返回';
          if (entry.kind === 'subagent') summary = failed ? '子代理调用失败' : entry.background
            ? '后台启动调用已返回；子代理完成状态未提供' : '子代理调用已返回';
          const visible = publicResult(block.content);
          const details = { ...entry.details };
          if (visible.text) {
            details.output = visible.text; details.outputTruncated = visible.truncated;
            if (!entry.background) summary = publicText((failed ? '失败：' : '结果：') + visible.text.replace(/\s+/g, ' '), 500).text;
          }
          const elapsed = entry.startedAt && time ? Date.parse(time) - Date.parse(entry.startedAt) : undefined;
          remember(tools, id, { ...entry, resultSeen: true });
          output.push(toolCandidate(id, { ...entry, details }, status, time, summary, elapsed));
        }
      }
      return output;
    },
    clear() { tools.clear(); thinking.clear(); }
  });
}

// A one-record convenience function; a reader should retain a normalizer so
// results can use metadata from the matching tool_use in that same transcript.
function normalizeClaudeActivities(record) { return createClaudeActivityNormalizer().normalize(record); }

module.exports = Object.freeze({ createClaudeActivityNormalizer, normalizeClaudeActivities });
