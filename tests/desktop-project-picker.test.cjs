'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const os = require('node:os');
const fs = require('node:fs/promises');
const path = require('node:path');
const { promisify } = require('node:util');
const { execFile } = require('node:child_process');
const { randomUUID } = require('node:crypto');

const run = promisify(execFile);
const onWindows = { skip: process.platform !== 'win32', timeout: 30000 };
const tools = path.resolve(__dirname, '../tools');
function powershell(command, env = {}) {
  return run(path.join(process.env.ProgramFiles, 'PowerShell', '7', 'pwsh.exe'),
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', "$ErrorActionPreference = 'Stop'\n" + command],
    { cwd: tools, env: { ...process.env, ...env }, windowsHide: true, timeout: 25000 });
}

test('Windows picker starts only the selected XX folder or default', onWindows, async t => {
  const id = 'claude-xx';
  const instanceId = randomUUID(), csrfToken = 'p'.repeat(43), folder = '中文 项目 & ①', posts = [];
  let optionsRead = 0;
  const service = http.createServer(async (request, response) => {
    let result;
    if (request.url === '/api/apps/' + id + '/start-options') {
      optionsRead++;
      result = { id, instanceId, desktopFolders: [folder], defaultProjectPath: 'C:\\Owned\\projects',
        projectSelection: 'existing-desktop', canCreate: false };
    } else if (request.url === '/api/bootstrap?snapshot=1') {
      result = { instanceId: optionsRead === 4 ? randomUUID() : instanceId, csrfToken };
    } else if (request.url === '/api/apps') {
      result = { instanceId, applications: [{ id, canStart: true }] };
    } else if (request.method === 'POST' && request.url === '/api/apps/' + id + '/start') {
      let body = '';
      request.setEncoding('utf8');
      for await (const chunk of request) body += chunk;
      const payload = JSON.parse(body);
      posts.push({ payload, csrf: request.headers['x-aimix-csrf'], origin: request.headers.origin });
      result = { instanceId, requestId: payload.requestId, application: { id }, action: 'start', code: 'APP_STARTING' };
    } else { response.writeHead(404); response.end(); return; }
    response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    response.end(JSON.stringify(result));
  });
  await new Promise(resolve => service.listen(0, '127.0.0.1', resolve));
  t.after(() => { service.closeAllConnections(); return new Promise(resolve => service.close(resolve)); });
  const origin = 'http://127.0.0.1:' + service.address().port;
  await powershell([
    ". './Select-ClaudeProject.ps1' -Account claude-xx",
    '$script:aimixBridgeOrigin = $env:PICKER_TEST_ORIGIN',
    '$options = Get-AImixProjectOptions',
    'Start-AImixSelectedProject $options $env:PICKER_TEST_FOLDER',
    "Start-AImixSelectedProject (Get-AImixProjectOptions) ''",
    "$blocked = $false; try { Start-AImixSelectedProject (Get-AImixProjectOptions) '../wrong' } catch { $blocked = $true }",
    "if (!$blocked) { throw 'unlisted folder accepted' }",
    "$blocked = $false; try { Start-AImixSelectedProject (Get-AImixProjectOptions) '' } catch { $blocked = $true }",
    "if (!$blocked) { throw 'changed instance accepted' }",
    "$options.id = 'pal-cli-lab'",
    "$blocked = $false; try { Start-AImixSelectedProject $options '' } catch { $blocked = $true }",
    "if (!$blocked) { throw 'cross-account options accepted' }",
  ].join('\n'), { PICKER_TEST_ORIGIN: origin, PICKER_TEST_FOLDER: folder });
  assert.deepEqual(posts.map(item => item.payload.project), [{ mode: 'existing-desktop', name: folder }, { mode: 'default' }]);
  assert.equal(new Set(posts.map(item => item.payload.requestId)).size, 2);
  for (const item of posts) {
    assert.equal(item.csrf, csrfToken);
    assert.equal(item.origin, origin);
    assert.equal(item.payload.trustSelectedProject, true);
  }
});

test('retired shortcuts with no explicit account exit before opening the picker', onWindows, async () => {
  await assert.rejects(powershell("& './Select-ClaudeProject.ps1'; exit $LASTEXITCODE"), { code: 2 });
});

