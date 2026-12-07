'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { spawn } = require('node:child_process');
const { createCodexOperationStore, CodexOperationStore } = require('../bridge/codex-operation-store.cjs');
const { operationLockOwner } = require('../bridge/operation-lock.cjs');

const THREAD = '11111111-1111-4111-8111-111111111111';
const deferred = () => { let resolve; const promise = new Promise(value => { resolve = value; }); return { promise, resolve }; };

// Stale-lock recovery runs the entry's interpreter, as in production.
const lockHelper = { pythonPath: process.env.AIMIX_TEST_PYTHON || require('node:path').join(require('node:os').homedir(), 'miniconda3', 'python.exe') };

async function setup(t) {
  const projectRoot = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'aimix-operation-store-')));
  const directory = path.join(projectRoot, '.aimix-local', 'codex-operations');
  const record = { version: 1, threadId: THREAD, bindingId: 'a'.repeat(64), cwd: projectRoot,
    title: 'Synthetic operation state', createdAt: 1, updatedAt: 1, pending: null, unknown: false, lastAction: null };
  t.after(async () => {
    const real = await fs.realpath(projectRoot);
    assert.equal(path.dirname(real), await fs.realpath(os.tmpdir()));
    assert(path.basename(real).startsWith('aimix-operation-store-'));
    await fs.rm(real, { recursive: true, force: true });
  });
  return { projectRoot, directory, record, file: path.join(directory, THREAD + '.json'),
    store: createCodexOperationStore(projectRoot, lockHelper), second: createCodexOperationStore(projectRoot, lockHelper) };
}

test('operation store creates no directory on read and atomically persists only the explicit metadata schema', async t => {
  const h = await setup(t);
  assert.deepEqual(await h.store.read(THREAD), { value: null, digest: null });
  assert.deepEqual(await h.store.list(), []);
  await assert.rejects(fs.stat(h.directory), { code: 'ENOENT' });
  const saved = await h.store.transaction(THREAD, () => h.record);
  assert.equal(saved.value.threadId, THREAD); assert.match(saved.digest, /^[a-f0-9]{64}$/);
  assert.deepEqual((await h.store.list()).map(item => item.value), [h.record]);
  assert.deepEqual(await fs.readdir(h.directory), [THREAD + '.json']);
  const changed = await h.store.transaction(THREAD, value => ({ ...value, updatedAt: 2 }));
  assert.notEqual(changed.digest, saved.digest);
  assert.equal((await h.second.read(THREAD)).value.updatedAt, 2);
});

test('independent store instances cannot replace a held lock or remove its owner lock', async t => {
  const h = await setup(t); const entered = deferred(); const release = deferred();
  const first = h.store.transaction(THREAD, async () => { entered.resolve(); await release.promise; return h.record; });
  await entered.promise;
  const lock = path.join(h.directory, THREAD + '.lock');
  const ownerBefore = await fs.readFile(lock, 'utf8');
  await assert.rejects(h.second.transaction(THREAD, () => ({ ...h.record, updatedAt: 9 })), { code: 'OPERATION_BUSY' });
  assert.equal(await fs.readFile(lock, 'utf8'), ownerBefore);
  release.resolve(); await first;
  assert.equal((await h.store.read(THREAD)).value.updatedAt, 1);
  await assert.rejects(fs.stat(lock), { code: 'ENOENT' });
});

test('external snapshot changes reject the pending commit and remove only its own temporary file', async t => {
  const h = await setup(t); await h.store.transaction(THREAD, () => h.record);
  const entered = deferred(); const release = deferred();
  const pending = h.store.transaction(THREAD, async value => { entered.resolve(); await release.promise; return { ...value, updatedAt: 3 }; });
  await entered.promise;
  await fs.writeFile(h.file, JSON.stringify({ ...h.record, updatedAt: 2 }) + '\n');
  release.resolve();
  await assert.rejects(pending, { code: 'OPERATION_CHANGED' });
  assert.equal((await h.store.read(THREAD)).value.updatedAt, 2);
  assert.deepEqual(await fs.readdir(h.directory), [THREAD + '.json']);
});

