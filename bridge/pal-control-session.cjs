'use strict';
const { isClaudeProfileId, claudePathForbiddenFor, matchesClaudeInstallation, isProtectedClaudePath: protectedPath } = require('./claude-profile.cjs');

const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { runHelper } = require('./native-runner.cjs');
const { PalReadOnlySession } = require('./pal-read-only-session.cjs');
const { assertProcessSnapshot } = require('./pal-preflight.cjs');
const { BridgeError } = require('./errors.cjs');
const { sanitizeWizard } = require('./claude-screen-questions.cjs');
const { withConsoleLock } = require('./console-attach-lock.cjs');

const LEASE_MS = 15 * 60 * 1000;
const CONFIRM_MS = 30 * 1000;
const MAX_NATIVE_BYTES = 65536;
const MAX_SCREEN_NATIVE_BYTES = 256 * 1024;
const OPERATIONS = ['identify', 'members', 'probe', 'screen', 'send', 'stop', 'check-editor', 'project-trust', 'question-inspect', 'answer-question', 'effort-confirm',
  'question-discover', 'answer-screen-question', 'submit-question-review'];
// Operations that may write keys to the original console.
const INPUT_OPERATIONS = ['send', 'stop', 'check-editor', 'answer-question', 'effort-confirm', 'answer-screen-question', 'submit-question-review'];
const EDITOR_CONTEXT_OPERATIONS = ['check-editor', 'send', 'answer-question', 'effort-confirm', 'answer-screen-question', 'submit-question-review'];
const BINDING_FIELDS = ['profileId', 'phase', 'pid', 'createdAt', 'executable', 'configDir', 'sessionFile', 'sessionId'];
const hash = value => crypto.createHash('sha256').update(value).digest('hex');
const codeOf = (error, fallback) => /^[A-Z][A-Z0-9_]{0,63}$/.test(error?.code || '') ? error.code : fallback;
const samePath = (left, right) => process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;

function controlError(code, message, status = 409, uncertain = false) {
  const error = new BridgeError(code, message, status);
  if (uncertain) error.uncertain = true;
  return error;
}

function validPid(pid) { return Number.isSafeInteger(pid) && pid > 0 && pid < 0xffffffff; }
function memberList(value, pid) {
  if (!Array.isArray(value) || !value.length || value.length > 128 || value.some(id => !validPid(id)) ||
      !value.includes(pid) || new Set(value).size !== value.length) {
    throw controlError('INVALID_CONSOLE_BINDING', '必须明确批准包含 Pal 进程的控制台成员。', 400);
  }
  return [...value].sort((a, b) => a - b);
}

function validateText(text) {
  if (typeof text !== 'string' || !text.trim()) throw controlError('INVALID_INPUT', '请输入单行文本。', 400);
  if (text.length > 4000) throw controlError('INPUT_TOO_LONG', '每次最多允许 4000 个 UTF-16 字符单位。', 400);
  if (/[\r\n\u2028\u2029]/.test(text)) throw controlError('MULTILINE_UNSUPPORTED', '当前实机通道只接受单行文本，不会自动拼接多行。', 400);
  if (/[\u0000-\u001f\u007f-\u009f]/.test(text)) throw controlError('INVALID_INPUT', '输入不能包含控制字符。', 400);
  for (let i = 0; i < text.length; i++) {
    const unit = text.charCodeAt(i);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = text.charCodeAt(++i);
      if (!(next >= 0xdc00 && next <= 0xdfff)) throw controlError('INVALID_UTF16', '输入含有不完整的 Unicode 字符。', 400);
    } else if (unit >= 0xdc00 && unit <= 0xdfff) throw controlError('INVALID_UTF16', '输入含有不完整的 Unicode 字符。', 400);
  }
  return text;
}

function screenSnapshot(value) {
  const invalid = () => { throw controlError('INVALID_SCREEN_SNAPSHOT', '原生文字快照格式或大小无效。', 502); };
  if (!value || typeof value !== 'object' || Array.isArray(value) || typeof value.text !== 'string' || value.text.length > 24100 ||
      !Number.isInteger(value.columns) || value.columns < 1 || value.columns > 240 ||
      !Number.isInteger(value.rows) || value.rows < 1 || value.rows > 100 || typeof value.clipped !== 'boolean') invalid();
  const lines = value.text.split('\n');
  if (lines.length > value.rows || lines.some(line => line.length > value.columns) ||
      value.text.length - (lines.length - 1) > value.rows * value.columns) invalid();
  let cursor = null;
  if (value.cursor !== null) {
    if (!value.cursor || typeof value.cursor !== 'object' || Array.isArray(value.cursor) ||
        !Number.isInteger(value.cursor.x) || value.cursor.x < 0 || value.cursor.x >= value.columns ||
        !Number.isInteger(value.cursor.y) || value.cursor.y < 0 || value.cursor.y >= value.rows) invalid();
    cursor = Object.freeze({ x: value.cursor.x, y: value.cursor.y });
  }
  // Preserve LF-separated rows. Other controls, bidi controls and isolated
  // UTF-16 surrogates cannot become terminal actions or invisible UI text.
  const controlsRemoved = value.text.replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, ' ');
  let text = '';
  for (let i = 0; i < controlsRemoved.length; i++) {
    const unit = controlsRemoved.charCodeAt(i);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = controlsRemoved.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) { text += controlsRemoved[i] + controlsRemoved[++i]; }
      else text += '\ufffd';
    } else text += unit >= 0xdc00 && unit <= 0xdfff ? '\ufffd' : controlsRemoved[i];
  }
  return Object.freeze({ text, columns: value.columns, rows: value.rows, clipped: value.clipped, cursor });
}

