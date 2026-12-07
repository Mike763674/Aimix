'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const net = require('node:net');
const path = require('node:path');
const readline = require('node:readline');
const { spawn } = require('node:child_process');
const { assertPrivateDirectory, readPrivateJsonSnapshot } = require('../bridge/private-config.cjs');

const RECORD = 'gateway/admin/endpoint.json';
// shutdown: the same graceful stop as "quit" on the gateway's own stdin, for a
// gateway whose stdin the caller does not hold (one the supervisor adopted).
const COMMANDS = new Set(['pair', 'devices', 'revoke', 'revoke-all', 'status', 'download', 'shutdown']);
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const PIPE = /^\\\\\.\\pipe\\aimix-gateway-admin-[a-f0-9]{64}$/;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const error = code => Object.assign(new Error(code), { code });
const safeCode = value => /^[A-Z][A-Z0-9_]{0,63}$/.test(value?.code || '') ? value.code : 'ADMIN_OPERATION_FAILED';
const equal = (left, right) => typeof left === 'string' && typeof right === 'string' &&
  Buffer.byteLength(left) === Buffer.byteLength(right) && crypto.timingSafeEqual(Buffer.from(left), Buffer.from(right));

function validateRequest(value, authenticated = false) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || !COMMANDS.has(value.command) ||
      Object.keys(value).some(key => !['command', 'id', 'label', ...(authenticated ? ['token'] : [])].includes(key))) throw error('ADMIN_INVALID_REQUEST');
  if (['revoke', 'download'].includes(value.command) ? !UUID.test(value.id || '') : value.id !== undefined) throw error('ADMIN_INVALID_REQUEST');
  if (value.label !== undefined && (value.command !== 'pair' || typeof value.label !== 'string' || value.label.length > 160)) throw error('ADMIN_INVALID_REQUEST');
  return value;
}
function parseEndpoint(value) {
  if (!value || value.version !== 1 || Object.keys(value).sort().join(',') !== 'createdAt,pid,pipe,token,version' ||
      !PIPE.test(value.pipe || '') || !TOKEN.test(value.token || '') || !Number.isSafeInteger(value.pid) || value.pid < 1 ||
      !Number.isSafeInteger(value.createdAt) || value.createdAt < 0) throw error('ADMIN_ENDPOINT_INVALID');
  return value;
}

async function callEndpoint(endpoint, request) {
  return new Promise((resolve, reject) => {
    let finished = false, bytes = '';
    const socket = net.createConnection(endpoint.pipe);
    const finish = (failure, value) => { if (finished) return; finished = true; clearTimeout(timer); socket.destroy(); failure ? reject(failure) : resolve(value); };
    const timer = setTimeout(() => finish(error('ADMIN_RESPONSE_UNKNOWN')), 7000);
    socket.setEncoding('utf8');
    socket.once('connect', () => socket.write(JSON.stringify({ ...request, token: endpoint.token }) + '\n'));
    socket.on('data', chunk => {
      bytes += chunk;
      if (bytes.length > 16384) return finish(error('ADMIN_RESPONSE_INVALID'));
      if (!bytes.includes('\n')) return;
      let result;
      try { result = JSON.parse(bytes.slice(0, bytes.indexOf('\n'))); } catch { return finish(error('ADMIN_RESPONSE_INVALID')); }
      if (!result || typeof result.ok !== 'boolean') return finish(error('ADMIN_RESPONSE_INVALID'));
      if (!result.ok) return finish(error(safeCode(result.error)));
      finish(null, result.result);
    });
    socket.once('error', failure => finish(error(['ENOENT', 'ECONNREFUSED'].includes(failure.code) ? 'ADMIN_NOT_RUNNING' : 'ADMIN_RESPONSE_UNKNOWN')));
    socket.once('end', () => { if (!finished) finish(error('ADMIN_RESPONSE_UNKNOWN')); });
  });
}

