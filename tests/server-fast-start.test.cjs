'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { createBridgeServer } = require('../bridge/server.cjs');

const project = path.join(__dirname, '..');
const IMMUTABLE = 'private, max-age=31536000, immutable';
// Every workbench script and style, as listed once in src/workbench-assets.json.
const WORKBENCH = require('../src/workbench-assets.json');
const VERSIONED = [...WORKBENCH.styles, ...WORKBENCH.scripts].map(name => name.slice(1));
const hashOf = bytes => crypto.createHash('sha256').update(bytes).digest('hex').slice(0, 16);

function gate() { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; }
async function within(promise, message, timeout = 2500) {
  let timer;
  try { return await Promise.race([promise, new Promise((resolve, reject) => { timer = setTimeout(() => reject(new Error(message)), timeout); })]); }
  finally { clearTimeout(timer); }
}
const pause = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));

// Whatever uses the directory is closed first, then only that directory is removed.
async function temporary(t, prefix) {
  const base = path.join(__dirname, '.tmp'); await fs.mkdir(base, { recursive: true });
  const root = await fs.mkdtemp(path.join(base, prefix)), closing = [];
  t.after(async () => {
    for (const close of closing) await close();
    const real = await fs.realpath(root), parent = await fs.realpath(base);
    assert.ok(real.startsWith(parent + path.sep)); await fs.rm(real, { recursive: true, force: true });
  });
  return { root, closing };
}

// The real workbench files of this checkout, served by an isolated lab bridge.
async function workbench(t) {
  const parent = path.join(project, '.aimix-lab'); await fs.mkdir(parent, { recursive: true });
  const directory = await fs.mkdtemp(path.join(parent, 'fast-start-'));
  const app = createBridgeServer({ directory }), origin = await app.listen(0);
  t.after(async () => {
    await app.close();
    const real = await fs.realpath(directory);
    assert.ok(real.startsWith(await fs.realpath(parent) + path.sep) && path.basename(real).startsWith('fast-start-'));
    await fs.rm(real, { recursive: true, force: true });
  });
  return { app, origin };
}

// Stand-in provider managers whose refreshes can be held open or made to fail.
async function providers(t, { lifecycleManager = null, listen = true } = {}) {
  const { root, closing } = await temporary(t, 'fast-start-');
  const state = { hold: false, fail: null, profiles: [], calls: [0, 0], forced: [0, 0], entered: [gate(), gate()], released: [gate(), gate()], onRefresh: null, desktopStarts: 0 };
  const refresh = index => async options => {
    if (options?.force) state.forced[index]++;
    if (state.onRefresh) await state.onRefresh(index, options);
    if (state.fail === index) throw Object.assign(new Error('synthetic refresh failure'), { code: 'SYNTHETIC_REFRESH_FAILED' });
    if (state.hold) { state.calls[index]++; state.entered[index].resolve(); await state.released[index].promise; }
  };
  const app = createBridgeServer({ projectRoot: root, directory: path.join(root, '.aimix-lab', 'fixture'), desktopConfig: {}, lifecycleManager,
    createPresetManager: () => ({ refresh: refresh(0), has: () => false, infoProfiles: () => state.profiles, close: async () => {} }),
    createCodexReconnectManager: () => ({ refresh: refresh(1), close: async () => {} }),
    createDesktopManager: () => { state.desktopStarts++; throw new Error('Retired desktop reader must not start'); } });
  closing.push(async () => { state.onRefresh = null; state.fail = null; state.released.forEach(value => value.resolve()); await app.close(); assert.equal(state.desktopStarts, 0); });
  const origin = listen ? await app.listen(0) : null;
  const read = async route => { const response = await fetch(origin + route, { signal: AbortSignal.timeout(5000) }); return { status: response.status, body: await response.json() }; };
  return { app, origin, state, read };
}

test('the workbench document addresses every script and style by content hash and is itself never cacheable', async t => {
  const { origin } = await workbench(t);
  const disk = await fs.readFile(path.join(project, 'index.html'), 'utf8');
  for (const route of ['/', '/index.html']) {
    const response = await fetch(origin + route), body = await response.text();
    assert.equal(response.status, 200); assert.equal(response.headers.get('cache-control'), 'no-store'); assert.equal(response.headers.get('etag'), null);
    assert.equal(body.replace(/\?v=[0-9a-f]{16}/g, ''), disk, 'only version parameters are added to the served copy');
    assert.equal((body.match(/\?v=[0-9a-f]{16}/g) || []).length, VERSIONED.length);
    for (const file of VERSIONED) {
      const hash = hashOf(await fs.readFile(path.join(project, file)));
      assert.ok(body.includes('="' + file + '?v=' + hash + '"'), file + ' is addressed by its current content');
    }
    assert.ok(body.includes('href="manifest.webmanifest"') && body.includes('href="assets/app-icon.svg"'));
  }
  assert.equal(await fs.readFile(path.join(project, 'index.html'), 'utf8'), disk, 'the document on disk is not rewritten');
});

