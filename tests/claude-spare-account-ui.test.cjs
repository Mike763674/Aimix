'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const memory = require('../src/session-memory.js');

function fixture(filename, names) {
  const file = path.join(__dirname, filename), output = { exports: {} }, localRequire = createRequire(file);
  new Function('require', 'module', '__dirname', fs.readFileSync(file, 'utf8') + '\nmodule.exports = {' + names.join(',') + '};')(
    name => name === 'node:test' ? () => {} : localRequire(name), output, __dirname);
  return output.exports;
}
const { profile, harness: clientHarness } = fixture('multiwindow-client.test.cjs', ['profile', 'harness']);
const { productionWorkspaceHarness, memoryStorage, deferred, response, flush, desktopClientProfile, codexProfile } = fixture('bridge-client.test.cjs', ['productionWorkspaceHarness', 'memoryStorage', 'deferred', 'response', 'flush', 'desktopClientProfile', 'codexProfile']);
const retired = () => ({ ...profile(0, 'claude-spare'), label: '已退役备用号项目' });
const fresh = () => ({ ...profile(0, 'pal-cli-lab'), label: 'Claude Pal', projectName: '新环境项目', projectPath: 'C:\\Synthetic\\NewProject' });

test('production Pal retirement rejects old profiles, selectors and transfer targets while keeping both dedicated accounts', async t => {
  const old = fresh(), xx = { ...profile(0, 'claude-xx'), label: 'XX 专线', projectName: 'XX 项目' };
  const line02 = { ...profile(0, 'claude-line02'), label: '专线 02', projectName: '专线 02 项目' };
  const codex = codexProfile('77777777-7777-4777-8777-777777777777');
  const boot = { mode: 'lab', instanceId: 'P', csrfToken: 'fixture', productionWorkspace: { enabled: true, retiredClaudeAccounts: ['pal-cli-lab'] },
    profiles: [old, xx, line02, codex], openai: { configured: true }, transfer: { available: true } };
  const apps = [ { id: 'pal-cli-lab', label: 'Pal', state: 'running', canStart: true, canClose: true },
    { id: 'claude-xx', label: 'XX 专线', state: 'running', canStart: true, canClose: true },
    { id: 'claude-line02', label: '专线 02', state: 'running', canStart: true, canClose: true },
    { id: 'codex-desktop', label: 'Codex', state: 'running', canStart: false, canClose: true } ];
  const storage = memoryStorage(), cached = memory.createMemory({ origin: 'http://127.0.0.1', storage });
  cached.write({ profileId: old.id, conversationId: old.conversationId }, { draft: 'Pal旧草稿' }); cached.select({ profileId: old.id, conversationId: old.conversationId });
  cached.flush(); cached.destroy();
  storage.setItem('aimix:shell-hint', JSON.stringify({ version: 1, production: true, tool: 'Pal', title: 'Pal旧项目' }));
  const gate = deferred();
  const env = await productionWorkspaceHarness({ storage, claudeProfiles: [old, xx, line02], appEntries: apps,
    notificationHash: '#notify=pal-cli-lab&source=' + old.id, extraRoutes(url) {
      if (url === '/api/bootstrap') return gate.promise;
      if (url.endsWith('/transfer-options')) return response({ instanceId: 'P', source: { profileId: xx.id, conversationId: xx.conversationId },
        targets: [{ id: 'pal-cli-lab' }, { id: 'claude-xx' }, { id: 'claude-line02' }, { id: 'codex' }] });
    } });
  t.after(() => env.emit('pagehide'));
  assert.doesNotMatch(env.ids['session-title'].textContent, /Pal旧项目/);
  gate.resolve(response(boot)); await flush();
  assert.deepEqual(env.groups().map(group => group.dataset.account), ['codex', 'claude-xx', 'claude-line02']);
  assert.equal(env.ids['app-lifecycle-list'].textContent.includes('Pal'), false);
  assert.equal(env.ids.conversation.dataset.profile, codex.id);
  env.items('claude-xx')[0].emit('click'); await flush();
  assert.equal(env.ids.prompt.value, '');
  env.ids['quota-overview-open'].emit('click'); await flush();
  assert.match(env.ids['quota-overview-list'].textContent, /XX 专线/);
  assert.match(env.ids['quota-overview-list'].textContent, /专线 02/);
  assert.doesNotMatch(env.ids['quota-overview-list'].textContent, /Pal/);

  const client = new env.Client(); await client.bootstrap();
  assert.deepEqual(Array.from(await client.applications().then(result => result.applications), entry => entry.id), ['claude-xx', 'claude-line02', 'codex-desktop']);
  assert.deepEqual(Array.from(await client.transferOptions(xx.id).then(result => result.targets), entry => entry.id), ['claude-xx', 'claude-line02', 'codex']);
  for (const id of ['pal-cli-lab', old.id]) {
    assert.throws(() => client.profilePath(id, 'messages'), { code: 'RETIRED_PROFILE' });
    assert.equal(client.updateProfile(id, old), false);
    await assert.rejects(client.request('/api/profiles/' + id + '/usage'), { code: 'RETIRED_PROFILE' });
  }
  await assert.rejects(client.applicationStartOptions('pal-cli-lab'), { code: 'RETIRED_PROFILE' });
  await assert.rejects(client.request('/api/apps/pal-cli-lab/start', { method: 'POST', body: {} }), { code: 'RETIRED_PROFILE' });
  await assert.rejects(client.startTransfer({ requestId:'fixture-transfer', sourceProfileId:xx.id, sourceConversationId:xx.conversationId, target:'pal-cli-lab' }), { code: 'RETIRED_PROFILE' });
  await assert.rejects(client.request('/api/transfers', { method: 'POST', body: { sourceProfileId:old.id, target:'claude-xx' } }), { code: 'RETIRED_PROFILE' });
  assert.equal(env.calls.some(call => call.url.includes('pal-cli-lab') || call.options.method === 'POST'), false);
});

