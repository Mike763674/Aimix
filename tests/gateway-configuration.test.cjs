'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { parseGatewayConfiguration, loadGatewayConfiguration } = require('../gateway/configuration.cjs');
const CONFIG = { version: 1, enabled: true, publicOrigin: 'https://phone.example.test', port: 43181,
  tls: { certFile: 'tls/site.pem', keyFile: 'tls/key.pem' } };

test('gateway configuration is opt-in, HTTPS-only and cannot redirect its local backend', () => {
  assert.deepEqual(parseGatewayConfiguration({ version: 1, enabled: false }), { enabled: false });
  assert.deepEqual(parseGatewayConfiguration(CONFIG), { enabled: true, publicOrigin: CONFIG.publicOrigin, port: 43181, tls: CONFIG.tls });
  for (const config of [
    { ...CONFIG, enabled: 'true' }, { ...CONFIG, backendPort: 80 }, { ...CONFIG, listen: '0.0.0.0' },
    { ...CONFIG, publicOrigin: 'http://phone.example.test' }, { ...CONFIG, publicOrigin: 'https://phone.example.test/path' },
    { ...CONFIG, publicOrigin: 'https://user:password@phone.example.test' }, { ...CONFIG, port: 43180 },
    { ...CONFIG, tls: { ...CONFIG.tls, keyFile: '../outside.pem' } },
    { ...CONFIG, tls: { ...CONFIG.tls, keyFile: 'C:\\private\\key.pem' } },
    { ...CONFIG, tls: { ...CONFIG.tls, keyFile: 'tls/site.pem' } }
  ]) assert.throws(() => parseGatewayConfiguration(config), { code: 'INVALID_GATEWAY_CONFIGURATION' });
});

test('missing/disabled configuration opens no TLS files; enabled config reads only its private regular files', async t => {
  const root = path.join(__dirname, '.tmp');
  await fs.mkdir(root, { recursive: true });
  const project = await fs.mkdtemp(path.join(root, 'gateway-config-'));
  t.after(async () => {
    const resolved = await fs.realpath(project);
    const relative = path.relative(await fs.realpath(root), resolved);
    assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative));
    await fs.rm(resolved, { recursive: true, force: true });
  });
  assert.deepEqual(await loadGatewayConfiguration(project), { enabled: false });
  const directory = path.join(project, '.aimix-local', 'gateway');
  await fs.mkdir(directory, { recursive: true });
  const config = path.join(directory, 'config.json');
  await fs.writeFile(config, JSON.stringify({ version: 1, enabled: false }));
  assert.deepEqual(await loadGatewayConfiguration(project), { enabled: false });
  await fs.mkdir(path.join(directory, 'tls'));
  await fs.copyFile(path.join(__dirname, 'fixtures', 'tls-localhost-cert.pem'), path.join(directory, 'tls', 'site.pem'));
  await fs.copyFile(path.join(__dirname, 'fixtures', 'tls-localhost-key.pem'), path.join(directory, 'tls', 'key.pem'));
  await fs.writeFile(config, JSON.stringify(CONFIG));
  const loaded = await loadGatewayConfiguration(project);
  assert.equal(loaded.enabled, true);
  assert.match(loaded.cert.toString(), /BEGIN CERTIFICATE/);
  assert.match(loaded.key.toString(), /BEGIN PRIVATE KEY/);
  await fs.writeFile(path.join(directory, 'tls', 'key.pem'), 'x'.repeat(65537));
  await assert.rejects(loadGatewayConfiguration(project), { code: 'INVALID_GATEWAY_CONFIGURATION' });
});
