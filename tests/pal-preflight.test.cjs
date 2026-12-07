'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { win32: path } = require('node:path');
const { validatePalDraft, validatePalSelection, assertProcessSnapshot, PalPreflightError } = require('../bridge/pal-preflight.cjs');

// All Windows paths below are synthetic strings. Filesystem access is mocked;
// these tests never inspect any real AI account, process, directory or network.
const SESSION = 'a1234567-89ab-4cde-8fab-0123456789ab';
const OTHER_SESSION = 'b1234567-89ab-4cde-8fab-0123456789ab';
const SELECTION = Object.freeze({
  executable: 'D:\\AImixSynthetic\\Pal\\bin\\claude.exe',
  configDir: 'D:\\AImixSynthetic\\Pal\\config',
  sessionFile: `D:\\AImixSynthetic\\Pal\\config\\projects\\project-one\\${SESSION}.jsonl`,
  sessionId: SESSION,
  pid: 2468,
  createdAt: '133700000012345678'
});
const key = value => path.normalize(value).toLowerCase().replace(/\\+$/, '');
const fileStat = () => ({ isFile: () => true, isDirectory: () => false, size: 123 });
const directoryStat = () => ({ isFile: () => false, isDirectory: () => true, size: 0 });

function mockFs(selection = SELECTION, { aliases = {}, kinds = {}, missingResolve = [], missingStat = [], protectedRoots = [] } = {}) {
  const calls = [];
  const paths = new Map();
  const metadata = new Map();
  const aliasMap = new Map(Object.entries(aliases).map(([from, to]) => [key(from), to]));
  for (const field of ['executable', 'configDir', 'sessionFile']) {
    const selected = selection[field];
    const resolved = aliasMap.get(key(selected)) ?? path.normalize(selected);
    paths.set(key(selected), resolved);
    metadata.set(key(resolved), field === 'configDir' ? directoryStat() : fileStat());
  }
  for (const [name, kind] of Object.entries(kinds)) metadata.set(key(name), kind === 'directory' ? directoryStat() : fileStat());
  const missingReal = new Set(missingResolve.map(key));
  const missingStats = new Set(missingStat.map(key));
  const options = {
    pathFlavor: 'win32', protectedRoots,
    async resolvePath(value) {
      calls.push({ operation: 'realpath', path: value });
      if (missingReal.has(key(value)) || !paths.has(key(value))) throw Object.assign(new Error('synthetic missing path'), { code: 'ENOENT' });
      return paths.get(key(value));
    },
    async stat(value) {
      calls.push({ operation: 'stat', path: value });
      if (missingStats.has(key(value)) || !metadata.has(key(value))) throw Object.assign(new Error('synthetic missing metadata'), { code: 'ENOENT' });
      return metadata.get(key(value));
    },
    async readFile() {
      calls.push({ operation: 'readFile' });
      throw new Error('Transcript or credentials content must never be read.');
    }
  };
  return { calls, options };
}

function draftOf(selection = SELECTION) {
  const { createdAt, ...draft } = selection;
  return draft;
}

function snapshotOf(binding, extra = {}) {
  return { pid: binding.pid, identity: { exe: binding.executable, createdAt: binding.createdAt }, ...extra };
}

test('returns only a frozen canonical read-only Pal binding using metadata', async () => {
  const selection = { ...SELECTION, createdAt: '000' + SELECTION.createdAt, sessionId: SESSION.toUpperCase() };
  const mock = mockFs(selection);
  const before = JSON.stringify(selection);
  const binding = await validatePalSelection(selection, mock.options);
  assert.deepEqual(binding, { profileId: 'pal-cli-lab', phase: 'read-only', pid: SELECTION.pid, createdAt: SELECTION.createdAt,
    executable: SELECTION.executable, configDir: SELECTION.configDir, sessionFile: SELECTION.sessionFile, sessionId: SESSION });
  assert.ok(Object.isFrozen(binding));
  assert.throws(() => { binding.phase = 'enabled'; }, TypeError);
  assert.equal(JSON.stringify(selection), before);
  assert.deepEqual(mock.calls.map(call => call.operation), ['realpath', 'realpath', 'realpath', 'stat', 'stat', 'stat']);
  assert.ok(!Object.hasOwn(binding, 'inputEnabled'));
  assert.ok(!Object.hasOwn(binding, 'writeEnabled'));
});

