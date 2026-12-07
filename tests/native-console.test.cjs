'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const workspace = path.resolve(__dirname, '..');
const temporaryRoot = path.join(__dirname, '.tmp');
const python = (process.env.AIMIX_TEST_PYTHON || require('node:path').join(require('node:os').homedir(), 'miniconda3', 'python.exe'));
const helper = path.join(workspace, 'bridge', 'native', 'console_bridge.py');
const fixtureScript = path.join(workspace, 'bridge', 'native', 'fixture_console.py');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

async function until(read, description, timeout = 5000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = read();
    if (value) return value;
    await delay(20);
  }
  assert.fail(`Timed out: ${description}`);
}

function invoke(request) {
  const result = spawnSync(python, ['-B', helper], {
    input: JSON.stringify(request) + '\n', encoding: 'utf8',
    windowsHide: true, timeout: 5000, cwd: workspace,
  });
  assert.equal(result.error, undefined, result.error?.message);
  assert.equal(result.stderr, '', result.stderr);
  assert.ok(result.stdout.trim(), 'helper must keep its original stdout pipe');
  const response = JSON.parse(result.stdout);
  assert.equal(result.status, response.ok ? 0 : 2);
  return response;
}

async function startFixture({ sessionId, replyDelay } = {}) {
  fs.mkdirSync(temporaryRoot, { recursive: true });
  const directory = fs.mkdtempSync(path.join(temporaryRoot, 'native-console-'));
  const args = ['-B', fixtureScript, '--launch', '--directory', directory];
  if (sessionId) args.push('--session-id', sessionId, '--reply-delay', String(replyDelay ?? 2));
  const result = spawnSync(python, args, {
    encoding: 'utf8', windowsHide: true, timeout: 5000, cwd: workspace,
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
  });
  assert.equal(result.error, undefined, result.error?.message);
  assert.equal(result.status, 0, result.stderr);
  const launched = JSON.parse(result.stdout);
  assert.equal(launched.fixture, true);
  const ready = await until(() => {
    const errorPath = path.join(directory, 'error.json');
    if (fs.existsSync(errorPath)) assert.fail(fs.readFileSync(errorPath, 'utf8'));
    const readyPath = path.join(directory, 'ready.json');
    return fs.existsSync(readyPath) && JSON.parse(fs.readFileSync(readyPath, 'utf8'));
  }, 'newly created fixture readiness');
  assert.equal(ready.fixture, true);
  assert.equal(ready.pid, launched.pid);
  return { directory, ...ready };
}

function binding(fixture) {
  return {
    pid: fixture.pid,
    expectedExe: fixture.expectedExe,
    expectedCreatedAt: fixture.expectedCreatedAt,
    approvedConsolePids: fixture.consolePids,
  };
}

function events(fixture) {
  const text = fs.readFileSync(path.join(fixture.directory, 'events.jsonl'), 'utf8');
  return text.trim() ? text.trim().split('\n').map(line => JSON.parse(line)) : [];
}

async function stopFixture(fixture) {
  fs.writeFileSync(path.join(fixture.directory, 'stop'), 'stop our fixture');
  await until(() => fs.existsSync(path.join(fixture.directory, 'stopped.json')), 'fixture shutdown');
}

function removeFixtureDirectory(fixture) {
  const resolvedRoot = fs.realpathSync(temporaryRoot);
  const resolvedTarget = fs.realpathSync(fixture.directory);
  const relative = path.relative(resolvedRoot, resolvedTarget);
  assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative));
  assert.match(path.basename(resolvedTarget), /^native-console-/);
  fs.rmSync(resolvedTarget, { recursive: true, force: true });
}

