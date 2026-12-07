'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { codexPackage, isRegisteredCodexUpgrade, registeredCodexInstallation, resolveInstalledCodex, createCodexInstallationCache } = require('../bridge/codex-installation.cjs');
const previous = 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1021.3705.0_x64__2p2nqsd0c76g0\\app\\ChatGPT.exe';
const executable = previous.replace('26.1021.3705.0', '26.1023.6621.0');
const registered = { name: 'OpenAI.Codex', packageFullName: 'OpenAI.Codex_26.1023.6621.0_x64__2p2nqsd0c76g0', packageFamilyName: 'OpenAI.Codex_2p2nqsd0c76g0',
  installLocation: path.win32.dirname(path.win32.dirname(executable)), signatureKind: 'Store', status: 'Ok', isDevelopmentMode: false };

test('Store upgrades resolve to the single registered installation of the original package family', () => {
  const installation = registeredCodexInstallation(previous, [registered]);
  assert.equal(installation.executable, executable);
  assert.equal(installation.registered, true);
  assert.equal(isRegisteredCodexUpgrade(previous, executable, installation), true);
  assert.equal(isRegisteredCodexUpgrade(executable, executable, installation), true);
  assert.equal(isRegisteredCodexUpgrade(previous, executable, { ...installation, registered: false }), false);
  assert.equal(isRegisteredCodexUpgrade(previous, executable, { ...installation, packageFullName: registered.packageFullName.replace('6621', '6622') }), false);
});

test('package lookups reject missing, multiple, untrusted and malformed registrations instead of selecting a newest process or file', () => {
  assert.throws(() => registeredCodexInstallation(previous, []), { code: 'CODEX_INSTALLATION_UNAVAILABLE' });
  assert.throws(() => registeredCodexInstallation(previous, [registered, registered]), { code: 'CODEX_INSTALLATION_AMBIGUOUS' });
  assert.throws(() => registeredCodexInstallation(previous, {}), { code: 'CODEX_INSTALLATION_RESPONSE_INVALID' });
  for (const changes of [{ signatureKind: 'Developer' }, { isDevelopmentMode: true }, { status: 'Modified' }]) {
    assert.throws(() => registeredCodexInstallation(previous, [{ ...registered, ...changes }]), { code: 'CODEX_INSTALLATION_UNTRUSTED' });
  }
  for (const installLocation of [registered.installLocation.replace('Program Files', 'Users\\other'), registered.installLocation.replace('_x64__', '_arm64__'), registered.installLocation.replace('26.1023.6621.0', '26.1020.1.0'), registered.installLocation + '\\..\\other']) {
    assert.throws(() => registeredCodexInstallation(previous, [{ ...registered, installLocation }]), { code: 'CODEX_INSTALLATION_IDENTITY_INVALID' });
  }
  assert.throws(() => registeredCodexInstallation(previous, [{ ...registered, packageFamilyName: 'OpenAI.Codex_otherpublisher' }]), { code: 'CODEX_INSTALLATION_UNAVAILABLE' });
  for (const value of ['C:\\fake\\ChatGPT.exe', previous.replace('WindowsApps', 'OtherApps'), previous.replace('26.1021.3705.0', '26.1021.70000.0'), previous.replace('\\app\\', '\\..\\app\\'), '\\\\server\\' + previous.slice(3)]) assert.equal(codexPackage(value), null, value);
});

test('registered package helper is a bounded hidden read and maps failures without falling back to another installation', async () => {
  let called = 0;
  const installation = await resolveInstalledCodex(previous, { runFile: async (file, args, options) => {
    called++;
    assert.equal(path.basename(file), 'powershell.exe');
    assert.ok(args.includes('-NoProfile')); assert.ok(args.includes('-NonInteractive'));
    assert.equal(path.basename(args.at(-1)), 'codex_installed_package.ps1');
    assert.equal(options.windowsHide, true); assert.equal(options.shell, false); assert.equal(options.timeout, 10000);
    return { stdout: '\uFEFF' + JSON.stringify([registered]), stderr: '' };
  } });
  assert.equal(called, 1); assert.equal(installation.executable, executable);
  await assert.rejects(resolveInstalledCodex(previous, { runFile: async () => { throw new Error('timed out'); } }), { code: 'CODEX_INSTALLATION_UNAVAILABLE' });
  await assert.rejects(resolveInstalledCodex(previous, { runFile: async () => ({ stdout: '{}', stderr: '' }) }), { code: 'CODEX_INSTALLATION_RESPONSE_INVALID' });
  await assert.rejects(resolveInstalledCodex(previous, { runFile: async () => ({ stdout: JSON.stringify([registered]), stderr: 'untrusted diagnostic' }) }), { code: 'CODEX_INSTALLATION_RESPONSE_INVALID' });
});

