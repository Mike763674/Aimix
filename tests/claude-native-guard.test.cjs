'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const workspace = path.resolve(__dirname, '..');
const python = (process.env.AIMIX_TEST_PYTHON || require('node:path').join(require('node:os').homedir(), 'miniconda3', 'python.exe'));
const helper = path.join(workspace, 'bridge/native/console_bridge.py');
const fixtureScript = path.join(workspace, 'bridge/native/fixture_console.py');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

test('Claude composer guard rejects drafts, off-screen content, history prompts and unknown focus before input', { skip: process.platform !== 'win32' }, () => {
  const script = String.raw`
import importlib.util, sys
spec = importlib.util.spec_from_file_location('guard', sys.argv[1])
bridge = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bridge)
def screen(text='>\u00a0', x=2, y=2, clipped=False):
    return {'text': 'old history > ignored\n────────────\n' + text + '\n────────────\ntoolbar', 'columns': 500, 'rows': 5, 'cursor': {'x': x, 'y': y}, 'clipped': clipped}
assert bridge.assert_empty_claude_input(screen()) is True
assert bridge.assert_empty_claude_input(screen('❯ ')) is True
cases = [(screen('> 保留电脑草稿'), 'INPUT_NOT_EMPTY'),
         (screen('> ' + ' ' * 250 + 'draft'), 'INPUT_NOT_EMPTY'),
         (screen('> \n第二行草稿'), 'INPUT_NOT_EMPTY'),
         (screen('> suggested prompt'), 'INPUT_NOT_EMPTY'),
         (screen(clipped=True), 'INPUT_READINESS_UNKNOWN'),
         (screen(x=8), 'INPUT_READINESS_UNKNOWN'),
         (screen(y=4), 'INPUT_READINESS_UNKNOWN'),
         (screen('PS> '), 'INPUT_READINESS_UNKNOWN'),
         ({'text': '> ', 'cursor': {'x': 2, 'y': 0}}, 'INPUT_READINESS_UNKNOWN')]
for value, code in cases:
    try: bridge.assert_empty_claude_input(value)
    except bridge.BridgeError as error: assert error.code == code, (error.code, code)
    else: raise AssertionError('unsafe composer was accepted')
calls = []
EXE = 'C:\\fixture\\python.exe'
class Api:
    def FreeConsole(self): pass
    def AttachConsole(self, pid): return True
    def CloseHandle(self, handle): pass
class Win:
    api = Api()
    def open_process(self, pid): return 1
    def identity(self, handle): return {'exe': EXE, 'createdAt': '134000000000000000'}
    def console_pids(self): return [1234]
    def open_console_output(self): return 2
    def open_console_input(self): return 3
bridge.Win32 = Win
bridge.queue_input = lambda *args: calls.append('write') or {}
request = {'pid': 1234, 'expectedExe': EXE, 'expectedCreatedAt': '134000000000000000', 'requireEmptyInput': True}
bridge.capture_screen = lambda *args: screen('> original draft')
for operation in ('probe', 'send'):
    value = dict(request, operation=operation)
    if operation == 'send': value.update(text='new mobile text', submit=True)
    try: bridge.execute(value)
    except bridge.BridgeError as error: assert error.code == 'INPUT_NOT_EMPTY'
    else: raise AssertionError('draft was overwritten')
assert calls == []
bridge.capture_screen = lambda *args: screen()
assert bridge.execute(dict(request, operation='probe'))['emptyInputVerified'] is True
assert calls == []
assert bridge.execute(dict(request, operation='send', text='new mobile text', submit=True))['code'] == 'INPUT_QUEUED'
assert calls == ['write']
print('composer guard verified')
`;
  const result = spawnSync(python, ['-I', '-B', '-c', script, helper], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
  assert.equal(result.error, undefined);
  assert.equal(result.status, 0, result.stderr);
});

test('real hidden Win32 fixture passes guarded probe/send with no probe keystrokes', { skip: process.platform !== 'win32' }, async () => {
  const root = path.join(workspace, 'tests/.tmp');
  fs.mkdirSync(root, { recursive: true });
  const directory = fs.mkdtempSync(path.join(root, 'claude-guard-'));
  const launch = spawnSync(python, ['-B', fixtureScript, '--launch', '--directory', directory, '--claude-prompt'], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
  assert.equal(launch.status, 0, launch.stderr);
  const waitFor = async file => {
    const end = Date.now() + 5000;
    while (!fs.existsSync(path.join(directory, file)) && Date.now() < end) await delay(25);
    assert.ok(fs.existsSync(path.join(directory, file)), file);
  };
  try {
    await waitFor('ready.json');
    const fixture = JSON.parse(fs.readFileSync(path.join(directory, 'ready.json')));
    const observed = spawnSync(python, ['-I', '-B', helper], { input: JSON.stringify({ operation: 'members', pid: fixture.pid,
      expectedExe: fixture.expectedExe, expectedCreatedAt: fixture.expectedCreatedAt }) + '\n', encoding: 'utf8', windowsHide: true, timeout: 5000 });
    assert.equal(observed.status, 0, observed.stdout + observed.stderr);
    const members = JSON.parse(observed.stdout);
    assert.equal(members.code, 'MEMBERS_OBSERVED'); assert.equal(members.acknowledged, false);
    assert.deepEqual(members.consolePids, [...fixture.consolePids].sort((a, b) => a - b));
    assert.equal(fs.readFileSync(path.join(directory, 'events.jsonl'), 'utf8'), '');
    const invoke = request => {
      const result = spawnSync(python, ['-I', '-B', helper], { input: JSON.stringify({ pid: fixture.pid, expectedExe: fixture.expectedExe,
        expectedCreatedAt: fixture.expectedCreatedAt, approvedConsolePids: fixture.consolePids, requireEmptyInput: true, ...request }) + '\n', encoding: 'utf8', windowsHide: true, timeout: 5000 });
      assert.equal(result.status, 0, result.stdout + result.stderr);
      return JSON.parse(result.stdout);
    };
    assert.equal(invoke({ operation: 'probe' }).emptyInputVerified, true);
    assert.equal(fs.readFileSync(path.join(directory, 'events.jsonl'), 'utf8'), '');
    assert.equal(invoke({ operation: 'send', text: 'guarded 中文 😀', submit: true }).code, 'INPUT_QUEUED');
    await delay(150);
    const events = fs.readFileSync(path.join(directory, 'events.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
    assert.equal(events.length, 'guarded 中文 😀'.length * 2 + 2);
  } finally {
    fs.writeFileSync(path.join(directory, 'stop'), 'stop owned fixture');
    await waitFor('stopped.json');
    const real = fs.realpathSync(directory);
    const relative = path.relative(fs.realpathSync(root), real);
    assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative));
    fs.rmSync(real, { recursive: true });
  }
});