test('a foreign lock owner marker is left intact when a no-op transaction finishes', async t => {
  const h = await setup(t); const entered = deferred(); const release = deferred();
  const pending = h.store.transaction(THREAD, async () => { entered.resolve(); await release.promise; return undefined; });
  await entered.promise;
  const lock = path.join(h.directory, THREAD + '.lock');
  await fs.writeFile(lock, JSON.stringify({ owner: 'synthetic-foreign-owner' }) + '\n');
  release.resolve(); await pending;
  assert.equal(JSON.parse(await fs.readFile(lock, 'utf8')).owner, 'synthetic-foreign-owner');
  await assert.rejects(h.second.transaction(THREAD, () => h.record), { code: 'OPERATION_BUSY' });
});

test('the store rejects payload fields, oversized JSON and hard links without following them', async t => {
  const h = await setup(t);
  await assert.rejects(h.store.transaction(THREAD, () => ({ ...h.record, prompt: 'must-not-persist' })), { code: 'INVALID_OPERATION_RECORD' });
  await assert.rejects(fs.stat(h.file), { code: 'ENOENT' });
  await fs.writeFile(h.file, ' '.repeat(32769));
  await assert.rejects(h.store.read(THREAD), { code: 'PRIVATE_CONFIG_TOO_LARGE' });
  await fs.unlink(h.file);
  const outside = path.join(h.projectRoot, 'synthetic-other.json'); await fs.writeFile(outside, JSON.stringify(h.record));
  await fs.link(outside, h.file);
  await assert.rejects(h.store.read(THREAD), { code: 'PRIVATE_CONFIG_PATH' });
});

