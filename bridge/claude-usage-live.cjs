'use strict';
const { isClaudeProfileId } = require('./claude-profile.cjs');

const path = require('node:path');
const { runHelper, parseOutput } = require('./native-runner.cjs');
const { BridgeError } = require('./errors.cjs');
const HELPER = path.join(__dirname, 'native', 'claude_usage.py');
const fail = code => new BridgeError(code, '原账号实时额度暂不可读；没有更改登录、网络或任务。', 409);
const safeCode = code => /^[A-Z][A-Z0-9_]{0,63}$/.test(code || '') ? code : 'USAGE_READ_FAILED';

function fetchClaudeLiveUsage(session, { spawnProcess, timeoutMs = 11000, pythonPath = session.pythonPath || 'python' } = {}) {
  const binding = session.binding;
  if (!binding || !isClaudeProfileId(session.id)) return Promise.reject(fail('USAGE_BINDING_UNAVAILABLE'));
  const request = { pid: binding.pid, expectedExe: binding.executable, expectedCreatedAt: binding.createdAt,
    configDir: binding.configDir, sessionId: binding.sessionId };
  return runHelper({ pythonPath, script: HELPER, input: request, timeoutMs, maxOutput: 65536, spawnProcess }).then(run => {
    if (!run.ok) throw fail({ timeout: 'USAGE_READ_TIMEOUT', output: 'USAGE_RESPONSE_TOO_LARGE' }[run.reason] || 'USAGE_HELPER_UNAVAILABLE');
    if (run.exitCode !== 0) throw fail('USAGE_HELPER_FAILED');
    const result = parseOutput(run);
    if (result === undefined) throw fail('USAGE_RESPONSE_INVALID');
    if (result?.ok !== true || result.code !== 'USAGE_READ') throw fail(safeCode(result?.code));
    if (!Number.isSafeInteger(result.capturedAt) || result.capturedAt < 0 || !result.utilization || typeof result.utilization !== 'object') throw fail('USAGE_RESPONSE_INVALID');
    if (session.binding !== binding || session.closed || session.errorCode) throw fail('USAGE_BINDING_CHANGED');
    const utilization = {};
    for (const name of ['five_hour', 'seven_day', 'seven_day_opus', 'seven_day_sonnet']) {
      const value = result.utilization[name]; if (!value || typeof value !== 'object') continue;
      utilization[name] = { utilization: typeof value.utilization === 'number' && Number.isFinite(value.utilization) ? value.utilization : null,
        resets_at: typeof value.resets_at === 'string' && value.resets_at.length <= 64 ? value.resets_at : null };
    }
    if (!Object.keys(utilization).length) throw fail('USAGE_RESPONSE_INVALID');
    return { capturedAt: result.capturedAt, utilization };
  });
}

module.exports = { fetchClaudeLiveUsage };