function validateNativeRequest(request, allowInput, profileId) {
  if (!isClaudeProfileId(profileId) || !request || !OPERATIONS.includes(request.operation) || !validPid(request.pid) ||
      typeof request.expectedExe !== 'string' || !path.win32.isAbsolute(request.expectedExe) || claudePathForbiddenFor(profileId, request.expectedExe) ||
      path.win32.basename(request.expectedExe).toLowerCase() !== 'claude.exe' || !matchesClaudeInstallation(profileId, request.expectedExe)) {
    throw controlError('PROTECTED_NATIVE_TARGET', '原生操作需要与已绑定账号匹配的 Claude CLI。', 403);
  }
  if ((INPUT_OPERATIONS.includes(request.operation) || (request.operation === 'project-trust' && request.apply)) && !allowInput) throw controlError('NATIVE_INPUT_DISABLED', '此调用未开放原生输入。', 403);
  if (request.allowBusyInput !== undefined && (request.allowBusyInput !== true || !['send', 'check-editor'].includes(request.operation) || !request.editorContext || (request.operation === 'send' && request.requireEmptyInput !== true))) throw controlError('INVALID_BUSY_INPUT_GUARD', '工作中输入必须核对原账户的空编辑器。', 400);
  if (request.operation === 'project-trust' && (typeof request.apply !== 'boolean' || typeof request.expectedProject !== 'string' || !path.isAbsolute(request.expectedProject) || /^[\\/]{2}/.test(request.expectedProject) || request.expectedProject.split(/[\\/]/).includes('..') || /[\u0000-\u001f\u007f]/.test(request.expectedProject) || ['text','submit','editorContext','requireEmptyInput'].some(key=>key in request))) throw controlError('PROJECT_TRUST_REQUEST_INVALID', '项目信任必须限定明确的所选目录。', 400);
  if (request.operation === 'check-editor' || request.editorContext !== undefined) {
    const context = request.editorContext;
    if (!EDITOR_CONTEXT_OPERATIONS.includes(request.operation) || !context || Object.keys(context).some(key => !['configDir', 'sessionId'].includes(key)) ||
        typeof context.configDir !== 'string' || !/^[a-z]:[\\/]/i.test(context.configDir) || context.configDir.includes('\0') || context.configDir.split(/[\\/]/).includes('..') ||
        claudePathForbiddenFor(profileId, context.configDir) || !matchesClaudeInstallation(profileId, request.expectedExe, context.configDir) ||
        typeof context.sessionId !== 'string' || !/^[a-f0-9-]{36}$/i.test(context.sessionId) ||
        (request.operation === 'check-editor' && ['text', 'submit', 'requireEmptyInput'].some(key => key in request))) throw controlError('INVALID_EDITOR_CONTEXT', '编辑器准备检查只能使用原账户与会话。', 400);
  }
  if (request.operation !== 'identify' || request.expectedCreatedAt !== undefined) {
    if (typeof request.expectedCreatedAt !== 'string' || !/^\d+$/.test(request.expectedCreatedAt) || BigInt(request.expectedCreatedAt) <= 0n) {
      throw controlError('INVALID_BINDING', '需要明确的进程创建时间。', 400);
    }
  }
  if (!['identify', 'members'].includes(request.operation)) memberList(request.approvedConsolePids, request.pid);
  if (request.operation === 'members' && ['text', 'submit', 'approvedConsolePids', 'requireEmptyInput', 'requireUsagePanel'].some(key => key in request)) {
    throw controlError('INVALID_MEMBERS_REQUEST', '只读成员观察不接受输入或预设成员参数。', 400);
  }
  if (request.operation === 'send') {
    validateText(request.text);
    if (request.submit !== true) throw controlError('INVALID_INPUT', '发送必须明确提交当前单行文本。', 400);
  }
  if (request.operation === 'stop' && ('text' in request || 'submit' in request)) throw controlError('INVALID_STOP_REQUEST', '停止只允许单个 Escape。', 400);
  if (request.operation === 'screen' && ('text' in request || 'submit' in request)) throw controlError('INVALID_SCREEN_REQUEST', '文字快照不接受任何输入或提交参数。', 400);
  if (['question-inspect', 'answer-question', 'answer-screen-question'].includes(request.operation)) {
    const answering = request.operation !== 'question-inspect';
    if (!request.question || typeof request.question !== 'object' || JSON.stringify(request.question).length > 60000 ||
        ['text', 'submit', 'review', 'requireEmptyInput', 'requireUsagePanel'].some(key => key in request) ||
        (!answering && ('answers' in request || 'editorContext' in request)) ||
        (answering && (!request.editorContext || !request.answers || JSON.stringify(request.answers).length > 20000)) ||
        (request.operation === 'answer-screen-question' && (!Array.isArray(request.question.questions) || request.question.questions.length !== 1))) {
      throw controlError('QUESTION_REQUEST_INVALID', '答题操作必须限定原题目和明确回答。', 400);
    }
  }
  if (request.operation === 'question-discover' && ['text', 'submit', 'question', 'answers', 'review', 'editorContext', 'requireEmptyInput', 'requireUsagePanel'].some(key => key in request)) {
    throw controlError('QUESTION_REQUEST_INVALID', '画面问题读取不接受任何输入参数。', 400);
  }
  if (request.operation === 'submit-question-review' && (!request.editorContext || !Array.isArray(request.review) || !request.review.length || request.review.length > 4 ||
      JSON.stringify(request.review).length > 40000 || ['text', 'submit', 'question', 'answers', 'requireEmptyInput', 'requireUsagePanel'].some(key => key in request))) {
    throw controlError('QUESTION_REQUEST_INVALID', '核对提交只接受手机所见的核对内容。', 400);
  }
  if (request.operation === 'effort-confirm' && (!['low','medium','high','xhigh','max','auto'].includes(request.level) || !request.editorContext ||
      ['text','submit','question','answers','review','requireEmptyInput','requireUsagePanel'].some(key => key in request))) throw controlError('EFFORT_CONFIRMATION_INVALID', '强度确认只能使用本次明确的级别。', 400);
}

