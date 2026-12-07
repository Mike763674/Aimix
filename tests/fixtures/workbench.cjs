'use strict';

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { randomUUID } = require('node:crypto');
const { parseHistoryQuery, readHistoryEvents, HISTORY_RECOVERY } = require('../../bridge/history-pagination.cjs');

const tests = path.dirname(__dirname);
const shared = path.join(tests, 'bridge-client.test.cjs');
const localRequire = createRequire(shared);
const sharedModule = { exports: {} };
// Load the existing simulated browser and HTTP transport without registering another suite.
new Function('require', 'module', '__dirname', fs.readFileSync(shared, 'utf8') +
  '\nmodule.exports = { mockDocument, harness, memoryStorage, response, deferred, flush };')(
  name => name === 'node:test' ? () => {} : localRequire(name), sharedModule, tests);
const { mockDocument, harness, memoryStorage, response, deferred, flush } = sharedModule.exports;

const A = 'lab-claude', B = 'lab-codex';
function event(id, seq, text, extra = {}) {
  return { sourceId: id, seq, role: 'assistant', type: 'message', text, ...extra };
}

async function workbench({ route } = {}) {
  const { document, ids } = mockDocument();
  const elements = Object.getPrototypeOf(ids.prompt);
  elements.getAttribute = function (key) { return this.attributes[key] ?? null; };
  elements.click = function () { if (!this.disabled) this.emit('click', { target: this }); };
  elements.focus = function () { document.activeElement = this; };
  const create = document.createElement;
  document.createElement = tag => {
    const node = create(); node.tagName = tag; node.ownerDocument = document; return node;
  };
  document.createTextNode = text => { const node = document.createElement('#text'); node.textContent = text; return node; };
  document.visibilityState = 'visible';
  const handlers = new Map();
  const window = { addEventListener(type, handler) {
    if (!handlers.has(type)) handlers.set(type, []);
    handlers.get(type).push(handler);
  } };
  const profiles = new Map([A, B].map(id => [id, { id, label: id, provider: id.slice(4), kind: 'fixture', status: 'ready' }]));
  const history = new Map([[A, []], [B, []]]);
  let instance = 'WORKBENCH';
  function page(id, url) {
    const { after, paging } = parseHistoryQuery(new URL(url, 'http://127.0.0.1'));
    const events = history.get(id);
    return { ...profiles.get(id), ...readHistoryEvents(events, after, paging), cursor: events.at(-1)?.seq || 0, instanceId: instance };
  }
  const env = harness((url, request) => {
    const custom = route?.(url, request, { profiles, history, page, instance });
    if (custom !== undefined) return custom;
    if (url === '/api/bootstrap') return response({ mode: 'lab', csrfToken: 'csrf', instanceId: instance, profiles: [...profiles.values()],
      historyPagination: { version: 1, defaultLimit: 200, maxLimit: 500 }, historyRecovery: HISTORY_RECOVERY });
    const id = /^\/api\/profiles\/([^/]+)\/events\?/.exec(url)?.[1];
    if (history.has(id)) return response(page(id, url));
    throw new Error('Unexpected fixture route: ' + url);
  }, { document, window, location: { protocol: 'http:', hostname: '127.0.0.1', origin: 'http://127.0.0.1' },
    localStorage: memoryStorage(), sessionStorage: memoryStorage(), crypto: { randomUUID },
    AImixSessionMemory: require('../../src/session-memory.js'), AImixMessageRenderer: require('../../src/message-renderer.js'),
    setTimeout: () => 1, clearTimeout() {}, setInterval: () => 1, clearInterval() {} });
  vm.runInContext(require('../support/app-source.cjs'), env.context);
  async function settle() {
    for (let i = 0; i < 8; i++) {
      await flush();
      const stream = env.streams.at(-1);
      if (stream && !stream.closed && !stream.opened) { stream.opened = true; stream.onopen(); }
    }
  }
  async function emit(type) { for (const handler of handlers.get(type) || []) handler({}); await settle(); }
  await settle();
  return { ...env, ids, history, document, settle, emit,
    find: id => document.getElementById(id), posts: () => env.calls.filter(call => call.options.method === 'POST'),
    async input(text) { ids.prompt.value = text; ids.prompt.emit('input'); await settle(); },
    async submit() { ids.composer.emit('submit'); await settle(); },
    async choose(id) { document.querySelector('.profiles').querySelectorAll('[data-profile]').find(node => node.dataset.profile === id).click(); await settle(); },
    setInstance(value) { instance = value; }, stop: () => emit('pagehide') };
}
module.exports = { workbench, event, response, deferred, A, B };