test('bootstrap discards retired Claude identities and refuses their reads, writes and late state before transport', async () => {
  const old = retired(), next = fresh();
  const env = clientHarness([old, { ...old, id: 'claude-moss', accountProfileId: undefined, windowId: undefined, window: undefined }, desktopClientProfile(), next]);
  await env.client.bootstrap();
  assert.deepEqual(Array.from(env.client.profiles, value => value.id), [next.id]);
  assert.equal(env.api.claudeAccountProfileId(old), null);
  assert.equal(env.api.isClaudeConsoleProfile(old), false);
  assert.equal(env.api.claudeAccountProfileId(next), 'pal-cli-lab');
  assert.equal(env.client.profilePath(next.id, 'messages'), '/api/profiles/' + next.id + '/messages');
  const count = env.calls.length;
  for (const id of ['claude-moss', 'claude-spare', old.id, 'claude-desktop', desktopClientProfile().id]) {
    for (const action of ['events', 'stream', 'messages', 'stop', 'transfer-options', 'transfer-preview']) assert.throws(() => env.client.profilePath(id, action), { code: 'RETIRED_PROFILE' });
    await assert.rejects(env.client.request('/api/profiles/' + id + '/messages', { method: 'POST', body: { text: 'must never be transported' } }), { code: 'RETIRED_PROFILE' });
    assert.equal(env.client.updateProfile(id, old), false);
  }
  await assert.rejects(env.client.request('/api/apps/claude-moss/start', { method: 'POST', body: {} }), { code: 'RETIRED_PROFILE' });
  assert.equal(env.calls.length, count);
  assert.deepEqual(Array.from(env.client.profiles, value => value.id), [next.id]);
});

