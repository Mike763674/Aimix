(function (root, factory) {
  'use strict';
  const api = factory(root);
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.AImixConnectionHealth = api;
  if (root.document) api.mount(root.document, root.window || root);
})(globalThis, function (root) {
  'use strict';
  const mounted = new WeakMap();
  const INTERVAL_MS = 30000;
  const TIMEOUT_MS = 5000;
  const AI_STATES = Object.freeze({ idle: '空闲', ready: '就绪', busy: '正在运行', running: '正在运行',
    starting: '正在启动', offline: '未连接', stopped: '未运行', unbound: '尚未绑定', protected: '尚未绑定',
    error: '状态异常', waiting: '等待中', pending: '结果待确认', unknown: '状态待确认', 'read-only': '只读连接', 'needs-approval': '等待确认' });
  const safeTime = value => Number.isSafeInteger(value) && value >= 0 && value <= 8640000000000000;
  const text = (node, value) => { if (node && node.textContent !== value) node.textContent = value; };

  function mount(document, window, options = {}) {
    const summary = document?.getElementById?.('connection-summary');
    if (!summary || !window) return null;
    if (mounted.has(document)) return mounted.get(document);
    const gatewayNode = document.getElementById('connection-gateway');
    const pcNode = document.getElementById('connection-pc');
    const aiNode = document.getElementById('connection-ai');
    const syncedNode = document.getElementById('connection-synced');
    const now = typeof options.now === 'function' ? options.now : Date.now;
    const defer = options.setTimeout || window.setTimeout?.bind(window) || root.setTimeout?.bind(root);
    const cancel = options.clearTimeout || window.clearTimeout?.bind(window) || root.clearTimeout?.bind(root);
    const fetcher = options.fetch || (typeof window.fetch === 'function' ? window.fetch.bind(window) : null);
    const Abort = window.AbortController || root.AbortController;
    const loopback = window.location?.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(window.location?.hostname);
    const endpoint = window.location?.protocol === 'https:' ? '/gateway/status' : loopback ? '/api/health' : null;
    const removers = [];
    let destroyed = false, nativePaused = false, timer = null, pending = null, active = null, generation = 0;
    let connection = 'checking', gatewayOnline = null, bridgeOnline = null, checking = false, lastCheckedAt = null, lastSyncedAt = null;
    let ai = { label: '', state: 'unknown' };
    const visible = () => !nativePaused && document.visibilityState !== 'hidden';
    function offline() { try { return window.navigator?.onLine === false; } catch { return false; } }
    function render() {
      const values = {
        checking: ['正在检查', '正在检查', '正在检查连接'],
        online: [loopback ? '本机连接' : '已连接', '已连接', '工作台已连接'],
        'bridge-offline': ['已连接', '工作台未连通', '服务器可达，电脑工作台未连通'],
        'phone-offline': ['手机未联网', '待网络恢复后确认', '手机未联网'],
        'authentication-required': ['设备身份待恢复', '尚未检查', '设备身份需要恢复，请检查连接'],
        unavailable: ['连接暂不可用', '原因待确认', '连接暂不可用，原因待确认'],
        unsupported: ['未使用安全入口', '尚未检查', '请通过安全入口连接工作台']
      }[connection];
      text(gatewayNode, values[0]); text(pcNode, values[1]);
      const aiLabel = ai.label ? ai.label + ' · ' : '';
      const stale = !['online', 'checking'].includes(connection) && ai.state !== 'unknown';
      text(aiNode, aiLabel + (stale ? '上次：' : '') + AI_STATES[ai.state]);
      text(syncedNode, lastSyncedAt === null ? '尚未同步' : new Date(lastSyncedAt).toLocaleTimeString('zh-CN', { hour12: false }));
      summary.dataset && (summary.dataset.state = connection);
      summary.setAttribute?.('aria-label', values[2]); summary.setAttribute?.('aria-busy', String(checking));
    }
    function cancelTimer() { if (timer !== null) { cancel?.(timer); timer = null; } }
    function schedule() {
      cancelTimer();
      if (!destroyed && visible() && endpoint && typeof defer === 'function') {
        timer = defer(() => { timer = null; void refresh(); }, INTERVAL_MS); timer?.unref?.();
      }
    }
    function abortCurrent() {
      generation++; const previous = active; active = null; pending = null; checking = false;
      previous?.abort(); cancelTimer();
    }
    function setConnection(value, gateway = null, bridge = null) {
      connection = value; gatewayOnline = gateway; bridgeOnline = bridge; render();
    }
    function refresh() {
      if (destroyed) return Promise.resolve(false);
      if (!visible()) { cancelTimer(); return Promise.resolve(false); }
      if (!endpoint) { setConnection('unsupported'); return Promise.resolve(false); }
      if (offline()) { abortCurrent(); setConnection('phone-offline'); schedule(); return Promise.resolve(false); }
      if (pending) return pending;
      if (typeof fetcher !== 'function' || typeof Abort !== 'function' || typeof defer !== 'function') {
        setConnection('unavailable'); schedule(); return Promise.resolve(false);
      }
      cancelTimer();
      const id = ++generation, controller = new Abort(); active = controller; checking = true;
      if (connection !== 'online') setConnection('checking'); else render();
      const deadline = defer(() => controller.abort(), TIMEOUT_MS); deadline?.unref?.();
      pending = Promise.resolve().then(async () => {
        try {
          const response = await fetcher(endpoint, { method: 'GET', credentials: 'same-origin', cache: 'no-store',
            redirect: 'error', headers: { Accept: 'application/json' }, signal: controller.signal });
          if (destroyed || id !== generation) return false;
          const checkedAt = now(); lastCheckedAt = safeTime(checkedAt) ? checkedAt : null;
          if (response.status === 401) { setConnection('authentication-required'); return false; }
          if (!response.ok || response.redirected === true) { setConnection('unavailable'); return false; }
          const value = await response.json();
          if (destroyed || id !== generation) return false;
          if (loopback && value?.ok === true) { setConnection('online', true, true); return true; }
          if (value?.ok !== true || !safeTime(value.checkedAt) || value.gateway?.online !== true || typeof value.bridge?.online !== 'boolean') {
            setConnection('unavailable'); return false;
          }
          setConnection(value.bridge.online ? 'online' : 'bridge-offline', true, value.bridge.online);
          return value.bridge.online;
        } catch {
          if (!destroyed && id === generation) setConnection(offline() ? 'phone-offline' : 'unavailable');
          return false;
        } finally {
          cancel?.(deadline);
          if (!destroyed && id === generation) { pending = null; active = null; checking = false; render(); schedule(); }
        }
      });
      return pending;
    }
    function on(target, type, handler) {
      if (typeof target?.addEventListener !== 'function') return;
      target.addEventListener(type, handler); removers.push(() => target.removeEventListener?.(type, handler));
    }
    on(document, 'visibilitychange', () => { if (visible()) void refresh(); else { abortCurrent(); render(); } });
    on(window, 'online', () => { void refresh(); });
    on(window, 'offline', () => { abortCurrent(); setConnection('phone-offline'); schedule(); });
    on(window, 'aimix:resume', () => { nativePaused = false; void refresh(); });
    on(window, 'aimix:pause', () => { nativePaused = true; abortCurrent(); render(); });
    on(window, 'pageshow', event => { if (event.persisted) void refresh(); });
    on(window, 'pagehide', () => { abortCurrent(); render(); });
    const controller = Object.freeze({ refresh,
      setAi(value = {}) {
        if (destroyed) return;
        const label = typeof value.label === 'string' ? Array.from(value.label.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, '').trim()).slice(0, 80).join('') : '';
        const state = typeof value.state === 'string' && Object.prototype.hasOwnProperty.call(AI_STATES, value.state) ? value.state : 'unknown';
        ai = { label, state }; render();
      },
      markSynced(at = now()) { if (destroyed || !safeTime(at)) return false; lastSyncedAt = at; render(); return true; },
      status: () => Object.freeze({ connection, gatewayOnline, bridgeOnline, checking, lastCheckedAt, lastSyncedAt,
        ai: Object.freeze({ ...ai }), visible: visible(), destroyed }),
      destroy() { if (destroyed) return; destroyed = true; abortCurrent(); removers.forEach(remove => remove()); mounted.delete(document); }
    });
    mounted.set(document, controller); render(); void refresh();
    return controller;
  }
  return Object.freeze({ mount, INTERVAL_MS, TIMEOUT_MS });
});
