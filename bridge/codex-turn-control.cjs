'use strict';

const path = require('node:path');
const { runHelper, parseOutput } = require('./native-runner.cjs');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PIPE_PREFIX = '\\\\.\\pipe\\codex-app-tools-';
const HELPER = path.join(__dirname, 'native', 'codex_pipe_bridge.py');
const MAX_OUTPUT = 16384;
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const samePath = (a, b) => path.win32.normalize(a).toLowerCase() === path.win32.normalize(b).toLowerCase();
const validUuid = value => typeof value === 'string' && UUID.test(value);
const safeCode = value => typeof value === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(value);
const error = (code, reason) => Object.assign(new Error(reason), { code });
const failure = (code, reason, uncertain = false) => ({ ok: false, code, reason, acknowledged: false, uncertain });

function validateCodexTurnControlRequest(value) {
  if (!isObject(value) || Object.keys(value).some(k => !['operation', 'binding', 'threadId', 'expectedTurnId', 'callerThreadId', 'allowCallerThread'].includes(k))) {
    throw error('INVALID_REQUEST', '桌面控制请求字段无效。');
  }
  const { operation, binding } = value;
  const identifying = operation === 'identify' || operation === 'identifyRead';
  if (value.allowCallerThread !== undefined && (operation !== 'stop' || value.allowCallerThread !== true)) throw error('INVALID_REQUEST', '调用方解锁只允许明确的中断请求。');
  if (!identifying && !['probe', 'stop'].includes(operation)) throw error('INVALID_OPERATION', '不支持此桌面操作。');
  if (!isObject(binding) || Object.keys(binding).some(k => !['pid', 'executable', 'createdAt', 'appToolsPipePath'].includes(k))) {
    throw error('INVALID_BINDING', '需要明确的原桌面绑定。');
  }
  if (!Number.isInteger(binding.pid) || binding.pid <= 0 || binding.pid >= 0xffffffff) throw error('INVALID_BINDING', '桌面 PID 无效。');
  if (typeof binding.executable !== 'string' || binding.executable.length > 32760 || !/^[a-z]:[\\/]/i.test(binding.executable) ||
      /[\u0000-\u001f]/.test(binding.executable) || !['chatgpt.exe', 'codex.exe'].includes(path.win32.basename(binding.executable).toLowerCase()) ||
      binding.executable.split(/[\\/]/).some(p => /^(?:ClaudeCodeCLI|ClaudeStrictLocal$|ClaudeCode-(?:XX|Line02)-Independent$)/i.test(p))) {
    throw error('PROTECTED_NATIVE_TARGET', '只允许明确绑定的 Codex 桌面程序。');
  }
  if ((!identifying || Object.hasOwn(binding, 'createdAt')) &&
      (typeof binding.createdAt !== 'string' || !/^[0-9]{1,20}$/.test(binding.createdAt) || BigInt(binding.createdAt) <= 0n)) {
    throw error('INVALID_BINDING', '需要精确 FILETIME 创建时间。');
  }
  if (typeof binding.appToolsPipePath !== 'string' || !binding.appToolsPipePath.startsWith(PIPE_PREFIX) ||
      !validUuid(binding.appToolsPipePath.slice(PIPE_PREFIX.length))) throw error('INVALID_BINDING', '需要原桌面应用工具管道绑定。');
  if (identifying && ['threadId', 'expectedTurnId', 'callerThreadId'].some(k => Object.hasOwn(value, k))) {
    throw error('INVALID_REQUEST', '身份查询不接受会话参数。');
  }
  if (!identifying && !validUuid(value.threadId)) throw error('INVALID_THREAD', '必须明确指定会话 UUID。');
  if (operation === 'probe' && ['expectedTurnId', 'callerThreadId'].some(k => Object.hasOwn(value, k))) {
    throw error('INVALID_REQUEST', '所有者查询不接受中断参数。');
  }
  if (operation === 'stop') {
    if (!validUuid(value.expectedTurnId) || !validUuid(value.callerThreadId)) throw error('INVALID_TURN', '中断必须指定当前回合及调用方会话 UUID。');
    if (value.threadId.toLowerCase() === value.callerThreadId.toLowerCase() && value.allowCallerThread !== true) throw error('CALLER_THREAD_PROTECTED', '当前开发会话尚未明确解锁。');
  }
  return { ...value, binding: { ...binding } };
}

