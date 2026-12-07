(function (root, factory) {
  'use strict';

  const policy = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = policy;
  }
  root.AImixPolicy = policy;
})(globalThis, function () {
  'use strict';

  const simulationActions = Object.freeze([
    'simulate-send',
    'simulate-stop',
    'simulate-replay'
  ]);

  function decision(allowed, code, reason) {
    return Object.freeze({ allowed, code, reason });
  }

  function evaluateAction(profile, action) {
    if (!profile || typeof profile !== 'object' || Array.isArray(profile)) {
      return decision(false, 'INVALID_PROFILE', '环境配置无效，已拒绝操作。');
    }

    // Protection always wins, including when the requested action is invalid.
    if (profile.protected === true || ['claude-moss', 'claude-spare'].includes(profile.id)) {
      return decision(false, 'PROTECTED_PROFILE', '该环境受保护，离线样机不允许对其执行任何操作。');
    }

    // The prototype has no real transport. Bindings cannot enable one.
    if (profile.id === 'pal-cli-lab' || profile.real === 'pal-cli-lab') {
      return decision(false, 'REAL_TRANSPORT_DISABLED', 'Pal CLI 实验环境尚未接入实机通道，已拒绝操作。');
    }

    if (typeof profile.id !== 'string' || profile.id.trim() === '') {
      return decision(false, 'MISSING_PROFILE_ID', '缺少有效的环境标识，已拒绝操作。');
    }

    if (profile.mode !== 'demo' || !profile.id.startsWith('demo-') || profile.id.slice(5).trim() === '') {
      return decision(false, 'NOT_DEMO_PROFILE', '只有明确标记的离线演示环境可以执行模拟操作。');
    }

    if (!simulationActions.includes(action)) {
      return decision(false, 'UNSUPPORTED_ACTION', '此动作不在离线模拟白名单中，已拒绝操作。');
    }

    return decision(true, 'SIMULATION_ALLOWED', '允许离线模拟；此决定不会执行任何实机操作。');
  }

  return Object.freeze({ evaluateAction });
});
