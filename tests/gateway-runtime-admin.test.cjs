'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const net = require('node:net');
const { spawnSync } = require('node:child_process');
const { DeviceStore } = require('../gateway/device-store.cjs');
const { createGatewayAdmin, requestGatewayAdmin, validateRequest, parseEndpoint } = require('../gateway/admin-ipc.cjs');

test('admin protocol accepts only fixed management operations and local random pipe endpoints', () => {
  for (const command of ['status', 'devices', 'pair', 'revoke-all', 'shutdown']) assert.equal(validateRequest({ command }).command, command);
  for (const value of [{ command: 'stop' }, { command: 'shutdown', id: '11111111-1111-4111-8111-111111111111' }, { command: 'shutdown', label: 'x' },
    { command: 'pair', path: 'other' }, { command: 'status', id: 'bad' }, { command: 'revoke', id: 'invalid' }, { command: 'pair', token: 'bad' }]) {
    assert.throws(() => validateRequest(value), { code: 'ADMIN_INVALID_REQUEST' });
  }
  for (const pipe of ['127.0.0.1:43181', '\\\\remote\\pipe\\aimix', '\\\\.\\pipe\\other']) {
    assert.throws(() => parseEndpoint({ version: 1, pipe, pid: 1234, token: 'x'.repeat(43), createdAt: 1 }), { code: 'ADMIN_ENDPOINT_INVALID' });
  }
});

test('local admin pipe has explicit Windows ACL, authenticated one-shot commands and uses the live device store', {
  skip: process.platform !== 'win32' ? 'Windows gateway IPC only' : false, timeout: 25000
}, async t => {
  const root = path.join(__dirname, '.tmp'); await fs.mkdir(root, { recursive: true });
  const projectRoot = await fs.mkdtemp(path.join(root, 'gateway-runtime-admin-'));
  const deviceStore = new DeviceStore({ projectRoot }); await deviceStore.initialize();
  const admin = createGatewayAdmin({ projectRoot, publicOrigin: 'https://localhost', deviceStore, getStatus: () => ({ synthetic: true }) });
  t.after(async () => {
    await admin.close(); const resolved = await fs.realpath(projectRoot), relative = path.relative(await fs.realpath(root), resolved);
    assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative)); await fs.rm(resolved, { recursive: true, force: true });
  });
  await admin.listen();
  const request = value => requestGatewayAdmin({ projectRoot, ...value });
  const endpointFile = path.join(projectRoot, '.aimix-local/gateway/admin/endpoint.json');
  const endpoint = JSON.parse(await fs.readFile(endpointFile, 'utf8'));
  assert.equal((await request({ command: 'status' })).synthetic, true);
  assert.equal(JSON.stringify(await request({ command: 'status' })).includes(endpoint.token), false);
  const duplicate = createGatewayAdmin({ projectRoot, publicOrigin: 'https://localhost', deviceStore });
  try { await assert.rejects(duplicate.listen(), { code: 'ADMIN_ALREADY_RUNNING' }); } finally { await duplicate.close(); }
  assert.equal((await request({ command: 'status' })).synthetic, true, 'a second runtime must not replace a live endpoint');
  await assert.rejects(request({ command: 'shutdown' }), { code: 'SHUTDOWN_UNAVAILABLE' }, 'an admin without a stop hook refuses shutdown');

  const ps = path.join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe');
  const aclResult = spawnSync(ps, ['-NoProfile', '-NonInteractive', '-Command', `
    $fileAcl = Get-Acl -LiteralPath $env:AIMIX_TEST_ADMIN_FILE
    $client = [IO.Pipes.NamedPipeClientStream]::new('.', $env:AIMIX_TEST_ADMIN_PIPE, [IO.Pipes.PipeAccessRights]'ReadWrite, ReadPermissions', [IO.Pipes.PipeOptions]::None, [Security.Principal.TokenImpersonationLevel]::Anonymous, [IO.HandleInheritability]::None)
    $client.Connect(2000)
    try { $pipeAcl = $client.GetAccessControl(); $rules = @($pipeAcl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]) | ForEach-Object { @{ sid=$_.IdentityReference.Value; type=$_.AccessControlType.ToString() } }); @{ pipe=$rules; file=@($fileAcl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]) | ForEach-Object { @{sid=$_.IdentityReference.Value;type=$_.AccessControlType.ToString()} }); current=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value } | ConvertTo-Json -Compress -Depth 5 } finally { $client.Dispose() }
  `], { encoding: 'utf8', windowsHide: true, timeout: 7000,
    env: { ...process.env, PSModulePath: path.join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/Modules'), AIMIX_TEST_ADMIN_FILE: endpointFile, AIMIX_TEST_ADMIN_PIPE: endpoint.pipe.slice('\\\\.\\pipe\\'.length) } });
  assert.equal(aclResult.status, 0, 'synthetic ACL query must succeed: ' + aclResult.stderr);
  const permissions = JSON.parse(aclResult.stdout);
  for (const rules of [permissions.pipe, permissions.file]) {
    assert.ok(rules.some(rule => rule.sid === 'S-1-5-2' && rule.type === 'Deny'), 'remote NETWORK identities must be denied');
    assert.deepEqual(rules.filter(rule => rule.type === 'Allow').map(rule => rule.sid).sort(), [permissions.current, 'S-1-5-18'].sort());
  }

  const raw = payload => new Promise((resolve, reject) => {
    const socket = net.createConnection(endpoint.pipe); let result = '';
    const timer = setTimeout(() => { socket.destroy(); reject(new Error('synthetic IPC timed out')); }, 4000);
    socket.setEncoding('utf8'); socket.once('connect', () => socket.write(JSON.stringify(payload) + '\n'));
    socket.on('data', chunk => { result += chunk; if (result.includes('\n')) { clearTimeout(timer); socket.destroy(); resolve(JSON.parse(result)); } });
    socket.once('error', reject);
  });
  assert.equal((await raw({ command: 'pair', token: 'x'.repeat(43) })).error.code, 'ADMIN_AUTH_REQUIRED');
  assert.equal((await raw({ command: 'arbitrary-command', token: endpoint.token })).error.code, 'ADMIN_INVALID_REQUEST');
  const code = await request({ command: 'pair', label: 'Synthetic remote acceptance' });
  assert.equal(new URL(code.url).hash, '#pair=' + code.code);
  const paired = await deviceStore.pair(code.code);
  await assert.rejects(deviceStore.pair(code.code), { code: 'PAIRING_CODE_INVALID' });
  assert.equal((await request({ command: 'devices' }))[0].id, paired.device.id);
  assert.deepEqual(await request({ command: 'revoke', id: paired.device.id }), { revoked: true });
  assert.equal(await deviceStore.authenticate(paired.token), null);
  const unused = await request({ command: 'pair' });
  await request({ command: 'revoke-all' }); await assert.rejects(deviceStore.pair(unused.code), { code: 'PAIRING_CODE_INVALID' });

  // Client-side safe path reading rejects hardlinks before opening IPC.
  const saved = await fs.readFile(endpointFile); await fs.rename(endpointFile, endpointFile + '.saved'); await fs.link(endpointFile + '.saved', endpointFile);
  await assert.rejects(request({ command: 'status' }), { code: 'PRIVATE_CONFIG_PATH' });
  await fs.unlink(endpointFile); await fs.unlink(endpointFile + '.saved'); await fs.writeFile(endpointFile, saved);
  await admin.close(); await assert.rejects(fs.stat(endpointFile), { code: 'ENOENT' });
});

test('an authenticated shutdown request is answered first, then runs the gateway graceful stop; only for the exact endpoint process', {
  skip: process.platform !== 'win32' ? 'Windows gateway IPC only' : false, timeout: 25000
}, async t => {
  const root = path.join(__dirname, '.tmp'); await fs.mkdir(root, { recursive: true });
  const projectRoot = await fs.mkdtemp(path.join(root, 'gateway-runtime-shutdown-'));
  const deviceStore = new DeviceStore({ projectRoot }); await deviceStore.initialize();
  let stops = 0;
  const admin = createGatewayAdmin({ projectRoot, publicOrigin: 'https://localhost', deviceStore, requestShutdown: () => { stops++; } });
  t.after(async () => {
    await admin.close(); const resolved = await fs.realpath(projectRoot), relative = path.relative(await fs.realpath(root), resolved);
    assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative)); await fs.rm(resolved, { recursive: true, force: true });
  });
  await admin.listen();
  await assert.rejects(requestGatewayAdmin({ projectRoot, command: 'shutdown', expectPid: process.pid + 1 }), { code: 'ADMIN_ENDPOINT_MISMATCH' });
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(stops, 0, 'nothing is sent to an endpoint of another process');
  assert.deepEqual(await requestGatewayAdmin({ projectRoot, command: 'shutdown', expectPid: process.pid }), { shutdownAccepted: true });
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(stops, 1, 'the graceful stop runs once, after the reply');
});

