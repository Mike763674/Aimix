'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { createClaudeContextTracker, parseClaudeUsageCache, readClaudeUsage, readClaudeContext } = require('../bridge/claude-readouts.cjs');
const { createTranscriptReader } = require('../bridge/transcripts.cjs');
const SESSION = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const NOW = Date.parse('2026-10-28T12:00:00Z');
const usage = (extra = {}) => ({ type: 'assistant', sessionId: SESSION, timestamp: new Date(NOW).toISOString(),
  message: { role: 'assistant', model: 'claude-opus-4-6', usage: { input_tokens: 120, cache_creation_input_tokens: 880, cache_read_input_tokens: 9000, output_tokens: 2000 },
    content: [{ type: 'thinking', thinking: 'PRIVATE_REASONING' }, { type: 'text', text: 'public text' }] }, ...extra });
const cache = () => ({ oauthAccount: { accountUuid: SESSION, emailAddress: 'PRIVATE_EMAIL' }, private: 'PRIVATE_AUTH',
  cachedUsageUtilization: { accountUuid: SESSION, fetchedAtMs: NOW - 60000, utilization: {
    five_hour: { utilization: 23.5, resets_at: new Date(NOW + 3600000).toISOString() },
    seven_day: { utilization: 0, resets_at: new Date(NOW + 86400000).toISOString() } } } });

test('context observes latest main-session input usage without guessing model capacity or leaking content', () => {
  const tracker = createClaudeContextTracker({ sessionId: SESSION });
  assert.equal(tracker.snapshot().available, false);
  tracker.observe(usage());
  const value = tracker.snapshot();
  assert.equal(value.contextTokens, 10000); assert.equal(value.outputTokens, 2000);
  assert.equal(value.contextWindow, null); assert.equal(value.usedPercent, null);
  assert.equal(JSON.stringify(value).includes('PRIVATE'), false);
  tracker.observe(usage({ sessionId: OTHER })); tracker.observe(usage({ isSidechain: true }));
  tracker.observe({ type: 'progress', data: usage() });
  assert.deepEqual(tracker.snapshot(), value);
  tracker.observe(usage({ context_window: { context_window_size: 200000 } }));
  assert.equal(tracker.snapshot().usedPercent, 5);
});

test('compaction invalidates old input usage once and requires fresh explicit usage afterward', () => {
  const tracker = createClaudeContextTracker({ sessionId: SESSION }); tracker.observe(usage());
  const boundary = { type: 'system', subtype: 'compact_boundary', uuid: 'boundary-one', sessionId: SESSION,
    timestamp: new Date(NOW + 1).toISOString(), compactMetadata: { trigger: 'manual', preTokens: 12345 } };
  tracker.observe({ ...boundary, sessionId: OTHER }); assert.equal(tracker.snapshot().compaction.count, 0);
  tracker.observe(boundary); tracker.observe(boundary);
  assert.equal(tracker.snapshot().available, false); assert.equal(tracker.snapshot().contextTokens, null);
  assert.deepEqual(tracker.snapshot().compaction, { count: 1, latestAt: new Date(NOW + 1).toISOString(), preTokens: 12345, resultCount: 0, lastResult: null });
  tracker.observe(usage({ message: { ...usage().message, model: '<synthetic>' } }));
  assert.equal(tracker.snapshot().available, false);
  tracker.observe(usage()); assert.equal(tracker.snapshot().available, true);
});

test('invalid token numbers cannot become plausible context figures', () => {
  for (const patch of [{ input_tokens: -1 }, { input_tokens: '12' }, { cache_read_input_tokens: Infinity }, { input_tokens: Number.MAX_SAFE_INTEGER, cache_read_input_tokens: 10 }]) {
    const tracker = createClaudeContextTracker(); const row = usage(); Object.assign(row.message.usage, patch); tracker.observe(row);
    assert.equal(tracker.snapshot().available, false);
  }
});