test('only the exact current content address of a workbench asset is long-lived', async t => {
  const { origin } = await workbench(t);
  for (const file of ['src/app.js', 'src/styles.css']) {
    const bytes = await fs.readFile(path.join(project, file)), hash = hashOf(bytes);
    const current = await fetch(origin + '/' + file + '?v=' + hash);
    assert.equal(current.status, 200); assert.equal(current.headers.get('cache-control'), IMMUTABLE); assert.equal(current.headers.get('etag'), '"' + hash + '"');
    assert.equal(Number(current.headers.get('content-length')), bytes.length);
    assert.ok(Buffer.from(await current.arrayBuffer()).equals(bytes));
    const stale = hash.replace(/^./, first => first === '0' ? '1' : '0');
    for (const query of ['', '?v=' + stale, '?v=' + hash.slice(0, 15), '?v=' + hash + '0', '?v=' + hash + '&x=1', '?x=1', '?V=' + hash]) {
      const response = await fetch(origin + '/' + file + query);
      assert.equal(response.status, 200, query); assert.equal(response.headers.get('cache-control'), 'no-store', query); assert.equal(response.headers.get('etag'), null, query);
      assert.ok(Buffer.from(await response.arrayBuffer()).equals(bytes), 'a stale or missing version still receives the current file');
    }
  }
});

test('the document, service worker, manifest and offline assets stay uncacheable even at their own content address', async t => {
  const { origin } = await workbench(t);
  for (const [route, file] of [['/', 'index.html'], ['/index.html', 'index.html'], ['/sw.js', 'sw.js'], ['/offline.html', 'offline.html'],
    ['/manifest.webmanifest', 'manifest.webmanifest'], ['/assets/app-icon.svg', 'assets/app-icon.svg'], ['/src/offline.css', 'src/offline.css']]) {
    const hash = hashOf(await fs.readFile(path.join(project, file)));
    for (const query of ['', '?v=' + hash]) {
      const response = await fetch(origin + route + query); await response.arrayBuffer();
      assert.equal(response.status, 200, route + query); assert.equal(response.headers.get('cache-control'), 'no-store', route + query);
      assert.equal(response.headers.get('etag'), null, route + query);
    }
  }
  assert.equal((await fetch(origin + '/sw.js')).headers.get('service-worker-allowed'), '/');
});

test('an edited asset is served and re-addressed at once, and its old address stops being cacheable', async t => {
  const { root, closing } = await temporary(t, 'fast-start-static-');
  const document ='<!doctype html><link rel="stylesheet" href="src/styles.css"><link rel="manifest" href="manifest.webmanifest"><script defer src="src/app.js"></script><script defer src="src/ui-shell.js"></script>';
  await fs.mkdir(path.join(root, 'src')); await fs.writeFile(path.join(root, 'index.html'), document);
  await fs.writeFile(path.join(root, 'src', 'styles.css'), 'body{color:#fff}'); await fs.writeFile(path.join(root, 'src', 'app.js'), 'first();');
  const app = createBridgeServer({ projectRoot: root, directory: path.join(root, '.aimix-lab', 'run') });
  closing.push(() => app.close());
  const origin = await app.listen(0), first = hashOf('first();');
  const before = await (await fetch(origin + '/')).text();
  assert.ok(before.includes('src="src/app.js?v=' + first + '"') && before.includes('href="src/styles.css?v=' + hashOf('body{color:#fff}') + '"'));
  // A referenced script that is absent keeps its plain reference and fails alone.
  assert.ok(before.includes('src="src/ui-shell.js"')); assert.equal((await fetch(origin + '/src/ui-shell.js')).status, 500);
  assert.equal((await fetch(origin + '/src/app.js?v=' + first)).headers.get('cache-control'), IMMUTABLE);
  await fs.writeFile(path.join(root, 'src', 'app.js'), 'second version();');
  const second = hashOf('second version();'), after = await (await fetch(origin + '/')).text();
  assert.ok(after.includes('src="src/app.js?v=' + second + '"') && !after.includes(first));
  const old = await fetch(origin + '/src/app.js?v=' + first);
  assert.equal(old.headers.get('cache-control'), 'no-store'); assert.equal(old.headers.get('etag'), null); assert.equal(await old.text(), 'second version();');
  const current = await fetch(origin + '/src/app.js?v=' + second);
  assert.equal(current.headers.get('cache-control'), IMMUTABLE); assert.equal(await current.text(), 'second version();');
  assert.equal(await fs.readFile(path.join(root, 'index.html'), 'utf8'), document);
});

