'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { computeViewport, collectGeometry, mount } = require('../src/device-viewport.js');

const geometry = (extra = {}) => ({ innerWidth: 390, innerHeight: 844, devicePixelRatio: 3, visualViewport: { width: 390, height: 844, scale: 1, offsetTop: 0, offsetLeft: 0 }, ...extra });

test('uses legal visual height at normal scale and marks keyboard only as a focused-input heuristic', () => {
  const input = geometry({ activeEditable: true, visualViewport: { width: 390, height: 430, scale: 1, offsetTop: 0 } });
  const result = computeViewport(input);
  assert.equal(result.effectiveHeight, 430);
  assert.equal(result.compactHeight, true);
  assert.equal(result.keyboardVisible, true);
  assert.equal(result.canApply, true);
  assert.equal(computeViewport({ ...input, activeEditable: false }).keyboardVisible, false);
  assert.equal(computeViewport(geometry({ activeEditable: true, visualViewport: { height: 780, scale: 1 } })).keyboardVisible, false);
  assert.equal(computeViewport(geometry({ visualViewport: { height: 1200, scale: 1 } })).effectiveHeight, 844);
});

test('pinch zoom does not apply a reduced layout height; near-one scale tolerance is bounded', () => {
  const zoomed = computeViewport(geometry({ activeEditable: true, visualViewport: { width: 195, height: 422, scale: 2 } }));
  assert.equal(zoomed.effectiveHeight, 844);
  assert.equal(zoomed.canApply, false);
  assert.equal(zoomed.keyboardVisible, false);
  assert.equal(computeViewport(geometry({ visualViewport: { height: 520, scale: 1.01 } })).effectiveHeight, 520);
  assert.equal(computeViewport(geometry({ visualViewport: { height: 520, scale: 1.1 } })).canApply, false);
});

test('invalid dimensions never produce unsafe CSS values and excessive dimensions are clamped', () => {
  for (const height of [undefined, null, NaN, Infinity, -1, 0, '844']) {
    const result = computeViewport(geometry({ innerHeight: height }));
    assert.equal(result.effectiveHeight, null);
    assert.equal(result.canApply, false);
  }
  assert.equal(computeViewport(geometry({ innerHeight: 500000, visualViewport: null })).effectiveHeight, 20000);
  assert.equal(computeViewport(geometry({ innerHeight: 0.2, visualViewport: null })).effectiveHeight, 1);
  assert.equal(computeViewport(geometry({ visualViewport: { height: -5, scale: 1 } })).effectiveHeight, 844);
  assert.equal(computeViewport(geometry({ visualViewport: { height: 430, scale: NaN } })).effectiveHeight, 844);
  assert.equal(computeViewport(null).canApply, false);
});

function mock() {
  class Events {
    constructor() { this.listeners = new Map(); }
    addEventListener(type, listener) { const list = this.listeners.get(type) || []; list.push(listener); this.listeners.set(type, list); }
    removeEventListener(type, listener) { this.listeners.set(type, (this.listeners.get(type) || []).filter((value) => value !== listener)); }
    emit(type) { for (const listener of this.listeners.get(type) || []) listener({ type }); }
  }
  const window = new Events();
  Object.assign(window, { innerWidth: 390, innerHeight: 844, devicePixelRatio: 3 });
  window.visualViewport = new Events();
  Object.assign(window.visualViewport, { width: 390, height: 844, scale: 1, offsetTop: 0, offsetLeft: 0 });
  const frames = new Map(); let serial = 0;
  window.requestAnimationFrame = (callback) => { const id = ++serial; frames.set(id, callback); return id; };
  window.cancelAnimationFrame = (id) => frames.delete(id);
  const document = new Events();
  const values = new Map(); const attributes = new Map(); const writes = [];
  document.documentElement = {
    style: { setProperty(name, value) { values.set(name, value); writes.push([name, value]); }, getPropertyValue: (name) => values.get(name) || '', removeProperty: (name) => values.delete(name) },
    setAttribute(name, value) { attributes.set(name, value); writes.push([name, value]); }, getAttribute: (name) => attributes.get(name) ?? null, removeAttribute: (name) => attributes.delete(name)
  };
  document.activeElement = null;
  for (const property of ['navigator', 'screen', 'localStorage', 'sessionStorage', 'fetch']) Object.defineProperty(window, property, { get() { throw new Error('Forbidden API: ' + property); } });
  const flush = () => { const callbacks = [...frames.values()]; frames.clear(); callbacks.forEach((callback) => callback()); };
  return { window, document, frames, values, attributes, writes, flush };
}

