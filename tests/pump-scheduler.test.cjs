'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createPumpScheduler, CATCH_UP_BURST } = require('../bridge/pump-scheduler.cjs');
const { PalReadOnlySession } = require('../bridge/pal-read-only-session.cjs');
const { ReadOnlySession } = require('../bridge/read-only-session.cjs');
const { createTranscriptReader } = require('../bridge/transcripts.cjs');

// Everything here is synthetic: temporary files of this test, an injected
// identity result and no helper process. No AI directory is read or probed.
const UUID = '00000000-0000-4000-8000-000000000777';
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
const settle = async () => { for (let index = 0; index < 6; index++) await new Promise(resolve => setImmediate(resolve)); };
const claudeRow = (id, text) => JSON.stringify({ type: 'assistant', sessionId: UUID, uuid: id, message: { role: 'assistant', content: [{ type: 'text', text }] } }) + '\n';

async function temporary(t, prefix) {
  const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), prefix)));
  t.after(async () => {
    const resolved = await fs.realpath(directory);
    assert.equal(path.dirname(resolved), await fs.realpath(os.tmpdir()));
    assert.ok(path.basename(resolved).startsWith(prefix));
    await fs.rm(resolved, { recursive: true, force: true });
  });
  return directory;
}

async function claudeFixture(t, options = {}) {
  const root = await temporary(t, 'aimix-pump-scheduler-');
  const configDir = path.join(root, 'config'), projectDir = path.join(configDir, 'projects', 'fixture');
  await fs.mkdir(projectDir, { recursive: true }); await fs.mkdir(path.join(configDir, 'sessions'));
  const executable = path.join(root, 'claude.exe'), sessionFile = path.join(projectDir, UUID + '.jsonl');
  await fs.writeFile(executable, 'fixture never executed'); await fs.writeFile(sessionFile, claudeRow('one', 'first public message'));
  const registryPath = path.join(configDir, 'sessions', '1234.json'), registry = { pid: 1234, sessionId: UUID, status: 'idle' };
  await fs.writeFile(registryPath, JSON.stringify(registry));
  const binding = { profileId: 'pal-cli-lab', phase: 'read-only', pid: 1234, createdAt: '134000000000000123', executable, configDir, sessionFile, sessionId: UUID };
  let reads = 0;
  const session = new PalReadOnlySession(binding, {
    validateSelection: async () => binding,
    identify: async () => ({ ok: true, pid: binding.pid, identity: { exe: executable, createdAt: binding.createdAt } }),
    createReader: readerOptions => {
      const reader = createTranscriptReader(readerOptions);
      return { ...reader, readNew: () => { reads++; return reader.readNew(); } };
    },
    ...options });
  t.after(() => session.close());
  return { session, sessionFile, registryPath, registry, reads: () => reads };
}

test('the change probe asks for a pump only after size or modification time changed, and never from its first observation', async () => {
  let pumps = 0, current = { size: 10, mtimeMs: 1 };
  const scheduler = createPumpScheduler({ pump: async () => { pumps++; }, paths: () => ['synthetic-a', null, 'synthetic-b'], stat: async () => current });
  assert.equal(await scheduler.probe(), false, 'the first observation is the baseline');
  assert.equal(await scheduler.probe(), false, 'nothing changed');
  current = { size: 11, mtimeMs: 1 }; assert.equal(await scheduler.probe(), true, 'size');
  current = { size: 11, mtimeMs: 2 }; assert.equal(await scheduler.probe(), true, 'modification time');
  assert.equal(await scheduler.probe(), false);
  await settle();
  assert.equal(pumps, 2);
});

test('a failing stat is not an error: a vanished file asks for one pump and an unchanged failure asks for none', async () => {
  let pumps = 0, missing = false;
  const scheduler = createPumpScheduler({ pump: async () => { pumps++; }, paths: () => ['synthetic'],
    stat: async () => { if (missing) throw Object.assign(new Error('synthetic'), { code: 'ENOENT' }); return { size: 1, mtimeMs: 1 }; } });
  await scheduler.probe(); missing = true;
  assert.equal(await scheduler.probe(), true); assert.equal(await scheduler.probe(), false);
  const broken = createPumpScheduler({ pump: async () => { pumps++; }, paths: () => { throw new Error('synthetic path failure'); } });
  assert.equal(await broken.probe(), false);
  await settle(); assert.equal(pumps, 1);
});