test('a snapshot bootstrap answers from the last completed discovery while a new one runs behind it; the plain route still waits', async t => {
  const env = await providers(t);
  env.state.hold = true;
  const snapshot = await within(env.read('/api/bootstrap?snapshot=1'), 'the snapshot waited for the held discovery');
  assert.equal(snapshot.status, 200); assert.equal(snapshot.body.mode, 'lab'); assert.equal(typeof snapshot.body.csrfToken, 'string'); assert.ok(Array.isArray(snapshot.body.profiles));
  assert.deepEqual(Object.keys(snapshot.body.discovery).sort(), ['ageMs', 'refreshing', 'snapshot']);
  assert.equal(snapshot.body.discovery.snapshot, true); assert.equal(snapshot.body.discovery.refreshing, true);
  assert.ok(Number.isSafeInteger(snapshot.body.discovery.ageMs) && snapshot.body.discovery.ageMs >= 0);
  await within(Promise.all(env.state.entered.map(value => value.promise)), 'the snapshot did not start a background discovery');
  assert.deepEqual(env.state.calls, [1, 1]); assert.deepEqual(snapshot.body.claudeDesktop, { enabled: false });
  let answered = false;
  const plain = env.read('/api/bootstrap').then(value => { answered = true; return value; });
  await pause(150); assert.equal(answered, false, 'the plain route keeps waiting for discovery');
  assert.equal((await env.read('/api/health')).status, 200);
  env.state.released.forEach(value => value.resolve());
  const complete = await within(plain, 'the plain bootstrap never completed');
  assert.equal(complete.status, 200); assert.equal(Object.hasOwn(complete.body, 'discovery'), false);
  env.state.hold = false;
  const next = await env.read('/api/bootstrap?snapshot=1');
  assert.equal(next.body.discovery.snapshot, true); assert.ok(next.body.discovery.ageMs < 2000, 'the age restarts at the discovery that just completed');
});

test('a snapshot shows the windows found by its background discovery on the next read, and a failed background refresh stays silent', async t => {
  const env = await providers(t);
  const found = { id: 'pal-cli-lab--' + 'a'.repeat(24), label: 'synthetic window', provider: 'claude', kind: 'real', status: 'read-only' };
  env.state.onRefresh = async index => { await Promise.resolve(); if (index === 0) env.state.profiles = [found]; };
  const first = await env.read('/api/bootstrap?snapshot=1');
  assert.equal(first.body.profiles.some(profile => profile.id === found.id), false, 'the response is the list as it stood before the refresh');
  await pause(30);
  const second = await env.read('/api/bootstrap?snapshot=1');
  assert.equal(second.body.profiles.some(profile => profile.id === found.id), true);
  const unhandled = []; const record = reason => unhandled.push(reason);
  process.on('unhandledRejection', record); t.after(() => process.off('unhandledRejection', record));
  env.state.onRefresh = null; env.state.fail = 1;
  const quiet = await env.read('/api/bootstrap?snapshot=1');
  assert.equal(quiet.status, 200); assert.equal(quiet.body.discovery.refreshing, true);
  await pause(30); assert.deepEqual(unhandled, []);
  assert.equal((await env.read('/api/bootstrap')).status, 500, 'the plain route still reports a discovery that failed');
  env.state.fail = null;
  assert.equal((await env.read('/api/bootstrap')).status, 200);
});

test('bootstrap accepts only the exact snapshot query', async t => {
  const env = await providers(t);
  for (const query of ['?snapshot=0', '?snapshot', '?snapshot=1&x=1', '?x=1', '?snapshot=1&snapshot=1', '?snapshot=true']) {
    const rejected = await env.read('/api/bootstrap' + query);
    assert.equal(rejected.status, 400, query); assert.equal(rejected.body.error.code, 'INVALID_QUERY', query);
  }
  assert.equal((await env.read('/api/bootstrap')).status, 200); assert.equal((await env.read('/api/bootstrap?snapshot=1')).status, 200);
});

test('application status overlaps Codex identity refresh and keeps Claude discovery behind status without starting desktop', async t => {
  const entered = gate(), release = gate();
  const env = await providers(t, { lifecycleManager: { status: async () => { entered.resolve(); await release.promise; return { applications: [{ id: 'pal-cli-lab', state: 'stopped' }] }; }, shutdown: async () => {} } });
  env.state.hold = true; env.state.released.forEach(value => value.resolve());
  const response = env.read('/api/apps');
  await within(Promise.all([entered.promise, env.state.entered[1].promise]), 'Codex refresh waited for the status check');
  assert.deepEqual(env.state.calls, [0, 1], 'Claude discovery has not started while status is still running'); assert.equal(env.state.desktopStarts, 0);
  release.resolve();
  const result = await within(response, 'application status never completed');
  assert.equal(result.status, 200); assert.equal(result.body.applications[0].id, 'pal-cli-lab'); assert.deepEqual(env.state.calls, [1, 1]);
  assert.equal((await env.read('/api/apps?x=1')).status, 405);
});

