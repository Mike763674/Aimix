'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');
const { readProjectChanges } = require('../bridge/project-changes.cjs');

function git(cwd, ...args) {
  const result = spawnSync('git', ['-c', 'core.hooksPath=', '-c', 'commit.gpgsign=false', '-c', 'user.name=Read Only Test',
    '-c', 'user.email=readonly@example.invalid', ...args], { cwd, encoding: 'utf8', windowsHide: true, timeout: 15000 });
  assert.equal(result.status, 0, result.stderr); return result.stdout.trim();
}
async function temporary(t) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'aimix-readonly-filters-')));
  t.after(async () => {
    const relative = path.relative(await fs.realpath(os.tmpdir()), root);
    assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative));
    await fs.rm(root, { recursive: true, force: true });
  });
  return root;
}
async function snapshot(directory) {
  const result = [];
  async function visit(relative = '') {
    for (const item of await fs.readdir(path.join(directory, relative), { withFileTypes: true })) {
      const selected = path.join(relative, item.name), full = path.join(directory, selected);
      if (item.isDirectory()) await visit(selected);
      else {
        const stat = await fs.stat(full);
        result.push([selected, stat.size, stat.mtimeMs, crypto.createHash('sha256').update(await fs.readFile(full)).digest('hex')]);
      }
    }
  }
  await visit(); return result.sort((a, b) => a[0].localeCompare(b[0]));
}
async function makeRepository(root, name = 'repo') {
  const repo = path.join(root, name); await fs.mkdir(repo); git(repo, 'init', '-q', '-b', 'main');
  await fs.writeFile(path.join(repo, 'tracked.txt'), 'old text\n');
  git(repo, 'add', '.'); git(repo, 'commit', '-q', '-m', 'baseline'); return repo;
}
async function trap(root) {
  const sentinel = path.join(root, 'unexpected-filter.txt'), script = path.join(root, 'filter.cjs');
  await fs.writeFile(script, "const fs=require('node:fs');fs.appendFileSync(" + JSON.stringify(sentinel) + ",process.argv[2]+'\\n');if(process.argv[2]==='process')process.exit(1);process.stdout.write(fs.readFileSync(0));");
  return { sentinel, command: type => '"' + process.execPath.replace(/\\/g, '/') + '" "' + script.replace(/\\/g, '/') + '" ' + type };
}

test('read-only changes disable clean, smudge, process and required filters without changing Git metadata', async t => {
  const root = await temporary(t), repo = await makeRepository(root), filter = await trap(root);
  await fs.writeFile(path.join(repo, '.gitattributes'), '*.txt filter=Mixed.Case-2\n');
  git(repo, 'add', '.gitattributes'); git(repo, 'commit', '-q', '-m', 'attributes without a configured filter');
  for (const type of ['clean', 'smudge', 'process']) git(repo, 'config', 'filter.Mixed.Case-2.' + type, filter.command(type));
  git(repo, 'config', 'filter.Mixed.Case-2.required', 'true');
  await fs.writeFile(path.join(repo, 'tracked.txt'), 'new text\n');
  const before = await snapshot(path.join(repo, '.git'));
  const result = await readProjectChanges(repo);
  assert.equal(result.available, true, result.errorCode);
  assert.match(result.diff, /\+new text/); assert.ok(result.files.some(item => item.path === 'tracked.txt'));
  assert.equal(await fs.stat(filter.sentinel).then(() => true, () => false), false, 'no configured command may run');
  assert.deepEqual(await snapshot(path.join(repo, '.git')), before);
});

test('submodule working-tree filters are never invoked even when recursive diff and status summary are configured', async t => {
  const root = await temporary(t), repo = await makeRepository(root), nested = await makeRepository(repo, 'nested'), filter = await trap(root);
  await fs.writeFile(path.join(nested, '.gitattributes'), '*.txt filter=nested-only\n');
  git(nested, 'add', '.'); git(nested, 'commit', '-q', '-m', 'nested baseline');
  const original = git(nested, 'rev-parse', 'HEAD');
  await fs.writeFile(path.join(repo, '.gitmodules'), '[submodule "nested"]\n\tpath = nested\n\turl = ./nested\n');
  git(repo, 'add', '.gitmodules'); git(repo, 'update-index', '--add', '--cacheinfo', '160000,' + original + ',nested');
  git(repo, 'commit', '-q', '-m', 'record local submodule');
  await fs.writeFile(path.join(nested, 'tracked.txt'), 'nested committed\n');
  git(nested, 'add', 'tracked.txt'); git(nested, 'commit', '-q', '-m', 'advance nested HEAD');
  const current = git(nested, 'rev-parse', 'HEAD');
  git(nested, 'config', 'filter.nested-only.clean', filter.command('clean'));
  git(nested, 'config', 'filter.nested-only.required', 'true');
  git(repo, 'config', 'diff.submodule', 'diff'); git(repo, 'config', 'status.submoduleSummary', 'true'); git(repo, 'config', 'submodule.recurse', 'true');
  await fs.writeFile(path.join(nested, 'tracked.txt'), 'uncommitted nested data\n');
  await fs.writeFile(path.join(repo, 'tracked.txt'), 'parent changed\n');
  const before = await snapshot(path.join(repo, '.git')), nestedBefore = await snapshot(path.join(nested, '.git'));
  const result = await readProjectChanges(repo);
  assert.equal(result.available, true, result.errorCode);
  assert.match(result.diff, /\+parent changed/);
  assert.ok(result.diff.includes(original) && result.diff.includes(current), 'gitlink commit changes remain visible');
  assert.doesNotMatch(result.diff, /uncommitted nested data/);
  assert.equal(await fs.stat(filter.sentinel).then(() => true, () => false), false);
  assert.deepEqual(await snapshot(path.join(repo, '.git')), before);
  assert.deepEqual(await snapshot(path.join(nested, '.git')), nestedBefore);
});

