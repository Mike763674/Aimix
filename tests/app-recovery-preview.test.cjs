'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { HISTORY_RECOVERY } = require('../bridge/history-pagination.cjs');
const { workbench, event, response, deferred, A, B } = require('./fixtures/workbench.cjs');
const ID = A, OTHER = B;
const messages = env => env.ids.conversation.children.filter(node => node.dataset.rowKey);

async function pendingRecovery(t, options = {}) {
  const pending = [];
  const env = await workbench({ ...options, route(url, request, state) {
    const custom = options.route?.(url, request, state); if (custom !== undefined) return custom;
    if (state.instance !== 'WORKBENCH' && url.startsWith('/api/profiles/' + ID + '/events?after=0')) {
      const held = deferred(); pending.push({ ...held, body: state.page(ID, url) }); return held.promise;
    }
  } });
  t.after(() => env.stop());
  env.history.set(ID, options.initialEvents || [event(A, 1, '原实例保留画面')]);
  await env.emit('aimix:pause'); await env.emit('aimix:resume');
  await env.input('未发送草稿 🙂');
  await options.beforeRestart?.(env);
  const originalRows = messages(env), oldStream = env.streams.at(-1);
  env.history.set(ID, typeof options.nextEvents === 'function' ? options.nextEvents(env) : options.nextEvents || [event(A, 2, '新实例已核对的记录')]);
  env.setInstance('NEXT');
  await env.emit('aimix:pause'); await env.emit('aimix:resume');
  assert.equal(pending.length, 1);
  assert.equal(env.ids.conversation.dataset.recoveryPreview, 'true');
  return { env, pending, originalRows, oldStream };
}

test('same-source instance recovery retains a read-only DOM frame while replacing all history only after validation', async t => {
  const { env, pending, originalRows, oldStream } = await pendingRecovery(t);
  assert.deepEqual(messages(env), originalRows);
  assert.match(env.ids.conversation.textContent, /原实例保留画面/);
  assert.equal(env.ids.conversation.inert, true);
  assert.equal(env.ids.conversation.getAttribute('inert'), '');
  assert.equal(env.ids.send.disabled, true); assert.equal(env.ids.stop.hidden, true);
  const intermediate = [], originalReplace = env.ids.conversation.replaceChildren;
  env.ids.conversation.replaceChildren = function (...nodes) { originalReplace.apply(this, nodes); intermediate.push(messages(env).length); };
  env.ids.composer.emit('submit');
  oldStream.dispatch('transcript', event(A, 900, '迟到的旧实例消息'));
  await env.settle();
  assert.deepEqual(messages(env), originalRows); assert.equal(env.posts().length, 0);
  pending[0].resolve(response(pending[0].body)); await env.settle();
  assert.equal(env.ids.conversation.inert, false); assert.equal(env.ids.conversation.getAttribute('inert'), null);
  assert.equal(env.ids.conversation.dataset.recoveryPreview, undefined);
  assert.match(env.ids.conversation.textContent, /新实例已核对的记录/);
  assert.doesNotMatch(env.ids.conversation.textContent, /原实例保留画面|迟到的旧实例消息/);
  assert.equal(intermediate.includes(0), false, 'commit never explicitly empties the old display');
  assert.equal(env.ids.prompt.value, '未发送草稿 🙂'); assert.equal(env.posts().length, 0);
  await env.choose(OTHER); await env.choose(ID);
  assert.doesNotMatch(env.ids.conversation.textContent, /原实例保留画面|迟到的旧实例消息/, 'old DOM never became the new history cache');
});

test('a verified empty snapshot clears the retained view and leaves the current composer usable', async t => {
  const { env, pending } = await pendingRecovery(t, { nextEvents: [] });
  pending[0].resolve(response(pending[0].body)); await env.settle();
  assert.equal(messages(env).length, 0); assert.doesNotMatch(env.ids.conversation.textContent, /原实例保留画面/);
  assert.equal(env.ids.conversation.inert, false); assert.equal(env.ids.send.disabled, false);
  assert.equal(env.ids.prompt.value, '未发送草稿 🙂'); assert.equal(env.posts().length, 0);
});

test('choosing another conversation immediately discards the preview and a late snapshot cannot replace the new selection', async t => {
  const { env, pending } = await pendingRecovery(t);
  env.history.set(OTHER, [event(B, 1, '另一个会话的当前记录')]);
  await env.choose(OTHER); await env.input('另一个会话的草稿');
  assert.equal(env.ids.conversation.dataset.recoveryPreview, undefined); assert.equal(env.ids.conversation.inert, false);
  assert.match(env.ids.conversation.textContent, /另一个会话的当前记录/);
  assert.doesNotMatch(env.ids.conversation.textContent, /原实例保留画面/);
  pending[0].resolve(response(pending[0].body)); await env.settle();
  assert.equal(env.ids.conversation.dataset.profile, OTHER);
  assert.equal(env.ids.prompt.value, '另一个会话的草稿');
  assert.doesNotMatch(env.ids.conversation.textContent, /新实例已核对的记录|原实例保留画面/);
  assert.equal(env.posts().length, 0);
});

