'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { mount } = require('../src/ui-shell.js');

test('mobile left-to-right swipe opens navigation without consuming vertical scrolling, code scrolling or text selection', () => {
  for (const kind of ['horizontal', 'wrong-direction', 'vertical', 'code', 'selection', 'multitouch']) {
    const env = fixture({ mobile: true }); const shell = mount(env.document, env.window);
    const target = kind === 'code' ? env.element('pre') : env.conversation;
    if (kind === 'code') env.conversation.append(target);
    env.window.getSelection = () => kind === 'selection' ? 'selected text' : '';
    const start = { identifier: 1, clientX: 150, clientY: 200 }, end = { identifier: 1, clientX: kind === 'wrong-direction' ? 30 : 270, clientY: kind === 'vertical' ? 310 : 210 };
    const first = env.conversation.emit('touchstart', { target, touches: kind === 'multitouch' ? [start, { ...start, identifier: 2 }] : [start] });
    const move = env.conversation.emit('touchmove', { target, touches: [end] });
    env.conversation.emit('touchend', { target, changedTouches: [end] });
    assert.equal(env.toggle.getAttribute('aria-expanded'), kind === 'horizontal' ? 'true' : 'false', kind);
    assert.equal(first.defaultPrevented, false); assert.equal(move.defaultPrevented, false); shell.destroy();
  }
});

test('right-to-left swipe closes an open mobile drawer from its body, profile buttons and narrow scrim without a click', () => {
  for (const surface of ['nav', 'profile1', 'scrim']) {
    const env = fixture(); const shell = mount(env.document, env.window); shell.openNavigation();
    const target = env[surface], start = { identifier: 1, clientX: surface === 'scrim' ? 382 : 240, clientY: 200 };
    const end = { ...start, clientX: start.clientX - (surface === 'scrim' ? 30 : 120), clientY: 204 };
    const first = target.emit('touchstart', { touches: [start] });
    const move = target.emit('touchmove', { touches: [end] });
    const last = target.emit('touchend', { changedTouches: [end], touches: [] });
    assert.equal(first.defaultPrevented, false); assert.equal(move.defaultPrevented, false);
    assert.equal(last.defaultPrevented, true, 'suppress the touch-generated profile/action click');
    assert.equal(env.toggle.getAttribute('aria-expanded'), 'false', surface);
    assert.equal(env.pane.inert, false); assert.equal(env.nav.inert, true); assert.equal(env.scrim.hidden, true);
    assert.equal(env.document.activeElement, env.toggle); shell.destroy();
  }
});

test('drawer swipe ignores vertical, reverse, short, cancelled, multi-touch and desktop gestures', () => {
  for (const kind of ['vertical', 'reverse', 'short', 'cancel', 'multitouch', 'input', 'selection', 'desktop']) {
    const env = fixture(); const shell = mount(env.document, env.window); shell.openNavigation();
    const target = kind === 'input' ? env.element('input') : env.nav;
    if (kind === 'input') env.nav.append(target);
    env.window.getSelection = () => kind === 'selection' ? 'selected text' : '';
    const start = { identifier: 1, clientX: 180, clientY: 200 }, end = { identifier: 1,
      clientX: kind === 'reverse' ? 300 : kind === 'short' ? 160 : 60, clientY: kind === 'vertical' ? 320 : 204 };
    target.emit('touchstart', { touches: [start] });
    if (kind === 'desktop') env.resize(false);
    target.emit('touchmove', { touches: kind === 'multitouch' ? [end, { ...end, identifier: 2 }] : [end] });
    if (kind === 'cancel') target.emit('touchcancel');
    const last = target.emit('touchend', { changedTouches: [end], touches: [] });
    assert.equal(last.defaultPrevented, false, kind);
    assert.equal(env.nav.inert, false, kind);
    assert.equal(env.toggle.getAttribute('aria-expanded'), kind === 'desktop' ? 'false' : 'true', kind);
    shell.destroy();
  }
});

function fixture({ mobile = true, atBottom = true } = {}) {
  let geometryReads = 0;
  class Events {
    constructor() { this.handlers = new Map(); }
    addEventListener(type, listener, options) { const listeners = this.handlers.get(type) || []; listeners.push({ listener, capture: options === true || options?.capture === true }); this.handlers.set(type, listeners); }
    removeEventListener(type, listener, options) { const capture = options === true || options?.capture === true; this.handlers.set(type, (this.handlers.get(type) || []).filter((item) => item.listener !== listener || item.capture !== capture)); }
    emit(type, properties = {}) {
      const event = { type, target: this, defaultPrevented: false, stopped: false, immediateStopped: false, preventDefault() { this.defaultPrevented = true; }, stopPropagation() { this.stopped = true; }, stopImmediatePropagation() { this.immediateStopped = true; this.stopped = true; }, ...properties };
      const ancestors = [];
      for (let current = this.parentNode; current; current = current.parentNode) ancestors.push(current);
      event.composedPath = () => [this, ...ancestors];
      const deliver = (target, capture) => {
        event.currentTarget = target;
        for (const item of target.handlers?.get(type) || []) {
          if (item.capture === capture) item.listener(event);
          if (event.immediateStopped) break;
        }
      };
      for (const target of [...ancestors].reverse()) { deliver(target, true); if (event.stopped) return event; }
      deliver(this, true); deliver(this, false);
      if (!event.stopped && properties.bubbles !== false) for (const target of ancestors) { deliver(target, false); if (event.stopped) break; }
      return event;
    }
  }
  const document = new Events();
  const ids = new Map();
  class Element extends Events {
    constructor(tag = 'div', id = '') {
      super(); this.nodeType = 1; this.tagName = tag; this.id = id; this.children = []; this.parentNode = null; this.dataset = {}; this.attributes = {};
      this.className = ''; this.hidden = false; this.disabled = false; this.inert = false; this.displayNone = false; this.textContent = ''; this.clientWidth = 390; this.scrollWidth = 390; this.scrollLeft = 0; this.clientHeight = 300; this.scrollHeight = 1000; this.position = 0; this.layoutTop = null; this.layoutHeight = 100;
      if (id) ids.set(id, this);
    }
    get scrollTop() { return this.position; }
    set scrollTop(value) { this.position = Math.max(0, Math.min(value, this.scrollHeight - this.clientHeight)); }
    get isConnected() { return document.body === this || document.body?.contains(this); }
    get classList() {
      const tokens = () => new Set(this.className.split(/\s+/).filter(Boolean));
      return {
        contains: (name) => tokens().has(name),
        toggle: (name, enabled) => { const names = tokens(); const value = enabled ?? !names.has(name); value ? names.add(name) : names.delete(name); this.className = [...names].join(' '); return value; }
      };
    }
    append(...nodes) { for (const node of nodes) { node.parentNode = this; this.children.push(node); } }
    replaceChildren(...nodes) { for (const child of this.children) child.parentNode = null; this.children = []; this.append(...nodes); }
    contains(node) { for (let item = node; item; item = item.parentNode) if (item === this) return true; return false; }
    setAttribute(name, value) { this.attributes[name] = String(value); }
    getAttribute(name) { return this.attributes[name] ?? null; }
    hasAttribute(name) { return Object.hasOwn(this.attributes, name); }
    removeAttribute(name) { delete this.attributes[name]; }
    matches(selector) {
      if (selector.startsWith('.')) return this.classList.contains(selector.slice(1));
      if (selector === '[data-profile]') return this.dataset.profile !== undefined;
      if (selector === '[data-timeline-filter]') return this.dataset.timelineFilter !== undefined;
      if (selector === '[data-view]') return this.dataset.view !== undefined;
      if (selector === '[hidden]') return this.hidden || this.hasAttribute('hidden');
      if (selector === '[inert]') return this.inert || this.hasAttribute('inert');
      if (selector === '[tabindex]') return this.hasAttribute('tabindex');
      if (selector === 'a[href]') return this.tagName === 'a' && this.hasAttribute('href');
      const attribute = /^\[([^=]+)="([^"]*)"\]$/.exec(selector);
      if (attribute) return this.getAttribute(attribute[1]) === attribute[2];
      return selector === this.tagName;
    }
    closest(selectors) { const choices = selectors.split(',').map((item) => item.trim()); for (let node = this; node?.matches; node = node.parentNode) if (choices.some((selector) => node.matches(selector))) return node; return null; }
    querySelectorAll(selectors) { const choices = selectors.split(',').map((item) => item.trim()); return this.children.flatMap((node) => [ ...(choices.some((selector) => node.matches(selector)) ? [node] : []), ...node.querySelectorAll(selectors) ]); }
    getClientRects() { return this.hidden || this.displayNone || this.closest('[hidden]') ? [] : [{}]; }
    getBoundingClientRect() {
      if (this.id === 'conversation') return { top: 100, bottom: 100 + this.clientHeight, width: this.clientWidth, height: this.clientHeight };
      if (this.parentNode?.id === 'conversation') {
        geometryReads++;
        const top = 100 + (this.layoutTop ?? this.parentNode.children.indexOf(this) * 100) - this.parentNode.scrollTop;
        return { top, bottom: top + this.layoutHeight, width: this.parentNode.clientWidth, height: this.layoutHeight };
      }
      return { top: 0, bottom: 100, width: this.clientWidth, height: 100 };
    }
    focus(options) { document.activeElement = this; this.focusOptions = options; }
    click() { if (!this.disabled) return this.emit('click'); }
  }
  const element = (tag, id) => new Element(tag, id);
  const body = element('body'); document.body = body; body.parentNode = document;
  const toggle = element('button', 'workspace-toggle');
  const nav = element('aside', 'workspace-nav');
  const close = element('button', 'workspace-close');
  const profile1 = element('button'); profile1.dataset.profile = 'codex-local';
  const profile2 = element('button'); profile2.dataset.profile = 'lab-claude';
  nav.append(close, profile1, profile2);
  const pane = element('main', 'session-pane');
  const viewText = element('button'); viewText.dataset.view = 'text';
  const viewWindow = element('button'); viewWindow.dataset.view = 'window';
  const filters = element('div', 'timeline-filters');
  const filterButtons = ['all', 'messages', 'activities'].map((value) => { const node = element('button'); node.dataset.timelineFilter = value; return node; });
  filters.append(...filterButtons);
  const wrap = element('div', 'conversation-wrap');
  const conversation = element('section', 'conversation'); conversation.dataset.profile = 'codex-local'; conversation.className = 'conversation'; conversation.scrollTop = atBottom ? 700 : 200;
  const jump = element('button', 'jump-latest');
  const preview = element('section', 'window-preview'); preview.hidden = true;
  wrap.append(conversation, preview, jump); pane.append(viewText, viewWindow, filters, wrap);
  const scrim = element('button', 'sidebar-scrim');
  body.append(toggle, nav, pane, scrim);
  document.getElementById = (id) => ids.get(id) || null;
  document.querySelectorAll = selectors => body.querySelectorAll(selectors);
  document.activeElement = toggle;
  const media = new Events(); media.matches = mobile;
  const motion = new Events(); motion.matches = false;
  const frames = new Map(); let frameId = 0;
  const timers = new Map(); let timerId = 0;
  const observers = [];
  const resizeObservers = [];
  const window = new Events();
  window.innerWidth = mobile ? 390 : 1200;
  window.matchMedia = query => /prefers-reduced-motion/.test(String(query)) ? motion : media;
  window.setTimeout = (fn, delay) => { const id = ++timerId; timers.set(id, { fn, delay }); return id; };
  window.clearTimeout = id => { timers.delete(id); };
  window.getComputedStyle = node => ({ overflowX: node.overflowX || 'auto', direction: node.direction || 'ltr' });
  window.requestAnimationFrame = (fn) => { const id = ++frameId; frames.set(id, fn); return id; };
  window.cancelAnimationFrame = (id) => frames.delete(id);
  window.MutationObserver = class {
    constructor(callback) { this.callback = callback; this.disconnected = false; observers.push(this); }
    observe(target, options) { this.target = target; this.options = options; }
    disconnect() { this.disconnected = true; }
    fire(records) { if (!this.disconnected) this.callback(records); }
  };
  window.ResizeObserver = class {
    constructor(callback) { this.callback = callback; this.disconnected = false; resizeObservers.push(this); }
    observe(target) { this.target = target; }
    disconnect() { this.disconnected = true; }
    fire() { if (!this.disconnected) this.callback([{ target: this.target }]); }
  };
  function flushFrames() { const current = [...frames.values()]; frames.clear(); current.forEach((callback) => callback()); }
  function runTimers() { const current = [...timers.values()]; timers.clear(); current.forEach((timer) => timer.fn()); }
  function resize(value) { media.matches = value; window.innerWidth = value ? 390 : 1200; media.emit('change', { bubbles: false }); window.emit('resize', { bubbles: false }); }
  function row(kind = 'message') { const node = element(kind === 'activity-card' ? 'details' : 'article'); node.className = kind; conversation.append(node); return node; }
  return { document, window, element, body, toggle, nav, close, profile1, profile2, pane, filters, filterButtons, conversation, preview, viewText, viewWindow, jump, scrim, media, motion, timers, observers, resizeObservers, flushFrames, runTimers, resize, row, geometryReads: () => geometryReads, resetGeometryReads: () => { geometryReads = 0; } };
}

