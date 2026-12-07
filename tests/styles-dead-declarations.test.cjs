'use strict';

// The stylesheet carries no declaration that a later identical selector always
// overrides (tools/css-dead-declarations.cjs). Its skin used to be layered on
// top of a baseline, which left hundreds of such declarations behind.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { deadDeclarations } = require('../tools/css-dead-declarations.cjs');

test('src/styles.css has no declaration that can never take effect', () => {
  const found = deadDeclarations(fs.readFileSync(path.join(__dirname, '..', 'src', 'styles.css'), 'utf8'));
  assert.deepEqual(found.slice(0, 10), [], found.length + ' dead declarations; run node tools/css-dead-declarations.cjs --apply');
});

test('the analysis keeps fallbacks and conditional rules, and removes only what is always overridden', () => {
  const css = [
    '.a { color: red; height: 100vh; margin: 1px; }',
    '@media (max-width: 400px) { .a { margin: 2px; } .b { color: green; } }',
    '.a { color: blue; height: 100dvh; }',
    '.b { color: black; }',
    '.c { padding: 1px !important; } .c { padding: 2px; }',
    '.d, .e { top: 0; } .d { top: 1px; }',
  ].join('\n');
  const found = deadDeclarations(css).map(item => item.selector + ' ' + item.property);
  assert.deepEqual(found, ['.a color', '@media (max-width: 400px) .b color'.replace('@media (max-width: 400px) ', '')]);
});
