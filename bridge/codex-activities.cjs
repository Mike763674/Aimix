'use strict';

// Pure presentation metadata. Never execute tool input or return command text,
// prompts, tool output, diffs, file contents, or reasoning content.
const { createHash } = require('node:crypto');
const ACTIVITY_KINDS = Object.freeze(['thinking', 'tool', 'file-change', 'subagent', 'task']);
const MAX_FILES = 50;
const MAX_AGENTS = 16;
const AGENT_STATES = new Set(['started', 'running', 'pending', 'waiting', 'interacted', 'completed', 'failed', 'interrupted', 'closed']);
const normalizeType = value => typeof value === 'string' ? value.replace(/[_-]/g, '').toLowerCase() : '';
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function label(value, max = 120) {
  if (typeof value !== 'string') return null;
  const clean = value.slice(0, max * 2).replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
  if (!clean) return null;
  const chars = Array.from(clean);
  return chars.length > max ? chars.slice(0, max - 1).join('') + '…' : clean;
}

function identifier(...values) {
  for (const value of values) {
    const result = label(value, 256);
    if (result) return result;
  }
  return null;
}

function numeric(value) {
  if (typeof value === 'string' && /^\d+(?:\.\d+)?$/.test(value)) value = Number(value);
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function iso(value) {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function unpack(record) {
  if (!object(record) || !object(record.payload)) return null;
  const payload = record.payload;
  if (record.type === 'response_item') return { record, payload, item: payload, phase: null, family: 'response' };
  if (record.type !== 'event_msg') return null;
  const type = normalizeType(payload.type);
  if ((type === 'itemstarted' || type === 'itemcompleted') && object(payload.item)) {
    return { record, payload, item: payload.item, phase: type === 'itemstarted' ? 'started' : 'completed', family: 'item' };
  }
  if (['taskstarted', 'taskcomplete', 'taskcompleted', 'taskinterrupted', 'turnaborted', 'agentreasoning', 'reasoning'].includes(type)) {
    return { record, payload, item: payload, phase: type === 'taskstarted' ? 'started' : 'completed', family: 'event' };
  }
  return null;
}

function toolName(item) {
  const name = identifier(item.name, item.tool_name, item.tool);
  if (!name) return null;
  const namespace = identifier(item.namespace, item.server);
  return label(namespace && !name.includes('.') ? `${namespace}.${name}` : name);
}

function isOuterBatchCall(record) {
  const context = unpack(record);
  if (!context || !['functioncall', 'customtoolcall'].includes(normalizeType(context.item.type))) return false;
  if (toolName(context.item) === 'functions.exec') return true;
  // Codex 0.164 records the functions.exec batch as an unqualified custom tool
  // named "exec". Do not generalize this to ordinary function calls or another
  // explicitly named namespace's exec tool.
  return normalizeType(context.item.type) === 'customtoolcall' && context.item.name === 'exec' &&
    !identifier(context.item.namespace, context.item.server);
}

function eventTime(context) {
  return iso(context.record.timestamp) || iso(context.payload.timestamp) ||
    iso(numeric(context.payload.completed_at_ms)) || iso(numeric(context.payload.started_at_ms));
}

function duration(context) {
  const item = context.item;
  let value = numeric(item.durationMs ?? item.duration_ms ?? context.payload.durationMs ?? context.payload.duration_ms);
  if (value === null && object(item.duration)) {
    const seconds = numeric(item.duration.secs ?? item.duration.seconds);
    const nanos = numeric(item.duration.nanos ?? item.duration.nanoseconds ?? 0);
    if (seconds !== null && nanos !== null && nanos < 1e9) value = seconds * 1000 + nanos / 1e6;
  }
  if (value === null) {
    const start = numeric(context.payload.started_at_ms);
    const end = numeric(context.payload.completed_at_ms);
    if (start !== null && end !== null && end >= start) value = end - start;
  }
  return value !== null && Number.isSafeInteger(Math.round(value)) ? Math.round(value) : undefined;
}

function statusValue(value) {
  return normalizeType(object(value) ? value.type ?? value.status : value);
}

function explicitStatus(item, fallback) {
  const status = statusValue(item.status);
  if (['failed', 'error', 'errored', 'interrupted', 'cancelled', 'canceled'].includes(status)) return 'failed';
  if (['started', 'running', 'inprogress', 'pending', 'waiting'].includes(status)) return 'started';
  if (['completed', 'complete', 'success', 'succeeded', 'closed'].includes(status)) return 'completed';
  return fallback;
}

function decodeJson(value) {
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value); } catch { return null; }
}

