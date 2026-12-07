'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { mount } = require('../gateway/public/pair.js');
const pairCode = 'Ab0_-'.repeat(8) + 'XYZ';

function fixture({ hash = '', search = '', protocol = 'https:', hostname = 'aimix.example', historyFails = false, authenticated = false } = {}) {
  const operations = [];
  const document = {};
  class Target {
    constructor() { this.listeners = new Map(); }
    addEventListener(type, callback) { const list = this.listeners.get(type) || []; list.push(callback); this.listeners.set(type, list); }
    removeEventListener(type, callback) { this.listeners.set(type, (this.listeners.get(type) || []).filter((item) => item !== callback)); }
    emit(type) { return Promise.all((this.listeners.get(type) || []).map((callback) => callback({ preventDefault() {} }))); }
  }
  class Element extends Target {
    constructor() { super(); this.value = ''; this.disabled = false; this.hidden = false; this.attributes = {}; this.dataset = {}; this.textContent = ''; }
    set innerHTML(value) { throw new Error('Unsafe HTML insertion: ' + value); }
    setAttribute(key, value) { this.attributes[key] = String(value); }
    getAttribute(key) { return this.attributes[key] ?? null; }
    focus() { document.activeElement = this; }
  }
  const elements = Object.fromEntries(['pair-form', 'pair-code', 'pair-label', 'pair-submit', 'pair-status', 'pair-check'].map((id) => [id, new Element()]));
  document.getElementById = (id) => { operations.push({ type: 'dom', id }); return elements[id] || null; };
  Object.defineProperty(document, 'cookie', { get() { throw new Error('Cookie access forbidden'); }, set() { throw new Error('Cookie writes forbidden'); } });
  const window = new Target();
  window.location = { hash, search, protocol, hostname, pathname: '/gateway/pair', replace(url) { operations.push({ type: 'navigate', url }); } };
  window.history = { replaceState(state, title, url) {
    operations.push({ type: 'clean-url', state, title, url });
    if (historyFails) throw new Error('history unavailable');
    window.location.hash = ''; window.location.search = ''; window.location.pathname = url;
  } };
  window.AbortController = AbortController;
  for (const key of ['localStorage', 'sessionStorage', 'navigator', 'screen']) Object.defineProperty(window, key, { get() { throw new Error('Forbidden access: ' + key); } });
  const calls = [];
  const session = { authenticated, acceptCookie: true, reply: null };
  function fetcher(callback) { return async (url, options) => {
    calls.push({ url, options }); operations.push({ type: 'fetch', url });
    if (url === '/gateway/session') return session.reply ? session.reply(url, options) : session.authenticated
      ? response({ ok: true, authenticated: true }) : response({ error: { code: 'DEVICE_AUTH_REQUIRED' } }, 401);
    const result = await callback(url, options);
    if (result.ok && session.acceptCookie) session.authenticated = true;
    return result;
  }; }
  async function fill(code = pairCode, label = '') {
    elements['pair-code'].value = code; elements['pair-label'].value = label;
    await elements['pair-code'].emit('input'); await elements['pair-label'].emit('input');
  }
  return { document, window, elements, calls, operations, fetcher, fill, session, get writes() { return calls.filter(call => call.options.method === 'POST'); } };
}

function response(body = { ok: true }, status = 200) {
  const result = { ok: status >= 200 && status < 300, status, redirected: false, json: async () => body };
  Object.defineProperty(result, 'headers', { get() { throw new Error('Client must not inspect cookie headers'); } });
  return result;
}