function normalizeResult(value, request) {
  if (!isObject(value) || typeof value.ok !== 'boolean' || !safeCode(value.code) || value.acknowledged !== false || typeof value.uncertain !== 'boolean') {
    throw error('INVALID_NATIVE_RESPONSE', '桌面响应格式无效。');
  }
  if (!value.ok) {
    return failure(value.uncertain ? 'TURN_INTERRUPT_UNKNOWN' : value.code,
      value.uncertain ? '中断结果未知，禁止自动重试。' : '原桌面未确认请求完成。', value.uncertain);
  }
  const identity = value.identity;
  if (value.uncertain || !isObject(identity) || identity.pid !== request.binding.pid ||
      typeof identity.exe !== 'string' || !samePath(identity.exe, request.binding.executable) ||
      typeof identity.createdAt !== 'string' || !/^[0-9]{1,20}$/.test(identity.createdAt) || BigInt(identity.createdAt) <= 0n ||
      (request.binding.createdAt !== undefined && identity.createdAt !== request.binding.createdAt)) {
    throw error('INVALID_NATIVE_RESPONSE', '桌面响应身份不匹配。');
  }
  const output = { ok: true, code: value.code, acknowledged: false, uncertain: false,
    identity: { pid: identity.pid, exe: identity.exe, createdAt: identity.createdAt } };
  if (request.operation === 'identifyRead') {
    if (typeof value.coordinationAvailable !== 'boolean' ||
        value.code !== (value.coordinationAvailable ? 'CODEX_IDENTITY_VERIFIED' : 'CODEX_READ_IDENTITY_VERIFIED')) {
      throw error('INVALID_NATIVE_RESPONSE', '读取身份响应不匹配。');
    }
    return { ...output, coordinationAvailable: value.coordinationAvailable };
  }
  if (request.operation === 'identify') {
    if (value.code !== 'CODEX_IDENTITY_VERIFIED') throw error('INVALID_NATIVE_RESPONSE', '身份响应不匹配。');
    return output;
  }
  if (value.threadId !== request.threadId || !validUuid(value.ownerClientId)) throw error('INVALID_NATIVE_RESPONSE', '会话所有者响应不匹配。');
  output.threadId = value.threadId;
  output.ownerClientId = value.ownerClientId;
  if (request.operation === 'probe') {
    if (value.code !== 'CODEX_THREAD_OWNER_VERIFIED') throw error('INVALID_NATIVE_RESPONSE', '所有者响应不匹配。');
    return output;
  }
  if (value.requestedTurnId !== request.expectedTurnId || value.stopAttempted !== true ||
      !((value.code === 'TURN_INTERRUPT_CONFIRMED' && value.interruptedTurnId === request.expectedTurnId) ||
        (value.code === 'TURN_NOT_ACTIVE' && value.interruptedTurnId === null))) throw error('INVALID_NATIVE_RESPONSE', '指定回合中断响应不匹配。');
  return { ...output, requestedTurnId: value.requestedTurnId, interruptedTurnId: value.interruptedTurnId, stopAttempted: true };
}

async function invokeCodexTurnControl(value, { pythonPath = 'python', spawnProcess, timeoutMs = 10000, signal } = {}) {
  let request;
  try { request = validateCodexTurnControlRequest(value); }
  catch (e) { return failure(safeCode(e.code) ? e.code : 'INVALID_REQUEST', e.message); }
  if (!Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 20000 || typeof pythonPath !== 'string' || !pythonPath || pythonPath.includes('\0')) {
    return failure('INVALID_OPTIONS', '适配器运行参数无效。');
  }
  if (signal?.aborted) return failure('CODEX_CONTROL_CANCELLED', '操作已取消，未连接桌面。');
  const stopping = request.operation === 'stop';
  const run = await runHelper({ pythonPath, script: HELPER, input: { ...request, timeoutMs: Math.max(100, Math.min(15000, timeoutMs - 1000)) },
    timeoutMs, maxOutput: MAX_OUTPUT, maxErrorOutput: MAX_OUTPUT, signal, spawnProcess });
  // An interrupt that may have reached the desktop is an unknown outcome and
  // is never retried. Helper stderr is never exposed to HTTP or logs.
  const transportFailure = (code, reason, uncertain = stopping) =>
    failure(uncertain ? 'TURN_INTERRUPT_UNKNOWN' : code, uncertain ? '中断结果未知，禁止自动重试。' : reason, uncertain);
  if (!run.ok) {
    if (run.reason === 'spawn') return failure('CODEX_HELPER_UNAVAILABLE', '无法启动本项目适配器。');
    if (run.reason === 'start') return transportFailure('CODEX_HELPER_UNAVAILABLE', '本项目适配器不可用。', run.spawned && stopping);
    const [code, reason] = { timeout: ['CODEX_CONTROL_TIMEOUT', '桌面核验超时。'], cancelled: ['CODEX_CONTROL_CANCELLED', '操作已取消。'],
      output: ['CODEX_RESPONSE_TOO_LARGE', '桌面响应超限。'], 'error-output': ['CODEX_RESPONSE_TOO_LARGE', '适配器错误输出超限。'],
      pipe: ['CODEX_HELPER_IO_FAILED', '适配器输入未确认。'] }[run.reason];
    return transportFailure(code, reason);
  }
  try {
    const result = parseOutput(run);
    if (result === undefined || run.exitCode !== (result.ok ? 0 : 2) || run.errorBytes > 0) throw new Error('invalid helper exit');
    return normalizeResult(result, request);
  } catch { return transportFailure('INVALID_NATIVE_RESPONSE', '桌面适配器响应无效。'); }
}

module.exports = Object.freeze({ invokeCodexTurnControl, validateCodexTurnControlRequest });
