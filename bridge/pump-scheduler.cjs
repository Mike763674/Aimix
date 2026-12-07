'use strict';

const fs = require('node:fs/promises');

const FALLBACK_MS = 700;
const CHANGE_PROBE_MS = 140;
const CATCH_UP_BURST = 64;

// Decides when a session's own pump() runs; it never reads a transcript itself.
//
// - One interval drives everything, so clearing the returned handle stops the
//   fallback cycle and the change probe together.
// - The change probe is one fs.stat per path and tick. It opens no handle that
//   outlives the call and never watches a directory, so nothing of this
//   service stays attached to the AI's own files between ticks. A different
//   size or modification time only asks for the normal pump early; a failed
//   stat is not an error here, because the pump itself reports real faults.
// - Ticks share one slot. While a periodic pump is queued or running (for
//   example behind a long control operation) later ticks are dropped instead of
//   queued behind it. A change seen meanwhile is served by one follow-up pump.
// - A pump that stopped at its read limit is followed by the next one at once,
//   in bounded bursts, so a large backlog is not read at one chunk per cycle.
function createPumpScheduler({ pump, paths = () => [], catchingUp = () => false, closed = () => false,
  changeProbeMs = CHANGE_PROBE_MS, fallbackMs = FALLBACK_MS, stat = fs.stat } = {}) {
  if (typeof pump !== 'function') throw new TypeError('A pump function is required.');
  const probeMs = Number.isFinite(changeProbeMs) && changeProbeMs > 0 ? Math.min(changeProbeMs, fallbackMs) : 0;
  let running = null, again = false, burst = 0, probing = false, signature = null;

  function request(changed = false) {
    if (closed()) return;
    if (running) { if (changed) again = true; return; }
    const run = (async () => pump())().catch(() => {});
    running = run;
    void run.then(() => {
      running = null;
      if (closed()) return;
      let more = false;
      try { more = catchingUp() === true && burst < CATCH_UP_BURST; } catch { more = false; }
      if (!again && !more) return;
      if (more) burst++;
      again = false;
      // Yield first: a control operation already waiting takes its turn.
      setImmediate(() => request());
    });
  }

  async function read() {
    const parts = [];
    for (const file of paths()) {
      if (typeof file !== 'string' || !file) { parts.push(''); continue; }
      try { const value = await stat(file); parts.push(String(value.size) + ':' + String(value.mtimeMs)); }
      catch { parts.push('?'); }
    }
    return parts.join('|');
  }

  // Returns whether this observation asked for a pump.
  async function probe() {
    if (probing || closed()) return false;
    probing = true;
    try {
      const current = await read();
      // The first observation is only the baseline.
      const changed = signature !== null && current !== signature;
      signature = current;
      if (!changed || closed()) return false;
      request(true);
      return true;
    } catch { return false; }
    finally { probing = false; }
  }

  function start() {
    const period = probeMs || fallbackMs;
    const every = Math.max(1, Math.round(fallbackMs / period));
    let count = 0;
    // Take the baseline now, so a change right after start-up is seen by the
    // first probe tick instead of becoming the baseline itself.
    if (probeMs) void probe();
    const timer = setInterval(() => {
      if (closed()) { clearInterval(timer); return; }
      if (++count >= every) { count = 0; burst = 0; request(); }
      else void probe();
    }, period);
    timer.unref?.();
    return timer;
  }

  return Object.freeze({ start, request, probe, pending: () => Boolean(running) });
}

module.exports = { createPumpScheduler, FALLBACK_MS, CHANGE_PROBE_MS, CATCH_UP_BURST };