function screenViews(env, { hiddenGeometry = false } = {}) {
  env.conversation.dataset.profile = 'claude-moss';
  env.preview.dataset.profile = 'claude-moss';
  env.preview.dataset.screenIdentity = 'claude-moss:instance:conversation';
  env.preview.className = 'screen-mode';
  const text = env.element('pre', 'screen-text'), read = env.element('button', 'screen-read');
  env.preview.append(text, read);
  const calls = { window: 0, text: 0, read: 0 }, geometry = { height: env.conversation.clientHeight, scrollHeight: env.conversation.scrollHeight };
  read.addEventListener('click', () => { calls.read++; });
  env.viewWindow.addEventListener('click', () => {
    calls.window++; env.conversation.hidden = true; env.preview.hidden = false;
    if (hiddenGeometry) { env.conversation.clientHeight = 0; env.conversation.scrollHeight = 0; env.conversation.scrollTop = 0; env.conversation.emit('scroll'); }
  });
  env.viewText.addEventListener('click', () => {
    calls.text++; env.conversation.hidden = false; env.preview.hidden = true;
    if (hiddenGeometry) { env.conversation.clientHeight = geometry.height; env.conversation.scrollHeight = geometry.scrollHeight; }
  });
  return { text, read, calls, geometry };
}

function swipe(target, dx, dy = 4, { move, end, cancel = false } = {}) {
  const first = { identifier: 1, clientX: dx > 0 ? 100 : 280, clientY: 200 };
  const last = { ...first, clientX: first.clientX + dx, clientY: first.clientY + dy };
  const start = target.emit('touchstart', { touches: [first] });
  const moved = target.emit('touchmove', { touches: move || [last] });
  if (cancel) target.emit('touchcancel');
  const finished = target.emit('touchend', { touches: [], changedTouches: end || [last] });
  return { start, moved, finished };
}

test('Claude left swipe opens its snapshot and right swipe on snapshot text returns without reading or opening navigation', () => {
  const env = fixture({ atBottom: false }), views = screenViews(env), shell = mount(env.document, env.window);
  env.flushFrames(); const focused = env.document.activeElement;
  const entered = swipe(env.conversation, -120);
  assert.equal(env.preview.hidden, false); assert.equal(env.conversation.hidden, true);
  assert.equal(entered.start.defaultPrevented, false); assert.equal(entered.moved.defaultPrevented, false); assert.equal(entered.finished.defaultPrevented, true);
  const returned = swipe(views.text, 120);
  assert.equal(returned.finished.defaultPrevented, true); assert.equal(env.conversation.hidden, false); assert.equal(env.preview.hidden, true);
  assert.deepEqual(views.calls, { window: 1, text: 1, read: 0 });
  assert.equal(env.toggle.getAttribute('aria-expanded'), 'false'); assert.equal(env.document.activeElement, focused);
  assert.equal(env.conversation.scrollTop, 200);
  swipe(env.conversation, 120);
  assert.equal(env.toggle.getAttribute('aria-expanded'), 'true', 'the original timeline right-swipe still opens the sidebar');
  shell.destroy();
});

test('activity summaries, preview text, links and content buttons support swipes without activating their clicks', () => {
  for (const mode of ['text', 'window']) for (const tag of ['summary', 'a', 'button', 'role-button', 'label']) {
    const env = fixture(), views = screenViews(env), shell = mount(env.document, env.window);
    if (mode === 'window') env.viewWindow.click();
    const action = env.element(tag === 'role-button' ? 'div' : tag), child = env.element('span');
    if (tag === 'role-button') action.setAttribute('role', 'button');
    action.append(child); (mode === 'text' ? env.conversation : env.preview).append(action);
    let clicks = 0; action.addEventListener('click', () => { clicks++; });
    const result = swipe(child, mode === 'text' ? -60 : 60, 15);
    assert.equal(result.finished.defaultPrevented, true, `${mode}/${tag}`);
    assert.equal(mode === 'text' ? views.calls.window : views.calls.text, 1);
    const compatibility = child.emit('click', { detail: 1, clientX: mode === 'text' ? 220 : 160, clientY: 215, sourceCapabilities: { firesTouchEvents: true } });
    assert.equal(compatibility.defaultPrevented, true); assert.equal(clicks, 0, `${mode}/${tag}: no accidental activation`);
    assert.equal(views.calls.read, 0); shell.destroy();
  }
});

test('short taps and keyboard clicks keep their original action and a new touch is never swallowed by an earlier swipe', () => {
  for (const tag of ['summary', 'a', 'button']) {
    const env = fixture(), views = screenViews(env), shell = mount(env.document, env.window);
    const action = env.element(tag); env.conversation.append(action);
    let clicks = 0; action.addEventListener('click', () => { clicks++; });
    assert.equal(swipe(action, -12, 2).finished.defaultPrevented, false);
    assert.equal(action.emit('click', { detail: 1 }).defaultPrevented, false);
    assert.equal(clicks, 1); assert.equal(views.calls.window, 0);
    swipe(action, -60, 15);
    assert.equal(action.emit('click', { detail: 0 }).defaultPrevented, false, 'keyboard and programmatic clicks are not touch compatibility events');
    assert.equal(clicks, 2);
    const point = { identifier: 2, clientX: 160, clientY: 215 };
    views.read.emit('touchstart', { touches: [point] });
    views.read.emit('touchend', { touches: [], changedTouches: [point] });
    assert.equal(views.read.emit('click', { detail: 1, clientX: 160, clientY: 215 }).defaultPrevented, false);
    assert.equal(views.calls.read, 1, 'a subsequent explicit read tap remains available');
    shell.destroy();
  }
});