test('identify 的 Win32 fake 只允许身份读取与 CloseHandle，不提供任何控制台 API', {
  skip: process.platform !== 'win32' ? 'Windows path validation' : false,
}, () => {
  const script = [
    'import importlib.util, json, sys',
    'spec = importlib.util.spec_from_file_location("bridge_under_test", sys.argv[1])',
    'bridge = importlib.util.module_from_spec(spec)',
    'spec.loader.exec_module(bridge)',
    'calls = []',
    'class Api:',
    '    def CloseHandle(self, handle): calls.append(["close", handle])',
    'class FakeWin32:',
    '    api = Api()',
    '    def open_process(self, pid):',
    '        calls.append(["open", pid])',
    '        return 77',
    '    def identity(self, handle):',
    '        calls.append(["identity", handle])',
    '        return {"exe": "C:\\\\fixture\\\\python.exe", "createdAt": "134000000000000000"}',
    'bridge.Win32 = FakeWin32',
    'result = bridge.execute({"operation": "identify", "pid": 1234, "expectedExe": "C:\\\\fixture\\\\python.exe"})',
    'assert result["code"] == "IDENTIFY_OK"',
    'assert calls == [["open", 1234], ["identity", 77], ["close", 77]]',
    'print(json.dumps({"ok": True}))',
  ].join('\n');
  const result = spawnSync(python, ['-B', '-c', script, helper], {
    encoding: 'utf8', windowsHide: true, timeout: 5000, cwd: workspace,
  });
  assert.equal(result.error, undefined, result.error?.message);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { ok: true });
});

