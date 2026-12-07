# AImix

> **English summary.** AImix is a phone-first workbench for AI coding agents that keep running on your own Windows PC. Claude Code (CLI windows) and the Codex desktop app stay exactly where they are, with their own accounts, proxies and network; from a phone browser, a PWA or the bundled Android app you can read conversations and tool activity, send messages, interrupt a turn, answer the agent's questions and hand a task from one agent to another. Every write is checked against the original process identity, session and input box first; when an outcome is unknown, AImix stops and asks you to verify instead of retrying. Optional remote access goes through a self-hosted HTTPS gateway with device pairing; TLS terminates on the PC, so the relay only forwards encrypted bytes. The documentation and UI are in Chinese.

AImix 是面向手机的本机 AI 工作台。Claude Code（CLI）和 Codex 桌面版照常在你自己的 Windows 电脑上运行，手机通过网页、PWA 或 Android App 查看对话和工具活动、发送消息、中断任务、回答 AI 的提问，也可以把任务从一个 AI 转交给另一个 AI。

AImix 不替换、不重启、也不重新包装原来的 AI 进程，不改它们的账号、代理和网络。每次写操作前都核对原进程身份、会话和输入框；结果不明时停下来等你核对，不自动重发。

当前版本：0.21.22（Android versionCode 74）。

## 功能

- **Codex 原桌面**：对话目录与正文、新建对话、发送和工作中追加、按回合精确停止、在手机上回答 Codex 的结构化问题、只读查看账号额度。
- **Claude Code CLI**：逐窗口绑定原进程（PID、创建时间、程序路径、配置目录、会话登记和全部控制台成员）；单行发送、Escape 中断、`/usage` 额度、`/effort` 思考强度、`/cd` 切换项目、`/resume` 恢复已关闭的会话；回答 `AskUserQuestion` 提问，包括只出现在终端里的提问向导；只读查看终端当前可见文字。
- **多窗口**：同一账号的多个 CLI 窗口分别列出、分别控制，可以单独关闭某一个窗口。
- **应用开关**：通过已登记的桌面快捷方式启动、显示窗口、彻底关闭；新建会话时可选桌面上的项目或账号默认项目。
- **任务转交**：在 Claude 和 Codex 之间转交任务，自动生成交接摘要（最近消息、工具活动、改动过的文件、git 状态和最近提交）。
- **手机阅读**：暗色界面、侧栏手势、历史分页、草稿按会话保存、断线只补读不重放、Markdown／代码／表格安全渲染、一键复制原文。
- **远程访问（可选）**：独立 HTTPS 网关，设备一次性配对、Cookie 加双 CSRF、SSE 实时流；配合 frp TCP 透传，TLS 在电脑端终止。
- **Android App**：WebView 外壳，带原生在线更新（核对大小、SHA-256、包名、版本号和签名后才交给系统安装器）和任务完成／需要回答时的通知。

## 架构

```text
手机浏览器 / PWA / Android App
    │ HTTPS（可选：公网 VPS 上的 frps 只做 TCP 透传）
    ▼
gateway/  HTTPS 网关 127.0.0.1:43181 —— 设备配对、Cookie、双 CSRF、SSE、限流
    │ 只转发白名单路由
    ▼
bridge/   本机工作台 127.0.0.1:43180 —— 会话读取、控制器、防重回执、未决操作
    │ 精确的进程身份
    ▼
bridge/native/  Python + ctypes 原生助手 —— Win32 控制台附着、UI Automation、命名管道
    │
    ▼
原 Claude Code 窗口 / 原 Codex 桌面（保持各自的账号、代理和网络）
```

- 本机服务和网关都只监听 `127.0.0.1`。HTTP 接口不接受任意 PID、可执行文件、会话路径或命令。
- 每个写操作先用请求编号持久登记；同一编号只执行一次，服务重启后也不会再次输入。
- 发送、停止的结果分阶段确认（已入队 → 原会话出现记录 → 回合结束）；不确定时保留草稿并暂停输入，由用户核对后解除。

## 运行环境