test('same conversation UUID and window suffix cannot carry retired selection or drafts into Pal', async t => {
  const old = retired(), next = fresh(), storage = memoryStorage();
  const saved = memory.createMemory({ origin: 'http://127.0.0.1', storage });
  saved.write({ profileId: old.id, conversationId: old.conversationId }, { draft: '旧账号未发送草稿', reading: { rowKey: 'message:1', seq: 1, offset: -20, followLatest: false } });
  saved.select({ profileId: old.id, conversationId: old.conversationId }); saved.flush(); saved.destroy();
  const env = await productionWorkspaceHarness({ storage, claudeProfiles: [old, next], extraRoutes(url) {
    if (url.startsWith('/api/profiles/' + next.id + '/events?')) return response({ ...next, instanceId: 'P', events: [{ seq: 1, sourceId: next.id, conversationId: next.conversationId, role: 'assistant', text: '仅Pal的合成回答' }], cursor: 1 });
  } }); t.after(() => env.emit('pagehide'));
  assert.equal(env.groups().some(group => group.dataset.account === 'claude-moss'), false);
  assert.equal(env.items('pal-cli-lab').length, 1);
  assert.notEqual(env.ids.conversation.dataset.profile, old.id);
  env.items('pal-cli-lab')[0].emit('click'); await flush(); env.streams.at(-1).onopen();
  assert.equal(env.ids.conversation.dataset.profile, next.id); assert.equal(env.ids.prompt.value, '');
  assert.match(env.ids['session-title'].textContent, /Pal/);
  assert.match(env.ids.conversation.textContent, /仅Pal的合成回答/);
  assert.doesNotMatch(env.ids.conversation.textContent, /旧账号|旧 moss/);
  assert.equal(env.calls.some(call => call.url.includes('claude-spare')), false);
  assert.equal(env.calls.some(call => call.options.method === 'POST'), false);
  const restored = memory.createMemory({ origin: 'http://127.0.0.1', storage });
  assert.equal(restored.read({ profileId: old.id, conversationId: old.conversationId }).draft, '旧账号未发送草稿'); restored.destroy();
});

test('retired account and desktop-client first-paint wording are ignored while the new directory is still loading', async t => {
  for (const tool of ['moss', '备用号', '客户端']) {
    const storage = memoryStorage(), gate = deferred();
    storage.setItem('aimix:shell-hint', JSON.stringify({ version: 1, production: true, tool, title: '旧账号机密项目预览' }));
    const env = await productionWorkspaceHarness({ storage, extraRoutes: url => url === '/api/bootstrap' ? gate.promise : null });
    t.after(() => env.emit('pagehide'));
    assert.doesNotMatch(env.ids['session-title'].textContent, /旧账号|机密项目|moss|客户端/);
    assert.doesNotMatch(env.ids['session-overline'].textContent, /MOSS|客户端/);
    assert.equal(env.ids.send.disabled, true);
    assert.equal(env.calls.some(call => call.url.includes('/events') || call.options.method === 'POST'), false);
  }
});

test('a retired OpenAI link, cached title and draft fall back to the original Codex conversation', async t => {
  const thread = '77777777-7777-4777-8777-777777777777', codex = codexProfile(thread);
  const chat = { id: 'openai-' + thread, conversationId: thread, provider: 'openai', kind: 'real', source: 'openai-api', label: '旧聊天' };
  const store = memoryStorage(), saved = memory.createMemory({ origin: 'http://127.0.0.1', storage: store });
  saved.write(chat.id, { draft: '旧聊天草稿' }); saved.select(chat.id); saved.flush(); saved.destroy();
  store.setItem('aimix:shell-hint', JSON.stringify({ version: 1, production: true, tool: 'OpenAI', title: '旧聊天' }));
  const gate = deferred();
  const env = await productionWorkspaceHarness({ storage: store, notificationHash: '#openai',
    extraRoutes: url => url === '/api/bootstrap' ? gate.promise : null });
  t.after(() => env.emit('pagehide'));
  assert.doesNotMatch(env.ids['session-title'].textContent, /旧聊天/);
  gate.resolve(response({ mode: 'lab', csrfToken: 'test', instanceId: 'P', productionWorkspace: { enabled: true, retiredClaudeAccounts: ['pal-cli-lab'] },
    openai: { configured: true }, profiles: [chat, codex, { ...profile(0, 'claude-xx'), label: 'XX' }] })); await flush();
  assert.deepEqual(env.groups().map(group => group.dataset.account).sort(), ['claude-xx', 'codex']);
  assert.equal(env.ids.conversation.dataset.profile, codex.id);
  assert.equal(env.ids.prompt.value, '');
  assert.equal(env.calls.some(call => call.url.includes('openai') || call.options.method === 'POST'), false);
});

