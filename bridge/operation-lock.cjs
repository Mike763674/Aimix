'use strict';

// Process identity and stale-lock recovery for the operation store.
//
// identity: this bridge's own PID and creation time, read once per process
// with the system PowerShell (bridge/native/operation_lock.ps1). It must work
// for every store whatever interpreter its entry is configured with, and this
// read needs no compiled code.
//
// recover: bridge/native/operation_lock.py deletes one stale lock under the
// rules described there, run with the same interpreter as the entry's other
// native helpers. Without one, nothing is recovered and the lock stays (the
// operation is reported busy), never guessed at.
const path = require('node:path');
const { BridgeError } = require('./errors.cjs');
const { runHelper, parseOutput } = require('./native-runner.cjs');

const RECOVERY_HELPER = path.join(__dirname, 'native', 'operation_lock.py');
const IDENTITY_SCRIPT = path.join(__dirname, 'native', 'operation_lock.ps1');
let identityPromise;
const unavailable = () => new BridgeError('OPERATION_LOCK_IDENTITY_UNAVAILABLE', '无法核对操作记录锁的进程身份。', 409);

async function readIdentity(spawnProcess) {
  const command = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const run = await runHelper({ command, args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-File', IDENTITY_SCRIPT],
    input: { operation: 'identity', processId: process.pid }, timeoutMs: 10000, maxOutput: 4096, cwd: process.cwd(), spawnProcess });
  let value;
  try { value = run.ok && run.exitCode === 0 ? JSON.parse(run.output.toString('utf8').replace(/^\uFEFF/, '')) : undefined; } catch { value = undefined; }
  if (value?.ok !== true || value.pid !== process.pid || typeof value.createdAt !== 'string' || !/^[1-9]\d{0,19}$/.test(value.createdAt)) throw unavailable();
  return { pid: value.pid, createdAt: value.createdAt };
}

function operationLockOwner({ spawnProcess } = {}) {
  if (!identityPromise) identityPromise = readIdentity(spawnProcess).catch(failure => { identityPromise = null; throw failure; });
  return identityPromise;
}

async function recoverOperationLock(file, owner, { pythonPath, spawnProcess } = {}) {
  if (typeof pythonPath !== 'string' || !pythonPath) return false;
  const run = await runHelper({ pythonPath, script: RECOVERY_HELPER, input: { operation: 'recover', path: file, owner },
    timeoutMs: 10000, maxOutput: 4096, spawnProcess });
  const result = run.ok && run.exitCode === 0 ? parseOutput(run) : undefined;
  return result?.ok === true && result.recovered === true;
}

module.exports = { operationLockOwner, recoverOperationLock };