test('only exact original compact failure system receipts settle metadata, never ordinary error prose or other commands', () => {
  const tracker = createClaudeContextTracker({ sessionId: SESSION }); tracker.observe(usage());
  const row = { type: 'system', subtype: 'local_command', sessionId: SESSION, uuid: '33333333-3333-4333-8333-333333333333',
    timestamp: new Date(NOW + 1000).toISOString(), commandRun: { command: 'compact', args: '' }, commandOutcome: { kind: 'failed' },
    content: '<local-command-stderr>Error during compaction: PRIVATE_ERROR</local-command-stderr>' };
  for (const patch of [{ type: 'user' }, { type: 'assistant' }, { subtype: 'api_error' }, { sessionId: OTHER }, { sessionId: undefined }, { sessionId: 1 },
    { isSidechain: true }, { commandRun: { command: 'usage', args: '' } }, { commandRun: { command: 'compact', args: 'different task' } },
    { commandRun: { command: 'compact', args: '', plugin: 'external' } }, { commandOutcome: undefined }, { commandOutcome: { kind: 'other' } },
    { content: 'Error during compaction: PRIVATE_ERROR' }, { uuid: 'invalid' }, { timestamp: null }]) tracker.observe({ ...row, ...patch });
  assert.equal(tracker.snapshot().compaction.resultCount, 0);
  tracker.observe(row); tracker.observe(row);
  const snapshot = tracker.snapshot();
  assert.equal(snapshot.compaction.resultCount, 1); assert.equal(snapshot.compaction.count, 0); assert.equal(snapshot.contextTokens, 10000);
  assert.deepEqual(snapshot.compaction.lastResult, { id: row.uuid, at: row.timestamp, kind: 'failed', code: 'CONTEXT_COMPACTION_FAILED' });
  assert.equal(JSON.stringify(snapshot).includes('PRIVATE_ERROR'), false);
});

test('usage metadata is account-bound, preserves actual zero and discards expired percentages', () => {
  const source = cache(), value = parseClaudeUsageCache(source, NOW);
  assert.equal(value.available, true); assert.equal(value.stale, false); assert.equal(value.capturedAt, NOW - 60000);
  assert.deepEqual(value.windows.map(window => window.remainingPercent), [76.5, 100]);
  assert.equal(JSON.stringify(value).includes('PRIVATE'), false); assert.equal(JSON.stringify(value).includes(SESSION), false);
  source.cachedUsageUtilization.utilization.five_hour.resets_at = new Date(NOW - 1).toISOString();
  const expired = parseClaudeUsageCache(source, NOW);
  assert.equal(expired.stale, true); assert.equal(expired.windows[0].usedPercent, null); assert.equal(expired.windows[0].expired, true);
  source.cachedUsageUtilization.accountUuid = OTHER;
  assert.equal(parseClaudeUsageCache(source, NOW).errorCode, 'USAGE_ACCOUNT_UNCONFIRMED');
});

test('old caches and missing limits stay explicit rather than looking like current zero usage', () => {
  const source = cache(); source.cachedUsageUtilization.fetchedAtMs = NOW - 3600000;
  source.cachedUsageUtilization.utilization.five_hour.utilization = null;
  const result = parseClaudeUsageCache(source, NOW); assert.equal(result.stale, true); assert.equal(result.windows[0].remainingPercent, null);
  source.cachedUsageUtilization.fetchedAtMs = NOW + 60001; assert.equal(parseClaudeUsageCache(source, NOW).available, false);
  source.cachedUsageUtilization.fetchedAtMs = NOW; source.cachedUsageUtilization.utilization = { limits: [{ kind: 'weekly_all', percent: 62, resets_at: new Date(NOW + 1000).toISOString() }] };
  assert.equal(parseClaudeUsageCache(source, NOW).windows[0].remainingPercent, 38);
});

