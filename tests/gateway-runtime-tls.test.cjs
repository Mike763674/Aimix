'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const https = require('node:https');
const { validateGatewayTls, createGatewayTlsRuntime } = require('../gateway/tls-runtime.cjs');

// Public synthetic certificate signed with the repository's public fixture key.
// It must never be installed in a real gateway or operating-system trust store.
const RENEWED = `-----BEGIN CERTIFICATE-----
MIIC4zCCAcugAwIBAgIEOt5osTANBgkqhkiG9w0BAQsFADAUMRIwEAYDVQQDDAls
b2NhbGhvc3QwHhcNMjYxMDI2MTE1NDU2WhcNNDUxMjI1MTE1NDU2WjAUMRIwEAYD
VQQDDAlsb2NhbGhvc3QwggEiMA0GCSqGSIb3DQEBAQUAA4IBDwAwggEKAoIBAQDl
9xCsmVsTKD233h6L45Qd6M6bu85AX+P6vcCUjP7lrzQrm6SIdWWN8hVCeE842mhy
FOKgnPNrozVFFNGVHtxKXS1UpFR9lj7YxYDTJZjPjlQEo9PBV7Q1xiE8A6qff/N7
wo+maJF/elMYBbH8YZVdjQADSb6VaoF3OSIAjM4a/UIMzJHFLQZUafGLiKxqdSNS
TI+qByr4VJbwr9ZzBFfnJUI0+jTcYLekZxc4uLZJo3WdqFI3i2807KIjDoWvMNlq
cdnj8g2rjX5Xy+eR0GPY29ZPi9Tvgtw8cGhMqXfz9WpabAYxmvF1EiiTOUNFsbNQ
O66YQ0SNa6A7+wH8b5RLAgMBAAGjPTA7MBoGA1UdEQQTMBGCCWxvY2FsaG9zdIcE
fwAAATAdBgNVHQ4EFgQUt6Hkm8OXj3KrcX0ixjID5hLHstYwDQYJKoZIhvcNAQEL
BQADggEBAMHsezFQeIjTfokW+rY+EBNjzqh1a7VbL5hBtuEWdVmmily6LbTZ/L8z
yiIkLzTO3OIMasu3EcTsHIErksFuDnz5Z4QNJ/2CuJCxvTYUdYXx3T7qptNRVpWc
kijYPAvIQppfcQ+obLWZ0alm8mCEEQRKMm4X1KdE5gYMl/SwOhlnusTn/jmdXyUE
xQuBty80mlr3pM45KxtkP/RMIbqDYuhgsjeYYaR4xT3PppLwhYDw5GoVkKCEcErI
v5PXpVXQqT7NWx7FV6ta7E1BRYWviOb3BUOiEUlCtSmtgMmo4zDEecWnKWTNDLtF
u7q5jvATwXkkoFroJmz9GtUJt9rJb8w=
-----END CERTIFICATE-----
`;
async function fixture() {
  return { enabled: true, publicOrigin: 'https://localhost', port: 43181,
    cert: await fs.readFile(path.join(__dirname, 'fixtures/tls-localhost-cert.pem')),
    key: await fs.readFile(path.join(__dirname, 'fixtures/tls-localhost-key.pem')) };
}

test('TLS production validation requires matching SAN, private key and current validity', async () => {
  const config = await fixture();
  assert.equal(validateGatewayTls(config).publicOrigin, config.publicOrigin);
  assert.equal(validateGatewayTls({ ...config, publicOrigin: 'https://127.0.0.1:8443' }).publicOrigin, 'https://127.0.0.1:8443');
  for (const publicOrigin of ['https://example.test', 'https://127.0.0.2']) assert.throws(() => validateGatewayTls({ ...config, publicOrigin }), { code: 'TLS_IDENTITY_MISMATCH' });
  assert.throws(() => validateGatewayTls({ ...config, key: 'invalid' }), { code: 'TLS_MATERIAL_INVALID' });
  const other = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey.export({ type: 'pkcs8', format: 'pem' });
  assert.throws(() => validateGatewayTls({ ...config, key: other }), { code: 'TLS_PRIVATE_KEY_MISMATCH' });
  assert.throws(() => validateGatewayTls(config, Date.parse('2019-01-01')), { code: 'TLS_NOT_YET_VALID' });
  assert.throws(() => validateGatewayTls(config, Date.parse('2040-01-01')), { code: 'TLS_CERTIFICATE_EXPIRED' });
});