- Windows 10 / 11。原生控制依赖 Win32 控制台 API、UI Automation 和命名管道。
- Node.js 22 及以上。项目没有 npm 依赖。
- Python 3（原生助手只用标准库和 ctypes）。生成中继证书和构建 Android 安装包时另需 `cryptography`。
- PowerShell 7（启动器脚本）。
- 远程访问（可选）：一台有公网 IPv4 的 Linux VPS、[frp](https://github.com/fatedier/frp) v0.71.x、ACME 客户端 [lego](https://github.com/go-acme/lego)。
- 构建 Android App（可选）：Android SDK 36、Build Tools 36.1.0、Android Studio 自带的 JBR。

## 快速开始

```powershell
npm start      # 本机工作台：http://127.0.0.1:43180/ ，只监听 loopback
npm test       # 全量自动化测试
```

也可以运行 `Start-AImix.ps1`。关闭 AImix 只结束它自己的服务，不会关闭 Claude 或 Codex。

用浏览器直接打开 `index.html`（`file://`）是离线演示，内容都是内置样例，不连接任何后台。

## 接入自己的 AI 环境

AImix 不会自己寻找 AI 进程。每个入口都要在本机显式登记，登记只写入被 Git 忽略的 `.aimix-local/`。下面的工具默认只做预检，确认输出后在同样的参数后面加 `--apply` 才会保存。

1. **定义 Claude 入口。** 账号入口写在 `bridge/claude-profile.cjs`。仓库里的示例是两套独立安装的 Claude Code：`claude-xx`（显示为「XX 专线」，安装目录 `%LOCALAPPDATA%\ClaudeCode-XX-Independent`）和 `claude-line02`（「专线 02」，`ClaudeCode-Line02-Independent`）。每套目录下有 `bin\claude.exe` 和 `profile\config`。请按自己的安装方式修改名称和目录。
2. **预配置 CLI**（未运行时也能从手机启动）：

   ```powershell
   node tools/configure-claude-preset.cjs --profile claude-xx --exe <claude.exe 完整路径> --config-dir <配置目录> --python <python.exe> --default-path <默认项目目录>
   ```

3. **登记桌面快捷方式**（应用开关使用）：

   ```powershell
   node tools/configure-app-lifecycle.cjs --profile <claude-xx|claude-line02|codex-desktop> --shortcut <桌面上的 .lnk> --exe <AI 程序> --python <python.exe> [--default-project <默认目录>] [--project-argument -ProjectPath]
   ```

   快捷方式必须用 PowerShell 启动脚本。AImix 记录快捷方式和启动脚本的 SHA-256，文件变化后拒绝启动。若要让启动器支持 `-ProjectPath`，可参考 `tools/Upgrade-XXProjectLauncher.ps1`，并把核对过的启动器摘要写进 `tools/xx-project-launcher-hashes.json`（仓库里是全零占位值）。

4. **绑定已运行的 Claude 窗口**：

   ```powershell
   node tools/bind-claude-control.cjs --profile claude-xx --pid <PID> --exe <claude.exe> --config-dir <配置目录> --session-file <会话 JSONL> --console-pids <全部控制台成员 PID，逗号分隔>
   ```

5. **绑定 Codex 桌面**（在 Codex 自己的执行环境里运行，管道和调用方会话从环境变量读取）：

   ```powershell
   node tools/bind-codex-desktop.cjs --pid <桌面 PID> --exe <桌面程序绝对路径>
   node tools/configure-codex-workspace.cjs --thread <聊天 UUID> [--unlock]
   ```

保存绑定后只需重启 AImix 自己的服务，不用重启 AI。细节见 [Claude 原进程控制](docs/pal-control.md)、[Codex 原桌面控制](docs/codex-desktop-control.md) 和 [应用开关](docs/app-lifecycle.md)。

## 远程访问（可选）

结构是「手机 → VPS 上的 frps（只做 TCP 透传）→ 电脑上的 frpc → AImix HTTPS 网关」。网站证书和私钥只放在电脑上，中继看不到明文。部署步骤见 [手机外网加密入口](docs/remote-setup.md)，VPS 脚本在 `deploy/`。

**部署前先替换示例地址。** 仓库中的 `203.0.113.x` 是 RFC 5737 保留的文档专用地址，不对应任何真实主机。当前示例入口为 `https://203.0.113.10:4443`，出现在这些位置：

| 位置 | 内容 |
| --- | --- |
| `release.json` | `publicOrigin` 和迁移用的旧地址 |
| `android/app/src/main/java/com/aimix/mobile/UrlPolicy.java` | App 信任的主机 |
| `android/app/src/main/java/com/aimix/mobile/OriginMigrationPolicy.java`、`android/app/src/main/assets/origin-migration.js` | 从旧地址迁移配对和草稿 |
| `tools/renew-ip-certificate.cjs` | `PUBLIC_IP`，IP 证书的签发和续期 |
| `tools/prepare-remote-relay.py` | `IP`，生成 frp 配置 |
| `.aimix-local/gateway/config.json` | 网关的 `publicOrigin`，参考 `gateway/config.example.json`（默认关闭） |

`tests/release-manifest.test.cjs` 会检查 `release.json` 与 Android 代码中的地址是否一致。

配对与设备管理：

```powershell
npm run gateway            # 启动网关（需先完成 .aimix-local/gateway/config.json）
npm run gateway:pair       # 生成 10 分钟有效的一次性配对链接
npm run gateway:status     # 网关、证书和热重载状态
node tools/gateway-admin.cjs devices | revoke <设备ID> | revoke-all
```

## Android App

源码在 `android/`。签名身份第一次构建时生成在 `.aimix-local/android/signing/`，不入库，请自行离线备份；丢失后已安装的 App 无法再覆盖升级。

```powershell
npm run release:version -- <x.y.z> <versionCode>   # 一次改齐 release.json、package.json、Gradle 和清单
python tools/build-android.py
python tools/publish-android-release.py <x.y.z>
```

详见 [Android App](docs/android-app.md) 和 [网页主屏幕入口](docs/mobile-install.md)。

## 安全边界

- 只控制明确登记、身份一致的原进程。身份、会话或控制台成员变化时停止读取和输入，不寻找“最新进程”，也不启动替代程序。
- 发送前核对原输入框为空；有草稿、建议或布局无法确认时拒绝输入，不清空原文。
- 未知结果不自动重试。页面提供“我已核对记录，继续操作”，它只解除阻塞，不重发旧请求。
- 远程网关不把 loopback 来源当作管理员；配对码、设备列表和撤销只能在本机命令行操作。
- 不修改 AI 的代理、DNS、TUN、系统路由、账号配置或原启动脚本。

## 测试

```powershell
npm test                                                  # 全部测试
node --test --test-concurrency=1 tests/*.test.cjs         # 串行运行，结果最稳定
npm run test:control                                      # Claude 控制相关
npm run test:gateway                                      # 网关相关
```

测试使用合成会话、临时目录、回环端口和本项目新建的隐藏假控制台，不调用模型，也不读取真实账号。部分测试需要 Windows、PowerShell 7 和可用的 Python，可用环境变量 `AIMIX_TEST_PYTHON` 指定解释器。Android 策略测试在 `android/tests/`。

## 目录

| 目录 | 内容 |
| --- | --- |
| `bridge/` | 本机工作台服务、会话读取、Claude 与 Codex 控制器、任务转交 |
| `bridge/native/` | Windows 原生助手（Python + ctypes），说明见 [bridge/native/README.md](bridge/native/README.md) |
| `gateway/` | 可选的 HTTPS 网关和配对页 |
| `src/`、`index.html` | 手机工作台前端 |
| `android/` | Android App |
| `deploy/` | VPS 中继安装和加固脚本 |
| `tools/` | 绑定、配置、证书续期、发布和验收工具 |
| `tests/` | 自动化测试 |
| `docs/` | 设计与使用文档 |
| `界面定稿-ChatGPT暗色/` | 冻结的视觉参考快照，运行时不加载，见 [DESIGN.md](DESIGN.md) |

## 文档

- [界面规范](DESIGN.md)
- [Claude 原进程控制](docs/pal-control.md)
- [Codex 原桌面控制与重绑](docs/codex-desktop-control.md)
- [应用启动、关闭与 CLI 预配置](docs/app-lifecycle.md)
- [任务转交](docs/task-transfer-plan.md)
- [手机外网加密入口](docs/remote-setup.md)
- [Android App](docs/android-app.md)
- [网页主屏幕入口与 PWA](docs/mobile-install.md)
- [Windows 原生协议](bridge/native/README.md)