test('startup initializes the provider groups together and reports a failure only after every group has settled', async t => {
  const together = await providers(t, { listen: false });
  let inside = 0; const all = gate();
  together.state.onRefresh = async (index, options) => { assert.equal(options?.force, true); if (++inside === 2) all.resolve(); await within(all.promise, 'provider groups were initialized one after another', 1500); };
  await within(together.app.listen(0), 'startup never completed', 4000);
  assert.deepEqual(together.state.forced, [1, 1]); assert.equal(together.state.desktopStarts, 0);

  const failing = await providers(t, { listen: false });
  const reached = gate(), release = gate();
  failing.state.fail = 0;
  failing.state.onRefresh = async index => { if (index === 1) { reached.resolve(); await release.promise; } };
  let settled = false;
  const listening = failing.app.listen(0); listening.then(() => { settled = true; }, () => { settled = true; });
  await within(reached.promise, 'the Codex group was not started after another group failed');
  await pause(50); assert.equal(settled, false, 'startup waits for the group that is still initializing');
  release.resolve();
  await assert.rejects(listening, { code: 'SYNTHETIC_REFRESH_FAILED' });
});

test('an older history page is answered from retained history without waiting for a new poll', async t => {
  const { app, origin } = await workbench(t);
  const session = app.sessions.get('lab-claude'), poll = session.pump;
  let polls = 0;
  session.pump = function () { polls++; return poll.call(this); };
  const read = async (query, timeout = 3000) => { const response = await fetch(origin + '/api/profiles/lab-claude/events' + query, { signal: AbortSignal.timeout(timeout) }); return { status: response.status, body: await response.json() }; };
  for (const query of ['', '?after=0', '?limit=5', '?after=0&recover=1']) {
    const before = polls; assert.equal((await read(query)).status, 200, query);
    assert.ok(polls > before, 'a live read still polls first: ' + (query || 'plain'));
  }
  // The session's own timer may poll at any time, so hold every poll open: an
  // older page must still be answered, a live read must still wait.
  session.pump = () => new Promise(() => {});
  try {
    const older = await read('?before=1&limit=5');
    assert.equal(older.status, 200); assert.equal(older.body.page.direction, 'before'); assert.deepEqual(older.body.events, []);
    await assert.rejects(read('?limit=5', 700), 'a latest page waits for the poll it depends on');
  } finally { session.pump = poll; } // Closing the session waits for its real poll chain.
});

test('a stream replay and its first state carry one conversation identity in the existing payload shape', async t => {
  const { origin } = await workbench(t);
  const token = (await (await fetch(origin + '/api/bootstrap')).json()).csrfToken;
  const sent = await fetch(origin + '/api/profiles/lab-codex/messages', { method: 'POST', headers: { 'content-type': 'application/json', 'x-aimix-csrf': token }, body: JSON.stringify({ text: 'replay shape', requestId: 'replay-shape-001' }) });
  assert.equal(sent.status, 202);
  for (let attempt = 0; attempt < 100; attempt++) {
    const history = await (await fetch(origin + '/api/profiles/lab-codex/events')).json();
    if (history.events.some(event => event.role === 'assistant')) break;
    await pause(30);
  }
  const controller = new AbortController(), response = await fetch(origin + '/api/profiles/lab-codex/stream?after=0', { signal: controller.signal });
  const reader = response.body.getReader(), decoder = new TextDecoder();
  let text = '';
  try { while (!/event: state\ndata: .*\n\n/.test(text)) { const { value, done } = await within(reader.read(), 'the stream sent no initial state'); if (done) break; text += decoder.decode(value, { stream: true }); } }
  finally { await reader.cancel().catch(() => {}); controller.abort(); }
  const frames = text.split('\n\n').filter(Boolean).map(frame => ({ id: /^id: (\d+)$/m.exec(frame)?.[1], event: /^event: (.+)$/m.exec(frame)[1], data: JSON.parse(/^data: (.+)$/m.exec(frame)[1]) }));
  const transcript = frames.filter(frame => frame.event === 'transcript'), state = frames.find(frame => frame.event === 'state');
  assert.ok(transcript.length >= 2 && state && frames.indexOf(state) > frames.indexOf(transcript.at(-1)));
  for (const frame of transcript) { assert.equal(frame.id, String(frame.data.seq)); assert.equal(Object.keys(frame.data).at(-1), 'conversationId'); assert.equal(frame.data.conversationId, null); }
  assert.equal(Object.keys(state.data).at(-1), 'conversationId'); assert.equal(state.data.conversationId, null); assert.equal(typeof state.data.status, 'string');
});
