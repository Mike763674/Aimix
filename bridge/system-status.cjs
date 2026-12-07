'use strict';

// Read-only system status for the phone: the remote supervisor's own status
// file, the certificate renewal task's status file and the published public
// certificate chain (never its private key). Nothing here probes a process,
// makes a network request or changes a file other than the alert record.
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { readPrivateJsonSnapshot, assertPrivateDirectory } = require('./private-config.cjs');
const { bindingStore } = require('./binding-store.cjs');

// The renewal task checks every 4 h through ACME ARI and normally replaces the
// 160 h IP certificate days before it expires. Less validity than this means
// renewal has stopped working, so the phone is told before access is lost.
const CERTIFICATE_WARNING_HOURS = 36;
const CERTIFICATE_FINAL_HOURS = 12;
const RUNTIME_STALE_MS = 2 * 60 * 1000;
const SERVICES = ['bridge', 'gateway', 'frpc'];
const SERVICE_OK = new Set(['running', 'listening']);
const code = value => typeof value === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(value) ? value : null;
const word = value => typeof value === 'string' && /^[a-z][a-z-]{0,31}$/.test(value) ? value : 'unknown';
const iso = value => typeof value === 'string' && Number.isFinite(Date.parse(value)) ? new Date(Date.parse(value)).toISOString() : null;

async function optionalJson(projectRoot, relativePath) {
  try { return (await readPrivateJsonSnapshot(projectRoot, relativePath, { optional: true }))?.value ?? null; }
  catch { return undefined; }
}

async function readCertificate(projectRoot) {
  const directory = await assertPrivateDirectory(projectRoot, path.join('gateway', 'tls'));
  const file = path.join(directory, 'fullchain.pem');
  const metadata = await fs.lstat(file);
  if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.size > 262144) throw Object.assign(new Error('unsafe certificate file'), { code: 'CERTIFICATE_UNREADABLE' });
  const leaf = /-----BEGIN CERTIFICATE-----[A-Za-z0-9+/=\r\n]+-----END CERTIFICATE-----/.exec(await fs.readFile(file, 'utf8'))?.[0];
  if (!leaf) throw Object.assign(new Error('no certificate'), { code: 'CERTIFICATE_UNREADABLE' });
  const certificate = new crypto.X509Certificate(leaf);
  const notBefore = Date.parse(certificate.validFrom), expiresAt = Date.parse(certificate.validTo);
  if (!Number.isFinite(notBefore) || !Number.isFinite(expiresAt)) throw Object.assign(new Error('invalid dates'), { code: 'CERTIFICATE_UNREADABLE' });
  return { notBefore: new Date(notBefore).toISOString(), expiresAt: new Date(expiresAt).toISOString(), serialNumber: /^[0-9A-F]{1,64}$/i.test(certificate.serialNumber) ? certificate.serialNumber.toUpperCase() : null };
}