test('busy and pending readouts use only original identity checks and metadata, independent of write locks', async () => {
  const calls = [], tracker = createClaudeContextTracker({ sessionId: SESSION }); tracker.observe(usage());
  const session = { id: 'pal-cli-lab', binding: { configDir: path.resolve('synthetic-config'), sessionId: SESSION },
    executionStatus: 'busy', pending: { action: 'send' }, unknown: true,
    verify: async force => { calls.push(['verify', force]); }, pump: async () => { calls.push(['pump']); },
    reader: { contextSnapshot: () => tracker.snapshot() }, info: () => ({ capabilities: { compact: false } }),
    lock: () => { throw Error('must not wait for write lock'); }, native: () => { throw Error('must not send keys'); } };
  const result = await readClaudeUsage(session, { now: () => NOW, fetchLive: null, readMetadata: async (file, limit) => {
    calls.push(['metadata', file, limit]); return { parts: [Buffer.from(JSON.stringify(cache()))] };
  } });
  assert.equal(result.available, true); assert.ok(calls.some(call => call[0] === 'metadata' && path.basename(call[1]) === '.claude.json'));
  assert.equal(calls.some(call => JSON.stringify(call).includes('.credentials')), false);
  const context = await readClaudeContext(session, { now: () => NOW }); assert.equal(context.contextTokens, 10000); assert.equal(context.compactAvailable, false);
  session.verify = async () => { throw Object.assign(Error('private native error'), { code: 'PAL_IDENTITY_MISMATCH' }); };
  const failure = await readClaudeUsage(session, { now: () => NOW, readMetadata: () => { throw Error('must not read changed account'); } });
  assert.equal(failure.available, false); assert.deepEqual(failure.windows, []); assert.equal(failure.errorCode, 'PAL_IDENTITY_MISMATCH');
});

test('transcript reader feeds context and exact UUID queue observations without rendering queue content', async t => {
  const base = path.resolve(__dirname, '.tmp'); await fs.mkdir(base, { recursive: true });
  const root = await fs.mkdtemp(path.join(base, 'claude-readout-')), file = path.join(root, SESSION + '.jsonl');
  const privateText = 'PRIVATE_PENDING_INPUT';
  await fs.writeFile(file, [usage(), { type: 'queue-operation', operation: 'enqueue', sessionId: OTHER, timestamp: new Date(NOW).toISOString(), content: 'foreign' },
    { type: 'queue-operation', operation: 'enqueue', sessionId: SESSION, timestamp: new Date(NOW).toISOString(), content: privateText }].map(value => JSON.stringify(value)).join('\n') + '\n');
  const reader = createTranscriptReader({ root, file, provider: 'claude', sourceId: 'pal-cli-lab' });
  t.after(async () => { await reader.close(); const relative = path.relative(base, root); assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative)); await fs.rm(root, { recursive: true, force: true }); });
  const result = await reader.readNew(); assert.equal(reader.contextSnapshot().contextTokens, 10000);
  assert.equal(reader.queueEvidence().sequence, 1); assert.equal(reader.queueEvidence().entries[0].textHash, crypto.createHash('sha256').update(privateText).digest('hex'));
  assert.equal(JSON.stringify(result).includes(privateText), false);
  await reader.readNew(); assert.equal(reader.queueEvidence().sequence, 1);
  await fs.writeFile(file, JSON.stringify({ type: 'system', subtype: 'compact_boundary', sessionId: SESSION, uuid: 'new-boundary', timestamp: new Date(NOW).toISOString() }) + '\n');
  assert.equal((await reader.readNew()).reset, true); assert.equal(reader.queueEvidence().sequence, 0); assert.equal(reader.contextSnapshot().available, false);
});

test('live quota refresh is shared and throttled while an account change invalidates its in-memory cache', async () => {
  let clock = NOW, account = SESSION, calls = 0;
  const session = { id: 'claude-spare', binding: { pid: 123, createdAt: '123', configDir: path.resolve('quota-live-fixture'), sessionId: SESSION }, verify: async () => {} };
  const options = { now: () => clock, readMetadata: async () => {
    const value = cache(); value.oauthAccount.accountUuid = account; value.cachedUsageUtilization.accountUuid = account;
    return { parts: [Buffer.from(JSON.stringify(value))] };
  }, fetchLive: async () => { calls++; return { capturedAt: clock, utilization: { five_hour: { utilization: 44, resets_at: new Date(clock + 3600000).toISOString() } } }; } };
  const results = await Promise.all([readClaudeUsage(session, options), readClaudeUsage(session, options), readClaudeUsage(session, options)]);
  assert.equal(calls, 1); assert.ok(results.every(result => result.source === 'claude-account' && result.windows[0].remainingPercent === 56));
  clock += 1000; assert.equal((await readClaudeUsage(session, options)).capturedAt, NOW); assert.equal(calls, 1);
  clock += 60000; await readClaudeUsage(session, options); assert.equal(calls, 2);
  account = OTHER; await readClaudeUsage(session, options); assert.equal(calls, 3);
});

