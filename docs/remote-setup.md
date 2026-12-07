# 手机外网加密入口

本机工作台默认只监听 `127.0.0.1`。要在外网用手机访问，需要一台有公网 IPv4 的 VPS 做 TCP 中继，并启用电脑上的 HTTPS 网关。下文的 `203.0.113.10` 是文档专用示例地址，部署时换成自己的服务器地址（需要修改的位置见 [README](../README.md#远程访问可选)）。

## 连接结构

```text
手机 https://<公网IP>:4443
  → VPS 4443 / frps（TCP 透传，不解密）
  → Windows frpc
  → 127.0.0.1:43181（AImix HTTPS 网关、设备认证）
  → 127.0.0.1:43180（本机工作台）
  → 已绑定的 Claude Code 窗口或 Codex 原桌面

证书续签
  → VPS 80 / nginx，只转发该 IP 的 /.well-known/acme-challenge/
  → VPS 127.0.0.1:47080 → frpc → Windows 127.0.0.1:43182
```

frpc 通过 VPS 的 7000/TCP 建立双向 TLS 连接，frps 只允许 4443 和 47080 两条数据映射。手机在 4443 上直接与 Windows 网关完成 TLS 握手；网站证书私钥和 ACME 账号密钥都只保存在 Windows 上，中继只能看到连接时间、流量大小等元数据。

本机工作台和 HTTPS 网关始终监听 `127.0.0.1`。部署不需要修改 AI 的代理、DNS、TUN、系统路由、账号配置或原启动脚本，也不公开本机开发端口、RDP、SMB 或代理端口。

已配对设备的 HTTPS 连接在两次请求之间保留 35 秒，未配对的连接只保留 5 秒。每台设备同时最多 4 条实时流和 12 个普通请求，所有设备合计 48 个，超出时返回 429 `CONNECTION_LIMIT`。带内容哈希的脚本和样式可以被手机长期缓存；首页、接口、事件流和更新包始终不缓存，而且都需要设备凭据。

## 部署步骤

1. **生成中继凭据。** 先把 `tools/prepare-remote-relay.py` 里的 `IP` 改成自己的公网地址，然后在电脑上运行（需要带 `cryptography` 的 Python）：

   ```powershell
   python tools/prepare-remote-relay.py
   ```

   它在 `.aimix-local/remote/` 下生成私有中继 CA、服务端和客户端证书、`frpc.toml`，以及要上传到 VPS 的 `server-bundle/`。已有中继身份时拒绝覆盖。

2. **安装 VPS 中继。** 把 `server-bundle/` 的内容和 `deploy/aimix-frps.service` 上传到 VPS 的 `/root/aimix-relay-deploy/`，以 root 运行 `deploy/install-vps-relay.sh`。脚本下载固定版本的 frps，校验 SHA-256，先用 `frps verify` 检查配置，再安装为 systemd 服务。

3. **加固 VPS。** 先确认用独立密钥能登录现有 SSH 端口（脚本要求 `/root/.ssh/authorized_keys` 中有一把注释为 `aimix-vps-local` 的管理密钥），再运行 `deploy/harden-vps.sh <当前 SSH 端口>`。脚本关闭密码登录，配置 UFW，只开放 SSH、80、4443、7000 和 443（设 `AIMIX_KEEP_443=0` 可不开放 443），并拒绝外部访问 47080。它会核对 sshd 实际监听的端口和当前连接端口，避免把自己锁在防火墙外。证书续签还需要 VPS 上的 nginx 把该 IP 的 `/.well-known/acme-challenge/` 转发到 `127.0.0.1:47080`，这部分按自己的 nginx 配置添加。

4. **配置电脑端。** 把 `frpc.exe` 和 `lego.exe` 放进 `.aimix-local/remote/bin/`。参考 `gateway/config.example.json` 写 `.aimix-local/gateway/config.json`：`enabled` 设为 `true`，`publicOrigin` 写成 `https://<公网IP>:4443`（必须带端口，不能有路径或尾斜杠）。把 `tools/renew-ip-certificate.cjs` 里的 `PUBLIC_IP` 改成同一个地址，然后签发证书：

   ```powershell
   node tools/renew-ip-certificate.cjs
   ```

5. **安装后台任务**（PowerShell 7）：

   ```powershell
   .\tools\install-remote-tasks.ps1 -StartNow
   ```

6. **验收：** `node tools/verify-public-relay.cjs`。

## 日常连接手机

让 Windows 用户保持登录，电脑联网，不要睡眠或关机。在项目目录生成一次性配对链接：

```powershell
node tools/gateway-admin.cjs pair
```

链接和配对码 **10 分钟**内有效，只能成功使用一次。浏览器用户在自己的手机上打开链接，填写设备名称并提交；Android App 首次配对时把链接中 `#pair=` 后面的码粘贴到 App 的配对页。浏览器和 App 分别保存凭据，浏览器配对不会让 App 自动登录。不要把配对链接转发给别人。这里不需要输入 Claude 或 Codex 的账号密码。

网页收到链接后会清除地址片段里的配对码，填入表单但不自动提交。配对后该浏览器成为长期可信设备，直到主动退出或被撤销：浏览器保存 `__Host-` 前缀的 `HttpOnly`、`Secure`、`SameSite=Strict` Cookie，最长 400 天，并在每次认证加载工作台时刷新。设备库只保存令牌摘要和元信息，最多 8 台设备。网关或电脑重启不需要重新配对；清理网站数据、换浏览器或使用无痕窗口时需要重新配对。

配对后在侧栏选择 Codex 或已登记的 Claude 入口。工作台连接电脑上已绑定的原应用，每次操作前核对进程身份、输入框和请求编号。配对本身不会启动 AI。手机和电脑请不要同时向同一个 CLI 输入。

## 本机设备管理

| 项目目录中的命令 | 作用 |
| --- | --- |
| `node tools/gateway-admin.cjs status` | 查看网关、证书剩余时间、热重载及本机管理状态 |
| `node tools/gateway-admin.cjs pair` | 生成 10 分钟、一次性的配对链接 |
| `node tools/gateway-admin.cjs devices` | 查看已登记设备的 ID、名称与登记信息 |
| `node tools/gateway-admin.cjs download <设备ID>` | 为指定已配对设备签发 30 分钟、一次性的 APK 下载券 |
| `node tools/gateway-admin.cjs revoke <设备ID>` | 撤销指定设备，并关闭它现有的实时连接 |
| `node tools/gateway-admin.cjs revoke-all` | 撤销全部设备和尚未使用的配对码 |

CLI 通过只允许当前 Windows 用户和 SYSTEM 访问的本机命名管道管理网关，没有公网管理接口。经中继进来的请求也显示为 loopback，所以网关不会把 `127.0.0.1` 来源当作管理员。

手机页面的“退出此设备”只撤销当前设备、清除 Cookie 并关闭它的实时连接，不会停止 AI，也不会取消已提交的任务。设备配对不是项目级文件沙箱：AI 能访问哪些文件，仍取决于原进程自身的权限和设置。

配对码和下载券用途不同：配对码建立某个浏览器或 App 的信任；下载券只允许指定的已配对设备领取一次安装包。下载券过期不影响已有配对，重新签发即可，不需要 `revoke-all`。

## 后台运行与证书

后台任务用 `wscript` 和 `tools/run-remote-hidden.vbs` 隐藏启动：

- `AImix-Remote-Runtime`：Windows 用户登录后启动守护程序，检查本机工作台、网关和 frpc，异常退出后按退避恢复。
- `AImix-IP-Certificate-Renewal`：每 4 小时检查一次证书，登录后也会延迟检查一次；由 lego 按 ACME ARI 判断是否真正续期。

这两个任务运行在 Windows 用户的交互式会话里，**不是无需登录的系统服务**。电脑重启后要先登录；锁屏不影响，但睡眠、休眠或关机时无法远程使用。部署不会修改电源策略或自动登录设置。

Let's Encrypt 的 IP 证书使用 `shortlived` profile，有效期约 160 小时，续期必须一直正常。Windows 端核对新证书的公开信任链、IP SAN、有效期和私钥匹配后，才发布到 `.aimix-local/gateway/tls/`。网关每 30 秒检查证书变化，通过校验才热重载：已有连接继续使用，新握手使用新证书。失败时保留当前有效配置并记录错误；证书过期后网关停止服务，不会跳过 TLS 校验。[Let's Encrypt 说明](https://letsencrypt.org/2026/01/15/6day-and-ip-general-availability)

```powershell
Get-ScheduledTask -TaskName 'AImix-Remote-Runtime','AImix-IP-Certificate-Renewal' | Select-Object TaskName,State
node tools/gateway-admin.cjs status
node tools/renew-ip-certificate.cjs
```

手动检查同样遵循 ARI，不会重复申请。不要把测试证书加入系统或手机的信任库，也不要忽略浏览器的证书警告。

## 状态与排障

| 路径 | 内容 |
| --- | --- |
| `.aimix-local/gateway/config.json` | 网关配置；证书和私钥为 `.aimix-local/gateway/tls/` 下的普通文件 |
| `.aimix-local/remote/runtime-status.json` | 守护程序和三个本地组件的状态 |
| `.aimix-local/remote/renewal-status.json` | 最近一次证书检查、最近成功时间、到期时间和错误码 |
| `.aimix-local/remote/logs/` | 限量滚动的运行日志，不记录提示词或秘密 |

连接被拒绝时，先查本机任务和 frpc，再查 VPS 上的 `aimix-frps`；证书错误先看续期状态；401 通常是浏览器没有设备凭据，或设备已退出／被撤销；429 `CONNECTION_LIMIT` 表示同一设备并发连接超限，稍后会自行恢复；403 应检查实际访问地址及 Origin/CSRF，不要放宽校验。

## 验收工具

`node tools/verify-public-relay.cjs` 固定访问配置的公网地址，使用正常 CA 和 IP 身份校验，创建临时测试设备，只向自建的 `lab-claude` fixture 发送一条测试消息，核对 SSE、回执、防重和重连补读，最后只撤销本轮的测试设备。它不会向真实的 Claude 或 Codex 对话发送内容，也不会启动、关闭或停止真实 AI。

设备撤销或过期会关闭已有 SSE；手机上传请求时，网关在转发前再次核验身份。断线、锁屏恢复和后台恢复只补读状态，不自动重放发送或停止。配对或写操作结果未知时，先检查状态，不要重复提交。
