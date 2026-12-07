'use strict';

// The one transport the bridge uses for its one-shot Python helpers.
//
// The interpreter always runs isolated (-I: no user site directory, no PYTHON*
// variables, no current directory on sys.path), writes no bytecode (-B) and
// has warnings silenced (-W ignore), so a library deprecation warning on
// stderr can never turn a finished helper's answer into a protocol error.
//
// One JSON request line goes to stdin. stdout is collected up to a byte cap,
// stderr is never retained (only counted, optionally capped), and the time is
// bounded. On a timeout, a cap or a cancellation only this exact child is
// stopped, with a plain kill: never a process tree or a job object, because
// the lifecycle helper starts applications that must outlive it.
//
// runHelper() never rejects. It resolves with a transport result and leaves
// every judgement of the answer (exit code, ok flag, error codes, whether an
// interrupted write is an unknown outcome) to the caller:
//   { ok: true, exitCode, output: Buffer, errorBytes, spawned }
//   { ok: false, reason, spawned }   reason: spawn (could not be started) |
//     start (the child reported a start error) | pipe | timeout | output |
//     error-output | cancelled
const { spawn } = require('node:child_process');

const PYTHON_FLAGS = Object.freeze(['-I', '-B', '-W', 'ignore']);
const pythonArgs = (script, extra = []) => [...PYTHON_FLAGS, script, ...extra];

// command/args replace the interpreter and its flags for the one helper that is
// not Python (the PowerShell process identity read of operation-lock.cjs).
function runHelper({ pythonPath, script, command, args, input, timeoutMs, maxOutput = 256 * 1024, maxErrorOutput = Infinity,
  signal, cwd = __dirname, spawnProcess = spawn } = {}) {
  return new Promise(resolve => {
    let child, timer, done = false, spawned = false, size = 0, errorBytes = 0;
    const chunks = [];
    const onAbort = () => stop('cancelled');
    const finish = result => {
      if (done) return;
      done = true; clearTimeout(timer); signal?.removeEventListener('abort', onAbort);
      resolve({ ...result, spawned });
    };
    function stop(reason) {
      finish({ ok: false, reason });
      try { child?.kill(); } catch { /* This one helper may already have exited. */ }
    }
    if (signal?.aborted) { finish({ ok: false, reason: 'cancelled' }); return; }
    try {
      child = spawnProcess(command || pythonPath, args || pythonArgs(script), { windowsHide: true, shell: false, cwd, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch { finish({ ok: false, reason: 'spawn' }); return; }
    child.once('spawn', () => { spawned = true; });
    timer = setTimeout(() => stop('timeout'), timeoutMs);
    signal?.addEventListener('abort', onAbort, { once: true });
    child.once('error', () => stop('start'));
    child.stdin.on('error', () => stop('pipe'));
    child.stdout.on('data', chunk => {
      if (done) return;
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += bytes.length;
      if (size > maxOutput) stop('output'); else chunks.push(bytes);
    });
    child.stderr.on('data', chunk => {
      errorBytes += Buffer.byteLength(chunk);
      if (errorBytes > maxErrorOutput) stop('error-output');
    });
    child.once('close', exitCode => { if (!done) finish({ ok: true, exitCode, output: Buffer.concat(chunks), errorBytes }); });
    try { child.stdin.end(JSON.stringify(input) + '\n', 'utf8'); } catch { stop('pipe'); }
  });
}

// The parsed JSON answer of a finished helper, or undefined when it is not a
// single JSON document.
function parseOutput(result) {
  try { return JSON.parse(result.output.toString('utf8')); } catch { return undefined; }
}

module.exports = { PYTHON_FLAGS, pythonArgs, runHelper, parseOutput };
