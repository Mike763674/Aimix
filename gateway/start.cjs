'use strict';

// No automatic startup, network routing edits or public listener. A separately
// configured TCP relay may forward to this loopback TLS service.
const path = require('node:path');
const readline = require('node:readline');
const { createGateway } = require('./server.cjs');
const { loadGatewayConfiguration } = require('./configuration.cjs');
const { validateGatewayTls, createGatewayTlsRuntime } = require('./tls-runtime.cjs');
const { createGatewayAdmin } = require('./admin-ipc.cjs');
const PROJECT = path.resolve(__dirname, '..');
let gateway, terminal, tlsRuntime, admin, shuttingDown = false, closePromise = null;
let commandChain = Promise.resolve();

function shutdown() {
  if (closePromise) return closePromise;
  shuttingDown = true;
  closePromise = (async () => {
    terminal?.close();
    await admin?.close().catch(() => {});
    await tlsRuntime?.close().catch(() => {});
    await gateway?.close().catch(() => {});
  })();
  return closePromise;
}

async function command(line, publicOrigin) {
  const text = line.trim();
  if (shuttingDown || !text) return;
  if (text === 'pair') {
    const pairing = await gateway.deviceStore.mintPairing({ label: '我的手机' });
    process.stdout.write('一次性配对链接（10 分钟有效，仅在你自己的手机打开）：\n' + publicOrigin + '/gateway/pair#pair=' + pairing.code + '\n');
    return;
  }
  if (text === 'devices') {
    const list = gateway.deviceStore.list();
    process.stdout.write(list.length ? list.map(device => device.id + '  ' + device.label + '  ' +
      (device.expiresAt === null ? '长期信任（直到主动撤销）' : '到期 ' + new Date(device.expiresAt).toLocaleString())).join('\n') + '\n' : '没有有效配对设备。\n');
    return;
  }
  if (text === 'status') { process.stdout.write(JSON.stringify({ tls: tlsRuntime.status(), admin: admin.status() }, null, 2) + '\n'); return; }
  if (text === 'revoke-all') {
    const count = await gateway.deviceStore.revokeAll();
    process.stdout.write('已撤销设备：' + count + '；现有 AI 进程继续运行。\n');
    return;
  }
  if (/^revoke [a-f0-9-]{36}$/i.test(text)) {
    const changed = await gateway.deviceStore.revoke(text.slice(7));
    process.stdout.write(changed ? '设备已撤销，其连接已关闭。\n' : '没有匹配的有效设备。\n');
    return;
  }
  if (text === 'quit') { await shutdown(); return; }
  process.stdout.write('本机命令：pair · devices · revoke <设备ID> · revoke-all · status · quit\n');
}

async function main() {
  if (process.argv.length !== 2) throw Object.assign(new Error(), { code: 'ARGUMENTS_NOT_SUPPORTED' });
  const config = await loadGatewayConfiguration(PROJECT);
  if (!config.enabled) {
    process.stdout.write('加密网关默认关闭。请先准备自己的公网地址和受信任证书，再配置 .aimix-local/gateway/config.json。\n');
    return;
  }
  if (shuttingDown) return;
  validateGatewayTls(config);
  gateway = createGateway({ projectRoot: PROJECT, publicOrigin: config.publicOrigin, cert: config.cert, key: config.key });
  await gateway.listen(config.port);
  if (shuttingDown) { await gateway.close(); return; }
  tlsRuntime = createGatewayTlsRuntime({ projectRoot: PROJECT, server: gateway.server, config,
    onWarning: warning => process.stderr.write('TLS 运行状态告警（' + warning.code + '）；证书到期 ' + new Date(warning.expiresAt).toISOString() + '。\n'),
    onExpired: () => { process.exitCode = 1; void shutdown(); }
  });
  admin = createGatewayAdmin({ projectRoot: PROJECT, publicOrigin: config.publicOrigin, deviceStore: gateway.deviceStore,
    mintDownload: async deviceId => {
      await gateway.downloadStore.initialize();
      const result = await gateway.downloadStore.mint({ deviceId });
      return { ...result, url: config.publicOrigin + '/download#token=' + result.token };
    },
    getStatus: () => ({ publicOrigin: config.publicOrigin, localAddress: '127.0.0.1', localPort: config.port,
      listening: gateway.server.listening, tls: tlsRuntime.status() }),
    onFailure: () => { process.stderr.write('本机管理管道已退出，网关停止并等待服务管理器恢复。\n'); process.exitCode = 1; void shutdown(); },
    requestShutdown: () => { void shutdown(); }
  });
  await admin.listen();
  if (shuttingDown) { await admin.close(); await gateway.close(); return; }
  tlsRuntime.start();
  process.stdout.write('AImix 加密入口已在本机 127.0.0.1:' + config.port + ' 启动。\n');
  process.stdout.write('公开地址配置为 ' + config.publicOrigin + '；这不表示隧道或外网已经连通。\n');
  process.stdout.write('本机输入 pair 生成配对链接；devices 查看设备；revoke <ID> 撤销；quit 退出网关。\n');
  process.stdout.write('后台运行时使用 node tools/gateway-admin.cjs status 或 pair。本机管理不会开放 HTTP 端口；证书每 30 秒安全重载。\n');
  terminal = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: !!process.stdin.isTTY });
  terminal.on('line', line => {
    commandChain = commandChain.then(() => command(line, config.publicOrigin)).catch(error => {
      process.stderr.write('本机操作未完成（' + (/^[A-Z_]{1,60}$/.test(error.code || '') ? error.code : 'GATEWAY_OPERATION_FAILED') + '）。\n');
    });
  });
}

process.once('SIGINT', () => { void shutdown(); });
process.once('SIGTERM', () => { void shutdown(); });
void main().catch(async error => {
  if (shuttingDown) { await shutdown(); return; }
  process.stderr.write('加密入口未启动（' + (/^[A-Z_]{1,60}$/.test(error.code || '') ? error.code : 'GATEWAY_START_FAILED') + '）。请核对本机配置和证书。\n');
  await shutdown(); process.exitCode = 1;
});
