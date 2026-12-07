'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const root = path.resolve(__dirname, '..');
const jdk = 'C:\\Program Files\\Android\\Android Studio\\jbr\\bin';

test('native task notifications isolate same-account windows, bound targets, ignore progress, deduplicate cursors and limit hostile SSE', { skip: process.platform !== 'win32' || !fs.existsSync(path.join(jdk, 'javac.exe')) }, () => {
  const base = path.join(root, 'tests', '.tmp'); fs.mkdirSync(base, { recursive: true });
  const directory = fs.mkdtempSync(path.join(base, 'android-notifications-'));
  try {
    const source = path.join(root, 'android/app/src/main/java/com/aimix/mobile');
    execFileSync(path.join(jdk, 'javac.exe'), ['-encoding', 'UTF-8', '--release', '8', '-d', directory,
      ...['UrlPolicy.java', 'ReplyNotificationPolicy.java', 'ReplyEventStream.java'].map(file => path.join(source, file)),
      path.join(root, 'android/tests/ReplyNotificationPolicyTest.java')], { windowsHide: true, timeout: 15000, stdio: 'pipe' });
    const output = execFileSync(path.join(jdk, 'java.exe'), ['-cp', directory, 'com.aimix.mobile.ReplyNotificationPolicyTest'], { windowsHide: true, timeout: 10000, encoding: 'utf8' });
    assert.match(output, /117 checks passed/);
  } finally {
    const actual = fs.realpathSync(directory), relative = path.relative(fs.realpathSync(base), actual);
    assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative));
    fs.rmSync(actual, { recursive: true, force: true });
  }
});

// The service itself needs Android to run. These are the lines its start/stop
// and waiting rules depend on; the decision they feed is checked on the JVM above.
test('the notification service answers every start request, never loses a wake-up and ends a given-up stream at once', () => {
  const source = fs.readFileSync(path.join(root, 'android/app/src/main/java/com/aimix/mobile/ReplyNotificationService.java'), 'utf8');
  // A stop always names the start request it answers; a bare stopSelf() would also end a newer request.
  assert.doesNotMatch(source, /stopSelf\(\s*\)/);
  // The ending worker's follow-up is decided on the main thread from what that worker last saw.
  assert.match(source, /main\.post\(\(\) -> workerEnded\(created\[0\]\)\)/);
  assert.match(source, /ReplyNotificationPolicy\.afterStream\(current, stopped, seenStartId, latestStartId,/);
  assert.match(source, /seenStartId = latestStartId;\s+if \(stopped \|\| finishing \|\| !ReplyNotifications\.enabled\(this\)\) return;/);
  // A wake-up between the worker's last look and its wait is counted, not lost.
  assert.match(source, /if \(stopped \|\| wakeEpoch != seenEpoch\) return;\s+try \{ signal\.wait\(delay\); \}/);
  assert.match(source, /lastNetwork = handle; lastConnected = available; wakeEpoch\+\+;/);
  // A network that came back, or the app being opened, starts with a fresh retry delay.
  assert.match(source, /epoch = wakeEpoch; if \(retryFresh\) failures = 0; retryFresh = false;/);
  // A stream that gave up returns before any retry delay.
  assert.match(source, /if \(stopped \|\| finishing\) return;\s+long postEpoch;/);
  // A start that Android refuses in the background ends quietly instead of crashing the app.
  assert.match(source, /try \{ enterForeground\(currentStatus == null \? "正在连接任务通知" : currentStatus\); \}\s+catch \(RuntimeException refused\)/);
});