test('periodic ticks never pile up behind a slow pump; a change seen meanwhile gets exactly one follow-up', async () => {
  const gates = []; let started = 0;
  const scheduler = createPumpScheduler({ pump: () => { started++; const gate = deferred(); gates.push(gate); return gate.promise; } });
  for (let index = 0; index < 20; index++) scheduler.request();
  assert.equal(started, 1); assert.equal(scheduler.pending(), true);
  gates[0].resolve(); await settle();
  assert.equal(started, 1, 'dropped ticks leave nothing queued');
  scheduler.request(); assert.equal(started, 2);
  for (let index = 0; index < 20; index++) scheduler.request(true);
  assert.equal(started, 2);
  gates[1].resolve(); await settle();
  assert.equal(started, 3, 'one follow-up for any number of changes');
  gates[2].resolve(); await settle();
  assert.equal(started, 3); assert.equal(scheduler.pending(), false);
});

test('a pump that throws or rejects does not block later ticks', async () => {
  let calls = 0;
  const scheduler = createPumpScheduler({ pump: () => { calls++; if (calls === 1) throw new Error('synthetic sync failure'); return Promise.reject(new Error('synthetic rejection')); } });
  scheduler.request(); await settle(); scheduler.request(); await settle(); scheduler.request(); await settle();
  assert.equal(calls, 3);
});

test('a read limit is followed at once, but only in a bounded burst and never after close or an error', async () => {
  let pumps = 0, closed = false;
  const endless = createPumpScheduler({ pump: async () => { pumps++; }, catchingUp: () => true, closed: () => closed });
  endless.request();
  for (let previous = -1; previous !== pumps;) { previous = pumps; for (let index = 0; index < 4; index++) await settle(); }
  assert.equal(pumps, CATCH_UP_BURST + 1, 'a stuck limit flag cannot spin');
  closed = true; endless.request(); await settle(); assert.equal(pumps, CATCH_UP_BURST + 1);

  let remaining = 5, chunks = 0;
  const finite = createPumpScheduler({ pump: async () => { chunks++; remaining--; }, catchingUp: () => remaining > 0 });
  finite.request();
  for (let index = 0; index < 40; index++) await settle();
  assert.equal(chunks, 5);
  const failing = createPumpScheduler({ pump: async () => { chunks++; }, catchingUp: () => { throw new Error('synthetic'); } });
  failing.request(); await settle(); await settle();
  assert.equal(chunks, 6);
});

test('one interval drives the fallback cycle and the probe, and clearing it stops both', async () => {
  let pumps = 0, stats = 0;
  const scheduler = createPumpScheduler({ pump: async () => { pumps++; }, paths: () => ['synthetic'], changeProbeMs: 10, fallbackMs: 50,
    stat: async () => { stats++; return { size: 1, mtimeMs: 1 }; } });
  const timer = scheduler.start();
  assert.equal(timer.hasRef(), false, 'the interval must not keep the service alive');
  await wait(260);
  assert.ok(pumps >= 2 && pumps <= 6, 'fallback pumps: ' + pumps);
  assert.ok(stats >= 8, 'probe observations: ' + stats);
  clearInterval(timer); await wait(30);
  const frozen = [pumps, stats]; await wait(150);
  assert.deepEqual([pumps, stats], frozen);

  let plain = 0, plainStats = 0;
  const disabled = createPumpScheduler({ pump: async () => { plain++; }, paths: () => ['synthetic'], changeProbeMs: 0, fallbackMs: 40,
    stat: async () => { plainStats++; return { size: 1, mtimeMs: 1 }; } });
  const plainTimer = disabled.start(); await wait(150); clearInterval(plainTimer);
  assert.ok(plain >= 2); assert.equal(plainStats, 0, 'a disabled probe never stats');
});

test('a by-path stat sees an append made through a handle another writer keeps open', async t => {
  const root = await temporary(t, 'aimix-pump-open-handle-'), file = path.join(root, 'rollout.jsonl');
  await fs.writeFile(file, 'header\n');
  const writer = await fs.open(file, 'a'); t.after(() => writer.close());
  let pumps = 0;
  const scheduler = createPumpScheduler({ pump: async () => { pumps++; }, paths: () => [file] });
  await scheduler.probe();
  await writer.write('appended without close or sync\n');
  assert.equal(await scheduler.probe(), true); await settle(); assert.equal(pumps, 1);
});

