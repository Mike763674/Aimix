'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const tls = require('node:tls');
const { spawn } = require('node:child_process');
const { assertPrivateDirectory } = require('../bridge/private-config.cjs');
const { ensureDirectory, readRegular, atomicWrite, acquireProcessLock, makeLogger, fault, safeCode } = require('./remote-runtime.cjs');
const PROJECT = path.resolve(__dirname, '..');
const PUBLIC_IP = '203.0.113.10';

function parseCertificates(bytes) {
  const blocks = bytes.toString('utf8').match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g);
  if (!blocks?.length || blocks.length > 6) throw fault('INVALID_CERTIFICATE_CHAIN');
  return blocks.map(block => new crypto.X509Certificate(block));
}

function validateCertificate(cert, key, { address = PUBLIC_IP, now = Date.now(), minimumRemainingMs = 6 * 3600000, roots = tls.rootCertificates } = {}) {
  const certificates = parseCertificates(cert);
  const leaf = certificates[0];
  const privateKey = crypto.createPrivateKey(key);
  const actualPublic = crypto.createPublicKey(privateKey).export({ type: 'spki', format: 'der' });
  const expectedPublic = leaf.publicKey.export({ type: 'spki', format: 'der' });
  if (!actualPublic.equals(expectedPublic)) throw fault('CERTIFICATE_KEY_MISMATCH');
  if (!leaf.checkIP(address)) throw fault('CERTIFICATE_IP_MISMATCH');
  const notBefore = Date.parse(leaf.validFrom), expiresAt = Date.parse(leaf.validTo);
  if (!Number.isFinite(notBefore) || !Number.isFinite(expiresAt) || notBefore > now || expiresAt - now < minimumRemainingMs) throw fault('CERTIFICATE_VALIDITY_REJECTED');
  const rootCertificates = roots.map(root => new crypto.X509Certificate(root));
  let current = leaf;
  const seen = new Set();
  let trusted = false;
  for (let index = 0; index < 7; index += 1) {
    if (seen.has(current.fingerprint256)) break;
    seen.add(current.fingerprint256);
    if (Date.parse(current.validFrom) > now || Date.parse(current.validTo) <= now) throw fault('CERTIFICATE_CHAIN_EXPIRED');
    const anchor = rootCertificates.find(root => root.fingerprint256 === current.fingerprint256 || (current.checkIssued(root) && current.verify(root.publicKey)));
    if (anchor) {
      if (Date.parse(anchor.validFrom) > now || Date.parse(anchor.validTo) <= now) throw fault('CERTIFICATE_CHAIN_EXPIRED');
      trusted = true; break;
    }
    const issuer = certificates.find(candidate => candidate.ca && !seen.has(candidate.fingerprint256) && current.checkIssued(candidate) && current.verify(candidate.publicKey));
    if (!issuer) break;
    current = issuer;
  }
  if (!trusted) throw fault('CERTIFICATE_CHAIN_UNTRUSTED');
  tls.createSecureContext({ cert, key, minVersion: 'TLSv1.2' });
  return { fingerprint256: leaf.fingerprint256, serialNumber: leaf.serialNumber, notBefore: new Date(notBefore).toISOString(), expiresAt: new Date(expiresAt).toISOString(), remainingHours: Math.round((expiresAt - now) / 3600000), address };
}

function legoArguments(project) {
  return ['run', '--accept-tos', '--path', path.join(project, '.aimix-local', 'remote', 'acme'), '--account-id', 'aimix-ip', '--server', 'letsencrypt', '--profile', 'shortlived', '--domains', PUBLIC_IP, '--http', '--http.address', '127.0.0.1:43182', '--reuse-key'];
}

async function publishCertificate(project, cert, key, { validation, rename = fs.rename } = {}) {
  const info = validateCertificate(cert, key, validation);
  const directory = await ensureDirectory(project, 'gateway/tls');
  const certFile = path.join(directory, 'fullchain.pem'), keyFile = path.join(directory, 'privkey.pem');
  const previousCert = await readRegular(certFile, 262144, true), previousKey = await readRegular(keyFile, 65536, true);
  if (!!previousCert !== !!previousKey) throw fault('INCOMPLETE_EXISTING_CERTIFICATE');
  if (previousCert?.equals(cert) && previousKey?.equals(key)) return { ...info, changed: false };
  const suffix = crypto.randomUUID();
  const stagedCert = path.join(directory, '.fullchain-' + suffix + '.tmp');
  const stagedKey = path.join(directory, '.privkey-' + suffix + '.tmp');
  let keyReplaced = false, certReplaced = false;
  try {
    for (const [file, bytes] of [[stagedCert, cert], [stagedKey, key]]) {
      const handle = await fs.open(file, 'wx', 0o600);
      try { await handle.writeFile(bytes); await handle.sync(); } finally { await handle.close(); }
    }
    await assertPrivateDirectory(project, 'gateway/tls');
    await readRegular(keyFile, 65536, true); await rename(stagedKey, keyFile); keyReplaced = true;
    await readRegular(certFile, 262144, true); await rename(stagedCert, certFile); certReplaced = true;
    const actualCert = await readRegular(certFile, 262144), actualKey = await readRegular(keyFile, 65536);
    validateCertificate(actualCert, actualKey, validation);
    return { ...info, changed: true };
  } catch (error) {
    try {
      if (keyReplaced) { if (previousKey) await atomicWrite(keyFile, previousKey); else await fs.unlink(keyFile); }
      if (certReplaced) { if (previousCert) await atomicWrite(certFile, previousCert); else await fs.unlink(certFile); }
    } catch { throw fault('CERTIFICATE_ROLLBACK_FAILED'); }
    throw error;
  } finally {
    await fs.unlink(stagedCert).catch(error => { if (error.code !== 'ENOENT') throw error; });
    await fs.unlink(stagedKey).catch(error => { if (error.code !== 'ENOENT') throw error; });
  }
}

