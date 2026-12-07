'use strict';

// A native helper that calls AttachConsole joins the target console and shows
// up in its process list until it exits. Writers compare that list with the
// approved members before every input batch, and discovery saves it as the
// window's approved members. Two helpers on one console must therefore never
// overlap: a discovery scan during a send would make the send uncertain, and a
// send during a scan would save a short-lived helper as a console member.
//
// Every such helper is started by this one bridge process, so a per-PID queue
// is enough. A helper locks every PID it may attach through (the target and,
// for a bound window, all approved console members). Locks are taken for all
// keys at once in one synchronous step, so the global order is FIFO and two
// helpers can never wait on each other.
const queues = new Map();

function consoleKeys(pids) {
  const values = Array.isArray(pids) ? pids : [pids];
  return [...new Set(values.filter(pid => Number.isSafeInteger(pid) && pid > 0 && pid < 0xffffffff))].sort((left, right) => left - right);
}

function withConsoleLock(pids, task) {
  const keys = consoleKeys(pids);
  if (!keys.length) return Promise.resolve().then(task);
  let release;
  const done = new Promise(resolve => { release = resolve; });
  const previous = [], tails = [];
  for (const key of keys) {
    const prior = queues.get(key) || Promise.resolve();
    const tail = prior.then(() => done);
    previous.push(prior); tails.push([key, tail]); queues.set(key, tail);
  }
  return Promise.all(previous).then(() => task()).finally(() => {
    release();
    for (const [key, tail] of tails) if (queues.get(key) === tail) queues.delete(key);
  });
}

// For tests and diagnostics only: how many consoles currently have a queue.
function pendingConsoleLocks() { return queues.size; }

module.exports = { withConsoleLock, consoleKeys, pendingConsoleLocks };