// The public helper is metadata/probe/screen-only unless the trusted caller explicitly
// opts into input. HTTP callers cannot choose these options or the target PID.
// Every operation except an identity read attaches to the target console, so
// it holds that console's lock (see console-attach-lock.cjs) while it runs.
function invokeNative(request, options = {}) {
  validateNativeRequest(request, options.allowInput === true, options.profileId ?? (options.allowSpareAccount ? 'claude-spare' : 'pal-cli-lab'));
  if (request.operation === 'identify') return invokeNativeHelper(request, options);
  return withConsoleLock([request.pid, ...(Array.isArray(request.approvedConsolePids) ? request.approvedConsolePids : [])],
    () => invokeNativeHelper(request, options));
}
function invokeNativeHelper(request, { pythonPath = 'python', spawnProcess, timeoutMs,
  allowInput = false, allowSpareAccount = false, profileId = allowSpareAccount ? 'claude-spare' : 'pal-cli-lab' } = {}) {
  validateNativeRequest(request, allowInput, profileId);
  const input = INPUT_OPERATIONS.includes(request.operation) || (request.operation === 'project-trust' && request.apply === true);
  const answering = ['answer-question', 'answer-screen-question', 'submit-question-review'].includes(request.operation);
  const maximumBytes = ['screen', 'question-discover'].includes(request.operation) ? MAX_SCREEN_NATIVE_BYTES : MAX_NATIVE_BYTES;
  return runHelper({ pythonPath, script: path.join(__dirname, 'native', 'console_bridge.py'), input: request,
    timeoutMs: timeoutMs ?? (answering ? 25000 : input ? 10000 : 5000), maxOutput: maximumBytes, spawnProcess }).then(run => new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error, value) => { if (settled) return; settled = true; if (error) reject(error); else resolve(value); };
    // A transport failure after an input operation started is an unknown
    // outcome (controlError's last argument), never a retry.
    if (!run.ok) {
      const [code, message] = { spawn: ['NATIVE_START_FAILED', '原生操作程序未能启动。'], start: ['NATIVE_START_FAILED', '原生操作程序不可用。'],
        timeout: ['NATIVE_TIMEOUT', '原生操作未能在时限内确认。'], pipe: ['NATIVE_PIPE_FAILED', '原生操作通道中断。'] }[run.reason] ||
        ['NATIVE_PROTOCOL_ERROR', '原生操作返回无效数据。'];
      finish(controlError(code, message, 503, input)); return;
    }
    const exitCode = run.exitCode;
    let body;
    try { body = JSON.parse(run.output.toString('utf8')); }
    catch { finish(controlError('NATIVE_PROTOCOL_ERROR', '原生操作返回无效数据。', 503, input)); return; }
    if (exitCode !== 0 || body?.ok !== true) {
      const uncertain = request.operation === 'check-editor' ? body?.uncertain === true : input || body?.uncertain === true;
      const code = codeOf(body, 'NATIVE_REJECTED');
      const explanations = {
        INPUT_NOT_EMPTY: '原 Claude 输入框已有内容，已保留原文；请先处理原草稿',
        INPUT_READINESS_UNKNOWN: '原 Claude 尚未显示可确认的输入框，可能仍在启动或等待项目确认',
        EDITOR_STATUS_NOT_IDLE: '原 Claude 当前不是可确认的空闲状态，请等待任务结束',
        EDITOR_QUEUE_NOT_EMPTY: '原 Claude 还有未处理按键，请稍后重新核对',
        KEYBINDINGS_CUSTOMIZED: '原 Claude 使用了自定义按键，未自动移动光标或改写草稿',
        CONSOLE_MEMBERS_CHANGED: '原 Claude 终端进程成员已变化，需要重新同步原实例',
        TARGET_UNAVAILABLE: '原 Claude 进程已退出，请重新启动该入口',
        TARGET_EXITED: '原 Claude 进程已退出，请重新启动该入口',
        TARGET_LEFT_CONSOLE: '原 Claude 已离开已绑定终端，请重新同步原实例',
        IDENTITY_MISMATCH: '原 Claude 程序身份已变化，请重新绑定原实例',
        SCREEN_CHANGED: '原终端正在重绘，请稍后重新核对',
        PROJECT_TRUST_PROMPT_MISMATCH: '当前不是所选项目的信任提示，未自动确认',
        PROJECT_TRUST_OUTCOME_UNKNOWN: '项目信任结果尚未确认，请重新同步核对',
        PANEL_INPUT_PENDING: '原终端仍有待处理按键，未追加关闭面板按键',
        QUESTION_LAYOUT_UNCONFIRMED: '原终端的问题、选项或焦点未精确匹配，未继续答题',
        QUESTION_CUSTOM_NOT_EMPTY: '原问题已有不同的自定义回答，已保留原内容',
        QUESTION_CUSTOM_INPUT_UNCONFIRMED: '自定义回答位置或读回结果未确认，未继续提交',
        QUESTION_INPUT_PENDING: '原终端还有待处理按键，未追加答题输入',
        QUESTION_TRANSITION_UNCONFIRMED: '答题按键后的画面变化未确认，未重复按键',
        QUESTION_ANSWER_TIMEOUT: '原问题未在限时内确认回答，请同步核对',
        QUESTION_REQUEST_INVALID: '题目或回答内容无法用于原终端，请在电脑上处理',
        EFFORT_CONFIRMATION_MISMATCH: '原强度确认菜单或所选级别已变化，未继续确认'
      };
      const error = controlError(code, (explanations[code] || '原 CLI 暂未通过操作校验') + '（' + code + '）；不会自动重试。', 409, uncertain);
      if (Array.isArray(body?.consolePids) && body.consolePids.every(validPid)) error.consolePids = body.consolePids.slice(0, 128);
      finish(error); return;
    }
    const result = { ok: true, code: codeOf(body, 'NATIVE_PROTOCOL_ERROR'), pid: body.pid,
      identity: { exe: body.identity?.exe, createdAt: body.identity?.createdAt } };
    if (request.operation === 'members') {
      try {
        if (body.code !== 'MEMBERS_OBSERVED' || body.acknowledged !== false) throw controlError('NATIVE_PROTOCOL_ERROR', '原生成员观察未返回只读确认。', 502);
        result.consolePids = memberList(body.consolePids, request.pid);
        result.acknowledged = false;
        finish(null, result);
      } catch (error) { finish(error); }
      return;
    }
    if (request.operation === 'screen') {
      try {
        if (body.code !== 'SCREEN_CAPTURED' || body.acknowledged !== false) throw controlError('NATIVE_PROTOCOL_ERROR', '原生文字快照没有返回预期确认。', 502);
        result.screen = screenSnapshot(body.screen);
        result.acknowledged = false;
        if (Array.isArray(body.consolePids) && body.consolePids.every(validPid)) result.consolePids = body.consolePids.slice(0, 128);
        finish(null, result);
      } catch (error) { finish(error); }
      return;
    }
    for (const key of ['eventsWritten', 'eventsExpected', 'utf16Units', 'characters', 'editorEventsWritten']) if (Number.isSafeInteger(body[key])) result[key] = body[key];
    for (const key of ['submitted', 'acknowledged', 'uncertain', 'inputPartiallyQueued', 'trustPrompt', 'editorReady', 'questionReady']) if (typeof body[key] === 'boolean') result[key] = body[key];
    if (request.operation === 'question-inspect' && (body.activeQuestionId === null || /^question-[0-3]$/.test(body.activeQuestionId || ''))) result.activeQuestionId = body.activeQuestionId;
    // Only a recognized, bounded wizard leaves this function; anything else is "none".
    if (request.operation === 'question-discover') result.wizard = sanitizeWizard(body.wizard);
    if (['answer-screen-question', 'submit-question-review'].includes(request.operation) && ['question', 'review', 'gone'].includes(body.next)) result.next = body.next;
    if (Array.isArray(body.consolePids) && body.consolePids.every(validPid)) result.consolePids = body.consolePids.slice(0, 128);
    finish(null, result);
  }));
}