function outputFlags(value, depth = 0) {
  if (depth > 4) return { known: false, failed: false };
  if (typeof value === 'string') {
    const parsed = decodeJson(value);
    return parsed === null ? { known: false, failed: false } : outputFlags(parsed, depth + 1);
  }
  const results = [];
  let known = false;
  let failed = false;
  let exitCode;
  if (Array.isArray(value)) {
    for (const block of value.slice(0, 32)) {
      if (object(block) && ['input_text', 'text', 'output_text'].includes(block.type)) results.push(outputFlags(block.text, depth + 1));
      else if (object(block)) results.push(outputFlags(block, depth + 1));
    }
  } else if (object(value)) {
    if (typeof value.isError === 'boolean') { known = true; failed = value.isError; }
    const code = value.exit_code ?? value.exitCode;
    if (Number.isSafeInteger(code)) { known = true; exitCode = code; failed ||= code !== 0; }
    for (const key of ['result', 'structuredContent']) {
      if (object(value[key]) || Array.isArray(value[key])) results.push(outputFlags(value[key], depth + 1));
    }
    if (Array.isArray(value.content)) results.push(outputFlags(value.content, depth + 1));
  }
  for (const result of results) {
    known ||= result.known;
    failed ||= result.failed;
    if (result.exitCode !== undefined) exitCode = result.exitCode;
  }
  return { known, failed, ...(exitCode === undefined ? {} : { exitCode }) };
}

function filePath(value) {
  if (typeof value !== 'string' || /[\u0000-\u001f\u007f]/.test(value)) return null;
  return label(value, 512);
}

function operation(value) {
  const type = normalizeType(object(value) ? value.type ?? value.kind : value);
  if (['add', 'added', 'create', 'created'].includes(type)) return 'add';
  if (['update', 'updated', 'modify', 'modified', 'edit', 'edited'].includes(type)) return 'update';
  if (['delete', 'deleted', 'remove', 'removed'].includes(type)) return 'delete';
  return null;
}

