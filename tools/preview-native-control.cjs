'use strict';

// A disposable, separately hosted browser fixture. Never loads real bindings.
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { pythonArgs } = require('../bridge/native-runner.cjs');
const { createBridgeServer } = require('../bridge/server.cjs');
const { PalControlSession } = require('../bridge/pal-control-session.cjs');
const PROJECT = path.resolve(__dirname, '..');
const ROOT = path.join(PROJECT, 'tests', '.tmp');
const PYTHON = process.env.AIMIX_TEST_PYTHON || require('node:path').join(require('node:os').homedir(), 'miniconda3', 'python.exe');
let directory, app, shutdownPromise, expiry;
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

async function shutdown() {
  if (shutdownPromise) return shutdownPromise;
  shutdownPromise = (async () => {
    clearTimeout(expiry);
    await app?.close();
    if (!directory) return;
    await fs.writeFile(path.join(directory, 'stop'), 'stop this preview fixture');
    for (let attempt = 0; attempt < 100; attempt++) {
      if (await fs.stat(path.join(directory, 'stopped.json')).then(() => true, () => false)) break;
      await pause(30);
    }
    const resolved = await fs.realpath(directory);
    const relative = path.relative(await fs.realpath(ROOT), resolved);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative) || !path.basename(resolved).startsWith('native-preview-')) throw new Error('Unsafe fixture cleanup target');
    await fs.rm(resolved, { recursive: true, force: true });
  })();
  return shutdownPromise;
}

async function start() {
  if (process.platform !== 'win32') throw new Error('Windows fixture preview only');
  await fs.mkdir(ROOT, { recursive: true });
  directory = await fs.mkdtemp(path.join(ROOT, 'native-preview-'));
  await fs.mkdir(path.join(directory, '.aimix-local'));
  await fs.cp(path.join(PROJECT, 'src'), path.join(directory, 'src'), { recursive: true });
  await fs.cp(path.join(PROJECT, 'assets'), path.join(directory, 'assets'), { recursive: true });
  for (const file of ['manifest.webmanifest', 'sw.js', 'offline.html']) await fs.copyFile(path.join(PROJECT, file), path.join(directory, file));
  const html = (await fs.readFile(path.join(PROJECT, 'index.html'), 'utf8')).replace(/<title>[^<]*<\/title>/, '<title>AImix · 独立控制台验收（不是 AI）</title>');
  await fs.writeFile(path.join(directory, 'index.html'), html);
  const uuid = crypto.randomUUID();
  const launch = spawnSync(PYTHON, ['-B', path.join(PROJECT, 'bridge', 'native', 'fixture_console.py'), '--launch', '--directory', directory,
    '--session-id', uuid, '--reply-delay', '8', '--duration', '900'], { encoding: 'utf8', windowsHide: true, timeout: 5000, cwd: PROJECT });
  if (launch.status !== 0) throw new Error('Owned console fixture did not launch');
  const launched = JSON.parse(launch.stdout);
  let fixture;
  for (let attempt = 0; attempt < 100 && !fixture; attempt++) {
    fixture = await fs.readFile(path.join(directory, 'ready.json'), 'utf8').then(JSON.parse, () => null);
    if (!fixture) await pause(30);
  }
  if (!fixture?.fixture || fixture.pid !== launched.pid) throw new Error('Owned fixture identity unavailable');
  const binding = { profileId: 'pal-cli-lab', phase: 'read-only', pid: fixture.pid, createdAt: fixture.expectedCreatedAt,
    executable: fixture.expectedExe, configDir: fixture.configDir, sessionFile: fixture.sessionFile, sessionId: uuid };
  const readSources = [{ id: 'pal-cli-lab', provider: 'claude', mode: 'read-only', pythonPath: PYTHON, binding }];
  const controlSources = [{ id: 'pal-cli-lab', mode: 'console-input', binding, approvedConsolePids: fixture.consolePids }];
  app = createBridgeServer({ projectRoot: directory, directory: path.join(directory, '.aimix-lab', 'run'), readSources, controlSources,
    createControlSession: (selected, options) => new PalControlSession(selected, { ...options, label: '独立控制台验收 · 不是 AI',
      invokeNative: async request => {
        if (request.pid !== fixture.pid || request.expectedExe !== fixture.expectedExe || request.expectedCreatedAt !== fixture.expectedCreatedAt) throw new Error('Fixture binding mismatch');
        const result = spawnSync(PYTHON, pythonArgs(path.join(PROJECT, 'bridge', 'native', 'console_bridge.py')),
          { input: JSON.stringify(request) + '\n', encoding: 'utf8', windowsHide: true, timeout: 5000, cwd: PROJECT });
        if (result.status !== 0) throw new Error('Fixture operation failed');
        return JSON.parse(result.stdout);
      }
    })
  });
  // 43182 is reserved for the production ACME HTTP-01 relay. The preview must
  // remain on a separate loopback port and must never become that public target.
  const origin = await app.listen(43183);
  process.stdout.write('独立控制台验收（非 AI，无真实绑定）：' + origin + '\n');
  process.stdout.write('15 分钟自动关闭；Ctrl+C 仅关闭本次测试服务与自建假控制台。\n');
  expiry = setTimeout(() => { void shutdown(); }, 14 * 60 * 1000);
}

process.once('SIGINT', () => { void shutdown(); });
process.once('SIGTERM', () => { void shutdown(); });
void start().catch(async error => { process.stderr.write(error.message + '\n'); await shutdown(); process.exitCode = 1; });