test('draft validates the same source without inventing a process creation time', async () => {
  const mock = mockFs();
  const binding = await validatePalDraft(draftOf(), { ...mock.options, pathFlavor: path });
  assert.ok(Object.isFrozen(binding));
  assert.equal(binding.profileId, 'pal-cli-lab');
  assert.equal(binding.phase, 'identity-pending');
  assert.equal(binding.pid, SELECTION.pid);
  assert.equal(Object.hasOwn(binding, 'createdAt'), false);
  assert.equal(binding.sessionFile, SELECTION.sessionFile);
});

test('draft refuses createdAt, phases, profile overrides and writable flags before filesystem access', async () => {
  for (const extra of [{ createdAt: '1' }, { phase: 'read-only' }, { writeEnabled: false }, { inputEnabled: false }, { profileId: 'pal-cli-lab' }, { protectedProfileId: 'claude-spare' }]) {
    const mock = mockFs();
    await assert.rejects(validatePalDraft({ ...draftOf(), ...extra }, mock.options), { code: 'UNEXPECTED_SELECTION_FIELD' });
    assert.deepEqual(mock.calls, []);
  }
});

test('final selection requires real createdAt and rejects all profile/phase override fields', async () => {
  const mock = mockFs();
  await assert.rejects(validatePalSelection(draftOf(), mock.options), { code: 'INVALID_SELECTION' });
  for (const extra of [{ profileId: 'claude-spare' }, { phase: 'read-only' }, { writeEnabled: true }, { inputEnabled: true }]) {
    await assert.rejects(validatePalSelection({ ...SELECTION, ...extra }, mock.options), { code: 'UNEXPECTED_SELECTION_FIELD' });
  }
  assert.deepEqual(mock.calls, []);
});

test('known protected path segments are rejected case-insensitively before the first realpath', async () => {
  const protectedBase = 'C:\\Synthetic\\cLaUdEcOdEcLi-IsOlAtEd';
  const selections = [
    { ...SELECTION, executable: protectedBase + '\\bin\\claude.exe' },
    { ...SELECTION, configDir: protectedBase + '\\config', sessionFile: protectedBase + `\\config\\projects\\${SESSION}.jsonl` },
    { ...SELECTION, sessionFile: SELECTION.configDir + `\\projects\\CLAUDECODECLI-ISOLATED\\${SESSION}.jsonl` }
  ];
  for (const selection of selections) {
    const mock = mockFs(selection);
    await assert.rejects(validatePalSelection(selection, mock.options), { code: 'PROTECTED_PATH' });
    assert.deepEqual(mock.calls, []);
    await assert.rejects(validatePalDraft(draftOf(selection), mock.options), { code: 'PROTECTED_PATH' });
    assert.deepEqual(mock.calls, []);
  }
});

test('protection matches a whole path segment, not unrelated prefixed directory names', async () => {
  const configDir = 'D:\\AImixSynthetic\\ClaudeCodeCLI-Isolated-copy\\config';
  const selection = { ...SELECTION, configDir, sessionFile: configDir + `\\projects\\${SESSION}.jsonl` };
  const mock = mockFs(selection);
  assert.equal((await validatePalSelection(selection, mock.options)).configDir, configDir);
});

test('a junction alias resolving to a protected segment is rejected before any stat or content read', async () => {
  for (const field of ['executable', 'configDir', 'sessionFile']) {
    const target = field === 'executable' ? 'C:\\Synthetic\\ClaudeCodeCLI-Isolated\\bin\\claude.exe'
      : field === 'configDir' ? 'C:\\Synthetic\\ClaudeCodeCLI-Isolated\\config'
        : `C:\\Synthetic\\ClaudeCodeCLI-Isolated\\config\\projects\\${SESSION}.jsonl`;
    const mock = mockFs(SELECTION, { aliases: { [SELECTION[field]]: target } });
    await assert.rejects(validatePalSelection(SELECTION, mock.options), { code: 'PROTECTED_PATH' });
    assert.ok(mock.calls.every(call => call.operation === 'realpath'));
    assert.ok(mock.calls.every(call => !key(call.path).includes('claudecodecli-isolated')));
  }
});

