'use strict';

// One resident Python process per interpreter answers the periodic identity
// checks of live Claude windows (bridge/native/identity_worker.py), instead of
// a fresh ~70 ms helper every few seconds per window.
//
// Requests run one at a time, each tagged with a serial the answer must echo.
// A check that takes too long kills the worker (only that child) and fails;
// the next check starts a new one. The worker is recycled after a bounded
// number of checks, stops after a quiet minute, and exits by itself when the
// bridge goes away (its stdin closes). transport() failures are reported as
// such so the caller may fall back to a one-shot helper: identity checks are
// read-only, so asking again is safe.
const path = require('node:path');
const { spawn } = require('node:child_process');
const { pythonArgs } = require('./native-runner.cjs');

const SCRIPT = path.join(__dirname, 'native', 'identity_worker.py');
const MAX_LINE = 64 * 1024;

class TransportFailure extends Error {
  constructor(reason) { super('identity worker ' + reason); this.transport = true; this.reason = reason; }
}

class IdentityWorker {
  constructor(pythonPath, { spawnProcess = spawn, idleMs = 60000, maxRequests = 5000 } = {}) {
    this.pythonPath = pythonPath; this.spawnProcess = spawnProcess; this.idleMs = idleMs; this.maxRequests = maxRequests;
    this.child = null; this.serial = 0; this.served = 0; this.waiting = null; this.buffer = '';
    this.queue = Promise.resolve(); this.idleTimer = null;
  }

  identify(request, timeoutMs = 5000) {
    const run = this.queue.then(() => this.ask(request, timeoutMs));
    this.queue = run.catch(() => {});
    return run;
  }

  start() {
    let child;
    try {
      child = this.spawnProcess(this.pythonPath, pythonArgs(SCRIPT), { windowsHide: true, shell: false, cwd: __dirname, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch { throw new TransportFailure('spawn'); }
    this.child = child; this.served = 0; this.buffer = '';
    // An idle worker never keeps the bridge (or a test) alive; a check in
    // flight does, through its own timeout timer.
    for (const handle of [child, child.stdin, child.stdout, child.stderr]) handle?.unref?.();
    const end = reason => {
      if (this.child !== child) return;
      this.child = null;
      this.waiting?.fail(new TransportFailure(reason));
    };
    child.once('error', () => end('start'));
    child.once('exit', () => end('exit'));
    child.stdin.on('error', () => end('pipe'));
    child.stderr.on('data', () => {});
    child.stdout.on('data', chunk => {
      if (this.child !== child) return;
      this.buffer += chunk.toString('ascii');
      if (this.buffer.length > MAX_LINE) { this.stop(child); end('protocol'); return; }
      let split;
      while ((split = this.buffer.indexOf('\n')) >= 0) {
        const line = this.buffer.slice(0, split); this.buffer = this.buffer.slice(split + 1);
        let frame;
        try { frame = JSON.parse(line); } catch { this.stop(child); end('protocol'); return; }
        if (!this.waiting || frame?.serial !== this.waiting.serial || !frame.result || typeof frame.result !== 'object') { this.stop(child); end('protocol'); return; }
        this.waiting.done(frame.result);
      }
    });
    return child;
  }

  stop(child) { try { child.kill(); } catch { /* This worker only; it may have exited already. */ } }

  ask(request, timeoutMs) {
    clearTimeout(this.idleTimer);
    const child = this.child || this.start();
    const serial = ++this.serial;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.stop(child); if (this.child === child) this.child = null; settle(() => reject(new TransportFailure('timeout'))); }, timeoutMs);
      const settle = action => {
        if (!this.waiting || this.waiting.serial !== serial) return;
        this.waiting = null; clearTimeout(timer); action();
        if (++this.served >= this.maxRequests && this.child === child) { this.child = null; try { child.stdin.end(); } catch { this.stop(child); } }
        this.idleTimer = setTimeout(() => this.close(), this.idleMs); this.idleTimer.unref?.();
      };
      this.waiting = { serial, done: result => settle(() => resolve(result)), fail: failure => settle(() => reject(failure)) };
      try { child.stdin.write(JSON.stringify({ serial, request }) + '\n'); }
      catch { this.waiting.fail(new TransportFailure('pipe')); }
    });
  }

  // Ends the worker politely (stdin EOF); a busy worker is left to finish.
  close() {
    clearTimeout(this.idleTimer);
    const child = this.child;
    if (!child || this.waiting) return;
    this.child = null;
    try { child.stdin.end(); } catch { this.stop(child); }
  }
}

const workers = new Map();
function identityWorker(pythonPath) {
  if (!workers.has(pythonPath)) workers.set(pythonPath, new IdentityWorker(pythonPath));
  return workers.get(pythonPath);
}
function closeIdentityWorkers() { for (const worker of workers.values()) worker.close(); }

module.exports = { IdentityWorker, identityWorker, closeIdentityWorkers, TransportFailure };
