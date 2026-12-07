(function (root, factory) {
  'use strict';
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.AImixDeviceInfo = api;
  if (root.document) api.mount(root.document, root.window || root, root.AImixDeviceViewport, root.AImixUIShell);
})(globalThis, function () {
  'use strict';
  const mounted = new WeakSet();
  const finite = (number) => typeof number === 'number' && Number.isFinite(number) ? Number(number.toFixed(2)) : null;
  function formatReport(geometry = {}) {
    return JSON.stringify({ adaptationTarget: '手机屏幕', units: 'CSS px',
      layout: { width: finite(geometry.width), height: finite(geometry.height) },
      visual: { width: finite(geometry.visualWidth), height: finite(geometry.visualHeight) },
      scale: finite(geometry.scale), dpr: finite(geometry.dpr) }, null, 2);
  }
  function mount(document, window, viewport, shell) {
    const byId = (id) => document.getElementById(id);
    const open = byId('device-info-open');
    const dialog = byId('device-info-dialog');
    if (!open || !dialog || !viewport || mounted.has(document)) return;
    mounted.add(document);
    const dimensions = (width, height) => width && height ? width + ' × ' + height : '浏览器未提供';
    function refresh() {
      const geometry = viewport.collectGeometry(window, document);
      byId('device-layout-size').textContent = dimensions(geometry.width, geometry.height);
      byId('device-visual-size').textContent = dimensions(geometry.visualWidth, geometry.visualHeight);
      byId('device-scale').textContent = geometry.scale === null ? '—' : finite(geometry.scale) + '×';
      byId('device-dpr').textContent = geometry.dpr === null ? '—' : String(finite(geometry.dpr));
      byId('device-report').value = formatReport(geometry);
    }
    function restoreFocus() {
      const target = open.getClientRects().length ? open : byId('workspace-toggle');
      target?.focus({ preventScroll: true });
    }
    function close() {
      if (typeof dialog.close === 'function') dialog.close();
      else { dialog.removeAttribute('open'); restoreFocus(); }
    }
    open.addEventListener('click', () => {
      shell?.mount(document, window)?.closeNavigation(false);
      refresh();
      byId('device-info-feedback').textContent = '';
      if (typeof dialog.showModal === 'function') dialog.showModal();
      else dialog.setAttribute('open', '');
      byId('device-info-close').focus({ preventScroll: true });
    });
    byId('device-info-close').addEventListener('click', close);
    dialog.addEventListener('close', restoreFocus);
    dialog.addEventListener('cancel', (event) => { event.preventDefault(); close(); });
    byId('device-info-copy').addEventListener('click', async () => {
      refresh();
      try {
        if (!window.navigator?.clipboard?.writeText) throw new Error('clipboard unavailable');
        await window.navigator.clipboard.writeText(byId('device-report').value);
        byId('device-info-feedback').textContent = '已复制，仅包含尺寸与缩放';
      } catch {
        byId('device-report').focus();
        byId('device-report').select();
        byId('device-info-feedback').textContent = '请长按选中文本复制';
      }
    });
    const onResize = () => { if (dialog.open || dialog.hasAttribute('open')) refresh(); };
    window.addEventListener('resize', onResize);
    window.visualViewport?.addEventListener('resize', onResize);
  }
  return Object.freeze({ formatReport, mount });
});
