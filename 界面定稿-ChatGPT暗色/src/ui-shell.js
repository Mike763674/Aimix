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
    const mobile = () => media ? media.matches : Number.isFinite(window.innerWidth) && window.innerWidth <= 760;
    const wasInert = (node) => node?.inert === true || node?.hasAttribute?.('inert') === true;
    const originalPaneInert = wasInert(pane);
    const originalNavigationInert = wasInert(navigation);
    const originalNavigationRole = navigation?.getAttribute?.('role') ?? null;
    let navigationOpen = false;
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
    const originalScrollState = conversation?.aimixScroll;
    const scrollState = Object.freeze({ isFollowing: () => following && !touchActive });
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
    function handleResize() {
      if (sizeChanged()) resizePending = true;
      scheduleTimeline();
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
    function closeNavigation(restoreFocus = true) {
      const wasOpen = navigationOpen;
      navigationOpen = false;
      updateNavigation();
      if (wasOpen && restoreFocus) focus(visible(returnFocus) ? returnFocus : toggle);
      returnFocus = null;
    }
    function openNavigation() {
      if (!navigation || !toggle || !mobile()) return;
      if (navigationOpen) return;
      returnFocus = document.activeElement || toggle;
      navigationOpen = true;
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
    on(navigation, 'click', (event) => {
      const selected = event.target?.closest?.('[data-profile]');
      if (selected && !selected.disabled && navigation.contains?.(selected)) closeNavigation();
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
    function scheduleTimeline() {
      if (frame !== null || destroyed) return;
      const run = () => {
        frame = null;
        if (destroyed) return;
        if (filterFollowing !== null) { following = filterFollowing; filterFollowing = null; }
        // Recheck intent when the frame runs: a user may have scrolled upward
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
      if (event.target?.closest?.('[data-view]')) scheduleTimeline();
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
    // scroll event. These listeners never cancel native panning or zooming.
    on(conversation, 'touchstart', () => { touchActive = true; pauseFollowing(); }, { passive: true });
    const finishTouch = () => {
      touchActive = false;
      following = nearBottom();
      if (following) unread = 0;
      scheduleTimeline();
      updateJump();
    };
    on(conversation, 'touchend', finishTouch, { passive: true });
    on(conversation, 'touchcancel', finishTouch, { passive: true });
    on(conversation, 'wheel', (event) => { if (event.deltaY < 0) pauseFollowing(); }, { passive: true });
    on(conversation, 'keydown', (event) => {
      if (['ArrowUp', 'PageUp', 'Home'].includes(event.key) || (event.key === ' ' && event.shiftKey)) pauseFollowing();
    });
    on(conversation, 'scroll', () => {
      if (filterFollowing !== null) { scheduleTimeline(); return; }
      // Browsers may clamp scrollTop and emit scroll before resize observers.
      // Keep the old reading anchor until the new geometry has been restored.
      if (sizeChanged()) { resizePending = true; scheduleTimeline(); return; }
      if (restoredScrollTop !== null && Math.abs(conversation.scrollTop - restoredScrollTop) < 1) {
        restoredScrollTop = null;
        return;
      }
      restoredScrollTop = null;
      following = !touchActive && nearBottom();
      if (following) unread = 0;
      scheduleTimeline();
      updateJump();
    });
    // Native details toggles do not bubble. Re-measure after their layout
    // change so opening an older card doesn't leave "follow latest" enabled.
    on(conversation, 'toggle', (event) => {
      if (event.target?.tagName?.toLowerCase() !== 'details' || !showingTimeline()) return;
      if (sizeChanged()) { resizePending = true; scheduleTimeline(); return; }
      following = !touchActive && nearBottom();
      if (following) unread = 0;
      scheduleTimeline();
      updateJump();
    }, true);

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
            } else { const row = rowFor(record.target); if (row) changedRows.add(row); }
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
      resizeObserver = new window.ResizeObserver(handleResize);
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
        removers.forEach((remove) => remove());
        observer?.disconnect();
        resizeObserver?.disconnect();
        if (frame !== null) window.cancelAnimationFrame?.(frame);
        closeNavigation(false);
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