test('a new Claude transcript line reaches the session well before the 700 ms fallback tick', async t => {
  const env = await claudeFixture(t);
  await env.session.initialize();
  await wait(150);
  assert.equal(env.reads(), 1, 'no pump while nothing changed');
  const arrived = new Promise(resolve => env.session.once('transcript', resolve));
  const started = performance.now();
  await fs.appendFile(env.sessionFile, claudeRow('two', 'second public message'));
  const event = await Promise.race([arrived, wait(3000).then(() => null)]);
  const elapsed = performance.now() - started;
  assert.equal(event?.text, 'second public message');
  assert.ok(elapsed < 400, 'delivered after ' + Math.round(elapsed) + ' ms');
});

test('a registry status change is reported early as well, and an unchanged session is not pumped between fallback ticks', async t => {
  const env = await claudeFixture(t);
  await env.session.initialize();
  await wait(450);
  assert.equal(env.reads(), 1, 'the probe alone must not read the transcript');
  await wait(400);
  assert.equal(env.reads(), 2, 'the fallback cycle still runs');
  const busy = new Promise(resolve => env.session.on('state', state => { if (state.executionStatus === 'busy') resolve(state); }));
  const started = performance.now();
  await fs.writeFile(env.registryPath, JSON.stringify({ ...env.registry, status: 'busy' }));
  assert.ok(await Promise.race([busy, wait(3000).then(() => null)]));
  assert.ok(performance.now() - started < 450, 'state after ' + Math.round(performance.now() - started) + ' ms');
});

test('closing a session stops its probe; later changes are neither read nor emitted', async t => {
  const env = await claudeFixture(t);
  await env.session.initialize(); await wait(150);
  assert.ok(env.session.timer);
  await env.session.close();
  assert.equal(env.session.timer, null);
  const reads = env.reads(); let emitted = 0; env.session.on('transcript', () => { emitted++; });
  await fs.appendFile(env.sessionFile, claudeRow('late', 'after close'));
  await wait(900);
  assert.equal(env.reads(), reads); assert.equal(emitted, 0);
});

test('the probe can be disabled per session, leaving exactly the previous 700 ms cycle', async t => {
  const env = await claudeFixture(t, { changeProbeMs: 0 });
  await env.session.initialize(); await wait(150);
  await fs.appendFile(env.sessionFile, claudeRow('two', 'second public message'));
  await wait(300);
  assert.equal(env.reads(), 1);
  await wait(450);
  assert.equal(env.session.readEvents().events.filter(event => event.type === 'message').length, 2);
});

test('session ticks do not queue behind a blocked read', async t => {
  const gate = deferred(); let reads = 0;
  const binding = { profileId: 'pal-cli-lab', phase: 'read-only', pid: 1234, createdAt: '134000000000000123',
    executable: 'D:\\SyntheticPal\\bin\\claude.exe', configDir: 'D:\\SyntheticPal\\config',
    sessionFile: 'D:\\SyntheticPal\\config\\projects\\synthetic\\' + UUID + '.jsonl', sessionId: UUID };
  const session = new PalReadOnlySession(binding, { validateSelection: async () => binding,
    identify: async () => ({ ok: true, pid: binding.pid, identity: { exe: binding.executable, createdAt: binding.createdAt } }),
    readRegistry: async () => ({ pid: binding.pid, sessionId: UUID, status: 'idle' }),
    createReader: () => ({ async readNew() { reads++; if (reads === 2) await gate.promise; return { events: [], cursor: 0, reset: false, warnings: [] }; }, async close() {} }) });
  t.after(async () => { gate.resolve(); await session.close(); });
  await session.initialize();
  await wait(1650); // two fallback ticks; the first one is still blocked
  assert.equal(reads, 2);
  gate.resolve(); await wait(120);
  assert.equal(reads, 2, 'no stacked tick runs after the blocked one');
});

