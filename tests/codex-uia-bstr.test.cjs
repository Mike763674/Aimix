'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

// IUIAutomationValuePattern::SetValue takes a BSTR: its length prefix sits in
// front of the characters. A plain wide string has no such prefix.
test('UIA SetValue receives a real BSTR whose length covers the exact UTF-16 text', { skip: process.platform !== 'win32' }, () => {
  const script = String.raw`import ctypes, importlib.util, sys
spec = importlib.util.spec_from_file_location('ui', sys.argv[1]); ui = importlib.util.module_from_spec(spec); spec.loader.exec_module(ui)
com = ui.Com.__new__(ui.Com)
com.auto = ctypes.WinDLL('oleaut32', use_last_error=True)
com.auto.SysFreeString.argtypes = [ui.PTR]
com.auto.SysAllocStringLen.argtypes = [ctypes.c_wchar_p, ui.UINT]; com.auto.SysAllocStringLen.restype = ui.PTR
com.auto.SysStringLen.argtypes = [ui.PTR]; com.auto.SysStringLen.restype = ui.UINT
seen = []
def call(pattern, index, types=(), args=()):
    pointer = args[0]
    seen.append((pattern, index, com.auto.SysStringLen(pointer), ctypes.wstring_at(pointer.value, com.auto.SysStringLen(pointer))))
com.call = call
text = '继续 😀 line\nnext'
com.set_value('pattern', text)
assert seen == [('pattern', 3, len(text.encode('utf-16-le')) // 2, text)], seen
print('{"passed": true}')
`;
  for (const file of ['codex_create_ui.py']) {
    const run = spawnSync(process.env.AIMIX_TEST_PYTHON || 'python', ['-I', '-B', '-c', script, path.resolve(__dirname, '../bridge/native', file)],
      { windowsHide: true, shell: false, encoding: 'utf8', timeout: 20000 });
    assert.equal(run.status, 0, run.stderr); assert.equal(JSON.parse(run.stdout).passed, true);
  }
  const answer = require('node:fs').readFileSync(path.resolve(__dirname, '../bridge/native/codex_answer_ui.py'), 'utf8');
  assert.match(answer, /self\.com\.set_value\(/); assert.doesNotMatch(answer, /c_wchar_p,\), \(answer,\)/);
});
