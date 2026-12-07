'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');

function fixture(filename, names) {
  const file = path.join(__dirname, filename), output = { exports: {} }, localRequire = createRequire(file);
  new Function('require', 'module', '__dirname', fs.readFileSync(file, 'utf8') + '\nmodule.exports = {' + names.join(',') + '};')(
    name => name === 'node:test' ? () => {} : localRequire(name), output, __dirname);
  return output.exports;
}
const { profile } = fixture('multiwindow-client.test.cjs', ['profile']);
const { productionWorkspaceHarness, memoryStorage, response, flush, deferred, harness, bootstrap, codexProfile } = fixture('bridge-client.test.cjs',
  ['productionWorkspaceHarness', 'memoryStorage', 'response', 'flush', 'deferred', 'harness', 'bootstrap', 'codexProfile']);
const source = () => ({ ...profile(0, 'pal-cli-lab'), label: 'Claude Pal', projectName: '测试项目', projectPath: 'C:\\Users\\Synthetic\\Desktop\\Transfer' });
const target = () => ({ ...codexProfile('22222222-2222-4222-8222-222222222222'), conversationId: '22222222-2222-4222-8222-222222222222', label: 'Codex', projectName: '测试项目', projectPath: source().projectPath });
const options = () => ({ instanceId: 'P', source: { profileId: source().id, conversationId: source().conversationId, label: 'Claude Pal', kind: 'claude', projectName: '测试项目',
  projectPath: source().projectPath, canClose: true, effortLevel: 'max' }, defaults: { effort: 'inherit', keepSource: false }, effortLevels: ['low', 'medium', 'high', 'xhigh', 'max', 'auto'],
  targets: [{ id: 'pal-cli-lab', kind: 'claude', label: 'Claude Pal', available: false, reason: '同一个账号，额度相同。' },
    { id: 'codex', kind: 'codex', label: 'Codex', available: true, quota: { windows: [{ label: '本周', remainingPercent: 70 }] } },
    { id: 'claude-spare', kind: 'claude', label: '旧备用号', available: true, quota: null }], active: null });
function record(requestId, state = 'running', extra = {}) {
  return { requestId, state, updatedAt: 3, source: { ...options().source, closed: state !== 'running' }, target: { id: 'codex', kind: 'codex', label: 'Codex',
    ...(state === 'completed' ? { profileId: target().id, conversationId: target().conversationId } : {}) }, steps: [{ id: 'summary', label: '写交接摘要', state: 'done' },
    { id: 'send', label: '发送接力消息', state: state === 'running' ? 'running' : state === 'completed' ? 'done' : state }], effort: { note: null }, summary: { path: 'C:\\Attachments\\transfer\\summary.md' },
    message: '【AImix 转交】请阅读摘要。', canRetry: false, ...extra };
}
async function ui(t, config = {}) {
  const inputSource = config.source || source();
  const list = [inputSource, ...(config.withTarget ? [target()] : [])], records = new Map(), storage = config.storage || memoryStorage();
  const env = await productionWorkspaceHarness({ claudeProfiles: list, storage, codexAvailable: true, catalogAvailable: true, catalogEntries: config.withTarget ? [{ id: target().threadId, title: '转交的 Codex', status: 'idle', protected: false }] : [],
    extraRoutes(url, request) {
      const special = config.route?.(url, request, records); if (special) return special;
      if (url === '/api/bootstrap') return response({ ...bootstrap('P'), productionWorkspace: { enabled: true }, profiles: list,
        transfer: { available: true, latest: config.latest || null } });
      if (url.endsWith('/transfer-options')) return response(config.options || options());
      if (url.endsWith('/transfer-preview')) return response({ instanceId: 'P', profileId: source().id, conversationId: source().conversationId, markdown: '# 测试摘要\n<script>仅文字</script>', bytes: 80 });
      if (url === '/api/transfers') {
        const input = JSON.parse(request.body); records.set(input.requestId, record(input.requestId));
        if (config.lostPost) return Promise.reject(new Error('synthetic connection loss'));
        return response({ instanceId: 'P', transfer: records.get(input.requestId) }, 202);
      }
      if (/^\/api\/transfers\/[^/]+$/.test(url)) {
        const id = url.split('/').at(-1); return response({ instanceId: 'P', transfer: records.get(id) || config.savedRecord?.(id) || record(id) });
      }
    } });
  t.after(() => env.emit('pagehide'));
  if (inputSource.provider === 'claude') env.items('pal-cli-lab')[0].emit('click');
  else env.buttons()[0].emit('click');
  await flush(); env.streams.at(-1)?.onopen();
  return { ...env, list, records };
}
const posts = env => env.calls.filter(call => call.options.method === 'POST' && call.url === '/api/transfers');
const open = async env => { env.ids['transfer-open'].emit('click'); await flush(); };

