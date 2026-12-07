'use strict';

const path = require('node:path');
const crypto = require('node:crypto');
const { runHelper, parseOutput } = require('./native-runner.cjs');
const { validateCodexTurnControlRequest } = require('./codex-turn-control.cjs');
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const HASH = /^[a-f0-9]{64}$/;
const REQUEST = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const MODES = ['full-access', 'default', 'read-only'];
const code = value => typeof value === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(value);
const failure = (name, uncertain = false) => ({ ok: false, code: code(name) ? name : 'CODEX_UI_CREATE_FAILED', submitted: false, uncertain });
const fail = () => { throw Object.assign(new Error('原桌面新建参数无效。'), { code: 'INVALID_CREATE_REQUEST' }); };
const hash = text => crypto.createHash('sha256').update(text, 'utf8').digest('hex');

function buildCodexCreateLink({ project, prompt } = {}) {
  const query = new URLSearchParams({ mode: 'codex' });
  if (project) query.set('projectId', project.id);
  if (prompt !== undefined) query.set('prompt', prompt);
  const url = 'codex://new?' + query.toString();
  // Keep below the Win32 activation command envelope; never truncate a prompt.
  if (url.length > 30000) throw Object.assign(new Error('新建消息编码后过长，请缩短消息。'), { code: 'CREATE_URI_TOO_LONG' });
  return url;
}

function validateCodexCreateRequest(value) {
  if (!object(value) || Object.keys(value).some(key => !['operation', 'binding', 'requestId', 'prompt', 'expectedPromptHash', 'project', 'expectedPermission'].includes(key)) ||
      !['probe', 'create'].includes(value.operation)) fail();
  validateCodexTurnControlRequest({ operation: 'identify', binding: value.binding });
  if (typeof value.binding.createdAt !== 'string') fail();
  if (value.operation === 'probe') {
    if (Object.keys(value).some(key => !['operation', 'binding'].includes(key))) fail();
  } else {
    if (!REQUEST.test(value.requestId || '') || typeof value.prompt !== 'string' || !value.prompt.trim() || value.prompt.length > 4000 ||
        /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value.prompt) || !HASH.test(value.expectedPromptHash || '') ||
        hash(value.prompt) !== value.expectedPromptHash || !MODES.includes(value.expectedPermission) || !Object.hasOwn(value, 'project')) fail();
    if (Array.from(value.prompt).some(char => { const point = char.codePointAt(0); return point >= 0xd800 && point <= 0xdfff; })) fail();
    if (value.project !== null) {
      const project = value.project;
      if (!object(project) || Object.keys(project).some(key => !['id', 'name', 'path'].includes(key)) ||
          typeof project.id !== 'string' || !project.id || project.id.length > 512 || /[\u0000-\u001f]/.test(project.id) ||
          typeof project.name !== 'string' || !project.name.trim() || project.name.length > 160 || /[\u0000-\u001f]/.test(project.name) ||
          typeof project.path !== 'string' || !/^[a-z]:[\\/]/i.test(project.path) || project.path.length > 32760 ||
          /[\u0000-\u001f]/.test(project.path) || project.path.split(/[\\/]/).includes('..')) fail();
    }
  }
  return JSON.parse(JSON.stringify(value));
}

function normalize(value, request) {
  if (!object(value) || typeof value.ok !== 'boolean' || !code(value.code) || typeof value.submitted !== 'boolean' || typeof value.uncertain !== 'boolean') throw new Error();
  if (!value.ok) return { ...failure(value.code, value.uncertain), submitted: value.submitted };
  const identity = value.identity, binding = request.binding;
  if (value.uncertain || !object(identity) || identity.pid !== binding.pid || identity.createdAt !== binding.createdAt ||
      typeof identity.exe !== 'string' || path.win32.normalize(identity.exe).toLowerCase() !== path.win32.normalize(binding.executable).toLowerCase()) throw new Error();
  const output = { ok: true, code: value.code, submitted: value.submitted, uncertain: false,
    identity: { pid: identity.pid, exe: identity.exe, createdAt: identity.createdAt } };
  if (request.operation === 'probe') {
    if (value.code !== 'CODEX_UI_CREATE_READY' || value.submitted || value.available !== true) throw new Error();
    return { ...output, available: true };
  }
  if (value.code !== 'CODEX_UI_CREATE_SUBMITTED' || !value.submitted || value.expectedPromptHash !== request.expectedPromptHash ||
      value.executionEnvironment !== 'local' ||
      !object(value.permission) || value.permission.mode !== request.expectedPermission || value.permission.source !== 'codex-desktop-composer' || value.permission.verified !== true) throw new Error();
  if (request.project === null ? value.project !== null || value.projectlessVerified !== true : !object(value.project) || value.project.id !== request.project.id || value.project.name !== request.project.name ||
      path.win32.normalize(value.project.path).toLowerCase() !== path.win32.normalize(request.project.path).toLowerCase() || value.project.verified !== true) throw new Error();
  if (typeof value.modelSelection !== 'string' || !value.modelSelection.trim() || value.modelSelection.length > 100 || /[\u0000-\u001f]/.test(value.modelSelection)) throw new Error();
  return { ...output, expectedPromptHash: request.expectedPromptHash, executionEnvironment: 'local', modelSelection: value.modelSelection, permission: { ...value.permission },
    project: request.project === null ? null : { ...request.project, verified: true }, projectlessVerified: request.project === null && value.projectlessVerified === true };
}

async function invokeCodexCreateControl(input, { pythonPath = 'python', spawnProcess, timeoutMs = input?.operation === 'probe' ? 8000 : 45000, signal } = {}) {
  let request;
  try { request = validateCodexCreateRequest(input); } catch (error) { return failure(error.code); }
  if (typeof pythonPath !== 'string' || !pythonPath || pythonPath.includes('\0') || !Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 60000) return failure('INVALID_OPTIONS');
  if (signal?.aborted) return failure('CODEX_CREATE_CANCELLED');
  const run = await runHelper({ pythonPath, script: path.join(__dirname, 'native', 'codex_create_ui.py'),
    input: { ...request, timeoutMs: timeoutMs - 500 }, timeoutMs, maxOutput: 16384, maxErrorOutput: 16384, signal, spawnProcess });
  // A create that reached the helper and then broke off may have opened the
  // conversation: an unknown outcome, never a retry.
  const uncertain = run.spawned && request.operation === 'create';
  if (!run.ok) {
    if (run.reason === 'spawn') return failure('CREATE_HELPER_UNAVAILABLE');
    return failure({ start: 'CREATE_HELPER_UNAVAILABLE', pipe: 'CREATE_HELPER_IO_FAILED', output: 'CREATE_RESPONSE_TOO_LARGE',
      'error-output': 'CREATE_RESPONSE_TOO_LARGE', timeout: 'CREATE_CONTROL_TIMEOUT', cancelled: 'CODEX_CREATE_CANCELLED' }[run.reason], uncertain);
  }
  try {
    const value = parseOutput(run);
    if (value === undefined || run.errorBytes || run.exitCode !== (value.ok ? 0 : 2)) throw new Error();
    return normalize(value, request);
  } catch { return failure('INVALID_CREATE_RESPONSE', uncertain); }
}

const probeCodexCreateControl = (binding, options) => invokeCodexCreateControl({ operation: 'probe', binding }, options);
module.exports = { invokeCodexCreateControl, probeCodexCreateControl, validateCodexCreateRequest, buildCodexCreateLink };
