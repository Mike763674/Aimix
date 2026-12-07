'use strict';

// src/workbench-assets.json lists the workbench's own scripts and styles once.
// The bridge and gateway build their whitelists from it; the page and the
// Android shell need literals, which must match it exactly.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { routeFor } = require('../gateway/server.cjs');

const root = path.resolve(__dirname, '..');
const assets = require('../src/workbench-assets.json');
const all = [...assets.styles, ...assets.scripts];

test('the manifest names existing files under src/ exactly once', () => {
  assert.deepEqual(Object.keys(assets).sort(), ['scripts', 'styles']);
  assert.equal(new Set(all).size, all.length);
  for (const name of all) {
    assert.match(name, /^\/src\/[a-z0-9-]+\.(?:js|css)$/, name);
    assert.ok(fs.statSync(path.join(root, name.slice(1))).isFile(), name);
  }
});

test('index.html loads exactly the manifest, scripts in manifest order', () => {
  const page = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  const styles = [...page.matchAll(/<link rel="stylesheet" href="([^"]+)">/g)].map(match => '/' + match[1]);
  const scripts = [...page.matchAll(/<script defer src="([^"]+)"><\/script>/g)].map(match => '/' + match[1]);
  assert.deepEqual(styles, assets.styles);
  assert.deepEqual(scripts, assets.scripts);
  assert.equal([...page.matchAll(/<script\b/g)].length, assets.scripts.length, 'no other script tag');
});

test('the Android shell requires exactly the manifest (plus the pairing page assets)', () => {
  const activity = fs.readFileSync(path.join(root, 'android/app/src/main/java/com/aimix/mobile/MainActivity.java'), 'utf8');
  const body = /private boolean requiredResource\(WebResourceRequest request\) \{([\s\S]*?)\n {4}\}/.exec(activity)?.[1];
  assert.ok(body, 'requiredResource found');
  const required = [...body.matchAll(/"(\/[^"]+)"\.equals\(path\)/g)].map(match => match[1]);
  assert.deepEqual(required.filter(name => name.startsWith('/src/')).sort(), [...all].sort());
  assert.deepEqual(required.filter(name => !name.startsWith('/src/')).sort(), ['/gateway/pair.css', '/gateway/pair.js']);
});

test('the gateway serves every manifest asset and nothing else under src/', () => {
  for (const name of all) assert.equal(routeFor('GET', new URL(name, 'https://example.test')).stream, false, name);
  for (const name of ['/src/workbench-assets.json', '/src/unknown.js', '/src/app.js.map']) {
    assert.throws(() => routeFor('GET', new URL(name, 'https://example.test')), error => ['NOT_FOUND', 'PROTECTED_PROFILE'].includes(error.code), name);
  }
});
