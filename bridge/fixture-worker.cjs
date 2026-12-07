'use strict';

// A dedicated child used for integration tests. Input is data, NEVER a command.
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const crypto = require('node:crypto');

const file = process.argv[2];
const provider = process.argv[3];
const nonce = process.argv[4];
if (!file || !path.isAbsolute(file) || !['claude', 'codex'].includes(provider) || !nonce) process.exit(2);
let task = null;
const report = (event, details = {}) => process.stdout.write(JSON.stringify({ event, nonce, ...details }) + '\n');

function append(role, text, id) {
  const timestamp = new Date().toISOString();
  const record = provider === 'claude'
    ? { uuid: id, sessionId: 'fixture-' + provider, type: role, timestamp, message: { role, content: [{ type: 'text', text }] } }
    : { id, timestamp, type: 'response_item', payload: { id, type: 'message', role, content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }] } };
  fs.appendFileSync(file, JSON.stringify(record) + '\n', { encoding: 'utf8', mode: 0o600 });
  report('changed');
}

function stopTask(reason = '本地测试已停止。') {
  if (!task) return;
  clearTimeout(task.timer);
  const requestId = task.id;
  task = null;
  append('assistant', reason + ' 没有操作任何 AI。', requestId + ':stopped');
  report('state', { status: 'stopped', requestId });
}

const input = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
input.on('line', (line) => {
  let request;
  try { request = JSON.parse(line); } catch { return report('error', { code: 'INVALID_JSON' }); }
  if (request.op === 'stop') return stopTask();
  if (request.op === 'shutdown') { stopTask('测试进程正在关闭。'); input.close(); return process.exit(0); }
  if (request.op !== 'send' || typeof request.text !== 'string' || typeof request.requestId !== 'string') return report('error', { code: 'INVALID_COMMAND' });
  if (task) return report('error', { code: 'BUSY', requestId: request.requestId });
  const { text, requestId } = request;
  append('user', text, requestId + ':user');
  report('state', { status: 'running', requestId });
  const timer = setTimeout(() => {
    if (!task || task.id !== requestId) return;
    task = null;
    const count = Array.from(text).length;
    const lines = text.split('\n').length;
    const digest = crypto.createHash('sha256').update(text).digest('hex').slice(0, 12);
    append('assistant', '本地测试进程已收到你的输入。\n\n字符数：' + count + '\n行数：' + lines + '\n内容校验：' + digest + '\n\n回显：\n' + text + '\n\n这条回复来自独立测试程序，没有调用 Claude 或 Codex。', requestId + ':assistant');
    report('state', { status: 'ready', requestId });
  }, 900);
  task = { id: requestId, timer };
});
input.on('close', () => { if (task) clearTimeout(task.timer); process.exit(0); });
report('ready', { pid: process.pid });