test('filter keys that cannot be safely overridden are rejected before status or diff', async t => {
  const root = await temporary(t), repo = await makeRepository(root), filter = await trap(root);
  git(repo, 'config', 'filter.ambiguous=name.clean', filter.command('clean'));
  const commands = [];
  const result = await readProjectChanges(repo, { spawnProcess: (file, args, options) => { commands.push(args); return spawn(file, args, options); } });
  assert.equal(result.available, false); assert.equal(result.errorCode, 'GIT_FILTER_CONFIG_INVALID');
  assert.equal(commands.some(args => args.includes('status') || args.includes('diff')), false);
  assert.equal(await fs.stat(filter.sentinel).then(() => true, () => false), false);
});

test('recent commits are listed only on request, newest first, without verifying signatures or changing Git metadata', async t => {
  const root = await temporary(t), repo = await makeRepository(root), filter = await trap(root);
  await fs.writeFile(path.join(repo, 'tracked.txt'), 'second\n'); git(repo, 'add', '.'); git(repo, 'commit', '-q', '-m', '第二次提交：含中文 & "引号"');
  await fs.writeFile(path.join(repo, 'tracked.txt'), 'third\n'); git(repo, 'add', '.'); git(repo, 'commit', '-q', '-m', 'third subject\n\nbody is never listed');
  // A configured signature check or key program must never start.
  git(repo, 'config', 'log.showSignature', 'true'); git(repo, 'config', 'gpg.program', filter.command('gpg'));
  const before = await snapshot(path.join(repo, '.git'));
  assert.equal(Object.hasOwn(await readProjectChanges(repo), 'commits'), false, 'the changes view is not given commits it did not ask for');
  const commands = [];
  const result = await readProjectChanges(repo, { commits: 2, spawnProcess: (file, args, options) => { commands.push(args); return spawn(file, args, options); } });
  assert.equal(result.available, true, result.errorCode);
  assert.deepEqual(result.commits.map(item => item.subject), ['third subject', '第二次提交：含中文 & "引号"']);
  assert.ok(result.commits.every(item => /^[0-9a-f]{7,40}$/.test(item.hash) && Number.isSafeInteger(item.time) && item.time > 0));
  const log = commands.find(args => args.includes('log'));
  assert.ok(log.includes('--no-show-signature')); assert.equal(log.some(arg => /^(?:-p|--patch|--stat)/.test(arg)), false);
  assert.equal(await fs.stat(filter.sentinel).then(() => true, () => false), false, 'no configured command may run');
  assert.deepEqual(await snapshot(path.join(repo, '.git')), before);
});

test('a repository without a commit lists no commits and still reports its files', async t => {
  const root = await temporary(t), repo = path.join(root, 'empty'); await fs.mkdir(repo); git(repo, 'init', '-q', '-b', 'main');
  await fs.writeFile(path.join(repo, 'new.txt'), 'x\n');
  const result = await readProjectChanges(repo, { commits: 5 });
  assert.equal(result.available, true, result.errorCode); assert.deepEqual(result.commits, []);
  assert.ok(result.files.some(item => item.path === 'new.txt'));
});

test('failed, malformed or truncated filter enumeration fails closed before reading working-tree content', async t => {
  const root = await temporary(t), repo = await makeRepository(root);
  for (const [output, exitCode] of [['', 3], ['filter.test.clean', 0], ['core.fsmonitor\0', 0],
    ['filter.quoted"name.clean\0', 0], ['filter.line\nbreak.clean\0', 0], ['filter.' + 'a'.repeat(20000) + '.clean\0', 0]]) {
    const commands = [];
    const result = await readProjectChanges(repo, { spawnProcess: (file, args, options) => {
      commands.push(args);
      if (args.includes('config')) return spawn(process.execPath, ['-e', 'process.stdout.write(' + JSON.stringify(output) + ');process.exit(' + exitCode + ')'], options);
      return spawn(file, args, options);
    } });
    assert.equal(result.available, false); assert.equal(result.errorCode, 'GIT_FILTER_CONFIG_INVALID');
    assert.equal(commands.some(args => args.includes('status') || args.includes('diff')), false);
  }
});