test('a Claude backlog larger than one chunk is read on without waiting one tick per chunk', async t => {
  let chunk = 0; const total = 6;
  const binding = { profileId: 'pal-cli-lab', phase: 'read-only', pid: 1234, createdAt: '134000000000000123',
    executable: 'D:\\SyntheticPal\\bin\\claude.exe', configDir: 'D:\\SyntheticPal\\config',
    sessionFile: 'D:\\SyntheticPal\\config\\projects\\synthetic\\' + UUID + '.jsonl', sessionId: UUID };
  const session = new PalReadOnlySession(binding, { validateSelection: async () => binding,
    identify: async () => ({ ok: true, pid: binding.pid, identity: { exe: binding.executable, createdAt: binding.createdAt } }),
    readRegistry: async () => ({ pid: binding.pid, sessionId: UUID, status: 'idle' }),
    createReader: () => ({ async readNew() {
      if (chunk >= total) return { events: [], cursor: 0, reset: false, warnings: [] };
      chunk++;
      return { events: [{ seq: chunk, id: 'chunk-' + chunk, role: 'assistant', type: 'message', text: 'chunk ' + chunk, sourceId: 'pal-cli-lab', timestamp: null }],
        cursor: chunk, reset: false, warnings: chunk < total ? [{ code: 'READ_LIMIT_REACHED', count: 1 }] : [] };
    }, async close() {} }) });
  t.after(() => session.close());
  await session.initialize();
  assert.equal(session.history.length, 1);
  await wait(1000); // one fallback tick; the old cycle would have read one more chunk
  assert.equal(session.history.length, total);
  assert.equal(session.readLimitReached, false);
});

test('a cycle that returns early without reading cannot keep asking for the next chunk', async t => {
  const binding = { profileId: 'pal-cli-lab', phase: 'read-only', pid: 1234, createdAt: '134000000000000123',
    executable: 'D:\\SyntheticPal\\bin\\claude.exe', configDir: 'D:\\SyntheticPal\\config',
    sessionFile: 'D:\\SyntheticPal\\config\\projects\\synthetic\\' + UUID + '.jsonl', sessionId: UUID };
  const session = new PalReadOnlySession(binding, { validateSelection: async () => binding,
    identify: async () => ({ ok: true, pid: binding.pid, identity: { exe: binding.executable, createdAt: binding.createdAt } }),
    readRegistry: async () => ({ pid: binding.pid, sessionId: UUID, status: 'idle' }),
    createReader: () => ({ async readNew() { return { events: [], cursor: 0, reset: false, warnings: [{ code: 'READ_LIMIT_REACHED', count: 1 }] }; }, async close() {} }) });
  t.after(() => session.close());
  await session.initialize();
  assert.equal(session.readLimitReached, true);
  // Stands in for a subclass cycle that waits (for example on a pending
  // project move) and returns before the transcript read.
  let cycles = 0; session.pump = async () => { cycles++; };
  await wait(1000);
  assert.ok(cycles >= 1 && cycles <= 2, 'cycles without a read: ' + cycles);
});

test('the plain read-only source reads a multi-megabyte backlog on without one tick per megabyte, and reports changes early', async t => {
  const root = await temporary(t, 'aimix-pump-readonly-'), workspace = path.join(root, 'work'), sessionId = '00000000-0000-4000-8000-000000000001';
  const file = path.join(root, 'rollout-' + sessionId + '.jsonl');
  const row = (id, text) => JSON.stringify({ id, timestamp: '2026-10-25T12:00:00.000Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] } }) + '\n';
  const filler = 'x'.repeat(2000), rows = 1300;
  let body = JSON.stringify({ type: 'session_meta', payload: { id: sessionId, cwd: workspace } }) + '\n';
  for (let index = 0; index < rows; index++) body += row('row-' + index, index + ' ' + filler);
  await fs.writeFile(file, body);
  assert.ok(Buffer.byteLength(body) > 2.5 * 1024 * 1024);
  const session = new ReadOnlySession({ id: 'codex-local', label: 'fixture', provider: 'codex', mode: 'read-only', root, file, expectedSessionId: sessionId, expectedWorkspace: workspace });
  t.after(() => session.close());
  await session.initialize();
  assert.ok(session.history.length < rows, 'the first read stops at its limit');
  await wait(1050); // one fallback tick; the old cycle needs a second one for the rest
  assert.equal(session.history.length, rows);
  const arrived = new Promise(resolve => session.once('transcript', resolve)), started = performance.now();
  await wait(160);
  await fs.appendFile(file, row('late', 'appended row'));
  const appended = performance.now();
  const event = await Promise.race([arrived, wait(3000).then(() => null)]);
  assert.equal(event?.text, 'appended row');
  assert.ok(performance.now() - appended < 450, 'delivered after ' + Math.round(performance.now() - appended) + ' ms; test ran ' + Math.round(performance.now() - started) + ' ms');
});
