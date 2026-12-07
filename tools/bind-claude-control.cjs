'use strict';

// Command-line entry. The binding itself lives in bridge/claude-binding.cjs.
const { bindClaudeControl, parseArguments } = require('../bridge/claude-binding.cjs');
const { BridgeError } = require('../bridge/errors.cjs');

if (require.main === module) {
  if (process.argv.slice(2).join(' ') === '--help') {
    process.stdout.write('node tools/bind-claude-control.cjs --profile <claude-xx|claude-line02> --pid <原PID> --exe <原程序完整路径> --config-dir <原配置目录> --session-file <完整JSONL路径> --console-pids <全部成员PID,逗号分隔> [--python <Python路径>] [--apply]\n默认仅只读预检。--apply 只保存 AImix 绑定；之后仅重启 AImix，不重启 Claude，不修改账号或网络。\n');
  } else {
    Promise.resolve().then(() => bindClaudeControl(parseArguments(process.argv.slice(2))))
      .then(result => process.stdout.write(JSON.stringify(result) + '\n'))
      .catch(error => { process.stderr.write(JSON.stringify({ ok: false, code: error.code || 'BINDING_FAILED',
        message: error instanceof BridgeError ? error.message : '绑定未完成，未发送输入或改变 Claude 环境。' }) + '\n'); process.exitCode = 1; });
  }
}

module.exports = { bindClaudeControl, parseArguments };