test('saved desktop-client selection and old notification cannot reopen its records or move its draft into Pal', async t => {
  const next = fresh(), old = desktopClientProfile({ conversationId: next.conversationId }), storage = memoryStorage();
  const saved = memory.createMemory({ origin: 'http://127.0.0.1', storage });
  saved.write({ profileId: old.id, conversationId: old.conversationId }, { draft: '旧客户端缓存文字' });
  saved.select({ profileId: old.id, conversationId: old.conversationId }); saved.flush(); saved.destroy();
  storage.setItem('aimix:shell-hint', JSON.stringify({ version: 1, production: true, tool: '客户端', title: '旧客户端项目' }));
  const env = await productionWorkspaceHarness({ storage, claudeProfiles: [old, next], notificationHash: '#notify=claude-desktop&source=' + old.id });
  t.after(() => env.emit('pagehide'));
  assert.equal(env.items('claude-desktop').length, 0); assert.equal(env.groups().some(group => group.dataset.account === 'claude-desktop'), false);
  assert.notEqual(env.ids.conversation.dataset.profile, old.id); assert.doesNotMatch(env.ids['session-title'].textContent, /旧客户端/);
  env.items('pal-cli-lab')[0].emit('click'); await flush(); env.streams.at(-1).onopen();
  assert.equal(env.ids.conversation.dataset.profile, next.id); assert.equal(env.ids.prompt.value, '');
  assert.equal(env.calls.some(call => call.url.includes('claude-desktop') || call.options.method === 'POST'), false);
  assert.doesNotMatch(env.ids.conversation.textContent, /旧客户端/);
});

test('Pal notification links select only the Pal window and retired notification links cannot restore an old preview', async t => {
  const old = retired(), next = fresh();
  const good = await productionWorkspaceHarness({ claudeProfiles: [old, next], notificationHash: '#notify=pal-cli-lab&source=' + next.id });
  t.after(() => good.emit('pagehide'));
  assert.equal(good.ids.conversation.dataset.profile, next.id);
  assert.match(good.ids['session-title'].textContent, /Pal/);
  const bad = await productionWorkspaceHarness({ claudeProfiles: [old, next], notificationHash: '#notify=claude-spare&source=' + old.id });
  t.after(() => bad.emit('pagehide'));
  assert.notEqual(bad.ids.conversation.dataset.profile, old.id);
  assert.notEqual(bad.ids.conversation.dataset.profile, next.id, 'a retired notification must not alias the spare account');
  assert.equal(bad.calls.some(call => call.url.includes('claude-spare') || call.options.method === 'POST'), false);
});

test('stale application and transfer catalogs cannot expose or launch the retired spare account', async () => {
  const next = fresh(), old = retired();
  const env = clientHarness([next, old], url => url === '/api/apps' ? { instanceId: 'A', applications: [
    { id: 'pal-cli-lab', label: 'Pal', state: 'running', canStart: true, canClose: true },
    { id: 'claude-spare', label: '备用号', state: 'running', canStart: true, canClose: true },
    { id: 'codex-desktop', label: 'Codex', state: 'running', canStart: false, canClose: true }
  ] } : { instanceId: 'A', source: { profileId: next.id, conversationId: next.conversationId }, targets: [
    { id: 'pal-cli-lab', available: false }, { id: 'claude-spare', available: true }, { id: 'codex', available: true }
  ] });
  await env.client.bootstrap();
  assert.deepEqual(Array.from((await env.client.applications()).applications, item => item.id), ['pal-cli-lab', 'codex-desktop']);
  assert.deepEqual(Array.from((await env.client.transferOptions(next.id)).targets, item => item.id), ['pal-cli-lab', 'codex']);
  const count = env.calls.length;
  await assert.rejects(env.client.applicationStartOptions('claude-spare'));
  await assert.rejects(env.client.claudeConversations('claude-spare'));
  await assert.rejects(env.client.applicationAction('claude-spare', 'start', 'retired-start'));
  await assert.rejects(env.client.startTransfer({ requestId: 'retired-transfer', sourceProfileId: next.id, sourceConversationId: next.conversationId, target: 'claude-spare' }));
  await assert.rejects(env.client.transferOptions(old.id));
  assert.equal(env.calls.length, count, 'retirement rejections happen before any transport');
});