function uniqueFiles(files) {
  const seen = new Set();
  return files.filter(file => {
    const key = `${file.operation}\0${file.path}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).slice(0, MAX_FILES);
}

function changedFiles(changes) {
  const files = [];
  const entries = Array.isArray(changes) ? changes.slice(0, MAX_FILES).map(change => [change?.path, change])
    : object(changes) ? Object.entries(changes).slice(0, MAX_FILES) : [];
  for (const [rawPath, change] of entries) {
    const path = filePath(rawPath);
    const op = operation(object(change) ? change.type ?? change.kind : change);
    if (path && op) files.push({ path, operation: op });
  }
  return uniqueFiles(files);
}

function patchFiles(item) {
  const files = [];
  const values = [item.input, item.arguments];
  const texts = [];
  for (const value of values) {
    if (typeof value === 'string') texts.push(value);
    const decoded = decodeJson(value);
    if (typeof decoded === 'string') texts.push(decoded);
    if (object(decoded)) {
      for (const key of ['patch', 'input']) if (typeof decoded[key] === 'string') texts.push(decoded[key]);
    }
  }
  for (const text of texts) {
    // Only direct patch-tool inputs, never the source of functions.exec.
    for (const line of text.slice(0, 2 * 1024 * 1024).split(/\r?\n/)) {
      const match = /^\*\*\* (Add|Update|Delete) File:[ \t]*(.+)$/.exec(line);
      const path = match && filePath(match[2]);
      if (path) files.push({ path, operation: match[1].toLowerCase() });
      if (files.length >= MAX_FILES) return uniqueFiles(files);
    }
  }
  return uniqueFiles(files);
}

function agentState(value, fallback) {
  const state = typeof value === 'string' ? value.toLowerCase() : '';
  return AGENT_STATES.has(state) ? state : fallback;
}

function agentDescriptor(value, state) {
  if (typeof value === 'string') {
    const id = identifier(value);
    return id ? { id, status: state } : null;
  }
  if (!object(value)) return null;
  const id = identifier(value.agent_thread_id, value.agent_id, value.thread_id, value.threadId, value.id);
  const name = identifier(value.task_name, value.taskName, value.agent_path, value.agentPath, value.name);
  if (!id && !name) return null;
  return { id: id || name, ...(name ? { name } : {}), status: agentState(value.status, state) };
}

function agentsFor(item, state, includeArguments = false) {
  const agents = [];
  const add = value => { const agent = agentDescriptor(value, state); if (agent) agents.push(agent); };
  if (item.agent_path || item.agent_thread_id) add({ agent_path: item.agent_path, agent_thread_id: item.agent_thread_id });
  for (const key of ['author', 'recipient', 'agent', 'sender_thread_id', 'receiver_thread_id', 'senderThreadId', 'receiverThreadId']) add(item[key]);
  for (const key of ['receiver_thread_ids', 'receiverThreadIds', 'agent_ids', 'agentIds', 'agents']) {
    if (Array.isArray(item[key])) item[key].slice(0, MAX_AGENTS).forEach(add);
  }
  if (includeArguments) {
    const args = decodeJson(item.arguments ?? item.input);
    if (object(args)) {
      if (args.task_name) add({ task_name: args.task_name });
      for (const key of ['target', 'id', 'agent_id', 'target_agent_id']) add(args[key]);
      for (const key of ['ids', 'agent_ids', 'targets']) if (Array.isArray(args[key])) args[key].slice(0, MAX_AGENTS).forEach(add);
    }
  }
  const seen = new Set();
  return agents.filter(agent => {
    const key = agent.id || agent.name;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).slice(0, MAX_AGENTS);
}

function activityId(context, candidate) {
  const item = context.item;
  const callId = identifier(item.call_id, item.callId, context.payload.call_id);
  const itemId = identifier(item.id, item.item_id, context.payload.item_id);
  const turnId = identifier(context.payload.turn_id, context.payload.turnId, item.turn_id, item.turnId);
  const key = callId ? ['call', callId]
    : itemId ? [candidate.kind === 'thinking' ? 'item' : 'call', itemId]
      : candidate.kind === 'task' && turnId ? ['task', turnId]
        : ['metadata', context.record.type, context.payload.type, item.type, candidate.timestamp,
          identifier(context.payload.thread_id), turnId, candidate.details, candidate.durationMs ?? null];
  return 'act_' + createHash('sha256').update(JSON.stringify(key)).digest('hex').slice(0, 32);
}

function result(context, kind, title, status, summary, details = {}) {
  const time = eventTime(context);
  const elapsed = duration(context);
  const candidate = { kind, title, status, summary: label(summary, 160), details, timestamp: time,
    ...(elapsed === undefined ? {} : { durationMs: elapsed }) };
  return { activityId: activityId(context, candidate), ...candidate };
}

function normalizeCodexActivity(record) {
  const context = unpack(record);
  if (!context || isOuterBatchCall(record)) return null;
  const { item, payload, phase, family } = context;
  const type = normalizeType(item.type);
  const defaultStatus = phase || 'completed';

  if (type === 'reasoning' || type === 'agentreasoning') {
    // Current logs also store a raw response_item representation of the same
    // reasoning. Canonical item events own the activity; never render both.
    if (family === 'response') return null;
    const status = phase === 'started' ? 'started' : 'completed';
    return result(context, 'thinking', '思考', status, status === 'started' ? '正在思考' : '思考完成');
  }
  if (family === 'event' && ['taskstarted', 'taskcomplete', 'taskcompleted', 'taskinterrupted', 'turnaborted'].includes(type)) {
    const interrupted = ['taskinterrupted', 'turnaborted'].includes(type) || statusValue(item.status) === 'interrupted';
    const status = interrupted ? 'interrupted' : type === 'taskstarted' ? 'started' : explicitStatus(item, 'completed');
    return result(context, 'task', status === 'started' ? '任务开始' : status === 'interrupted' ? '任务中断' : status === 'failed' ? '任务失败' : '任务完成', status,
      status === 'started' ? '任务已开始' : status === 'interrupted' ? '任务已中断' : status === 'failed' ? '任务执行失败' : '任务已完成');
  }
  if (type === 'commandexecution') {
    const flags = outputFlags({ exit_code: item.exit_code });
    const status = flags.failed ? 'failed' : explicitStatus(item, defaultStatus);
    const suffix = flags.exitCode === undefined ? '' : `（退出码 ${flags.exitCode}）`;
    return result(context, 'tool', '执行命令', status,
      (status === 'started' ? '正在执行命令' : status === 'failed' ? '命令执行失败' : '命令执行完成') + suffix,
      { tool: 'command_execution' });
  }
  if (type === 'filechange') {
    const files = changedFiles(item.changes);
    const status = explicitStatus(item, defaultStatus);
    return result(context, 'file-change', '文件变更', status,
      status === 'started' ? '正在应用文件变更' : status === 'failed' ? '文件变更未成功' : `文件变更完成${files.length ? `（${files.length} 个文件）` : ''}`,
      { tool: 'file_change', ...(files.length ? { files } : {}) });
  }
  if (type === 'mcptoolcall') {
    const flags = outputFlags(item.result);
    const failed = flags.failed || (item.error !== undefined && item.error !== null && item.error !== false);
    const status = failed ? 'failed' : explicitStatus(item, defaultStatus);
    const tool = toolName(item);
    return result(context, 'tool', '工具调用', status,
      status === 'started' ? '工具正在执行' : status === 'failed' ? '工具调用失败' : '工具调用完成', tool ? { tool } : {});
  }
  if (type === 'subagentactivity') {
    const state = agentState(item.kind, 'interacted');
    const status = state === 'interrupted' ? 'interrupted' : state === 'failed' ? 'failed' : state === 'started' ? 'started' : 'completed';
    const summaries = { started: '子代理已启动', interacted: '子代理有新交互', completed: '子代理任务完成', interrupted: '子代理已中断', failed: '子代理任务失败' };
    const agents = agentsFor(item, state);
    return result(context, 'subagent', '子代理活动', status, summaries[state] || '子代理状态更新', agents.length ? { agents } : {});
  }
  if (family === 'response' && item.type === 'agent_message') {
    const agents = agentsFor(item, 'interacted');
    if (!agents.length) return null;
    return result(context, 'subagent', '子代理消息', 'completed', '子代理通信已记录', { agents });
  }

  if (['functioncalloutput', 'customtoolcalloutput'].includes(type)) {
    const flags = outputFlags(item.output);
    const status = flags.failed ? 'failed' : 'completed';
    const summary = flags.failed ? (flags.exitCode === undefined ? '工具返回错误' : `工具返回错误（退出码 ${flags.exitCode}）`)
      : flags.known ? (flags.exitCode === undefined ? '工具返回成功状态' : `工具执行完成（退出码 ${flags.exitCode}）`)
        : '工具已返回结果';
    const tool = toolName(item);
    return result(context, 'tool', '工具调用', status, summary, tool ? { tool } : {});
  }

  const collabTypes = { collabagentspawn: 'spawn_agent', collabagentsendmessage: 'send_message', collabagentsend: 'send_message', collabagentwait: 'wait_agent', collabagentclose: 'close_agent' };
  if (!['functioncall', 'customtoolcall'].includes(type) && !Object.hasOwn(collabTypes, type)) return null;
  const tool = toolName(item) || collabTypes[type];
  if (!tool) return null;
  const leaf = tool.split('.').at(-1);
  // A response_item call entry's status may already say "completed". That is
  // not proof that the operation, or a spawned child agent, completed.
  const status = family === 'response' ? 'started' : explicitStatus(item, defaultStatus);
  const isAgentWait = leaf === 'wait' && (tool.startsWith('collaboration.') || Object.hasOwn(collabTypes, type));
  if (isAgentWait || ['spawn_agent', 'send_message', 'send_input', 'followup_task', 'wait_agent', 'close_agent', 'interrupt_agent', 'resume_agent'].includes(leaf)) {
    const titles = { spawn_agent: '启动子代理', send_message: '发送子代理消息', send_input: '发送子代理消息', followup_task: '追加子代理任务', wait_agent: '等待子代理', wait: '等待子代理', close_agent: '关闭子代理', interrupt_agent: '中断子代理', resume_agent: '恢复子代理' };
    const summaries = { spawn_agent: '已请求启动子代理', send_message: '已请求发送消息', send_input: '已请求发送消息', followup_task: '已请求追加任务', wait_agent: '正在等待子代理', wait: '正在等待子代理', close_agent: '已请求关闭子代理', interrupt_agent: '已请求中断子代理', resume_agent: '已请求恢复子代理' };
    const state = ['wait', 'wait_agent'].includes(leaf) ? 'waiting' : leaf === 'spawn_agent' ? 'pending' : 'interacted';
    const agents = agentsFor(item, state, true);
    return result(context, 'subagent', titles[leaf], status, status === 'failed' ? '子代理操作失败' : summaries[leaf], { tool, ...(agents.length ? { agents } : {}) });
  }
  if (leaf === 'apply_patch') {
    const files = patchFiles(item);
    return result(context, 'file-change', '文件变更', status,
      status === 'failed' ? '文件变更请求失败' : status === 'started' ? `请求文件变更${files.length ? `（${files.length} 个文件）` : ''}` : '文件变更调用已完成',
      { tool, ...(files.length ? { files } : {}) });
  }
  const isCommand = ['exec_command', 'shell_command', 'shell', 'bash', 'command', 'write_stdin'].includes(leaf);
  return result(context, 'tool', isCommand ? '执行命令' : '工具调用', status,
    status === 'failed' ? '工具调用失败' : status === 'started' ? (isCommand ? '正在执行命令' : '工具正在执行') : '工具调用完成', { tool });
}

module.exports = Object.freeze({ normalizeCodexActivity, isOuterBatchCall, ACTIVITY_KINDS });
