'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const { attachCopyControl } = require('../src/message-renderer.js');
const settle = async () => { for (let index = 0; index < 3; index++) await new Promise(resolve => setImmediate(resolve)); };
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
function fixture() {
  const document = { activeElement: null }, copied = [], feedback = [], timers = new Map(); let timerId = 0;
  class Element {
    constructor(tag) { this.tagName = tag; this.ownerDocument = document; this.children = []; this.parentNode = null; this.attributes = {}; this.dataset = {}; this.listeners = {}; this.className = ''; this.value = ''; this.style = {}; this.text = ''; this.scrollTop = 0; this.scrollLeft = 0; this.hidden = false; this.disabled = false; }
    set textContent(value) { this.text = String(value); this.children = []; } get textContent() { return this.text + this.children.map(node => node.textContent).join(''); }
    get isConnected() { let current = this; while (current) { if (current === document.body) return true; current = current.parentNode; } return false; }
    get classList() { return { toggle: (value, on) => { const values = new Set(this.className.split(' ').filter(Boolean)); on ? values.add(value) : values.delete(value); this.className = [...values].join(' '); } }; }
    append(...nodes) { for (const node of nodes) { node.remove(); node.parentNode = this; this.children.push(node); } }
    remove() { if (this.parentNode) this.parentNode.children = this.parentNode.children.filter(node => node !== this); this.parentNode = null; if (document.activeElement === this) document.activeElement = document.body; }
    setAttribute(key, value) { this.attributes[key] = String(value); } getAttribute(key) { return this.attributes[key] ?? null; }
    addEventListener(type, handler) { (this.listeners[type] ||= []).push(handler); }
    emit(type, extra = {}) { const event = { preventDefault() { this.defaultPrevented = true; }, ...extra }; for (const handler of this.listeners[type] || []) handler(event); return event; }
    click() { if (!this.disabled) this.emit('click'); }
    focus(options) { document.activeElement = this; this.focusOptions = options; }
    select() { if (document.selectThrows) throw new Error('select failed'); this.selectionStart = 0; this.selectionEnd = this.value.length; }
    setSelectionRange(start, end, direction) { this.selectionStart = start; this.selectionEnd = end; this.selectionDirection = direction; }
  }
  document.createElement = tag => new Element(tag); document.body = new Element('body');
  const conversation = new Element('section'), article = new Element('article'), editor = new Element('textarea'), selected = new Element('span');
  editor.value = '保留草稿🙂与光标'; editor.setSelectionRange(2, 6, 'backward'); editor.scrollTop = 9; editor.scrollLeft = 3; conversation.scrollTop = 236; document.body.scrollTop = 11;
  document.body.append(conversation, editor); conversation.append(article); article.append(selected); editor.focus();
  const range = { startContainer: selected, endContainer: selected, cloneRange() { return { ...this }; } };
  const resetEditorSelection = () => { if (['textarea', 'input'].includes(document.activeElement?.tagName)) document.activeElement.setSelectionRange(0, 0, 'forward'); };
  const selection = { rangeCount: 1, anchorNode: selected, anchorOffset: 1, focusNode: selected, focusOffset: 4, getRangeAt: () => range,
    removeAllRanges() { resetEditorSelection(); this.rangeCount = 0; this.anchorNode = this.focusNode = null; }, addRange(value) { resetEditorSelection(); this.rangeCount++; this.anchorNode = value.startContainer; this.focusNode = value.endContainer; },
    setBaseAndExtent(anchor, start, focus, end) { resetEditorSelection(); this.rangeCount = 1; this.anchorNode = anchor; this.anchorOffset = start; this.focusNode = focus; this.focusOffset = end; } };
  const window = { navigator: { clipboard: { async writeText(value) { copied.push(value); }, readText() { throw new Error('Clipboard must never be read'); } } },
    getSelection: () => selection, scrollX: 7, scrollY: 51, scrollTo(x, y) { this.scrollX = x; this.scrollY = y; },
    setTimeout(fn) { timers.set(++timerId, fn); return timerId; }, clearTimeout(id) { timers.delete(id); } };
  document.getElementById = id => id === 'conversation' ? conversation : null;
  document.execCommand = action => { assert.equal(action, 'copy'); copied.push(document.activeElement.value); return true; };
  const options = patch => ({ document, window, text: '**原文**\n中文🙂', scopeKey: 'chat:message', onFeedback: value => feedback.push(value), ...patch });
  return { document, window, article, editor, conversation, selected, selection, copied, feedback, options, timers };
}

test('message copy writes the complete original Markdown including long Chinese and emoji without DOM labels', async () => {
  const env = fixture(), original = '\n# 标题🙂\n' + '**完整段落**中文🦉\n'.repeat(20000) + '```js\nconst x = 1;\n```\n';
  env.article.textContent = '作者 · 12:30 · 按钮不是原文'; const control = attachCopyControl(env.article, env.options({ text: original })); control.button.click(); await settle();
  assert.deepEqual(env.copied, [original]); assert.equal(control.button.dataset.copyState, 'copied'); assert.equal(env.document.activeElement, env.editor); assert.equal(env.conversation.scrollTop, 236);
});