test('mount throttles geometry events, writes only changes and freezes all layout writes during zoom', () => {
  const env = mock();
  const controller = mount(env.document, env.window);
  assert.equal(env.values.get('--app-viewport-height'), '844px');
  const originalWrites = env.writes.length;
  env.window.emit('resize'); env.window.visualViewport.emit('resize'); env.window.visualViewport.emit('scroll');
  assert.equal(env.frames.size, 1);
  env.flush();
  assert.equal(env.writes.length, originalWrites);
  env.document.activeElement = { tagName: 'TEXTAREA', disabled: false, readOnly: false };
  env.window.visualViewport.height = 430;
  env.document.emit('focusin'); env.window.visualViewport.emit('resize'); env.flush();
  assert.equal(env.values.get('--app-viewport-height'), '430px');
  assert.equal(env.attributes.get('data-keyboard-visible'), 'true');
  const beforeZoom = env.writes.length;
  env.window.visualViewport.scale = 2; env.window.visualViewport.height = 215;
  env.window.visualViewport.emit('resize'); env.flush();
  assert.equal(env.writes.length, beforeZoom);
  assert.equal(env.values.get('--app-viewport-height'), '430px');
  env.window.visualViewport.scale = 1; env.window.visualViewport.height = 844;
  env.document.activeElement = null;
  env.document.emit('focusout'); env.window.emit('orientationchange'); env.flush();
  assert.equal(env.values.get('--app-viewport-height'), '844px');
  assert.equal(env.attributes.get('data-keyboard-visible'), 'false');
  controller.destroy();
});

test('geometry diagnostics include only CSS viewport measurements and DPR without identifying APIs', () => {
  const env = mock();
  const result = collectGeometry(env.window, env.document);
  assert.deepEqual(result, { width: 390, height: 844, visualWidth: 390, visualHeight: 844, scale: 1, dpr: 3 });
  assert.deepEqual(Object.keys(result).sort(), ['dpr', 'height', 'scale', 'visualHeight', 'visualWidth', 'width']);
  const before = Object.getOwnPropertyNames(env.window);
  const controller = mount(env.document, env.window);
  assert.equal(mount(env.document, env.window), controller);
  assert.deepEqual(controller.collectGeometry(), result);
  assert.deepEqual(Object.getOwnPropertyNames(env.window), before);
  controller.destroy();
});

test('cleanup removes listeners and pending frames; absent visualViewport uses layout dimensions', () => {
  const env = mock();
  delete env.window.visualViewport;
  const controller = mount(env.document, env.window);
  assert.equal(env.values.get('--app-viewport-height'), '844px');
  env.window.emit('resize');
  assert.equal(env.frames.size, 1);
  controller.destroy();
  assert.equal(env.frames.size, 0);
  assert.equal(env.values.has('--app-viewport-height'), false);
  assert.equal(env.attributes.size, 0);
  const count = env.writes.length;
  env.window.innerHeight = 400;
  env.window.emit('resize'); env.document.emit('focusin'); env.flush();
  assert.equal(env.writes.length, count);
  assert.equal(mount({}, env.window), null);
});