test('Claude windows with matching suffixes and conversation UUIDs have independent drafts and notification targets', async t => {
  const pal = fresh(), xx = { ...profile(0, 'claude-xx'), label: 'XX 专线', projectName: 'projects' };
  const line02 = { ...profile(0, 'claude-line02'), label: '专线 02', projectName: 'projects' };
  const env = await productionWorkspaceHarness({ claudeProfiles: [pal, xx, line02], notificationHash: '#notify=claude-line02&source=' + line02.id });
  t.after(() => env.emit('pagehide'));
  assert.equal(env.items('claude-xx').length, 1);
  assert.equal(env.items('pal-cli-lab').length, 1);
  assert.equal(env.items('claude-line02').length, 1);
  assert.equal(env.ids.conversation.dataset.profile, line02.id);
  assert.match(env.ids['session-title'].textContent, /专线 02/);
  env.ids.prompt.value = 'Line 02 only'; env.ids.prompt.emit('input');
  env.items('claude-xx')[0].emit('click'); await flush();
  assert.equal(env.ids.prompt.value, '');
  assert.match(env.ids['session-title'].textContent, /XX 专线/);
  env.ids.prompt.value = 'XX only'; env.ids.prompt.emit('input');
  env.items('pal-cli-lab')[0].emit('click'); await flush();
  assert.equal(env.ids.prompt.value, '');
  env.items('claude-xx')[0].emit('click'); await flush();
  assert.equal(env.ids.prompt.value, 'XX only');
  env.items('claude-line02')[0].emit('click'); await flush();
  assert.equal(env.ids.prompt.value, 'Line 02 only');
  assert.equal(env.calls.some(call => call.options.method === 'POST'), false);
});

test('a legacy fixed XX shortcut still offers only its default project', async t => {
  const id = 'claude-xx', xx = { ...profile(0, id), label: 'XX 专线', projectName: 'projects' };
  const app = { id, label: 'XX 专线', state: 'stopped', canStart: true, canClose: false };
  const env = await productionWorkspaceHarness({ claudeProfiles: [fresh(), xx], appEntries: [app], extraRoutes(url, request) {
    if (url === '/api/apps/claude-xx/start-options') return response({ instanceId: 'P', id, projectSelection: 'fixed',
      defaultProjectPath: 'C:\\Fixture\\XX\\projects', defaultProjectName: 'projects', canCreate: false, desktopFolders: ['Ignored'] });
    if (url === '/api/apps/claude-xx/start') return response({ instanceId: 'P', requestId: JSON.parse(request.body).requestId, action: 'start', application: app });
  } });
  t.after(() => env.emit('pagehide'));
  env.ids['app-lifecycle-list'].children[0].children[1].children[0].emit('click'); await flush();
  assert.equal(env.ids['claude-start-dialog'].open, true);
  assert.equal(env.ids['claude-start-form'].hidden, true);
  assert.equal(env.ids['claude-start-existing-form'].hidden, true);
  assert.equal(env.ids['claude-start-folder'].disabled, true);
  assert.equal(env.ids['claude-start-manual'].hidden, true);
  assert.equal(env.ids['claude-start-submit'].disabled, true);
  assert.match(env.ids['claude-start-default-path'].textContent, /XX\\projects/);
  env.ids['claude-start-default'].emit('click'); await flush();
  const posts = env.calls.filter(call => call.options.method === 'POST');
  assert.equal(posts.length, 1);
  assert.equal(posts[0].url, '/api/apps/claude-xx/start');
  assert.deepEqual(JSON.parse(posts[0].options.body).project, { mode: 'default' });
});

