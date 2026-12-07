'use strict';

// Explicit deployment acceptance against one fixed public origin. This script
// never accepts a target/profile argument and never operates any real AI.
// Credentials and fixture transcript text stay in memory. Only sanitized
// booleans, status codes, timings and public certificate metadata are reported.
const https = require('node:https');
const tls = require('node:tls');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { PUBLIC_IP } = require('./renew-ip-certificate.cjs');

const executeFile = promisify(execFile);
const PROJECT = path.resolve(__dirname, '..');
const HOST = PUBLIC_IP;
const PORT = 4443;
const AUTHORITY = HOST + ':' + PORT;
const ORIGIN = 'https://' + AUTHORITY;
const PROFILE = 'lab-claude';
const COOKIE = '__Host-aimix_device';
const PROFILE_PATH = '/api/profiles/' + PROFILE;
const REPORT = path.join(PROJECT, '.aimix-local', 'remote', 'public-verification.json');
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const SECRET = /^[A-Za-z0-9_-]{43}$/;
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const fail = code => Object.assign(new Error(code), { code });
const demand = (condition, code) => { if (!condition) throw fail(code); };
const safeCode = error => /^[A-Z][A-Z0-9_]{0,79}$/.test(error?.code || '') ? error.code : 'PUBLIC_VERIFICATION_FAILED';

function verifyTarget(method, target) {
  const read = ['/gateway/pair', '/api/bootstrap', '/api/health'].includes(target) ||
    /^\/api\/profiles\/lab-claude\/(events|stream)\?after=\d+$/.test(target);
  const write = ['/gateway/pair', PROFILE_PATH + '/messages'].includes(target);
  demand((method === 'GET' && read) || (method === 'POST' && write), 'UNSAFE_VERIFICATION_TARGET');
}

function certificateMetadata(socket) {
  demand(socket?.authorized === true, 'PUBLIC_TLS_NOT_AUTHORIZED');
  const peer = socket.getPeerCertificate();
  demand(peer?.raw, 'PUBLIC_TLS_CERTIFICATE_MISSING');
  const certificate = new crypto.X509Certificate(peer.raw);
  demand(certificate.checkIP(HOST) === HOST, 'PUBLIC_TLS_IP_MISMATCH');
  const validFrom = new Date(certificate.validFrom).getTime();
  const validUntil = new Date(certificate.validTo).getTime();
  demand(validFrom <= Date.now() && validUntil > Date.now(), 'PUBLIC_TLS_CERTIFICATE_EXPIRED');
  return {
    authorized: true, ipSanMatched: true, protocol: socket.getProtocol(),
    subject: certificate.subject, issuer: certificate.issuer,
    subjectAltName: certificate.subjectAltName, fingerprint256: certificate.fingerprint256,
    validFrom: new Date(validFrom).toISOString(), validUntil: new Date(validUntil).toISOString(),
  };
}

function requestOptions(target, method, headers = {}) {
  verifyTarget(method, target);
  return {
    hostname: HOST, port: PORT, path: target, method, agent: false, servername: '',
    // Use Node's normal trusted CA store and IP identity verification. No test
    // CA, custom trust bypass, HTTP redirect or alternate host is accepted.
    // An IP endpoint has no SNI. Set the empty value explicitly so the invalid
    // HTTP Host test cannot change Node's inferred TLS server name.
    rejectUnauthorized: true, checkServerIdentity: tls.checkServerIdentity,
    minVersion: 'TLSv1.2', headers: { Host: AUTHORITY, ...headers },
  };
}

