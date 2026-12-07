'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');
const installSource = fs.readFileSync(path.join(root, 'src/install-app.js'), 'utf8');
const workerSource = fs.readFileSync(path.join(root, 'sw.js'), 'utf8');
const offlinePaths = ['/assets/app-icon.svg', '/offline.html', '/src/offline.css'];
const settle = () => new Promise(resolve => setImmediate(resolve));

function installHarness({ protocol = 'https:', hostname = 'aimix.invalid', secure = true, standalone = false,
  loading = false, missingAnchor = false, registerRejects = false, registerThrows = false } = {}) {
  const elements = []; const windowEvents = new Map(); const documentEvents = new Map();
  const registrations = []; const observers = []; let forbiddenAccesses = 0;
  class Element {
    constructor(tag) { this.tagName = tag; this.children = []; this.listeners = new Map(); this.attributes = {}; this.hidden = false; this.disabled = false; elements.push(this); }
    setAttribute(key, value) { this.attributes[key] = value; }
    addEventListener(name, callback) { this.listeners.set(name, callback); }
    emit(name, event = {}) { this.listeners.get(name)?.(event); }
    append(...nodes) { for (const node of nodes) { node.parentNode = this; this.children.push(node); } }
    after(...nodes) { const owner = this.parentNode; const index = owner.children.indexOf(this); for (const node of nodes) node.parentNode = owner; owner.children.splice(index + 1, 0, ...nodes); }
    set innerHTML(_) { throw new Error('unsafe markup'); }
  }
  const panel = new Element('aside');
  const addAnchor = () => { const anchor = new Element('button'); anchor.id = 'device-info-open'; panel.append(anchor); return anchor; };
  if (!missingAnchor) addAnchor();
  const display = { matches: standalone, addEventListener(name, callback) { this.callback = callback; } };
  const document = {
    readyState: loading ? 'loading' : 'complete', documentElement: panel,
    getElementById: id => elements.find(element => element.id === id),
    createElement: tag => new Element(tag),
    addEventListener: (name, callback) => documentEvents.set(name, callback),
  };
  const location = { protocol, hostname };
  const navigator = { standalone: false, serviceWorker: { register(url, options) {
    registrations.push({ url, options });
    if (registerThrows) throw new Error('storage denied');
    return registerRejects ? Promise.reject(new Error('storage unavailable')) : Promise.resolve({});
  } } };
  const window = { location, isSecureContext: secure, matchMedia: () => display,
    addEventListener: (name, callback) => windowEvents.set(name, callback) };
  const context = { window, document, navigator, location,
    MutationObserver: class { constructor(callback) { this.callback = callback; observers.push(this); } observe() {} disconnect() { this.disconnected = true; } },
    fetch() { forbiddenAccesses++; throw new Error('install UI must not fetch app data'); },
  };
  for (const object of [context, window]) {
    for (const key of ['localStorage', 'sessionStorage', 'indexedDB', 'Notification']) {
      Object.defineProperty(object, key, { get() { forbiddenAccesses++; throw new Error('forbidden storage/permission access'); } });
    }
  }
  vm.createContext(context); vm.runInContext(installSource, context);
  return { document, context, registrations, windowEvents, documentEvents, observers, addAnchor, display,
    button: () => document.getElementById('install-app-open'), note: () => document.getElementById('install-app-note'),
    forbiddenAccesses: () => forbiddenAccesses };
}

