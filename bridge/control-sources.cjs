'use strict';

const { BridgeError } = require('./errors.cjs');
const { readPrivateJsonSnapshot } = require('./private-config.cjs');
const { isClaudeProfileId, accountProfileId, claudePathForbiddenFor, isRetiredClaudeProfileId, retiredForWorkspace, isInstalledWorkspace } = require('./claude-profile.cjs');

const BINDING_FIELDS = ['profileId', 'phase', 'pid', 'createdAt', 'executable', 'configDir', 'sessionFile', 'sessionId'];
const error = () => new BridgeError('INVALID_CONTROL_SOURCE', '真实控制必须匹配本机明确绑定的 Claude 会话。', 403);

function validateControlSources(sources, readSources) {
  if (!Array.isArray(sources) || sources.length > 128 || new Set(sources.map(source => source?.id)).size !== sources.length) throw error();
  const validated = sources.map(source => {
    if (!source || typeof source !== 'object' || Array.isArray(source) ||
        Object.keys(source).some(key => !['id', 'mode', 'binding', 'approvedConsolePids'].includes(key)) ||
        !isClaudeProfileId(source.id) || isRetiredClaudeProfileId(source.id) || source.mode !== 'console-input') throw error();
    const bound = readSources.find(item => item.id === source.id);
    const binding = source.binding;
    if (!bound || bound.mode !== 'read-only' || bound.provider !== 'claude' || !binding ||
        typeof binding !== 'object' || Array.isArray(binding) || Object.keys(binding).length !== BINDING_FIELDS.length ||
        BINDING_FIELDS.some(key => !Object.hasOwn(binding, key) || binding[key] !== bound.binding?.[key]) ||
        binding.profileId !== source.id || binding.phase !== 'read-only' ||
        ['executable', 'configDir', 'sessionFile'].some(key => claudePathForbiddenFor(source.id, binding[key]))) throw error();
    const members = source.approvedConsolePids;
    if (!Array.isArray(members) || !members.length || members.length > 128 ||
        !members.includes(binding.pid) || new Set(members).size !== members.length ||
        members.some(pid => !Number.isSafeInteger(pid) || pid <= 0 || pid >= 0xffffffff)) throw error();
    return Object.freeze({ ...source, binding: Object.freeze({ ...binding }), approvedConsolePids: Object.freeze([...members]) });
  });
  for (let i = 0; i < validated.length; i++) for (let j = i + 1; j < validated.length; j++) {
    const left = validated[i], right = validated[j];
    const normalized = value => typeof value === 'string' ? value.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase() : value;
    const sameAccount = accountProfileId(left.id) === accountProfileId(right.id);
    if (left.binding.pid === right.binding.pid || left.binding.sessionId === right.binding.sessionId ||
        normalized(left.binding.sessionFile) === normalized(right.binding.sessionFile) ||
        (sameAccount ? ['executable', 'configDir'].some(key => normalized(left.binding[key]) !== normalized(right.binding[key]))
          : normalized(left.binding.configDir) === normalized(right.binding.configDir)) ||
        left.approvedConsolePids.some(pid => right.approvedConsolePids.includes(pid))) throw error();
  }
  return validated;
}

async function loadControlSources(projectRoot, readSources, retirePal = isInstalledWorkspace(projectRoot)) {
  try {
    const snapshot = await readPrivateJsonSnapshot(projectRoot, 'control-sources.json', { optional: true });
    if (!snapshot) return [];
    const value = snapshot.value;
    if (!value || value.version !== 1 || Object.keys(value).some(key => !['version', 'sources'].includes(key))) throw error();
    if (!Array.isArray(value.sources)) throw error();
    return validateControlSources(value.sources.filter(source => !retiredForWorkspace(source?.id, retirePal)), readSources);
  } catch { throw error(); }
}

module.exports = { loadControlSources, validateControlSources };