test('可选会话 fixture 仅回显到自己的 JSONL，Escape 取消待回复并保持进程', {
  skip: process.platform !== 'win32' ? 'Windows-only fixture test' : false,
}, async () => {
  const fixture = await startFixture({ sessionId: '11111111-2222-4333-8444-555555555555', replyDelay: 0.5 });
  const registry = () => JSON.parse(fs.readFileSync(fixture.registryPath, 'utf8'));
  const transcript = () => fs.readFileSync(fixture.sessionFile, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  try {
    assert.equal(fixture.configDir, path.join(fixture.directory, 'config'));
    assert.equal(registry().status, 'idle');
    assert.equal(invoke({ operation: 'send', ...binding(fixture), text: '假会话😀', submit: true }).ok, true);
    await until(() => registry().status === 'busy', 'fixture busy');
    await until(() => transcript().some(row => row.type === 'assistant'), 'fixture echo');
    assert.equal(transcript()[0].message.content, '假会话😀');
    assert.equal(transcript()[1].message.content[0].text, 'fixture echo: 假会话😀');
    await until(() => registry().status === 'idle', 'fixture idle after echo');
    assert.equal(invoke({ operation: 'send', ...binding(fixture), text: '取消这条假回复', submit: true }).ok, true);
    await until(() => registry().status === 'busy', 'fixture busy before stop');
    assert.equal(invoke({ operation: 'stop', ...binding(fixture) }).code, 'STOP_QUEUED');
    await until(() => registry().status === 'idle' && transcript().length === 4, 'fixture interrupted');
    assert.equal(transcript()[3].message.content[0].text, 'fixture interrupted');
    await delay(600);
    assert.equal(transcript().length, 4, 'cancelled reply must not be emitted later');
    assert.equal(invoke({ operation: 'identify', pid: fixture.pid, expectedExe: fixture.expectedExe }).ok, true);
  } finally {
    await stopFixture(fixture);
    removeFixtureDirectory(fixture);
  }
});

test('mock 验证扫描码、分批时序、只读不写及部分输入后退出', {
  skip: process.platform !== 'win32' ? 'Windows path validation' : false,
}, () => {
  const script = String.raw`
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location('bridge_under_test', sys.argv[1])
bridge = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bridge)
PID = 314159
EXE = r'C:\fixture\python.exe'
CREATED = '134000000000000000'
class Api:
    def __init__(self, owner): self.owner = owner
    def FreeConsole(self): return True
    def AttachConsole(self, pid): return True
    def CloseHandle(self, handle): return True
    def WriteConsoleInputW(self, handle, records, size, written):
        self.owner.writes.append([(r.event.key.char.unicode, r.event.key.virtual_key, r.event.key.scan, bool(r.event.key.down)) for r in records])
        written._obj.value = size
        return True
class Fake:
    def __init__(self):
        self.api = Api(self); self.writes = []; self.scan = 28; self.maps = 0; self.exit_after_text = False
    def open_process(self, pid): return 1
    def identity(self, handle):
        if self.exit_after_text and self.writes: raise bridge.BridgeError('TARGET_EXITED', 'mock target exited')
        return {'exe': EXE, 'createdAt': CREATED}
    def console_pids(self): return [PID]
    def open_console_input(self): return 2
    def map_virtual_key(self, key): self.maps += 1; return self.scan
def queue(fake, text, submit):
    return bridge.queue_input(fake, 1, 2, PID, EXE, CREATED, {PID}, text, submit)
sleeps = []
bridge.time.sleep = sleeps.append
fake = Fake()
text = '中' * 63 + '😀' + '末尾'
result = queue(fake, text, True)
assert result['submitScanCode'] == 28 and result['textBatches'] == 2
assert sleeps == [0.03, 0.15] and len(fake.writes) == 3
def decoded(batch):
    return b''.join(unit.to_bytes(2, 'little') for unit, vk, scan, down in batch if down).decode('utf-16-le')
assert decoded(fake.writes[0]) == text[:64]
assert decoded(fake.writes[1]) == text[64:]
assert fake.writes[2] == [(13, 13, 28, True), (13, 13, 28, False)]
fake = Fake(); fake.scan = 0
try: queue(fake, 'must not be written', True); raise AssertionError('zero scan accepted')
except bridge.BridgeError as error: assert error.code == 'KEY_MAPPING_FAILED'
assert fake.writes == []
fake = Fake(); fake.exit_after_text = True
try: queue(fake, 'already queued', True); raise AssertionError('exited target accepted')
except bridge.BridgeError as error:
    assert error.code == 'WRITE_UNCONFIRMED'
    assert error.details['uncertain'] is True
    assert error.details['inputPartiallyQueued'] is True
    assert error.details['causeCode'] == 'TARGET_EXITED'
assert len(fake.writes) == 1 and all(vk == 0 for unit, vk, scan, down in fake.writes[0])
fake = Fake()
def waiting_guard():
    if fake.writes: raise bridge.BridgeError('EDITOR_SESSION_CHANGED', 'busy became waiting before Return')
try:
    bridge.queue_input(fake, 1, 2, PID, EXE, CREATED, {PID}, 'already typed', True, waiting_guard)
    raise AssertionError('waiting prompt received Return')
except bridge.BridgeError as error:
    assert error.code == 'WRITE_UNCONFIRMED' and error.details['causeCode'] == 'EDITOR_SESSION_CHANGED'
assert len(fake.writes) == 1 and all(vk == 0 for unit, vk, scan, down in fake.writes[0])
fake = Fake()
try:
    bridge.queue_input(fake, 1, 2, PID, EXE, CREATED, {PID}, 'x' * 130, True, waiting_guard)
    raise AssertionError('waiting prompt received second text batch')
except bridge.BridgeError as error: assert error.code == 'WRITE_UNCONFIRMED'
assert len(fake.writes) == 1 and len(fake.writes[0]) == 128
fake = Fake(); bridge.Win32 = lambda: fake
base = {'pid': PID, 'expectedExe': EXE, 'expectedCreatedAt': CREATED}
assert bridge.execute({'operation': 'identify', **base})['ok']
assert bridge.execute({'operation': 'probe', **base})['ok']
assert fake.writes == [] and fake.maps == 0
fake = Fake(); bridge.Win32 = lambda: fake
stopped = bridge.execute({'operation': 'stop', **base})
assert stopped['code'] == 'STOP_QUEUED' and stopped['acknowledged'] is False
assert fake.writes == [[(27, 27, 28, True), (27, 27, 28, False)]]
fake = Fake(); fake.scan = 0; bridge.Win32 = lambda: fake
try: bridge.execute({'operation': 'stop', **base}); raise AssertionError('zero Escape scan accepted')
except bridge.BridgeError as error: assert error.code == 'KEY_MAPPING_FAILED'
assert fake.writes == []
fake = Fake(); bridge.Win32 = lambda: fake
try: bridge.execute({'operation': 'stop', **base, 'expectedCreatedAt': '1'}); raise AssertionError('changed target accepted')
except bridge.BridgeError as error: assert error.code == 'IDENTITY_MISMATCH'
assert fake.writes == []
fake = Fake(); fake.console_pids = lambda: [PID, PID + 1]; bridge.Win32 = lambda: fake
try: bridge.execute({'operation': 'stop', **base}); raise AssertionError('changed console accepted')
except bridge.BridgeError as error: assert error.code == 'CONSOLE_MEMBERS_CHANGED'
assert fake.writes == []
fake = Fake(); bridge.Win32 = lambda: fake
def partial_stop(handle, records, size, written):
    fake.writes.append('one attempt')
    written._obj.value = 1
    return False
fake.api.WriteConsoleInputW = partial_stop
try: bridge.execute({'operation': 'stop', **base}); raise AssertionError('partial Escape accepted')
except bridge.BridgeError as error:
    assert error.code == 'STOP_UNCONFIRMED' and error.details['uncertain'] is True
    assert error.details['inputPartiallyQueued'] is True
assert len(fake.writes) == 1
print(json.dumps({'ok': True}))
`;
  const result = spawnSync(python, ['-I', '-B', '-c', script, helper], {
    encoding: 'utf8', windowsHide: true, timeout: 5000, cwd: workspace,
  });
  assert.equal(result.error, undefined, result.error?.message);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { ok: true });
});