function workerHarness({ storageFails = false, badOfflineMime = false } = {}) {
  const handlers = new Map(); const cacheData = new Map(); const puts = []; const fetches = []; const deleted = [];
  const state = { offline: false, navigationStatus: 200, skipped: 0, claimed: 0 };
  const mime = { '/offline.html': 'text/html', '/src/offline.css': 'text/css', '/assets/app-icon.svg': 'image/svg+xml' };
  const origin = 'https://aimix.invalid';
  const caches = {
    async open(name) {
      if (storageFails) throw new Error('quota denied');
      if (!cacheData.has(name)) cacheData.set(name, new Map());
      const data = cacheData.get(name);
      return {
        async put(key, response) { puts.push({ key, text: await response.clone().text() }); data.set(key, response.clone()); },
        async match(key) { return data.get(key)?.clone(); },
      };
    },
    async keys() { if (storageFails) throw new Error('storage denied'); return [...cacheData.keys()]; },
    async delete(name) { deleted.push(name); return cacheData.delete(name); },
  };
  const context = vm.createContext({ URL, Request, Response, caches,
    self: { location: { origin }, addEventListener: (name, callback) => handlers.set(name, callback),
      skipWaiting() { state.skipped++; }, clients: { claim() { state.claimed++; return Promise.resolve(); } } },
    async fetch(request, options = {}) {
      const url = new URL(typeof request === 'string' ? request : request.url);
      fetches.push({ url: url.href, method: request.method || 'GET', credentials: options.credentials || request.credentials,
        cache: options.cache || request.cache, redirect: options.redirect || request.redirect });
      if (state.offline) throw new Error('synthetic offline');
      const asset = Object.hasOwn(mime, url.pathname) && !url.search;
      return new Response(asset ? 'GENERIC ' + url.pathname : 'PRIVATE_WORKBENCH_CANARY', {
        status: asset ? 200 : state.navigationStatus,
        headers: { 'Content-Type': asset ? (badOfflineMime && url.pathname === '/offline.html' ? 'application/json' : mime[url.pathname]) : 'text/html' },
      });
    },
  });
  vm.runInContext(workerSource, context);
  return { state, puts, fetches, deleted, cacheData, handlers,
    async lifecycle(name) { const pending = []; handlers.get(name)({ waitUntil: value => pending.push(value) }); await Promise.all(pending); },
    async fetch(request) {
      let intercepted = false; let pending;
      handlers.get('fetch')({ request, respondWith(value) { assert.equal(intercepted, false); intercepted = true; pending = value; } });
      return { intercepted, response: intercepted ? await pending : null };
    },
  };
}

test('manifest与通用离线资源不携带origin/凭据，暗色与横竖屏声明有效', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'manifest.webmanifest'), 'utf8'));
  assert.equal(manifest.start_url, '/'); assert.equal(manifest.scope, '/'); assert.equal(manifest.id, '/');
  assert.equal(manifest.display, 'standalone'); assert.equal(manifest.orientation, 'any');
  assert.equal(manifest.theme_color, '#000000'); assert.equal(manifest.background_color, '#000000');
  assert.equal(manifest.icons[0].src, '/assets/app-icon.svg'); assert.equal(manifest.icons[0].sizes, 'any');
  assert.doesNotMatch(JSON.stringify(manifest), /https?:\/\/|csrf|token|sessionId|pairingCode/);
  const svg = fs.readFileSync(path.join(root, 'assets/app-icon.svg'), 'utf8');
  assert.match(svg, /viewBox="0 0 512 512"/); assert.match(svg, /#ffffff/);
  assert.doesNotMatch(svg, /<script|<image|foreignObject|\shref=|\sonload=/i);
  const html = fs.readFileSync(path.join(root, 'offline.html'), 'utf8');
  assert.doesNotMatch(html, /<script|\/api\/|\/gateway\/|localStorage|sessionStorage|indexedDB|<form/i);
  assert.match(html, /连接恢复后/);
});

test('安装入口只在用户点击后使用一次prompt，默认无弹窗/权限/存储', async () => {
  const ui = installHarness();
  assert.equal(ui.button().textContent, '添加到主屏幕');
  assert.equal(ui.note().hidden, true);
  let prompts = 0; let prevented = 0;
  ui.windowEvents.get('beforeinstallprompt')({ preventDefault() { prevented++; }, async prompt() { prompts++; }, userChoice: Promise.resolve({ outcome: 'accepted' }) });
  assert.equal(prevented, 1); assert.equal(prompts, 0);
  ui.button().emit('click'); await settle();
  assert.equal(prompts, 1); assert.match(ui.note().textContent, /已提交安装请求/);
  ui.button().emit('click'); await settle();
  assert.equal(prompts, 1); assert.match(ui.note().textContent, /如果浏览器支持/);
  ui.windowEvents.get('appinstalled')();
  assert.equal(ui.button().hidden, true);
  assert.equal(ui.forbiddenAccesses(), 0);
  assert.equal(ui.registrations.length, 1);
  assert.equal(ui.registrations[0].url, '/sw.js');
  assert.equal(ui.registrations[0].options.scope, '/');
});