test('provided canonical protection roots are compared as strings and never resolved or statted', async () => {
  const protectedRoot = 'Q:\\SyntheticProtected\\Moss';
  const selection = { ...SELECTION, executable: protectedRoot + '\\bin\\claude.exe' };
  const direct = mockFs(selection, { protectedRoots: [protectedRoot] });
  await assert.rejects(validatePalSelection(selection, direct.options), { code: 'PROTECTED_PATH' });
  assert.deepEqual(direct.calls, []);

  const alias = mockFs(SELECTION, { protectedRoots: [protectedRoot], aliases: { [SELECTION.executable]: protectedRoot + '\\bin\\claude.exe' } });
  await assert.rejects(validatePalSelection(SELECTION, alias.options), { code: 'PROTECTED_PATH' });
  assert.deepEqual(alias.calls, [{ operation: 'realpath', path: SELECTION.executable }]);

  const ordinary = mockFs(SELECTION, { protectedRoots: [protectedRoot, 'C:\\Synthetic\\ClaudeCodeCLI-Isolated'] });
  await validatePalSelection(SELECTION, ordinary.options);
  assert.ok(ordinary.calls.every(call => !call.path.toLowerCase().startsWith(protectedRoot.toLowerCase())));
  assert.equal(ordinary.calls.length, 6);
});

test('protection root boundaries do not block a sibling sharing its name prefix', async () => {
  const protectedRoot = 'D:\\AImixSynthetic\\Pal-old';
  const mock = mockFs(SELECTION, { protectedRoots: [protectedRoot] });
  await validatePalSelection(SELECTION, mock.options);
});

test('canonical config and session aliases must still resolve together under projects', async () => {
  const config = 'E:\\SyntheticCanonical\\Pal\\config';
  const session = config + `\\projects\\nested\\${SESSION}.jsonl`;
  const mock = mockFs(SELECTION, { aliases: { [SELECTION.configDir]: config, [SELECTION.sessionFile]: session } });
  const binding = await validatePalSelection(SELECTION, mock.options);
  assert.equal(binding.configDir, config);
  assert.equal(binding.sessionFile, session);

  const escape = mockFs(SELECTION, { aliases: { [SELECTION.sessionFile]: `E:\\OutsideSynthetic\\${SESSION}.jsonl` } });
  await assert.rejects(validatePalSelection(SELECTION, escape.options), { code: 'INVALID_SESSION_PATH' });
  assert.ok(escape.calls.every(call => call.operation === 'realpath'));
});

test('session must be an explicit UUID JSONL below projects, with matching basename before and after resolution', async () => {
  const invalid = [
    [SELECTION.configDir + `\\${SESSION}.jsonl`, 'INVALID_SESSION_PATH'],
    [SELECTION.configDir + `\\projects-other\\${SESSION}.jsonl`, 'INVALID_SESSION_PATH'],
    [SELECTION.configDir + '\\projects\\credentials.json', 'INVALID_SESSION_PATH'],
    [SELECTION.configDir + '\\projects\\latest.jsonl', 'SESSION_ID_MISMATCH'],
    [SELECTION.configDir + `\\projects\\${OTHER_SESSION}.jsonl`, 'SESSION_ID_MISMATCH']
  ];
  for (const [sessionFile, code] of invalid) {
    const selection = { ...SELECTION, sessionFile };
    const mock = mockFs(selection);
    await assert.rejects(validatePalSelection(selection, mock.options), { code });
    assert.deepEqual(mock.calls, []);
  }
  const alias = mockFs(SELECTION, { aliases: { [SELECTION.sessionFile]: SELECTION.configDir + `\\projects\\${OTHER_SESSION}.jsonl` } });
  await assert.rejects(validatePalSelection(SELECTION, alias.options), { code: 'SESSION_ID_MISMATCH' });
  assert.ok(alias.calls.every(call => call.operation === 'realpath'));
});

test('path traversal, remote/device paths, ADS, wildcard and Win32 name aliases are rejected without IO', async () => {
  const paths = [
    ['D:\\Synthetic\\..\\Pal\\claude.exe', 'PATH_TRAVERSAL'],
    ['D:/Synthetic/../Pal/claude.exe', 'PATH_TRAVERSAL'],
    ['D:\\Synthetic\\.\\claude.exe', 'PATH_TRAVERSAL'],
    ['D:relative\\claude.exe', 'INVALID_WINDOWS_PATH'],
    ['\\Synthetic\\claude.exe', 'INVALID_WINDOWS_PATH'],
    ['\\\\network-host\\share\\claude.exe', 'INVALID_WINDOWS_PATH'],
    ['\\\\?\\D:\\Synthetic\\claude.exe', 'INVALID_WINDOWS_PATH'],
    ['D:\\Synthetic\\claude.exe:stream.exe', 'INVALID_WINDOWS_PATH'],
    ['D:\\Synthetic\\*.exe', 'INVALID_WINDOWS_PATH'],
    ['D:\\Synthetic\\ClaudeCodeCLI-Isolated.\\claude.exe', 'INVALID_WINDOWS_PATH'],
    ['D:\\Synthetic\\ClaudeCodeCLI-Isolated \\claude.exe', 'INVALID_WINDOWS_PATH'],
    ['D:\\Synthetic\\NUL.exe', 'INVALID_WINDOWS_PATH']
  ];
  for (const [executable, code] of paths) {
    const mock = mockFs();
    await assert.rejects(validatePalSelection({ ...SELECTION, executable }, mock.options), { code });
    assert.deepEqual(mock.calls, []);
  }
});