test('a compatibility click retargeted into the newly shown pane cannot accidentally read a snapshot', () => {
  const env = fixture(), views = screenViews(env), shell = mount(env.document, env.window);
  const action = env.element('summary'); env.conversation.append(action);
  swipe(action, -60, 15);
  const compatibility = views.read.emit('click', { detail: 1, clientX: 220, clientY: 215, sourceCapabilities: { firesTouchEvents: true } });
  assert.equal(compatibility.defaultPrevented, true); assert.equal(views.calls.read, 0); assert.equal(views.calls.window, 1);
  shell.destroy();
});

test('short horizontal gestures complete at 56px while small movements and vertical intent stay native', () => {
  for (const [dx, dy, expected] of [[56, 15, true], [60, 15, true], [60, 25, true], [80, 25, true], [40, 2, false], [55, 2, false], [60, 35, false], [60, 40, false], [30, 90, false]]) {
    const env = fixture(), views = screenViews(env), shell = mount(env.document, env.window);
    const result = swipe(env.conversation, -dx, dy);
    assert.equal(result.finished.defaultPrevented, expected, `${dx}/${dy}`);
    assert.equal(views.calls.window, expected ? 1 : 0); shell.destroy();
  }
});

test('composer and footer controls remain outside view swipe surfaces', () => {
  const env = fixture(), views = screenViews(env), shell = mount(env.document, env.window);
  const action = env.element('button'); env.pane.append(action);
  assert.equal(swipe(action, -120).finished.defaultPrevented, false);
  assert.equal(views.calls.window, 0); shell.destroy();
});

test('streamed preview replacement preserves a gesture only within its original stable card and conversation', () => {
  for (const kind of ['preview-update', 'card-removed', 'new-profile', 'new-conversation', 'destroy']) {
    const env = fixture(), views = screenViews(env), shell = mount(env.document, env.window);
    const card = env.row('activity-card'), summary = env.element('summary'), preview = env.element('span'), text = env.element('span');
    card.append(summary); summary.append(preview); preview.append(text);
    let toggles = 0; summary.addEventListener('click', () => { toggles++; });
    const first = { identifier: 1, clientX: 280, clientY: 200 }, last = { ...first, clientX: 220, clientY: 215 };
    text.emit('touchstart', { touches: [first] });
    preview.replaceChildren(env.element('span'));
    if (kind === 'card-removed') env.conversation.replaceChildren();
    if (kind === 'new-profile') env.conversation.dataset.profile = 'other-profile';
    if (kind === 'new-conversation') env.preview.dataset.screenIdentity = 'other-conversation';
    if (kind === 'destroy') shell.destroy();
    // Native touch events may continue at the detached original text node.
    text.emit('touchmove', { touches: [last] });
    const end = text.emit('touchend', { touches: [], changedTouches: [last] });
    assert.equal(views.calls.window, kind === 'preview-update' ? 1 : 0, kind);
    assert.equal(end.defaultPrevented, kind === 'preview-update', kind);
    assert.equal((text.handlers.get('touchmove') || []).length, 0, 'temporary listeners released');
    if (kind === 'preview-update') {
      summary.emit('click', { detail: 1, clientX: 220, clientY: 215 });
      assert.equal(toggles, 0);
    }
    shell.destroy();
  }
});

test('short, cancelled and multi-touch gestures on a detached preview always release touch reading state', () => {
  for (const kind of ['short', 'cancel', 'move-cancel', 'multitouch']) {
    const env = fixture(), views = screenViews(env), shell = mount(env.document, env.window); env.flushFrames();
    const card = env.row('activity-card'), preview = env.element('span'), text = env.element('span');
    card.append(preview); preview.append(text);
    const first = { identifier: 1, clientX: 280, clientY: 200 };
    text.emit('touchstart', { touches: [first] });
    assert.equal(env.conversation.aimixScroll.isFollowing(), false);
    preview.replaceChildren(env.element('span'));
    if (kind === 'multitouch') {
      const outside = env.element('textarea'); env.pane.append(outside);
      const second = { identifier: 2, clientX: 150, clientY: 600 };
      outside.emit('touchstart', { touches: [first, second] });
      outside.emit('touchend', { touches: [first], changedTouches: [second] });
      assert.equal(env.conversation.aimixScroll.isFollowing(), false, 'the first finger is still active');
    }
    const last = { ...first, clientX: 270, clientY: kind === 'move-cancel' ? 230 : 202 };
    text.emit('touchmove', { touches: [last] });
    text.emit(kind === 'cancel' ? 'touchcancel' : 'touchend', { touches: [], changedTouches: [last] });
    assert.equal(env.conversation.aimixScroll.isFollowing(), true, kind);
    assert.equal(views.calls.window, 0); assert.equal((text.handlers.get('touchend') || []).length, 0);
    assert.equal((text.handlers.get('touchcancel') || []).length, 0);
    shell.destroy();
  }
});

test('view swipes leave available native horizontal scrolling alone and only switch at the matching edge', () => {
  for (const view of ['text', 'window']) for (const atEdge of [false, true]) for (const tag of ['pre', 'table']) {
    const env = fixture(), views = screenViews(env), shell = mount(env.document, env.window);
    const target = tag === 'pre' && view === 'window' ? views.text : env.element(tag);
    if (target !== views.text) (view === 'text' ? env.conversation : env.preview).append(target);
    target.scrollWidth = 800; target.clientWidth = 390;
    if (view === 'window') { env.viewWindow.click(); target.scrollLeft = atEdge ? 0 : 180; }
    else target.scrollLeft = atEdge ? 410 : 180;
    const before = views.calls[view === 'window' ? 'text' : 'window'];
    const result = swipe(target, view === 'window' ? 120 : -120);
    assert.equal(views.calls[view === 'window' ? 'text' : 'window'] - before, atEdge ? 1 : 0, `${view}/${tag}/${atEdge}`);
    assert.equal(result.finished.defaultPrevented, atEdge);
    assert.equal(env.toggle.getAttribute('aria-expanded'), 'false'); assert.equal(views.calls.read, 0);
    shell.destroy();
  }
});

test('snapshot view swipes ignore controls, dialogs, selection, vertical movement, multi-touch and changed contexts', () => {
  const kinds = ['input', 'textarea', 'select', 'editable', 'plaintext-editor', 'slider', 'dialog-target', 'open-dialog', 'selection', 'space-selection', 'vertical',
    'vertical-first', 'multitouch', 'cancel', 'short', 'reverse', 'scrolling', 'unavailable', 'hidden-button', 'disabled-button', 'profile-change', 'identity-change', 'detached'];
  for (const kind of kinds) {
    const env = fixture(), views = screenViews(env), shell = mount(env.document, env.window); env.viewWindow.click();
    let target = views.text;
    if (['input', 'textarea', 'select', 'editable', 'plaintext-editor', 'slider', 'dialog-target'].includes(kind)) {
      target = env.element(['editable', 'plaintext-editor', 'slider'].includes(kind) ? 'div' : kind === 'dialog-target' ? 'dialog' : kind); env.preview.append(target);
      if (kind === 'editable') target.setAttribute('contenteditable', 'true');
      if (kind === 'plaintext-editor') target.isContentEditable = true;
      if (kind === 'slider') target.setAttribute('role', 'slider');
    }
    if (kind === 'open-dialog') { const dialog = env.element('dialog'); dialog.open = true; env.body.append(dialog); }
    env.window.getSelection = () => kind === 'selection' ? 'selected text' : kind === 'space-selection' ? '   ' : '';
    if (kind === 'unavailable') env.preview.className = '';
    if (kind === 'hidden-button') env.viewWindow.hidden = true;
    if (kind === 'disabled-button') env.viewWindow.disabled = true;
    const first = { identifier: 1, clientX: 100, clientY: 200 };
    const last = { ...first, clientX: kind === 'reverse' ? 0 : kind === 'short' ? 140 : 220, clientY: kind === 'vertical' ? 320 : 204 };
    target.emit('touchstart', { touches: [first] });
    if (kind === 'profile-change') env.conversation.dataset.profile = 'another-window';
    if (kind === 'identity-change') env.preview.dataset.screenIdentity = 'new-conversation';
    if (kind === 'scrolling') target.scrollTop = 10;
    if (kind === 'detached') env.preview.replaceChildren();
    if (kind === 'vertical-first') target.emit('touchmove', { touches: [{ ...first, clientX: 101, clientY: 225 }] });
    target.emit('touchmove', { touches: kind === 'multitouch' ? [last, { ...last, identifier: 2 }] : [last] });
    if (kind === 'cancel') target.emit('touchcancel');
    const result = target.emit('touchend', { touches: [], changedTouches: [last] });
    assert.equal(views.calls.text, 0, kind); assert.equal(result.defaultPrevented, false, kind);
    assert.equal(env.toggle.getAttribute('aria-expanded'), 'false', kind); shell.destroy();
  }
});

