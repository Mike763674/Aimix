'use strict';

// The ChatGPT dark design folder is a frozen visual reference chosen by the
// user (DESIGN.md). It must stay out of everything that runs or is served, so
// nobody mistakes its 2026-10-26 scripts and styles for live code.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { routeFor } = require('../gateway/server.cjs');

const root = path.resolve(__dirname, '..');
const FOLDER = '界面定稿-ChatGPT暗色';
const TEXT = /\.(?:c?js|html|css|py|java|xml|json|webmanifest|ps1|gradle)$/i;

function files(relative) {
  const absolute = path.join(root, relative);
  if (!fs.existsSync(absolute)) return [];
  if (fs.statSync(absolute).isFile()) return [absolute];
  const found = [];
  for (const entry of fs.readdirSync(absolute, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'build' || entry.name.startsWith('.')) continue;
    const child = path.join(relative, entry.name);
    if (entry.isDirectory()) found.push(...files(child));
    else if (TEXT.test(entry.name)) found.push(path.join(root, child));
  }
  return found;
}

test('no runtime or served file refers to the frozen design reference folder', () => {
  const runtime = ['index.html', 'sw.js', 'offline.html', 'manifest.webmanifest', 'src', 'bridge', 'gateway',
    'android/app/src/main', 'android/app/build.gradle', 'tools'].flatMap(files);
  assert.ok(runtime.length > 50, 'the scan must cover the real runtime tree');
  const offenders = runtime.filter(file => fs.readFileSync(file, 'utf8').includes(FOLDER)).map(file => path.relative(root, file));
  assert.deepEqual(offenders, []);
});

test('the gateway serves nothing from the design reference folder', () => {
  for (const name of ['index.html', 'src/app.js', 'src/styles.css', 'sw.js', 'gateway/public/pair.js']) {
    const url = new URL('/' + FOLDER + '/' + name, 'https://example.test');
    assert.throws(() => routeFor('GET', url), { code: 'NOT_FOUND' }, name);
  }
});

test('the reference README is marked as a frozen read-only snapshot before its old swap instructions', () => {
  const readme = fs.readFileSync(path.join(root, FOLDER, 'README.md'), 'utf8');
  const notice = readme.indexOf('只读参考快照，2026-10-26 冻结');
  assert.ok(notice > 0 && notice < readme.indexOf('换装'), 'the archive notice must come first');
  assert.match(fs.readFileSync(path.join(root, 'DESIGN.md'), 'utf8'), /2026-10-26 冻结的只读快照/);
});