const independentAccounts = [['claude-xx', 'XX 专线'], ['claude-line02', '专线 02']];
for (const [id, label] of independentAccounts) test(label + ' offers listed desktop folders or its own default and keeps manual creation unavailable', async t => {
  const folder = '项目 & Demo', route = '/api/apps/' + id;
  const window = { ...profile(0, id), label, projectName: 'projects' };
  const app = { id, label, state: 'running', canStart: true, canClose: true, windows: 1 };
  for (const desktopFolders of [[folder], [], null]) {
    const env = await productionWorkspaceHarness({ claudeProfiles: [fresh(), window], appEntries: [app], extraRoutes(url, request) {
      if (url === route + '/start-options') return response({ instanceId: 'P', id, projectSelection: 'existing-desktop',
        desktopPath: 'C:\\Fixture\\Desktop\\', desktopFolders, defaultProjectPath: 'C:\\Fixture\\' + id + '\\projects', canCreate: false });
      if (url === route + '/start') return response({ instanceId: 'P', requestId: JSON.parse(request.body).requestId, action: 'start', application: app });
    } });
    t.after(() => env.emit('pagehide'));
    const group = env.groups().find(row => row.dataset.account === id);
    const newSession = group.querySelectorAll('[data-sidebar-key]').find(button => button.dataset.newSession === id);
    newSession.emit('click'); await flush();
    assert.equal(env.ids['claude-start-title'].textContent, '新建 ' + label + ' 会话');
    assert.equal(env.ids['claude-start-form'].hidden, true);
    assert.equal(env.ids['claude-start-manual'].hidden, true);
    env.ids['claude-start-name'].value = 'New Folder'; env.ids['claude-start-name'].emit('input');
    env.ids['claude-start-form'].emit('submit'); await flush();
    assert.equal(env.calls.some(call => call.options.method === 'POST'), false);
    assert.equal(env.ids['claude-start-default'].disabled, false);
    if (desktopFolders?.length) {
      assert.equal(env.ids['claude-start-existing-form'].hidden, false);
      const picker = env.ids['claude-start-folder'];
      assert.equal(picker.value, ''); assert.equal(picker.children[1].textContent, folder);
      picker.value = folder; picker.emit('change');
      assert.equal(env.calls.some(call => call.options.method === 'POST'), false);
      env.ids['claude-start-existing-form'].emit('submit'); env.ids['claude-start-existing-form'].emit('submit');
    } else {
      assert.equal(env.ids['claude-start-existing-form'].hidden, true);
      assert.doesNotMatch(env.ids['claude-start-status'].textContent, /手动填写/);
      env.ids['claude-start-default'].emit('click');
    }
    await flush();
    const posts = env.calls.filter(call => call.options.method === 'POST');
    assert.equal(posts.length, 1); assert.equal(posts[0].url, route + '/start');
    const body = JSON.parse(posts[0].options.body);
    assert.deepEqual(body.project, desktopFolders?.length ? { mode: 'existing-desktop', name: folder } : { mode: 'default' });
    assert.equal(body.trustSelectedProject, true);
  }
});

for (const [id, label] of independentAccounts) test('a stopped ' + label + ' entry loads its registered capabilities before offering to reopen a desktop project', async t => {
  const folder = '客户 项目', route = '/api/apps/' + id;
  const app = { id, label, state: 'stopped', canStart: true, canClose: false, windows: 0 };
  const slot = { id, label, kind: 'real', provider: 'claude', status: 'unbound', source: 'configured-local-cli',
    capabilities: { read: false, write: false, stop: false }, preset: { configured: true, state: 'waiting' } };
  for (const fixed of [true, false]) {
    const conversation = { sessionId: '12345678-1234-4123-8123-123456789abc', title: '目录中的会话',
      projectPath: 'C:\\Fixture\\Desktop\\' + folder, projectName: folder, resumable: !fixed,
      ...(fixed ? { reason: 'PROJECT_FIXED' } : { project: { mode: 'existing-desktop', name: folder } }) };
    const env = await productionWorkspaceHarness({ claudeProfiles: [fresh(), slot], appEntries: [app], conversations: [conversation], extraRoutes(url, request) {
      if (url === route + '/start-options') return response({ id, instanceId: 'P', canCreate: false,
        defaultProjectPath: 'C:\\Fixture\\' + id + '\\projects', projectSelection: fixed ? 'fixed' : 'existing-desktop',
        ...(fixed ? {} : { desktopPath: 'C:\\Fixture\\Desktop\\', desktopFolders: [folder] }) });
      if (url === route + '/start') return response({ instanceId: 'P', requestId: JSON.parse(request.body).requestId, action: 'start', application: app });
    } });
    t.after(() => env.emit('pagehide'));
    const group = env.groups().find(row => row.dataset.account === id);
    const start = group.querySelectorAll('[data-sidebar-key]').find(button => button.dataset.newSession === id);
    assert.equal(start.textContent, '启动会话');
    group.children[0].emit('click'); await flush();
    assert.equal(env.ids.prompt.placeholder, '启动会话后即可发送…');
    start.emit('click'); await flush();
    env.ids['claude-resume-open'].emit('click'); await flush();
    const entry = env.ids['claude-resume-list'].children[0].children[0];
    assert.equal(entry.disabled, fixed);
    assert.equal(env.calls.some(call => call.options.method === 'POST'), false);
    if (fixed) {
      assert.match(entry.textContent, /当前启动器仅支持默认项目/);
    } else {
      entry.emit('click'); await flush();
      const posts = env.calls.filter(call => call.options.method === 'POST');
      assert.deepEqual(posts.map(call => call.url), [route + '/start']);
      assert.deepEqual(JSON.parse(posts[0].options.body).project, { mode: 'existing-desktop', name: folder });
    }
  }
});
