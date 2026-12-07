'use strict';
const test = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path');
const { execFileSync } = require('node:child_process');
const root = path.resolve(__dirname, '..'), jdk = 'C:\\Program Files\\Android\\Android Studio\\jbr\\bin';

test('retained Android pages resume through bounded visual/draw callbacks without reloading or losing state', { skip: process.platform !== 'win32' }, () => {
  const base = path.join(root, 'tests/.tmp'); fs.mkdirSync(base, { recursive: true });
  const directory = fs.mkdtempSync(path.join(base, 'android-presentation-'));
  try {
    execFileSync(path.join(jdk, 'javac.exe'), ['-encoding', 'UTF-8', '--release', '8', '-d', directory,
      path.join(root, 'android/app/src/main/java/com/aimix/mobile/WebViewPresentation.java'), path.join(root, 'android/tests/WebViewPresentationTest.java')],
      { windowsHide: true, timeout: 15000, stdio: 'pipe' });
    const output = execFileSync(path.join(jdk, 'java.exe'), ['-cp', directory, 'com.aimix.mobile.WebViewPresentationTest'],
      { windowsHide: true, timeout: 10000, encoding: 'utf8' });
    assert.match(output, /Presentation: \d+ state checks passed/); process.stdout.write(output);
  } finally {
    const actual = fs.realpathSync(directory), relative = path.relative(fs.realpathSync(base), actual);
    assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative)); fs.rmSync(actual, { recursive: true, force: true });
  }
});

test('frame evidence rejects stale geometry, premature commit, hidden windows and cross-document snapshots with bounded memory', { skip: process.platform !== 'win32' }, () => {
  const base = path.join(root, 'tests/.tmp'); fs.mkdirSync(base, { recursive: true });
  const directory = fs.mkdtempSync(path.join(base, 'android-frame-proof-'));
  try {
    const source = path.join(root, 'android/app/src/main/java/com/aimix/mobile');
    execFileSync(path.join(jdk, 'javac.exe'), ['-encoding', 'UTF-8', '--release', '8', '-d', directory,
      path.join(source, 'FrameProof.java'), path.join(source, 'FrameSnapshotPolicy.java'), path.join(root, 'android/tests/FrameProofTest.java')],
      { windowsHide: true, timeout: 15000, stdio: 'pipe' });
    const output = execFileSync(path.join(jdk, 'java.exe'), ['-cp', directory, 'com.aimix.mobile.FrameProofTest'],
      { windowsHide: true, timeout: 10000, encoding: 'utf8' });
    assert.match(output, /Frame proof: \d+ checks passed/); process.stdout.write(output);
  } finally {
    const actual = fs.realpathSync(directory), relative = path.relative(fs.realpathSync(base), actual);
    assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative)); fs.rmSync(actual, { recursive: true, force: true });
  }
});