test('failed live quota returns explicitly stale account-bound cache and does not hammer the endpoint', async () => {
  let calls = 0;
  const session = { id: 'pal-cli-lab', binding: { pid: 222, createdAt: '222', configDir: path.resolve('quota-failed-fixture'), sessionId: SESSION }, verify: async () => {} };
  const options = { now: () => NOW, readMetadata: async () => ({ parts: [Buffer.from(JSON.stringify(cache()))] }),
    fetchLive: async () => { calls++; throw Object.assign(Error('PRIVATE_AUTH must not escape'), { code: 'USAGE_TOKEN_EXPIRED' }); } };
  const result = await readClaudeUsage(session, options); await readClaudeUsage(session, options);
  assert.equal(calls, 1); assert.equal(result.source, 'claude-cache'); assert.equal(result.stale, true);
  assert.equal(result.liveErrorCode, 'USAGE_TOKEN_EXPIRED'); assert.equal(result.capturedAt, NOW - 60000);
  assert.equal(JSON.stringify(result).includes('PRIVATE_AUTH'), false);
});

test('quota helper refuses route overrides, expired tokens, redirects and ambient direct-connect bypass', () => {
  const script = String.raw`
import importlib.util,sys,urllib.request,os
spec=importlib.util.spec_from_file_location('usage',sys.argv[1]);m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
config=os.path.abspath('synthetic-config')
env={'CLAUDE_CONFIG_DIR':config,'HTTPS_PROXY':'http://127.0.0.1:7890','ALL_PROXY':'http://127.0.0.1:7890','NO_PROXY':'localhost,127.0.0.1,::1'}
assert m.selected_route(env,config)=='http://127.0.0.1:7890'
for patch in [{'HTTPS_PROXY':'','ALL_PROXY':''},{'ALL_PROXY':'http://127.0.0.1:7891'},{'HTTPS_PROXY':'http://remote.example:7890','ALL_PROXY':'http://remote.example:7890'},{'NO_PROXY':'*'},{'ANTHROPIC_BASE_URL':'https://other.invalid'},{'ANTHROPIC_API_KEY':'secret'},{'CLAUDE_CONFIG_DIR':config+'-other'},{'NODE_TLS_REJECT_UNAUTHORIZED':'0'}]:
 try:m.selected_route(dict(env,**patch),config)
 except m.UsageError:pass
 else:raise AssertionError(patch)
credentials={'claudeAiOauth':{'accessToken':'synthetic-token','expiresAt':20000,'scopes':['user:profile']}}
assert m.selected_token(credentials,1000)=='synthetic-token'
for patch in [{'expiresAt':1000},{'scopes':[]},{'accessToken':'bad\nheader'}]:
 try:m.selected_token({'claudeAiOauth':dict(credentials['claudeAiOauth'],**patch)},1000)
 except m.UsageError:pass
 else:raise AssertionError(patch)
os.environ['NO_PROXY']='*';request=urllib.request.Request(m.URL)
m.FixedProxy('http://127.0.0.1:7890').proxy_open(request,'http://127.0.0.1:7890','https')
assert request.host=='127.0.0.1:7890' and request._tunnel_host=='api.anthropic.com'
try:m.NoRedirect().redirect_request(None,None,302,'',{},'https://other.invalid')
except m.UsageError:pass
else:raise AssertionError('redirect must fail')
print('15 strict quota helper cases passed')
`;
  const result = spawnSync('python', ['-I', '-B', '-c', script, path.join(__dirname, '../bridge/native/claude_usage.py')], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
  assert.equal(result.status, 0, result.stderr); assert.match(result.stdout, /strict quota helper cases passed/);
});
