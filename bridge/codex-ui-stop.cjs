'use strict';

const { submitCodexUi } = require('./codex-ui-submit.cjs');
const { validateCodexTurnControlRequest } = require('./codex-turn-control.cjs');
const fail = (code, uncertain = false) => ({ ok: false, code, stopAttempted: uncertain, uncertain });

// The helper holds the exact desktop button while the manager reads the
// active turn again. It can invoke the button only after the commit message.
function invokeCodexUiStop(input, { pythonPath = 'python', verifyTurn, spawnProcess, timeoutMs = 18000 } = {}) {
  let request;
  try {
    const { title, cwd, ...operation } = input;
    request = validateCodexTurnControlRequest(operation);
    if (request.operation !== 'stop' || typeof verifyTurn !== 'function' || typeof pythonPath !== 'string' || !pythonPath ||
        !Number.isSafeInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 60000) throw new Error();
  } catch { return Promise.resolve(fail('INVALID_UI_STOP_REQUEST')); }

  return submitCodexUi(request, { pythonPath, verify: verifyTurn, spawnProcess, timeoutMs });
}

module.exports = { invokeCodexUiStop };
