'use strict';

// Runtime code (bridge, gateway) never loads command-line tools: shared logic
// lives in bridge/ and the tools are thin entries over it.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const sources = directory => fs.readdirSync(path.join(root, directory), { withFileTypes: true })
  .flatMap(entry => entry.isDirectory() ? (entry.name === 'node_modules' ? [] : sources(path.join(directory, entry.name)))
    : /\.(?:c?js)$/.test(entry.name) ? [path.join(directory, entry.name)] : []);

test('bridge and gateway modules never require a command-line tool', () => {
  const files = [...sources('bridge'), ...sources('gateway')];
  assert.ok(files.length > 50);
  const offenders = files.filter(file => /require\(\s*['"](?:\.\.\/)+tools\//.test(fs.readFileSync(path.join(root, file), 'utf8')));
  assert.deepEqual(offenders, []);
});

test('the binding tools stay thin entries over the bridge modules', () => {
  for (const [tool, library] of [['bind-claude-control.cjs', 'claude-binding.cjs'], ['bind-codex-desktop.cjs', 'codex-binding.cjs']]) {
    const text = fs.readFileSync(path.join(root, 'tools', tool), 'utf8');
    assert.match(text, new RegExp("require\\('\\.\\./bridge/" + library.replace('.', '\\.') + "'\\)"), tool);
    assert.ok(text.split('\n').length < 40, tool + ' only parses arguments and prints the result');
  }
  assert.equal(require('../tools/bind-pal-control.cjs').bindingStore, require('../bridge/binding-store.cjs').bindingStore);
});