test('wide unfolded and landscape layouts keep touch view switching while mouse drags and desktop navigation stay unchanged', () => {
  const env = fixture({ mobile: false }), views = screenViews(env), shell = mount(env.document, env.window);
  for (const type of ['mousedown', 'mousemove', 'mouseup', 'pointerdown', 'pointermove', 'pointerup']) env.conversation.emit(type, { pointerType: 'mouse', clientX: 100, clientY: 200 });
  assert.equal(views.calls.window, 0);
  assert.equal(swipe(env.conversation, -120).finished.defaultPrevented, true);
  assert.equal(env.preview.hidden, false);
  assert.equal(swipe(views.text, 120).finished.defaultPrevented, true);
  assert.equal(env.conversation.hidden, false); assert.equal(env.toggle.getAttribute('aria-expanded'), 'false');
  assert.equal(env.nav.inert, false); assert.deepEqual(views.calls, { window: 1, text: 1, read: 0 });
  shell.destroy();
});

test('a second finger outside the swiped surface cancels the gesture even when it lifts before the first finger moves', () => {
  for (const source of ['conversation', 'preview']) {
    const env = fixture(), views = screenViews(env), shell = mount(env.document, env.window);
    if (source === 'preview') env.viewWindow.click();
    const target = source === 'preview' ? views.text : env.conversation;
    const input = env.element('textarea'); env.pane.append(input);
    const first = { identifier: 1, clientX: 180, clientY: 200 }, second = { identifier: 2, clientX: 150, clientY: 600 };
    target.emit('touchstart', { touches: [first] });
    input.emit('touchstart', { touches: [first, second] });
    input.emit('touchend', { touches: [first], changedTouches: [second] });
    const last = { ...first, clientX: source === 'preview' ? 300 : 60 };
    target.emit('touchmove', { touches: [last] });
    const end = target.emit('touchend', { touches: [], changedTouches: [last] });
    assert.equal(end.defaultPrevented, false); assert.equal(views.calls.text, 0);
    assert.equal(views.calls.window, source === 'preview' ? 1 : 0); assert.equal(env.toggle.getAttribute('aria-expanded'), 'false');
    shell.destroy();
  }
});

test('button and swipe roundtrips preserve reading intent even when hidden layout resets geometry and messages arrive', () => {
  for (const atBottom of [false, true]) for (const method of ['swipe', 'button']) {
    const env = fixture({ atBottom }), views = screenViews(env, { hiddenGeometry: true }), shell = mount(env.document, env.window);
    env.flushFrames();
    if (method === 'swipe') swipe(env.conversation, -120); else env.viewWindow.click();
    const row = env.row(); views.geometry.scrollHeight = 1400;
    env.observers[0].fire([{ type: 'childList', target: env.conversation, addedNodes: [row] }]); env.flushFrames();
    assert.equal(env.conversation.aimixScroll.isFollowing(), atBottom, `${method}/${atBottom}: hidden state`);
    if (method === 'swipe') swipe(views.text, 120); else env.viewText.click();
    env.flushFrames();
    assert.equal(env.conversation.scrollTop, atBottom ? 1100 : 200, `${method}/${atBottom}`);
    assert.equal(env.conversation.aimixScroll.isFollowing(), atBottom); assert.equal(views.calls.read, 0);
    shell.destroy();
  }
});

test('mobile navigation restores focus, traps Tab, closes with Escape and releases inert', () => {
  const env = fixture();
  env.nav.setAttribute('role', 'complementary');
  const shell = mount(env.document, env.window);
  env.flushFrames();
  assert.equal(env.nav.inert, true);
  assert.equal(env.pane.inert, false);
  assert.equal(env.toggle.getAttribute('aria-expanded'), 'false');
  env.toggle.emit('click');
  assert.equal(env.body.classList.contains('nav-open'), true);
  assert.equal(env.nav.inert, false);
  assert.equal(env.pane.inert, true);
  assert.equal(env.scrim.hidden, false);
  assert.equal(env.document.activeElement, env.close);
  assert.equal(env.nav.getAttribute('role'), 'dialog');
  assert.equal(env.nav.getAttribute('aria-modal'), 'true');
  const backwards = env.document.emit('keydown', { key: 'Tab', shiftKey: true });
  assert.equal(backwards.defaultPrevented, true);
  assert.equal(env.document.activeElement, env.profile2);
  const forwards = env.document.emit('keydown', { key: 'Tab' });
  assert.equal(forwards.defaultPrevented, true);
  assert.equal(env.document.activeElement, env.close);
  env.document.emit('keydown', { key: 'Escape' });
  assert.equal(env.document.activeElement, env.toggle);
  assert.equal(env.document.activeElement.focusOptions.preventScroll, true);
  assert.equal(env.body.classList.contains('nav-open'), false);
  assert.equal(env.nav.inert, true);
  assert.equal(env.pane.inert, false);
  assert.equal(env.scrim.hidden, true);
  assert.equal(env.nav.getAttribute('role'), 'complementary');
  assert.equal(env.nav.getAttribute('aria-modal'), null);
  shell.destroy();
});

test('delegated dynamic profile selection, scrim and close button dismiss mobile navigation', () => {
  const env = fixture();
  const shell = mount(env.document, env.window);
  const dynamic = env.element('button'); dynamic.dataset.profile = 'pal-cli-lab';
  const child = env.element('span'); dynamic.append(child); env.nav.append(dynamic);
  env.toggle.emit('click'); child.emit('click');
  assert.equal(env.toggle.getAttribute('aria-expanded'), 'false');
  env.toggle.emit('click'); env.scrim.emit('click');
  assert.equal(env.toggle.getAttribute('aria-expanded'), 'false');
  env.toggle.emit('click'); env.close.emit('click');
  assert.equal(env.toggle.getAttribute('aria-expanded'), 'false');
  dynamic.disabled = true;
  env.toggle.emit('click'); child.emit('click');
  assert.equal(env.toggle.getAttribute('aria-expanded'), 'true');
  shell.destroy();
});

test('a window selection that redraws its sidebar row still dismisses the drawer and releases the composer', () => {
  const env = fixture();
  const shell = mount(env.document, env.window);
  const group = env.element('section');
  const row = env.element('button'); row.dataset.profile = 'claude-moss--' + 'a'.repeat(24);
  const label = env.element('strong'); row.append(label); group.append(row); env.nav.append(group);
  row.addEventListener('click', () => { const updated = env.element('button'); updated.dataset.profile = row.dataset.profile; group.replaceChildren(updated); });
  env.toggle.emit('click');
  assert.equal(env.pane.inert, true);
  label.emit('click');
  assert.equal(env.nav.contains(row), false, 'the selected row was replaced before delegation');
  assert.equal(env.toggle.getAttribute('aria-expanded'), 'false');
  assert.equal(env.pane.inert, false);
  assert.equal(env.scrim.hidden, true);
  assert.equal(env.document.activeElement, env.toggle);
  shell.destroy();
});

test('selecting a conversation or dismissing the drawer never restores the mobile text editor', () => {
  for (const method of ['profile', 'close', 'scrim', 'escape', 'swipe', 'api']) {
    const env = fixture(); const shell = mount(env.document, env.window);
    const editor = env.element('textarea', 'prompt'); editor.value = '保留我的草稿'; env.pane.append(editor); editor.focus();
    shell.openNavigation();
    if (method === 'profile') env.profile2.emit('click');
    if (method === 'close') env.close.emit('click');
    if (method === 'scrim') env.scrim.emit('click');
    if (method === 'escape') env.document.emit('keydown', { key: 'Escape' });
    if (method === 'api') shell.closeNavigation();
    if (method === 'swipe') {
      const start = { identifier: 1, clientX: 240, clientY: 200 }, end = { ...start, clientX: 100 };
      env.nav.emit('touchstart', { touches: [start] }); env.nav.emit('touchmove', { touches: [end] });
      env.nav.emit('touchend', { changedTouches: [end], touches: [] });
    }
    assert.equal(env.document.activeElement, env.toggle, method);
    assert.equal(env.toggle.getAttribute('aria-expanded'), 'false', method);
    assert.equal(env.pane.inert, false, method); assert.equal(editor.value, '保留我的草稿', method);
    editor.focus(); assert.equal(env.document.activeElement, editor, 'explicit input remains available'); shell.destroy();
  }
});

test('drawer focus restoration skips all text entry controls but preserves button keyboard navigation', () => {
  for (const kind of ['input', 'select', 'contenteditable', 'textbox', 'button']) {
    const env = fixture(); const shell = mount(env.document, env.window);
    const target = env.element(['contenteditable', 'textbox'].includes(kind) ? 'div' : kind); env.pane.append(target);
    if (kind === 'contenteditable') target.isContentEditable = true;
    if (kind === 'textbox') target.setAttribute('role', 'textbox');
    target.focus(); shell.openNavigation(); shell.closeNavigation();
    assert.equal(env.document.activeElement, kind === 'button' ? target : env.toggle, kind);
    shell.destroy();
  }
});