test('transfer dialog is read-only until confirmation and displays unavailable targets, cached quota, defaults and literal summary', async t => {
  const env = await ui(t); await open(env);
  assert.equal(env.ids['transfer-open'].hidden, false); assert.equal(env.ids['transfer-dialog'].open, true);
  // A target that can take the task now is listed before one that cannot.
  const choices = env.ids['transfer-targets'].children;
  assert.equal(choices[1].disabled, true); assert.match(choices[1].textContent, /同一个账号/);
  assert.match(choices[0].textContent, /70%.*最近读取/); assert.equal(choices.length, 2, 'retired targets are discarded even from an older server');
  assert.equal(env.ids['transfer-workspace-row'].hidden, true, 'a target with only its source project has nothing to choose');
  assert.equal(env.ids['transfer-detected'].hidden, true);
  assert.equal(env.ids['transfer-effort'].value, 'inherit'); assert.equal(env.ids['transfer-keep'].checked, false); assert.equal(env.ids['transfer-trust'].checked, false);
  env.ids['transfer-preview'].emit('click'); await flush();
  assert.match(env.ids['transfer-preview-text'].textContent, /<script>仅文字<\/script>/);
  assert.equal(env.ids['transfer-preview-text'].hidden, false);
  assert.equal(env.calls.some(call => call.options.method === 'POST'), false);
  env.ids['transfer-close'].emit('click'); assert.equal(env.ids['transfer-dialog'].open, false);
});

test('source waiting requires an explicit keep choice and Codex hides Claude-only settings', async t => {
  const data = options(); data.source.closeBlocked = '原窗口正在等你处理。';
  const env = await ui(t, { options: data }); await open(env);
  assert.equal(env.ids['transfer-submit'].disabled, true); assert.match(env.ids['transfer-source-note'].textContent, /正在等你/);
  env.ids['transfer-keep'].checked = true; env.ids['transfer-keep'].emit('change'); assert.equal(env.ids['transfer-submit'].disabled, false);
  assert.equal(env.ids['transfer-effort-row'].hidden, true); assert.equal(env.ids['transfer-trust-row'].hidden, true);
  assert.equal(posts(env).length, 0);
});

test('one explicit confirmation submits one request with exact source identity and preserves the composer draft', async t => {
  const env = await ui(t); env.ids.prompt.value = '本地未发送草稿'; env.ids.prompt.emit('input'); await open(env);
  env.ids['transfer-note'].value = '先核对，再继续';
  env.ids['transfer-form'].emit('submit'); env.ids['transfer-form'].emit('submit'); await flush();
  assert.equal(posts(env).length, 1);
  const input = JSON.parse(posts(env)[0].options.body);
  assert.deepEqual({ ...input, requestId: 'id' }, { requestId: 'id', sourceProfileId: source().id, sourceConversationId: source().conversationId,
    target: 'codex', effort: 'inherit', keepSource: false, trustSelectedProject: false, note: '先核对，再继续' });
  assert.equal(env.ids.prompt.value, '本地未发送草稿'); assert.equal(env.ids['transfer-form'].hidden, true);
  assert.match(env.ids['transfer-status'].textContent, /正在转交/);
});

