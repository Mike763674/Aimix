'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');
const { ensureDirectory, readRegular, atomicWrite, acquireProcessLock, makeLogger, probeBridge, inspectProcess, processExists, findListeningProcess, adoptListener, sameIdentity, expectedIdentity, relayEnvironment, restartDelay, makeServices } = require('../tools/remote-runtime.cjs');
const { validateCertificate, legoArguments, publishCertificate, runLego } = require('../tools/renew-ip-certificate.cjs');
const temporaryRoot = path.join(__dirname, '.tmp');

async function temporaryProject(t) {
  await fs.mkdir(temporaryRoot, { recursive: true });
  const project = await fs.mkdtemp(path.join(temporaryRoot, 'remote-operations-'));
  t.after(async () => {
    const resolved = await fs.realpath(project), root = await fs.realpath(temporaryRoot);
    const relative = path.relative(root, resolved);
    assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative));
    await fs.rm(resolved, { recursive: true, force: true });
  });
  await ensureDirectory(project, 'remote');
  return project;
}

async function fixture() {
  const cert = await fs.readFile(path.join(__dirname, 'fixtures', 'tls-localhost-cert.pem'));
  const key = await fs.readFile(path.join(__dirname, 'fixtures', 'tls-localhost-key.pem'));
  return { cert, key, validation: { address: '127.0.0.1', now: Date.parse('2026-10-26T00:00:00Z'), roots: [cert] } };
}

test('process lock excludes duplicates and releases without a stale file', async t => {
  const project = await temporaryProject(t);
  const unlock = await acquireProcessLock(project, 'test-lock');
  await assert.rejects(acquireProcessLock(project, 'test-lock'), { code: 'REMOTE_ALREADY_RUNNING' });
  await unlock();
  const unlockAgain = await acquireProcessLock(project, 'test-lock');
  await unlockAgain();
});

test('private status writes replace complete files and reject hard links', async t => {
  const project = await temporaryProject(t);
  const file = path.join(project, '.aimix-local', 'remote', 'status.json');
  await atomicWrite(file, '{"state":"first"}');
  await atomicWrite(file, '{"state":"next"}');
  assert.deepEqual(JSON.parse(await readRegular(file)), { state: 'next' });
  const alias = path.join(project, '.aimix-local', 'remote', 'alias.json');
  await fs.link(file, alias);
  await assert.rejects(readRegular(file), { code: 'UNSAFE_REMOTE_FILE' });
  await assert.rejects(atomicWrite(file, 'changed'), { code: 'UNSAFE_REMOTE_FILE' });
});

