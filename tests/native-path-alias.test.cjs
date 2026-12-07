'use strict';

// console_bridge.py refuses account, keybinding and project paths reached
// through a link or junction. A profile folder Windows moved to another drive
// (the profile root itself is a junction) must not make every path under it
// look like an alias; a link anywhere below the profile folder still must.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const python = process.env.AIMIX_TEST_PYTHON || require('node:path').join(require('node:os').homedir(), 'miniconda3', 'python.exe');
const workspace = path.resolve(__dirname, '..'), temporaryRoot = path.join(__dirname, '.tmp');
const helper = path.join(workspace, 'bridge', 'native', 'console_bridge.py');

function check(home, paths) {
  const script = String.raw`import importlib.util,json,sys
spec=importlib.util.spec_from_file_location('bridge',sys.argv[1]); b=importlib.util.module_from_spec(spec); spec.loader.exec_module(b)
print(json.dumps([b.without_alias(p) for p in json.loads(sys.argv[2])]))`;
  const result = spawnSync(python, ['-I', '-B', '-W', 'ignore', '-c', script, helper, JSON.stringify(paths)],
    { encoding: 'utf8', windowsHide: true, timeout: 10000, env: { ...process.env, USERPROFILE: home } });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

test('a redirected profile folder is tolerated while any alias below or outside it is refused', { skip: process.platform !== 'win32' }, async t => {
  await fs.mkdir(temporaryRoot, { recursive: true });
  const root = await fs.realpath(await fs.mkdtemp(path.join(temporaryRoot, 'path-alias-')));
  const realHome = path.join(root, 'real-home'), redirected = path.join(root, 'home'), plain = path.join(root, 'plain-home'), elsewhere = path.join(root, 'elsewhere');
  const links = [[realHome, redirected], [elsewhere, path.join(realHome, 'config-alias')], [elsewhere, path.join(plain, 'alias')], [elsewhere, path.join(root, 'outside-alias')]];
  t.after(async () => {
    // Remove the junctions themselves first, never what they point to.
    for (const [, link] of links) await fs.unlink(link).catch(() => fs.rmdir(link).catch(() => {}));
    const relative = path.relative(await fs.realpath(temporaryRoot), root);
    assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative) && path.basename(root).startsWith('path-alias-'));
    await fs.rm(root, { recursive: true, force: true });
  });
  for (const directory of [path.join(realHome, 'config', 'sessions'), path.join(plain, 'config'), elsewhere]) await fs.mkdir(directory, { recursive: true });
  for (const [target, link] of links) await fs.symlink(target, link, 'junction');

  assert.deepEqual(check(redirected, [
    redirected,
    path.join(redirected, 'config'),
    path.join(redirected, 'config', 'sessions', '42.json'),
    path.join(redirected, '.claude', 'keybindings.json'),
    path.join(redirected, 'config-alias'),
    path.join(redirected, 'config-alias', 'keybindings.json'),
    path.join(root, 'outside-alias'),
    path.join(realHome, 'config'),
    'config',
  ]), [true, true, true, true, false, false, false, true, false]);

  assert.deepEqual(check(plain, [
    path.join(plain, 'config'),
    path.join(plain, 'alias'),
    path.join(plain, 'alias', 'keybindings.json'),
    path.join(root, 'outside-alias'),
  ]), [true, false, false, false]);
});
