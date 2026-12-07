(function (root, factory) {
  'use strict';
  const api = factory(root);
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.AImixDeviceViewport = api;
  if (root.document) api.mount(root.document, root.window || root);
})(globalThis, function (root) {
  'use strict';
  const instances = new WeakMap();
  const MAX_DIMENSION = 20000;
  const MIN_USABLE_HEIGHT = 64;
  const SCALE_TOLERANCE = 0.02;

  function dimension(value) {
    return typeof value === 'number' && Number.isFinite(value) && value > 0 ?
      Math.min(MAX_DIMENSION, Math.max(1, Math.round(value))) : null;
  }
  function positive(value, maximum) {
    return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.min(maximum, value) : null;
  }
  function offset(value) {
    return typeof value === 'number' && Number.isFinite(value) ? Math.min(MAX_DIMENSION, Math.max(0, value)) : null;
  }

  // All dimensions are CSS pixels. No device model, physical screen resolution,
  // segment count or hinge geometry is inferred from them.
  function computeViewport(input = {}) {
    input = input && typeof input === 'object' ? input : {};
    const visual = input.visualViewport && typeof input.visualViewport === 'object' ? input.visualViewport : null;
    const width = dimension(input.innerWidth);
    const height = dimension(input.innerHeight);
    const visualWidth = dimension(visual?.width);
    const visualHeight = dimension(visual?.height);
    const scale = visual ? positive(visual.scale, 100) : 1;
    const normalScale = scale !== null && Math.abs(scale - 1) <= SCALE_TOLERANCE;
    const zoomed = scale !== null && !normalScale;
    const usesVisualViewport = Boolean(visual && normalScale && visualHeight !== null && height !== null);
    const effectiveHeight = usesVisualViewport ? Math.min(height, visualHeight) : height;
    // This is a heuristic, not proof that a keyboard is present. Browser chrome,
    // split-screen and vendor resize behavior may produce similar geometry.
    const keyboardVisible = Boolean(input.activeEditable === true && usesVisualViewport &&
      height - visualHeight >= Math.max(120, height * 0.18));
    return Object.freeze({
      width, height, visualWidth, visualHeight, scale, dpr: positive(input.devicePixelRatio, 20),
      offsetTop: offset(visual?.offsetTop), offsetLeft: offset(visual?.offsetLeft),
      effectiveHeight,
      compactHeight: effectiveHeight !== null && effectiveHeight <= 520,
      tinyHeight: effectiveHeight !== null && effectiveHeight <= 320,
      keyboardVisible,
      usesVisualViewport,
      canApply: height !== null && effectiveHeight >= MIN_USABLE_HEIGHT && !zoomed
    });
  }

  function editable(element) {
    if (!element || element.disabled || element.readOnly) return false;
    const tag = String(element.tagName || '').toLowerCase();
    if (tag === 'textarea') return true;
    if (tag === 'input') return ['text', 'search', 'url', 'tel', 'email', 'password', 'number'].includes(String(element.type || 'text').toLowerCase());
    const contentEditable = element.getAttribute?.('contenteditable');
    return element.isContentEditable === true || ['', 'true', 'plaintext-only'].includes(contentEditable);
  }

  function readInput(window, document) {
    const visual = window?.visualViewport;
    return {
      innerWidth: window?.innerWidth,
      innerHeight: window?.innerHeight,
      devicePixelRatio: window?.devicePixelRatio,
      activeEditable: editable(document?.activeElement),
      visualViewport: visual ? {
        width: visual.width, height: visual.height, scale: visual.scale,
        offsetTop: visual.offsetTop, offsetLeft: visual.offsetLeft
      } : null
    };
  }

  function collectGeometry(window = root.window || root, document = root.document) {
    const result = computeViewport(readInput(window, document));
    // Intentionally excludes focus, text, UA, screen, identifiers and storage.
    // Safe-area insets are left to CSS env(); unmeasured values are not invented.
    return {
      width: result.width, height: result.height,
      visualWidth: result.visualWidth, visualHeight: result.visualHeight,
      scale: result.scale, dpr: result.dpr
    };
  }

  function mount(document, window) {
    const element = document?.documentElement;
    if (!element?.style?.setProperty || !window) return null;
    if (instances.has(document)) return instances.get(document);
    const removers = [];
    const originalHeight = element.style.getPropertyValue?.('--app-viewport-height') || '';
    const originalCompact = element.getAttribute?.('data-compact-height') ?? null;
    const originalKeyboard = element.getAttribute?.('data-keyboard-visible') ?? null;
    const originalTiny = element.getAttribute?.('data-tiny-height') ?? null;
    let scheduled = false;
    let frameId = null;
    let destroyed = false;
    let suspended = document.visibilityState === 'hidden';
    let resumeFrames = 0;
    let appliedHeight = originalHeight;
    let appliedCompact = originalCompact;
    let appliedKeyboard = originalKeyboard;
    let appliedTiny = originalTiny;

    function update() {
      scheduled = false;
      frameId = null;
      if (destroyed || suspended || document.visibilityState === 'hidden') return;
      const result = computeViewport(readInput(window, document));
      // Preserve the existing app layout throughout pinch zoom, including its
      // layout-related flags. CSS remains the fallback if mounted while zoomed.
      if (!result.canApply) return;
      const height = result.effectiveHeight + 'px';
      const compact = String(result.compactHeight);
      const keyboard = String(result.keyboardVisible);
      const tiny = String(result.tinyHeight);
      if (height !== appliedHeight) { element.style.setProperty('--app-viewport-height', height); appliedHeight = height; }
      if (compact !== appliedCompact) { element.setAttribute?.('data-compact-height', compact); appliedCompact = compact; }
      if (keyboard !== appliedKeyboard) { element.setAttribute?.('data-keyboard-visible', keyboard); appliedKeyboard = keyboard; }
      if (tiny !== appliedTiny) { element.setAttribute?.('data-tiny-height', tiny); appliedTiny = tiny; }
    }
    function schedule() {
      if (scheduled || destroyed || suspended || document.visibilityState === 'hidden') return;
      scheduled = true;
      if (typeof window.requestAnimationFrame === 'function') frameId = window.requestAnimationFrame(() => { update(); if (resumeFrames > 0 && --resumeFrames > 0) schedule(); });
      else update();
    }
    function pause() {
      suspended = true; resumeFrames = 0; scheduled = false;
      if (frameId !== null) window.cancelAnimationFrame?.(frameId); frameId = null;
    }
    function resume() {
      if (destroyed || document.visibilityState === 'hidden') return;
      suspended = false; resumeFrames = 0; scheduled = false;
      if (frameId !== null) window.cancelAnimationFrame?.(frameId); frameId = null;
      // Read before the page starts its history recovery, then allow two
      // layout frames for a WebView/keyboard transition to settle.
      update(); resumeFrames = 2; schedule();
    }
    function on(target, type, listener = schedule) {
      if (typeof target?.addEventListener !== 'function') return;
      target.addEventListener(type, listener, { passive: true });
      removers.push(() => target.removeEventListener?.(type, listener));
    }
    on(window, 'resize');
    on(window, 'orientationchange');
    on(window.visualViewport, 'resize');
    on(window.visualViewport, 'scroll');
    on(document, 'focusin');
    on(document, 'focusout');
    on(window, 'aimix:pause', pause); on(window, 'pagehide', pause);
    on(window, 'aimix:resume', resume); on(window, 'pageshow', resume);
    on(document, 'visibilitychange', () => { if (document.visibilityState === 'hidden') pause(); else resume(); });
    update();

    const controller = Object.freeze({
      collectGeometry: () => collectGeometry(window, document),
      refresh: schedule,
      destroy() {
        destroyed = true;
        removers.forEach((remove) => remove());
        if (frameId !== null) window.cancelAnimationFrame?.(frameId);
        if (originalHeight) element.style.setProperty('--app-viewport-height', originalHeight);
        else element.style.removeProperty?.('--app-viewport-height');
        for (const [name, value] of [['data-compact-height', originalCompact], ['data-keyboard-visible', originalKeyboard], ['data-tiny-height', originalTiny]]) {
          if (value === null) element.removeAttribute?.(name);
          else element.setAttribute?.(name, value);
        }
        instances.delete(document);
      }
    });
    instances.set(document, controller);
    return controller;
  }
  return Object.freeze({ computeViewport, collectGeometry, mount });
});