test('bridge reuse probes only GET health and rejects an unrelated HTTP listener', async t => {
  const requests = [];
  let valid = true;
  const server = http.createServer((request, response) => {
    requests.push({ method: request.method, url: request.url });
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify(valid ? { ok: true, mode: 'lab', codexDesktopConfigured: true } : { ok: true }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  assert.equal(await probeBridge({ port: server.address().port }), true);
  valid = false;
  assert.equal(await probeBridge({ port: server.address().port }), false);
  assert.deepEqual(requests, [{ method: 'GET', url: '/api/health' }, { method: 'GET', url: '/api/health' }]);
});

test('process recovery requires PID, creation time, exact executable and original command', () => {
  const project = path.resolve('deployment-fixture');
  const service = makeServices(project).find(entry => entry.name === 'frpc');
  const record = { pid: 123, created: '2026-10-26T00:00:00.0000000Z', exe: service.executable, commandLine: '"' + service.executable + '" -c "' + service.args[1] + '"' };
  assert.equal(expectedIdentity(service, record), true);
  assert.equal(sameIdentity(record, { ...record }), true);
  assert.equal(sameIdentity(record, { ...record, created: '2026-10-26T01:00:00Z' }), false);
  assert.equal(sameIdentity(record, { ...record, commandLine: 'unrelated.exe' }), false);
  assert.equal(expectedIdentity(service, { ...record, commandLine: 'unrelated.exe' }), false);
  assert.equal(expectedIdentity(service, { ...record, exe: 'unrelated.exe' }), false);
  assert.deepEqual(makeServices(project).map(entry => entry.name), ['bridge', 'gateway', 'frpc']);
});

test('only the relay child loses inherited proxy variables and crash retries back off', () => {
  const original = { HTTPS_PROXY: 'private-value', http_proxy: 'other-private', ALL_PROXY: 'private', no_proxy: 'loopback', PATH: 'original-path', AIMIX_TEST: 'kept' };
  assert.deepEqual(relayEnvironment(original), { PATH: 'original-path', AIMIX_TEST: 'kept' });
  assert.equal(original.HTTPS_PROXY, 'private-value');
  assert.equal(restartDelay(1), 2000);
  assert.equal(restartDelay(3), 8000);
  assert.equal(restartDelay(100), 60000);
});

test('service logs rotate at a fixed bound and redact token-like values', async t => {
  const project = await temporaryProject(t);
  const directory = await ensureDirectory(project, 'remote/logs');
  const log = makeLogger(directory, 'fixture', { maximum: 200 });
  await log('token=not-for-log');
  await log('x'.repeat(150));
  await log('last');
  const current = await fs.readFile(path.join(directory, 'fixture.log'), 'utf8');
  const previous = await fs.readFile(path.join(directory, 'fixture.log.1'), 'utf8');
  assert.ok(!current.includes('not-for-log') && !previous.includes('not-for-log'));
  assert.match(current, /last/);
  assert.ok(current.length < 250 && previous.length < 250);
});

test('certificate validation rejects wrong IP, private key, trust anchor and validity', async () => {
  const { cert, key, validation } = await fixture();
  const result = validateCertificate(cert, key, validation);
  assert.equal(result.address, '127.0.0.1');
  assert.equal(result.expiresAt, '2040-01-01T00:00:00.000Z');
  assert.throws(() => validateCertificate(cert, key, { ...validation, address: '203.0.113.40' }), { code: 'CERTIFICATE_IP_MISMATCH' });
  assert.throws(() => validateCertificate(cert, key, { ...validation, roots: [] }), { code: 'CERTIFICATE_CHAIN_UNTRUSTED' });
  assert.throws(() => validateCertificate(cert, key, { ...validation, now: Date.parse('2041-01-01') }), { code: 'CERTIFICATE_VALIDITY_REJECTED' });
  assert.throws(() => validateCertificate(cert, key, { ...validation, now: Date.parse('2019-01-01') }), { code: 'CERTIFICATE_VALIDITY_REJECTED' });
  const otherKey = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1', privateKeyEncoding: { format: 'pem', type: 'pkcs8' }, publicKeyEncoding: { format: 'pem', type: 'spki' } }).privateKey;
  assert.throws(() => validateCertificate(cert, otherKey, validation), { code: 'CERTIFICATE_KEY_MISMATCH' });
});

test('publication does not touch the live identity when validation fails', async t => {
  const project = await temporaryProject(t);
  const { cert, key, validation } = await fixture();
  const first = await publishCertificate(project, cert, key, { validation });
  assert.equal(first.changed, true);
  assert.equal((await publishCertificate(project, cert, key, { validation })).changed, false);
  await assert.rejects(publishCertificate(project, cert, key, { validation: { ...validation, address: '192.0.2.1' } }), { code: 'CERTIFICATE_IP_MISMATCH' });
  assert.deepEqual(await fs.readFile(path.join(project, '.aimix-local', 'gateway', 'tls', 'fullchain.pem')), cert);
  assert.deepEqual(await fs.readFile(path.join(project, '.aimix-local', 'gateway', 'tls', 'privkey.pem')), key);
});

test('failed second replacement rolls back the first and removes staged files', async t => {
  const project = await temporaryProject(t);
  const { cert, key, validation } = await fixture();
  await publishCertificate(project, cert, key, { validation });
  let calls = 0;
  const rename = async (from, to) => { calls += 1; if (calls === 2) throw Object.assign(new Error('fixture'), { code: 'EACCES' }); return fs.rename(from, to); };
  await assert.rejects(publishCertificate(project, Buffer.concat([cert, Buffer.from('\n')]), Buffer.concat([key, Buffer.from('\n')]), { validation, rename }), { code: 'EACCES' });
  const directory = path.join(project, '.aimix-local', 'gateway', 'tls');
  assert.deepEqual(await fs.readFile(path.join(directory, 'fullchain.pem')), cert);
  assert.deepEqual(await fs.readFile(path.join(directory, 'privkey.pem')), key);
  assert.deepEqual((await fs.readdir(directory)).sort(), ['fullchain.pem', 'privkey.pem']);
});

test('production renewal uses the fixed IP, private path, key reuse and ACME ARI defaults', () => {
  const args = legoArguments(path.resolve('fixture'));
  assert.equal(args[0], 'run');
  assert.equal(args[args.indexOf('--server') + 1], 'letsencrypt');
  assert.equal(args[args.indexOf('--domains') + 1], '203.0.113.10');
  assert.equal(args[args.indexOf('--profile') + 1], 'shortlived');
  assert.equal(args[args.indexOf('--http.address') + 1], '127.0.0.1:43182');
  assert.ok(args.includes('--reuse-key'));
  assert.ok(!args.includes('--renew-force') && !args.includes('--ari-disable') && !args.includes('--insecure'));
});

test('ACME failures and timeouts cannot be mistaken for renewal success', async t => {
  const project = await temporaryProject(t);
  await runLego(process.execPath, ['-e', 'process.exit(0)'], { cwd: project, timeoutMs: 5000 });
  await assert.rejects(runLego(process.execPath, ['-e', 'process.stderr.write("rate limited; token=fixture-secret");process.exit(1)'], { cwd: project, timeoutMs: 5000 }), error => error.code === 'ACME_RATE_LIMITED' && !error.message.includes('fixture-secret'));
  await assert.rejects(runLego(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { cwd: project, timeoutMs: 100 }), { code: 'ACME_PROCESS_TIMEOUT' });
});

test('first relay configuration forwards HTTPS and ACME to their dedicated ports', async t => {
  const project = await temporaryProject(t), folder = path.join(project, 'tools');
  await fs.mkdir(folder);
  const generator = path.join(folder, 'prepare-remote-relay.py');
  await fs.copyFile(path.join(__dirname, '../tools/prepare-remote-relay.py'), generator);
  const run = spawnSync('python', ['-B', generator], { windowsHide: true, encoding: 'utf8' });
  if (run.error?.code === 'ENOENT' || run.stderr?.includes("No module named 'cryptography'")) {
    t.skip('Relay provisioning requires Python with cryptography'); return;
  }
  assert.equal(run.status, 0, 'isolated relay bundle builds');
  const report = JSON.parse(run.stdout), directory = path.join(project, '.aimix-local', 'remote');
  assert.deepEqual(report.allowedRelayPorts, [4443, 47080]);
  const server = await fs.readFile(path.join(directory, 'server-bundle', 'frps.toml'), 'utf8');
  const client = await fs.readFile(path.join(directory, 'frpc.toml'), 'utf8');
  assert.deepEqual([...server.matchAll(/single = (\d+)/g)].map(match => Number(match[1])), [4443, 47080]);
  assert.equal(Number(/^bindPort = (\d+)$/m.exec(server)?.[1]), 7000);
  assert.equal(Number(/^serverPort = (\d+)$/m.exec(client)?.[1]), 7000);
  assert.deepEqual([...client.matchAll(/^localPort = (\d+)\r?\nremotePort = (\d+)$/gm)]
    .map(match => [Number(match[1]), Number(match[2])]), [[43181, 4443], [43182, 47080]]);
});

test('public verification follows the replacement IP while keeping TLS and fixture-only target boundaries', () => {
  const { PUBLIC_IP } = require('../tools/renew-ip-certificate.cjs');
  const verification = require('../tools/verify-public-relay.cjs');
  assert.equal(verification.HOST, PUBLIC_IP); assert.equal(verification.ORIGIN, 'https://203.0.113.10:4443');
  const options = verification.requestOptions('/api/bootstrap', 'GET', { Host: 'invalid.example' });
  assert.equal(options.hostname, '203.0.113.10'); assert.equal(options.port, 4443);
  assert.equal(verification.requestOptions('/api/health', 'GET').headers.Host, '203.0.113.10:4443');
  assert.equal(options.rejectUnauthorized, true); assert.equal(options.servername, ''); assert.equal(options.minVersion, 'TLSv1.2');
  assert.equal(options.checkServerIdentity, require('node:tls').checkServerIdentity);
  verification.verifyTarget('POST', '/api/profiles/lab-claude/messages');
  for (const target of ['/api/profiles/pal-cli-lab/messages', '/api/profiles/claude-spare/stop', '/api/profiles/codex-11111111-1111-4111-8111-111111111111/messages']) {
    assert.throws(() => verification.verifyTarget('POST', target), { code: 'UNSAFE_VERIFICATION_TARGET' });
  }
});

test('Windows process recovery verifies a persisted identity and detects its actual exit', async t => {
  if (process.platform !== 'win32') return;
  const project = await temporaryProject(t);
  const script = path.join(project, 'process-identity-中文.cjs');
  await fs.writeFile(script, 'setInterval(() => {}, 1000);\n');
  const child = spawn(process.execPath, [script], { windowsHide: true, stdio: 'ignore' });
  await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
  t.after(() => { if (child.exitCode === null) child.kill(); });
  const record = await inspectProcess(child.pid);
  assert.equal(expectedIdentity({ executable: process.execPath, args: [script] }, record), true);
  const restored = JSON.parse(JSON.stringify(record));
  assert.equal(sameIdentity(restored, await inspectProcess(child.pid)), true);
  const exited = new Promise(resolve => child.once('exit', resolve));
  child.kill(); await exited;
  assert.equal(await inspectProcess(restored.pid), null);
});

test('an empty or failed process query means exited only when the PID no longer exists', async () => {
  const record = { pid: 4242, exe: 'C:\\node.exe', commandLine: 'node bridge', created: '2026-10-29T23:36:02.5010000Z' };
  const unused = () => { throw new Error('not consulted'); };
  assert.equal(await inspectProcess(4242, { query: async () => record, exists: unused }), record);
  assert.equal(await inspectProcess(4242, { query: async () => null, exists: () => false }), null);
  // The 2026-10-31 false exit: WMI returned no row while the bridge kept running.
  await assert.rejects(inspectProcess(4242, { query: async () => null, exists: () => true }), { code: 'PROCESS_QUERY_INCONCLUSIVE' });
  const failure = Object.assign(new Error('wmi'), { code: 'ETIMEDOUT' });
  await assert.rejects(inspectProcess(4242, { query: async () => { throw failure; }, exists: () => true }), failure);
  assert.equal(await inspectProcess(4242, { query: async () => { throw failure; }, exists: () => false }), null);
  assert.equal(await inspectProcess(0, { query: unused, exists: unused }), null);
  assert.equal(processExists(process.pid), true);
  assert.equal(processExists(2147483645), false);
});

test('only the exact AImix process listening on its fixed port can be adopted', async () => {
  const service = { name: 'bridge', executable: 'C:\\Program Files\\nodejs\\node.exe', args: ['C:\\AImix\\bridge\\server.cjs'], port: 43180 };
  const exact = { pid: 35420, exe: 'C:\\Program Files\\nodejs\\node.exe', commandLine: '"C:\\Program Files\\nodejs\\node.exe" C:\\AImix\\bridge\\server.cjs', created: '2026-10-29T23:36:02.5010000Z' };
  const owner = async port => { assert.equal(port, 43180); return 35420; };
  assert.deepEqual(await adoptListener(service, { find: owner, inspect: async () => exact }), exact);
  assert.equal(await adoptListener(service, { find: owner, inspect: async () => ({ ...exact, commandLine: 'node other.cjs' }) }), null);
  assert.equal(await adoptListener(service, { find: owner, inspect: async () => ({ ...exact, exe: 'C:\\other\\node.exe' }) }), null);
  assert.equal(await adoptListener(service, { find: async () => null, inspect: async () => exact }), null);
  assert.equal(await adoptListener(service, { find: async () => { throw new Error('listener query failed'); }, inspect: async () => exact }), null);
  assert.equal(await adoptListener(service, { find: owner, inspect: async () => { throw Object.assign(new Error('wmi'), { code: 'PROCESS_QUERY_INCONCLUSIVE'}); } }), null);
});

test('Windows listener lookup finds the exact owner of a loopback port and adopts nothing else', async t => {
  if (process.platform !== 'win32') return;
  const project = await temporaryProject(t);
  const script = path.join(project, 'listener-中文.cjs');
  await fs.writeFile(script, "const s=require('net').createServer();s.listen(0,'127.0.0.1',()=>process.stdout.write(s.address().port+'\\n'));\n");
  const child = spawn(process.execPath, [script], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
  t.after(() => { if (child.exitCode === null) child.kill(); });
  const port = await new Promise((resolve, reject) => { child.stdout.once('data', chunk => resolve(Number(String(chunk).trim()))); child.once('error', reject); });
  assert.equal(await findListeningProcess(port), child.pid);
  const service = { name: 'bridge', executable: process.execPath, args: [script], port };
  const adopted = await adoptListener(service);
  assert.equal(adopted.pid, child.pid);
  assert.equal(sameIdentity(adopted, await inspectProcess(child.pid)), true);
  assert.equal(await adoptListener({ ...service, args: [path.join(project, 'other.cjs')] }), null);
  const exited = new Promise(resolve => child.once('exit', resolve));
  child.kill(); await exited;
  assert.equal(await adoptListener(service), null);
});

test('windowless WSH launcher waits, preserves the Node exit result and restricts actions', async t => {
  if (process.platform !== 'win32') return;
  const project = await temporaryProject(t);
  const fixtureProject = path.join(project, 'hidden 中文 path');
  const directory = path.join(fixtureProject, 'tools');
  await fs.mkdir(directory, { recursive: true });
  const launcher = path.join(directory, 'run-remote-hidden.vbs');
  await fs.copyFile(path.join(__dirname, '..', 'tools', 'run-remote-hidden.vbs'), launcher);
  const script = path.join(directory, 'remote-runtime.cjs');
  await fs.writeFile(script, "require('fs').writeFileSync(require('path').join(__dirname,'ready.json'),JSON.stringify({cwd:process.cwd()}));process.exit(37);\n");
  const wscript = path.join(process.env.SystemRoot, 'System32', 'wscript.exe');
  const result = spawnSync(wscript, ['//B', '//NoLogo', launcher, process.execPath, 'runtime'], { windowsHide: true, timeout: 30000, encoding: 'utf8' });
  assert.equal(result.error, undefined);
  assert.equal(result.status, 37);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(directory, 'ready.json'))), { cwd: fixtureProject });
  await fs.unlink(path.join(directory, 'ready.json'));
  const rejected = spawnSync(wscript, ['//B', '//NoLogo', launcher, process.execPath, 'arbitrary-script.cjs'], { windowsHide: true, timeout: 30000, encoding: 'utf8' });
  assert.equal(rejected.status, 64);
  await assert.rejects(fs.access(path.join(directory, 'ready.json')), { code: 'ENOENT' });
});

test('task installer selects one executable when PATH resolves several Node applications', async () => {
  if (process.platform !== 'win32') return;
  const source = await fs.readFile(path.join(__dirname, '..', 'tools', 'install-remote-tasks.ps1'), 'utf8');
  const selection = source.match(/^\$aimixNodeCommand = .+$/m)?.[0];
  const assignment = source.match(/^\$aimixNode = .+$/m)?.[0];
  assert.ok(selection && assignment);
  const quote = text => "'" + text.replaceAll("'", "''") + "'";
  const command = 'function Get-Command { param($Name,$CommandType,$ErrorAction) @([pscustomobject]@{Source=' + quote(process.execPath) + '}, [pscustomobject]@{Source="C:\\missing-second-runtime\\node.exe"}) }; ' + selection + '; ' + assignment + '; [pscustomobject]@{path=$aimixNode;single=($aimixNode -is [string]);exists=(Test-Path -LiteralPath $aimixNode -PathType Leaf)} | ConvertTo-Json -Compress';
  const powershell = path.join(process.env.ProgramFiles, 'PowerShell', '7', 'pwsh.exe');
  const result = spawnSync(powershell, ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', Buffer.from(command, 'utf16le').toString('base64')], { windowsHide: true, timeout: 30000, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { path: process.execPath, single: true, exists: true });
});

test('a failed adoption is retried after its cooldown even while the supervisor keeps passing every five seconds', () => {
  const { adoptionAttempt } = require('../tools/remote-runtime.cjs');
  const service = { name: 'gateway', nextAdoption: 0 };
  const attempts = [];
  for (let at = 0; at <= 65000; at += 5000) if (adoptionAttempt(service, at)) attempts.push(at);
  assert.deepEqual(attempts, [0, 30000, 60000]);
});

test('an adopted gateway is asked to stop over its admin pipe and given time to exit before any hard stop', async () => {
  const { stopAdoptedGateway } = require('../tools/remote-runtime.cjs');
  const identity = { pid: 4321, created: '1', exe: 'node.exe', commandLine: 'node gateway/start.cjs' };
  const requests = [];
  let alive = 3;
  assert.equal(await stopAdoptedGateway(identity, { project: 'P', request: async value => { requests.push(value); },
    exists: () => alive-- > 0, waitMs: 2000, pollMs: 5 }), true);
  assert.deepEqual(requests, [{ projectRoot: 'P', command: 'shutdown', expectPid: 4321 }]);
  let polled = 0;
  assert.equal(await stopAdoptedGateway(identity, { request: async () => { throw Object.assign(new Error(), { code: 'ADMIN_ENDPOINT_MISMATCH' }); },
    exists: () => { polled++; return true; }, waitMs: 2000, pollMs: 5 }), false, 'no stop request reached it: the caller falls back at once');
  assert.equal(polled, 0);
  const started = Date.now();
  assert.equal(await stopAdoptedGateway(identity, { request: async () => ({ shutdownAccepted: true }), exists: () => true, waitMs: 60, pollMs: 5 }), false);
  assert.ok(Date.now() - started >= 55, 'waited for the bound before giving up');
});
