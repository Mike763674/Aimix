'use strict';

// The historical moss one-shot grant is retired. It cannot authorize the
// spare account. This entry never reads configuration or spawns a process.
const MARKER = /^AIMIXTEST_[A-Za-z0-9]{16,64}$/;
class OneShotError extends Error {
  constructor(code, message) { super(message); this.name = 'OneShotError'; this.code = code; }
}
function buildPrompt(marker) {
  if (typeof marker !== 'string' || !MARKER.test(marker)) throw new OneShotError('INVALID_MARKER', '测试标记格式无效。');
  return `${marker} 请只回复${marker}，不调用工具、不读取或修改文件`;
}
async function runOneShot() {
  throw new OneShotError('ONE_SHOT_RETIRED', '旧账号的一次性实验入口已停用，原授权不能用于备用号。');
}
if (require.main === module) {
  process.stdout.write(JSON.stringify({ ok: false, code: 'ONE_SHOT_RETIRED', reason: '旧账号的一次性实验入口已停用，未读取配置或发送输入。' }) + '\n');
  process.exitCode = 2;
}
module.exports = Object.freeze({ runOneShot, buildPrompt, OneShotError });
