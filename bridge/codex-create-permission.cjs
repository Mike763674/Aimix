'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');

const empty = () => ({ available: false, verified: false, mode: 'unknown', label: '权限待确认',
  source: 'codex-desktop-selection', observedAt: null });
function normalizeCreationPermission(state, now = Date.now()) {
  // Recent desktops migrate preferences into the active renderer owner's
  // namespace. Never borrow another owner's selection or a stale global
  // selection after that migration. This reads the app's existing choice; it
  // does not change permissions or invent a default for an unknown owner.
  const owner = state?.['electron-renderer-content-owner'];
  if (owner !== undefined && (typeof owner !== 'string' || !/^[a-f0-9]{64}$/.test(owner))) return empty();
  const atoms = owner === undefined ? state?.['electron-persisted-atom-state'] : state?.['electron-owner-atoms:' + owner];
  if (!atoms || typeof atoms !== 'object' || Array.isArray(atoms)) return empty();
  const selection = atoms['permission-selection-by-host-id:local'];
  let selected;
  if (selection !== undefined) {
    if (!selection || selection.kind !== 'agent-mode' || typeof selection.agentMode !== 'string') return empty();
    selected = selection.agentMode;
  } else selected = atoms['agent-mode-by-host-id']?.local;
  const mode = { 'full-access': 'full-access', auto: 'default', 'read-only': 'read-only' }[selected];
  if (!mode) return empty();
  return { available: true, verified: true, mode, label: { 'full-access': 'Full Access', default: '默认权限', 'read-only': '只读' }[mode],
    source: 'codex-desktop-selection', observedAt: new Date(now).toISOString() };
}

async function readCreationPermission(config, { now = Date.now } = {}) {
  let handle;
  try {
    const home = path.dirname(config.transcriptRoot), file = path.join(home, '.codex-global-state.json');
    const same = (a, b) => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
    const parent = await fs.lstat(home);
    if (!parent.isDirectory() || parent.isSymbolicLink() || !same(await fs.realpath(home), home)) return empty();
    const before = await fs.lstat(file, { bigint: true });
    if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1n || before.size > 4n * 1024n * 1024n) return empty();
    handle = await fs.open(file, 'r');
    const opened = await handle.stat({ bigint: true });
    if (before.dev !== opened.dev || before.ino !== opened.ino) return empty();
    const bytes = await handle.readFile();
    const after = await fs.lstat(file, { bigint: true });
    if (bytes.length > 4 * 1024 * 1024 || after.isSymbolicLink() || after.nlink !== 1n ||
        after.dev !== opened.dev || after.ino !== opened.ino || after.mtimeNs !== opened.mtimeNs || after.size !== opened.size) return empty();
    return normalizeCreationPermission(JSON.parse(bytes.toString('utf8')), now());
  } catch { return empty(); }
  finally { await handle?.close(); }
}

module.exports = { normalizeCreationPermission, readCreationPermission, unknownCreationPermission: empty };