test('TLS renewal changes new handshake certificate without interrupting an existing stream; invalid replacement retains last valid context', async t => {
  const config = await fixture();
  const sockets = new Set();
  const server = https.createServer(config, (_request, response) => { response.writeHead(200, { 'Content-Type': 'text/event-stream' }); response.write('data: connected\n\n'); });
  server.on('connection', socket => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  let candidate = config, loads = 0;
  const warnings = [];
  const runtime = createGatewayTlsRuntime({ server, config, loadConfiguration: async () => { loads++; return candidate; }, onWarning: item => warnings.push(item) });
  const streams = [];
  t.after(async () => { await runtime.close(); for (const stream of streams) stream.destroy(); for (const socket of sockets) socket.destroy(); await new Promise(resolve => server.close(resolve)); });
  async function connect(ca = config.cert) {
    return new Promise((resolve, reject) => {
      const request = https.get({ hostname: '127.0.0.1', port: server.address().port, servername: 'localhost', ca, rejectUnauthorized: true, agent: false }, response => {
        streams.push(response); response.once('data', () => resolve({ response, fingerprint: response.socket.getPeerX509Certificate().fingerprint256 }));
      }); request.once('error', reject);
    });
  }
  const first = await connect();
  candidate = { ...config, cert: RENEWED };
  await runtime.refresh();
  const second = await connect(RENEWED);
  assert.notEqual(first.fingerprint, second.fingerprint);
  assert.equal(first.response.destroyed, false);
  assert.equal(runtime.status().fingerprint256, second.fingerprint);
  candidate = { ...candidate, key: 'partial renewal file' };
  await runtime.refresh();
  assert.equal(runtime.status().lastError, 'TLS_MATERIAL_INVALID');
  assert.equal(runtime.status().state, 'degraded');
  assert.equal((await connect(RENEWED)).fingerprint, second.fingerprint);
  assert.equal(warnings.length, 1);
  await runtime.refresh(); assert.equal(warnings.length, 1, 'repeat errors do not flood logs');
  candidate = { ...config, cert: RENEWED }; await runtime.refresh();
  assert.equal(runtime.status().state, 'ready');
  assert.equal(JSON.stringify(runtime.status()).includes('PRIVATE KEY'), false);
  assert.ok(loads >= 4);
});

test('TLS polling refuses origin/port changes, serializes reloads, reports expiry and stops polling after close', async () => {
  const config = await fixture(); let clock = Date.parse('2039-12-31T23:59:59Z'), candidate = config, changes = 0;
  let release, reads = 0;
  const held = new Promise(resolve => { release = resolve; });
  const expired = [], warnings = [];
  const runtime = createGatewayTlsRuntime({ server: { setSecureContext: () => changes++ }, config, now: () => clock, intervalMs: 50,
    loadConfiguration: async () => { reads++; if (reads === 1) await held; return candidate; }, onWarning: value => warnings.push(value), onExpired: value => expired.push(value) });
  const first = runtime.refresh(), again = runtime.refresh(); assert.equal(first, again); release(); await first;
  candidate = { ...config, publicOrigin: 'https://127.0.0.1' }; await runtime.refresh();
  assert.equal(runtime.status().lastError, 'TLS_CONFIGURATION_RESTART_REQUIRED'); assert.equal(changes, 0);
  candidate = config; clock += 1001; await runtime.refresh(); await Promise.resolve();
  assert.equal(runtime.status().state, 'expired'); assert.equal(expired.length, 1);
  await runtime.refresh(); assert.equal(expired.length, 1);
  runtime.start(); await new Promise(resolve => setTimeout(resolve, 120));
  await runtime.close(); const stoppedReads = reads; await new Promise(resolve => setTimeout(resolve, 80));
  assert.equal(reads, stoppedReads); assert.ok(warnings.length >= 2);
});