test('desktop resize removes modal state and disables focus trapping; mobile close is inert', () => {
  const env = fixture();
  const shell = mount(env.document, env.window);
  env.toggle.emit('click');
  env.close.displayNone = true;
  env.resize(false);
  assert.equal(env.nav.inert, false);
  assert.equal(env.pane.inert, false);
  assert.equal(env.body.classList.contains('nav-open'), false);
  assert.equal(env.scrim.hidden, true);
  assert.equal(env.document.activeElement, env.profile1);
  assert.equal(env.nav.getAttribute('role'), null);
  assert.equal(env.nav.getAttribute('aria-modal'), null);
  assert.equal(env.document.emit('keydown', { key: 'Tab', shiftKey: true }).defaultPrevented, false);
  env.toggle.emit('click');
  assert.equal(env.body.classList.contains('nav-open'), false);
  env.resize(true);
  assert.equal(env.nav.inert, true);
  assert.equal(env.document.activeElement, env.toggle);
  shell.destroy();
});

test('timeline filters are local dataset changes that preserve nodes, expanded cards and reading position', () => {
  const env = fixture({ atBottom: false });
  const message = env.row(); const activity = env.row('activity-card'); activity.open = true;
  const shell = mount(env.document, env.window);
  env.flushFrames();
  const child = env.element('span'); env.filterButtons[2].append(child); child.emit('click');
  env.flushFrames();
  assert.equal(env.conversation.dataset.filter, 'activities');
  assert.deepEqual(env.filterButtons.map((button) => button.getAttribute('aria-pressed')), ['false', 'false', 'true']);
  assert.equal(env.conversation.children[0], message);
  assert.equal(env.conversation.children[1], activity);
  assert.equal(activity.open, true);
  assert.equal(env.conversation.scrollTop, 200);
  shell.setFilter('untrusted-filter');
  assert.equal(env.conversation.dataset.filter, 'activities');
  shell.destroy();
});

test('unread updates count rows once per batch without stealing historical scroll, and jump resumes following', () => {
  const env = fixture();
  const shell = mount(env.document, env.window);
  env.flushFrames();
  assert.equal(env.jump.hidden, true);
  env.conversation.scrollTop = 200; env.conversation.emit('scroll');
  const message = env.row(); env.conversation.scrollHeight = 1200;
  env.observers[0].fire([{ type: 'childList', target: env.conversation, addedNodes: [message] }]);
  env.flushFrames();
  assert.equal(env.conversation.scrollTop, 200);
  assert.equal(env.jump.textContent, '回到最新 · 1 条更新');
  const card = env.row('activity-card');
  const status = env.element('span'); const detail = env.element('div'); card.append(status, detail);
  env.observers[0].fire([{ type: 'childList', target: status, addedNodes: [] }, { type: 'childList', target: detail, addedNodes: [] }]);
  env.flushFrames();
  assert.equal(env.jump.textContent, '回到最新 · 2 条更新');
  assert.equal(env.conversation.scrollTop, 200);
  env.jump.emit('click');
  assert.equal(env.conversation.scrollTop, 900);
  assert.equal(env.jump.hidden, true);
  const next = env.row(); env.conversation.scrollHeight = 1400;
  env.observers[0].fire([{ type: 'childList', target: env.conversation, addedNodes: [next] }]);
  env.flushFrames();
  assert.equal(env.conversation.scrollTop, 1100);
  assert.equal(env.jump.hidden, true);
  shell.destroy();
});

test('the copy button feedback in a historical message is not counted as an update, a real change still is', () => {
  const env = fixture();
  const shell = mount(env.document, env.window); env.flushFrames();
  env.conversation.scrollTop = 200; env.conversation.emit('scroll');
  const message = env.row(), control = env.element('div'), feedback = env.element('span');
  control.className = 'message-copy-control'; control.append(feedback); message.append(control);
  // Copying shows "已复制" and clears it two seconds later.
  env.observers[0].fire([{ type: 'childList', target: feedback, addedNodes: [] }]); env.flushFrames();
  env.observers[0].fire([{ type: 'childList', target: feedback, addedNodes: [] }]); env.flushFrames();
  assert.equal(env.jump.textContent, '回到最新');
  const body = env.element('p'); message.append(body);
  env.observers[0].fire([{ type: 'childList', target: body, addedNodes: [] }]); env.flushFrames();
  assert.equal(env.jump.textContent, '回到最新 · 1 条更新');
  shell.destroy();
});

test('lifting one finger of a pinch keeps reading paused until the last finger lifts', () => {
  const env = fixture();
  env.conversation.aimixTimeline = { resumeLatest() { return false; } };
  const shell = mount(env.document, env.window); env.flushFrames();
  const first = { identifier: 1, clientX: 180, clientY: 240 }, second = { identifier: 2, clientX: 220, clientY: 300 };
  env.conversation.emit('touchstart', { touches: [first] });
  env.conversation.emit('touchstart', { touches: [first, second] });
  // The first finger lifts while the second is still down; replies keep arriving.
  env.conversation.emit('touchend', { touches: [second], changedTouches: [first] });
  env.row(); env.conversation.scrollHeight = 1400;
  env.observers[0].fire([{ type: 'childList', target: env.conversation, addedNodes: [env.conversation.children.at(-1)] }]);
  env.flushFrames();
  assert.equal(env.conversation.aimixScroll.isFollowing(), false, 'still paused while a finger is down');
  assert.equal(env.conversation.scrollTop, 700, 'the view did not move under the remaining finger');
  env.conversation.emit('touchend', { touches: [], changedTouches: [second] }); env.flushFrames();
  assert.equal(env.conversation.scrollTop, 700, 'a pinch is not a tap: the view stays where it was read');
  shell.destroy();
});

test('scrolling upward before a scheduled follow cancels the jump; profile change clears unread', () => {
  const env = fixture();
  const shell = mount(env.document, env.window);
  env.flushFrames();
  const next = env.row(); env.conversation.scrollHeight = 1400;
  env.observers[0].fire([{ type: 'childList', target: env.conversation, addedNodes: [next] }]);
  env.conversation.scrollTop = 100; env.conversation.emit('scroll');
  env.flushFrames();
  assert.equal(env.conversation.scrollTop, 100);
  assert.match(env.jump.textContent, /1 条更新/);
  env.conversation.dataset.profile = 'lab-claude';
  env.observers[0].fire([{ type: 'attributes', target: env.conversation, attributeName: 'data-profile' }]);
  env.flushFrames();
  assert.equal(env.conversation.scrollTop, 1100);
  assert.equal(env.jump.hidden, true);
  shell.destroy();
});

test('small history scrolls escape the bottom immediately, including after returning to latest', () => {
  const env = fixture();
  const shell = mount(env.document, env.window);
  env.flushFrames();
  for (let attempt = 1; attempt <= 6; attempt++) {
    const expected = 700 - attempt * 12;
    env.conversation.scrollTop = expected;
    env.conversation.emit('scroll');
    env.flushFrames();
    assert.equal(env.conversation.scrollTop, expected, 'a shallow scroll must not be pulled back to the bottom');
  }
  assert.equal(env.jump.hidden, false);
  env.conversation.scrollTop = 700;
  env.conversation.emit('scroll'); env.flushFrames();
  const next = env.row(); env.conversation.scrollHeight = 1200;
  env.observers[0].fire([{ type: 'childList', target: env.conversation, addedNodes: [next] }]);
  env.flushFrames();
  assert.equal(env.conversation.scrollTop, 900);
  env.conversation.scrollTop = 888;
  env.conversation.emit('scroll'); env.flushFrames();
  assert.equal(env.conversation.scrollTop, 888, 'returning to latest must not recreate the sticky region');
  shell.destroy();
});

test('touch and upward wheel intent pause queued following before the native scroll event', () => {
  for (const input of ['touchstart', 'wheel']) {
    const env = fixture();
    const shell = mount(env.document, env.window);
    env.flushFrames();
    const gesture = env.conversation.emit(input, input === 'wheel' ? { deltaY: -12 } : {});
    assert.equal(gesture.defaultPrevented, false, 'native scrolling must remain available');
    assert.equal(env.conversation.aimixScroll.isFollowing(), false);
    const next = env.row(); env.conversation.scrollHeight = 1200;
    env.observers[0].fire([{ type: 'childList', target: env.conversation, addedNodes: [next] }]);
    env.flushFrames();
    assert.equal(env.conversation.scrollTop, 700);
    env.conversation.scrollTop = 688;
    env.conversation.emit('scroll'); env.conversation.emit('touchend'); env.flushFrames();
    assert.equal(env.conversation.scrollTop, 688);
    env.jump.emit('click');
    assert.equal(env.conversation.aimixScroll.isFollowing(), true);
    assert.equal(env.conversation.scrollTop, 900);
    shell.destroy();
    assert.equal(env.conversation.aimixScroll, undefined);
  }
});

test('gracefully handles absent shell DOM and supports cleanup without duplicate mounting', () => {
  const minimal = { getElementById: () => null };
  assert.doesNotThrow(() => mount(minimal, {}).destroy());
  const env = fixture();
  const first = mount(env.document, env.window);
  assert.equal(mount(env.document, env.window), first);
  first.destroy();
  assert.equal(env.observers[0].disconnected, true);
  assert.equal(env.nav.inert, false);
  assert.equal(env.pane.inert, false);
  env.toggle.emit('click');
  assert.equal(env.body.classList.contains('nav-open'), false);
});

