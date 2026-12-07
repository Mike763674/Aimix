'use strict';

const path = require('node:path');
const { requestGatewayAdmin } = require('../gateway/admin-ipc.cjs');
const projectRoot = path.resolve(__dirname, '..');

async function main() {
  const args = process.argv.slice(2), json = args.includes('--json');
  if (args.filter(value => value === '--json').length > 1) throw Object.assign(new Error(), { code: 'ADMIN_ARGUMENTS_INVALID' });
  const positional = args.filter(value => value !== '--json');
  const [command, id] = positional;
  if (positional.length !== (['revoke', 'download'].includes(command) ? 2 : 1)) throw Object.assign(new Error(), { code: 'ADMIN_ARGUMENTS_INVALID' });
  const result = await requestGatewayAdmin({ projectRoot, command, id });
  if (json || command === 'status') process.stdout.write(JSON.stringify(result, null, json ? 0 : 2) + '\n');
  else if (command === 'devices') process.stdout.write(result.length ? result.map(device => device.id + '  ' + device.label + '  ' +
    (device.expiresAt === null ? '长期信任（直到主动撤销）' : '到期 ' + new Date(device.expiresAt).toLocaleString())).join('\n') + '\n' : '没有有效配对设备。\n');
  else if (command === 'pair') process.stdout.write('一次性配对链接（10 分钟有效，仅在自己的手机打开）：\n' + result.url + '\n');
  else if (command === 'download') process.stdout.write('专属 APK 下载链接（30 分钟有效，仅指定设备可领取一次）：\n' + result.url + '\n');
  else if (command === 'shutdown') process.stdout.write('已请求网关正常退出（与在网关窗口输入 quit 相同）；守护进程会按常规重新启动它。\n');
  else process.stdout.write('已撤销：' + result.revoked + '\n');
}
void main().catch(failure => {
  const code = /^[A-Z][A-Z0-9_]{0,63}$/.test(failure.code || '') ? failure.code : 'ADMIN_OPERATION_FAILED';
  process.stderr.write('网关本机管理未完成（' + code + '）。命令：status | pair | devices | download <ID> | revoke <ID> | revoke-all | shutdown [--json]。未知结果不会自动重试。\n');
  process.exitCode = 1;
});
