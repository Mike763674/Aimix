'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeCodexUsage } = require('../bridge/codex-usage.cjs');

test('usage retains every grouped bucket and ignores legacy windows when grouped limits are present', () => {
  const value = normalizeCodexUsage({ rateLimits: { primary: { usedPercent: 99, windowDurationMins: 300, resetsAt: 1790000000 } },
    rateLimitsByLimitId: { codex: { limitId: 'codex', limitName: 'Codex', primary: { usedPercent: 15.5, windowDurationMins: 300, resetsAt: 1793059999 }, secondary: { usedPercent: 75, windowDurationMins: 10080, resetsAt: 1793601267 } },
      fast: { limitId: 'fast-model', limitName: '快速模型', primary: { usedPercent: 4, windowDurationMins: 60, resetsAt: 1793056000 } } } }, 123456);
  assert.equal(value.available, true); assert.equal(value.source, 'codex-account'); assert.equal(value.checkedAt, 123456);
  assert.deepEqual(value.windows.map(w => w.id), ['codex:primary', 'codex:secondary', 'fast:primary']);
  assert.deepEqual(value.windows.map(w => w.remainingPercent), [84.5, 25, 96]);
  assert.deepEqual(value.windows.map(w => w.groupLabel), ['Codex', 'Codex', '快速模型']);
  assert.equal(value.windows[0].resetsAt, 1793059999000); assert.equal(value.windows[1].label, '每周额度');
});

test('missing and null usage stays unknown and over-limit remaining is clamped without fabricating zero usage', () => {
  const value = normalizeCodexUsage({ rateLimitsByLimitId: { codex: { primary: null, secondary: { usedPercent: null, resetsAt: null, windowDurationMins: null } },
    additional: { primary: { usedPercent: 110, windowDurationMins: 15, resetsAt: 1793059999 } } } });
  assert.deepEqual(value.windows.slice(0, 2).map(w => [w.usedPercent, w.remainingPercent, w.resetsAt, w.windowDurationMins]), [[null, null, null, null], [null, null, null, null]]);
  assert.equal(value.windows[2].usedPercent, 110); assert.equal(value.windows[2].remainingPercent, 0);
  assert.equal(normalizeCodexUsage({ rateLimits: null, rateLimitsByLimitId: null }).available, false);
  const invalid = normalizeCodexUsage({ rateLimits: { primary: { usedPercent: '0', windowDurationMins: 0, resetsAt: '1793059999' }, secondary: { usedPercent: -1, resetsAt: Infinity } } });
  assert.equal(invalid.windows[0].usedPercent, null); assert.equal(invalid.windows[0].remainingPercent, null); assert.equal(invalid.windows[0].resetsAt, null); assert.equal(invalid.windows[1].usedPercent, null);
});

test('legacy fallback and credit fields are explicit without returning account identity or raw metadata', () => {
  const value = normalizeCodexUsage({ account: { email: 'PRIVATE_CANARY@example.com' }, token: 'PRIVATE_CANARY',
    rateLimits: { limitId: 'codex', primary: { usedPercent: 0, windowDurationMins: 300, resetsAt: 1793059999 },
      credits: { hasCredits: false, unlimited: false, balance: '0', email: 'PRIVATE_CANARY@example.com' }, planType: 'PRIVATE_CANARY' } });
  assert.equal(value.available, true); assert.equal(value.windows[0].remainingPercent, 100);
  assert.deepEqual(value.credits, { hasCredits: false, unlimited: false, balance: '0' });
  assert.equal(JSON.stringify(value).includes('PRIVATE_CANARY'), false);
  assert.equal(normalizeCodexUsage({ rateLimitsByLimitId: { codex: { primary: {}, credits: { balance: '99' } }, other: { primary: {}, credits: { balance: '10' } } } }).credits, undefined);
});