test('无安装事件时仅展示菜单说明，拒绝和失败不自动重试', async () => {
  const ui = installHarness();
  ui.button().emit('click'); await settle();
  assert.match(ui.note().textContent, /浏览器菜单/);
  let attempts = 0;
  ui.windowEvents.get('beforeinstallprompt')({ preventDefault() {}, async prompt() { attempts++; throw new Error('unsupported'); } });
  ui.button().emit('click'); await settle();
  assert.equal(attempts, 1); assert.equal(ui.button().disabled, false);
  assert.match(ui.note().textContent, /具体名称以设备为准/);
  assert.equal(ui.forbiddenAccesses(), 0);
});

test('只在HTTPS或loopback安全上下文注册，file/普通HTTP不联网', async () => {
  for (const input of [
    { protocol: 'file:', hostname: '', secure: true },
    { protocol: 'http:', hostname: '192.0.2.10', secure: true },
    { protocol: 'https:', hostname: 'aimix.invalid', secure: false },
  ]) {
    const ui = installHarness(input); ui.button().emit('click'); await settle();
    assert.equal(ui.registrations.length, 0); assert.equal(ui.forbiddenAccesses(), 0);
    assert.match(ui.note().textContent, /安全的网页入口/);
  }
  for (const hostname of ['localhost', '127.0.0.1', '[::1]']) {
    const ui = installHarness({ protocol: 'http:', hostname, secure: true });
    assert.equal(ui.registrations.length, 1);
  }
});

test('存储拒绝不影响按钮与工作台；已安装模式不再展示安装', async () => {
  for (const input of [{ registerRejects: true }, { registerThrows: true }]) {
    const ui = installHarness(input); await settle();
    assert.ok(ui.button()); ui.button().emit('click'); await settle();
    assert.match(ui.note().textContent, /浏览器菜单/);
  }
  const installed = installHarness({ standalone: true });
  assert.equal(installed.button().hidden, true);
  let prompted = false;
  installed.windowEvents.get('beforeinstallprompt')({ preventDefault() {}, prompt() { prompted = true; } });
  installed.button().emit('click'); await settle();
  assert.equal(prompted, false);
});

test('DOM延迟就绪仍挂载在设备信息附近，重复脚本不重复挂载', async () => {
  const ui = installHarness({ loading: true, missingAnchor: true });
  assert.equal(ui.button(), undefined);
  ui.documentEvents.get('DOMContentLoaded')();
  const anchor = ui.addAnchor(); ui.observers[0].callback();
  assert.equal(anchor.parentNode.children[1], ui.button());
  assert.equal(ui.observers[0].disconnected, true);
  vm.runInContext(installSource, ui.context);
  assert.equal(anchor.parentNode.children.filter(node => node.id === 'install-app-open').length, 1);
  assert.equal(ui.registrations.length, 1);
});

test('SW预缓存仅三项通用资源，省略凭据且拒绝不符MIME', async () => {
  const worker = workerHarness(); await worker.lifecycle('install');
  assert.deepEqual(worker.puts.map(item => new URL(item.key).pathname).sort(), offlinePaths);
  assert.ok(worker.fetches.every(call => call.credentials === 'omit' && call.cache === 'no-store' && call.redirect === 'error'));
  assert.equal(worker.puts.some(item => /PRIVATE|CANARY/.test(item.text)), false);
  const mismatch = workerHarness({ badOfflineMime: true }); await mismatch.lifecycle('install');
  assert.equal(mismatch.puts.some(item => new URL(item.key).pathname === '/offline.html'), false);
});