function childTransaction(projectRoot, directory, mode) {
  const script = `const {CodexOperationStore}=require(process.argv[1]);const store=new CodexOperationStore(process.argv[2],{directory:process.argv[3],pythonPath:process.argv[6]});
    store.transaction(process.argv[4],async value=>{if(process.argv[5]==='crash')process.exit(17);if(process.argv[5]==='hold'){process.send('held');await new Promise(resolve=>process.once('message',resolve));}return {...value,updatedAt:value.updatedAt+1};})
    .then(result=>{process.stdout.write(JSON.stringify({ok:true,updatedAt:result.value.updatedAt}));if(process.connected)process.disconnect();})
    .catch(error=>{process.stdout.write(JSON.stringify({ok:false,code:error.code}));if(process.connected)process.disconnect();});`;
  const child = spawn(process.execPath, ['-e', script, path.join(__dirname, '../bridge/codex-operation-store.cjs'), projectRoot, directory, THREAD, mode, lockHelper.pythonPath],
    { windowsHide: true, shell: false, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  let output = '', errors = '';
  child.stdout.on('data', bytes => { output += bytes; }); child.stderr.on('data', bytes => { errors += bytes; });
  const held = new Promise(resolve => child.once('message', resolve));
  const done = new Promise((resolve, reject) => {
    child.once('error', reject); child.once('exit', code => resolve({ code, output, errors }));
  });
  return { child, held, done };
}

test('a store without an interpreter never reclaims a stale lock; it reports busy and leaves the lock in place', { skip: process.platform !== 'win32', timeout: 20000 }, async t => {
  const h = await setup(t); await h.store.transaction(THREAD, () => h.record);
  const crashed = childTransaction(h.projectRoot, 'codex-operations', 'crash');
  assert.equal((await crashed.done).code, 17);
  const lockFile = path.join(h.directory, THREAD + '.lock'), held = await fs.readFile(lockFile, 'utf8');
  await assert.rejects(new CodexOperationStore(h.projectRoot).transaction(THREAD, value => ({ ...value, updatedAt: 2 })), { code: 'OPERATION_BUSY' });
  assert.equal(await fs.readFile(lockFile, 'utf8'), held, 'the stale lock is untouched');
  assert.equal((await h.store.transaction(THREAD, value => ({ ...value, updatedAt: 2 }))).value.updatedAt, 2, 'with the interpreter it is recovered');
  await assert.rejects(fs.stat(lockFile), { code: 'ENOENT' });
});

for (const directory of ['codex-operations', 'claude-operations/pal-cli-lab']) test(`${directory} recovers a crashed writer without losing a pending outcome`, { skip: process.platform !== 'win32', timeout: 20000 }, async t => {
  const h = await setup(t), store = new CodexOperationStore(h.projectRoot, { directory, ...lockHelper });
  const pending = { requestId: 'unknown-before-crash', action: 'send', state: 'unknown', code: 'CONTROL_OUTCOME_UNKNOWN',
    textHash: 'a'.repeat(64), extraHash: 'b'.repeat(64), bindingHash: 'c'.repeat(64), baselineSeq: 1, expectedTurnId: null, since: 1 };
  await store.transaction(THREAD, () => ({ ...h.record, pending, unknown: true }));
  const crashed = childTransaction(h.projectRoot, directory, 'crash');
  assert.equal((await crashed.done).code, 17);
  const lock = JSON.parse(await fs.readFile(path.join(h.projectRoot, '.aimix-local', directory, THREAD + '.lock'), 'utf8'));
  assert.equal(lock.pid, crashed.child.pid); assert.equal(lock.version, 2); assert.match(lock.createdAt, /^\d+$/);
  const recovered = await new CodexOperationStore(h.projectRoot, { directory, ...lockHelper }).transaction(THREAD, value => ({ ...value, updatedAt: 2 }));
  assert.equal(recovered.value.unknown, true); assert.deepEqual(recovered.value.pending, pending);
  assert.equal(recovered.value.updatedAt, 2);
});

test('live foreign writers are not reaped and concurrent crash recovery cannot lose a commit', { skip: process.platform !== 'win32', timeout: 25000 }, async t => {
  const h = await setup(t); await h.store.transaction(THREAD, () => h.record);
  const live = childTransaction(h.projectRoot, 'codex-operations', 'hold');
  t.after(() => { if (live.child.connected) live.child.send('release'); });
  await live.held;
  await assert.rejects(h.second.transaction(THREAD, value => value), { code: 'OPERATION_BUSY' });
  live.child.send('release'); assert.equal((await live.done).code, 0);
  const crashed = childTransaction(h.projectRoot, 'codex-operations', 'crash'); assert.equal((await crashed.done).code, 17);
  const contenders = await Promise.all([childTransaction(h.projectRoot, 'codex-operations', 'write').done, childTransaction(h.projectRoot, 'codex-operations', 'write').done]);
  const results = contenders.map(item => { assert.equal(item.code, 0, item.errors); return JSON.parse(item.output); });
  const successes = results.filter(item => item.ok).length;
  assert.ok(successes >= 1); assert.ok(results.every(item => item.ok || item.code === 'OPERATION_BUSY'));
  assert.equal((await h.store.read(THREAD)).value.updatedAt, 2 + successes);
});

test('a reused PID can be reclaimed only with a different creation time; malformed and still-live owner records remain', { skip: process.platform !== 'win32', timeout: 15000 }, async t => {
  const h = await setup(t); await h.store.transaction(THREAD, () => h.record);
  const owner = await operationLockOwner(), file = path.join(h.directory, THREAD + '.lock');
  const record = { version: 2, owner: '33333333-3333-4333-8333-333333333333', ...owner };
  await fs.writeFile(file, JSON.stringify(record));
  await assert.rejects(h.store.transaction(THREAD, value => value), { code: 'OPERATION_BUSY' });
  assert.deepEqual(JSON.parse(await fs.readFile(file, 'utf8')), record);
  await fs.writeFile(file, JSON.stringify({ ...record, createdAt: (BigInt(owner.createdAt) - 1n).toString() }));
  await h.store.transaction(THREAD, value => ({ ...value, updatedAt: 2 }));
  await assert.rejects(fs.stat(file), { code: 'ENOENT' });
  await fs.writeFile(file, JSON.stringify({ owner: 'malformed-owner' }));
  await assert.rejects(h.store.transaction(THREAD, value => value), { code: 'OPERATION_BUSY' });
  assert.equal(JSON.parse(await fs.readFile(file, 'utf8')).owner, 'malformed-owner');
});

for (const contents of ['', JSON.stringify({ owner: '44444444-4444-4444-8444-444444444444' })]) test(`exclusive recovery handles ${contents ? 'legacy owner-only' : 'empty pre-write'} locks only after their handle closes`, { skip: process.platform !== 'win32', timeout: 15000 }, async t => {
  const h = await setup(t); await h.store.transaction(THREAD, () => h.record);
  const file = path.join(h.directory, THREAD + '.lock'), handle = await fs.open(file, 'wx');
  await handle.writeFile(contents); await handle.sync();
  try { await assert.rejects(h.store.transaction(THREAD, value => value), { code: 'OPERATION_BUSY' }); }
  finally { await handle.close(); }
  const result = await h.store.transaction(THREAD, value => ({ ...value, updatedAt: 2 }));
  assert.equal(result.value.updatedAt, 2); await assert.rejects(fs.stat(file), { code: 'ENOENT' });
});