test('imports only a strict fragment code after immediately removing URL secrets and never auto-submits', async () => {
  const env = fixture({ hash: '#pair=' + pairCode, search: '?unexpected=discarded' });
  const page = mount(env.document, env.window, env.fetcher(() => response()));
  assert.equal(env.elements['pair-form'].hidden, true);
  await page.ready;
  assert.equal(env.operations[0].type, 'clean-url');
  assert.equal(env.operations[0].url, '/gateway/pair');
  assert.equal(env.window.location.hash, '');
  assert.equal(env.window.location.search, '');
  assert.equal(env.elements['pair-code'].value, pairCode);
  assert.equal(env.elements['pair-submit'].disabled, false);
  assert.equal(env.writes.length, 0);
  assert.equal(env.calls[0].url, '/gateway/session');
  assert.doesNotMatch(env.elements['pair-status'].textContent, new RegExp(pairCode.replace(/[-]/g, '\\-')));
  page.destroy();
  assert.equal(env.elements['pair-code'].value, '');
});

test('query codes and malformed fragments are not imported or requested', async () => {
  for (const location of [{ search: '?code=' + pairCode }, { hash: '#pair=' + pairCode + '&extra=1' }, { hash: '#pair=too-short' }]) {
    const env = fixture(location);
    const page = mount(env.document, env.window, env.fetcher(() => response()));
    await page.ready;
    assert.equal(env.elements['pair-code'].value, '');
    assert.equal(env.elements['pair-submit'].disabled, true);
    assert.equal(env.writes.length, 0);
    assert.equal(env.calls.length, 1);
    assert.equal(env.calls[0].url, '/gateway/session');
    assert.equal(env.window.location.hash, '');
    assert.equal(env.window.location.search, '');
    page.destroy();
  }
});

test('a successful explicit submission trims inputs, locks double-clicks and navigates only to root', async () => {
  const env = fixture();
  let resolve;
  const held = new Promise((done) => { resolve = done; });
  const page = mount(env.document, env.window, env.fetcher(() => held));
  await page.ready;
  await env.fill('  ' + pairCode + ' \n', '  我的手机  ');
  const pending = env.elements['pair-form'].emit('submit');
  await env.elements['pair-form'].emit('submit');
  assert.equal(env.writes.length, 1);
  assert.equal(env.elements['pair-submit'].disabled, true);
  assert.equal(env.elements['pair-code'].disabled, true);
  assert.equal(env.elements['pair-code'].value, '');
  const call = env.writes[0];
  assert.equal(call.url, '/gateway/pair');
  assert.equal(call.options.method, 'POST');
  assert.equal(call.options.credentials, 'same-origin');
  assert.equal(call.options.redirect, 'error');
  assert.equal(call.options.referrerPolicy, 'no-referrer');
  assert.deepEqual(JSON.parse(call.options.body), { code: pairCode, label: '我的手机' });
  resolve(response()); await pending;
  assert.equal(env.calls.filter(call => call.url === '/gateway/session').length, 2, 'confirm cookie round-trip before success');
  assert.deepEqual(env.operations.filter((item) => item.type === 'navigate').map((item) => item.url), ['/']);
  assert.equal(env.elements['pair-label'].value, '');
  page.destroy();
});

test('invalid codes and names are rejected locally without normalization into a different code', async () => {
  const env = fixture();
  const page = mount(env.document, env.window, env.fetcher(() => response()));
  await page.ready;
  for (const code of ['短码', 'A'.repeat(42), 'A'.repeat(44), 'A'.repeat(20) + ' ' + 'B'.repeat(22), 'A'.repeat(42) + '+']) {
    await env.fill(code);
    await env.elements['pair-form'].emit('submit');
    assert.equal(env.elements['pair-code'].getAttribute('aria-invalid'), 'true');
  }
  await env.fill(pairCode, '名'.repeat(41));
  await env.elements['pair-form'].emit('submit');
  assert.equal(env.elements['pair-label'].getAttribute('aria-invalid'), 'true');
  assert.equal(env.writes.length, 0);
  page.destroy();
});

