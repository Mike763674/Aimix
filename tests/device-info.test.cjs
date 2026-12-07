'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { formatReport } = require('../src/device-info.js');
test('device report exports geometry only and never identity or conversation data', () => {
  const output = formatReport({ width: 380, height: 814, visualWidth: 380, visualHeight: 480, scale: 1, dpr: 3,
    userAgent: 'DO_NOT_EXPORT', account: 'DO_NOT_EXPORT', token: 'DO_NOT_EXPORT', text: 'DO_NOT_EXPORT' });
  assert.equal(output.includes('DO_NOT_EXPORT'), false);
  const parsed = JSON.parse(output);
  assert.deepEqual(parsed.layout, { width: 380, height: 814 });
  assert.deepEqual(parsed.visual, { width: 380, height: 480 });
  assert.equal(parsed.units, 'CSS px');
});
test('unknown or invalid geometry is not invented', () => {
  const parsed = JSON.parse(formatReport({ width: Infinity, height: NaN, scale: '3', dpr: undefined }));
  assert.deepEqual(parsed.layout, { width: null, height: null });
  assert.equal(parsed.scale, null);
  assert.equal(parsed.dpr, null);
});