test('window preview hides the jump button without losing historical position or unread updates', () => {
  const env = fixture({ atBottom: false });
  const shell = mount(env.document, env.window);
  env.flushFrames();
  const next = env.row(); env.conversation.scrollHeight = 1400;
  env.observers[0].fire([{ type: 'childList', target: env.conversation, addedNodes: [next] }]);
  env.flushFrames();
  assert.match(env.jump.textContent, /1 条更新/);
  env.conversation.hidden = true; env.preview.hidden = false;
  env.viewWindow.emit('click'); env.flushFrames();
  assert.equal(env.jump.hidden, true);
  assert.equal(env.conversation.scrollTop, 200);
  env.conversation.hidden = false; env.preview.hidden = true;
  env.viewText.emit('click'); env.flushFrames();
  assert.equal(env.jump.hidden, false);
  assert.match(env.jump.textContent, /1 条更新/);
  assert.equal(env.conversation.scrollTop, 200);
  shell.destroy();
});

test('captured details toggles stop auto-follow while expanded content is being read', () => {
  const env = fixture();
  const card = env.row('activity-card');
  const shell = mount(env.document, env.window);
  env.flushFrames();
  assert.equal(env.conversation.handlers.get('toggle')[0].capture, true);
  card.open = true; env.conversation.scrollHeight = 1600;
  card.emit('toggle', { bubbles: false });
  assert.equal(env.conversation.scrollTop, 700);
  assert.equal(env.jump.hidden, false);
  const next = env.row(); env.conversation.scrollHeight = 1800;
  env.observers[0].fire([{ type: 'childList', target: env.conversation, addedNodes: [next] }]);
  env.flushFrames();
  assert.equal(env.conversation.scrollTop, 700);
  assert.match(env.jump.textContent, /1 条更新/);
  card.open = false; env.conversation.scrollHeight = 1000;
  card.emit('toggle', { bubbles: false });
  assert.equal(env.jump.hidden, true);
  const latest = env.row(); env.conversation.scrollHeight = 1200;
  env.observers[0].fire([{ type: 'childList', target: env.conversation, addedNodes: [latest] }]);
  env.flushFrames();
  assert.equal(env.conversation.scrollTop, 900);
  shell.destroy();
  assert.equal(env.conversation.handlers.get('toggle').length, 0);
});

test('unread counts only the selected row type and resets on filter changes without altering history', () => {
  const env = fixture({ atBottom: false });
  const shell = mount(env.document, env.window);
  env.flushFrames();
  env.filterButtons[1].emit('click'); env.flushFrames();
  const activity = env.row('activity-card');
  const status = env.element('span'); activity.append(status);
  env.observers[0].fire([{ type: 'childList', target: env.conversation, addedNodes: [activity] }]);
  env.flushFrames();
  assert.equal(env.jump.textContent, '回到最新');
  const message = env.row();
  const text = env.element('span'); message.append(text);
  env.observers[0].fire([{ type: 'childList', target: env.conversation, addedNodes: [message] }]);
  env.flushFrames();
  assert.equal(env.jump.textContent, '回到最新 · 1 条更新');
  env.observers[0].fire([{ type: 'childList', target: status, addedNodes: [] }]);
  env.flushFrames();
  assert.equal(env.jump.textContent, '回到最新 · 1 条更新');
  env.filterButtons[2].emit('click'); env.flushFrames();
  assert.equal(env.jump.textContent, '回到最新');
  assert.equal(env.conversation.scrollTop, 200);
  assert.equal(env.conversation.children[0], activity);
  assert.equal(env.conversation.children[1], message);
  env.observers[0].fire([{ type: 'childList', target: text, addedNodes: [] }]);
  env.flushFrames();
  assert.equal(env.jump.textContent, '回到最新');
  env.observers[0].fire([{ type: 'childList', target: status, addedNodes: [] }]);
  env.flushFrames();
  assert.equal(env.jump.textContent, '回到最新 · 1 条更新');
  assert.equal(env.conversation.scrollTop, 200);
  shell.destroy();
});

test('reflow restores the same visible row offset even when resize clamp emits scroll first', () => {
  const env = fixture({ atBottom: false });
  const rows = Array.from({ length: 5 }, (_, index) => { const row = env.row(); row.layoutTop = index * 200; row.layoutHeight = 200; return row; });
  env.conversation.scrollTop = 250;
  const shell = mount(env.document, env.window);
  env.flushFrames();
  const initialOffset = rows[1].getBoundingClientRect().top - env.conversation.getBoundingClientRect().top;
  assert.equal(initialOffset, -50);
  env.conversation.clientWidth = 780;
  env.conversation.scrollHeight = 500;
  const tops = [0, 80, 230, 320, 410];
  const heights = [80, 150, 90, 90, 90];
  rows.forEach((row, index) => { row.layoutTop = tops[index]; row.layoutHeight = heights[index]; });
  env.conversation.scrollTop = 250; // Browser clamps the old pixel position to 200.
  env.conversation.emit('scroll');
  env.window.emit('resize');
  env.flushFrames();
  assert.equal(env.conversation.scrollTop, 130);
  assert.equal(rows[1].getBoundingClientRect().top - env.conversation.getBoundingClientRect().top, initialOffset);
  env.conversation.emit('scroll'); // Programmatic restoration must not enable following.
  env.conversation.clientWidth = 390;
  env.conversation.scrollHeight = 1000;
  rows.forEach((row, index) => { row.layoutTop = index * 200; row.layoutHeight = 200; });
  env.window.emit('resize'); env.flushFrames();
  assert.equal(env.conversation.scrollTop, 250);
  shell.destroy();
});

test('ResizeObserver height changes keep a reader anchored while bottom-following stays at the endpoint', () => {
  const env = fixture();
  env.row();
  const shell = mount(env.document, env.window);
  env.flushFrames();
  assert.equal(env.resizeObservers[0].target, env.conversation);
  env.conversation.clientHeight = 180;
  env.resizeObservers[0].fire(); env.flushFrames();
  assert.equal(env.conversation.scrollTop, 820);
  env.conversation.scrollTop = 40; env.conversation.emit('scroll'); env.flushFrames();
  env.conversation.clientHeight = 260;
  env.resizeObservers[0].fire(); env.flushFrames();
  assert.equal(env.conversation.scrollTop, 40);
  shell.destroy();
  assert.equal(env.resizeObservers[0].disconnected, true);
});

test('profile and filter changes discard old reading anchors', () => {
  const env = fixture({ atBottom: false });
  const activity = env.row('activity-card'); activity.layoutTop = 0; activity.layoutHeight = 300;
  const message = env.row(); message.layoutTop = 300; message.layoutHeight = 600;
  const shell = mount(env.document, env.window);
  env.flushFrames();
  env.filterButtons[1].emit('click');
  message.layoutTop = 0;
  env.conversation.clientWidth = 700;
  env.window.emit('resize'); env.flushFrames();
  assert.equal(env.conversation.scrollTop, 200);
  const replacement = env.element('article'); replacement.className = 'message'; replacement.layoutTop = 0; replacement.layoutHeight = 1800;
  env.conversation.replaceChildren(replacement);
  env.conversation.dataset.profile = 'another-session';
  env.conversation.scrollHeight = 1800;
  env.conversation.clientWidth = 390;
  env.observers[0].fire([{ type: 'attributes', target: env.conversation, attributeName: 'data-profile' }]);
  env.flushFrames();
  assert.equal(env.conversation.scrollTop, 1500);
  assert.equal(env.jump.hidden, true);
  shell.destroy();
});

test('scroll anchor sampling is frame-throttled and measures only logarithmically many rows', () => {
  const env = fixture({ atBottom: false });
  for (let index = 0; index < 512; index++) { const row = env.row(); row.layoutTop = index * 100; }
  env.conversation.scrollHeight = 51200;
  env.conversation.scrollTop = 20020;
  const shell = mount(env.document, env.window);
  env.flushFrames(); env.resetGeometryReads();
  for (let index = 0; index < 40; index++) { env.conversation.scrollTop = 20020 + index; env.conversation.emit('scroll'); }
  assert.equal(env.geometryReads(), 0);
  env.flushFrames();
  assert.ok(env.geometryReads() <= 16, 'a frame should not measure all 512 rows');
  shell.destroy();
});

test('explicit history-window expansion is not counted as unread and cannot turn on following', () => {
  const env = fixture({ atBottom: false });
  let latest = 0, filters = 0;
  env.conversation.aimixTimeline = {
    showLatest() { latest++; env.conversation.dataset.windowReason = 'latest'; env.conversation.dataset.windowRevision = '2'; },
    setFilter() { filters++; }
  };
  const shell = mount(env.document, env.window); env.flushFrames();
  const oldRow = env.row(); env.conversation.scrollHeight = 2200;
  env.conversation.dataset.windowReason = 'load-more'; env.conversation.dataset.windowRevision = '1';
  env.observers[0].fire([{ type: 'childList', target: env.conversation, addedNodes: [oldRow] }]);
  env.flushFrames();
  assert.equal(env.conversation.scrollTop, 200);
  assert.equal(env.jump.textContent, '回到最新');
  env.filterButtons[1].emit('click'); assert.equal(filters, 2);
  env.jump.emit('click'); assert.equal(latest, 1);
  assert.equal(env.conversation.scrollTop, 1900);
  shell.destroy();
});

