'use strict';

// release.json is the single record of the release version and of the
// addresses the Android shell trusts and migrates from. Every other copy that
// Java, npm or the WebView needs as a literal must agree with it.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const read = relative => fs.readFileSync(path.join(root, relative), 'utf8');
const release = JSON.parse(read('release.json'));
const one = (text, pattern, label) => {
  const matches = [...text.matchAll(new RegExp(pattern.source, 'g'))];
  assert.equal(matches.length, 1, label + ' must appear exactly once');
  return matches[0][1];
};

test('release.json is well formed', () => {
  assert.deepEqual(Object.keys(release).sort(), ['migratedOrigins', 'publicOrigin', 'retiredHosts', 'schema', 'versionCode', 'versionName']);
  assert.equal(release.schema, 1);
  assert.match(release.versionName, /^\d+\.\d+\.\d+$/);
  assert.ok(Number.isSafeInteger(release.versionCode) && release.versionCode > 0);
  for (const origin of [release.publicOrigin, ...release.migratedOrigins]) assert.equal(new URL(origin).origin, origin, origin);
  assert.ok(release.retiredHosts.every(host => /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)));
});

test('every version copy matches release.json', () => {
  assert.equal(JSON.parse(read('package.json')).version, release.versionName, 'package.json');
  const lock = JSON.parse(read('package-lock.json'));
  assert.equal(lock.version, release.versionName, 'package-lock.json');
  assert.equal(lock.packages[''].version, release.versionName, 'package-lock.json root package');
  const gradle = read('android/app/build.gradle');
  assert.equal(Number(one(gradle, /versionCode (\d+)/, 'gradle versionCode')), release.versionCode);
  assert.equal(one(gradle, /versionName '([^']+)'/, 'gradle versionName'), release.versionName);
  const manifest = read('android/app/src/main/AndroidManifest.xml');
  assert.equal(Number(one(manifest, /android:versionCode="(\d+)"/, 'manifest versionCode')), release.versionCode);
  assert.equal(one(manifest, /android:versionName="([^"]+)"/, 'manifest versionName'), release.versionName);
  const build = read('tools/build-android.py');
  assert.match(build, /default=RELEASE\['versionCode'\]/); assert.match(build, /default=RELEASE\['versionName'\]/);
  assert.doesNotMatch(build, /--version-(?:code|name)', (?:type=int, )?default=['\d]/, 'no hard-coded build default');
});

test('the Android trust policy and the WebView migration use the addresses of release.json', () => {
  const policy = read('android/app/src/main/java/com/aimix/mobile/UrlPolicy.java');
  const constant = name => one(policy, new RegExp('private static final String ' + name + ' = "([^"]+)";'), name);
  const current = new URL(release.publicOrigin), [previous, earlier] = release.migratedOrigins.map(origin => new URL(origin));
  assert.equal(constant('HOST'), current.hostname);
  assert.match(policy, new RegExp('AUTHORITY = HOST \\+ ":' + current.port + '";'));
  assert.equal(constant('LEGACY_HOST'), previous.hostname);
  assert.match(policy, new RegExp('LEGACY_ORIGIN = "https://" \\+ LEGACY_HOST \\+ ":' + previous.port + '";'));
  assert.equal(constant('EARLIER_HOST'), earlier.hostname); assert.equal(earlier.port, '');
  assert.equal(constant('OLDEST_HOST'), release.retiredHosts[0]);
  const migration = read('android/app/src/main/assets/origin-migration.js');
  assert.equal(one(migration, /const NEW = '([^']+)';/, 'NEW'), release.publicOrigin);
  assert.equal(one(migration, /PREVIOUS = '([^']+)'/, 'PREVIOUS'), release.migratedOrigins[0]);
  assert.equal(one(migration, /EARLIER = '([^']+)'/, 'EARLIER'), release.migratedOrigins[1]);
  assert.ok(read('README.md').includes(current.host), 'README names the current entry');
});

test('set-release-version rewrites every copy and refuses a version code that is not newer', () => {
  const { setReleaseVersion } = require('../tools/set-release-version.cjs');
  assert.throws(() => setReleaseVersion('1.2', release.versionCode + 1), { code: 'INVALID_VERSION_NAME' });
  assert.throws(() => setReleaseVersion('9.9.9', release.versionCode), { code: 'VERSION_CODE_NOT_NEWER' });
  // On a copy of the five files: every copy moves together, line endings kept.
  const copy = fs.mkdtempSync(path.join(__dirname, '.tmp', 'release-copy-'));
  try {
    for (const relative of ['release.json', 'package.json', 'package-lock.json', 'android/app/build.gradle', 'android/app/src/main/AndroidManifest.xml']) {
      fs.mkdirSync(path.dirname(path.join(copy, relative)), { recursive: true });
      fs.copyFileSync(path.join(root, relative), path.join(copy, relative));
    }
    setReleaseVersion('9.8.7', release.versionCode + 5, { root: copy });
    const at = relative => fs.readFileSync(path.join(copy, relative), 'utf8');
    assert.equal(JSON.parse(at('release.json')).versionName, '9.8.7'); assert.equal(JSON.parse(at('release.json')).versionCode, release.versionCode + 5);
    assert.equal(JSON.parse(at('package.json')).version, '9.8.7');
    const lock = JSON.parse(at('package-lock.json')); assert.equal(lock.version, '9.8.7'); assert.equal(lock.packages[''].version, '9.8.7');
    assert.match(at('android/app/build.gradle'), new RegExp('versionCode ' + (release.versionCode + 5) + "\\s+versionName '9\\.8\\.7'"));
    assert.match(at('android/app/src/main/AndroidManifest.xml'), new RegExp('android:versionCode="' + (release.versionCode + 5) + '"'));
    for (const relative of ['package-lock.json', 'android/app/build.gradle']) assert.equal(at(relative).includes('\r\n'), read(relative).includes('\r\n'), relative + ' keeps its line endings');
  } finally { fs.rmSync(copy, { recursive: true, force: true }); }
});