test('admin close during initialization never leaves a pipe or endpoint, and a crashed stale endpoint is safely replaced', {
  skip: process.platform !== 'win32' ? 'Windows gateway IPC only' : false, timeout: 15000
}, async () => {
  const root = path.join(__dirname, '.tmp'); await fs.mkdir(root, { recursive: true });
  const projectRoot = await fs.mkdtemp(path.join(root, 'gateway-runtime-race-'));
  const deviceStore = new DeviceStore({ projectRoot }); await deviceStore.initialize();
  const interrupted = createGatewayAdmin({ projectRoot, publicOrigin: 'https://localhost', deviceStore });
  let restarted;
  try {
    const starting = interrupted.listen(); const closing = interrupted.close();
    await assert.rejects(starting, { code: 'ADMIN_NOT_RUNNING' }); await closing;
    assert.equal(interrupted.status().state, 'closed');
    const directory = path.join(projectRoot, '.aimix-local/gateway/admin'); await fs.mkdir(directory, { recursive: true });
    const endpointFile = path.join(directory, 'endpoint.json');
    await fs.writeFile(endpointFile, JSON.stringify({ version: 1, pipe: '\\\\.\\pipe\\aimix-gateway-admin-' + 'b'.repeat(64), token: 'x'.repeat(43), pid: 2147483647, createdAt: 1 }));
    restarted = createGatewayAdmin({ projectRoot, publicOrigin: 'https://localhost', deviceStore });
    await restarted.listen();
    assert.equal((await requestGatewayAdmin({ projectRoot, command: 'status' })).admin.state, 'ready');
  } finally {
    await interrupted.close(); await restarted?.close();
    const resolved = await fs.realpath(projectRoot), relative = path.relative(await fs.realpath(root), resolved);
    assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative)); await fs.rm(resolved, { recursive: true, force: true });
  }
});