test('所有API/配对路径及POST完全旁路，不读正文、不缓存、不重放', async () => {
  const worker = workerHarness(); await worker.lifecycle('install');
  const beforeFetch = worker.fetches.length; const beforePut = worker.puts.length;
  for (const pathname of ['/api', '/api/bootstrap?token=SECRET_CANARY', '/api/profiles/pal-cli-lab/stream', '/gateway', '/gateway/pair?code=SECRET_PAIR_CANARY', '/gateway/logout']) {
    const result = await worker.fetch({ method: 'GET', url: 'https://aimix.invalid' + pathname, mode: 'navigate' });
    assert.equal(result.intercepted, false);
  }
  const post = { method: 'POST', get url() { assert.fail('POST URL should not be inspected'); }, get body() { assert.fail('POST body must never be read'); } };
  assert.equal((await worker.fetch(post)).intercepted, false);
  for (const method of ['PUT', 'PATCH', 'DELETE']) assert.equal((await worker.fetch({ method })).intercepted, false);
  assert.equal(worker.fetches.length, beforeFetch); assert.equal(worker.puts.length, beforePut);
  assert.equal(JSON.stringify(worker.puts).includes('SECRET'), false);
  assert.deepEqual([...worker.handlers.keys()].sort(), ['activate', 'fetch', 'install']);
});

test('工作台导航响应只走网络，离线仅给通用页，不吞401/403', async () => {
  const worker = workerHarness(); await worker.lifecycle('install');
  const before = worker.puts.length;
  const navigation = { method: 'GET', url: 'https://aimix.invalid/', mode: 'navigate' };
  const online = await worker.fetch(navigation);
  assert.equal(await online.response.text(), 'PRIVATE_WORKBENCH_CANARY');
  assert.equal(worker.puts.length, before);
  assert.equal(worker.fetches.at(-1).cache, 'no-store');
  for (const status of [401, 403]) {
    worker.state.navigationStatus = status;
    assert.equal((await worker.fetch(navigation)).response.status, status);
  }
  worker.state.offline = true;
  const offline = await worker.fetch(navigation);
  assert.equal(await offline.response.text(), 'GENERIC /offline.html');
  assert.equal(worker.puts.length, before);
  assert.equal(JSON.stringify(worker.puts).includes('PRIVATE_WORKBENCH_CANARY'), false);
});

test('通用资源可离线读取，其他脚本/跨源/带查询资源不缓存', async () => {
  const worker = workerHarness(); await worker.lifecycle('install'); worker.state.offline = true;
  const before = worker.fetches.length;
  const asset = await worker.fetch({ method: 'GET', url: 'https://aimix.invalid/src/offline.css', mode: 'same-origin' });
  assert.equal(await asset.response.text(), 'GENERIC /src/offline.css');
  assert.equal(worker.fetches.length, before);
  for (const url of ['https://aimix.invalid/src/app.js', 'https://outside.invalid/offline.html', 'https://aimix.invalid/assets/app-icon.svg?credential=SECRET_CANARY']) {
    assert.equal((await worker.fetch({ method: 'GET', url, mode: 'cors' })).intercepted, false);
  }
});

test('存储失败仍提供无状态离线提示；更新不skipWaiting或claim页面', async () => {
  const denied = workerHarness({ storageFails: true });
  await denied.lifecycle('install'); await denied.lifecycle('activate'); denied.state.offline = true;
  const result = await denied.fetch({ method: 'GET', url: 'https://aimix.invalid/', mode: 'navigate' });
  assert.equal(result.response.status, 503); assert.match(await result.response.text(), /连接恢复后/);
  assert.equal(denied.puts.length, 0);
  const worker = workerHarness(); await worker.lifecycle('install');
  worker.cacheData.set('aimix-offline-v0', new Map()); worker.cacheData.set('unrelated-application', new Map());
  await worker.lifecycle('activate');
  assert.deepEqual(worker.deleted, ['aimix-offline-v0']);
  assert.equal(worker.state.skipped, 0); assert.equal(worker.state.claimed, 0);
});