test('invalid UUID, PID and creation time are rejected before IO', async () => {
  for (const sessionId of ['', 'latest', 'a'.repeat(36), SESSION.replace('-', '_'), null]) {
    const mock = mockFs();
    await assert.rejects(validatePalSelection({ ...SELECTION, sessionId }, mock.options), { code: 'INVALID_SESSION_ID' });
    assert.deepEqual(mock.calls, []);
  }
  for (const pid of [0, -1, 1.5, '2468', NaN, Infinity, 0x100000000]) {
    const mock = mockFs();
    await assert.rejects(validatePalSelection({ ...SELECTION, pid }, mock.options), { code: 'INVALID_PID' });
    assert.deepEqual(mock.calls, []);
  }
  for (const createdAt of ['', '0', '0000', '-1', '+1', '1.0', '1e10', ' 1', 123, null]) {
    const mock = mockFs();
    await assert.rejects(validatePalSelection({ ...SELECTION, createdAt }, mock.options), { code: 'INVALID_CREATED_AT' });
    assert.deepEqual(mock.calls, []);
  }
});

test('missing explicit fields never cause discovery or a latest-file fallback', async () => {
  for (const field of Object.keys(SELECTION)) {
    const selection = { ...SELECTION };
    delete selection[field];
    const mock = mockFs();
    await assert.rejects(validatePalSelection(selection, mock.options), { code: 'INVALID_SELECTION' });
    assert.deepEqual(mock.calls, []);
  }
});

test('missing paths produce typed errors without creating or reading anything', async () => {
  for (const field of ['executable', 'configDir', 'sessionFile']) {
    const missing = mockFs(SELECTION, { missingResolve: [SELECTION[field]] });
    await assert.rejects(validatePalSelection(SELECTION, missing.options), error => error instanceof PalPreflightError &&
      error.code === 'PATH_NOT_FOUND' && error.field === field && !error.message.includes('D:'));
    assert.ok(missing.calls.every(call => call.operation === 'realpath'));

    const unavailable = mockFs(SELECTION, { missingStat: [SELECTION[field]] });
    await assert.rejects(validatePalSelection(SELECTION, unavailable.options), { code: 'PATH_NOT_FOUND', field });
    assert.ok(unavailable.calls.every(call => ['realpath', 'stat'].includes(call.operation)));
  }
});

test('config must be a directory and executable/session must be regular files', async () => {
  for (const [field, kind, code] of [['configDir', 'file', 'NOT_A_DIRECTORY'], ['executable', 'directory', 'NOT_A_FILE'], ['sessionFile', 'directory', 'NOT_A_FILE']]) {
    const mock = mockFs(SELECTION, { kinds: { [SELECTION[field]]: kind } });
    await assert.rejects(validatePalSelection(SELECTION, mock.options), { code, field });
    assert.ok(mock.calls.every(call => ['realpath', 'stat'].includes(call.operation)));
  }
});

test('invalid protection metadata and unsupported path rules fail without filesystem calls', async () => {
  for (const extra of [{ protectedRoots: 'C:\\Synthetic' }, { protectedRoots: ['relative'] }, { pathFlavor: 'posix' }, { resolvePath: true }, { stat: true }]) {
    const mock = mockFs();
    await assert.rejects(validatePalSelection(SELECTION, { ...mock.options, ...extra }), { code: 'INVALID_PREFLIGHT_OPTIONS' });
    assert.deepEqual(mock.calls, []);
  }
});

