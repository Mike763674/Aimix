'use strict';

// Installation is an optional browser enhancement. No permission request,
// credential access, app-data storage, or automatic installation prompt.
(() => {
  if (window.__aimixInstallReady) return;
  window.__aimixInstallReady = true;
  const loopback = ['localhost', '127.0.0.1', '[::1]', '::1'].includes(location.hostname);
  const safeOrigin = window.isSecureContext === true &&
    (location.protocol === 'https:' || (location.protocol === 'http:' && loopback));
  let pendingPrompt = null;
  let button = null;
  let note = null;
  let prompting = false;
  let installed = false;
  let requested = false;
  let observer = null;
  let apkLink = null;
  let nativeHost = false;
  const embeddedWebView = /;\s*wv\b/i.test(navigator.userAgent || '');
  let standalone;
  try { standalone = window.matchMedia?.('(display-mode: standalone)'); } catch { /* Optional capability. */ }

  function isInstalled() { return installed || standalone?.matches === true || navigator.standalone === true; }
  function refresh() {
    if (button) button.hidden = isInstalled();
    if (isInstalled()) pendingPrompt = null;
  }
  function explain(text) {
    if (!note) return;
    note.textContent = text;
    note.hidden = false;
  }
  function menuHelp() {
    return safeOrigin ? '如果浏览器支持，请在浏览器菜单中选择“添加到主屏幕”或“安装应用”。具体名称以设备为准。' :
      '请通过安全的网页入口打开 AImix，再查看浏览器菜单中的“添加到主屏幕”。';
  }

  async function chooseInstall() {
    if (prompting || isInstalled()) return;
    requested = true;
    if (!safeOrigin || !pendingPrompt) { explain(menuHelp()); return; }
    const event = pendingPrompt;
    pendingPrompt = null; // A browser install event is single-use.
    prompting = true;
    button.disabled = true;
    try {
      const result = await event.prompt();
      const choice = event.userChoice ? await event.userChoice : result;
      explain(choice?.outcome === 'accepted' ? '已提交安装请求，请按浏览器提示完成。' : '未安装。你可以稍后从浏览器菜单添加。');
    } catch { explain(menuHelp()); }
    finally { prompting = false; button.disabled = false; refresh(); }
  }

  function mount() {
    if (!apkLink) {
      apkLink = document.getElementById('download-app-link');
      if (apkLink) {
        apkLink.hidden = nativeHost || location.protocol !== 'https:';
        apkLink.addEventListener('click', event => {
          if (!nativeHost && !embeddedWebView && location.protocol === 'https:') return;
          event.preventDefault();
          explain(nativeHost ? 'App 更新请点顶部“更多操作 → 检查更新”。' :
            embeddedWebView ? '请用手机系统浏览器打开此页面下载。AImix App 内请用顶部“更多操作 → 检查更新”。' :
              '请通过已配对的 HTTPS 工作台下载 Android 安装包。');
        });
      }
    }
    if (button || document.getElementById('install-app-open')) return true;
    const anchor = document.getElementById('device-info-open');
    if (!anchor?.parentNode) return false;
    button = document.createElement('button');
    button.id = 'install-app-open';
    button.type = 'button';
    button.className = 'device-info-open install-app-open';
    button.textContent = '添加到主屏幕';
    button.setAttribute('aria-describedby', 'install-app-note');
    note = document.createElement('p');
    note.id = 'install-app-note';
    note.className = 'sidebar-intro install-app-note';
    note.hidden = true;
    note.setAttribute('role', 'status');
    note.setAttribute('aria-live', 'polite');
    anchor.after(button, note);
    button.addEventListener('click', () => { void chooseInstall(); });
    refresh();
    observer?.disconnect();
    return true;
  }

  window.addEventListener('beforeinstallprompt', event => {
    if (!safeOrigin || isInstalled() || typeof event.prompt !== 'function') return;
    event.preventDefault();
    pendingPrompt = event;
    refresh();
  });
  window.addEventListener('appinstalled', () => {
    installed = true;
    refresh();
    if (requested) explain('已添加到主屏幕。');
  });
  // The app already provides a native, confirmed updater. Its WebView download
  // listener opens a separate browser whose cookies are not this app's cookies.
  window.addEventListener('aimix:resume', () => {
    nativeHost = true;
    if (apkLink) apkLink.hidden = true;
  });
  try {
    if (standalone?.addEventListener) standalone.addEventListener('change', refresh);
    else standalone?.addListener?.(refresh);
  } catch { /* A missing display-mode listener cannot break the workbench. */ }

  function ready() {
    if (!mount() && typeof MutationObserver === 'function') {
      observer = new MutationObserver(mount);
      observer.observe(document.documentElement, { childList: true, subtree: true });
    }
    if (!safeOrigin) return;
    try {
      if (typeof navigator.serviceWorker?.register === 'function') {
        Promise.resolve(navigator.serviceWorker.register('/sw.js', { scope: '/', updateViaCache: 'none' })).catch(() => {});
      }
    } catch { /* Disabled/private storage or service workers are optional. */ }
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', ready, { once: true });
  else ready();
})();
