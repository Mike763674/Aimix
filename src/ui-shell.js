(function (root, factory) {
  'use strict';
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.AImixUIShell = api;
  if (root.document) api.mount(root.document, root.window || root);
})(globalThis, function () {
  'use strict';
  const mounted = new WeakMap();

  function mount(document, window) {
    if (!document?.getElementById || !window) return null;
    if (mounted.has(document)) return mounted.get(document);
    const byId = (id) => document.getElementById(id);
    const toggle = byId('workspace-toggle');
    const navigation = byId('workspace-nav');
    const close = byId('workspace-close');
    const scrim = byId('sidebar-scrim');
    const pane = byId('session-pane');
    const conversation = byId('conversation');
    const preview = byId('window-preview');
    const filters = byId('timeline-filters');
    const jump = byId('jump-latest');
    const removers = [];
    const media = typeof window.matchMedia === 'function' ? window.matchMedia('(max-width: 760px)') : null;
    const reducedMotion = typeof window.matchMedia === 'function' ? window.matchMedia('(prefers-reduced-motion: reduce)') : null;
    const mobile = () => media ? media.matches : Number.isFinite(window.innerWidth) && window.innerWidth <= 760;
    const wasInert = (node) => node?.inert === true || node?.hasAttribute?.('inert') === true;
    const originalPaneInert = wasInert(pane);
    const originalNavigationInert = wasInert(navigation);
    const originalNavigationRole = navigation?.getAttribute?.('role') ?? null;
    let navigationOpen = false;
    let closingTimer = null;
    let returnFocus = null;
    let destroyed = false;
    let frame = null;
    let observer = null;
    let resizeObserver = null;
    let unread = 0;
    let profile = conversation?.dataset?.profile || '';
    let timelineRevision = conversation?.dataset?.windowRevision || '';
    // Only the actual endpoint counts as following. A 100px "near bottom"
    // zone pulls every small first scroll back before a touch gesture can move.
    const nearBottom = () => !conversation || conversation.scrollHeight - conversation.scrollTop - conversation.clientHeight <= 1;
    let following = nearBottom();
    let touchActive = false;
    let touchIntent = null;
    let resumingLatest = false;
    let navigationSwipe = null;
    let screenSwipe = null;
    let screenSwipeTarget = null;
    let screenTouch = null;
    let suppressedScreenClick = null;
    let viewReading = null;
    const originalScrollState = conversation?.aimixScroll;
    const scrollState = Object.freeze({ isFollowing: () => following && !touchActive, captureReading, restoreReading: restoreSavedReading });
    if (conversation) conversation.aimixScroll = scrollState;
    const showingTimeline = () => conversation && !conversation.hidden && (!preview || preview.hidden);
    let anchor = null;
    let rows = [];
    let rowsDirty = true;
    let resizePending = false;
    let restoredScrollTop = null;
    let filterFollowing = null;
    const size = () => ({ width: conversation?.clientWidth || 0, height: conversation?.clientHeight || 0 });
    let measuredSize = size();

    function sizeChanged() {
      const next = size();
      return showingTimeline() && (next.width !== measuredSize.width || next.height !== measuredSize.height);
    }
    function resetAnchor() {
      anchor = null;
      rowsDirty = true;
      resizePending = false;
      restoredScrollTop = null;
      measuredSize = size();
    }
    function captureAnchor() {
      if (following || !showingTimeline() || typeof conversation.getBoundingClientRect !== 'function') { anchor = null; return; }
      if (rowsDirty) {
        // Scanning classes is cheap; layout reads below are logarithmic, once
        // per animation frame rather than once per incoming record.
        rows = Array.from(conversation.children || []).filter((row) => rowFor(row) === row && !row.hidden && typeof row.getBoundingClientRect === 'function');
        rowsDirty = false;
      }
      const viewport = conversation.getBoundingClientRect();
      let lower = 0, upper = rows.length;
      while (lower < upper) {
        const middle = (lower + upper) >> 1;
        if (rows[middle].getBoundingClientRect().bottom <= viewport.top) lower = middle + 1;
        else upper = middle;
      }
      const row = rows[lower];
      const rect = row?.getBoundingClientRect();
      anchor = row && rect.bottom > viewport.top && rect.top < viewport.bottom ? {
        node: row,
        offset: rect.top - viewport.top,
        profile: conversation.dataset.profile || '',
        filter: conversation.dataset.filter || 'all'
      } : null;
    }
    function restoreAnchor() {
      if (!anchor || anchor.node.parentNode !== conversation || anchor.profile !== (conversation.dataset.profile || '') ||
          anchor.filter !== (conversation.dataset.filter || 'all') || rowFor(anchor.node) !== anchor.node) return;
      const difference = anchor.node.getBoundingClientRect().top - conversation.getBoundingClientRect().top - anchor.offset;
      if (Math.abs(difference) < 0.5) return;
      const before = conversation.scrollTop;
      conversation.scrollTop += difference;
      // Ignore only the resulting programmatic scroll, not the user's next
      // movement. A resize clamp must not silently enable follow-latest.
      if (Math.abs(conversation.scrollTop - before) >= 0.5) restoredScrollTop = conversation.scrollTop;
    }
    function captureReading() {
      if (!showingTimeline()) return null;
      if (scrollState.isFollowing()) return { rowKey: null, seq: null, offset: 0, followLatest: true };
      captureAnchor();
      const key = anchor?.node?.dataset?.rowKey;
      const seq = Number(anchor?.node?.dataset?.firstSeq ?? anchor?.node?.dataset?.seq);
      return key && Number.isSafeInteger(seq) && seq >= 0
        ? { rowKey: key, seq, offset: anchor.offset, followLatest: false } : null;
    }
    function restoreSavedReading(saved) {
      if (!conversation || !saved || typeof saved.followLatest !== 'boolean') return false;
      touchActive = false;
      if (saved.followLatest) {
        following = true; filterFollowing = true; unread = 0;
        conversation.scrollTop = conversation.scrollHeight; resetAnchor(); scheduleTimeline(); return true;
      }
      const row = Array.from(conversation.children || []).find(node => node.dataset?.rowKey === saved.rowKey ||
        (Number.isSafeInteger(saved.seq) && Number(node.dataset?.firstSeq ?? node.dataset?.seq) === saved.seq));
      if (!row || typeof row.getBoundingClientRect !== 'function' || typeof conversation.getBoundingClientRect !== 'function' || !Number.isFinite(saved.offset)) return false;
      following = false; filterFollowing = false;
      conversation.scrollTop += row.getBoundingClientRect().top - conversation.getBoundingClientRect().top - saved.offset;
      resetAnchor(); restoredScrollTop = conversation.scrollTop;
      scheduleTimeline(); updateJump(); return true;
    }
    function handleResize() {
      if (sizeChanged()) resizePending = true;
      scheduleTimeline();
    }
    function handleObservedResize() {
      if (destroyed) return;
      // A pending filter transition owns the next frame; leave its order alone.
      if (!sizeChanged() || filterFollowing !== null) { handleResize(); return; }
      // ResizeObserver runs after layout and before paint. Correcting here
      // keeps the endpoint or the reading row still when the composer area
      // changes height; the next frame would show one displaced frame first.
      resizePending = true;
      syncTimeline();
    }

    function on(target, type, handler, options) {
      if (typeof target?.addEventListener !== 'function') return;
      target.addEventListener(type, handler, options);
      removers.push(() => target.removeEventListener?.(type, handler, options));
    }
    function inert(node, value) {
      if (!node) return;
      node.inert = value;
      if (value) node.setAttribute?.('inert', '');
      else node.removeAttribute?.('inert');
    }
    function visible(node) {
      if (!node || node.disabled || node.hidden || node.isConnected === false) return false;
      if (node.closest?.('[hidden], [inert]')) return false;
      return typeof node.getClientRects !== 'function' || node.getClientRects().length > 0;
    }
    function focusableNavigation() {
      return Array.from(navigation?.querySelectorAll?.('button, a[href], input, select, textarea, [tabindex]') || [])
        .filter((node) => visible(node) && node.getAttribute?.('tabindex') !== '-1');
    }
    function focus(node) {
      if (visible(node)) node.focus?.({ preventScroll: true });
    }
    function acceptsText(node) {
      return ['input', 'textarea', 'select'].includes(String(node?.tagName || '').toLowerCase()) ||
        node?.isContentEditable === true || node?.getAttribute?.('role') === 'textbox';
    }
    function updateNavigation() {
      document.body?.classList?.toggle('nav-open', navigationOpen && mobile());
      toggle?.setAttribute?.('aria-expanded', String(navigationOpen && mobile()));
      if (scrim) { scrim.hidden = !navigationOpen || !mobile(); scrim.tabIndex = -1; }
      inert(navigation, mobile() ? !navigationOpen : false);
      navigation?.setAttribute?.('aria-hidden', String(mobile() && !navigationOpen));
      inert(pane, navigationOpen && mobile() ? true : originalPaneInert);
      if (navigationOpen && mobile()) {
        navigation?.setAttribute?.('role', 'dialog');
        navigation?.setAttribute?.('aria-modal', 'true');
      } else {
        if (originalNavigationRole === null) navigation?.removeAttribute?.('role');
        else navigation?.setAttribute?.('role', originalNavigationRole);
        navigation?.removeAttribute?.('aria-modal');
      }
    }
    function finishClosing() {
      if (closingTimer !== null) window.clearTimeout?.(closingTimer);
      closingTimer = null;
      document.body?.classList?.toggle('nav-closing', false);
    }
    function startClosing() {
      finishClosing();
      // Purely visual. The drawer is already inert and the conversation is
      // interactive again; the timer covers a skipped animationend event.
      if (!mobile() || reducedMotion?.matches || typeof window.setTimeout !== 'function') return;
      document.body?.classList?.toggle('nav-closing', true);
      closingTimer = window.setTimeout(finishClosing, 260);
    }
    function closeNavigation(restoreFocus = true) {
      const wasOpen = navigationOpen;
      navigationSwipe = null;
      navigationOpen = false;
      updateNavigation();
      if (wasOpen) startClosing();
      else if (!mobile()) finishClosing();
      // Returning to the previous editor reopens a phone's keyboard even when
      // the user only selected a conversation. Restore a navigation control;
      // text input gets focus when the user explicitly taps it again.
      if (wasOpen && restoreFocus) focus(visible(returnFocus) && !acceptsText(returnFocus) ? returnFocus : toggle);
      returnFocus = null;
    }
    function openNavigation() {
      if (!navigation || !toggle || !mobile()) return;
      if (navigationOpen) return;
      navigationSwipe = null;
      returnFocus = document.activeElement || toggle;
      navigationOpen = true;
      finishClosing();
      updateNavigation();
      const first = focusableNavigation()[0];
      if (first) focus(first);
      else { navigation.setAttribute?.('tabindex', '-1'); navigation.focus?.({ preventScroll: true }); }
    }
    function syncLayout() {
      if (!mobile()) {
        closeNavigation(false);
        if (navigation?.contains?.(document.activeElement) && !visible(document.activeElement)) focus(focusableNavigation()[0]);
      } else {
        updateNavigation();
        if (!navigationOpen && navigation?.contains?.(document.activeElement)) focus(toggle);
      }
    }

    on(toggle, 'click', (event) => {
      event.preventDefault?.();
      if (navigationOpen) closeNavigation();
      else openNavigation();
    });
    on(close, 'click', () => closeNavigation());
    on(scrim, 'click', () => closeNavigation());
    for (const type of ['animationend', 'animationcancel']) {
      on(navigation, type, (event) => {
        if (closingTimer !== null && event.target === navigation && event.animationName === 'aimix-drawer-out') finishClosing();
      });
    }
    on(navigation, 'click', (event) => {
      const selected = event.target?.closest?.('[data-profile]');
      // Selecting a live window can redraw the list before this event bubbles.
      // Its original event path still identifies the row that was in the drawer.
      const originalPath = event.composedPath?.() || [];
      const inside = navigation.contains?.(selected) || (originalPath.includes(navigation) && originalPath.includes(selected));
      if (selected && !selected.disabled && inside) closeNavigation();
    });
    on(document, 'keydown', (event) => {
      if (!navigationOpen || !mobile()) return;
      if (event.key === 'Escape') { event.preventDefault?.(); closeNavigation(); return; }
      if (event.key !== 'Tab') return;
      const items = focusableNavigation();
      if (!items.length) { event.preventDefault?.(); navigation.focus?.({ preventScroll: true }); return; }
      const first = items[0];
      const last = items.at(-1);
      const outside = !navigation.contains?.(document.activeElement);
      if (event.shiftKey && (document.activeElement === first || outside)) { event.preventDefault?.(); focus(last); }
      else if (!event.shiftKey && (document.activeElement === last || outside)) { event.preventDefault?.(); focus(first); }
    });

    function updateJump() {
      if (!jump || !conversation) return;
      jump.hidden = !showingTimeline() || (following && unread === 0);
      const label = unread ? '回到最新 · ' + unread + ' 条更新' : '回到最新';
      jump.textContent = label;
      jump.setAttribute?.('aria-label', label);
    }
    function moveToLatest() {
      if (!conversation) return;
      conversation.aimixTimeline?.showLatest?.();
      conversation.scrollTop = conversation.scrollHeight;
      following = true;
      unread = 0;
      resetAnchor();
      updateJump();
    }
    // The page keeps a reader's rows pinned while following is paused. Once
    // the reader is back at the newest rendered row, let it show what arrived.
    function resumeLatest(recompute) {
      const timeline = conversation?.aimixTimeline;
      if (resumingLatest || typeof timeline?.resumeLatest !== 'function') return;
      let revealed = false;
      resumingLatest = true;
      // A tap keeps following, so the page may go straight to the newest row.
      try { revealed = timeline.resumeLatest({ follow: !recompute }) === true; }
      finally { resumingLatest = false; }
      // Revealed rows sit below the previous endpoint. A reader who scrolled
      // here continues downward at their own pace; only a tap keeps following.
      if (revealed && recompute) following = !touchActive && nearBottom();
    }
    function syncTimeline() {
      if (filterFollowing !== null) { following = filterFollowing; filterFollowing = null; }
      // Recheck intent when this runs: a user may have scrolled upward
      // since the mutation callback was queued.
      if (scrollState.isFollowing() && showingTimeline()) {
        conversation.scrollTop = conversation.scrollHeight;
        unread = 0;
      } else if (showingTimeline() && (resizePending || sizeChanged())) {
        restoreAnchor();
      }
      if (showingTimeline()) {
        measuredSize = size();
        resizePending = false;
        captureAnchor();
      }
      updateJump();
    }
    function scheduleTimeline() {
      if (frame !== null || destroyed) return;
      const run = () => {
        frame = null;
        if (destroyed) return;
        syncTimeline();
      };
      if (typeof window.requestAnimationFrame === 'function') frame = window.requestAnimationFrame(run);
      else run();
    }
    function setFilter(value) {
      if (!conversation || !['all', 'messages', 'activities'].includes(value)) return;
      const changed = conversation.dataset.filter !== value;
      const beforeFollow = following;
      const transition = changed ? conversation.aimixTimeline?.prepareFilter?.(value, { follow: beforeFollow }) : null;
      if (changed) { unread = 0; resetAnchor(); filterFollowing = beforeFollow; }
      conversation.dataset.filter = value;
      if (changed) conversation.aimixTimeline?.setFilter?.(value, transition || { follow: beforeFollow });
      following = beforeFollow;
      if (changed && !beforeFollow) restoredScrollTop = conversation.scrollTop;
      for (const button of filters?.querySelectorAll?.('[data-timeline-filter]') || []) {
        button.setAttribute?.('aria-pressed', String(button.dataset.timelineFilter === value));
      }
      scheduleTimeline();
    }
    on(filters, 'click', (event) => {
      const button = event.target?.closest?.('[data-timeline-filter]');
      if (button && !button.disabled && filters.contains?.(button)) setFilter(button.dataset.timelineFilter);
    });
    on(document, 'click', (event) => {
      const button = event.target?.closest?.('[data-view]');
      if (button?.dataset.view === 'window' && visible(button) && showingTimeline()) {
        viewReading = { profile: conversation.dataset.profile || '', identity: preview?.dataset?.screenIdentity || '',
          saved: captureReading(), top: conversation.scrollTop, following };
      }
    }, true);
    on(document, 'click', (event) => {
      const button = event.target?.closest?.('[data-view]');
      if (!button) return;
      if (button.dataset.view === 'text' && viewReading && showingTimeline()) {
        const previous = viewReading; viewReading = null;
        if (previous.profile === (conversation.dataset.profile || '') && previous.identity === (preview?.dataset?.screenIdentity || '')) {
          following = previous.following;
          if (!restoreSavedReading(previous.saved)) {
            if (following) conversation.scrollTop = conversation.scrollHeight;
            else conversation.scrollTop = previous.top;
            resetAnchor(); restoredScrollTop = conversation.scrollTop;
          }
        }
      }
      scheduleTimeline();
    });
    on(jump, 'click', moveToLatest);
    function pauseFollowing() {
      following = false;
      filterFollowing = null;
      restoredScrollTop = null;
      scheduleTimeline();
      updateJump();
    }
    // Stop scheduled/SSE following before the browser delivers its first
    // scroll event. Vertical reading and pinch zoom remain native.
    function beginNavigationSwipe(event, closing, threshold) {
      navigationSwipe = null;
      const excluded = closing ? 'pre, code, table, input, textarea, select, [contenteditable="true"]' :
        'pre, code, table, input, textarea, select, button, a, [contenteditable="true"]';
      if (!mobile() || navigationOpen !== closing || event.touches?.length !== 1 ||
          event.target?.closest?.(excluded) ||
          String(window.getSelection?.() || '').trim()) return;
      const point = event.touches[0];
      navigationSwipe = { x: point.clientX, y: point.clientY, at: Date.now(), identifier: point.identifier, closing, threshold };
    }
    function moveNavigationSwipe(event) {
      if (!navigationSwipe) return;
      const point = event.touches?.length === 1 ? event.touches[0] : null;
      const direction = navigationSwipe.closing ? -1 : 1;
      if (!mobile() || navigationOpen !== navigationSwipe.closing || !point || point.identifier !== navigationSwipe.identifier ||
          Math.abs(point.clientY - navigationSwipe.y) > 40 || direction * (point.clientX - navigationSwipe.x) < -12 ||
          String(window.getSelection?.() || '').trim()) navigationSwipe = null;
    }
    function endNavigationSwipe(event) {
      if (navigationSwipe && otherTouchEnded(event, navigationSwipe.identifier)) return;
      const start = navigationSwipe; navigationSwipe = null;
      if (!start || !mobile() || navigationOpen !== start.closing || event.touches?.length ||
          Date.now() - start.at > 1000 || String(window.getSelection?.() || '').trim()) return;
      const point = Array.from(event.changedTouches || []).find(value => value.identifier === start.identifier);
      if (!point) return;
      const distance = (start.closing ? -1 : 1) * (point.clientX - start.x), dy = Math.abs(point.clientY - start.y);
      if (distance >= start.threshold && distance > 2.5 * dy && dy <= 40) {
        // A swipe beginning on a profile/action must not become a click when
        // the drawer disappears. Only a recognized horizontal swipe is canceled.
        event.preventDefault?.();
        if (start.closing) closeNavigation(); else openNavigation();
      }
    }
    function viewButton(view) {
      return Array.from(pane?.querySelectorAll?.('[data-view]') || []).find(button => button.dataset.view === view);
    }
    function modalOpen() {
      return Array.from(document.querySelectorAll?.('dialog, [aria-modal="true"]') || []).some(node =>
        (String(node.tagName).toLowerCase() === 'dialog' ? node.open || node.hasAttribute?.('open') : node.getAttribute?.('aria-modal') === 'true') && visible(node));
    }
    function screenSwitchAllowed(view) {
      // Touch events also come from unfolded phones and landscape layouts
      // wider than the mobile navigation breakpoint.
      return !navigationOpen && !modalOpen() && preview?.classList?.contains('screen-mode') &&
        visible(viewButton('window')) && visible(viewButton(view)) &&
        (view === 'window' ? showingTimeline() : conversation?.hidden && !preview.hidden);
    }
    function swipePath(target, surface) {
      const nodes = [];
      for (let node = target?.nodeType === 3 ? target.parentNode : target; node && node !== surface; node = node.parentNode) nodes.push(node);
      nodes.push(surface); return nodes;
    }
    function textSelected() {
      const selected = window.getSelection?.();
      return selected?.isCollapsed === false || String(selected || '').length > 0;
    }
    function hasHorizontalRoom(nodes, direction) {
      return nodes.some(node => {
        const maximum = Number(node?.scrollWidth) - Number(node?.clientWidth);
        if (!(maximum > 1)) return false;
        const style = window.getComputedStyle?.(node);
        if (style && !['auto', 'scroll', 'overlay'].includes(style.overflowX)) return false;
        // Chromium/WebView use negative scrollLeft for RTL. Convert to a
        // physical left offset so the finger direction keeps its meaning.
        const left = style?.direction === 'rtl' ? maximum + (node.scrollLeft || 0) : node.scrollLeft || 0;
        return direction > 0 ? left > 1 : left < maximum - 1;
      });
    }
    function clearScreenSwipe(event) {
      if (event && screenSwipe && otherTouchEnded(event, screenSwipe.identifier)) return;
      screenSwipe = null;
      if (!screenSwipeTarget) return;
      screenSwipeTarget.removeEventListener?.('touchmove', moveScreenSwipe);
      screenSwipeTarget.removeEventListener?.('touchend', endScreenSwipe);
      screenSwipeTarget.removeEventListener?.('touchcancel', clearScreenSwipe);
      screenSwipeTarget = null;
    }
    function releaseScreenTouch() {
      if (!screenTouch) return;
      screenTouch.target.removeEventListener?.('touchend', finishScreenTouch);
      screenTouch.target.removeEventListener?.('touchcancel', finishScreenTouch);
      screenTouch = null;
    }
    function finishScreenTouch(event) {
      const tracked = screenTouch;
      if (!tracked) return;
      if (otherTouchEnded(event, tracked.identifier)) return;
      releaseScreenTouch();
      if (screenSwipe?.identifier === tracked.identifier) clearScreenSwipe();
      // This listener outlives a rejected swipe candidate. The original node
      // can be detached, so the surface may never receive the end/cancel event.
      if (tracked.view === 'window') finishTouch(event);
    }
    function beginScreenSwipe(event, view, surface) {
      clearScreenSwipe();
      if (event.touches?.length === 1) releaseScreenTouch();
      const blocked = 'input, textarea, select, dialog, [contenteditable="true"], [role="textbox"], [role="slider"], [role="spinbutton"], [role="combobox"], [aria-modal="true"]';
      if (!screenSwitchAllowed(view) || event.touches?.length !== 1 || event.target?.closest?.(blocked) || textSelected()) return;
      const nodes = swipePath(event.target, surface), direction = view === 'window' ? -1 : 1;
      if (nodes.some(acceptsText) || hasHorizontalRoom(nodes, direction)) return;
      const point = event.touches[0];
      const anchor = event.target?.closest?.('.activity-card, .message') || event.target;
      screenSwipe = { view, surface, target: event.target, anchor, activation: event.target?.closest?.('summary, a, button, label, [role="button"], [role="link"]') || event.target, direction, nodes,
        scroll: nodes.map(node => [node.scrollTop || 0, node.scrollLeft || 0]),
        x: point.clientX, y: point.clientY, at: Date.now(), identifier: point.identifier,
        profile: conversation?.dataset?.profile || '', identity: preview?.dataset?.screenIdentity || '' };
      // Streaming updates replace preview/body children. Touch events can keep
      // targeting the detached original node, so retain this gesture's listeners
      // there until it ends while its stable card/message still belongs here.
      if (event.target !== surface && event.target?.addEventListener) {
        screenSwipeTarget = event.target;
        screenSwipeTarget.addEventListener('touchmove', moveScreenSwipe, { passive: true });
        screenSwipeTarget.addEventListener('touchend', endScreenSwipe, { passive: false });
        screenSwipeTarget.addEventListener('touchcancel', clearScreenSwipe, { passive: true });
        screenTouch = { target: event.target, identifier: point.identifier, view };
        screenTouch.target.addEventListener('touchend', finishScreenTouch, { passive: true });
        screenTouch.target.addEventListener('touchcancel', finishScreenTouch, { passive: true });
      }
    }
    function validScreenSwipe(start) {
      const activeNode = node => node === start?.surface || start?.surface?.contains?.(node);
      return start && screenSwitchAllowed(start.view) && start.surface?.contains?.(start.anchor) &&
        start.profile === (conversation?.dataset?.profile || '') && start.identity === (preview?.dataset?.screenIdentity || '') &&
        !textSelected() && !hasHorizontalRoom(start.nodes.filter(activeNode), start.direction) &&
        start.nodes.every((node, index) => activeNode(node) ? Math.abs((node.scrollTop || 0) - start.scroll[index][0]) < 2 &&
          Math.abs((node.scrollLeft || 0) - start.scroll[index][1]) < 2 : node.isConnected === false);
    }
    function moveScreenSwipe(event) {
      const start = screenSwipe, point = event.touches?.length === 1 ? event.touches[0] : null;
      if (!start) return;
      const dx = point ? point.clientX - start.x : 0, dy = point ? Math.abs(point.clientY - start.y) : 0;
      if (!point || point.identifier !== start.identifier || !validScreenSwipe(start) || dy > 40 ||
          (dy > 12 && dy > Math.abs(dx)) || start.direction * dx < -12) clearScreenSwipe();
    }
    function endScreenSwipe(event) {
      if (screenSwipe && otherTouchEnded(event, screenSwipe.identifier)) return;
      const start = screenSwipe; clearScreenSwipe();
      if (!validScreenSwipe(start) || event.touches?.length || Date.now() - start.at > 1000) return;
      const point = Array.from(event.changedTouches || []).find(value => value.identifier === start.identifier);
      if (!point) return;
      const distance = start.direction * (point.clientX - start.x), dy = Math.abs(point.clientY - start.y);
      if (distance < 56 || distance <= 2 * dy || dy > 40) return;
      event.preventDefault?.();
      navigationSwipe = null;
      suppressedScreenClick = { target: start.surface.contains(start.activation) ? start.activation : start.anchor,
        surface: start.surface, x: point.clientX, y: point.clientY, until: Date.now() + 800 };
      // End timeline touch intent before its layout is hidden. Reading the
      // dimensions afterwards can incorrectly turn historical reading into
      // follow-latest and jump on the return swipe.
      if (start.view === 'window') finishTouch(event);
      viewButton(start.view)?.click?.();
    }
    on(conversation, 'touchstart', event => {
      // A touch pauses following at once, but a plain tap must not end it.
      // Remember what the finger interrupted until it lifts.
      const point = event.touches?.length === 1 ? event.touches[0] : null;
      // A second finger (a pinch) keeps the first finger's intent; it is no longer a tap.
      if (point) touchIntent = { following, top: conversation.scrollTop, x: point.clientX, y: point.clientY, identifier: point.identifier };
      else if (touchIntent) touchIntent.moved = true;
      touchActive = true; pauseFollowing(); beginNavigationSwipe(event, false, 72); beginScreenSwipe(event, 'window', conversation);
      // Reading also owns this touch when there is no window view
      // or when code/selection excluded a swipe. A streaming render
      // may replace the target before lift; its end still must release reading.
      if (point && !screenTouch && event.target !== conversation && event.target?.addEventListener) {
        screenTouch = { target: event.target, identifier: point.identifier, view: 'window' };
        screenTouch.target.addEventListener('touchend', finishScreenTouch, { passive: true });
        screenTouch.target.addEventListener('touchcancel', finishScreenTouch, { passive: true });
      }
    }, { passive: true });
    on(preview, 'touchstart', event => { navigationSwipe = null; beginScreenSwipe(event, 'text', preview); }, { passive: true });
    on(document, 'touchstart', event => {
      // A new touch is a new intent; do not swallow the user's next real tap.
      suppressedScreenClick = null;
      // A second finger can land outside the original surface, so its event
      // never bubbles through that surface. Cancel there as well.
      if (event.touches?.length !== 1) { if (touchIntent) touchIntent.moved = true; clearScreenSwipe(); navigationSwipe = null; }
    }, { passive: true, capture: true });
    on(document, 'touchmove', event => {
      if (!touchIntent) return;
      const point = event.touches?.length === 1 ? event.touches[0] : null;
      if (!point || point.identifier !== touchIntent.identifier || Math.abs(point.clientX - touchIntent.x) > 10 || Math.abs(point.clientY - touchIntent.y) > 10) touchIntent.moved = true;
    }, { passive: true, capture: true });
    on(document, 'pointerdown', event => {
      if (event.pointerType === 'mouse' || event.pointerType === 'pen') suppressedScreenClick = null;
    }, { passive: true, capture: true });
    on(document, 'click', event => {
      const suppressed = suppressedScreenClick;
      if (!suppressed || Date.now() > suppressed.until) { suppressedScreenClick = null; return; }
      // Keyboard activation and the view button's programmatic click are not
      // compatibility clicks. Only suppress the touch click left by a swipe.
      if (!(event.detail > 0 || event.sourceCapabilities?.firesTouchEvents === true || event.pointerType === 'touch')) return;
      const related = event.target === suppressed.target || suppressed.target?.contains?.(event.target) || event.target?.contains?.(suppressed.target);
      const inContent = conversation?.contains?.(event.target) || preview?.contains?.(event.target);
      const atRelease = Number.isFinite(event.clientX) && Number.isFinite(event.clientY) &&
        Math.abs(event.clientX - suppressed.x) <= 28 && Math.abs(event.clientY - suppressed.y) <= 28;
      if (!related && !(inContent && atRelease)) return;
      suppressedScreenClick = null;
      event.preventDefault?.(); event.stopImmediatePropagation?.(); event.stopPropagation?.();
    }, true);
    for (const [surface, threshold] of [[navigation, 72], [scrim, 28]]) {
      // The exposed scrim is narrower than the drawer on small phones.
      on(surface, 'touchstart', event => beginNavigationSwipe(event, true, threshold), { passive: true });
    }
    for (const surface of [conversation, navigation, scrim]) {
      on(surface, 'touchmove', moveNavigationSwipe, { passive: true });
      on(surface, 'touchend', endNavigationSwipe, { passive: false });
      on(surface, 'touchcancel', event => { if (!navigationSwipe || !otherTouchEnded(event, navigationSwipe.identifier)) navigationSwipe = null; }, { passive: true });
    }
    for (const surface of [conversation, preview]) {
      on(surface, 'touchmove', moveScreenSwipe, { passive: true });
      on(surface, 'touchend', endScreenSwipe, { passive: false });
      on(surface, 'touchcancel', clearScreenSwipe, { passive: true });
    }
    function otherTouchEnded(event, identifier) {
      return Array.from(event.touches || []).some(point => point.identifier === identifier) ||
        Boolean(event.changedTouches?.length && !Array.from(event.changedTouches).some(point => point.identifier === identifier));
    }
    const finishTouch = (event) => {
      // The touch ends when its last finger lifts. While any finger is still
      // down (one finger of a pinch lifted first), reading stays paused, so
      // arriving records cannot pull the view to the bottom mid-gesture.
      if (event?.touches?.length) return;
      releaseScreenTouch();
      const intent = touchIntent, finished = !touchActive && !intent;
      touchIntent = null;
      touchActive = false;
      // One lift can arrive twice: at the original, possibly detached target
      // and at the surface. The first delivery has already decided.
      if (!finished && showingTimeline()) {
        // A cancelled touch (long-press menu, system gesture) may still have
        // its finger down, so only a completed lift can count as a tap.
        const point = intent?.following && event?.type === 'touchend' && !event.touches?.length
          ? Array.from(event.changedTouches || []).find(value => value.identifier === intent.identifier) : null;
        // Tapping a card or link while following never asked to leave the
        // latest record, even if records arrived under the resting finger.
        const tapped = Boolean(point) && Math.abs(point.clientX - intent.x) <= 10 && Math.abs(point.clientY - intent.y) <= 10 &&
          Math.abs(conversation.scrollTop - intent.top) < 1 && !textSelected();
        following = tapped || nearBottom();
        if (following) resumeLatest(!tapped);
      }
      if (following) unread = 0;
      scheduleTimeline();
      updateJump();
    };
    on(conversation, 'touchend', finishTouch, { passive: true });
    on(conversation, 'touchcancel', finishTouch, { passive: true });
    function finishLifecycleTouch() {
      // System navigation may suspend a WebView without a touchend/cancel.
      // Restore only the follow intent interrupted by a stationary touch;
      // scrolling, selection and historical reading keep their own position.
      const resumeFollowing = touchActive && touchIntent?.following && !touchIntent.moved &&
        Math.abs(conversation.scrollTop - touchIntent.top) < 1 && !textSelected();
      touchActive = false; touchIntent = null; navigationSwipe = null;
      clearScreenSwipe(); releaseScreenTouch(); suppressedScreenClick = null;
      if (resumeFollowing) { following = true; unread = 0; }
      updateJump();
    }
    // Capture runs before app.js checkpoints or starts its resume read.
    for (const type of ['pagehide', 'pageshow', 'aimix:pause', 'aimix:resume']) on(window, type, finishLifecycleTouch, { capture: true });
    on(document, 'visibilitychange', finishLifecycleTouch, { capture: true });
    on(conversation, 'wheel', (event) => { if (event.deltaY < 0) pauseFollowing(); }, { passive: true });
    on(conversation, 'keydown', (event) => {
      if (['ArrowUp', 'PageUp', 'Home'].includes(event.key) || (event.key === ' ' && event.shiftKey)) pauseFollowing();
    });
    on(conversation, 'scroll', () => {
      if (!showingTimeline()) return;
      if (filterFollowing !== null) { scheduleTimeline(); return; }
      // Browsers may clamp scrollTop and emit scroll before resize observers.
      // Keep the old reading anchor until the new geometry has been restored.
      if (sizeChanged()) { resizePending = true; scheduleTimeline(); return; }
      if (restoredScrollTop !== null && Math.abs(conversation.scrollTop - restoredScrollTop) < 1) {
        restoredScrollTop = null;
        return;
      }
      restoredScrollTop = null;
      const wasFollowing = following;
      following = !touchActive && nearBottom();
      if (following && !wasFollowing) resumeLatest(true);
      if (following) unread = 0;
      scheduleTimeline();
      updateJump();
    });
    // Native details toggles do not bubble. Re-measure after their layout
    // change so opening an older card doesn't leave "follow latest" enabled.
    on(conversation, 'toggle', (event) => {
      if (event.target?.tagName?.toLowerCase() !== 'details' || !showingTimeline()) return;
      if (sizeChanged()) { resizePending = true; scheduleTimeline(); return; }
      const wasFollowing = following;
      following = !touchActive && nearBottom();
      if (following && !wasFollowing) resumeLatest(true);
      if (following) unread = 0;
      scheduleTimeline();
      updateJump();
    }, true);

    // The copy button's own feedback ("已复制" and its reset) is not an update of the record.
    function copyFeedback(node) {
      for (let element = node?.nodeType === 3 ? node.parentNode : node; element && element !== conversation; element = element.parentNode) {
        if (typeof element.className === 'string' && element.className.split(/\s+/).includes('message-copy-control')) return true;
      }
      return false;
    }
    function rowFor(node) {
      let row = node?.nodeType === 3 ? node.parentNode : node;
      while (row && row.parentNode !== conversation) row = row.parentNode;
      const classes = typeof row?.className === 'string' ? row.className.split(/\s+/) : [];
      const message = classes.includes('message');
      const activity = classes.includes('activity-card');
      if (!row || (!message && !activity)) return null;
      const filter = conversation.dataset.filter;
      if ((filter === 'messages' && !message) || (filter === 'activities' && !activity)) return null;
      return row;
    }
    if (conversation && typeof window.MutationObserver === 'function') {
      observer = new window.MutationObserver((records) => {
        rowsDirty = true;
        const nextProfile = conversation.dataset.profile || '';
        const nextRevision = conversation.dataset.windowRevision || '';
        const windowChanged = nextRevision !== timelineRevision;
        timelineRevision = nextRevision;
        if (nextProfile !== profile) {
          profile = nextProfile;
          viewReading = null; clearScreenSwipe();
          unread = 0;
          following = true;
          resetAnchor();
        } else if (windowChanged) {
          const reason = conversation.dataset.windowReason;
          if (reason === 'latest' || reason === 'profile') { following = true; unread = 0; }
          else if (reason === 'filter') unread = 0;
          else if (reason === 'load-more') following = false;
          resetAnchor();
        } else {
          const changedRows = new Set();
          for (const record of records) {
            if (record.type === 'attributes') continue;
            if (record.target === conversation) {
              for (const node of record.addedNodes || []) { const row = rowFor(node); if (row) changedRows.add(row); }
            } else if (!copyFeedback(record.target)) { const row = rowFor(record.target); if (row) changedRows.add(row); }
          }
          unread += changedRows.size;
        }
        scheduleTimeline();
      });
      observer.observe(conversation, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['data-profile', 'hidden', 'data-window-revision'] });
    }
    if (media?.addEventListener) on(media, 'change', syncLayout);
    else if (media?.addListener) { media.addListener(syncLayout); removers.push(() => media.removeListener?.(syncLayout)); }
    on(window, 'resize', () => { syncLayout(); handleResize(); });
    if (conversation && typeof window.ResizeObserver === 'function') {
      resizeObserver = new window.ResizeObserver(handleObservedResize);
      resizeObserver.observe(conversation);
    }
    syncLayout();
    setFilter(conversation?.dataset?.filter || 'all');
    updateJump();

    const controller = Object.freeze({
      openNavigation,
      closeNavigation,
      setFilter,
      moveToLatest,
      destroy() {
        destroyed = true;
        clearScreenSwipe();
        releaseScreenTouch();
        removers.forEach((remove) => remove());
        observer?.disconnect();
        resizeObserver?.disconnect();
        if (frame !== null) window.cancelAnimationFrame?.(frame);
        closeNavigation(false);
        finishClosing();
        inert(navigation, originalNavigationInert);
        inert(pane, originalPaneInert);
        navigation?.removeAttribute?.('aria-hidden');
        if (conversation?.aimixScroll === scrollState) {
          if (originalScrollState === undefined) delete conversation.aimixScroll;
          else conversation.aimixScroll = originalScrollState;
        }
        mounted.delete(document);
      }
    });
    mounted.set(document, controller);
    return controller;
  }
  return Object.freeze({ mount });
});
