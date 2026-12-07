'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const root = path.resolve(__dirname, '..');
const jdk = 'C:\\Program Files\\Android\\Android Studio\\jbr\\bin';

test('native updater rejects other origins, credentials, old versions, modified files and other signers', { skip: process.platform !== 'win32' || !fs.existsSync(path.join(jdk, 'javac.exe')) }, () => {
  const base = path.join(root, 'tests', '.tmp'); fs.mkdirSync(base, { recursive: true });
  const directory = fs.mkdtempSync(path.join(base, 'android-update-policy-'));
  try {
    execFileSync(path.join(jdk, 'javac.exe'), ['-encoding', 'UTF-8', '--release', '8', '-d', directory,
      path.join(root, 'android/app/src/main/java/com/aimix/mobile/UpdatePolicy.java'),
      path.join(root, 'android/app/src/main/java/com/aimix/mobile/UrlPolicy.java'),
      path.join(root, 'android/tests/UpdatePolicyTest.java')], { windowsHide: true, timeout: 15000, stdio: 'pipe' });
    const output = execFileSync(path.join(jdk, 'java.exe'), ['-cp', directory, 'com.aimix.mobile.UpdatePolicyTest'], { windowsHide: true, timeout: 10000, encoding: 'utf8' });
    assert.match(output, /26 checks passed/);
  } finally {
    const actual = fs.realpathSync(directory), relative = path.relative(fs.realpathSync(base), actual);
    assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative));
    fs.rmSync(actual, { recursive: true, force: true });
  }
});