test('screen mock只允许只读API，裁剪范围/坐标/宽字符与Unicode均有界', {
  skip: process.platform !== 'win32' ? 'Windows path validation' : false,
}, () => {
  const script = String.raw`
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location('bridge_under_test', sys.argv[1])
bridge = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bridge)
PID = 314159
EXE = r'C:\fixture\python.exe'
CREATED = '134000000000000000'
reads = []
class ReadOnlyApi:
    def FreeConsole(self): return True
    def AttachConsole(self, pid): assert pid == PID; return True
    def CloseHandle(self, handle): return True
    def GetConsoleScreenBufferInfo(self, handle, pointer):
        info = pointer._obj
        info.size = bridge.Coord(320, 200)
        info.window = bridge.SmallRect(5, 7, 304, 136)
        info.cursor = bridge.Coord(250, 120)
        return True
    def ReadConsoleOutputW(self, handle, cells, size, start, region):
        assert (size.x, size.y) == (240, 100)
        assert (region._obj.left, region._obj.top, region._obj.right, region._obj.bottom) == (5, 7, 244, 106)
        for cell in cells: cell.char.unicode = ord('X')
        return True
    def ReadConsoleOutputCharacterW(self, handle, characters, count, start, read):
        assert count == 240 and start.x == 5 and 7 <= start.y <= 106
        reads.append(start.y)
        for index in range(count): characters[index] = ord('X')
        read._obj.value = count
        return True
    def __getattr__(self, name): raise AssertionError('unexpected non-read API: ' + name)
class Fake:
    api = ReadOnlyApi()
    def open_process(self, pid): assert pid == PID; return 1
    def identity(self, handle): return {'exe': EXE, 'createdAt': CREATED}
    def console_pids(self): return [PID]
    def open_console_output(self): return 2
    def __getattr__(self, name): raise AssertionError('unexpected console mutation: ' + name)
bridge.Win32 = Fake
result = bridge.execute({'operation': 'screen', 'pid': PID, 'expectedExe': EXE, 'expectedCreatedAt': CREATED})
screen = result['screen']
assert result['code'] == 'SCREEN_CAPTURED'
assert screen['columns'] == 240 and screen['rows'] == 100 and screen['clipped'] is True
assert screen['cursor'] is None and len(screen['text']) == 24099
assert reads == list(range(7, 107))
units = [ord('中'), ord('中'), ord('文'), ord('文'), 32, 0xD83D, 0xDE00, 27, 0, 10]
flags = [0x100, 0x200, 0x100, 0x200, 0, 0x100, 0x200, 0, 0, 0]
assert bridge.screen_row(units, flags) == '中文 😀'
assert bridge.screen_row([0xD83D, ord('x'), 0xDE00], [0, 0, 0]) == '�x�'
print(json.dumps({'ok': True}))
`;
  const result = spawnSync(python, ['-I', '-B', '-c', script, helper], {
    encoding: 'utf8', windowsHide: true, timeout: 5000, cwd: workspace,
  });
  assert.equal(result.error, undefined, result.error?.message);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { ok: true });
});

