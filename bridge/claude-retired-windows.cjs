'use strict';

const path = require('node:path');
const { readPrivateJsonSnapshot, assertPrivateDirectory } = require('./private-config.cjs');
const { bindingStore } = require('./binding-store.cjs');
const { readSourcesFromValue } = require('./read-only-session.cjs');
const { validateControlSources } = require('./control-sources.cjs');
const { BridgeError } = require('./errors.cjs');
const { isInstalledWorkspace } = require('./claude-profile.cjs');
const FIELDS = ['profileId', 'phase', 'pid', 'createdAt', 'executable', 'configDir', 'sessionFile', 'sessionId'];
const same = (left, right) => left && right && FIELDS.every(key => left[key] === right[key]);
const failure = () => new BridgeError('CLAUDE_RETIRE_CHANGED', '旧窗口绑定在核对期间变化，未替换它。', 409);

// Called only after a verified process exit/reuse and an empty operation ledger.
// Retiring removes the old paired routes, never their receipts or operations.
async function retireClaudeBinding(projectRoot, oldBinding, verifyRetirable) {
  const directory = await assertPrivateDirectory(projectRoot), lock = await bindingStore.acquireLock(projectRoot, directory);
  try {
    const read = await readPrivateJsonSnapshot(projectRoot, 'read-sources.json', { optional: true });
    const control = await readPrivateJsonSnapshot(projectRoot, 'control-sources.json', { optional: true });
    const installed = isInstalledWorkspace(projectRoot);
    const sources = read ? readSourcesFromValue(read.value, installed) : [], controls = bindingStore.controlSourcesFromSnapshot(control, installed);
    const selectedRead = sources.filter(value => value.id === oldBinding.profileId), selectedControl = controls.filter(value => value.id === oldBinding.profileId);
    if (!selectedRead.length && !selectedControl.length) { if (!await verifyRetirable()) throw failure(); return; }
    if (selectedRead.length !== 1 || selectedControl.length !== 1 || !same(selectedRead[0].binding, oldBinding) || !same(selectedControl[0].binding, oldBinding)) throw failure();
    const nextSources = sources.filter(value => value.id !== oldBinding.profileId), nextControls = controls.filter(value => value.id !== oldBinding.profileId);
    validateControlSources(nextControls, nextSources);
    if (!await verifyRetirable()) throw failure();
    const readNow = await readPrivateJsonSnapshot(projectRoot, 'read-sources.json');
    const controlNow = await readPrivateJsonSnapshot(projectRoot, 'control-sources.json');
    if (!readNow.bytes.equals(read.bytes) || !controlNow.bytes.equals(control.bytes)) throw failure();
    await bindingStore.assertOwnLock(lock);
    await bindingStore.replaceJson(projectRoot, path.join(directory, 'read-sources.json'), { version: 1, sources: nextSources });
    await bindingStore.assertOwnLock(lock);
    await bindingStore.replaceJson(projectRoot, path.join(directory, 'control-sources.json'), { version: 1, sources: nextControls });
  } finally { await bindingStore.releaseLock(lock); }
}
module.exports = { retireClaudeBinding };