test('explicit server rejection shows only a safe message and requires new user input', async () => {
  const env = fixture();
  const page = mount(env.document, env.window, env.fetcher(() => ({ ok: false, status: 410, json() { throw new Error('Must not render untrusted server error or credentials'); } })));
  await page.ready;
  await env.fill(); await env.elements['pair-form'].emit('submit');
  assert.match(env.elements['pair-status'].textContent, /新码/);
  assert.equal(env.elements['pair-code'].value, '');
  assert.equal(env.elements['pair-form'].hidden, false);
  assert.equal(env.elements['pair-submit'].disabled, true);
  assert.equal(env.writes.length, 1);
  await env.elements['pair-form'].emit('submit');
  assert.equal(env.writes.length, 1);
  page.destroy();
});

test('network unknown locks pairing and offers only a user-triggered connection check', async () => {
  const env = fixture();
  const page = mount(env.document, env.window, env.fetcher(() => { throw new Error('network failure containing ' + pairCode); }));
  await page.ready;
  await env.fill(); await env.elements['pair-form'].emit('submit');
  assert.equal(env.elements['pair-form'].hidden, true);
  assert.equal(env.elements['pair-check'].hidden, false);
  assert.match(env.elements['pair-status'].textContent, /不要重复提交/);
  assert.equal(env.elements['pair-code'].value, '');
  assert.equal(env.elements['pair-status'].textContent.includes(pairCode), false);
  await env.fill(); await env.elements['pair-form'].emit('submit');
  assert.equal(env.writes.length, 1);
  await env.elements['pair-check'].emit('click');
  assert.deepEqual(env.operations.filter((item) => item.type === 'navigate'), []);
  assert.equal(env.writes.length, 1);
  assert.equal(env.calls.filter(call => call.url === '/gateway/session').length, 2);
  page.destroy();
});

test('5xx and malformed success replies are unknown rather than retryable successes', async () => {
  for (const reply of [response({}, 503), response({ ok: false }), { ok: true, status: 200, json: async () => { throw new Error('bad body'); } }]) {
    const env = fixture(); const page = mount(env.document, env.window, env.fetcher(() => reply));
    await page.ready;
    await env.fill(); await env.elements['pair-form'].emit('submit');
    assert.equal(env.elements['pair-check'].hidden, false);
    assert.equal(env.operations.some((item) => item.type === 'navigate'), false);
    assert.equal(env.writes.length, 1);
    page.destroy();
  }
});

test('timeout aborts the single request and keeps the consumed-code outcome unknown', async () => {
  const env = fixture(); let expire;
  const context = vm.createContext({ AbortController, setTimeout: (callback) => { expire = callback; return 1; }, clearTimeout() {} });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../gateway/public/pair.js'), 'utf8'), context);
  const page = context.AImixPairPage.mount(env.document, env.window, env.fetcher((url, options) => new Promise((resolve, reject) => {
    options.signal.addEventListener('abort', () => reject(new Error('aborted')));
  })));
  await page.ready;
  await env.fill();
  const pending = env.elements['pair-form'].emit('submit');
  expire(); await pending;
  assert.equal(env.elements['pair-check'].hidden, false);
  assert.equal(env.writes.length, 1);
  page.destroy();
});

test('unsafe origins and failed URL cleanup cannot submit a pairing secret', async () => {
  for (const location of [{ protocol: 'http:', hostname: 'public.example' }, { protocol: 'file:', hostname: '' }, { hash: '#pair=' + pairCode, historyFails: true }]) {
    const env = fixture(location); const page = mount(env.document, env.window, env.fetcher(() => response()));
    await env.fill(); await env.elements['pair-form'].emit('submit');
    assert.equal(env.calls.length, 0);
    assert.equal(env.elements['pair-submit'].disabled, true);
    if (location.historyFails) assert.ok(env.operations.some((item) => item.type === 'navigate' && item.url === '/gateway/pair'));
    page.destroy();
  }
});

