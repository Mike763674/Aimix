'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

// A helper reading an AI's state file must not block that AI from moving or
// deleting it. Python's built-in open() does not share delete on Windows.
test('native helpers read shared files without blocking the owner from moving or deleting them', { skip: process.platform !== 'win32' }, t => {
  const base = path.join(__dirname, '.tmp'); fs.mkdirSync(base, { recursive: true });
  const directory = fs.mkdtempSync(path.join(base, 'shared-read-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const script = `
import importlib.util, json, os, sys
spec = importlib.util.spec_from_file_location('w', sys.argv[1]); w = importlib.util.module_from_spec(spec); spec.loader.exec_module(w)
target, moved = sys.argv[2], sys.argv[3]
with w.open_shared_read(target, 'r', encoding='utf-8') as stream:
    first = stream.read()
    os.rename(target, moved)
    os.rename(moved, target)
blocked = False
with open(target, 'rb'):
    try: os.rename(target, moved)
    except PermissionError: blocked = True
try:
    w.open_shared_read(os.path.join(os.path.dirname(target), 'missing.json'))
    missing = False
except FileNotFoundError: missing = True
print(json.dumps({'first': first, 'builtinBlocked': blocked, 'missing': missing}))
`;
  const target = path.join(directory, 'state.json'), moved = path.join(directory, 'moved.json');
  fs.writeFileSync(target, '{"v":1}');
  const run = spawnSync(process.env.AIMIX_TEST_PYTHON || 'python', ['-I', '-B', '-c', script, path.resolve(__dirname, '../bridge/native/win32_common.py'), target, moved],
    { windowsHide: true, shell: false, encoding: 'utf8', timeout: 20000 });
  assert.equal(run.status, 0, run.stderr);
  // The owner may move or remove its file while the helper reads it; the
  // built-in open() would refuse that with a sharing violation.
  assert.deepEqual(JSON.parse(run.stdout), { first: '{"v":1}', builtinBlocked: true, missing: true });
  for (const file of ['codex_create_ui.py', 'claude_usage.py']) {
    assert.match(fs.readFileSync(path.resolve(__dirname, '../bridge/native', file), 'utf8'), /win32\.open_shared_read\(/, file);
  }
});