function request(target, { method = 'GET', data, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    let completed = false;
    const bytes = data === undefined ? undefined : Buffer.from(JSON.stringify(data));
    const finish = (error, value) => {
      if (completed) return;
      completed = true; clearTimeout(timer);
      if (error) reject(error); else resolve(value);
    };
    const outgoing = https.request(requestOptions(target, method, {
      ...(bytes ? { 'Content-Type': 'application/json', 'Content-Length': bytes.length } : {}), ...headers,
    }), incoming => {
      let certificate;
      try { certificate = certificateMetadata(incoming.socket); }
      catch (error) { incoming.destroy(); finish(error); return; }
      const chunks = []; let total = 0;
      incoming.on('data', chunk => {
        total += chunk.length;
        if (total > 2 * 1024 * 1024) { outgoing.destroy(fail('PUBLIC_RESPONSE_TOO_LARGE')); return; }
        chunks.push(chunk);
      });
      incoming.once('error', error => finish(error));
      incoming.once('aborted', () => finish(fail('PUBLIC_RESPONSE_ABORTED')));
      incoming.once('end', () => {
        let body = null;
        try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* Pair page is HTML. */ }
        finish(null, { status: incoming.statusCode, headers: incoming.headers, body, certificate });
      });
    });
    const timer = setTimeout(() => outgoing.destroy(fail('PUBLIC_REQUEST_TIMEOUT')), 20000);
    outgoing.once('error', error => finish(error));
    outgoing.end(bytes);
  });
}

function openStream(cookie, after) {
  demand(Number.isSafeInteger(after) && after >= 0, 'INVALID_VERIFICATION_CURSOR');
  return new Promise((resolve, reject) => {
    let opened = false, buffer = '', bytesRead = 0, remoteClosed = false, clientClosed = false;
    let incoming = null, streamFailure = null, closeResolve;
    const events = [];
    const closed = new Promise(done => { closeResolve = done; });
    const onClose = () => { if (!clientClosed) remoteClosed = true; closeResolve(); };
    const outgoing = https.request(requestOptions(PROFILE_PATH + '/stream?after=' + after, 'GET', {
      Cookie: cookie, Accept: 'text/event-stream',
    }), response => {
      incoming = response;
      try {
        certificateMetadata(response.socket);
        demand(response.statusCode === 200, 'PUBLIC_SSE_STATUS_INVALID');
        demand(/^text\/event-stream(?:;|$)/i.test(response.headers['content-type'] || ''), 'PUBLIC_SSE_CONTENT_TYPE_INVALID');
      } catch (error) { clearTimeout(timer); response.destroy(); reject(error); return; }
      response.setEncoding('utf8');
      response.on('data', chunk => {
        bytesRead += Buffer.byteLength(chunk);
        if (bytesRead > 1024 * 1024 || buffer.length + chunk.length > 512 * 1024) {
          streamFailure = fail('PUBLIC_SSE_TOO_LARGE'); outgoing.destroy(); return;
        }
        buffer += chunk;
        let boundary;
        while ((boundary = /\r?\n\r?\n/.exec(buffer))) {
          const frame = buffer.slice(0, boundary.index);
          buffer = buffer.slice(boundary.index + boundary[0].length);
          let type = 'message', eventId = null; const data = [];
          for (const line of frame.split(/\r?\n/)) {
            if (line.startsWith('event:')) type = line.slice(6).trim();
            else if (line.startsWith('id:')) eventId = line.slice(3).trim();
            else if (line.startsWith('data:')) data.push(line.slice(5).trimStart());
          }
          if (type === 'reset') { streamFailure = fail('PUBLIC_FIXTURE_RESET'); continue; }
          if (type !== 'transcript') continue;
          try {
            const value = JSON.parse(data.join('\n'));
            demand(value?.sourceId === PROFILE && Number.isSafeInteger(value.seq) && value.seq > after,
              'PUBLIC_SSE_EVENT_INVALID');
            demand(eventId === String(value.seq), 'PUBLIC_SSE_CURSOR_INVALID');
            demand(events.length < 256, 'PUBLIC_SSE_EVENT_LIMIT');
            events.push(value);
          } catch (error) { streamFailure = fail(safeCode(error)); outgoing.destroy(); return; }
        }
      });
      response.once('close', onClose);
      response.once('error', error => { streamFailure = error; onClose(); });
      opened = true; clearTimeout(timer);
      resolve({
        events, closed,
        get remoteClosed() { return remoteClosed; },
        get failure() { return streamFailure; },
        close() { clientClosed = true; incoming?.destroy(); outgoing.destroy(); closeResolve(); },
      });
    });
    const timer = setTimeout(() => outgoing.destroy(fail('PUBLIC_SSE_OPEN_TIMEOUT')), 20000);
    outgoing.on('error', error => {
      clearTimeout(timer);
      if (!opened) reject(error);
      else { streamFailure = error; onClose(); }
    });
    outgoing.end();
  });
}

