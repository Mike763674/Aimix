'use strict';

const path = require('node:path');
const { spawn } = require('node:child_process');
const { pythonArgs } = require('./native-runner.cjs');
const safeCode = value => typeof value === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(value);

// Both visible desktop submissions hold the exact UI control while the
// manager checks the live turn or pending question again before committing.
function submitCodexUi(request, { pythonPath, verify, spawnProcess = spawn, timeoutMs }) {
  const answer = request.operation === 'answer';
  const attempted = answer ? 'submitted' : 'stopAttempted';
  const prefix = answer ? 'UI_ANSWER' : 'UI_STOP';
  const invalid = 'INVALID_' + prefix + '_RESPONSE';
  const successCode = answer ? 'CODEX_UI_ANSWER_SUBMITTED' : 'CODEX_UI_STOP_INVOKED';
  const fail = (code, uncertain = false) => ({ ok: false, code, [attempted]: uncertain, uncertain });
  return new Promise(resolve => {
    let child, timer, pending = '', bytes = 0, errorBytes = 0, phase = 'prepare', committed = false, done = false, result;
    const finish = value => {
      if (done) return;
      done = true; clearTimeout(timer); resolve(value);
    };
    const abort = code => {
      if (done) return;
      finish(fail(code, committed));
      try { child?.kill(); } catch {}
    };
    const line = raw => {
      const value = JSON.parse(raw);
      if (phase === 'prepare' && value?.ready === true && Object.keys(value).length === 1) {
        phase = 'verify';
        Promise.resolve().then(verify).then(() => {
          if (done || phase !== 'verify') return;
          phase = 'commit'; committed = true;
          try { child.stdin.end('{"commit":true}\n'); } catch { abort(prefix + '_TRANSPORT_FAILED'); }
        }, error => abort(safeCode(error?.code) ? error.code : 'CODEX_STATE_CHANGED'));
        return;
      }
      if (!value || phase === 'result' || typeof value.ok !== 'boolean' || !safeCode(value.code) ||
          typeof value[attempted] !== 'boolean' || typeof value.uncertain !== 'boolean') throw new Error();
      if (value.ok) {
        const identity = value.identity;
        if (!committed || (answer && value.questionRequestId !== request.questionRequestId) || value.code !== successCode || !value[attempted] || value.uncertain ||
            value.threadId !== request.threadId || value.requestedTurnId !== request.expectedTurnId ||
            identity?.pid !== request.binding.pid || identity.createdAt !== request.binding.createdAt ||
            typeof identity.exe !== 'string' || path.win32.normalize(identity.exe).toLowerCase() !== path.win32.normalize(request.binding.executable).toLowerCase()) throw new Error();
        result = { ok: true, code: value.code, [attempted]: true, uncertain: false, threadId: request.threadId,
          requestedTurnId: request.expectedTurnId, ...(answer ? { questionRequestId: value.questionRequestId } : {}), identity: { pid: identity.pid, exe: identity.exe, createdAt: identity.createdAt } };
      } else {
        if (value[attempted] !== value.uncertain || (!committed && value[attempted])) throw new Error();
        result = fail(value.code, value.uncertain);
      }
      phase = 'result';
    };
    try {
      // -W ignore: a Python warning printed to stderr is not a failure of the helper.
      child = spawnProcess(pythonPath, pythonArgs(path.join(__dirname, 'native', answer ? 'codex_answer_ui.py' : 'codex_stop_ui.py')),
        { shell: false, windowsHide: true, cwd: __dirname, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch { return finish(fail(prefix + '_HELPER_UNAVAILABLE')); }
    timer = setTimeout(() => abort(prefix + '_TIMEOUT'), timeoutMs);
    child.once('error', () => abort(prefix + '_HELPER_UNAVAILABLE'));
    child.stdin.on('error', () => abort(prefix + '_TRANSPORT_FAILED'));
    // Stopping the helper on its first stderr byte could cut a UI action in
    // the middle and turn it into an unknown outcome. A crash still ends with
    // a wrong exit code or no result line, which the close handler refuses;
    // only an unbounded error stream stops it early.
    child.stderr.on('data', chunk => { errorBytes += chunk.length; if (errorBytes > 16384) abort(prefix + '_TRANSPORT_FAILED'); });
    child.stdout.on('data', chunk => {
      if (done) return;
      bytes += chunk.length;
      if (bytes > 8192) return abort(invalid);
      pending += chunk.toString('ascii');
      try {
        let end;
        while ((end = pending.indexOf('\n')) >= 0) { const raw = pending.slice(0, end); pending = pending.slice(end + 1); line(raw); }
      } catch { abort(invalid); }
    });
    child.once('close', code => {
      if (done) return;
      if (pending || !result || code !== (result.ok ? 0 : 2)) return abort(invalid);
      finish(result);
    });
    try { child.stdin.write(JSON.stringify(request) + '\n'); } catch { abort(prefix + '_TRANSPORT_FAILED'); }
  });
}

module.exports = { submitCodexUi };