test('a second instance change discards the first preview instead of retaining it for another epoch', async t => {
  const { env, pending } = await pendingRecovery(t);
  env.setInstance('THIRD');
  env.history.set(ID, [event(A, 3, '第三个实例的记录')]);
  const next = { ...pending[0].body, instanceId: 'THIRD' };
  pending[0].resolve(response(next)); await env.settle();
  assert.equal(pending.length, 2); assert.equal(env.ids.conversation.dataset.recoveryPreview, undefined);
  assert.equal(env.ids.conversation.inert, false); assert.doesNotMatch(env.ids.conversation.textContent, /原实例保留画面/);
  pending[1].resolve(response(pending[1].body)); await env.settle();
  assert.match(env.ids.conversation.textContent, /第三个实例的记录/);
  assert.doesNotMatch(env.ids.conversation.textContent, /原实例保留画面|新实例已核对的记录/);
  assert.equal(env.posts().length, 0);
});

test('device authentication loss discards the preview, blocks all actions and ignores future late data', async t => {
  const { env, pending, oldStream } = await pendingRecovery(t);
  pending[0].resolve(response({ error: { code: 'DEVICE_AUTH_REQUIRED', message: 'paired device revoked' } }, 401)); await env.settle();
  assert.equal(env.ids.conversation.dataset.recoveryPreview, undefined);
  assert.equal(messages(env).length, 0); assert.doesNotMatch(env.ids.conversation.textContent, /原实例保留画面/);
  assert.equal(env.ids.send.disabled, true);
  oldStream.dispatch('transcript', event(A, 999, '撤销后迟到的记录'));
  env.ids.composer.emit('submit'); env.ids.stop.emit('click'); await env.settle();
  assert.equal(env.posts().length, 0); assert.doesNotMatch(env.ids.conversation.textContent, /撤销后迟到的记录/);
  assert.equal(env.ids.prompt.value, '未发送草稿 🙂');
});

test('unknown test-program sends are never replayed across an instance change and the local draft is retained', async t => {
  const { env, pending } = await pendingRecovery(t, {
    route(url) { if (url.endsWith('/messages')) return Promise.reject(new Error('synthetic receipt lost')); },
    beforeRestart: env => env.submit(),
    nextEvents: env => { const sent = JSON.parse(env.posts()[0].options.body); return [event(A, 2, sent.text, { role: 'user', requestId: sent.requestId })]; }
  });
  assert.equal(env.posts().length, 1); assert.equal(env.ids.send.disabled, true);
  env.find('retry-send').emit('click'); env.ids.composer.emit('submit'); await env.settle();
  assert.equal(env.posts().length, 1, 'the stale visible question cannot trigger a replay while history is unverified');
  pending[0].resolve(response(pending[0].body)); await env.settle();
  assert.equal(env.posts().length, 1); assert.equal(env.find('retry-send').hidden, true);
  assert.equal(env.ids.prompt.value, env.history.get(ID)[0].text); assert.match(env.ids.conversation.textContent, /未发送草稿/);
});

test('explicit device logout immediately discards a retained preview even when the logout result is unknown', async t => {
  const gateway = { authenticated: true, transport: 'pc-tls', csrfToken: 'D'.repeat(43), device: { id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', label: '合成设备', createdAt: 1, expiresAt: null } };
  const { env, pending } = await pendingRecovery(t, {
    beforeRestart(env) { env.context.location.protocol = 'https:'; },
    route(url, request, state) {
      if (url === '/api/bootstrap' && state.instance !== 'WORKBENCH') return response({ mode: 'lab', instanceId: state.instance, csrfToken: 'csrf', gateway,
        profiles: [...state.profiles.values()],
        historyPagination: { version: 1, defaultLimit: 200, maxLimit: 500 }, historyRecovery: HISTORY_RECOVERY });
      if (url === '/gateway/logout') return Promise.reject(new Error('synthetic logout receipt lost'));
    }
  });
  env.ids['gateway-logout'].emit('click'); await env.settle();
  assert.equal(messages(env).length, 0); assert.equal(env.ids.conversation.dataset.recoveryPreview, undefined);
  assert.equal(env.ids.send.disabled, true); assert.equal(env.ids['gateway-check'].hidden, false);
  pending[0].resolve(response(pending[0].body)); await env.settle();
  assert.equal(messages(env).length, 0); assert.equal(env.posts().length, 1); assert.equal(env.posts()[0].url, '/gateway/logout');
  assert.equal(env.ids.prompt.value, '未发送草稿 🙂');
});