async function until(predicate, code, timeout = 12000) {
  const deadline = Date.now() + timeout;
  do {
    const result = await predicate();
    if (result) return result;
    await delay(100);
  } while (Date.now() < deadline);
  throw fail(code);
}

async function admin(command, id) {
  demand(['status', 'devices', 'pair', 'revoke'].includes(command), 'UNSAFE_ADMIN_COMMAND');
  if (command === 'revoke') demand(UUID.test(id || ''), 'UNSAFE_ADMIN_DEVICE');
  try {
    const args = [path.join(PROJECT, 'tools', 'gateway-admin.cjs'), command];
    if (id) args.push(id);
    args.push('--json');
    const { stdout } = await executeFile(process.execPath, args, {
      cwd: PROJECT, shell: false, windowsHide: true, timeout: 20000, maxBuffer: 16384,
    });
    return JSON.parse(stdout);
  } catch { throw fail('LOCAL_GATEWAY_ADMIN_FAILED'); }
}

function testLabel() {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: 'UTC', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date()).map(part => [part.type, part.value]));
  return '公网部署验收-' + parts.year + '-' + parts.month + '-' + parts.day + '-' +
    parts.hour + parts.minute + parts.second + '-' + crypto.randomBytes(3).toString('hex');
}

async function saveReport(report) {
  for (const directory of [path.join(PROJECT, '.aimix-local'), path.dirname(REPORT)]) {
    try { await fs.mkdir(directory, { mode: 0o700 }); } catch (error) { if (error.code !== 'EEXIST') throw error; }
    const stat = await fs.lstat(directory);
    demand(stat.isDirectory() && !stat.isSymbolicLink() &&
      (await fs.realpath(directory)).toLowerCase() === directory.toLowerCase(), 'UNSAFE_REPORT_DIRECTORY');
  }
  try {
    const stat = await fs.lstat(REPORT);
    demand(stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1, 'UNSAFE_REPORT_FILE');
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const temporary = path.join(path.dirname(REPORT), '.public-verification-' + crypto.randomUUID() + '.tmp');
  try {
    await fs.writeFile(temporary, JSON.stringify(report, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    await fs.rename(temporary, REPORT);
  } finally { await fs.unlink(temporary).catch(() => {}); }
}

async function main() {
  demand(process.argv.length === 2, 'VERIFICATION_ARGUMENTS_NOT_SUPPORTED');
  const started = Date.now();
  const report = {
    passed: false, startedAt: new Date(started).toISOString(),
    realAccountOperations: false, realTranscriptReads: false,
    checks: {}, certificate: null,
    cleanup: { pairedDeviceCreated: false, testDeviceRevoked: false, status: 'not-needed' },
  };
  const required = [
    'unauthenticatedBootstrap', 'unauthenticatedHealth', 'publicPairPage', 'localAdminOrigin',
    'pairing', 'cookieSecurity', 'authenticatedBootstrap', 'authenticatedHealth', 'fixtureIdentity',
    'invalidHost', 'invalidOrigin', 'invalidDeviceCsrf', 'invalidBridgeCsrf', 'fixtureReady',
    'sseConnected', 'fixtureSendReceipt', 'fixtureSseRoundTrip', 'duplicateReceipt', 'singleFixtureExecution',
    'reconnectCatchUp', 'cursorCatchUp', 'revokeTestDevice', 'revocationRejectsRequest', 'revocationClosesSse',
  ];
  for (const name of required) report.checks[name] = { passed: false, status: 'not-run' };
  async function check(name, operation) {
    const before = Date.now();
    try {
      const status = await operation();
      report.checks[name] = { passed: true, status: status ?? 'passed', durationMs: Date.now() - before };
    } catch (error) {
      report.checks[name] = { passed: false, status: safeCode(error), durationMs: Date.now() - before };
      throw error;
    }
  }
  const label = testLabel();
  const requestId = 'public-' + crypto.randomUUID();
  const input = { requestId, text: 'AImix 公网部署验收 ' + requestId + '：仅由独立测试程序回显，不调用或控制真实 AI。' };
  let cookie = null, deviceId = null, writeHeaders = null, pairingAttempted = false;
  let initialDevices = new Set(), initialStream = null, resumedStream = null;
  let baselineCursor = null, finalCursor = null, originalSequences = null;
  const ownEvents = events => ({
    users: events.filter(event => event.sourceId === PROFILE && event.role === 'user' && event.text === input.text),
    replies: events.filter(event => event.sourceId === PROFILE && event.role === 'assistant' &&
      typeof event.text === 'string' && event.text.includes(input.text)),
  });

  async function findOwnedDevice() {
    if (deviceId) return deviceId;
    if (!pairingAttempted) return null;
    const devices = await admin('devices');
    demand(Array.isArray(devices), 'LOCAL_DEVICE_LIST_INVALID');
    const matches = devices.filter(device => UUID.test(device?.id || '') && !initialDevices.has(device.id) &&
      device.label === label && Number.isSafeInteger(device.createdAt) && device.createdAt >= started - 1000);
    demand(matches.length <= 1, 'OWNED_DEVICE_ID_AMBIGUOUS');
    if (matches.length) { deviceId = matches[0].id; report.cleanup.pairedDeviceCreated = true; }
    return deviceId;
  }

  try {
    await check('unauthenticatedBootstrap', async () => {
      const response = await request('/api/bootstrap');
      report.certificate = response.certificate;
      demand(response.status === 401 && response.body?.error?.code === 'DEVICE_AUTH_REQUIRED', 'UNAUTHENTICATED_BOOTSTRAP_NOT_DENIED');
      return response.status;
    });
    await check('unauthenticatedHealth', async () => {
      const response = await request('/api/health');
      demand(response.status === 401, 'UNAUTHENTICATED_HEALTH_NOT_DENIED'); return response.status;
    });
    await check('publicPairPage', async () => {
      const response = await request('/gateway/pair');
      demand(response.status === 200 && /^text\/html/.test(response.headers['content-type'] || ''), 'PUBLIC_PAIR_PAGE_UNAVAILABLE');
      return response.status;
    });
    await check('localAdminOrigin', async () => {
      const status = await admin('status');
      demand(status?.publicOrigin === ORIGIN && status.listening === true, 'LOCAL_ADMIN_ORIGIN_MISMATCH');
      const devices = await admin('devices');
      demand(Array.isArray(devices) && devices.every(device => UUID.test(device?.id || '')), 'LOCAL_DEVICE_LIST_INVALID');
      initialDevices = new Set(devices.map(device => device.id));
    });
    let setCookie = null;
    await check('pairing', async () => {
      const issued = await admin('pair');
      const url = new URL(issued?.url);
      demand(url.origin === ORIGIN && url.pathname === '/gateway/pair' && !url.search, 'PAIRING_ORIGIN_INVALID');
      const code = issued.code || new URLSearchParams(url.hash.slice(1)).get('pair');
      demand(SECRET.test(code || '') && Number.isSafeInteger(issued.expiresAt) && issued.expiresAt > Date.now() &&
        issued.expiresAt <= Date.now() + 10 * 60 * 1000, 'PAIRING_RESPONSE_INVALID');
      pairingAttempted = true;
      const response = await request('/gateway/pair', { method: 'POST', data: { code, label }, headers: { Origin: ORIGIN } });
      demand(response.status === 200 && response.body?.ok === true, 'PUBLIC_PAIRING_FAILED');
      report.cleanup.pairedDeviceCreated = true; report.cleanup.status = 'pending';
      setCookie = response.headers['set-cookie']?.find(value => value.startsWith(COOKIE + '='));
      demand(typeof setCookie === 'string', 'DEVICE_COOKIE_MISSING');
      cookie = setCookie.split(';')[0];
      return response.status;
    });
    await check('cookieSecurity', async () => {
      demand(SECRET.test(cookie.slice(COOKIE.length + 1)) && /;\s*HttpOnly(?:;|$)/i.test(setCookie) &&
        /;\s*Secure(?:;|$)/i.test(setCookie) && /;\s*SameSite=Strict(?:;|$)/i.test(setCookie) &&
        /;\s*Path=\/(?:;|$)/i.test(setCookie) && !/;\s*Domain=/i.test(setCookie), 'DEVICE_COOKIE_SECURITY_INVALID');
      demand(/;\s*Max-Age=[1-9]\d*(?:;|$)/i.test(setCookie), 'DEVICE_COOKIE_LIFETIME_INVALID');
    });
    setCookie = null;
    let fixture = null;
    await check('authenticatedBootstrap', async () => {
      const response = await request('/api/bootstrap', { headers: { Cookie: cookie } });
      demand(response.status === 200, 'AUTHENTICATED_BOOTSTRAP_FAILED');
      const bootstrap = response.body, gateway = bootstrap?.gateway;
      if (UUID.test(gateway?.device?.id || '') && gateway.device.label === label && !initialDevices.has(gateway.device.id)) deviceId = gateway.device.id;
      demand(deviceId && gateway.authenticated === true && gateway.transport === 'pc-tls' &&
        SECRET.test(gateway.csrfToken || '') && SECRET.test(bootstrap.csrfToken || '') && bootstrap.mode === 'lab', 'AUTHENTICATED_BOOTSTRAP_INVALID');
      demand(Array.isArray(bootstrap.profiles), 'BOOTSTRAP_PROFILES_INVALID');
      fixture = bootstrap.profiles.find(profile => profile.id === PROFILE);
      writeHeaders = { Cookie: cookie, Origin: ORIGIN, 'X-AImix-Device-CSRF': gateway.csrfToken, 'X-AImix-CSRF': bootstrap.csrfToken };
      return response.status;
    });
    await check('authenticatedHealth', async () => {
      const response = await request('/api/health', { headers: { Cookie: cookie } });
      demand(response.status === 200 && response.body?.ok === true, 'AUTHENTICATED_HEALTH_FAILED'); return response.status;
    });
    // No POST is sent to the fixture until the live bootstrap explicitly says
    // that this exact fixed profile is an owned synthetic fixture.
    await check('fixtureIdentity', async () => {
      demand(fixture?.id === PROFILE && fixture.kind === 'fixture' && fixture.provider === 'claude', 'LIVE_FIXTURE_IDENTITY_UNCONFIRMED');
    });
    await check('invalidHost', async () => {
      const response = await request('/api/bootstrap', { headers: { Cookie: cookie, Host: 'invalid.example' } });
      demand(response.status === 403 && response.body?.error?.code === 'INVALID_HOST', 'INVALID_HOST_NOT_DENIED'); return response.status;
    });
    await check('invalidOrigin', async () => {
      const response = await request('/api/bootstrap', { headers: { Cookie: cookie, Origin: 'https://invalid.example' } });
      demand(response.status === 403 && response.body?.error?.code === 'INVALID_ORIGIN', 'INVALID_ORIGIN_NOT_DENIED'); return response.status;
    });
    await check('invalidDeviceCsrf', async () => {
      const response = await request(PROFILE_PATH + '/messages', { method: 'POST', data: input,
        headers: { ...writeHeaders, 'X-AImix-Device-CSRF': 'invalid' } });
      demand(response.status === 403 && response.body?.error?.code === 'DEVICE_CSRF_REQUIRED', 'INVALID_DEVICE_CSRF_NOT_DENIED'); return response.status;
    });
    await check('invalidBridgeCsrf', async () => {
      const response = await request(PROFILE_PATH + '/messages', { method: 'POST', data: input,
        headers: { ...writeHeaders, 'X-AImix-CSRF': 'invalid' } });
      demand(response.status === 403 && response.body?.error?.code === 'CSRF_REQUIRED', 'INVALID_BRIDGE_CSRF_NOT_DENIED'); return response.status;
    });
    await check('fixtureReady', async () => {
      const snapshot = await request(PROFILE_PATH + '/events?after=' + Number.MAX_SAFE_INTEGER, { headers: { Cookie: cookie } });
      demand(snapshot.status === 200 && Array.isArray(snapshot.body?.events) && snapshot.body.events.length === 0 &&
        Number.isSafeInteger(snapshot.body.cursor) && snapshot.body.cursor >= 0, 'FIXTURE_CURSOR_INVALID');
      demand(['ready', 'stopped'].includes(snapshot.body.status), 'FIXTURE_NOT_READY');
      baselineCursor = snapshot.body.cursor;
      return snapshot.status;
    });
    await check('sseConnected', async () => { initialStream = await openStream(cookie, baselineCursor); return 200; });
    await check('fixtureSendReceipt', async () => {
      // This POST is never retried after a timeout or uncertain result.
      const response = await request(PROFILE_PATH + '/messages', { method: 'POST', data: input, headers: writeHeaders });
      demand(response.status === 202 && response.body?.requestId === requestId && response.body.duplicate === false, 'FIXTURE_SEND_NOT_CONFIRMED');
      return response.status;
    });
    await check('fixtureSseRoundTrip', async () => {
      await until(() => {
        if (initialStream.failure) throw fail('PUBLIC_SSE_FAILED');
        const found = ownEvents(initialStream.events);
        return found.users.length === 1 && found.replies.length === 1;
      }, 'FIXTURE_SSE_ROUNDTRIP_TIMEOUT');
      const found = ownEvents(initialStream.events);
      demand(found.users[0].seq < found.replies[0].seq, 'FIXTURE_SSE_ORDER_INVALID');
      originalSequences = [found.users[0].seq, found.replies[0].seq];
    });
    await check('duplicateReceipt', async () => {
      // One deliberate duplicate is part of acceptance, after the first
      // response and fixture echo have both been confirmed. It is not a retry.
      const response = await request(PROFILE_PATH + '/messages', { method: 'POST', data: input, headers: writeHeaders });
      demand(response.status === 202 && response.body?.requestId === requestId && response.body.duplicate === true, 'DUPLICATE_NOT_RECOGNIZED');
      return response.status;
    });
    await check('singleFixtureExecution', async () => {
      await delay(1200); // Longer than the fixture's 900 ms synthetic echo.
      const response = await request(PROFILE_PATH + '/events?after=' + baselineCursor, { headers: { Cookie: cookie } });
      demand(response.status === 200 && Array.isArray(response.body?.events) && Number.isSafeInteger(response.body.cursor), 'FIXTURE_EVENTS_INVALID');
      const found = ownEvents(response.body.events);
      demand(found.users.length === 1 && found.replies.length === 1 &&
        found.users[0].seq === originalSequences[0] && found.replies[0].seq === originalSequences[1], 'FIXTURE_EXECUTED_MORE_THAN_ONCE');
      finalCursor = response.body.cursor;
      return response.status;
    });
    initialStream.close(); initialStream = null;
    await check('reconnectCatchUp', async () => {
      resumedStream = await openStream(cookie, baselineCursor);
      await until(() => {
        if (resumedStream.failure) throw fail('PUBLIC_SSE_RECONNECT_FAILED');
        const found = ownEvents(resumedStream.events);
        return found.users.length === 1 && found.replies.length === 1;
      }, 'FIXTURE_SSE_CATCHUP_TIMEOUT');
      const found = ownEvents(resumedStream.events);
      demand(found.users[0].seq === originalSequences[0] && found.replies[0].seq === originalSequences[1], 'FIXTURE_SSE_CATCHUP_INVALID');
    });
    await check('cursorCatchUp', async () => {
      const response = await request(PROFILE_PATH + '/events?after=' + finalCursor, { headers: { Cookie: cookie } });
      demand(response.status === 200 && Array.isArray(response.body?.events) &&
        ownEvents(response.body.events).users.length === 0 && ownEvents(response.body.events).replies.length === 0,
      'FIXTURE_CURSOR_REPLAYED_EVENTS');
      return response.status;
    });
    await check('revokeTestDevice', async () => {
      demand(!resumedStream.remoteClosed, 'PUBLIC_SSE_CLOSED_BEFORE_REVOCATION');
      demand(deviceId && !initialDevices.has(deviceId), 'OWNED_DEVICE_ID_UNCONFIRMED');
      const result = await admin('revoke', deviceId);
      demand(result?.revoked === true, 'TEST_DEVICE_REVOCATION_FAILED');
      report.cleanup.testDeviceRevoked = true; report.cleanup.status = 'revoked';
    });
    await check('revocationRejectsRequest', async () => {
      const response = await request('/api/bootstrap', { headers: { Cookie: cookie } });
      demand(response.status === 401 && response.body?.error?.code === 'DEVICE_AUTH_REQUIRED', 'REVOKED_DEVICE_NOT_DENIED');
      return response.status;
    });
    await check('revocationClosesSse', async () => {
      await until(() => resumedStream.remoteClosed, 'REVOKED_DEVICE_SSE_REMAINED_OPEN', 6000);
    });
  } catch (error) { report.status = safeCode(error); }
  finally {
    if (pairingAttempted && !report.cleanup.testDeviceRevoked) {
      try {
        const ownedId = await findOwnedDevice();
        if (ownedId) {
          const result = await admin('revoke', ownedId);
          if (result?.revoked !== true) {
            const remaining = await admin('devices');
            demand(Array.isArray(remaining) && !remaining.some(device => device.id === ownedId), 'TEST_DEVICE_CLEANUP_FAILED');
          }
          report.cleanup.testDeviceRevoked = true; report.cleanup.status = 'revoked';
        } else report.cleanup.status = 'no-test-device-found';
      } catch (error) { report.cleanup.status = safeCode(error); }
    }
    initialStream?.close(); resumedStream?.close();
    cookie = null; writeHeaders = null;
    report.passed = required.every(name => report.checks[name].passed) && report.cleanup.testDeviceRevoked;
    report.status = report.passed ? 'passed' : (report.status || 'PUBLIC_VERIFICATION_INCOMPLETE');
    report.finishedAt = new Date().toISOString(); report.durationMs = Date.now() - started;
    await saveReport(report);
  }
  process.stdout.write('公网部署验收：' + (report.passed ? '通过' : '未全部通过') + '。报告：.aimix-local/remote/public-verification.json\n');
  if (!report.passed) process.exitCode = 1;
}

if (require.main === module) void main().catch(error => {
  // Never print child-process errors, HTTP bodies, headers, URLs containing a
  // fragment, pairing codes, cookies, CSRF values or raw transcript text.
  process.stderr.write('公网部署验收未完成（' + safeCode(error) + '）。\n');
  process.exitCode = 1;
});

module.exports = { HOST, ORIGIN, verifyTarget, requestOptions, certificateMetadata };
