(function (root, factory) {
  'use strict';
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.AImixPairPage = api;
  if (root.document) api.mount(root.document, root.window || root);
})(globalThis, function () {
  'use strict';
  const codePattern = /^[A-Za-z0-9_-]{43}$/;
  const mounted = new WeakMap();

  function mount(document, window, fetcher = (url, options) => window.fetch(url, options)) {
    if (!document?.getElementById || !window) return null;
    if (mounted.has(document)) return mounted.get(document);
    // Remove URL secrets synchronously, before inspecting the form or making
    // any request. Query parameters are never accepted as pairing input.
    const fragment = typeof window.location?.hash === 'string' ? window.location.hash : '';
    const pathname = window.location?.pathname?.startsWith('/') ? window.location.pathname : '/gateway/pair';
    let cleanUrl = true;
    if (fragment || window.location?.search) {
      try { window.history.replaceState(null, '', pathname); }
      catch {
        cleanUrl = false;
        try { window.location.replace(pathname); } catch { /* Submission stays disabled. */ }
      }
    }
    const form = document.getElementById('pair-form');
    const code = document.getElementById('pair-code');
    const label = document.getElementById('pair-label');
    const submit = document.getElementById('pair-submit');
    const status = document.getElementById('pair-status');
    const check = document.getElementById('pair-check');
    if (!form || !code || !label || !submit || !status || !check) return null;
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(window.location?.hostname);
    const secureOrigin = window.location?.protocol === 'https:' || (window.location?.protocol === 'http:' && local);
    let phase = 'checking';
    let controller = null;
    let timer = null;
    let checkController = null;
    let checkTimer = null;
    let checking = null;
    let pairAttempted = false;
    let destroyed = false;
    const removers = [];

    function on(target, event, callback) {
      target.addEventListener(event, callback);
      removers.push(() => target.removeEventListener?.(event, callback));
    }
    function message(text, kind = '') {
      status.textContent = text;
      status.dataset.kind = kind;
    }
    function valid() { return codePattern.test(code.value.trim()) && label.value.trim().length <= 40; }
    function update() {
      const locked = !cleanUrl || !secureOrigin || !['idle', 'rejected'].includes(phase);
      code.disabled = locked;
      label.disabled = locked;
      submit.disabled = locked || !valid();
      submit.textContent = phase === 'submitting' ? '正在连接…' : phase === 'success' ? '已配对，正在进入…' : '配对并进入';
      form.setAttribute('aria-busy', String(['checking', 'submitting'].includes(phase)));
      form.hidden = !['idle', 'rejected'].includes(phase);
      check.hidden = !['unknown', 'check-failed', 'cookie-unconfirmed'].includes(phase);
    }
    function unknown() {
      phase = 'unknown';
      code.value = '';
      message('连接中断，无法确认配对是否完成。不要重复提交这个配对码，请刷新检查连接。', 'unknown');
      update();
    }
    function rejected(httpStatus) {
      phase = 'rejected';
      pairAttempted = false;
      code.value = '';
      message(httpStatus === 429 ? '尝试次数较多。请稍后在电脑上生成新的配对码。' :
        '未能完成配对。配对码可能已使用或已失效，请在电脑上生成新码后再试。', 'error');
      update();
    }
    function restoreConnection({ afterPair = pairAttempted } = {}) {
      if (checking) return checking;
      if (destroyed || !cleanUrl || !secureOrigin) return Promise.resolve(false);
      phase = 'checking';
      message(afterPair ? '正在确认浏览器已记住这台设备…' : '正在恢复此设备的连接…');
      update();
      checking = (async () => {
        const Abort = window.AbortController || globalThis.AbortController;
        try {
          checkController = new Abort();
          checkTimer = setTimeout(() => checkController?.abort(), 15000);
          checkTimer?.unref?.();
          const result = await fetcher('/gateway/session', {
            method: 'GET', credentials: 'same-origin', redirect: 'error', cache: 'no-store', referrerPolicy: 'no-referrer',
            headers: { Accept: 'application/json' }, signal: checkController.signal
          });
          if (destroyed) return false;
          const body = await result.json();
          if (destroyed) return false;
          if (result.ok && result.redirected !== true && body?.ok === true && body.authenticated === true) {
            phase = 'success'; code.value = ''; label.value = '';
            message('已记住此设备，正在打开工作台。'); update();
            window.location.replace('/');
            return true;
          }
          if (result.status === 401 && body?.error?.code === 'DEVICE_AUTH_REQUIRED') {
            if (afterPair) {
              phase = 'cookie-unconfirmed';
              message('配对已提交，但浏览器尚未确认保存连接。请点“检查连接”，暂不要再次填写配对码。', 'unknown');
            } else {
              phase = 'idle';
              message(codePattern.test(code.value.trim()) ? '已填入配对码。确认设备名称后，点击配对并进入。' : '此浏览器尚未保存连接，请完成首次配对。');
            }
            update();
            return false;
          }
          throw new Error('SESSION_CHECK_FAILED');
        } catch {
          if (!destroyed) {
            phase = 'check-failed';
            message('暂时无法确认已有连接。请检查网络后点“检查连接”，暂不要重复配对。', 'unknown');
            update();
          }
          return false;
        } finally {
          clearTimeout(checkTimer); checkTimer = null; checkController = null;
        }
      })().finally(() => { checking = null; });
      return checking;
    }
    async function pair(event) {
      event.preventDefault();
      if (!cleanUrl || !secureOrigin || !['idle', 'rejected'].includes(phase)) return;
      const enteredCode = code.value.trim();
      const enteredLabel = label.value.trim();
      code.setAttribute('aria-invalid', String(!codePattern.test(enteredCode)));
      label.setAttribute('aria-invalid', String(enteredLabel.length > 40));
      if (!codePattern.test(enteredCode)) { message('请输入电脑生成的 43 位一次性配对码。', 'error'); code.focus?.(); return; }
      if (enteredLabel.length > 40) { message('设备名称最多 40 个字符。', 'error'); label.focus?.(); return; }
      phase = 'submitting';
      pairAttempted = true;
      message('正在确认这台设备，请稍候。');
      code.value = '';
      update();
      const Abort = window.AbortController || globalThis.AbortController;
      try {
        controller = new Abort();
        timer = setTimeout(() => controller?.abort(), 15000);
        timer?.unref?.();
        const result = await fetcher('/gateway/pair', {
          method: 'POST', credentials: 'same-origin', redirect: 'error', cache: 'no-store', referrerPolicy: 'no-referrer',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({ code: enteredCode, label: enteredLabel }), signal: controller.signal
        });
        if (destroyed) return;
        if (!result.ok) {
          if (result.status >= 400 && result.status < 500) rejected(result.status);
          else unknown();
          return;
        }
        const body = await result.json();
        if (destroyed) return;
        if (body?.ok !== true || result.redirected === true) { unknown(); return; }
        clearTimeout(timer); timer = null; controller = null;
        // A 200 alone does not prove the browser stored Set-Cookie. Confirm it
        // with a same-origin GET; never inspect or copy the HttpOnly token.
        await restoreConnection({ afterPair: true });
      } catch {
        if (!destroyed) unknown();
      } finally {
        clearTimeout(timer);
        timer = null;
        controller = null;
      }
    }
    function edited() {
      if (phase === 'rejected') { phase = 'idle'; message(''); }
      code.setAttribute('aria-invalid', 'false');
      label.setAttribute('aria-invalid', 'false');
      update();
    }
    on(form, 'submit', pair);
    on(code, 'input', edited);
    on(label, 'input', edited);
    on(check, 'click', () => { if (['unknown', 'check-failed', 'cookie-unconfirmed'].includes(phase)) return restoreConnection(); });
    on(window, 'pagehide', () => { code.value = ''; });
    if (cleanUrl && /^#pair=[A-Za-z0-9_-]{43}$/.test(fragment)) {
      code.value = fragment.slice(6);
      message('已填入配对码。确认设备名称后，点击配对并进入。');
    }
    if (!cleanUrl) message('无法安全处理配对链接，正在移除链接中的配对码。', 'error');
    else if (!secureOrigin) message('请通过电脑提供的安全连接地址打开此页。', 'error');
    update();
    const ready = restoreConnection();
    const instance = Object.freeze({ ready, destroy() {
      destroyed = true;
      clearTimeout(timer);
      clearTimeout(checkTimer);
      controller?.abort();
      checkController?.abort();
      code.value = '';
      removers.forEach((remove) => remove());
      mounted.delete(document);
    } });
    mounted.set(document, instance);
    return instance;
  }
  return Object.freeze({ mount });
});
