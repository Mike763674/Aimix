'use strict';

const crypto = require('node:crypto');
const net = require('node:net');
const tls = require('node:tls');
const { loadGatewayConfiguration } = require('./configuration.cjs');

class GatewayTlsError extends Error {
  constructor(code) { super(code); this.code = code; }
}
const fail = code => { throw new GatewayTlsError(code); };
const safeCode = error => /^[A-Z][A-Z0-9_]{0,63}$/.test(error?.code || '') ? error.code : 'TLS_RELOAD_FAILED';

// This validates identity, lifetime and key possession. Public trust is verified
// separately by deployment's ordinary HTTPS client; no trust store is modified.
function validateGatewayTls({ cert, key, publicOrigin }, now = Date.now()) {
  let leaf, privateKey, url;
  try {
    url = new URL(publicOrigin);
    leaf = new crypto.X509Certificate(cert);
    privateKey = crypto.createPrivateKey(key);
  } catch { fail('TLS_MATERIAL_INVALID'); }
  if (url.protocol !== 'https:' || url.origin !== publicOrigin) fail('TLS_ORIGIN_INVALID');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const match = net.isIP(host) ? leaf.checkIP(host) : leaf.checkHost(host, { subject: 'never' });
  if (!match || !leaf.subjectAltName) fail('TLS_IDENTITY_MISMATCH');
  if (!leaf.checkPrivateKey(privateKey)) fail('TLS_PRIVATE_KEY_MISMATCH');
  const validFrom = Date.parse(leaf.validFrom), validTo = Date.parse(leaf.validTo);
  if (!Number.isFinite(now) || !Number.isFinite(validFrom) || !Number.isFinite(validTo) || validTo <= validFrom) fail('TLS_VALIDITY_INVALID');
  if (now < validFrom) fail('TLS_NOT_YET_VALID');
  if (now >= validTo) fail('TLS_CERTIFICATE_EXPIRED');
  try { tls.createSecureContext({ key, cert, minVersion: 'TLSv1.2' }); }
  catch { fail('TLS_CONTEXT_INVALID'); }
  return Object.freeze({ fingerprint256: leaf.fingerprint256, serialNumber: leaf.serialNumber,
    validFrom: new Date(validFrom).toISOString(), validTo: new Date(validTo).toISOString(),
    expiresAt: validTo, publicOrigin });
}

function materialHash(config) {
  return crypto.createHash('sha256').update(config.cert).update('\0').update(config.key).digest('hex');
}

function createGatewayTlsRuntime({ projectRoot, server, config, now = Date.now, intervalMs = 30000,
  loadConfiguration = () => loadGatewayConfiguration(projectRoot), onWarning = () => {}, onExpired = () => {} }) {
  if (!server || typeof server.setSecureContext !== 'function' || !Number.isSafeInteger(intervalMs) || intervalMs < 50) fail('TLS_RUNTIME_INVALID');
  let certificate = validateGatewayTls(config, now()), digest = materialHash(config);
  const origin = config.publicOrigin, port = config.port;
  let timer, pending, stopped = false, warned = '', expiredNotified = false;
  let lastCheckedAt = now(), lastReloadedAt = lastCheckedAt, lastError = null;
  function status() {
    const at = now();
    return Object.freeze({ ...certificate, remainingSeconds: Math.max(0, Math.floor((certificate.expiresAt - at) / 1000)),
      state: at >= certificate.expiresAt ? 'expired' : certificate.expiresAt - at < 48 * 3600000 ? 'expiring' : lastError ? 'degraded' : 'ready',
      lastCheckedAt, lastReloadedAt, lastError, pollIntervalMs: intervalMs });
  }
  function warn() {
    const state = status();
    const code = state.state === 'expired' ? 'TLS_CERTIFICATE_EXPIRED' : lastError || (state.state === 'expiring' ? 'TLS_EXPIRING_SOON' : '');
    if (code !== warned) { warned = code; if (code) onWarning({ code, expiresAt: certificate.expiresAt }); }
    if (state.state === 'expired' && !expiredNotified) { expiredNotified = true; queueMicrotask(() => onExpired(state)); }
  }
  async function check() {
    try {
      const next = await loadConfiguration();
      if (stopped) return status();
      if (!next.enabled || next.publicOrigin !== origin || next.port !== port) fail('TLS_CONFIGURATION_RESTART_REQUIRED');
      const nextCertificate = validateGatewayTls(next, now());
      const nextDigest = materialHash(next);
      if (nextDigest !== digest) {
        // Validate the complete candidate context before changing the live one.
        // Existing connections survive; new handshakes use this new context.
        server.setSecureContext({ key: next.key, cert: next.cert, minVersion: 'TLSv1.2' });
        certificate = nextCertificate; digest = nextDigest; lastReloadedAt = now(); expiredNotified = false;
      }
      lastError = null;
    } catch (error) {
      if (!stopped) lastError = safeCode(error);
    }
    if (!stopped) { lastCheckedAt = now(); warn(); }
    return status();
  }
  function refresh() {
    if (stopped) return Promise.resolve(status());
    if (pending) return pending;
    pending = check().finally(() => { pending = null; });
    return pending;
  }
  return Object.freeze({ status, refresh,
    start() { if (stopped || timer) return; timer = setInterval(() => { void refresh(); }, intervalMs); timer.unref(); warn(); },
    async close() { stopped = true; clearInterval(timer); await pending; }
  });
}

module.exports = { validateGatewayTls, createGatewayTlsRuntime, GatewayTlsError };
