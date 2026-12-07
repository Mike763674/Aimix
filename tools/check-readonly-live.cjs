'use strict';

// Observe only AImix's already-authorized Codex display stream. No input API,
// native bridge, source file, alternate host, or alternate profile is accessed.
const fs = require('node:fs/promises');
const path = require('node:path');

const EVENTS_URL = 'http://127.0.0.1:43180/api/profiles/codex-local/events?after=9007199254740991';
const STREAM_URL = 'http://127.0.0.1:43180/api/profiles/codex-local/stream?after=';
const SOURCE_ID = 'codex-local';
const DURATION_MS = 10 * 60 * 1000;
const REPORT = path.resolve(__dirname, '../.aimix-local/codex-readonly-live-report.json');

async function main() {
  const started = new Date().toISOString();
  const counts = {
    elapsedSeconds: 0, initialCursor: 0, lastCursor: 0,
    sseFrames: 0, heartbeats: 0, transcriptEvents: 0, stateFrames: 0,
    otherFrames: 0, nonMonotonicSeq: 0, sourceMismatches: 0,
    malformedFrames: 0, stateErrors: 0,
  };
  let errorCode = null;
  let observationStarted = 0;
  let timer;
  let progress;
  let doneAtDeadline = false;
  let streamReader;
  let deadlineReached;
  const deadline = new Promise((resolve) => { deadlineReached = resolve; });
  const controller = new AbortController();
  const fail = (code) => { if (!errorCode) errorCode = code; };

  function observeState(value) {
    if (!value || typeof value !== 'object') return;
    if (value.status === 'error' || value.sourceStatus === 'error') {
      counts.stateErrors++;
      fail('SOURCE_STATE_ERROR');
    }
  }

  function observeTranscript(value) {
    if (!value || typeof value !== 'object') {
      counts.malformedFrames++;
      fail('TRANSCRIPT_SHAPE_INVALID');
      return;
    }
    counts.transcriptEvents++;
    if (!Number.isSafeInteger(value.seq) || value.seq <= counts.lastCursor) {
      counts.nonMonotonicSeq++;
      fail('TRANSCRIPT_SEQ_NOT_MONOTONIC');
    } else counts.lastCursor = value.seq;
    if (value.sourceId !== SOURCE_ID) {
      counts.sourceMismatches++;
      fail('TRANSCRIPT_SOURCE_MISMATCH');
    }
  }

  function frame(raw) {
    if (!raw.trim()) return;
    counts.sseFrames++;
    let type = 'message';
    const data = [];
    let hasComment = false;
    for (const line of raw.split('\n')) {
      if (line.startsWith(':')) hasComment = true;
      else if (line.startsWith('event:')) type = line.slice(6).trim();
      else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
    }
    if (type === 'heartbeat' || (hasComment && data.length === 0)) {
      counts.heartbeats++;
      return;
    }
    if (data.length === 0) { counts.otherFrames++; return; }
    let value;
    try { value = JSON.parse(data.join('\n')); }
    catch { counts.malformedFrames++; fail('SSE_JSON_INVALID'); return; }
    if (type === 'transcript') {
      if (Array.isArray(value.events)) value.events.forEach(observeTranscript);
      else observeTranscript(value);
    } else if (type === 'state') {
      counts.stateFrames++;
      observeState(value);
      observeState(value.state);
    } else if (type === 'heartbeat') counts.heartbeats++;
    else if (type === 'error') { counts.stateErrors++; fail('SSE_ERROR_EVENT'); }
    else counts.otherFrames++;
  }

  try {
    const initial = await fetch(EVENTS_URL, {
      method: 'GET', redirect: 'error', signal: AbortSignal.timeout(10000),
    });
    if (!initial.ok) throw Object.assign(new Error(), { code: 'INITIAL_GET_FAILED' });
    const snapshot = await initial.json();
    if (!Number.isSafeInteger(snapshot.cursor) || snapshot.cursor < 0 ||
        !Array.isArray(snapshot.events) || snapshot.events.length !== 0 || snapshot.status !== 'read-only') {
      throw Object.assign(new Error(), { code: 'INITIAL_STATE_INVALID' });
    }
    counts.initialCursor = counts.lastCursor = snapshot.cursor;
    observeState(snapshot);
    observationStarted = Date.now();
    timer = setTimeout(() => {
      doneAtDeadline = true;
      deadlineReached({ deadline: true });
      controller.abort();
      // A response-body iterator can remain pending after a fetch abort. Cancel
      // the reader too, but never wait on cancellation to enforce the deadline.
      void streamReader?.cancel().catch(() => {});
    }, DURATION_MS);
    progress = setInterval(() => {
      counts.elapsedSeconds = Math.floor((Date.now() - observationStarted) / 1000);
      process.stdout.write(JSON.stringify({ phase: 'observing-read-only', counts, errorCode }) + '\n');
    }, 30000);
    const connected = await Promise.race([
      fetch(STREAM_URL + String(snapshot.cursor), {
        method: 'GET', redirect: 'error', signal: controller.signal,
      }).then((response) => ({ response })),
      deadline,
    ]);
    if (connected.deadline) throw Object.assign(new Error(), { code: 'SSE_CONNECT_TIMEOUT' });
    const response = connected.response;
    if (!response.ok || !response.headers.get('content-type')?.includes('text/event-stream') || !response.body) {
      throw Object.assign(new Error(), { code: 'SSE_CONNECT_FAILED' });
    }
    process.stdout.write(JSON.stringify({ phase: 'connected-read-only', counts, errorCode }) + '\n');
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let buffer = '';
    streamReader = response.body.getReader();
    while (!doneAtDeadline) {
      const next = await Promise.race([streamReader.read(), deadline]);
      if (next.deadline || next.done) break;
      const chunk = next.value;
      buffer += decoder.decode(chunk, { stream: true });
      buffer = buffer.replace(/\r\n/g, '\n');
      let boundary;
      while ((boundary = buffer.indexOf('\n\n')) !== -1) {
        frame(buffer.slice(0, boundary));
        buffer = buffer.slice(boundary + 2);
      }
      if (buffer.length > 8 * 1024 * 1024) throw Object.assign(new Error(), { code: 'SSE_FRAME_TOO_LARGE' });
    }
    if (!doneAtDeadline) fail('SSE_ENDED_EARLY');
  } catch (error) {
    if (!(doneAtDeadline && controller.signal.aborted)) {
      const allowed = new Set(['INITIAL_GET_FAILED', 'INITIAL_STATE_INVALID', 'SSE_CONNECT_FAILED', 'SSE_FRAME_TOO_LARGE']);
      fail(allowed.has(error.code) ? error.code : 'READ_ONLY_OBSERVATION_FAILED');
    }
  } finally {
    clearTimeout(timer);
    clearInterval(progress);
    controller.abort();
    void streamReader?.cancel().catch(() => {});
    if (observationStarted) counts.elapsedSeconds = Math.round((Date.now() - observationStarted) / 1000);
    if (doneAtDeadline && counts.heartbeats === 0) fail('NO_SSE_HEARTBEATS');
    const report = { started, completed: new Date().toISOString(), counts, errorCode };
    // Existing project-private directory only; no mkdir or source-file writes.
    await fs.writeFile(REPORT, JSON.stringify(report, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
    process.stdout.write(JSON.stringify({ phase: 'completed-read-only', ...report }) + '\n');
    if (errorCode) process.exitCode = 1;
  }
}

main().then(() => {
  // This dedicated observer has no background work. Closing the process also
  // closes its own sockets if the HTTP implementation ignores cancellation.
  process.exit(process.exitCode || 0);
}).catch(() => {
  process.stdout.write(JSON.stringify({ errorCode: 'REPORT_WRITE_FAILED' }) + '\n');
  process.exit(1);
});
