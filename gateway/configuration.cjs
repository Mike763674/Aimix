'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { readPrivateJsonSnapshot, assertPrivateDirectory } = require('../bridge/private-config.cjs');

class GatewayConfigError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}
const reject = () => { throw new GatewayConfigError('INVALID_GATEWAY_CONFIGURATION', '网关配置无效；需要明确的 HTTPS origin 和本项目私有 TLS 文件。'); };
const same = (a, b) => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;

function parseGatewayConfiguration(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || value.version !== 1 || typeof value.enabled !== 'boolean' ||
      Object.keys(value).some(name => !['version', 'enabled', 'publicOrigin', 'port', 'tls'].includes(name))) reject();
  if (value.enabled === false) return { enabled: false };
  let origin;
  try { origin = new URL(value.publicOrigin); } catch { reject(); }
  if (origin.protocol !== 'https:' || origin.origin !== value.publicOrigin || origin.username || origin.password ||
      origin.pathname !== '/' || origin.hash || origin.search) reject();
  const port = value.port ?? 43181;
  if (!Number.isSafeInteger(port) || port < 1024 || port > 65535 || port === 43180) reject();
  if (!value.tls || typeof value.tls !== 'object' || Array.isArray(value.tls) ||
      Object.keys(value.tls).some(name => !['certFile', 'keyFile'].includes(name))) reject();
  for (const file of [value.tls.certFile, value.tls.keyFile]) {
    if (typeof file !== 'string' || !/^tls\/[A-Za-z0-9][A-Za-z0-9._-]*\.(?:pem|crt|key)$/.test(file) || file.includes('..')) reject();
  }
  if (value.tls.certFile === value.tls.keyFile) reject();
  return { enabled: true, publicOrigin: origin.origin, port, tls: { ...value.tls } };
}

async function readTlsFile(projectRoot, relative, maximum) {
  await assertPrivateDirectory(projectRoot, 'gateway/tls');
  const file = path.resolve(projectRoot, '.aimix-local', 'gateway', relative);
  let handle;
  try {
    const before = await fs.lstat(file, { bigint: true });
    if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1n || before.size > BigInt(maximum) || !same(await fs.realpath(file), file)) reject();
    handle = await fs.open(file, 'r');
    const opened = await handle.stat({ bigint: true });
    if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino || opened.nlink !== 1n) reject();
    const bytes = Buffer.alloc(maximum + 1);
    let bytesRead = 0;
    while (bytesRead < bytes.length) {
      const read = await handle.read(bytes, bytesRead, bytes.length - bytesRead, bytesRead);
      if (!read.bytesRead) break;
      bytesRead += read.bytesRead;
    }
    if (bytesRead > maximum || BigInt(bytesRead) !== opened.size) reject();
    const finished = await handle.stat({ bigint: true });
    const named = await fs.lstat(file, { bigint: true });
    if (!named.isFile() || named.isSymbolicLink() || named.nlink !== 1n || named.dev !== opened.dev || named.ino !== opened.ino ||
        finished.size !== opened.size || finished.mtimeNs !== opened.mtimeNs || finished.ctimeNs !== opened.ctimeNs ||
        named.size !== finished.size || named.mtimeNs !== finished.mtimeNs || named.ctimeNs !== finished.ctimeNs ||
        !same(await fs.realpath(file), file)) reject();
    return bytes.subarray(0, bytesRead);
  } finally { await handle?.close(); }
}

async function loadGatewayConfiguration(projectRoot) {
  const snapshot = await readPrivateJsonSnapshot(projectRoot, 'gateway/config.json', { optional: true });
  if (!snapshot) return { enabled: false };
  const settings = parseGatewayConfiguration(snapshot.value);
  if (!settings.enabled) return settings;
  const cert = await readTlsFile(projectRoot, settings.tls.certFile, 256 * 1024);
  const key = await readTlsFile(projectRoot, settings.tls.keyFile, 64 * 1024);
  return { enabled: true, publicOrigin: settings.publicOrigin, port: settings.port, cert, key };
}

module.exports = { parseGatewayConfiguration, loadGatewayConfiguration, GatewayConfigError };