test('snapshot comparison accepts the same native identity with Windows case/slash normalization', async () => {
  const mock = mockFs();
  const binding = await validatePalSelection(SELECTION, mock.options);
  const before = mock.calls.length;
  const native = { pid: binding.pid, identity: { exe: binding.executable.toUpperCase().replace(/\\/g, '/'), createdAt: '000' + binding.createdAt } };
  assert.equal(assertProcessSnapshot(binding, native), binding);
  assert.equal(mock.calls.length, before);
});

test('PID reuse, changed executable and changed PID all fail pure snapshot comparison', async () => {
  const mock = mockFs();
  const binding = await validatePalSelection(SELECTION, mock.options);
  const snapshots = [
    snapshotOf(binding, { pid: binding.pid + 1 }),
    { pid: binding.pid, identity: { exe: binding.executable, createdAt: '133700000012345679' } },
    { pid: binding.pid, identity: { exe: 'D:\\OtherSynthetic\\claude.exe', createdAt: binding.createdAt } }
  ];
  for (const snapshot of snapshots) assert.throws(() => assertProcessSnapshot(binding, snapshot), { code: 'PROCESS_IDENTITY_MISMATCH' });
  assert.equal(mock.calls.length, 6);
});

test('snapshot helper rejects pending/protected/malformed bindings and cannot enable input', async () => {
  const mock = mockFs();
  const binding = await validatePalSelection(SELECTION, mock.options);
  const snapshot = snapshotOf(binding);
  const draft = await validatePalDraft(draftOf(), mock.options);
  assert.throws(() => assertProcessSnapshot(draft, snapshot), { code: 'READ_ONLY_BINDING_REQUIRED' });
  assert.throws(() => assertProcessSnapshot({ ...binding, profileId: 'unlisted-claude' }, snapshot), { code: 'PROTECTED_PROFILE' });
  assert.throws(() => assertProcessSnapshot({ ...binding, writeEnabled: true }, snapshot), { code: 'UNEXPECTED_SELECTION_FIELD' });
  assert.throws(() => assertProcessSnapshot(binding, { ...snapshot, alive: false }), { code: 'INVALID_PROCESS_SNAPSHOT' });
  assert.throws(() => assertProcessSnapshot(binding, { pid: binding.pid, identity: {} }), { code: 'INVALID_PROCESS_SNAPSHOT' });
  assert.throws(() => assertProcessSnapshot(binding, { pid: binding.pid, identity: { exe: 'C:\\Synthetic\\ClaudeCodeCLI-Isolated\\claude.exe', createdAt: binding.createdAt } }), { code: 'PROTECTED_PATH' });
  assert.equal(mock.calls.length, 12);
});

test('explicit spare-account profile uses the same immutable metadata checks while default Pal cannot enter its dedicated root', async () => {
  const selection = { ...SELECTION,
    executable: 'D:\\ClaudeCodeCLI-SpareAccount-20261115\\bin\\claude.exe',
    configDir: 'D:\\ClaudeCodeCLI-SpareAccount-20261115\\config',
    sessionFile: 'D:\\ClaudeCodeCLI-SpareAccount-20261115\\config\\projects\\fixture\\' + SELECTION.sessionId + '.jsonl' };
  const options = { profileId: 'claude-spare', resolvePath: async value => value,
    stat: async value => ({ isDirectory: () => value === selection.configDir, isFile: () => value !== selection.configDir, nlink: 1 }) };
  const binding = await validatePalSelection(selection, options);
  assert.equal(binding.profileId, 'claude-spare');
  assert.equal(assertProcessSnapshot(binding, snapshotOf(binding)), binding);
  await assert.rejects(validatePalSelection(selection, { ...options, profileId: 'pal-cli-lab' }), { code: 'PROTECTED_PATH' });
  await assert.rejects(validatePalSelection(selection, { ...options, profileId: 'unlisted-claude' }), { code: 'PROTECTED_PROFILE' });
});

test('metadata methods are the only dependencies invoked; readFile is never used', async () => {
  const mock = mockFs();
  const draft = await validatePalDraft(draftOf(), mock.options);
  const binding = await validatePalSelection(SELECTION, mock.options);
  assertProcessSnapshot(binding, snapshotOf(binding));
  assert.equal(draft.phase, 'identity-pending');
  assert.ok(mock.calls.every(call => call.operation === 'realpath' || call.operation === 'stat'));
  assert.equal(mock.calls.filter(call => call.operation === 'realpath').length, 6);
  assert.equal(mock.calls.filter(call => call.operation === 'stat').length, 6);
});
