'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { sameRegisteredWorktreeFamily } = require('../bridge/codex-workspace.cjs');

async function fixture(t) {
  const temp = await fs.realpath(os.tmpdir());
  const base = await fs.mkdtemp(path.join(temp, 'aimix-codex-git-'));
  t.after(async () => {
    const real = await fs.realpath(base);
    assert.equal(path.dirname(real), temp);
    assert.ok(path.basename(real).startsWith('aimix-codex-git-'));
    await fs.rm(real, { recursive: true, force: true });
  });
  async function main(name) {
    const root = path.join(base, name), common = path.join(root, '.git');
    await fs.mkdir(path.join(common, 'objects'), { recursive: true });
    await fs.mkdir(path.join(common, 'refs', 'heads'), { recursive: true });
    await fs.writeFile(path.join(common, 'HEAD'), 'ref: refs/heads/main\n');
    return root;
  }
  async function link(root, name, relative) {
    const work = path.join(base, name), admin = path.join(root, '.git', 'worktrees', name), marker = path.join(work, '.git');
    await fs.mkdir(work); await fs.mkdir(admin, { recursive: true });
    await fs.writeFile(marker, 'gitdir: ' + (relative ? path.relative(work, admin) : admin) + '\n');
    await fs.writeFile(path.join(admin, 'commondir'), '../..\n');
    await fs.writeFile(path.join(admin, 'gitdir'), (relative ? path.relative(admin, marker) : marker) + '\n');
    await fs.writeFile(path.join(admin, 'HEAD'), 'a'.repeat(40) + '\n');
    return { work, marker, admin };
  }
  const origin = await main('main'), linked = await link(origin, 'linked one', false);
  return { base, main, link, origin, ...linked };
}

test('only distinct reciprocally registered main/linked or sibling worktrees share a Git family', async t => {
  const { base, main, link, origin, work, marker } = await fixture(t);
  const second = await link(origin, '相对路径', true), other = await main('other'), foreign = await link(other, 'other-linked', false);
  for (const [left, right] of [[origin, work], [work, origin], [work, second.work], [second.work, origin]]) {
    assert.equal(await sameRegisteredWorktreeFamily(left, right), true);
  }
  const copied = path.join(base, 'copied');
  await fs.mkdir(copied); await fs.copyFile(marker, path.join(copied, '.git'));
  for (const [left, right] of [[origin, origin], [work, work], [origin, other], [work, foreign.work], [work, copied],
    [origin, path.join(base, 'missing')], [origin, path.join(origin, '.git')], [origin, '\\\\server\\share']]) {
    assert.equal(await sameRegisteredWorktreeFamily(left, right), false);
  }
});

test('missing, forged, redirected, multiline and oversized Git registrations fail closed', async t => {
  const { main, origin, work, marker, admin } = await fixture(t);
  const other = await main('other'), originalLink = await fs.readFile(marker);
  for (const [file, content] of [
    [path.join(admin, 'gitdir'), path.join(other, '.git')], [path.join(admin, 'commondir'), path.join(other, '.git')],
    [path.join(admin, 'HEAD'), 'ref: refs/../secret\n'], [path.join(origin, '.git', 'HEAD'), 'broken\n'],
    [marker, 'gitdir: ' + admin + '\nignored'], [marker, 'gitdir: ' + admin + '\0'], [marker, 'gitdir: ' + 'x'.repeat(8500)],
    [marker, 'gitdir: //host/share/worktrees/x'], [marker, 'gitdir: ' + admin + path.sep + 'tmp' + path.sep + '..'],
  ]) {
    const original = await fs.readFile(file); await fs.writeFile(file, content);
    assert.equal(await sameRegisteredWorktreeFamily(origin, work), false, file);
    await fs.writeFile(file, original);
  }
  await fs.unlink(path.join(admin, 'gitdir'));
  assert.equal(await sameRegisteredWorktreeFamily(origin, work), false);
  await fs.writeFile(path.join(admin, 'gitdir'), marker);
  await fs.rename(path.join(origin, '.git', 'objects'), path.join(origin, '.git', 'ordinary'));
  assert.equal(await sameRegisteredWorktreeFamily(origin, work), false);
  assert.deepEqual(await fs.readFile(marker), originalLink);
});

test('directory aliases, hard-linked metadata and pruned worktrees cannot attest a move', async t => {
  const { base, origin, work, admin, marker } = await fixture(t);
  const alias = path.join(base, 'alias'), dirs = process.platform === 'win32' ? 'junction' : 'dir';
  await fs.symlink(work, alias, dirs);
  assert.equal(await sameRegisteredWorktreeFamily(origin, alias), false);
  const original = path.join(base, 'original-registration');
  await fs.rename(admin, original);
  await fs.symlink(original, admin, dirs);
  assert.equal(await sameRegisteredWorktreeFamily(origin, work), false);
  await fs.unlink(admin); await fs.rename(original, admin);
  const hardlink = path.join(base, 'another-marker');
  await fs.link(marker, hardlink);
  assert.equal(await sameRegisteredWorktreeFamily(origin, work), false);
  await fs.unlink(hardlink);
  assert.equal(await sameRegisteredWorktreeFamily(origin, work), true);
  await fs.rename(admin, original);
  assert.equal(await sameRegisteredWorktreeFamily(origin, work), false);
});