async function readSystemStatus({ projectRoot, version, startedAt, now = Date.now } = {}) {
  const checkedAt = now();
  const [runtime, renewal] = await Promise.all([optionalJson(projectRoot, 'remote/runtime-status.json'), optionalJson(projectRoot, 'remote/renewal-status.json')]);
  let certificate = null, certificateError = null;
  try { certificate = await readCertificate(projectRoot); }
  catch (error) { certificateError = error.code === 'ENOENT' ? 'CERTIFICATE_MISSING' : 'CERTIFICATE_UNREADABLE'; }
  const services = runtime && typeof runtime === 'object' && runtime.services && typeof runtime.services === 'object' ? SERVICES.map(id => {
    const value = runtime.services[id];
    return { id, state: word(value?.state), failures: Number.isSafeInteger(value?.failures) && value.failures >= 0 ? value.failures : null, errorCode: code(value?.errorCode) };
  }) : [];
  const observedAt = iso(runtime?.observedAt);
  const remainingHours = certificate ? Math.floor((Date.parse(certificate.expiresAt) - checkedAt) / 3600000) : null;
  const alerts = [];
  if (!certificate) alerts.push({ code: 'certificate-unavailable', level: 'error' });
  else if (remainingHours < CERTIFICATE_WARNING_HOURS) alerts.push({ code: 'certificate-expiring', level: remainingHours < CERTIFICATE_FINAL_HOURS ? 'error' : 'warning', remainingHours: Math.max(0, remainingHours) });
  if (renewal?.state === 'error') alerts.push({ code: 'renewal-failed', level: 'warning', ...(code(renewal.errorCode) ? { errorCode: code(renewal.errorCode) } : {}) });
  if (!runtime || typeof runtime !== 'object') alerts.push({ code: 'runtime-unavailable', level: 'warning' });
  else if (!observedAt || Math.abs(checkedAt - Date.parse(observedAt)) > RUNTIME_STALE_MS) alerts.push({ code: 'runtime-stale', level: 'warning' });
  else for (const service of services) if (!SERVICE_OK.has(service.state)) alerts.push({ code: 'service-' + service.id, level: 'warning', state: service.state });
  return {
    checkedAt, version, uptimeSeconds: Number.isFinite(startedAt) ? Math.max(0, Math.floor((checkedAt - startedAt) / 1000)) : null,
    runtime: { state: word(runtime?.state), observedAt, services },
    certificate: certificate ? { ...certificate, remainingHours } : { errorCode: certificateError },
    renewal: renewal && typeof renewal === 'object' ? { state: word(renewal.state), startedAt: iso(renewal.startedAt), finishedAt: iso(renewal.finishedAt),
      lastSuccess: iso(renewal.lastSuccess), ...(code(renewal.errorCode) ? { errorCode: code(renewal.errorCode) } : {}) } : null,
    alerts
  };
}

// Sends at most two phone alerts per certificate (36 h and 12 h left), checked
// from the same local files every half hour. The record of sent alerts lives
// in .aimix-local/alerts so a bridge reload does not repeat them.
class SystemAlerts {
  constructor({ projectRoot, notifications, readStatus, now = Date.now, intervalMs = 30 * 60 * 1000 }) {
    this.projectRoot = projectRoot; this.notifications = notifications; this.readStatus = readStatus; this.now = now; this.intervalMs = intervalMs;
    this.timer = null; this.checking = null; this.closed = false;
  }
  start() {
    void this.check();
    this.timer = setInterval(() => { void this.check(); }, this.intervalMs); this.timer.unref?.();
  }
  async file() {
    const root = await assertPrivateDirectory(this.projectRoot);
    await fs.mkdir(path.join(root, 'alerts'), { recursive: true });
    return path.join(await assertPrivateDirectory(this.projectRoot, 'alerts'), 'sent.json');
  }
  check() {
    if (this.closed) return Promise.resolve();
    if (this.checking) return this.checking;
    this.checking = (async () => {
      const status = await this.readStatus();
      const expiring = status.alerts.find(alert => alert.code === 'certificate-expiring');
      if (!expiring || !status.certificate.serialNumber) return;
      const key = 'certificate:' + status.certificate.serialNumber + ':' + (expiring.remainingHours < CERTIFICATE_FINAL_HOURS ? 'final' : 'first');
      const file = await this.file();
      const saved = await readPrivateJsonSnapshot(this.projectRoot, 'alerts/sent.json', { optional: true }).catch(() => null);
      const keys = Array.isArray(saved?.value?.keys) ? saved.value.keys.filter(value => typeof value === 'string' && value.length <= 160) : [];
      if (keys.includes(key) || this.closed) return;
      // Record first: a failed write must not turn into an alert on every check.
      await bindingStore.replaceJson(this.projectRoot, file, { version: 1, keys: [...keys, key].slice(-64) });
      this.notifications.alert('certificate-renewal', 'system', { hours: expiring.remainingHours });
    })().catch(() => {}).finally(() => { this.checking = null; });
    return this.checking;
  }
  async close() { this.closed = true; clearInterval(this.timer); this.timer = null; await this.checking; }
}

module.exports = { readSystemStatus, SystemAlerts, CERTIFICATE_WARNING_HOURS };