async function runLego(executable, args, { timeoutMs = 10 * 60000, cwd = PROJECT } = {}) {
  const child = spawn(executable, args, { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '', timedOut = false;
  const collect = chunk => { output = (output + chunk.toString('utf8')).slice(-16384); };
  child.stdout.on('data', collect); child.stderr.on('data', collect);
  const timer = setTimeout(() => { timedOut = true; child.kill(); }, timeoutMs);
  try {
    const code = await new Promise((resolve, reject) => { child.once('error', reject); child.once('close', resolve); });
    if (timedOut) throw fault('ACME_PROCESS_TIMEOUT');
    if (code !== 0) {
      // Classify diagnostic text without persisting account resources or secrets.
      const error = fault(/rate.?limit/i.test(output) ? 'ACME_RATE_LIMITED' : /timeout|timed out/i.test(output) ? 'ACME_NETWORK_TIMEOUT' : /connection refused|unreachable/i.test(output) ? 'ACME_CHALLENGE_UNREACHABLE' : 'ACME_PROCESS_FAILED');
      error.exitCode = code; throw error;
    }
  } finally { clearTimeout(timer); output = ''; }
}

async function renewCertificate({ project = PROJECT } = {}) {
  if (process.platform !== 'win32') throw fault('WINDOWS_RUNTIME_REQUIRED');
  const directory = await ensureDirectory(project, 'remote');
  const logs = await ensureDirectory(project, 'remote/logs');
  await ensureDirectory(project, 'remote/acme');
  const unlock = await acquireProcessLock(project, 'certificate-renewal');
  const log = makeLogger(logs, 'certificate-renewal');
  const startedAt = new Date().toISOString();
  const statusFile = path.join(directory, 'renewal-status.json');
  let previous = null;
  try {
    const prior = await readRegular(statusFile, 32768, true);
    if (prior) previous = JSON.parse(prior.toString('utf8'));
    await atomicWrite(statusFile, JSON.stringify({ version: 1, state: 'running', startedAt, lastSuccess: previous?.lastSuccess || null }, null, 2));
    const executable = path.join(directory, 'bin', 'lego.exe');
    await assertPrivateDirectory(project, 'remote/bin');
    const metadata = await fs.lstat(executable);
    if (!metadata.isFile() || metadata.isSymbolicLink()) throw fault('UNSAFE_ACME_EXECUTABLE');
    await log('Checking IP certificate through ACME ARI; challenge listener is 127.0.0.1:43182.');
    await runLego(executable, legoArguments(project), { cwd: project });
    await assertPrivateDirectory(project, 'remote/acme/certificates');
    const cert = await readRegular(path.join(directory, 'acme', 'certificates', PUBLIC_IP + '.crt'), 262144);
    const key = await readRegular(path.join(directory, 'acme', 'certificates', PUBLIC_IP + '.key'), 65536);
    const certificate = await publishCertificate(project, cert, key);
    const finishedAt = new Date().toISOString();
    const status = { version: 1, state: 'ok', startedAt, finishedAt, lastSuccess: finishedAt, certificate };
    await atomicWrite(statusFile, JSON.stringify(status, null, 2));
    await log((certificate.changed ? 'Certificate published' : 'Current certificate remains valid') + '; expiresAt=' + certificate.expiresAt);
    return status;
  } catch (error) {
    const code = safeCode(error);
    await atomicWrite(statusFile, JSON.stringify({ version: 1, state: 'error', startedAt, finishedAt: new Date().toISOString(), lastSuccess: previous?.lastSuccess || null, errorCode: code }, null, 2)).catch(() => {});
    await log('Certificate check failed: ' + code + '; the previous published certificate was retained.');
    throw error;
  } finally { await log.flush(); await unlock(); }
}

if (require.main === module) {
  if (process.argv.length !== 2) { process.stderr.write('ARGUMENTS_NOT_SUPPORTED\n'); process.exitCode = 1; }
  else void renewCertificate().then(result => process.stdout.write(JSON.stringify(result) + '\n')).catch(error => { process.stderr.write(safeCode(error) + '\n'); process.exitCode = 1; });
}
module.exports = { PUBLIC_IP, parseCertificates, validateCertificate, legoArguments, publishCertificate, runLego, renewCertificate };
