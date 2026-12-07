'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { spawnSync } = require('node:child_process');
const { invokeCodexCreateControl, probeCodexCreateControl, validateCodexCreateRequest, buildCodexCreateLink } = require('../bridge/codex-create-control.cjs');
const binding = { pid: 4242, executable: 'C:\\Programs\\Codex\\Codex.exe', createdAt: '134374099725817461',
  appToolsPipePath: '\\\\.\\pipe\\codex-app-tools-44444444-4444-4444-8444-444444444444' };
const hash = value => crypto.createHash('sha256').update(value).digest('hex');
const project = { id: 'original-project', name: 'Same name', path: 'C:\\OriginalProject' };
const prompt = '保留原账号与所选权限。';
const request = { operation: 'create', binding, requestId: 'create-001', prompt, expectedPromptHash: hash(prompt), project, expectedPermission: 'full-access' };
function response(value) {
  return () => {
    const child = new EventEmitter(); child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.kill = () => {};
    child.stdin.on('finish', () => { child.stdout.write(JSON.stringify(value)); child.emit('close', value.ok ? 0 : 2); });
    return child;
  };
}

test('Codex UI creation validates exact text hash, explicit target and selected permission without tool overrides', () => {
  assert.deepEqual(validateCodexCreateRequest(request), request);
  for (const update of [{ expectedPromptHash: '0'.repeat(64) }, { prompt: '\ud800' }, { expectedPermission: 'bypass' },
    { project: { ...project, path: '\\\\other\\share' } }, { operation: 'probe' }, { approvalPolicy: 'never' }, { callerSource: 'chatgpt' }]) {
    assert.throws(() => validateCodexCreateRequest({ ...request, ...update }));
  }
  const url = new URL(buildCodexCreateLink(request));
  assert.equal(url.protocol, 'codex:'); assert.equal(url.hostname, 'new'); assert.equal(url.searchParams.get('mode'), 'codex');
  assert.equal(url.searchParams.get('projectId'), project.id); assert.equal(url.searchParams.get('prompt'), prompt);
  assert.equal(url.searchParams.has('permissions'), false);
  assert.throws(() => buildCodexCreateLink({ project, prompt: '文'.repeat(4000) }), { code: 'CREATE_URI_TOO_LONG' });
});

test('Codex UI probe stays read-only and creation returns verified composer evidence with exact original identity', async () => {
  const identity = { pid: binding.pid, exe: binding.executable, createdAt: binding.createdAt };
  const probe = await probeCodexCreateControl(binding, { spawnProcess: response({ ok: true, code: 'CODEX_UI_CREATE_READY', identity, submitted: false, uncertain: false, available: true }) });
  assert.equal(probe.available, true); assert.equal(probe.submitted, false);
  const value = { ok: true, code: 'CODEX_UI_CREATE_SUBMITTED', identity, submitted: true, uncertain: false,
    executionEnvironment: 'local', modelSelection: 'GPT-6.2 Astra Ultra',
    expectedPromptHash: hash(prompt), permission: { mode: 'full-access', source: 'codex-desktop-composer', verified: true }, project: { ...project, verified: true } };
  const created = await invokeCodexCreateControl(request, { spawnProcess: response(value) });
  assert.equal(created.ok, true); assert.equal(created.permission.mode, 'full-access'); assert.equal(created.project.path, project.path);
  for (const changed of [{ ...value, expectedPromptHash: '0'.repeat(64) }, { ...value, identity: { ...identity, pid: 111 } },
    { ...value, permission: { ...value.permission, mode: 'default' } }, { ...value, project: { ...value.project, id: 'other' } }]) {
    assert.equal((await invokeCodexCreateControl(request, { spawnProcess: response(changed) })).ok, false);
  }
});

test('projectless evidence must confirm no selected project rather than reuse a previous project silently', async () => {
  const value = { ok: true, code: 'CODEX_UI_CREATE_SUBMITTED', identity: { pid: binding.pid, exe: binding.executable, createdAt: binding.createdAt },
    submitted: true, uncertain: false, executionEnvironment: 'local', modelSelection: 'GPT-6.2 Astra Ultra', expectedPromptHash: hash(prompt), project: null,
    permission: { mode: 'full-access', source: 'codex-desktop-composer', verified: true } };
  assert.equal((await invokeCodexCreateControl({ ...request, project: null }, { spawnProcess: response(value) })).ok, false);
  value.projectlessVerified = true;
  assert.equal((await invokeCodexCreateControl({ ...request, project: null }, { spawnProcess: response(value) })).ok, true);
});

test('synthetic original-composer flow preserves drafts, guards project/permission, and sends at most once', () => {
  const result = spawnSync('python', ['-I', '-B', path.join(__dirname, 'fixtures/codex_create_ui_cases.py'),
    path.join(__dirname, '../bridge/native/codex_create_ui.py')], { encoding: 'utf8', windowsHide: true, timeout: 10000 });
  assert.equal(result.status, 0, result.stderr);
});