// expectPid: send only when the recorded endpoint belongs to this exact process.
async function requestGatewayAdmin({ projectRoot, command, id, label, expectPid }) {
  const request = validateRequest({ command, ...(id === undefined ? {} : { id }), ...(label === undefined ? {} : { label }) });
  const snapshot = await readPrivateJsonSnapshot(projectRoot, RECORD);
  const endpoint = parseEndpoint(snapshot.value);
  if (expectPid !== undefined && endpoint.pid !== expectPid) throw error('ADMIN_ENDPOINT_MISMATCH');
  return callEndpoint(endpoint, request);
}

function createGatewayAdmin({ projectRoot, publicOrigin, deviceStore, mintDownload, getStatus = () => ({}), onFailure = () => {}, requestShutdown } = {}) {
  if (process.platform !== 'win32') throw error('ADMIN_WINDOWS_REQUIRED');
  const token = crypto.randomBytes(32).toString('base64url');
  const pipeName = 'aimix-gateway-admin-' + crypto.randomBytes(32).toString('hex');
  const endpoint = { version: 1, pipe: '\\\\.\\pipe\\' + pipeName, token, pid: process.pid, createdAt: Date.now() };
  let child, lines, listening = false, closing = false, lastFailure = null, ownSnapshot, startPromise, closePromise;
  const pending = new Set();
  async function execute(request) {
    if (closing || !listening) throw error('ADMIN_NOT_RUNNING');
    if (!equal(request?.token, token)) throw error('ADMIN_AUTH_REQUIRED');
    validateRequest(request, true);
    switch (request.command) {
      case 'status': return { ...getStatus(), admin: { state: lastFailure ? 'failed' : 'ready', transport: 'local-named-pipe', pid: process.pid } };
      case 'devices': return deviceStore.list();
      case 'download': {
        await deviceStore.sweepExpired();
        if (!deviceStore.list().some(device => device.id === request.id)) throw error('DOWNLOAD_DEVICE_UNAVAILABLE');
        if (typeof mintDownload !== 'function') throw error('DOWNLOAD_UNAVAILABLE');
        return mintDownload(request.id);
      }
      case 'pair': {
        const pairing = await deviceStore.mintPairing({ label: request.label || '我的手机' });
        return { code: pairing.code, url: publicOrigin + '/gateway/pair#pair=' + pairing.code, expiresAt: pairing.expiresAt };
      }
      case 'revoke': return { revoked: await deviceStore.revoke(request.id) };
      case 'revoke-all': return { revoked: await deviceStore.revokeAll() };
      case 'shutdown':
        if (typeof requestShutdown !== 'function') throw error('SHUTDOWN_UNAVAILABLE');
        return { shutdownAccepted: true };
    }
  }
  async function start() {
    await assertPrivateDirectory(projectRoot, 'gateway');
    const directory = path.join(projectRoot, '.aimix-local', 'gateway', 'admin');
    await fs.mkdir(directory, { mode: 0o700 }).catch(failure => { if (failure.code !== 'EEXIST') throw failure; });
    await assertPrivateDirectory(projectRoot, 'gateway/admin');
    const previous = await readPrivateJsonSnapshot(projectRoot, RECORD, { optional: true });
    if (previous) {
      try { await callEndpoint(parseEndpoint(previous.value), { command: 'status' }); throw error('ADMIN_ALREADY_RUNNING'); }
      catch (failure) { if (failure.code !== 'ADMIN_NOT_RUNNING') throw failure; }
    }
    if (closing) throw error('ADMIN_NOT_RUNNING');
    const executable = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    child = spawn(executable, ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(__dirname, 'admin-pipe.ps1'),
      '-PipeName', pipeName, '-StateDirectory', directory], { windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, PSModulePath: path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'Modules') } });
    child.stdin.on('error', () => { lastFailure = 'ADMIN_PIPE_UNAVAILABLE'; });
    child.stderr.resume(); // Helper emits constant errors only; never copy its input into logs.
    child.once('exit', () => {
      const wasReady = listening; listening = false;
      if (!closing) { lastFailure = 'ADMIN_PIPE_UNAVAILABLE'; if (wasReady) queueMicrotask(() => onFailure({ code: lastFailure })); }
    });
    lines = readline.createInterface({ input: child.stdout });
    await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(error('ADMIN_PIPE_START_FAILED')), 15000);
      child.once('error', () => { clearTimeout(timeout); reject(error('ADMIN_PIPE_START_FAILED')); });
      child.once('exit', () => { clearTimeout(timeout); if (!listening) reject(error('ADMIN_PIPE_START_FAILED')); });
      lines.on('line', line => {
        if (line === 'READY') { clearTimeout(timeout); listening = true; resolve(); return; }
        const matched = /^REQUEST:([1-9]\d{0,9}):([A-Za-z0-9+/=]{1,8192})$/.exec(line);
        if (!matched) return;
        const operation = (async () => {
          let result;
          try { const value = JSON.parse(Buffer.from(matched[2], 'base64').toString('utf8')); result = { ok: true, result: await execute(value) }; }
          catch (failure) { result = { ok: false, error: { code: safeCode(failure) } }; }
          if (!closing && !child.stdin.destroyed) child.stdin.write(matched[1] + ':' + Buffer.from(JSON.stringify(result)).toString('base64') + '\n');
          // The reply goes out first; close() then waits for it before ending the pipe helper.
          if (result.ok && result.result?.shutdownAccepted === true) setImmediate(requestShutdown);
        })();
        pending.add(operation); void operation.finally(() => pending.delete(operation));
      });
    });
    if (closing) { child?.kill(); throw error('ADMIN_NOT_RUNNING'); }
    try {
      await assertPrivateDirectory(projectRoot, 'gateway/admin');
      const current = await readPrivateJsonSnapshot(projectRoot, RECORD, { optional: true });
      if ((previous?.bytes.toString() || '') !== (current?.bytes.toString() || '')) throw error('ADMIN_ENDPOINT_CHANGED');
      const file = path.join(directory, 'endpoint.json'), temporary = path.join(directory, '.endpoint-' + crypto.randomBytes(12).toString('hex') + '.json');
      let handle;
      try {
        handle = await fs.open(temporary, 'wx', 0o600); await handle.writeFile(JSON.stringify(endpoint) + '\n'); await handle.sync(); await handle.close(); handle = null;
        await fs.rename(temporary, file);
        ownSnapshot = await readPrivateJsonSnapshot(projectRoot, RECORD);
      } finally { await handle?.close(); await fs.unlink(temporary).catch(() => {}); }
    } catch (failure) {
      listening = false;
      lines?.close();
      if (child && child.exitCode === null) { try { child.stdin.end(); } catch { } child.kill(); }
      throw failure;
    }
  }
  function listen() {
    if (closing) return Promise.reject(error('ADMIN_NOT_RUNNING'));
    if (!startPromise) startPromise = start();
    return startPromise;
  }
  function close() {
    if (closePromise) return closePromise;
    closing = true; listening = false;
    closePromise = (async () => {
      await startPromise?.catch(() => {});
      await Promise.allSettled([...pending]);
      if (child && child.exitCode === null) {
        await new Promise(resolve => {
          const timeout = setTimeout(() => { child.kill(); resolve(); }, 3000);
          child.once('exit', () => { clearTimeout(timeout); resolve(); }); child.stdin.end();
        });
      }
      lines?.close();
      if (ownSnapshot) {
        try { const current = await readPrivateJsonSnapshot(projectRoot, RECORD); if (equal(current.value.token, token)) await fs.unlink(current.path); } catch { }
      }
    })();
    return closePromise;
  }
  return Object.freeze({ listen, close, status: () => ({ state: closing ? 'closed' : listening ? 'ready' : 'failed', code: lastFailure }) });
}

module.exports = { createGatewayAdmin, requestGatewayAdmin, validateRequest, parseEndpoint };