function strictInside(root, file) {
  const relative = path.relative(root, file);
  return relative && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

class PalControlSession extends PalReadOnlySession {
  constructor(bindingData, options = {}) {
    super(bindingData, options);
    const config = options.control;
    if (!config || Object.keys(config).some(key => !['approvedConsolePids', 'receiptDirectory'].includes(key))) {
      throw controlError('INVALID_CONTROL_CONFIG', '控制配置必须明确指定成员和项目私有记录目录。', 400);
    }
    this.approvedConsolePids = Object.freeze(memberList(config.approvedConsolePids, bindingData.pid));
    this.projectRoot = path.resolve(options.projectRoot || path.join(__dirname, '..'));
    if (typeof config.receiptDirectory !== 'string' || !path.isAbsolute(config.receiptDirectory) ||
        config.receiptDirectory.split(/[\\/]/).includes('..') || protectedPath(config.receiptDirectory)) {
      throw controlError('INVALID_RECEIPT_DIRECTORY', '请求记录必须位于本项目的私有目录。', 400);
    }
    this.receiptDirectory = path.resolve(config.receiptDirectory);
    if (!strictInside(path.join(this.projectRoot, '.aimix-local'), this.receiptDirectory)) {
      throw controlError('INVALID_RECEIPT_DIRECTORY', '请求记录必须位于本项目 .aimix-local 的子目录。', 400);
    }
    const nativeCall = options.invokeNative || (request => invokeNative(request, { pythonPath: options.pythonPath || 'python',
      spawnProcess: options.spawnProcess, allowInput: true, profileId: this.id }));
    this.native = async request => {
      try { return await nativeCall(request); }
      catch (failure) {
        this.lastNativeError = { code: codeOf(failure, 'NATIVE_FAILED'), operation: request.operation, at: Date.now(), uncertain: failure.uncertain === true };
        if (!options.invokeNative) await this.saveNativeDiagnostic().catch(() => {});
        throw failure;
      }
    };
    this.controlChain = Promise.resolve();
    this.controlClosing = false;
    this.lease = null;
    this.pending = null;
    this.lastAction = null;
    this.unknown = false;
    this.controlFault = null;
    this.requests = new Map();
    this.receiptRoot = null;
    this.caughtUp = false;
    this.previousViewState = 'disconnected';
    const createReader = this.createReader;
    this.createReader = options => {
      const reader = createReader(options);
      return { readNew: async () => {
        const result = await reader.readNew();
        this.caughtUp = !result.warnings?.some(warning => warning.code === 'READ_LIMIT_REACHED');
        return result;
      }, close: () => reader.close(), questions: () => reader.questions?.() || [], completion: () => reader.completion?.() || null,
      queueEvidence: () => reader.queueEvidence?.() || { sequence: 0, entries: [] },
      contextSnapshot: () => reader.contextSnapshot?.() || null,
      questionResolutions: () => reader.questionResolutions?.() || [],
      ...(typeof reader.relocate === 'function' ? {
        relocate: file => reader.relocate(file), continuity: () => reader.continuity(),
        verifyRelocation: (file, evidence) => reader.verifyRelocation(file, evidence) } : {}) };
    };
    this.on('transcript', event => {
      if (this.pending?.state !== 'queued' || this.pending.action !== 'send' || event.sourceId !== this.id ||
          event.role !== 'user' || event.seq <= this.pending.baselineSeq || typeof event.text !== 'string') return;
      if (hash(event.text) === this.pending.textHash) this.confirm('TRANSCRIPT_CONFIRMED');
    });
  }
  async saveNativeDiagnostic() {
    const { assertPrivateDirectory, readPrivateJsonSnapshot } = require('./private-config.cjs');
    await assertPrivateDirectory(this.projectRoot);
    await fs.mkdir(path.join(this.projectRoot, '.aimix-local', 'native-diagnostics'), { recursive: true });
    const directory = await assertPrivateDirectory(this.projectRoot, 'native-diagnostics');
    if (!isClaudeProfileId(this.id)) return;
    const relative = 'native-diagnostics/' + this.id + '.json';
    await readPrivateJsonSnapshot(this.projectRoot, relative, { optional: true });
    const temporary = path.join(directory, '.' + this.id + '-' + crypto.randomUUID() + '.tmp');
    try {
      await fs.writeFile(temporary, JSON.stringify({ version: 1, profileId: this.id, ...this.lastNativeError }) + '\n', { flag: 'wx', mode: 0o600 });
      await fs.rename(temporary, path.join(directory, this.id + '.json'));
    } finally { await fs.unlink(temporary).catch(() => {}); }
  }

  viewState() {
    if (this.closed || this.controlClosing || this.errorCode || this.controlFault) return 'error';
    if (!this.lease) return 'disconnected';
    if (this.unknown) return 'unknown';
    if (this.now() >= this.lease.expiresAt) return 'expired';
    if (this.pending) return 'pending';
    return 'active';
  }

  info() {
    const base = super.info();
    const healthy = base.capabilities.read;
    const state = this.viewState();
    const active = healthy && state === 'active';
    return { ...base, capabilities: {
      read: healthy, write: active && this.executionStatus === 'idle', stop: active && this.executionStatus === 'busy',
      screen: healthy && !this.controlClosing,
      connect: healthy && ['disconnected', 'expired'].includes(state) && !this.pending && this.executionStatus === 'idle',
      renew: healthy && ['active', 'expired'].includes(state) && Boolean(this.lease) && !this.unknown,
      disconnect: Boolean(this.lease)
    }, control: { available: healthy, state, expiresAt: this.lease?.expiresAt ?? null,
      ...(this.pending ? { pending: { requestId: this.pending.requestId, action: this.pending.action, state: this.pending.state, since: this.pending.since } } : {}),
      ...(this.lastAction ? { lastAction: { ...this.lastAction } } : {}) } };
  }

  state() {
    if (this.pending?.action === 'stop' && this.pending.state === 'queued' && this.pending.observedBusy && this.executionStatus === 'idle') {
      this.confirm('CLI_IDLE_OBSERVED', false);
    }
    const info = this.info();
    this.previousViewState = info.control.state;
    this.emit('state', { status: info.status, executionStatus: info.executionStatus, sourceStatus: info.sourceStatus,
      code: info.errorCode || this.controlFault, capabilities: info.capabilities, control: info.control,
      connectionRecovery: info.connectionRecovery });
  }

  readEvents(after = 0, paging) {
    const info = this.info();
    return { ...super.readEvents(after, paging), capabilities: info.capabilities, control: info.control };
  }

  screen() {
    return this.lock(async () => {
      this.requireHealthy();
      // Force the same native identity and registry checks as verify(true), but
      // do not mutate the write lease, pending action, execution-state cache or
      // confirmation state just because a read-only screen was requested.
      try {
        const identity = await this.identify(this.binding);
        if (!identity || identity.ok === false) throw controlError(codeOf(identity, 'PAL_IDENTIFY_FAILED'), '无法核对指定 Pal 进程。');
        this.assertProcessSnapshot(this.binding, identity);
        this.requireHealthy();
        const registry = await this.readRegistry(this.registryPath, this.binding);
        if (!registry || registry.pid !== this.binding.pid || typeof registry.sessionId !== 'string' ||
            registry.sessionId.toLowerCase() !== this.binding.sessionId.toLowerCase()) {
          throw controlError('PAL_REGISTRY_IDENTITY_MISMATCH', 'Pal 会话注册身份已变化。');
        }
      } catch (error) {
        if (!this.closed && !this.controlClosing) super.fail(error, 'PAL_SCREEN_IDENTITY_UNAVAILABLE');
        throw controlError(codeOf(error, 'PAL_SCREEN_IDENTITY_UNAVAILABLE'), '当前 Pal 身份无法核对，未读取文字快照。');
      }
      this.requireHealthy();
      let native;
      try { native = await this.native(this.request('screen')); }
      catch (error) { throw controlError(codeOf(error, 'SCREEN_CAPTURE_FAILED'), '无法读取指定 Pal 的当前文字快照；未发送输入。', 503); }
      this.requireHealthy();
      try { this.checkNative(native, 'SCREEN_CAPTURED'); }
      catch (error) { throw controlError(codeOf(error, 'SCREEN_IDENTITY_MISMATCH'), '文字快照身份或控制台成员核对未通过，未返回内容。'); }
      if (native.acknowledged !== false) throw controlError('NATIVE_PROTOCOL_ERROR', '文字快照返回格式无效。', 502);
      const screen = screenSnapshot(native.screen);
      const capturedAt = this.now();
      if (!Number.isSafeInteger(capturedAt) || capturedAt < 0) throw controlError('INVALID_CAPTURE_TIME', '无法确认快照时间。', 503);
      return { profileId: this.id, capturedAt, screen };
    });
  }

  lock(operation) {
    const run = this.controlChain.then(operation);
    this.controlChain = run.catch(() => {});
    return run;
  }

  requireHealthy() {
    if (this.closed || this.controlClosing) throw controlError('CONTROL_CLOSED', '控制会话正在关闭，禁止继续输入。');
    if (!super.info().capabilities.read) throw controlError('PAL_CONTROL_UNAVAILABLE', 'Pal 会话尚未通过只读身份校验。');
  }

  requireToken(token, allowExpired = false) {
    if (!this.lease) throw controlError('CONTROL_NOT_CONNECTED', '请先明确启用 Pal 控制。', 403);
    const expected = Buffer.from(this.lease.token);
    const actual = typeof token === 'string' ? Buffer.from(token) : Buffer.alloc(0);
    if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) {
      throw controlError('CONTROL_TOKEN_INVALID', '控制凭证无效；不会接管其他连接。', 403);
    }
    if (!allowExpired && this.now() >= this.lease.expiresAt) throw controlError('CONTROL_LEASE_EXPIRED', '控制租约已到期，请重新明确启用。', 403);
  }

  request(operation, extra = {}) {
    return { operation, pid: this.binding.pid, expectedExe: this.binding.executable, expectedCreatedAt: this.binding.createdAt,
      approvedConsolePids: [...this.approvedConsolePids], ...extra };
  }

  checkNative(result, expectedCode) {
    if (!result || result.ok !== true || result.code !== expectedCode || result.uncertain === true) {
      throw controlError(codeOf(result, 'NATIVE_PROTOCOL_ERROR'), '原生操作没有返回预期的确认。');
    }
    this.assertProcessSnapshot(this.binding, result);
    const members = memberList(result.consolePids, this.binding.pid);
    if (JSON.stringify(members) !== JSON.stringify(this.approvedConsolePids)) throw controlError('CONSOLE_MEMBERS_CHANGED', '控制台成员与明确批准的绑定不一致。');
  }

  async verifyRecoveryBinding() {
    // A plain probe checks identity and the complete original console-member
    // set. It does not check/move the editor, inject keys or acquire a lease.
    let result;
    try { result = await this.native(this.request('probe')); }
    catch (failure) {
      const mapped = { NATIVE_TIMEOUT: 'PAL_RECOVERY_HELPER_TIMEOUT', NATIVE_START_FAILED: 'PAL_RECOVERY_HELPER_START_FAILED',
        NATIVE_PIPE_FAILED: 'PAL_RECOVERY_HELPER_PIPE_FAILED' }[failure?.code];
      if (mapped && failure.uncertain !== true) throw controlError(mapped, '原窗口只读连接核对暂时失败。');
      throw failure;
    }
    this.checkNative(result, 'PROBE_OK');
  }

  // Runs the native proof of an operation: one console helper whose result
  // checkNative() holds against the bound PID, creation time, executable and
  // complete console-member set. That covers everything the identity-only
  // helper reads, so a successful proof also counts as the periodic identity
  // check. When the proof fails, the forced identity check is repeated: a
  // vanished or replaced process then still ends the session with its own
  // verdict, exactly as when that check ran first.
  async proveNative(run) {
    try { await run(); }
    catch (failure) {
      if (this.closed || this.controlClosing) throw failure;
      try { await super.verify(true); }
      catch (error) { super.fail(error); throw controlError(codeOf(error, 'PAL_IDENTITY_UNAVAILABLE'), 'Pal 身份已无法核对，已停止控制。'); }
      throw failure;
    }
    this.lastIdentityCheck = this.now();
    this.requireHealthy();
  }

  // nativeProof:false is only for a caller that runs its own proveNative()
  // immediately afterwards and before any reservation or input.
  async prepare(expectedStatus, { nativeProof = true } = {}) {
    this.requireHealthy();
    // Registry, session and state are read first, without starting the
    // identity-only helper: the console probe proves that same identity.
    try { await super.verifyRegistry(); }
    catch (error) { super.fail(error); throw controlError(codeOf(error, 'PAL_IDENTITY_UNAVAILABLE'), 'Pal 身份已无法核对，已停止控制。'); }
    this.requireHealthy();
    const matchesStatus = () => expectedStatus === null ? ['idle', 'busy'].includes(this.executionStatus) : this.executionStatus === expectedStatus;
    if (!matchesStatus()) throw controlError(expectedStatus === 'idle' ? 'PAL_NOT_IDLE' : expectedStatus === 'busy' ? 'PAL_NOT_BUSY' : 'PAL_STATE_UNAVAILABLE', expectedStatus === 'idle' ? 'Pal 当前不是空闲状态，不能发送。' : expectedStatus === 'busy' ? 'Pal 当前不忙，无需发送 Escape。' : 'Pal 执行状态无法核对。');
    if (nativeProof) {
      await this.proveNative(async () => {
        const probe = await this.native(this.request('probe'));
        this.checkNative(probe, 'PROBE_OK');
      });
    }
    this.requireHealthy();
    // Establish the confirmation baseline after catching up existing history.
    for (let attempt = 0; attempt < 10; attempt++) {
      await super.pump(); this.requireHealthy();
      if (this.caughtUp) break;
    }
    if (!this.caughtUp) throw controlError('TRANSCRIPT_NOT_CAUGHT_UP', '会话历史尚未同步完成，暂不发送。');
    try { await super.verify(false); }
    catch (error) { super.fail(error); throw controlError(codeOf(error, 'PAL_IDENTITY_UNAVAILABLE'), 'Pal 会话身份发生变化，已停止控制。'); }
    this.requireHealthy();
    if (!matchesStatus()) throw controlError(expectedStatus === 'idle' ? 'PAL_NOT_IDLE' : expectedStatus === 'busy' ? 'PAL_NOT_BUSY' : 'PAL_STATE_UNAVAILABLE', 'Pal 执行状态已变化，请重新核对。');
  }

  async ensureReceiptRoot() {
    const project = await fs.realpath(this.projectRoot);
    const parts = path.relative(this.projectRoot, this.receiptDirectory).split(path.sep);
    let current = project;
    for (const part of parts) {
      current = path.join(current, part);
      let stat;
      try { stat = await fs.lstat(current); }
      catch (error) {
        if (error.code !== 'ENOENT') throw error;
        try { await fs.mkdir(current, { mode: 0o700 }); } catch (created) { if (created.code !== 'EEXIST') throw created; }
        stat = await fs.lstat(current);
      }
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw controlError('RECEIPT_PATH_UNSAFE', '项目请求记录目录不能通过链接跳转。');
    }
    const real = await fs.realpath(current);
    if (!strictInside(project, real) || (this.receiptRoot && !samePath(real, this.receiptRoot))) throw controlError('RECEIPT_PATH_UNSAFE', '请求记录目录身份发生变化。');
    this.receiptRoot = real;
  }

  bindingFingerprint() {
    return hash(JSON.stringify(Object.fromEntries(BINDING_FIELDS.map(key => [key, this.binding[key]]))));
  }

  descriptor(action, text, requestId) {
    if (typeof requestId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(requestId)) throw controlError('INVALID_REQUEST_ID', '需要明确且有效的请求编号。', 400);
    return { version: 1, requestId, action, textHash: hash(text), bindingFingerprint: this.bindingFingerprint(),
      binding: Object.fromEntries(BINDING_FIELDS.map(key => [key, this.binding[key]])) };
  }

  sameRequest(existing, request) {
    if (existing?.version !== 1 || existing.requestId !== request.requestId || existing.action !== request.action ||
        existing.textHash !== request.textHash || existing.bindingFingerprint !== request.bindingFingerprint ||
        JSON.stringify(existing.binding) !== JSON.stringify(request.binding)) {
      throw controlError('REQUEST_ID_CONFLICT', '这个请求编号已用于不同内容、动作或进程绑定，禁止重复注入。');
    }
  }

  receiptPath(request) { return path.join(this.receiptRoot, hash(request.requestId) + '.json'); }

  async existing(request) {
    const cached = this.requests.get(request.requestId);
    if (cached) { this.sameRequest(cached, request); return cached; }
    await this.ensureReceiptRoot();
    const file = this.receiptPath(request);
    let stat;
    try { stat = await fs.lstat(file); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 16384) {
      this.markUnknown({ ...request, state: 'unknown', since: this.now() }, 'RECEIPT_UNREADABLE');
      throw controlError('CONTROL_OUTCOME_UNKNOWN', '已有请求记录无法核对，禁止再次输入。', 409, true);
    }
    let value;
    try { value = JSON.parse(await fs.readFile(file, 'utf8')); }
    catch {
      this.markUnknown({ ...request, state: 'unknown', since: this.now() }, 'RECEIPT_UNREADABLE');
      throw controlError('CONTROL_OUTCOME_UNKNOWN', '已有请求记录尚不完整，禁止再次输入。', 409, true);
    }
    this.sameRequest(value, request);
    const unknown = { ...request, state: 'unknown', code: 'REQUEST_ALREADY_RECORDED', since: this.now() };
    this.markUnknown(unknown, unknown.code);
    return unknown;
  }

  async reserve(request) {
    await this.ensureReceiptRoot();
    let handle;
    try {
      handle = await fs.open(this.receiptPath(request), 'wx', 0o600);
      const record = { ...request, registeredAt: this.now(), state: 'reserved' };
      await handle.writeFile(JSON.stringify(record) + '\n', 'utf8');
      await handle.sync();
    } catch (error) {
      if (error.code === 'EEXIST') {
        const existing = await this.existing(request);
        if (existing) return existing;
      }
      this.markUnknown({ ...request, state: 'unknown', since: this.now() }, 'REQUEST_DURABILITY_FAILED');
      throw controlError('CONTROL_OUTCOME_UNKNOWN', '请求记录未能持久确认，未继续输入；请解除控制后核对。', 409, true);
    } finally { if (handle) await handle.close(); }
    const record = { ...request, state: 'reserved', code: 'REQUEST_RESERVED', since: this.now(), baselineSeq: this.cursor, observedBusy: request.action === 'stop' };
    this.requests.set(request.requestId, record);
    return record;
  }

  actionView(record) { return { requestId: record.requestId, action: record.action, state: record.state, code: record.code }; }

  markUnknown(record, code) {
    record.state = 'unknown'; record.code = code;
    this.requests.set(record.requestId, record);
    this.pending = record; this.lastAction = this.actionView(record); this.unknown = true;
    this.state();
  }

  confirm(code, emit = true) {
    if (!this.pending || this.pending.state !== 'queued') return;
    const record = this.pending;
    record.state = 'confirmed'; record.code = code;
    this.lastAction = this.actionView(record); this.pending = null;
    if (emit) this.state();
  }

  responseFor(record, deduplicated = false) {
    if (record.state === 'unknown') throw controlError('CONTROL_OUTCOME_UNKNOWN', '这个请求的处理结果未知，禁止自动或手动重复注入。', 409, true);
    return { ...this.info(), requestId: record.requestId, action: record.action, code: record.code,
      acknowledged: record.state === 'confirmed', ...(deduplicated ? { deduplicated: true } : {}) };
  }

  connect({ inputReady } = {}) {
    return this.lock(async () => {
      this.requireHealthy();
      if (inputReady !== true) throw controlError('INPUT_READINESS_REQUIRED', '启用控制前请确认原 CLI 输入框为空，且当前由手机独占输入。', 400);
      if (this.lease && this.now() < this.lease.expiresAt) throw controlError('CONTROL_ALREADY_CONNECTED', '已有有效控制连接，不能抢占或替换其凭证。');
      if (this.pending || this.unknown || this.controlFault) throw controlError('CONTROL_RECONNECT_REQUIRED', '请先显式解除原控制连接，再重新确认输入状态。');
      await this.ensureReceiptRoot();
      await this.prepare('idle');
      this.requireHealthy();
      this.lease = { token: crypto.randomBytes(32).toString('base64url'), expiresAt: this.now() + LEASE_MS };
      this.lastAction = null; this.pending = null; this.unknown = false; this.controlFault = null;
      this.state();
      return { ...this.info(), controlToken: this.lease.token };
    });
  }

  perform(action, text, requestId, controlToken) {
    return this.lock(async () => {
      if (!['send', 'stop'].includes(action)) throw controlError('INVALID_CONTROL_ACTION', '不支持该控制动作。', 400);
      this.requireToken(controlToken); this.requireHealthy();
      if (action === 'send') validateText(text);
      const request = this.descriptor(action, text, requestId);
      const previous = await this.existing(request);
      if (previous) return this.responseFor(previous, true);
      if (this.unknown || this.controlFault) throw controlError('CONTROL_RECONNECT_REQUIRED', '结果未确认，请先解除控制并重新确认。');
      if (this.pending) throw controlError('CONTROL_ACTION_PENDING', '上一项输入仍在等待确认。');
      try { await this.prepare(action === 'send' ? 'idle' : 'busy'); }
      catch (error) {
        if (!['PAL_NOT_IDLE', 'PAL_NOT_BUSY', 'TRANSCRIPT_NOT_CAUGHT_UP', 'INPUT_NOT_EMPTY', 'INPUT_READINESS_UNKNOWN', 'LOCAL_PANEL_OPEN', 'KEYBINDINGS_CUSTOMIZED', 'EDITOR_QUEUE_NOT_EMPTY', 'EDITOR_STATUS_NOT_IDLE'].includes(error.code)) {
          this.controlFault = codeOf(error, 'CONTROL_VERIFY_FAILED'); this.state();
        }
        throw error;
      }
      this.requireToken(controlToken);
      const record = await this.reserve(request);
      if (record.state !== 'reserved') return this.responseFor(record, true);
      this.pending = record;
      try {
        this.requireHealthy();
        this.requireToken(controlToken);
        if (typeof this.beforeInput === 'function') await this.beforeInput(record);
        this.requireHealthy();
        this.requireToken(controlToken);
        const result = await this.native(this.request(action, action === 'send' ? { text, submit: true } : {}));
        const code = action === 'send' ? 'INPUT_QUEUED' : 'STOP_QUEUED';
        this.checkNative(result, code);
        const expectedEvents = action === 'send' ? (text.length + 1) * 2 : 2;
        if (result.acknowledged !== false || result.eventsWritten !== expectedEvents || (action === 'send' && result.submitted !== true)) {
          throw controlError('NATIVE_INPUT_UNCONFIRMED', '原生输入的完整入队情况无法确认。', 409, true);
        }
        record.state = 'queued'; record.code = code; record.since = this.now();
        this.lastAction = this.actionView(record);
        this.state();
        return this.responseFor(record);
      } catch (error) {
        this.markUnknown(record, codeOf(error, 'NATIVE_INPUT_UNCONFIRMED'));
        throw controlError('CONTROL_OUTCOME_UNKNOWN', '输入结果未知，已锁定后续操作；请核对 CLI 后解除并重新启用控制。', 409, true);
      }
    });
  }

  send(text, requestId, { controlToken } = {}) { return this.perform('send', text, requestId, controlToken); }
  stop({ requestId, controlToken } = {}) { return this.perform('stop', '', requestId, controlToken); }

  renew({ controlToken } = {}) {
    return this.lock(async () => {
      this.requireToken(controlToken, true); this.requireHealthy();
      if (this.unknown || this.controlFault || (this.pending && this.pending.state === 'unknown')) {
        throw controlError('CONTROL_RECONNECT_REQUIRED', '未知输入结果不能通过续租解除，请先解除并重新确认。');
      }
      const owner = this.lease;
      await this.prepare(null);
      this.requireHealthy(); this.requireToken(controlToken, true);
      if (owner !== this.lease) throw controlError('CONTROL_TOKEN_INVALID', '原控制连接已被替换。', 403);
      this.lease.expiresAt = this.now() + LEASE_MS;
      this.state();
      return this.info();
    });
  }

  disconnect({ controlToken } = {}) {
    return this.lock(async () => {
      if (!this.lease) return this.info();
      this.requireToken(controlToken, true);
      if (this.pending && this.pending.state !== 'confirmed') {
        this.pending.state = 'unknown'; this.pending.code = 'CONTROL_DISCONNECTED'; this.lastAction = this.actionView(this.pending);
      }
      this.lease = null; this.pending = null; this.unknown = false; this.controlFault = null;
      this.state();
      return this.info();
    });
  }

  pump() {
    return this.lock(async () => {
      await super.pump();
      if (this.pending?.state === 'queued' && this.now() - this.pending.since >= CONFIRM_MS) this.markUnknown(this.pending, 'CONFIRMATION_TIMEOUT');
      else if (this.viewState() !== this.previousViewState) this.state();
    });
  }

  close() {
    // Revoke synchronously before waiting for the serial queue. An operation
    // paused in probe/verify must not resume into a new input after shutdown.
    this.controlClosing = true;
    this.lease = null;
    return this.lock(async () => {
      if (this.pending) { this.pending.state = 'unknown'; this.pending.code = 'CONTROL_CLOSED'; }
      this.lease = null; this.pending = null; this.unknown = false;
      await super.close();
    });
  }
}

module.exports = { PalControlSession, invokeNative, screenSnapshot };
