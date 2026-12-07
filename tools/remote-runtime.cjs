'use strict';

// Owns only the AImix bridge, gateway and the single-purpose frpc child. No AI
// process, network setting, account directory or user request is changed here.
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const http = require('node:http');
const net = require('node:net');
const { spawn, execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { assertPrivateDirectory } = require('../bridge/private-config.cjs');
const { requestGatewayAdmin } = require('../gateway/admin-ipc.cjs');
const execFileAsync = promisify(execFile);
const PROJECT = path.resolve(__dirname, '..');
const fault = code => Object.assign(new Error(code), { code });
const safeCode = error => /^[A-Z0-9_]{1,64}$/.test(error?.code || '') ? error.code : 'REMOTE_OPERATION_FAILED';

async function ensureDirectory(project, relative) {
  let current = path.join(project, '.aimix-local');
  await fs.mkdir(current, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error; });
  await assertPrivateDirectory(project);
  let partPath = '';
  for (const part of relative.split('/').filter(Boolean)) {
    if (!/^[A-Za-z0-9_-]+$/.test(part)) throw fault('UNSAFE_REMOTE_DIRECTORY');
    current = path.join(current, part); partPath += (partPath ? '/' : '') + part;
    await fs.mkdir(current, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error; });
    await assertPrivateDirectory(project, partPath);
  }
  return current;
}

async function readRegular(file, maximum = 262144, optional = false) {
  let handle;
  try {
    const before = await fs.lstat(file, { bigint: true });
    if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1n || before.size > BigInt(maximum)) throw fault('UNSAFE_REMOTE_FILE');
    handle = await fs.open(file, 'r');
    const opened = await handle.stat({ bigint: true });
    if (!opened.isFile() || opened.nlink !== 1n || opened.dev !== before.dev || opened.ino !== before.ino) throw fault('REMOTE_FILE_CHANGED');
    const bytes = Buffer.alloc(maximum + 1);
    let bytesRead = 0;
    while (bytesRead < bytes.length) {
      const chunk = await handle.read(bytes, bytesRead, bytes.length - bytesRead, bytesRead);
      if (!chunk.bytesRead) break;
      bytesRead += chunk.bytesRead;
    }
    const after = await handle.stat({ bigint: true });
    const named = await fs.lstat(file, { bigint: true });
    if (bytesRead > maximum || BigInt(bytesRead) !== opened.size || after.size !== opened.size || after.mtimeNs !== opened.mtimeNs || named.ino !== opened.ino || named.dev !== opened.dev || named.isSymbolicLink()) throw fault('REMOTE_FILE_CHANGED');
    return bytes.subarray(0, bytesRead);
  } catch (error) { if (optional && error.code === 'ENOENT') return null; throw error; }
  finally { await handle?.close(); }
}

async function atomicWrite(file, bytes) {
  await readRegular(file, 2 * 1024 * 1024, true);
  const temporary = path.join(path.dirname(file), '.' + path.basename(file) + '.' + crypto.randomUUID() + '.tmp');
  let handle;
  try {
    handle = await fs.open(temporary, 'wx', 0o600);
    await handle.writeFile(bytes); await handle.sync(); await handle.close(); handle = null;
    await fs.rename(temporary, file);
  } finally { await handle?.close(); await fs.unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; }); }
}

async function acquireProcessLock(project, name) {
  if (!/^[a-z-]+$/.test(name)) throw fault('INVALID_LOCK_NAME');
  const digest = crypto.createHash('sha256').update(path.resolve(project).toLowerCase()).digest('hex').slice(0, 28);
  const endpoint = process.platform === 'win32' ? '\\\\.\\pipe\\aimix-' + name + '-' + digest : path.join(project, '.aimix-local', 'remote', name + '.sock');
  const server = net.createServer(socket => socket.end());
  await new Promise((resolve, reject) => {
    server.once('error', error => reject(error.code === 'EADDRINUSE' ? fault('REMOTE_ALREADY_RUNNING') : error));
    server.listen(endpoint, () => { server.removeAllListeners('error'); server.on('error', () => {}); resolve(); });
  });
  return () => new Promise(resolve => server.close(resolve));
}