test('transient unusable positive heights preserve the last layout without rejecting a real small keyboard viewport', () => {
  const env = mock(), controller = mount(env.document, env.window);
  const before = env.writes.length;
  for (const height of [0.2, 1, 32, 63]) {
    env.window.visualViewport.height = height; env.window.visualViewport.emit('resize'); env.flush();
    assert.equal(env.values.get('--app-viewport-height'), '844px');
    assert.equal(computeViewport(geometry({ visualViewport: { height, scale: 1 } })).canApply, false);
  }
  assert.equal(env.writes.length, before);
  assert.equal(collectGeometry(env.window, env.document).visualHeight, 63, 'diagnostics retain the raw measurement');
  env.document.activeElement = { tagName: 'TEXTAREA', disabled: false, readOnly: false };
  env.window.visualViewport.height = 120; env.window.visualViewport.emit('resize'); env.flush();
  assert.equal(env.values.get('--app-viewport-height'), '120px');
  assert.equal(env.attributes.get('data-keyboard-visible'), 'true');
  assert.equal(env.attributes.get('data-tiny-height'), 'true');
  controller.destroy();
});

test('pause ignores background geometry and resume refreshes before any resize, then checks only two layout frames', () => {
  const env = mock(), controller = mount(env.document, env.window);
  env.window.visualViewport.height = 430; env.window.emit('resize');
  assert.equal(env.frames.size, 1);
  env.window.emit('aimix:pause');
  assert.equal(env.frames.size, 0);
  env.window.visualViewport.height = 1; env.window.emit('resize'); env.flush();
  assert.equal(env.values.get('--app-viewport-height'), '844px');
  env.window.visualViewport.height = 390; env.window.innerWidth = 844; env.window.innerHeight = 390;
  env.window.emit('aimix:resume');
  assert.equal(env.values.get('--app-viewport-height'), '390px', 'the first return frame already uses the valid landscape height');
  assert.equal(env.frames.size, 1);
  env.flush(); assert.equal(env.frames.size, 1);
  env.flush(); assert.equal(env.frames.size, 0);
  const writes = env.writes.length; env.flush(); assert.equal(env.writes.length, writes);
  controller.destroy();
});

test('return events recover late valid fold geometry without applying a transient height or losing real keyboard changes', () => {
  for (const event of ['pageshow', 'aimix:resume', 'visibilitychange']) {
    const env = mock(), controller = mount(env.document, env.window);
    env.document.visibilityState = 'hidden'; env.document.emit('visibilitychange');
    env.window.innerHeight = 1; env.window.visualViewport.height = 1;
    env.window.emit('orientationchange'); env.flush();
    env.document.visibilityState = 'visible';
    (event === 'visibilitychange' ? env.document : env.window).emit(event);
    assert.equal(env.values.get('--app-viewport-height'), '844px');
    env.window.innerHeight = 720; env.window.innerWidth = 1100;
    env.window.visualViewport.height = 720; env.window.visualViewport.width = 1100;
    env.flush();
    assert.equal(env.values.get('--app-viewport-height'), '720px');
    env.document.activeElement = { tagName: 'TEXTAREA', disabled: false, readOnly: false };
    env.window.visualViewport.height = 280; env.window.visualViewport.emit('resize'); env.flush();
    assert.equal(env.values.get('--app-viewport-height'), '280px');
    assert.equal(env.attributes.get('data-keyboard-visible'), 'true');
    assert.equal(env.frames.size, 0);
    controller.destroy();
  }
});

test('hidden mount and repeated lifecycle returns never queue unbounded refreshes, and destroy removes every listener', () => {
  const env = mock(); env.document.visibilityState = 'hidden';
  const controller = mount(env.document, env.window);
  assert.equal(env.values.has('--app-viewport-height'), false);
  env.window.emit('aimix:resume'); env.window.emit('pageshow');
  assert.equal(env.frames.size, 0);
  env.document.visibilityState = 'visible'; env.document.emit('visibilitychange');
  env.window.emit('aimix:resume'); env.window.emit('pageshow');
  assert.equal(env.frames.size, 1);
  env.window.emit('pagehide'); assert.equal(env.frames.size, 0);
  env.window.emit('pageshow'); assert.equal(env.values.get('--app-viewport-height'), '844px');
  controller.destroy();
  const count = env.writes.length;
  env.window.emit('aimix:resume'); env.window.emit('pageshow'); env.document.emit('visibilitychange'); env.flush();
  assert.equal(env.writes.length, count); assert.equal(env.frames.size, 0);
});