test('a lost submission response is reconciled by GET only and survives closing the dialog and page reload', async t => {
  const storage = memoryStorage(), env = await ui(t, { storage, lostPost: true }); await open(env);
  env.ids['transfer-form'].emit('submit'); await flush(); await flush();
  assert.equal(posts(env).length, 1); assert.ok(env.calls.some(call => /^\/api\/transfers\//.test(call.url) && call.options.method === 'GET'));
  const id = JSON.parse(posts(env)[0].options.body).requestId;
  assert.equal(JSON.parse(storage.getItem('aimix.transfer.pending.v1')).requestId, id);
  env.ids['transfer-close'].emit('click'); env.ids['transfer-progress-open'].emit('click'); await flush();
  assert.equal(posts(env).length, 1); assert.equal(env.ids['transfer-dialog'].open, true);
  const next = await ui(t, { storage }); await flush();
  assert.equal(posts(next).length, 0); assert.ok(next.calls.some(call => call.url === '/api/transfers/' + id));
});

test('completed transfer opens exactly its returned conversation and shows its origin in the sidebar', async t => {
  const next = { ...target(), transfer: { requestId: 'transfer-done', from: 'Claude Pal', at: 3 } };
  const env = await ui(t, { withTarget: true }); env.list[1] = next; await open(env);
  env.ids['transfer-form'].emit('submit'); await flush();
  const id = JSON.parse(posts(env)[0].options.body).requestId; env.records.set(id, record(id, 'completed'));
  env.ids['transfer-refresh'].emit('click'); await flush(); await flush();
  assert.equal(env.ids.conversation.dataset.profile, next.id); assert.equal(env.ids['transfer-dialog'].open, false);
  assert.match(env.items('codex')[0].textContent, /转交.*来自 Claude Pal/);
  assert.equal(storageValue(env.storage), null); assert.equal(posts(env).length, 1);
});
function storageValue(storage) { return storage.getItem('aimix.transfer.pending.v1'); }

test('a completed transfer cannot open another Claude account with the same conversation identity', async t => {
  const env = await ui(t, { withTarget: true });
  const other = { ...profile(0, 'claude-xx'), label: 'XX 专线' };
  env.list.push(other);
  await open(env);
  env.ids['transfer-form'].emit('submit'); await flush();
  const id = JSON.parse(posts(env)[0].options.body).requestId;
  env.records.set(id, record(id, 'completed', { target: {
    id: 'claude-line02', label: '专线 02', profileId: other.id, conversationId: other.conversationId
  } }));
  env.ids['transfer-refresh'].emit('click'); await flush();
  env.ids['transfer-target-open'].emit('click'); await flush();
  assert.equal(env.ids.conversation.dataset.profile, source().id);
  assert.equal(env.ids['transfer-dialog'].open, true);
  assert.equal(posts(env).length, 1);
});

test('unknown send results never offer retry and keep the relay text available for manual inspection', async t => {
  const env = await ui(t); await open(env); env.ids['transfer-form'].emit('submit'); await flush();
  const id = JSON.parse(posts(env)[0].options.body).requestId;
  env.records.set(id, record(id, 'unknown', { target: { ...record(id).target, profileId: target().id, conversationId: target().conversationId },
    error: { uncertain: true, message: '消息可能已经发出，请到目标核对。' }, canRetry: false }));
  env.ids['transfer-refresh'].emit('click'); await flush();
  assert.equal(env.ids['transfer-retry'].hidden, true); assert.equal(env.ids['transfer-target-open'].hidden, false);
  assert.equal(env.ids['transfer-copy'].hidden, false); assert.match(env.ids['transfer-result-note'].textContent, /消息可能已经发出/);
  env.ids['transfer-retry'].emit('click'); await flush(); assert.equal(posts(env).length, 1);
  assert.equal(env.calls.some(call => call.url.endsWith('/retry-options')), false);
});

test('safe retry uses only the durable operation id and a fresh confirmation, with no old source identity or close flag', async t => {
  const env = await ui(t, { route(url) {
    if (url.endsWith('/retry-options')) return response({ ...options(), retryOf: url.split('/')[3], source: { ...options().source, canClose: false }, note: '保留的说明' });
  } });
  await open(env); env.ids['transfer-form'].emit('submit'); await flush(); const id = JSON.parse(posts(env)[0].options.body).requestId;
  env.records.set(id, record(id, 'failed', { canRetry: true })); env.ids['transfer-refresh'].emit('click'); await flush();
  env.ids['transfer-retry'].emit('click'); await flush();
  assert.equal(env.ids['transfer-note'].value, '保留的说明'); assert.equal(env.ids['transfer-keep-row'].hidden, true); assert.equal(posts(env).length, 1);
  env.ids['transfer-form'].emit('submit'); await flush();
  const retry = JSON.parse(posts(env)[1].options.body); assert.equal(retry.retryOf, id); assert.notEqual(retry.requestId, id);
  for (const key of ['sourceProfileId', 'sourceConversationId', 'keepSource']) assert.equal(Object.hasOwn(retry, key), false);
});

test('late options and previews cannot reopen a dismissed form', async t => {
  const gate = deferred(), env = await ui(t, { route: url => url.endsWith('/transfer-options') ? gate.promise : null });
  env.ids['transfer-open'].emit('click'); env.ids['transfer-close'].emit('click'); gate.resolve(response(options())); await flush();
  assert.equal(env.ids['transfer-dialog'].open, false); assert.equal(env.ids['transfer-form'].hidden, true); assert.equal(posts(env).length, 0);
});

test('transfer client rejects changed source identities and mismatched POST receipts without retries', async () => {
  let wrong = false; const env = harness((url, request) => {
    if (url === '/api/bootstrap') return response({ ...bootstrap('P'), profiles: [source()] });
    if (url.endsWith('/transfer-options')) return response({ ...options(), source: { ...options().source, conversationId: target().conversationId } });
    if (url === '/api/transfers') return response({ instanceId: wrong ? 'Q' : 'P', transfer: record('different-request') }, 202);
  });
  const client = new env.Client(); await client.bootstrap();
  await assert.rejects(client.transferOptions(source().id), { code: 'CONVERSATION_CHANGED' });
  const input = { requestId: 'transfer-request', sourceProfileId: source().id, sourceConversationId: source().conversationId, target: 'codex' };
  await assert.rejects(client.startTransfer(input), error => error.uncertain === true);
  wrong = true; await assert.rejects(client.startTransfer({ ...input, requestId: 'another-request' }), error => error.uncertain === true);
  assert.equal(env.calls.filter(call => call.options.method === 'POST').length, 2);
});

test('a delayed target bootstrap cannot take selection back after the user moves to another conversation', async t => {
  let held = null;
  const env = await ui(t, { withTarget: true, route: url => url === '/api/bootstrap' && held ? held.promise : null });
  const third = { ...profile(1, 'pal-cli-lab'), label: '另一个任务', conversationId: '33333333-3333-4333-8333-333333333333', projectName: '另一项目' };
  env.list.push(third); await env.tick(15000); await open(env);
  env.ids['transfer-form'].emit('submit'); await flush(); const id = JSON.parse(posts(env)[0].options.body).requestId;
  env.records.set(id, record(id, 'completed')); held = deferred();
  env.ids['transfer-refresh'].emit('click'); await flush();
  env.items('pal-cli-lab').find(node => node.dataset.profile === third.id).emit('click'); await flush();
  assert.equal(env.ids.conversation.dataset.profile, third.id);
  const gate = held; held = null; gate.resolve(response({ ...bootstrap('P'), productionWorkspace: { enabled: true }, profiles: env.list, transfer: { available: true, latest: null } }));
  await flush(); await flush();
  assert.equal(env.ids.conversation.dataset.profile, third.id); assert.equal(posts(env).length, 1);
});

test('a newer transfer from another phone replaces a terminal progress record without navigating or posting', async t => {
  const config = { latest: { requestId: 'old-transfer', state: 'failed', updatedAt: 3 }, savedRecord: id => record(id, id === 'old-transfer' ? 'failed' : 'running') };
  const env = await ui(t, config); await flush();
  config.latest = { requestId: 'new-transfer', state: 'running', updatedAt: 4 };
  await env.tick(15000); await flush();
  assert.ok(env.calls.some(call => call.url === '/api/transfers/new-transfer'));
  assert.equal(env.ids.conversation.dataset.profile, source().id); assert.equal(posts(env).length, 0);
  assert.equal(env.ids['transfer-progress-open'].textContent, '转交中…');
});

test('effort outcomes are explained in Chinese instead of showing backend enum names', async t => {
  const env = await ui(t, { latest: { requestId: 'effort-transfer', state: 'completed', updatedAt: 3 }, savedRecord: id => record(id, 'completed',
    { effort: { note: 'EFFORT_NOT_SUPPORTED' } }) });
  env.ids['transfer-progress-open'].emit('click'); await flush();
  assert.match(env.ids['transfer-result-note'].textContent, /不支持.*保留目标原强度/);
  assert.doesNotMatch(env.ids['transfer-result-note'].textContent, /EFFORT_/);
});

test('a blocked source cannot confirm and can open its older unresolved record even when it is not the latest transfer', async t => {
  const env = await ui(t, { options: { ...options(), blockedRequestId: 'prior-unresolved', blockedReason: '上次发送尚未核对。' },
    savedRecord: id => record(id, 'unknown') });
  await open(env);
  assert.equal(env.ids['transfer-submit'].disabled, true); assert.equal(env.ids['transfer-blocked-open'].hidden, false);
  assert.match(env.ids['transfer-status'].textContent, /上次发送尚未核对/);
  env.ids['transfer-form'].emit('submit'); assert.equal(posts(env).length, 0);
  env.ids['transfer-blocked-open'].emit('click'); await flush();
  assert.ok(env.calls.some(call => call.url === '/api/transfers/prior-unresolved'));
  assert.equal(env.ids['transfer-form'].hidden, true); assert.equal(env.ids['transfer-retry'].hidden, true);
  assert.equal(posts(env).length, 0);
});

test('an unknown transfer offers one explicit acknowledgement that posts only to its own record and never re-sends', async t => {
  const acknowledged = [];
  const env = await ui(t, { options: { ...options(), blockedRequestId: 'prior-unresolved', blockedReason: '上次发送尚未核对。' },
    savedRecord: id => record(id, 'unknown', { canAcknowledge: true, error: { uncertain: true, message: '消息可能已经发出，请到目标核对。' } }),
    route(url, request, records) {
      if (!url.endsWith('/acknowledge')) return null;
      acknowledged.push({ url, method: request.method, body: request.body });
      const next = record('prior-unresolved', 'unknown', { updatedAt: 4, acknowledgedAt: 4, canAcknowledge: false,
        error: { uncertain: true, message: '消息可能已经发出。你已经核对并解除了这次转交的未决状态，没有重新发送任何内容。' } });
      records.set('prior-unresolved', next); return response({ instanceId: 'P', transfer: next });
    } });
  await open(env); env.ids['transfer-blocked-open'].emit('click'); await flush();
  assert.equal(env.ids['transfer-acknowledge'].hidden, false); assert.equal(env.ids['transfer-acknowledge'].disabled, false);
  assert.equal(env.ids['transfer-retry'].hidden, true); assert.match(env.ids['transfer-steps'].children[1].textContent, /待核对/);
  env.ids['transfer-acknowledge'].emit('click'); env.ids['transfer-acknowledge'].emit('click'); await flush();
  assert.equal(acknowledged.length, 1, 'a second tap while the first is in flight sends nothing');
  assert.deepEqual(acknowledged[0], { url: '/api/transfers/prior-unresolved/acknowledge', method: 'POST', body: '{}' });
  assert.equal(posts(env).length, 0, 'acknowledging never starts or repeats a transfer');
  assert.equal(env.ids['transfer-acknowledge'].hidden, true); assert.match(env.ids['transfer-status'].textContent, /你已核对并解除这次转交；没有重新发送任何内容/);
  assert.match(env.ids['transfer-steps'].children[1].textContent, /你已核对/); assert.match(env.ids['transfer-result-note'].textContent, /已经核对并解除/);
  env.ids['transfer-acknowledge'].emit('click'); await flush(); assert.equal(acknowledged.length, 1);
});

test('a conclusively failed transfer offers no acknowledgement, and a refused one keeps its reason on screen', async t => {
  const failed = await ui(t, { latest: { requestId: 'failed-transfer', state: 'failed', updatedAt: 3 }, savedRecord: id => record(id, 'failed', { canAcknowledge: false }) });
  failed.ids['transfer-progress-open'].emit('click'); await flush();
  assert.equal(failed.ids['transfer-acknowledge'].hidden, true);
  failed.ids['transfer-acknowledge'].emit('click'); await flush();
  assert.equal(failed.calls.some(call => call.url.endsWith('/acknowledge')), false);
  const refused = await ui(t, { latest: { requestId: 'unknown-transfer', state: 'unknown', updatedAt: 3 }, savedRecord: id => record(id, 'unknown', { canAcknowledge: true }),
    route: url => url.endsWith('/acknowledge') ? response({ instanceId: 'P', error: { code: 'TRANSFER_STORAGE_UNAVAILABLE', message: '核对结果没有保存成功，没有解除。' } }, 503) : null });
  refused.ids['transfer-progress-open'].emit('click'); await flush();
  refused.ids['transfer-acknowledge'].emit('click'); await flush();
  assert.match(refused.ids['transfer-status'].textContent, /没有保存成功，没有解除/);
  assert.equal(refused.ids['transfer-acknowledge'].hidden, false); assert.equal(refused.ids['transfer-acknowledge'].disabled, false);
  assert.equal(posts(refused).length, 0);
});

test('a same-instance 404 remains unresolved, while a new confirmed bridge can release an unregistered old request', async t => {
  for (const startInstanceId of ['P', 'old-instance']) {
    const storage = memoryStorage(); storage.setItem('aimix.transfer.pending.v1', JSON.stringify({ requestId: 'pending-missing', sourceProfileId: source().id, startInstanceId }));
    const env = await ui(t, { storage, route: url => url === '/api/transfers/pending-missing' ?
      response({ instanceId: 'P', error: { code: 'TRANSFER_NOT_FOUND', message: '未找到转交' } }, 404) : null });
    await flush(); env.ids['transfer-progress-open'].emit('click'); await flush();
    assert.equal(posts(env).length, 0);
    if (startInstanceId === 'P') {
      assert.equal(env.ids['transfer-open'].disabled, true); assert.match(env.ids['transfer-status'].textContent, /仍未确认/);
      assert.ok(storage.getItem('aimix.transfer.pending.v1'));
    } else {
      assert.equal(env.ids['transfer-open'].disabled, false); assert.match(env.ids['transfer-result-note'].textContent, /服务已重新启动.*没有自动重发/);
      assert.equal(storage.getItem('aimix.transfer.pending.v1'), null);
    }
  }
});

test('Codex transfers to Pal with explicit Claude effort and Trust choices while retaining the Codex source', async t => {
  const codex = target(), data = { ...options(), source: { profileId: codex.id, conversationId: codex.conversationId, label: 'Codex', kind: 'codex', projectName: '测试项目',
    projectPath: codex.projectPath, canClose: false, effortLevel: null }, defaults: { effort: 'none', keepSource: false },
    targets: [{ id: 'pal-cli-lab', kind: 'claude', label: 'Pal', available: true, quota: null }, { id: 'codex', kind: 'codex', label: 'Codex', available: false, reason: '同一个账号' }] };
  const env = await ui(t, { source: codex, options: data, route(url, request, records) {
    if (url !== '/api/transfers') return null;
    const input = JSON.parse(request.body), next = record(input.requestId, 'running', { source: data.source, target: { id: 'pal-cli-lab', kind: 'claude', label: 'Pal' } });
    records.set(input.requestId, next); return response({ instanceId: 'P', transfer: next }, 202);
  } });
  await open(env);
  assert.equal(env.ids['transfer-effort-row'].hidden, false); assert.equal(env.ids['transfer-trust-row'].hidden, false);
  assert.equal(env.ids['transfer-effort'].value, 'none'); assert.equal(env.ids['transfer-trust'].checked, false);
  assert.equal(env.ids['transfer-keep-row'].hidden, true); assert.match(env.ids['transfer-source-note'].textContent, /Codex 原对话会保留/);
  assert.match(env.ids['transfer-targets'].children[0].textContent, /额度未知/);
  env.ids['transfer-effort'].value = 'max'; env.ids['transfer-trust'].checked = true;
  env.ids['transfer-form'].emit('submit'); await flush();
  const input = JSON.parse(posts(env)[0].options.body);
  assert.equal(input.target, 'pal-cli-lab'); assert.equal(input.sourceProfileId, codex.id); assert.equal(input.sourceConversationId, codex.conversationId);
  assert.equal(input.effort, 'max'); assert.equal(input.trustSelectedProject, true); assert.equal(posts(env).length, 1);
});

test('a source in its own default folder offers each target at a place it can open, and only a named place is posted', async t => {
  const home = 'C:\\Users\\Synthetic\\AppData\\Local\\ClaudeStrictLocal\\account-main\\projects', project = 'C:\\Users\\Synthetic\\Desktop\\RealProject';
  const data = options();
  Object.assign(data.source, { projectName: 'projects', projectPath: home, detected: { path: project, name: 'RealProject' } });
  data.targets = [{ id: 'pal-cli-lab', kind: 'claude', label: 'Claude Pal', available: false, reasonCode: 'TRANSFER_SAME_ACCOUNT', reason: '和来源是同一个账号，额度是同一份。' },
    { id: 'claude-xx', kind: 'claude', label: 'XX 专线', available: true, quota: null, workspace: 'default', workspaces: [
      { id: 'source', label: '原项目 · projects', path: home, available: false, reasonCode: 'TRANSFER_PROJECT_FIXED', reason: 'XX 专线的原快捷方式只支持它的默认项目。' },
      { id: 'default', label: '它自己的默认文件夹 · xx-home', path: 'C:\\XX\\xx-home', available: true }] },
    { id: 'codex', kind: 'codex', label: 'Codex', available: true, quota: null, workspace: 'detected', workspaces: [
      { id: 'source', label: '原项目 · projects', path: home, available: false, reasonCode: 'TRANSFER_CODEX_PROJECT_UNKNOWN', reason: 'Codex 的项目列表里没有这个项目。' },
      { id: 'detected', label: '对话里用到的项目 · RealProject', path: project, available: true },
      { id: 'default', label: '不挂项目的新对话', path: null, available: true }] }];
  const env = await ui(t, { options: data }); await open(env);
  const choices = env.ids['transfer-targets'].children;
  assert.deepEqual(choices.map(button => button.dataset.transferTarget), ['claude-xx', 'codex', 'pal-cli-lab']);
  assert.match(choices[0].textContent, /接手位置：它自己的默认文件夹 · xx-home/); assert.match(choices[1].textContent, /接手位置：对话里用到的项目 · RealProject/);
  assert.equal(env.ids['transfer-detected'].hidden, false); assert.match(env.ids['transfer-detected'].textContent, /RealProject.*推断/);
  // The first available target starts at its recommended place; refused places stay visible but cannot be chosen.
  assert.equal(env.ids['transfer-workspace-row'].hidden, false); assert.equal(env.ids['transfer-workspace'].value, 'default');
  const xxPlaces = env.ids['transfer-workspace'].children;
  assert.deepEqual(xxPlaces.map(item => [item.value, item.disabled]), [['source', true], ['default', false]]);
  assert.match(xxPlaces[0].textContent, /不可用：XX 专线的原快捷方式只支持它的默认项目/);
  assert.match(env.ids['transfer-workspace-note'].textContent, /位置：C:\\XX\\xx-home.*默认文件夹.*完整路径/);
  choices[1].emit('click');
  assert.equal(env.ids['transfer-workspace'].value, 'detected'); assert.equal(env.ids['transfer-workspace'].children.length, 3);
  assert.match(env.ids['transfer-workspace-note'].textContent, /RealProject.*直接在这个项目里打开/);
  env.ids['transfer-workspace'].value = 'source'; env.ids['transfer-workspace'].emit('change');
  assert.equal(env.ids['transfer-submit'].disabled, true, 'a refused place cannot be submitted');
  env.ids['transfer-workspace'].value = 'default'; env.ids['transfer-workspace'].emit('change');
  assert.match(env.ids['transfer-workspace-note'].textContent, /不挂项目的对话/); assert.equal(env.ids['transfer-submit'].disabled, false);
  env.ids['transfer-form'].emit('submit'); await flush();
  const input = JSON.parse(posts(env)[0].options.body);
  assert.equal(input.target, 'codex'); assert.equal(input.workspace, 'default'); assert.equal(Object.hasOwn(input, 'path'), false);
  assert.equal(posts(env).length, 1);
});

test('legacy transfer records cannot reopen or retry a retired target even if a cached server advertises canRetry', async t => {
  const env = await ui(t, { latest: { requestId: 'retired-transfer', state: 'failed', updatedAt: 3 }, savedRecord: id => record(id, 'failed', {
    target: { id: 'claude-spare', kind: 'claude', label: '旧备用号', profileId: 'claude-spare--' + 'a'.repeat(24), conversationId: source().conversationId }, canRetry: true }) });
  env.ids['transfer-progress-open'].emit('click'); await flush();
  assert.equal(env.ids['transfer-target-open'].hidden, true); assert.equal(env.ids['transfer-retry'].hidden, true);
  env.ids['transfer-target-open'].emit('click'); env.ids['transfer-retry'].emit('click'); await flush();
  assert.equal(posts(env).length, 0); assert.equal(env.calls.some(call => call.url.includes('claude-spare') || call.url.endsWith('/retry-options')), false);
});
