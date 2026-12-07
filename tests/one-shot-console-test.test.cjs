'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const { runOneShot, buildPrompt } = require('../tools/one-shot-console-test.cjs');
test('retired one-shot grants never read registries or send input for any account', async () => {
  const calls = [];
  for (const profileId of ['claude-moss', 'claude-spare', 'pal-cli-lab']) {
    await assert.rejects(runOneShot({ profileId, oneShotAuthorized: true, validUntil: new Date(Date.now() + 60000).toISOString() },
      { invokeNative: value => calls.push(value), readRegistry: value => calls.push(value) }), { code: 'ONE_SHOT_RETIRED' });
  }
  assert.deepEqual(calls, []);
});
test('historical marker formatting remains a pure helper only', () => {
  assert.match(buildPrompt('AIMIXTEST_0123456789abcdef'), /^AIMIXTEST_0123456789abcdef/);
  assert.throws(() => buildPrompt('not a marker'), { code: 'INVALID_MARKER' });
});
