'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { assertPrivateDirectory, readPrivateJsonSnapshot } = require('../bridge/private-config.cjs');
const FILE = /^AImix-(\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?)\.apk$/;
const HASH = /^[a-f0-9]{64}$/;
const MAX_SIZE = 50 * 1024 * 1024;
const fault = (code, status = 503) => Object.assign(new Error('App release is unavailable.'), { code, status });
const same = (a, b) => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;

async function plainBytes(projectRoot, relative, maximum) {
  const parts = relative.split('/');
  await assertPrivateDirectory(projectRoot, parts.slice(0, -1).join('/'));
  const file = path.join(projectRoot, '.aimix-local', ...parts);
  let handle;
  try {
    const before = await fs.lstat(file, { bigint: true });
    if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1n || before.size < 1n || before.size > BigInt(maximum) || !same(await fs.realpath(file), file)) throw fault('APP_RELEASE_FILE_INVALID');
    handle = await fs.open(file, 'r'); const opened = await handle.stat({ bigint: true });
    if (opened.dev !== before.dev || opened.ino !== before.ino || opened.size !== before.size || opened.nlink !== 1n) throw fault('APP_RELEASE_CHANGED', 409);
    const buffer = Buffer.alloc(Number(opened.size) + 1); let offset = 0;
    while (offset < buffer.length) { const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset); if (!bytesRead) break; offset += bytesRead; }
    const bytes = buffer.subarray(0, offset); const after = await handle.stat({ bigint: true }); const named = await fs.lstat(file, { bigint: true });
    if (offset !== Number(opened.size) || bytes.length > maximum || after.size !== opened.size || after.mtimeNs !== opened.mtimeNs || after.nlink !== 1n || named.dev !== opened.dev || named.ino !== opened.ino || named.isSymbolicLink() || named.nlink !== 1n || named.size !== opened.size || named.mtimeNs !== opened.mtimeNs || !same(await fs.realpath(file), file)) throw fault('APP_RELEASE_CHANGED', 409);
    return bytes;
  } finally { await handle?.close(); }
}

async function loadAppRelease(projectRoot, { optional = false } = {}) {
  const snapshot = await readPrivateJsonSnapshot(projectRoot, 'android/releases/current.json', { optional });
  if (!snapshot) return null;
  const value = snapshot.value;
  const keys = ['version','packageName','versionName','versionCode','filename','size','sha256','signingCertificateSha256'];
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== keys.length || Object.keys(value).some(key => !keys.includes(key)) ||
      value.version !== 1 || value.packageName !== 'com.aimix.mobile' || typeof value.filename !== 'string' || !FILE.test(value.filename) ||
      value.versionName !== FILE.exec(value.filename)[1] || !Number.isSafeInteger(value.versionCode) || value.versionCode < 1 || value.versionCode > 2147483647 ||
      !Number.isSafeInteger(value.size) || value.size < 1 || value.size > MAX_SIZE || !HASH.test(value.sha256 || '') || !HASH.test(value.signingCertificateSha256 || '')) throw fault('APP_RELEASE_METADATA_INVALID');
  const certificate = new crypto.X509Certificate(await plainBytes(projectRoot, 'android/signing/aimix-cert.pem', 32768));
  if (certificate.fingerprint256.replace(/:/g, '').toLowerCase() !== value.signingCertificateSha256) throw fault('APP_RELEASE_SIGNER_MISMATCH');
  return { ...value, metadataBytes: snapshot.bytes };
}

function publicAppRelease(release) {
  return { ok: true, packageName: release.packageName, versionName: release.versionName, versionCode: release.versionCode,
    size: release.size, sha256: release.sha256, signingCertificateSha256: release.signingCertificateSha256, downloadPath: '/gateway/app-update.apk' };
}

async function readAppRelease(projectRoot) {
  const release = await loadAppRelease(projectRoot);
  const bytes = await plainBytes(projectRoot, 'android/releases/' + release.filename, MAX_SIZE);
  if (bytes.length !== release.size || crypto.createHash('sha256').update(bytes).digest('hex') !== release.sha256) throw fault('APP_RELEASE_HASH_MISMATCH');
  const current = await readPrivateJsonSnapshot(projectRoot, 'android/releases/current.json');
  if (!current.bytes.equals(release.metadataBytes)) throw fault('APP_RELEASE_CHANGED', 409);
  return { ...release, bytes };
}
module.exports = { loadAppRelease, publicAppRelease, readAppRelease, plainBytes, RELEASE_FILENAME: FILE, MAX_SIZE };
