'use strict';

// Sets the version of the next release everywhere it is written down:
// release.json (the single source), package.json, package-lock.json, the
// Android Gradle file and the Android manifest. tests/release-manifest.test.cjs
// fails if any of them disagree. Line endings of each file are kept.
//
//   node tools/set-release-version.cjs <x.y.z> <versionCode>
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const fault = code => Object.assign(new Error(code), { code });

function rewrite(root, relative, edit) {
  const file = path.join(root, relative);
  const raw = fs.readFileSync(file, 'utf8');
  const eol = raw.includes('\r\n') ? '\r\n' : '\n';
  const next = edit(raw.split('\r\n').join('\n'));
  fs.writeFileSync(file, eol === '\r\n' ? next.split('\n').join('\r\n') : next);
}
function replaceOnce(text, pattern, replacement, code) {
  const matches = text.match(new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : pattern.flags + 'g'));
  if (!matches || matches.length !== 1) throw fault(code);
  return text.replace(pattern, replacement);
}

function setReleaseVersion(versionName, versionCode, { root = ROOT } = {}) {
  if (!/^\d+\.\d+\.\d+$/.test(versionName || '')) throw fault('INVALID_VERSION_NAME');
  if (!Number.isSafeInteger(versionCode) || versionCode < 1 || versionCode > 2147483647) throw fault('INVALID_VERSION_CODE');
  const release = JSON.parse(fs.readFileSync(path.join(root, 'release.json'), 'utf8'));
  if (versionCode <= release.versionCode) throw fault('VERSION_CODE_NOT_NEWER');
  rewrite(root, 'release.json', text => replaceOnce(replaceOnce(text, /"versionName": "[^"]*"/, '"versionName": "' + versionName + '"', 'RELEASE_NAME'),
    /"versionCode": \d+/, '"versionCode": ' + versionCode, 'RELEASE_CODE'));
  rewrite(root, 'package.json', text => replaceOnce(text, /^  "version": "[^"]*",$/m, '  "version": "' + versionName + '",', 'PACKAGE_VERSION'));
  rewrite(root, 'package-lock.json', text => {
    const lines = text.split('\n');
    // The lock's own version (line 3) and its root package entry.
    const top = lines.findIndex(line => /^  "version": "[^"]*",$/.test(line));
    const rootEntry = lines.findIndex(line => line === '    "": {');
    const entry = rootEntry < 0 ? -1 : lines.findIndex((line, index) => index > rootEntry && /^      "version": "[^"]*",$/.test(line));
    if (top < 0 || entry < 0) throw fault('LOCK_VERSION');
    lines[top] = '  "version": "' + versionName + '",';
    lines[entry] = '      "version": "' + versionName + '",';
    return lines.join('\n');
  });
  rewrite(root, 'android/app/build.gradle', text => replaceOnce(replaceOnce(text, /versionCode \d+/, 'versionCode ' + versionCode, 'GRADLE_CODE'),
    /versionName '[^']*'/, "versionName '" + versionName + "'", 'GRADLE_NAME'));
  rewrite(root, 'android/app/src/main/AndroidManifest.xml', text => replaceOnce(replaceOnce(text, /android:versionCode="\d+"/, 'android:versionCode="' + versionCode + '"', 'MANIFEST_CODE'),
    /android:versionName="[^"]*"/, 'android:versionName="' + versionName + '"', 'MANIFEST_NAME'));
  return { versionName, versionCode };
}

if (require.main === module) {
  const [name, code] = process.argv.slice(2);
  try {
    if (process.argv.length !== 4 || !/^\d+$/.test(code || '')) throw fault('ARGUMENTS: <x.y.z> <versionCode>');
    process.stdout.write(JSON.stringify(setReleaseVersion(name, Number(code))) + '\n');
  } catch (error) { process.stderr.write((error.code || 'SET_VERSION_FAILED') + '\n'); process.exitCode = 1; }
}

module.exports = { setReleaseVersion };
