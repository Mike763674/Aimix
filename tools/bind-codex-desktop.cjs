'use strict';

// Command-line entry. The binding itself lives in bridge/codex-binding.cjs.
const { bindCodexDesktop, parseArguments, resolvePythonPath } = require('../bridge/codex-binding.cjs');
const { BridgeError } = require('../bridge/errors.cjs');

if (require.main === module) {
  if (process.argv.slice(2).join(' ') === '--help') {
    process.stdout.write('node tools/bind-codex-desktop.cjs --pid <原桌面PID> --exe <原桌面程序绝对路径> [--python <解释器绝对路径>] [--apply]\n默认只预检；管道和调用方会话仅取当前 Codex 环境。--apply 仅保存 AImix 配置，之后只重启 AImix。不会发送、中断、重启 AI 或更改网络。\n');
  } else {
    Promise.resolve().then(() => bindCodexDesktop(parseArguments(process.argv.slice(2))))
      .then(result => process.stdout.write(JSON.stringify(result) + '\n'))
      .catch(error => {
        process.stderr.write(JSON.stringify({ ok: false, code: error instanceof BridgeError ? error.code : 'CODEX_BINDING_FAILED',
          message: error instanceof BridgeError ? error.message : '绑定未完成；未发送、中断或更改 AI 环境。' }) + '\n');
        process.exitCode = 1;
      });
  }
}

module.exports = { bindCodexDesktop, parseArguments, resolvePythonPath };
