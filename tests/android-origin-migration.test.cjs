'use strict';
const test = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path');
const { execFileSync } = require('node:child_process');
const root = path.resolve(__dirname, '..'), jdk = 'C:\\Program Files\\Android\\Android Studio\\jbr\\bin';
const source = path.join(root, 'android/app/src/main/java/com/aimix/mobile');

test('Android new-origin routes and local cookie migration preserve only the exact device credential', { skip: process.platform !== 'win32' }, () => {
  const base = path.join(root, 'tests/.tmp'); fs.mkdirSync(base, { recursive: true });
  const directory = fs.mkdtempSync(path.join(base, 'android-origin-'));
  try {
    execFileSync(path.join(jdk, 'javac.exe'), ['-encoding', 'UTF-8', '--release', '8', '-d', directory,
      ...['UrlPolicy.java', 'UpdatePolicy.java', 'ReplyNotificationPolicy.java', 'OriginMigrationPolicy.java'].map(name => path.join(source, name)),
      path.join(root, 'android/tests/OriginMigrationPolicyTest.java')], { windowsHide: true, timeout: 15000, stdio: 'pipe' });
    const result = execFileSync(path.join(jdk, 'java.exe'), ['-cp', directory, 'com.aimix.mobile.OriginMigrationPolicyTest'], { windowsHide: true, timeout: 10000, encoding: 'utf8' });
    assert.match(result, /48 origin migration checks passed/);
  } finally {
    const actual = fs.realpathSync(directory), relative = path.relative(fs.realpathSync(base), actual);
    assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative)); fs.rmSync(actual, { recursive: true, force: true });
  }
});