test('markup uses only local external assets and disables form autocomplete without images or permissions', () => {
  const html = fs.readFileSync(path.join(__dirname, '../gateway/public/pair.html'), 'utf8');
  const css = fs.readFileSync(path.join(__dirname, '../gateway/public/pair.css'), 'utf8');
  assert.match(html, /AImix · 连接这台电脑/);
  assert.match(html, /script-src 'self'/);
  assert.match(html, /name="referrer" content="no-referrer"/);
  assert.match(html, /src="\/gateway\/pair\.js"/);
  assert.match(html, /href="\/gateway\/pair\.css"/);
  assert.match(html, /id="pair-label"[^>]*maxlength="40"/);
  assert.match(html, /id="pair-code"[^>]*autocomplete="off"[^>]*spellcheck="false"/);
  assert.doesNotMatch(html, /<img|<iframe|\son[a-z]+\s*=|https?:\/\//i);
  assert.doesNotMatch(css, /@import|url\(/i);
  assert.match(css, /min-height:\s*48px/);
  assert.match(css, /max-height:\s*520px/);
});

test('a remembered browser restores from an old pairing URL without showing or submitting the form', async () => {
  const env = fixture({ authenticated: true, hash: '#pair=' + pairCode });
  const page = mount(env.document, env.window, env.fetcher(() => { throw new Error('No pairing POST is allowed'); }));
  assert.equal(env.elements['pair-form'].hidden, true);
  await page.ready;
  assert.equal(env.elements['pair-form'].hidden, true);
  assert.equal(env.elements['pair-code'].value, '');
  assert.equal(env.writes.length, 0);
  assert.equal(env.calls.length, 1);
  assert.equal(env.calls[0].url, '/gateway/session');
  assert.equal(env.calls[0].options.credentials, 'same-origin');
  assert.equal(env.calls[0].options.cache, 'no-store');
  assert.deepEqual(env.operations.filter(item => item.type === 'navigate').map(item => item.url), ['/']);
  page.destroy();
});

test('session uncertainty never asks for another code and the check button retries only GET', async () => {
  for (const reply of [() => response({}, 503), () => { throw new Error('network unavailable'); }, () => response({ error: { code: 'OTHER_FAILURE' } }, 401)]) {
    const env = fixture({ hash: '#pair=' + pairCode }); env.session.reply = reply;
    const page = mount(env.document, env.window, env.fetcher(() => { throw new Error('Unexpected POST'); }));
    await page.ready;
    assert.equal(env.elements['pair-form'].hidden, true);
    assert.equal(env.elements['pair-check'].hidden, false);
    assert.equal(env.writes.length, 0);
    await env.elements['pair-form'].emit('submit');
    assert.equal(env.writes.length, 0);
    env.session.reply = null; env.session.authenticated = true;
    await env.elements['pair-check'].emit('click');
    assert.deepEqual(env.calls.map(call => call.options.method), ['GET', 'GET']);
    assert.deepEqual(env.operations.filter(item => item.type === 'navigate').map(item => item.url), ['/']);
    page.destroy();
  }
});

test('pairing success requires the browser cookie to round-trip and never resends a consumed code', async () => {
  const env = fixture(); env.session.acceptCookie = false;
  const page = mount(env.document, env.window, env.fetcher(() => response()));
  await page.ready; await env.fill(); await env.elements['pair-form'].emit('submit');
  assert.equal(env.writes.length, 1);
  assert.equal(env.elements['pair-form'].hidden, true);
  assert.equal(env.elements['pair-check'].hidden, false);
  assert.match(env.elements['pair-status'].textContent, /浏览器尚未确认/);
  assert.equal(env.operations.some(item => item.type === 'navigate'), false);
  await env.elements['pair-form'].emit('submit');
  await env.elements['pair-check'].emit('click');
  assert.equal(env.writes.length, 1);
  assert.equal(env.operations.some(item => item.type === 'navigate'), false);
  env.session.authenticated = true;
  await env.elements['pair-check'].emit('click');
  assert.equal(env.writes.length, 1);
  assert.deepEqual(env.operations.filter(item => item.type === 'navigate').map(item => item.url), ['/']);
  page.destroy();
});