test('an empty, whitespace-only or image-only message never overwrites the clipboard or claims success', async () => {
  const env = fixture(), control = attachCopyControl(env.article, env.options({ text: '' }));
  for (const value of ['', '  \n\t']) { control.update(env.options({ text: value })); control.button.emit('click'); await settle(); assert.equal(control.element.hidden, true); }
  assert.deepEqual(env.copied, []); assert.deepEqual(env.feedback, []);
});

test('legacy copy after unavailable or rejected Clipboard API restores editor, DOM selection and scrolling', async () => {
  for (const kind of ['missing', 'rejected']) {
    const env = fixture(); env.window.navigator.clipboard = kind === 'missing' ? undefined : { writeText: () => Promise.reject(new Error('permission denied')) };
    const before = env.editor.value;
    env.document.execCommand = () => { env.copied.push(env.document.activeElement.value); env.conversation.scrollTop = 0; env.document.body.scrollTop = 0; env.editor.scrollTop = 0; env.editor.scrollLeft = 0; env.window.scrollTo(0, 0); return true; };
    const control = attachCopyControl(env.article, env.options()); assert.equal(control.button.emit('pointerdown', { button: 0 }).defaultPrevented, true); control.button.click(); await settle();
    assert.deepEqual(env.copied, ['**原文**\n中文🙂']); assert.equal(env.document.activeElement, env.editor); assert.equal(env.editor.value, before); assert.deepEqual([env.editor.selectionStart, env.editor.selectionEnd, env.editor.selectionDirection], [2, 6, 'backward']);
    assert.equal(env.selection.anchorNode, env.selected); assert.equal(env.selection.focusNode, env.selected); assert.deepEqual([env.selection.anchorOffset, env.selection.focusOffset], [1, 4]);
    assert.deepEqual([env.conversation.scrollTop, env.document.body.scrollTop, env.editor.scrollTop, env.editor.scrollLeft, env.window.scrollX, env.window.scrollY], [236, 11, 9, 3, 7, 51]);
    assert.equal(env.document.body.children.filter(node => node.tagName === 'textarea').length, 1); assert.equal(control.button.dataset.copyState, 'copied');
  }
});

test('execCommand false, throwing or failed selection gives honest failure and restores temporary focus', async () => {
  for (const kind of ['false', 'throw', 'select']) {
    const env = fixture(); env.window.navigator.clipboard = undefined; env.document.selectThrows = kind === 'select';
    env.document.execCommand = () => { if (kind === 'throw') throw new Error('copy blocked'); return false; };
    const control = attachCopyControl(env.article, env.options()); control.button.click(); await settle();
    assert.equal(control.button.dataset.copyState, 'error'); assert.match(env.feedback[0], /复制失败/); assert.equal(env.document.activeElement, env.editor); assert.equal(env.document.body.children.filter(node => node.tagName === 'textarea').length, 1); assert.equal(env.copied.length, 0);
  }
});

test('legacy copy preserves a reading selection when the body rather than an editor has focus', async () => {
  const env = fixture(); env.document.body.focus(); env.window.navigator.clipboard = undefined;
  env.document.execCommand = () => { env.copied.push(env.document.activeElement.value); env.selection.removeAllRanges(); env.conversation.scrollTop = 0; return true; };
  const control = attachCopyControl(env.article, env.options()); control.button.click(); await settle();
  assert.equal(env.document.activeElement, env.document.body); assert.equal(env.selection.anchorNode, env.selected); assert.equal(env.selection.focusNode, env.selected);
  assert.deepEqual([env.selection.anchorOffset, env.selection.focusOffset], [1, 4]); assert.equal(env.conversation.scrollTop, 236); assert.equal(control.button.dataset.copyState, 'copied');
});

test('a stale document range cannot prevent the focused editor selection from being restored', async () => {
  const env = fixture(); env.window.navigator.clipboard = undefined;
  env.selection.setBaseAndExtent = () => { env.editor.setSelectionRange(0, 0, 'forward'); throw new Error('stale document selection'); };
  const control = attachCopyControl(env.article, env.options()); control.button.click(); await settle();
  assert.equal(env.document.activeElement, env.editor); assert.deepEqual([env.editor.selectionStart, env.editor.selectionEnd, env.editor.selectionDirection], [2, 6, 'backward']);
  assert.equal(env.conversation.scrollTop, 236); assert.equal(control.button.dataset.copyState, 'copied');
});