function makeLogger(directory, name, { maximum = 1024 * 1024, maxQueued = 256 } = {}) {
  const file = path.join(directory, name + '.log');
  let chain = Promise.resolve();
  let queued = 0;
  const write = value => {
    if (queued >= maxQueued) return chain;
    queued += 1;
    const clean = String(value).replace(/\u001b\[[0-9;]*[A-Za-z]/g, '').replace(/(token|password|authorization|pair=)(\s*[:=]?\s*)\S+/ig, '$1$2[REDACTED]').slice(0, 16384);
    chain = chain.then(async () => {
      const line = new Date().toISOString() + ' ' + clean.trimEnd() + '\n';
      const lineBytes = Buffer.byteLength(line);
      let currentSize = 0;
      try {
        const stat = await fs.lstat(file);
        if (!stat.isFile() || stat.isSymbolicLink()) throw fault('UNSAFE_REMOTE_FILE');
        currentSize = stat.size;
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
      if (currentSize > 0 && currentSize + lineBytes > maximum) {
        const bytes = await readRegular(file, maximum + 32768, true);
        if (bytes) { await atomicWrite(file + '.1', bytes); await atomicWrite(file, Buffer.alloc(0)); }
      }
      await fs.appendFile(file, line, { mode: 0o600 });
    }).catch(() => {}).finally(() => { queued = Math.max(0, queued - 1); });
    return chain;
  };
  write.flush = () => chain;
  return write;
}

function probeBridge({ port = 43180, timeout = 1500 } = {}) {
  return new Promise(resolve => {
    const request = http.get({ hostname: '127.0.0.1', port, path: '/api/health', agent: false, timeout }, response => {
      let data = '';
      response.on('data', chunk => { data += chunk; if (data.length > 8192) response.destroy(); });
      response.on('end', () => {
        try { const value = JSON.parse(data); resolve(response.statusCode === 200 && value.ok === true && value.mode === 'lab' && typeof value.codexDesktopConfigured === 'boolean'); }
        catch { resolve(false); }
      });
      response.on('error', () => resolve(false));
    });
    request.on('timeout', () => request.destroy()); request.on('error', () => resolve(false));
  });
}

function portIsOpen(port) {
  return new Promise(resolve => {
    const socket = net.connect({ host: '127.0.0.1', port });
    socket.setTimeout(1000);
    const done = result => { socket.destroy(); resolve(result); };
    socket.once('connect', () => done(true)); socket.once('error', () => done(false)); socket.once('timeout', () => done(false));
  });
}

const powershellPath = () => path.join(process.env.ProgramFiles || 'C:\\Program Files', 'PowerShell', '7', 'pwsh.exe');

async function queryProcess(pid) {
  if (process.platform !== 'win32') throw fault('WINDOWS_RUNTIME_REQUIRED');
  if (!Number.isSafeInteger(pid) || pid < 1) throw fault('INVALID_PROCESS_ID');
  const command = '[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false); $p = Get-CimInstance Win32_Process -Filter "ProcessId = ' + pid + '"; if ($p) { [pscustomobject]@{pid=[int]$p.ProcessId;exe=$p.ExecutablePath;commandLine=$p.CommandLine;created=$p.CreationDate.ToUniversalTime().ToString("o")} | ConvertTo-Json -Compress }';
  const result = await execFileAsync(powershellPath(), ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', command], { windowsHide: true, timeout: 10000, maxBuffer: 32768 });
  return result.stdout.trim() ? JSON.parse(result.stdout.replace(/^\uFEFF/, '')) : null;
}

// OpenProcess/GetExitCodeProcess through libuv: only ESRCH proves that no live
// process uses this PID. Access errors still mean the PID exists.
function processExists(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code !== 'ESRCH'; }
}

// WMI can return no row, or fail, for a process that is still running. Such a
// result is "unavailable", never "exited": a supervisor that believed it would
// drop ownership of a healthy child (seen 2026-10-31 with the bridge).
async function inspectProcess(pid, { query = queryProcess, exists = processExists } = {}) {
  if (!Number.isSafeInteger(pid) || pid < 1) return null;
  let record;
  try { record = await query(pid); }
  catch (error) { if (!exists(pid)) return null; throw error; }
  if (record === null && exists(pid)) throw fault('PROCESS_QUERY_INCONCLUSIVE');
  return record;
}

// Owner of the one loopback listener on a fixed AImix port, or null.
async function findListeningProcess(port) {
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) return null;
  if (process.platform !== 'win32') throw fault('WINDOWS_RUNTIME_REQUIRED');
  const command = '$c = @(Get-NetTCPConnection -State Listen -LocalAddress 127.0.0.1 -LocalPort ' + port + ' -ErrorAction Stop | Select-Object -ExpandProperty OwningProcess -Unique); ConvertTo-Json -Compress -InputObject $c';
  const result = await execFileAsync(powershellPath(), ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', command], { windowsHide: true, timeout: 10000, maxBuffer: 4096 });
  const owners = JSON.parse(result.stdout.replace(/^\uFEFF/, '').trim() || '[]');
  return Array.isArray(owners) && owners.length === 1 && Number.isSafeInteger(owners[0]) && owners[0] > 0 ? owners[0] : null;
}

// A running exact AImix service on its fixed loopback port (for example after a
// lost child record) is supervised again instead of reported as unmanaged.
async function adoptListener(service, { find = findListeningProcess, inspect = inspectProcess } = {}) {
  let record;
  try { const owner = await find(service.port); record = owner ? await inspect(owner) : null; }
  catch { return null; }
  return expectedIdentity(service, record) ? record : null;
}

// A gateway adopted from an earlier supervisor has no stdin of ours. Ask that
// exact process (its admin endpoint must carry the same PID) for the same
// graceful stop as "quit" over its authenticated local admin pipe, and wait up
// to waitMs for it to exit. Returns whether it is gone; the caller still stops
// the exact process if it is not.
async function stopAdoptedGateway(identity, { project = PROJECT, request = requestGatewayAdmin, exists = processExists,
  waitMs = 3500, pollMs = 100 } = {}) {
  try { await request({ projectRoot: project, command: 'shutdown', expectPid: identity.pid }); } catch { return false; }
  const deadline = Date.now() + waitMs;
  while (exists(identity.pid)) {
    if (Date.now() >= deadline) return false;
    await new Promise(resolve => setTimeout(resolve, pollMs));
  }
  return true;
}

function sameIdentity(left, right) {
  return !!left && !!right && left.pid === right.pid && left.created === right.created && String(left.exe).toLowerCase() === String(right.exe).toLowerCase() && left.commandLine === right.commandLine;
}

function relayEnvironment(environment = process.env) {
  return Object.fromEntries(Object.entries(environment).filter(([name]) => !/^(?:http|https|all|no)_proxy$/i.test(name)));
}

// A failed adoption is retried after ADOPTION_RETRY_MS. Passes in between skip
// it without moving that time further out, so one transient WMI failure can
// never stop the supervisor from ever adopting the service again.
const ADOPTION_RETRY_MS = 30000;
function adoptionAttempt(service, now = Date.now()) {
  if (now < (service.nextAdoption || 0)) return false;
  service.nextAdoption = now + ADOPTION_RETRY_MS;
  return true;
}

function restartDelay(failures) { return Math.min(60000, 2000 * 2 ** Math.min(Math.max(0, failures - 1), 5)); }

function makeServices(project) {
  return [
    { name: 'bridge', executable: process.execPath, args: [path.join(project, 'bridge', 'server.cjs')], port: 43180 },
    { name: 'gateway', executable: process.execPath, args: [path.join(project, 'gateway', 'start.cjs')], port: 43181 },
    { name: 'frpc', executable: path.join(project, '.aimix-local', 'remote', 'bin', 'frpc.exe'), args: ['-c', path.join(project, '.aimix-local', 'remote', 'frpc.toml')] }
  ];
}

function expectedIdentity(service, record) {
  return record && Number.isSafeInteger(record.pid) && typeof record.created === 'string' && typeof record.commandLine === 'string' && typeof record.exe === 'string' && record.exe.toLowerCase() === service.executable.toLowerCase() && service.args.every(arg => record.commandLine.toLowerCase().includes(arg.toLowerCase()));
}

async function runRuntime({ project = PROJECT, signal } = {}) {
  if (process.platform !== 'win32') throw fault('WINDOWS_RUNTIME_REQUIRED');
  const directory = await ensureDirectory(project, 'remote');
  const logs = await ensureDirectory(project, 'remote/logs');
  await assertPrivateDirectory(project, 'remote/bin');
  await readRegular(path.join(directory, 'frpc.toml'), 32768);
  const unlock = await acquireProcessLock(project, 'runtime');
  const log = makeLogger(logs, 'runtime');
  const stateFile = path.join(directory, 'runtime-status.json');
  const childrenFile = path.join(directory, 'children.json');
  const services = makeServices(project).map(service => ({ ...service, child: null, identity: null, lastVerifiedAt: 0, failures: 0, nextStart: 0, nextAdoption: 0, state: 'pending' }));
  let stopping = false;
  let timer;
  let wake;
  let lastStatusSnapshot = '';
  let lastStatusWriteAt = 0;
  const stop = () => { stopping = true; clearTimeout(timer); wake?.(); };
  signal?.addEventListener('abort', stop, { once: true });
  process.once('SIGINT', stop); process.once('SIGTERM', stop);
  const saveChildren = () => atomicWrite(childrenFile, JSON.stringify({ version: 1, children: Object.fromEntries(services.filter(service => service.identity).map(service => [service.name, service.identity])) }, null, 2));
  try {
    const prior = await readRegular(childrenFile, 32768, true);
    if (prior) {
      const records = JSON.parse(prior.toString('utf8'));
      if (records.version !== 1 || !records.children || typeof records.children !== 'object') throw fault('INVALID_CHILD_RECORDS');
      for (const service of services) {
        const record = records.children[service.name];
        if (!expectedIdentity(service, record)) continue;
        let live, unverified = null;
        try { live = await inspectProcess(record.pid); }
        catch (error) { unverified = safeCode(error); }
        if (unverified) {
          // Kept provisionally: the loop re-verifies it before any restart or shutdown decision.
          service.identity = record; service.state = 'identity-check-unavailable'; service.errorCode = unverified;
          await log(service.name + ' identity check inconclusive at start: ' + unverified);
        } else if (sameIdentity(record, live)) {
          service.identity = record; service.lastVerifiedAt = Date.now(); service.state = 'recovered-owned-process';
          await log(service.name + ' recovered an existing exact process identity');
        }
      }
    }
    await log('Supervisor started; only GET health checks and fixed local processes are used.');
    while (!stopping) {
      for (const service of services) {
        if (stopping) break;
        if (service.identity) {
          // A full identity check starts PowerShell/WMI. Between checks, at
          // most every 30 seconds, an exact process still existing under its
          // PID (and our own child not having exited) is enough; a stopped
          // service is noticed on the next 5-second pass either way.
          const recentlyVerified = Date.now() - (service.lastVerifiedAt || 0) < 30000;
          const fastAlive = recentlyVerified && (!service.child || service.child.exitCode === null) && processExists(service.identity.pid);
          let verified = fastAlive;
          if (!fastAlive) {
            let live;
            try { live = await inspectProcess(service.identity.pid); }
            catch (error) {
              const code = safeCode(error);
              if (service.errorCode !== code) await log(service.name + ' process identity temporarily unavailable: ' + code);
              service.errorCode = code; service.state = 'identity-check-unavailable'; continue;
            }
            verified = sameIdentity(service.identity, live);
            if (verified) service.lastVerifiedAt = Date.now();
          }
          if (verified) {
            service.state = service.port ? (await portIsOpen(service.port) ? 'listening' : 'starting') : 'running';
            service.errorCode = null;
            if (Date.now() - Date.parse(service.identity.created) > 60000) service.failures = 0;
            continue;
          }
          service.identity = null; service.child = null; service.lastVerifiedAt = 0; service.failures += 1;
          service.nextStart = Date.now() + restartDelay(service.failures); service.state = 'restart-wait';
          await log(service.name + ' exited; restarting after backoff');
          await saveChildren().catch(error => log(service.name + ' child state save failed: ' + safeCode(error)));
        }
        if (service.name === 'gateway') {
          try {
            const gateway = await require('../gateway/configuration.cjs').loadGatewayConfiguration(project);
            if (gateway.enabled && Number.isSafeInteger(gateway.port)) service.port = gateway.port;
          } catch { /* Handled below when port is not listening. */ }
        }
        if (service.port && await portIsOpen(service.port)) {
          const adopted = adoptionAttempt(service) ? await adoptListener(service) : null;
          if (adopted) {
            service.identity = adopted; service.child = null; service.lastVerifiedAt = Date.now(); service.state = 'listening'; service.errorCode = null; service.nextAdoption = 0;
            await saveChildren().catch(error => log(service.name + ' child state save failed: ' + safeCode(error)));
            await log(service.name + ' adopted the existing exact process pid=' + adopted.pid); continue;
          }
          if (service.name === 'bridge' && await probeBridge()) { service.state = 'reused-existing-healthy'; service.errorCode = null; continue; }
          service.state = 'unmanaged-port-occupied'; continue;
        }
        if (service.name === 'gateway') {
          try {
            const gateway = await require('../gateway/configuration.cjs').loadGatewayConfiguration(project);
            if (!gateway.enabled) { service.state = 'waiting-for-gateway-configuration'; continue; }
            require('../gateway/tls-runtime.cjs').validateGatewayTls(gateway);
            if (Number.isSafeInteger(gateway.port)) service.port = gateway.port;
          } catch (error) {
            const code = safeCode(error);
            if (service.errorCode !== code) await log('gateway waiting for a complete certificate/configuration: ' + code);
            service.state = 'waiting-for-valid-certificate'; service.errorCode = code; continue;
          }
        }
        if (Date.now() < service.nextStart) continue;
        try {
          const executableStat = await fs.lstat(service.executable);
          if (!executableStat.isFile() || executableStat.isSymbolicLink()) throw fault('UNSAFE_SERVICE_EXECUTABLE');
          // A bridge started here can outlive this supervisor. It must not retain
          // output pipes whose closure could later cause EPIPE in the bridge.
          const stdio = service.name === 'bridge' ? 'ignore' : service.name === 'gateway' ? ['pipe', 'pipe', 'pipe'] : ['ignore', 'pipe', 'pipe'];
          const child = spawn(service.executable, service.args, { cwd: project, windowsHide: true, stdio, env: service.name === 'frpc' ? relayEnvironment() : process.env });
          service.child = child;
          const childLog = makeLogger(logs, service.name);
          child.stdout?.on('data', chunk => { void childLog(chunk.toString('utf8')); });
          child.stderr?.on('data', chunk => { void childLog(chunk.toString('utf8')); });
          child.stdin?.on('error', () => {});
          await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
          child.on('error', error => { void log(service.name + ': ' + safeCode(error)); });
          const identity = await inspectProcess(child.pid);
          if (expectedIdentity(service, identity)) {
            service.identity = identity; service.lastVerifiedAt = Date.now(); service.state = 'starting'; service.startedAt = new Date().toISOString(); service.errorCode = null; service.nextStart = 0;
            await saveChildren().catch(error => log(service.name + ' child state save failed: ' + safeCode(error)));
            await log(service.name + ' started pid=' + child.pid);
          } else {
            if (child.exitCode === null) child.kill();
            throw fault('CHILD_IDENTITY_NOT_CONFIRMED');
          }
        } catch (error) {
          if (service.child && !service.identity && service.child.exitCode === null) service.child.kill();
          service.child = null; service.failures += 1; service.nextStart = Date.now() + restartDelay(service.failures); service.state = 'start-failed'; service.errorCode = safeCode(error);
          await log(service.name + ': ' + service.errorCode);
        }
      }
      const statusCore = JSON.stringify({ state: stopping ? 'stopping' : 'running', services: Object.fromEntries(services.map(service => [service.name, { state: service.state, pid: service.identity?.pid ?? null, failures: service.failures, nextStart: service.nextStart || null, errorCode: service.errorCode || null }])) });
      if (statusCore !== lastStatusSnapshot || Date.now() - lastStatusWriteAt >= 30000) {
        try {
          await atomicWrite(stateFile, JSON.stringify({ version: 1, observedAt: new Date().toISOString(), supervisorPid: process.pid, ...JSON.parse(statusCore) }, null, 2));
          lastStatusSnapshot = statusCore; lastStatusWriteAt = Date.now();
        } catch (error) {
          await log('runtime status write deferred: ' + safeCode(error));
        }
      }
      if (!stopping) await new Promise(resolve => { wake = resolve; timer = setTimeout(resolve, 5000); });
      wake = null;
    }
  } finally {
    stopping = true; clearTimeout(timer);
    signal?.removeEventListener('abort', stop); process.removeListener('SIGINT', stop); process.removeListener('SIGTERM', stop);
    // Keep the bridge alive: stopping remote access must not disturb local work.
    services.find(item => item.name === 'bridge')?.child?.unref();
    for (const service of services.filter(item => item.name !== 'bridge')) {
      if (service.name === 'gateway' && service.child && service.child.exitCode === null && service.child.stdin && !service.child.stdin.destroyed) {
        await new Promise(resolve => {
          const timeout = setTimeout(resolve, 3500);
          service.child.once('exit', () => { clearTimeout(timeout); resolve(); });
          try { service.child.stdin.end('quit\n'); } catch { clearTimeout(timeout); resolve(); }
        });
      }
      if (service.name === 'gateway' && !service.child && service.identity &&
          sameIdentity(service.identity, await inspectProcess(service.identity.pid).catch(() => null))) {
        await stopAdoptedGateway(service.identity, { project });
      }
      if (service.identity && sameIdentity(service.identity, await inspectProcess(service.identity.pid).catch(() => null))) {
        try { process.kill(service.identity.pid); } catch {}
      }
    }
    await atomicWrite(stateFile, JSON.stringify({ version: 1, observedAt: new Date().toISOString(), supervisorPid: process.pid, state: 'stopped' }, null, 2)).catch(() => {});
    await log('Supervisor stopped; existing AI and local bridge are left running.'); await log.flush(); await unlock();
  }
}

if (require.main === module) {
  if (process.argv.length !== 2) { process.stderr.write('ARGUMENTS_NOT_SUPPORTED\n'); process.exitCode = 1; }
  else void runRuntime().catch(error => { process.stderr.write(safeCode(error) + '\n'); process.exitCode = 1; });
}
module.exports = { ensureDirectory, readRegular, atomicWrite, acquireProcessLock, makeLogger, probeBridge, portIsOpen, queryProcess, processExists, inspectProcess, findListeningProcess, adoptListener, adoptionAttempt, stopAdoptedGateway, sameIdentity, expectedIdentity, relayEnvironment, restartDelay, makeServices, runRuntime, fault, safeCode };