test('stdout大响应处理部分写入；零进度/断管有界失败且不重做原生操作', {
  skip: process.platform !== 'win32' ? 'Configured fixture Python is Windows-only' : false,
}, () => {
  const script = String.raw`
import importlib.util, io, json, sys, types
spec = importlib.util.spec_from_file_location('bridge_under_test', sys.argv[1])
bridge = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bridge)
payload = b'{"screen":"' + b'X' * 150000 + b'"}\n'
received = bytearray()
calls = []
def small(fd, chunk):
    assert fd == 77
    count = min(137, len(chunk))
    received.extend(chunk[:count]); calls.append(count)
    return count
assert bridge.write_all(77, payload, small) == len(payload)
assert bytes(received) == payload and len(calls) == (len(payload) + 136) // 137
for bad in [0, -1, None, True, len(payload) + 1]:
    attempts = []
    def stalled(fd, chunk): attempts.append(1); return bad
    try: bridge.write_all(77, payload, stalled); raise AssertionError('bad write accepted')
    except BrokenPipeError: pass
    assert len(attempts) == 1
attempts = []
def broken(fd, chunk): attempts.append(1); raise BrokenPipeError('synthetic pipe')
try: bridge.write_all(77, payload, broken); raise AssertionError('broken pipe accepted')
except BrokenPipeError: pass
assert len(attempts) == 1
try: bridge.write_all(77, b'X' * (bridge.MAX_OUTPUT_BYTES + 1), broken); raise AssertionError('unbounded output accepted')
except OSError: pass
assert len(attempts) == 1
saved = (sys.stdin, sys.stdout, bridge.os.dup, bridge.os.close, bridge.os.write)
operations = []; closed = []; writes = []
try:
    sys.stdin = types.SimpleNamespace(buffer=io.BytesIO(b'{"operation":"send"}\n'))
    sys.stdout = types.SimpleNamespace(fileno=lambda: 7)
    bridge.os.dup = lambda fd: 8
    bridge.os.close = closed.append
    def fail_output(fd, data): writes.append(1); raise BrokenPipeError('synthetic')
    bridge.os.write = fail_output
    def operation(request):
        operations.append(request['operation'])
        return {'ok': True, 'code': 'INPUT_QUEUED', 'acknowledged': False}
    bridge.execute = operation
    assert bridge.main() == 3
finally:
    sys.stdin, sys.stdout, bridge.os.dup, bridge.os.close, bridge.os.write = saved
assert operations == ['send'] and writes == [1] and closed == [8]
print(json.dumps({'ok': True}))
`;
  const result = spawnSync(python, ['-I', '-B', '-c', script, helper], {
    encoding: 'utf8', windowsHide: true, timeout: 5000, cwd: workspace,
  });
  assert.equal(result.error, undefined, result.error?.message);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { ok: true });
});