test('filter snapshots follow intent before CSS collapses old rows and restores the new bottom', () => {
  const env = fixture();
  env.conversation.scrollHeight = 21862;
  env.conversation.scrollTop = 21562;
  const shell = mount(env.document, env.window); env.flushFrames();
  const data = env.conversation.dataset;
  let preparingTop = null;
  env.conversation.aimixTimeline = {
    prepareFilter(value, options) { preparingTop = env.conversation.scrollTop; return options; },
    setFilter(value, options) {
      env.conversation.scrollHeight = value === 'activities' ? 10101 : 16000;
      if (options.follow) env.conversation.scrollTop = env.conversation.scrollHeight;
      else env.conversation.scrollTop = 620;
      env.conversation.emit('scroll');
    }
  };
  env.conversation.dataset = new Proxy(data, { set(target, property, value) {
    target[property] = value;
    if (property === 'filter') {
      env.conversation.scrollHeight = 0;
      env.conversation.scrollTop = 0;
      env.conversation.emit('scroll');
    }
    return true;
  } });
  env.filterButtons[2].emit('click'); env.flushFrames();
  assert.equal(preparingTop, 21562);
  assert.equal(env.conversation.scrollTop, 9801);
  assert.equal(env.jump.hidden, true);
  env.conversation.scrollTop = 400; env.conversation.emit('scroll'); env.flushFrames();
  env.filterButtons[1].emit('click'); env.flushFrames();
  assert.equal(preparingTop, 400);
  assert.equal(env.conversation.scrollTop, 620);
  assert.equal(env.jump.hidden, false);
  shell.destroy();
});

test('a tap while following keeps follow-latest and reveals rows that arrived under the resting finger', () => {
  for (const mode of ['plain', 'tracked-target']) {
    const env = fixture(); if (mode === 'tracked-target') screenViews(env);
    const card = env.row('activity-card'), summary = env.element('summary'); card.append(summary);
    let calls = 0, pinned = false;
    env.conversation.aimixTimeline = { resumeLatest() { calls++; if (!pinned) return false; pinned = false; env.row(); env.conversation.scrollHeight = 1400; return true; } };
    const shell = mount(env.document, env.window); env.flushFrames();
    const point = { identifier: 7, clientX: 180, clientY: 240 };
    summary.emit('touchstart', { touches: [point] });
    assert.equal(env.conversation.aimixScroll.isFollowing(), false, 'records never scroll under a finger that is down');
    pinned = true; // A record arrived and the page pinned the reader's rows.
    env.flushFrames();
    assert.equal(env.conversation.scrollTop, 700); assert.equal(calls, 0);
    // The lift is delivered at the touched node first and then at the surface.
    summary.emit('touchend', { touches: [], changedTouches: [{ ...point, clientX: 184, clientY: 236 }] });
    assert.equal(calls, 1, mode);
    assert.equal(env.conversation.aimixScroll.isFollowing(), true, mode + ': a tap never asked to leave the latest record');
    env.flushFrames();
    assert.equal(env.conversation.scrollTop, 1100, mode); assert.equal(env.jump.hidden, true, mode);
    shell.destroy();
  }
});

test('a tapped card that expands still stops following before the next frame can scroll', () => {
  const env = fixture();
  const card = env.row('activity-card'), summary = env.element('summary'); card.append(summary);
  const shell = mount(env.document, env.window); env.flushFrames();
  const point = { identifier: 1, clientX: 180, clientY: 240 };
  summary.emit('touchstart', { touches: [point] });
  env.row(); env.conversation.scrollHeight = 1200; // A record arrived under the finger.
  summary.emit('touchend', { touches: [], changedTouches: [point] });
  assert.equal(env.conversation.aimixScroll.isFollowing(), true);
  card.open = true; env.conversation.scrollHeight = 1800;
  card.emit('toggle', { bubbles: false });
  env.flushFrames();
  assert.equal(env.conversation.aimixScroll.isFollowing(), false);
  assert.equal(env.conversation.scrollTop, 700, 'the opened card stays where it was tapped'); assert.equal(env.jump.hidden, false);
  shell.destroy();
});

test('touches that move, scroll, select text, are cancelled, use two fingers or start in history still pause following', () => {
  for (const kind of ['moved', 'scrolled', 'selection', 'cancelled', 'two-fingers', 'second-finger-down', 'reading']) {
    const env = fixture({ atBottom: kind !== 'reading' });
    let calls = 0;
    env.conversation.aimixTimeline = { resumeLatest() { calls++; return false; } };
    const shell = mount(env.document, env.window); env.flushFrames();
    const point = { identifier: 1, clientX: 180, clientY: 240 }, other = { identifier: 2, clientX: 220, clientY: 300 };
    env.conversation.emit('touchstart', { touches: kind === 'two-fingers' ? [point, other] : [point] });
    env.row(); env.conversation.scrollHeight = 1400; // Records arrive during the touch.
    if (kind === 'scrolled') { env.conversation.scrollTop = 690; env.conversation.emit('scroll'); }
    if (kind === 'selection') env.window.getSelection = () => 'selected text';
    // A cancelled touch (long-press menu, system gesture) may still be down.
    env.conversation.emit(kind === 'cancelled' ? 'touchcancel' : 'touchend', { touches: kind === 'second-finger-down' ? [other] : [], changedTouches: [kind === 'moved' ? { ...point, clientY: 265 } : point] });
    env.flushFrames();
    assert.equal(env.conversation.aimixScroll.isFollowing(), false, kind);
    assert.equal(env.conversation.scrollTop, kind === 'scrolled' ? 690 : kind === 'reading' ? 200 : 700, kind);
    assert.equal(calls, 0, kind); assert.equal(env.jump.hidden, false, kind);
    shell.destroy();
  }
});

test('returning to the newest rendered row reveals pinned rows once and follows again only at the real bottom', () => {
  for (const input of ['scroll', 'touch', 'toggle']) {
    const env = fixture();
    const card = env.row('activity-card');
    let calls = 0, pinned = false;
    env.conversation.aimixTimeline = { resumeLatest() { calls++; if (!pinned) return false; pinned = false; env.conversation.scrollHeight = 1400; return true; } };
    const shell = mount(env.document, env.window); env.flushFrames();
    env.conversation.scrollTop = 400; env.conversation.emit('scroll'); env.flushFrames();
    pinned = true;
    assert.equal(calls, 0, 'reading history never asks for newer rows');
    if (input === 'scroll') { env.conversation.scrollTop = 700; env.conversation.emit('scroll'); }
    if (input === 'touch') {
      const point = { identifier: 1, clientX: 180, clientY: 240 };
      env.conversation.emit('touchstart', { touches: [point] });
      env.conversation.scrollTop = 700; env.conversation.emit('scroll');
      assert.equal(calls, 0, 'not while the finger is still down');
      env.conversation.emit('touchend', { touches: [], changedTouches: [{ ...point, clientY: 60 }] });
    }
    if (input === 'toggle') { card.open = false; env.conversation.scrollHeight = 700; card.emit('toggle', { bubbles: false }); }
    const rendered = input === 'toggle' ? 400 : 700;
    assert.equal(calls, 1, input);
    assert.equal(env.conversation.aimixScroll.isFollowing(), false, input + ': the revealed rows are still below');
    env.conversation.emit('scroll'); env.flushFrames();
    assert.equal(calls, 1, input); assert.equal(env.conversation.scrollTop, rendered, input); assert.equal(env.jump.hidden, false, input);
    env.conversation.scrollTop = 1100; env.conversation.emit('scroll');
    assert.equal(calls, 2, input + ': nothing is left to reveal at the real bottom');
    assert.equal(env.conversation.aimixScroll.isFollowing(), true, input);
    env.conversation.emit('scroll'); env.flushFrames();
    assert.equal(calls, 2, input); assert.equal(env.jump.hidden, true, input);
    shell.destroy();
  }
});

test('programmatic latest, window and profile changes and frame follows never ask the page to resume latest', () => {
  const env = fixture({ atBottom: false });
  let calls = 0, latest = 0;
  env.conversation.aimixTimeline = {
    resumeLatest() { calls++; return true; },
    showLatest() { latest++; env.conversation.dataset.windowReason = 'latest'; env.conversation.dataset.windowRevision = String(latest); }
  };
  const shell = mount(env.document, env.window); env.flushFrames();
  env.jump.emit('click'); assert.equal(latest, 1);
  env.observers[0].fire([{ type: 'attributes', target: env.conversation, attributeName: 'data-window-revision' }]);
  env.conversation.emit('scroll'); env.flushFrames(); // The scroll event of the jump's own movement.
  assert.equal(env.conversation.aimixScroll.isFollowing(), true);
  const next = env.row(); env.conversation.scrollHeight = 1400;
  env.observers[0].fire([{ type: 'childList', target: env.conversation, addedNodes: [next] }]); env.flushFrames();
  assert.equal(env.conversation.scrollTop, 1100);
  env.conversation.emit('scroll'); // The scroll event of the frame's own follow.
  env.conversation.dataset.profile = 'lab-claude';
  env.observers[0].fire([{ type: 'attributes', target: env.conversation, attributeName: 'data-profile' }]); env.flushFrames();
  env.conversation.emit('scroll');
  assert.equal(calls, 0);
  shell.destroy();
});