test('desktop shortcut installs once in a fixture and preserves a same-name foreign shortcut', onWindows, async t => {
  const desktop = await fs.mkdtemp(path.join(os.tmpdir(), 'aimix-project-picker-'));
  t.after(() => fs.rm(desktop, { recursive: true, force: true }));
  await powershell([
    ". './Install-ClaudeProjectShortcut.ps1'",
    "$shell = New-Object -ComObject WScript.Shell",
    "$xxOriginal = Join-Path $env:PICKER_TEST_DESKTOP 'XX 专线 · Claude Code.lnk'",
    '$xxPrior = $shell.CreateShortcut($xxOriginal); $xxPrior.TargetPath = (Get-Process -Id $PID).Path',
    '$xxPrior.IconLocation = (Join-Path $env:SystemRoot "System32\\shell32.dll") + ",7"; $xxPrior.Save()',
    '$xxOriginalHash = (Get-FileHash -LiteralPath $xxOriginal).Hash',
    '$installed = Install-AImixProjectShortcut $env:PICKER_TEST_DESKTOP',
    '$hash = (Get-FileHash -LiteralPath $installed).Hash',
    '$link = $shell.CreateShortcut($installed)',
    "if ($link.Arguments -notlike '*-STA -WindowStyle Hidden -File *Select-ClaudeProject.ps1* -Account claude-xx' -or $link.IconLocation -ne $xxPrior.IconLocation) { throw 'incorrect XX launcher' }",
    '$second = Install-AImixProjectShortcut $env:PICKER_TEST_DESKTOP',
    "if ($installed -cne $second -or (Get-FileHash -LiteralPath $second).Hash -cne $hash) { throw 'second install changed shortcut' }",
    "$xx = Install-AImixProjectShortcut $env:PICKER_TEST_DESKTOP 'claude-xx'",
    "if ($xx -cne $installed -or (Get-FileHash -LiteralPath $xx).Hash -cne $hash) { throw 'explicit XX install changed shortcut' }",
    "$blocked = $false; try { Install-AImixProjectShortcut $env:PICKER_TEST_DESKTOP 'pal-cli-lab' } catch { $blocked = $true }",
    "if (!$blocked) { throw 'retired Pal shortcut installation accepted' }",
    "$blocked = $false; try { . './Select-ClaudeProject.ps1' -Account 'pal-cli-lab' } catch { $blocked = $true }",
    "if (!$blocked) { throw 'retired Pal picker accepted' }",
    "if ((Get-FileHash -LiteralPath $xxOriginal).Hash -cne $xxOriginalHash) { throw 'original XX shortcut changed' }",
    "$link.Arguments = '-NoProfile'; $link.Save(); $foreignHash = (Get-FileHash -LiteralPath $installed).Hash",
    "$blocked = $false; try { Install-AImixProjectShortcut $env:PICKER_TEST_DESKTOP } catch { $blocked = $true }",
    "if (!$blocked -or (Get-FileHash -LiteralPath $installed).Hash -cne $foreignHash) { throw 'shortcut collision overwritten' }",
  ].join('\n'), { PICKER_TEST_DESKTOP: desktop });
  assert.deepEqual((await fs.readdir(desktop)).sort(), ['XX 专线 · Claude Code.lnk', 'XX 专线 · Claude Code（选项目）.lnk'].sort());
});

test('专线 02 gets its own picker and desktop shortcut through the same bridge routes', onWindows, async t => {
  const id = 'claude-line02', instanceId = randomUUID(), csrfToken = 'q'.repeat(43), posts = [];
  const service = http.createServer(async (request, response) => {
    let result;
    if (request.url === '/api/apps/' + id + '/start-options') result = { id, instanceId, desktopFolders: ['项目'], defaultProjectPath: 'C:\Owned\line02', projectSelection: 'existing-desktop', canCreate: false };
    else if (request.url === '/api/bootstrap?snapshot=1') result = { instanceId, csrfToken };
    else if (request.url === '/api/apps') result = { instanceId, applications: [{ id, canStart: true }] };
    else if (request.method === 'POST' && request.url === '/api/apps/' + id + '/start') {
      let body = ''; request.setEncoding('utf8'); for await (const chunk of request) body += chunk;
      const payload = JSON.parse(body); posts.push(payload);
      result = { instanceId, requestId: payload.requestId, application: { id }, action: 'start', code: 'APP_STARTING' };
    } else { response.writeHead(404); response.end(); return; }
    response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' }); response.end(JSON.stringify(result));
  });
  await new Promise(resolve => service.listen(0, '127.0.0.1', resolve));
  t.after(() => { service.closeAllConnections(); return new Promise(resolve => service.close(resolve)); });
  const desktop = await fs.mkdtemp(path.join(os.tmpdir(), 'aimix-project-picker-'));
  t.after(() => fs.rm(desktop, { recursive: true, force: true }));
  await powershell([
    ". './Select-ClaudeProject.ps1' -Account claude-line02",
    "if ($script:pickerLabel -cne '专线 02') { throw 'wrong label' }",
    '$script:aimixBridgeOrigin = $env:PICKER_TEST_ORIGIN',
    "Start-AImixSelectedProject (Get-AImixProjectOptions) '项目'",
    ". './Install-ClaudeProjectShortcut.ps1'",
    "$shell = New-Object -ComObject WScript.Shell",
    "$original = Join-Path $env:PICKER_TEST_DESKTOP '专线 02 · Claude Code.lnk'",
    '$prior = $shell.CreateShortcut($original); $prior.TargetPath = (Get-Process -Id $PID).Path',
    '$prior.IconLocation = (Join-Path $env:SystemRoot "System32\shell32.dll") + ",12"; $prior.Save()',
    "$installed = Install-AImixProjectShortcut $env:PICKER_TEST_DESKTOP 'claude-line02'",
    '$link = $shell.CreateShortcut($installed)',
    "if ($link.Arguments -notlike '*-File *Select-ClaudeProject.ps1* -Account claude-line02' -or $link.IconLocation -ne $prior.IconLocation) { throw 'incorrect 专线 02 launcher' }",
  ].join('\n'), { PICKER_TEST_ORIGIN: 'http://127.0.0.1:' + service.address().port, PICKER_TEST_DESKTOP: desktop });
  assert.deepEqual(posts.map(item => item.project), [{ mode: 'existing-desktop', name: '项目' }]);
  assert.deepEqual((await fs.readdir(desktop)).sort(), ['专线 02 · Claude Code.lnk', '专线 02 · Claude Code（选项目）.lnk'].sort());
});