test('same-text scope changes reset pending and successful state, and ignore late old-message feedback', async () => {
  const env = fixture(), held = deferred(); let count = 0;
  env.window.navigator.clipboard.writeText = value => { env.copied.push(value); return ++count === 1 ? held.promise : Promise.resolve(); };
  const control = attachCopyControl(env.article, env.options()); control.button.click(); assert.equal(control.button.dataset.copyState, 'copying');
  control.update(env.options({ scopeKey: 'other:message' })); assert.equal(control.button.dataset.copyState, 'idle'); assert.equal(control.button.getAttribute('aria-busy'), 'false'); assert.equal(control.button.disabled, false);
  held.resolve(); await settle(); assert.equal(env.feedback.length, 0); control.button.click(); await settle(); assert.equal(control.button.dataset.copyState, 'copied');
  control.update(env.options({ scopeKey: 'third:message' })); assert.equal(control.button.dataset.copyState, 'idle');
});

test('live updates keep the button but use the newest text on each click', async () => {
  const env = fixture(), held = deferred(); let value = '前半段';
  env.window.navigator.clipboard.writeText = text => { env.copied.push(text); return held.promise; };
  const settings = env.options({ getText: () => value }), control = attachCopyControl(env.article, settings); control.button.click();
  value = '完整回答🙂\n```js\n42\n```'; assert.equal(attachCopyControl(env.article, { ...settings, text: value }).button, control.button); held.resolve(); await settle();
  assert.match(env.feedback[0], /点击时的内容/); env.window.navigator.clipboard.writeText = async text => env.copied.push(text); control.button.click(); await settle(); assert.deepEqual(env.copied, ['前半段', value]);
});

test('a late Clipboard rejection after leaving the source never starts a fallback or changes the new focus', async () => {
  const env = fixture(), held = deferred(); let active = true, fallbacks = 0;
  env.window.navigator.clipboard.writeText = () => held.promise; env.document.execCommand = () => { fallbacks++; return true; };
  const control = attachCopyControl(env.article, env.options({ isCurrent: () => active })); control.button.click(); active = false; held.reject(new Error('late denial')); await settle();
  assert.equal(fallbacks, 0); assert.equal(env.feedback.length, 0); assert.equal(env.document.activeElement, env.editor);
});

const { workbench, event, A, B } = require('./fixtures/workbench.cjs');
function clipboard(env, writeText) { env.context.window.navigator = { clipboard: { writeText } }; env.context.window.setTimeout = () => 1; env.context.window.clearTimeout = () => {}; }

test('actual workbench message controls copy incoming messages and remain usable offline and after reconnect', async t => {
  const env = await workbench(); t.after(() => env.stop()); const writes = []; clipboard(env, async value => writes.push(value));
  const id = A, initial = event(A, 1, '初始**原文**🙂'); env.history.set(id, [initial]); env.streams.at(-1).dispatch('transcript', initial); await env.settle();
  const originalButton = env.ids.conversation.querySelectorAll('.message-copy')[0]; originalButton.click(); await env.settle();
  const latest = event(A, 2, '最新中文🙂\n```js\nconst x = 42;\n```'); env.history.set(id, [initial, latest]); env.streams.at(-1).dispatch('transcript', latest); await env.settle();
  const latestButton = env.ids.conversation.querySelectorAll('.message-copy').at(-1); assert.notEqual(latestButton, originalButton); latestButton.click(); await env.settle();
  await env.input('保留草稿'); env.ids.prompt.focus(); env.ids.conversation.scrollTop = 31;
  await env.emit('aimix:pause'); latestButton.click(); await env.settle(); assert.equal(writes.at(-1), latest.text); assert.equal(env.ids.prompt.value, '保留草稿'); assert.equal(env.document.activeElement, env.ids.prompt); assert.equal(env.ids.conversation.scrollTop, 31);
  await env.emit('aimix:resume'); env.ids.conversation.querySelectorAll('.message-copy').at(-1).click(); await env.settle(); assert.deepEqual(writes, [initial.text, latest.text, latest.text, latest.text]); assert.equal(env.posts().length, 0);
});

test('workbench copy preserves JSON text and ignores feedback from a previous conversation', async t => {
  const env = await workbench(); t.after(() => env.stop()); const writes = []; clipboard(env, async value => writes.push(value));
  const json = '{"summary":"中文🙂","items":[],"warnings":[]}'; env.streams.at(-1).dispatch('transcript', event(A, 2, json)); await env.settle();
  env.ids.conversation.querySelectorAll('.message-copy').at(-1).click(); await env.settle(); assert.equal(writes.at(-1), json);
  const held = deferred(); clipboard(env, () => held.promise); env.ids.conversation.querySelectorAll('.message-copy').at(-1).click(); await env.choose(B); const feedback = env.ids.toast.textContent; held.resolve(); await env.settle(); assert.equal(env.ids.toast.textContent, feedback); assert.equal(env.posts().length, 0);
});