test('scroll events caused by revealing rows cannot re-enter resumeLatest', () => {
  const env = fixture();
  let calls = 0;
  env.conversation.aimixTimeline = { resumeLatest() {
    calls++;
    env.conversation.scrollHeight += 400; env.conversation.emit('scroll');
    env.conversation.scrollTop = env.conversation.scrollHeight; env.conversation.emit('scroll');
    return true;
  } };
  const shell = mount(env.document, env.window); env.flushFrames();
  env.conversation.scrollTop = 400; env.conversation.emit('scroll');
  env.conversation.scrollTop = 700; env.conversation.emit('scroll');
  assert.equal(calls, 1);
  assert.equal(env.conversation.aimixScroll.isFollowing(), true, 'follow state comes from the final geometry');
  shell.destroy();
});

test('ResizeObserver corrections land before the next frame unless a filter transition is pending', () => {
  const env = fixture();
  const rows = Array.from({ length: 5 }, () => env.row());
  const shell = mount(env.document, env.window); env.flushFrames();
  env.conversation.clientHeight = 180;
  env.resizeObservers[0].fire();
  assert.equal(env.conversation.scrollTop, 820, 'the endpoint stays put without waiting for a frame');
  env.conversation.scrollTop = 250; env.conversation.emit('scroll'); env.flushFrames();
  env.conversation.clientHeight = 260; rows[2].layoutTop = 260;
  env.resizeObservers[0].fire();
  assert.equal(env.conversation.scrollTop, 310, 'the reading row keeps its offset in the same layout pass');
  env.conversation.emit('scroll'); env.flushFrames();
  assert.equal(env.conversation.scrollTop, 310);
  assert.equal(env.conversation.aimixScroll.isFollowing(), false, 'the correction is not a return to latest');
  env.jump.emit('click'); env.flushFrames();
  assert.equal(env.conversation.scrollTop, 740);
  env.filterButtons[1].emit('click');
  env.conversation.clientHeight = 180;
  env.resizeObservers[0].fire();
  assert.equal(env.conversation.scrollTop, 740, 'a pending filter transition keeps its frame order');
  env.flushFrames();
  assert.equal(env.conversation.scrollTop, 820);
  shell.destroy();
});

test('closing the mobile drawer plays a bounded exit animation without delaying inert, aria or focus state', () => {
  const env = fixture(); const shell = mount(env.document, env.window); env.flushFrames();
  const closing = () => env.body.classList.contains('nav-closing');
  env.toggle.emit('click');
  assert.equal(closing(), false);
  env.close.emit('click');
  assert.equal(closing(), true); assert.equal(env.body.classList.contains('nav-open'), false);
  assert.equal(env.nav.inert, true); assert.equal(env.nav.getAttribute('aria-hidden'), 'true'); assert.equal(env.pane.inert, false);
  assert.equal(env.scrim.hidden, true); assert.equal(env.toggle.getAttribute('aria-expanded'), 'false');
  assert.equal(env.document.activeElement, env.toggle);
  assert.deepEqual([...env.timers.values()].map(timer => timer.delay), [260]);
  env.profile1.emit('animationend', { animationName: 'aimix-drawer-out' }); // A child's animation bubbles here.
  env.nav.emit('animationcancel', { animationName: 'aimix-drawer' }); // The interrupted opening animation.
  assert.equal(closing(), true);
  env.nav.emit('animationend', { animationName: 'aimix-drawer-out' });
  assert.equal(closing(), false); assert.equal(env.timers.size, 0);

  env.toggle.emit('click'); env.scrim.emit('click');
  assert.equal(closing(), true);
  env.runTimers(); // animationend never arrived.
  assert.equal(closing(), false);

  env.toggle.emit('click'); env.document.emit('keydown', { key: 'Escape' });
  assert.equal(closing(), true);
  env.toggle.emit('click'); // Reopened before the exit finished.
  assert.equal(closing(), false); assert.equal(env.timers.size, 0);
  assert.equal(env.body.classList.contains('nav-open'), true); assert.equal(env.pane.inert, true);

  shell.closeNavigation();
  assert.equal(closing(), true);
  env.resize(false);
  assert.equal(closing(), false); assert.equal(env.timers.size, 0);
  env.resize(true);

  shell.openNavigation(); shell.closeNavigation(false);
  assert.equal(closing(), true);
  env.nav.emit('animationcancel', { animationName: 'aimix-drawer-out' });
  assert.equal(closing(), false);

  shell.openNavigation(); shell.closeNavigation();
  assert.equal(closing(), true);
  shell.destroy();
  assert.equal(closing(), false); assert.equal(env.timers.size, 0);
});

test('reduced motion, timer-less hosts and desktop layouts close the drawer without an exit animation', () => {
  for (const kind of ['reduced-motion', 'no-timer', 'desktop']) {
    const env = fixture({ mobile: kind !== 'desktop' });
    if (kind === 'reduced-motion') env.motion.matches = true;
    if (kind === 'no-timer') delete env.window.setTimeout;
    const shell = mount(env.document, env.window);
    shell.openNavigation(); shell.closeNavigation();
    assert.equal(env.body.classList.contains('nav-closing'), false, kind); assert.equal(env.timers.size, 0, kind);
    assert.equal(env.nav.inert, kind !== 'desktop', kind); assert.equal(env.pane.inert, false, kind);
    shell.destroy();
  }
});

test('lifecycle interruptions release a lost stationary touch before reading is checkpointed or restored', () => {
  for (const type of ['pagehide', 'pageshow', 'aimix:pause', 'aimix:resume', 'visibilitychange']) {
    const env = fixture();
    const surface = type === 'visibilitychange' ? env.document : env.window;
    let checkpoint;
    // app.js registers its checkpoint listener before ui-shell.js mounts.
    surface.addEventListener(type, () => { checkpoint = env.conversation.aimixScroll.captureReading(); });
    const shell = mount(env.document, env.window); env.flushFrames();
    env.conversation.emit('touchstart', { touches: [{ identifier: 1, clientX: 150, clientY: 300 }] });
    assert.equal(env.conversation.aimixScroll.isFollowing(), false);
    surface.emit(type); surface.emit(type);
    assert.equal(env.conversation.aimixScroll.isFollowing(), true, type);
    assert.equal(checkpoint.followLatest, true, type);
    assert.equal(env.conversation.scrollTop, 700, 'cleanup does not scroll on suspension');
    env.conversation.scrollHeight += 150; env.observers[0].fire([{ type: 'childList', target: env.conversation, addedNodes: [] }]); env.flushFrames();
    assert.equal(env.conversation.scrollTop, 850, 'later completed content follows normally');
    shell.destroy();
  }
});

test('lifecycle cleanup preserves older reading, moved gestures, selection and multi-touch intent', () => {
  for (const kind of ['history', 'scrolled', 'moved', 'selection', 'multitouch']) {
    const env = fixture({ atBottom: kind !== 'history' }); const shell = mount(env.document, env.window); env.flushFrames();
    const point = { identifier: 1, clientX: 150, clientY: 300 };
    env.conversation.emit('touchstart', { touches: [point] });
    if (kind === 'scrolled') { env.conversation.scrollTop = 450; env.conversation.emit('scroll'); }
    if (kind === 'moved') env.conversation.emit('touchmove', { touches: [{ ...point, clientY: 250 }] });
    if (kind === 'selection') env.window.getSelection = () => 'selected text';
    if (kind === 'multitouch') env.document.emit('touchstart', { touches: [point, { ...point, identifier: 2 }] });
    const top = env.conversation.scrollTop;
    env.window.emit('aimix:pause'); env.window.emit('aimix:resume'); env.flushFrames();
    assert.equal(env.conversation.aimixScroll.isFollowing(), false, kind);
    assert.equal(env.conversation.scrollTop, top, kind);
    shell.destroy();
  }
});

test('a late touch end from before suspension cannot finish a new reading or navigation gesture', () => {
  const env = fixture(), oldRow = env.row(); const shell = mount(env.document, env.window); env.flushFrames();
  const old = { identifier: 1, clientX: 150, clientY: 300 }, fresh = { identifier: 2, clientX: 150, clientY: 300 };
  oldRow.emit('touchstart', { touches: [old] }); env.window.emit('aimix:pause');
  env.conversation.replaceChildren(); env.window.emit('aimix:resume');
  env.conversation.emit('touchstart', { touches: [fresh] });
  oldRow.emit('touchend', { touches: [fresh], changedTouches: [old] });
  env.conversation.emit('touchend', { touches: [fresh], changedTouches: [old] });
  env.conversation.emit('touchcancel', { touches: [fresh], changedTouches: [old] });
  assert.equal(env.conversation.aimixScroll.isFollowing(), false);
  assert.equal(env.toggle.getAttribute('aria-expanded'), 'false');
  const end = { ...fresh, clientX: 270 };
  env.conversation.emit('touchmove', { touches: [end] }); env.conversation.emit('touchend', { touches: [], changedTouches: [end] });
  assert.equal(env.toggle.getAttribute('aria-expanded'), 'true');
  shell.destroy();
});