test('read-side registration lookup coalesces work and expires from completion, including clock rollback', async () => {
  let clock = 1000, calls = 0, release;
  const installation = registeredCodexInstallation(previous, [registered]);
  const cache = createCodexInstallationCache({ now: () => clock, ttlMs: 10000, resolve: async () => {
    calls++; if (calls === 1) await new Promise(resolve => { release = resolve; }); return installation;
  } });
  const first = cache.lookup(previous), second = cache.lookup(previous.toUpperCase());
  await Promise.resolve(); assert.equal(calls, 1);
  clock = 3000; release();
  assert.equal((await first).cached, false); assert.equal((await second).cached, false);
  clock = 12999; assert.equal((await cache.lookup(previous)).cached, true); assert.equal(calls, 1);
  clock = 13000; assert.equal((await cache.lookup(previous)).cached, false); assert.equal(calls, 2);
  clock = 12000; assert.equal((await cache.lookup(previous)).cached, false); assert.equal(calls, 3);
});

test('fresh lifecycle lookup bypasses cached registration and failures never fall back to old metadata', async () => {
  let calls = 0, broken = false;
  const installation = registeredCodexInstallation(previous, [registered]);
  const cache = createCodexInstallationCache({ resolve: async () => { calls++; if (broken) throw Object.assign(new Error('unavailable'), { code: 'CODEX_INSTALLATION_UNAVAILABLE' }); return installation; } });
  await cache.lookup(previous); assert.equal((await cache.lookup(previous)).cached, true);
  assert.equal((await cache.lookup(previous, { fresh: true })).cached, false); assert.equal(calls, 2);
  broken = true;
  await assert.rejects(cache.lookup(previous, { fresh: true }), { code: 'CODEX_INSTALLATION_UNAVAILABLE' });
  await assert.rejects(cache.lookup(previous), { code: 'CODEX_INSTALLATION_UNAVAILABLE' });
  assert.equal(calls, 4);
  broken = false; assert.equal((await cache.lookup(previous)).cached, false); assert.equal(calls, 5);
});

test('an invalidated or superseded registration lookup cannot restore an older cached version', async () => {
  const older = registeredCodexInstallation(previous, [registered]);
  const newer = { ...older, executable: executable.replace('26.1023.6621.0', '26.1024.1.0'), packageFullName: registered.packageFullName.replace('26.1023.6621.0', '26.1024.1.0') };
  const releases = [];
  const cache = createCodexInstallationCache({ resolve: () => new Promise(resolve => releases.push(resolve)) });
  const first = cache.lookup(previous); await Promise.resolve();
  const forced = cache.lookup(previous, { fresh: true }); await Promise.resolve();
  releases[1](newer); await forced;
  releases[0](older); await first;
  assert.deepEqual((await cache.lookup(previous)).installation, newer);
  const late = cache.lookup(previous, { fresh: true }); await Promise.resolve();
  cache.invalidate(previous); releases[2](older); await late;
  const next = cache.lookup(previous); await Promise.resolve(); assert.equal(releases.length, 4);
  releases[3](newer); await next;
  const result = (await cache.lookup(previous)).installation;
  assert.throws(() => { result.executable = previous; }, TypeError);
});

test('untrusted registration results are rejected instead of cached', async () => {
  let calls = 0;
  const cache = createCodexInstallationCache({ resolve: async () => { calls++; return { ...registeredCodexInstallation(previous, [registered]), registered: false }; } });
  await assert.rejects(cache.lookup(previous), { code: 'CODEX_INSTALLATION_IDENTITY_INVALID' });
  await assert.rejects(cache.lookup(previous), { code: 'CODEX_INSTALLATION_IDENTITY_INVALID' });
  assert.equal(calls, 2);
});

test('the default read-side registration window outlasts the page poll, still expires, and never serves an explicit lookup', async () => {
  let clock = 5000, calls = 0;
  const installation = registeredCodexInstallation(previous, [registered]);
  const cache = createCodexInstallationCache({ now: () => clock, resolve: async () => { calls++; return installation; } });
  assert.equal((await cache.lookup(previous)).cached, false);
  clock += 15000; assert.equal((await cache.lookup(previous)).cached, true, 'a 15-second poll reuses the registration');
  clock += 44999; assert.equal((await cache.lookup(previous)).cached, true); assert.equal(calls, 1);
  clock += 1; assert.equal((await cache.lookup(previous)).cached, false); assert.equal(calls, 2);
  assert.equal((await cache.lookup(previous, { fresh: true })).cached, false); assert.equal(calls, 3);
  cache.invalidate(previous); assert.equal((await cache.lookup(previous)).cached, false); assert.equal(calls, 4);
});