test('Windows 原进程输入仅在本测试新建的隐藏假控制台上验证', {
  skip: process.platform !== 'win32' ? 'Windows-only fixture test' : false,
}, async t => {
  const first = await startFixture();
  let second;
  try {
    second = await startFixture();

    await t.test('identify 只读取新建 fixture 的身份，不要求创建时间且不写入输入', () => {
      const request = { operation: 'identify', pid: first.pid, expectedExe: first.expectedExe };
      const result = invoke(request);
      assert.equal(result.ok, true);
      assert.equal(result.code, 'IDENTIFY_OK');
      assert.equal(result.pid, first.pid);
      assert.equal(result.exe, first.expectedExe);
      assert.equal(result.createdAt, first.expectedCreatedAt);
      assert.deepEqual(result.identity, { exe: first.expectedExe, createdAt: first.expectedCreatedAt });
      assert.equal(Object.hasOwn(result, 'consolePids'), false);
      assert.equal(invoke({ ...request, expectedCreatedAt: first.expectedCreatedAt }).ok, true);
      assert.deepEqual(events(first), []);
    });

    await t.test('identify 拒绝错误路径、无效 PID 和不匹配的可选创建时间', () => {
      const request = { operation: 'identify', pid: first.pid, expectedExe: first.expectedExe };
      assert.equal(invoke({ ...request, expectedExe: path.join(first.directory, 'wrong.exe') }).code, 'IDENTITY_MISMATCH');
      assert.equal(invoke({ ...request, pid: 0 }).code, 'INVALID_PID');
      assert.equal(invoke({ ...request, expectedCreatedAt: (BigInt(first.expectedCreatedAt) + 1n).toString() }).code, 'IDENTITY_MISMATCH');
      assert.equal(invoke({ ...request, expectedCreatedAt: null }).code, 'INVALID_BINDING');
      assert.equal(invoke({ ...request, operation: 'probe' }).code, 'INVALID_BINDING');
      assert.equal(invoke({ ...request, operation: 'send', text: '拒绝' }).code, 'INVALID_BINDING');
      assert.deepEqual(events(first), []);
      assert.deepEqual(events(second), []);
    });

    await t.test('probe 核对原 PID/路径/创建时间，不写入输入', () => {
      const result = invoke({ operation: 'probe', ...binding(first) });
      assert.equal(result.ok, true);
      assert.equal(result.code, 'PROBE_OK');
      assert.equal(result.pid, first.pid);
      assert.deepEqual(result.consolePids, first.consolePids);
      assert.deepEqual(events(first), []);
    });

    await t.test('screen只读当前可见中文emoji文字，不增加任何输入事件', () => {
      const before = fs.readFileSync(path.join(first.directory, 'events.jsonl'), 'utf8');
      const result = invoke({ operation: 'screen', ...binding(first) });
      assert.equal(result.ok, true);
      assert.equal(result.code, 'SCREEN_CAPTURED');
      assert.equal(result.pid, first.pid);
      const screen = result.screen;
      assert.ok(screen.text.includes('Fixture console snapshot 中文 😀') || screen.text.includes('Fixture console snapshot 中文 �'),
        'CJK must survive; preserve the classic console API replacement if emoji is unavailable');
      assert.equal(screen.text.includes('中中'), false);
      assert.equal(screen.text.includes('文文'), false);
      assert.ok(Number.isInteger(screen.columns) && screen.columns >= 1 && screen.columns <= 240);
      assert.ok(Number.isInteger(screen.rows) && screen.rows >= 1 && screen.rows <= 100);
      assert.equal(typeof screen.clipped, 'boolean');
      assert.ok(screen.text.length <= 24099);
      assert.equal(screen.text.split('\n').length, screen.rows);
      assert.doesNotMatch(screen.text, /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/);
      for (const char of screen.text) {
        assert.ok(!(char.length === 1 && char.charCodeAt(0) >= 0xd800 && char.charCodeAt(0) <= 0xdfff), 'no isolated surrogate');
      }
      if (screen.cursor !== null) {
        assert.ok(Number.isInteger(screen.cursor.x) && screen.cursor.x >= 0 && screen.cursor.x < screen.columns);
        assert.ok(Number.isInteger(screen.cursor.y) && screen.cursor.y >= 0 && screen.cursor.y < screen.rows);
      }
      const repeat = invoke({ operation: 'screen', ...binding(first) });
      assert.equal(repeat.screen.text, screen.text);
      assert.deepEqual(repeat.screen.cursor, screen.cursor);
      assert.equal(fs.readFileSync(path.join(first.directory, 'events.jsonl'), 'utf8'), before);
      assert.equal(invoke({ operation: 'screen', ...binding(first), text: 'never written' }).code, 'INVALID_SCREEN_REQUEST');
      assert.equal(invoke({ operation: 'screen', ...binding(first), expectedExe: path.join(first.directory, 'wrong.exe') }).code, 'IDENTITY_MISMATCH');
      assert.equal(invoke({ operation: 'screen', ...binding(first), pid: second.pid, approvedConsolePids: second.consolePids }).code, 'IDENTITY_MISMATCH');
      assert.equal(invoke({ operation: 'screen', ...binding(first), approvedConsolePids: [first.pid, second.pid] }).code, 'CONSOLE_MEMBERS_CHANGED');
      assert.equal(fs.readFileSync(path.join(first.directory, 'events.jsonl'), 'utf8'), before);
      assert.deepEqual(events(second), []);
    });

    await t.test('错误 PID 身份、路径及创建时间均拒绝', () => {
      const requests = [
        { ...binding(first), pid: second.pid, approvedConsolePids: second.consolePids },
        { ...binding(first), expectedExe: path.join(first.directory, 'wrong.exe') },
        { ...binding(first), expectedCreatedAt: (BigInt(first.expectedCreatedAt) + 1n).toString() },
      ];
      for (const request of requests) {
        const result = invoke({ operation: 'send', ...request, text: '不得写入', submit: true });
        assert.equal(result.ok, false);
        assert.equal(result.code, 'IDENTITY_MISMATCH');
      }
      assert.equal(invoke({ operation: 'probe', ...binding(first), pid: 0 }).code, 'INVALID_PID');
      assert.deepEqual(events(first), []);
      assert.deepEqual(events(second), []);
    });

    await t.test('控制台成员不匹配拒绝，不回退到其它控制台', () => {
      const result = invoke({ operation: 'send', ...binding(first), approvedConsolePids: [first.pid, second.pid], text: '拒绝', submit: true });
      assert.equal(result.code, 'CONSOLE_MEMBERS_CHANGED');
      assert.equal(result.ok, false);
      assert.deepEqual(events(first), []);
    });

    await t.test('控制字符、长度和动作白名单在写入前拒绝', () => {
      for (const text of ['a\0b', '\x1b[A', 'a\tb', '\x03', '\x7f', '\u0085', '\ud800']) {
        assert.equal(invoke({ operation: 'send', ...binding(first), text }).code, 'CONTROL_CHARACTER_REJECTED');
      }
      assert.equal(invoke({ operation: 'send', ...binding(first), text: '中'.repeat(4001) }).code, 'INPUT_TOO_LONG');
      assert.equal(invoke({ operation: 'restart', ...binding(first) }).code, 'INVALID_OPERATION');
      assert.deepEqual(events(first), []);
    });

    await t.test('中文、补充平面字符、多行与末尾提交通过 UTF-16 正确入队', async () => {
      const text = '中文第一行\r\n第二行😀\n第三行';
      const expected = '中文第一行\n第二行😀\n第三行\r';
      const result = invoke({ operation: 'send', ...binding(first), text, submit: true });
      assert.equal(result.ok, true);
      assert.equal(result.code, 'INPUT_QUEUED');
      assert.equal(result.acknowledged, false);
      assert.equal(result.eventsWritten, expected.length * 2);
      assert.ok(result.submitScanCode > 0);
      const recorded = await until(() => {
        const found = events(first);
        return found.length >= result.eventsWritten && found;
      }, 'fixture input events');
      const pressed = recorded.filter(event => event.down);
      assert.equal(String.fromCharCode(...pressed.map(event => event.unit)), expected);
      assert.equal(pressed.at(-1).virtualKey, 13);
      assert.equal(pressed.at(-1).scanCode, result.submitScanCode);
      assert.ok(pressed.slice(0, -1).every(event => event.virtualKey === 0));
      assert.deepEqual(events(second), []);
    });

    await t.test('不提交的输入不会附加 Enter', async () => {
      const before = events(first).length;
      const result = invoke({ operation: 'send', ...binding(first), text: '仅输入', submit: false });
      assert.equal(result.ok, true);
      const recorded = await until(() => {
        const found = events(first);
        return found.length >= before + result.eventsWritten && found.slice(before);
      }, 'fixture input without submit');
      assert.equal(String.fromCharCode(...recorded.filter(event => event.down).map(event => event.unit)), '仅输入');
      assert.ok(recorded.every(event => event.virtualKey === 0));
    });

    await t.test('长 Unicode 文本分批保留代理对，独立 Return 不重输文字', async () => {
      const before = events(first).length;
      const text = '中'.repeat(63) + '😀' + '末'.repeat(70);
      const typed = invoke({ operation: 'send', ...binding(first), text, submit: false });
      assert.equal(typed.ok, true);
      assert.equal(typed.textBatches, 3);
      await until(() => events(first).length >= before + typed.eventsWritten, 'batched Unicode input');
      const recorded = events(first).slice(before);
      assert.equal(String.fromCharCode(...recorded.filter(event => event.down).map(event => event.unit)), text);
      const submitted = invoke({ operation: 'send', ...binding(first), text: '', submit: true });
      assert.equal(submitted.ok, true);
      assert.equal(submitted.characters, 0);
      assert.equal(submitted.textBatches, 0);
      assert.equal(submitted.eventsWritten, 2);
      assert.ok(submitted.submitScanCode > 0);
      const total = before + typed.eventsWritten + 2;
      await until(() => events(first).length >= total, 'independent Return');
      const enter = events(first).slice(-2);
      assert.deepEqual(enter.map(event => [event.unit, event.virtualKey, event.scanCode, event.down]), [
        [13, 13, submitted.submitScanCode, true],
        [13, 13, submitted.submitScanCode, false],
      ]);
      assert.equal(events(first).length, total);
    });

    await t.test('stop 只向本测试假控制台写入一个非零扫描码 Escape', async () => {
      const before = events(first).length;
      const stopped = invoke({ operation: 'stop', ...binding(first) });
      assert.equal(stopped.ok, true);
      assert.equal(stopped.code, 'STOP_QUEUED');
      assert.equal(stopped.acknowledged, false);
      assert.equal(stopped.eventsWritten, 2);
      assert.ok(stopped.stopScanCode > 0);
      await until(() => events(first).length >= before + 2, 'single Escape input');
      const recorded = events(first).slice(before);
      assert.deepEqual(recorded.map(event => [event.unit, event.virtualKey, event.scanCode, event.down]), [
        [27, 27, stopped.stopScanCode, true],
        [27, 27, stopped.stopScanCode, false],
      ]);
      assert.equal(invoke({ operation: 'probe', ...binding(first) }).ok, true, 'Escape must not kill the fixture');
      for (const override of [{ text: '' }, { submit: true }]) {
        assert.equal(invoke({ operation: 'stop', ...binding(first), ...override }).code, 'INVALID_STOP_REQUEST');
      }
      assert.equal(invoke({ operation: 'stop', ...binding(first), expectedCreatedAt: '1' }).code, 'IDENTITY_MISMATCH');
      assert.equal(invoke({ operation: 'stop', ...binding(first), approvedConsolePids: [first.pid, second.pid] }).code, 'CONSOLE_MEMBERS_CHANGED');
      assert.equal(events(first).length, before + 2);
      assert.deepEqual(events(second), []);
    });

    await t.test('目标退出后拒绝，不创建替代进程或恢复会话', async () => {
      await stopFixture(second);
      await until(() => {
        const result = invoke({ operation: 'send', ...binding(second), text: '不可恢复', submit: true });
        assert.equal(result.ok, false);
        return ['TARGET_EXITED', 'TARGET_UNAVAILABLE'].includes(result.code);
      }, 'fixture exit observed');
      const stopped = invoke({ operation: 'stop', ...binding(second) });
      assert.equal(stopped.ok, false);
      assert.ok(['TARGET_EXITED', 'TARGET_UNAVAILABLE'].includes(stopped.code));
      const screen = invoke({ operation: 'screen', ...binding(second) });
      assert.equal(screen.ok, false);
      assert.ok(['TARGET_EXITED', 'TARGET_UNAVAILABLE'].includes(screen.code));
    });
  } finally {
    for (const fixture of [first, second].filter(Boolean)) {
      await stopFixture(fixture);
      removeFixtureDirectory(fixture);
    }
  }
});
