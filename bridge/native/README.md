# 指定 Windows 控制台适配器

0.11.0 补充：`members` 仅读取指定原进程控制台成员；`check-editor` 是明确的可写准备动作，只用于发送/本地命令/项目切换前检查。普通空框不发键；标准 Try 占位候选在核对默认键配置、会话空闲、身份及成员后使用 Ctrl+E/A 区分真实编辑状态，不输入文本或 Return。GET、screen、普通 probe 不调用它。

本目录另有 `lifecycle_bridge.py`、`start_shortcut.ps1` 和快捷方式检查程序，仅由固定应用配置调用。真实启动通过原 LNK，使用原 PowerShell链并正常显示；Classic Console/ConPTY 窗口恢复不扩展进程关闭权限。它们不复刻代理环境、不启动另一份 AI 服务。[应用开关说明](../../docs/app-lifecycle.md)

此模块是严格按进程身份调用的底层适配器。0.10.0 上层通过 `ClaudeDirectControlSession` 对明确绑定的 Pal / Moss 提供直接单行发送、单次 Escape 请求、只读文字快照和未知结果核对恢复，无启用、owner token 或租约。HTTP 不接受任意 PID、会话日志路径或 helper 操作；项目目录有独立的检查与选择接口。日常自动化测试只使用本项目新建的假控制台。

Codex 使用独立的原桌面应用管道，见 [Codex 控制说明](../../docs/codex-desktop-control.md)，不使用本控制台输入协议。

使用 Python 标准库和 ctypes，没有 shell、SDK、SendInput、进程发现、重启、resume、日志扫描或网络调用。`fixture_console.py` 创建隐藏的新控制台，记录数字输入事件；启用会话模拟时另写合成 JSONL，绝不执行输入。它只写本项目 `tests/.tmp/` 下已存在的测试子目录，默认 60 秒退出，可用 `--duration 10..3600` 明确指定时长；17 分钟持续验收使用 1500 秒上限，并在结束时通过本次 fixture 的 stop 文件提前收尾。

## 协议

`probe/send` 可携带 `requireEmptyInput:true`，在完整可见区域检查 Claude 输入框边框、空内容和光标，无法确认时零输入拒绝。关闭额度面板的 `stop` 必须携带 `requireUsagePanel:true`，在同次附着、Escape 写入前核对 Usage 标签、焦点和退出提示；普通任务中断不使用该字段。HTTP 层分别记录任务中断和本地面板关闭，不能把后者报告成模型任务停止。

`/usage` 和 `/cd` 均由上层固定命令流程生成。原生 helper 不查询额度服务器、不调用模型、不更改工作目录；这些动作由原 Claude 在其原环境里处理。项目切换的配置预检、日志迁移和 AImix 绑定提交位于 `claude-projects.cjs`、`claude-direct-control-session.cjs` 和 `transcripts.cjs`。

`console_bridge.py` 从 stdin 读取一行 UTF-8 JSON，在原 stdout 管道返回一行 JSON。成功退出码 0，拒绝/无法确认时为 2；输出管道部分写入无法完成、断管或零进度时退出码为 3。输出采用有界 write-all，补写剩余字节而不重做原生操作，也不追加第二份回执或把屏幕正文写入 stderr。对输入操作，退出码 3 必须视为结果未知，不能自动重试。

只读身份查询使用 `identify`，必须给出明确 PID 和预期程序绝对路径：

```json
{"operation":"identify","pid":1234,"expectedExe":"C:\\path\\python.exe"}
```

它只调用指定进程的 `OpenProcess`、活性核对、`QueryFullProcessImageNameW`、`GetProcessTimes`，然后关闭句柄。**不调用 FreeConsole、AttachConsole 或 GetConsoleProcessList，不读屏幕，不读取或写入控制台输入。**成功返回 `code:"IDENTIFY_OK"`、`pid`、`exe`、`createdAt`，并提供同值的 `identity:{exe,createdAt}`。`expectedCreatedAt` 可以省略；如果传入，则必须是有效 FILETIME 字符串且完全匹配。指定 PID 不存在、已退出或路径不匹配均拒绝；不会搜索其它进程。该操作只创建身份快照，不构成真实账号接入授权。

以下 `probe`、`screen`、`send` 和 `stop` 仍必须提供精确创建时间：

```json
{"operation":"probe","pid":1234,"expectedExe":"C:\\path\\python.exe","expectedCreatedAt":"134000000000000000","approvedConsolePids":[1234]}
```

`send` 使用相同绑定，增加 `text` 与布尔 `submit`。`expectedCreatedAt` 是 `GetProcessTimes` 返回的原始 Windows FILETIME 十进制字符串，不是 ISO 时间或 JS 数字。必须按精确创建时间比较，避免 PID 复用。`approvedConsolePids` 缺省只允许目标自身；附着 helper 自己不计入列表。成员必须完全一致，新增或消失成员均拒绝。

普通 `probe` 只核对给定目标，短暂附着控制台读取成员列表，不读取屏幕或输入内容。拒绝身份不匹配、无控制台、退出及控制台成员变化。

### 原 CLI 输入框保护

`probe` / `send` 可使用布尔字段 `requireEmptyInput:true`；其他操作不得提供此字段。0.10.0 真实 Claude 上层在发送准备阶段用此选项预检，并在最终 `send` 再次核对。守卫只读当前可见窗口的字符和光标，识别光标所在的完整 Claude 输入框，不读取输入队列、不清空草稿、不移动光标。

核对要求输入框上下边界完整、当前提示符和空输入起点可识别，框内无草稿、建议或额外文本。窗口裁剪、未知布局、光标位置异常返回 `INPUT_READINESS_UNKNOWN`；已有草稿或建议返回 `INPUT_NOT_EMPTY`。拒绝发生在写入前。守卫内部使用较大的有界文字读取范围（最多 1024 列×256 行）以核对输入框，不把这一内部内容通过 `probe` 返回给网页；公开 `screen` 仍使用下述 240×100 范围。

成功的 guarded `probe` 返回 `emptyInputVerified:true`。这并不把最后检查到写入之间的并发编辑变成原子操作，电脑与手机仍不应同时输入。未知 CLI 版本或布局不得通过关闭守卫来“修好”真实控制。

### 当前可见终端文字

`screen` 使用相同的精确绑定，不接受 `text` 或 `submit`。在读取前后核对原进程及控制台成员，只以 `GENERIC_READ` 打开 `CONOUT$`，读取 `GetConsoleScreenBufferInfo` 描述的当前可见窗口；不读取整个滚动缓冲区、不读取日志文件或隐藏内容。

成功返回 `SCREEN_CAPTURED` 和 `screen:{text,columns,rows,clipped,cursor}`。矩形从可见窗口左上角开始，最多 240 列、100 行、24000 个 UTF-16 单元；行之间额外保留 LF，因此 text 最多 24099 个 UTF-16 单元。每行右侧空格省略，保留可见行数。cursor 为裁剪矩形内的 0-based `{x,y}`，不在矩形中时为 `null`；clipped 表示窗口超出返回矩形。

实现组合 `ReadConsoleOutputCharacterW` 与 `ReadConsoleOutputW` 的 `CHAR_INFO`：以矩形单元的宽字符标志去掉 CJK 重复尾格，同时先保留 UTF-16 代理对；孤立代理项替换为 U+FFFD。控制字符变成空格，不解释 ANSI/OSC。上层只能用纯文本 `<pre>` 展示，不能自动执行、渲染 Markdown 或把内容变成活动链接。

已在本机新建假控制台确认一个平台限制：通过正常 `WriteConsoleW` 写入 `😀` 后，两种经典读取 API 都可能只提供 U+FFFD；只在自己的假控制台切换 UTF-8 代码页作对照仍会出现此结果。helper 如实保留替代字符，不能推测原 emoji。若字符 API 实际提供完整代理对而 CHAR_INFO 只提供对应替代字符，则保留真实读取到的 Unicode。不得为读取真实 CLI 去改变其代码页、字体、模式或内容。结构化 JSONL 会话的 emoji 收发测试仍保持原样；终端文字快照不具备同等保真保证。[微软对应 API 限制记录](https://github.com/microsoft/terminal/issues/10810)、[字符读取行为记录](https://github.com/microsoft/terminal/issues/18748)

此操作不调用输入写入、清空、光标移动、模式设置或按键扫描码映射；只关闭 helper 自己的输出句柄并解除自身附着。它不是像素窗口捕获，也不保证所有 ConPTY/终端宿主均可用。微软说明此类经典控制台 API 继续支持，但跨平台重定向环境可能不适用。[可见矩形读取](https://learn.microsoft.com/en-us/windows/console/readconsoleoutput)、[字符单元与宽字符属性](https://learn.microsoft.com/en-us/windows/console/char-info-str)

JSON 使用 ASCII 转义；中文屏幕可能超过原来的 64KiB helper 输出限制。上层应只为 screen 设置独立的有界字节预算（例如 256KiB），再校验上述字符长度与坐标，错误日志不得包含原始屏幕正文。

`send` 持有原进程句柄，检查绝对 exe 路径和创建时间，并在 `WriteConsoleInputW` 前重新检查目标活性与成员。随后关闭 `CONIN$` 并 `FreeConsole`，只解除 helper 自身的附着。

底层 helper 文本最多 4000 个 Unicode 码点；禁止 NUL、ESC、Tab、其它 C0/C1 控制字符及孤立代理码，CRLF/CR 归一化为 LF。这个底层范围服务于合成原生测试；真实 Claude 上层更严格，限制为单行、最多 4000 个 UTF-16 单位，并拒绝所有换行，不静默归一化多行。普通文本（含合成测试的 LF）以 UTF-16 单元生成 key-down/key-up；按 64 个 Unicode 码点分批，代理对不跨批，批间等待 30ms。

`submit:true` 在任何文本写入之前通过 `user32.MapVirtualKeyW(VK_RETURN, 0)` 取得非零扫描码；映射失败即拒绝。文本完成后等待 150ms，重新核对原进程身份及全部控制台成员，再单独写入 VK_RETURN/CR 的按下和释放事件。返回 `submitScanCode` 与 `textBatches` 供核对。`text:"", submit:true` 只写这一个独立 Return，绝不重输先前文字。扫描码映射不使用 SendInput 或全局键盘注入。

这一编码和文本/提交分批方式参考了 [cc-discord-remote 的 console_helper.py](https://github.com/reubenlavin08/cc-discord-remote/blob/main/console_helper.py)。假控制台现在记录实际 `scanCode`；这仍不替代用户明确授权的真实 TUI 验证。

### 停止请求

```json
{"operation":"stop","pid":1234,"expectedExe":"C:\\path\\python.exe","expectedCreatedAt":"134000000000000000","approvedConsolePids":[1234]}
```

`stop` 不接受 `text` 或 `submit`。它核对同一份 PID、exe、FILETIME 和控制台成员绑定，使用 `MapVirtualKeyW(VK_ESCAPE, 0)` 的非零扫描码，在一次 `WriteConsoleInputW` 中只发送 Escape 按下/释放两个事件。没有 Ctrl+C、kill、重启或重复发送。成功仅返回 `STOP_QUEUED`、`eventsWritten:2`、`stopScanCode` 与 `acknowledged:false`；异常或部分写入返回 `STOP_UNCONFIRMED`、`uncertain:true`，不得自动重试。

[Claude Code 官方交互文档](https://code.claude.com/docs/en/interactive-mode#general-controls)说明：Escape 通常中断当前回复或工具调用并保留已完成工作；但对话框、权限提示、选中的底栏等状态会改变按键行为，且已有排队消息可能在中断后继续发送。因此一个 Escape 入队不能证明所有工作均已停止；应用层等待原会话 busy→idle 后报告 `CLI_IDLE_OBSERVED`。没有明确绑定的入口，常规 API 一律拒绝此能力。

### 真实发送暂限单行

[官方多行输入文档](https://code.claude.com/docs/en/interactive-mode#multiline-input)列出 Shift+Enter、Ctrl+J、反斜杠加 Enter 和粘贴等方式。当前 helper 的原始 LF、VK=0 输入事件尚未证明与真实终端这些方式完全等价，不能保证多行只在末尾提交。原生格式和假控制台 Unicode 多行测试保留；真实 controller 应暂时拒绝 CR/LF 多行输入，等待获准的专项实验，不应静默拼接或拆成多条消息。

## 能确认与不能确认的事项

- `INPUT_QUEUED` 只表示事件已入队，`acknowledged:false` 明确表示目标尚未确认接收；不能称为“Claude 已发送成功”。文本已部分入队后身份变化、退出或任何后续失败返回 `WRITE_UNCONFIRMED`、`uncertain:true`、`inputPartiallyQueued:true`，并报告已知 `eventsWritten`；不能声称完全未输入，也不得自动重试。
- 原进程可能在最后一次检查与写入之间退出。Windows 没有将“确认原进程活着”与“写共享控制台”原子化的 API，因此无法绝对排除文本被同控制台 shell 读取的竞态。身份、成员和空输入框守卫不消除这个平台边界；没有用新进程替代旧进程的回退。
- 多行是原始 LF 事件，不是假装 Ctrl+V 或 Shift+Enter。不同 TUI 对 LF 的提交/编辑语义可能不同；假控制台通过不证明 Claude/Codex 多行语义安全。真实接入必须在用户明确指定并授权的实验环境单独验证，不能把单次发送授权扩大为反复或批量实验。
- 能附着某个 Windows console 不等于能接管任意 ConPTY/Windows Terminal 标签，也不提供桌面 UIA 适配。控制台宿主、成员映射、锁屏和真实 CLI 读取方式仍需专项验证。
- 该底层 helper 不识别账号或订阅等级。禁止调用真实环境由应用层固定配置及人工绑定控制；当前未授权真实绑定时应始终拒绝调用。

## 离线测试

```text
node --test tests/native-console.test.cjs
```

测试使用已有 Python 创建隐藏假控制台，核验自己的只读身份、PID/创建时间、中文/emoji/多行事件、screen、拒绝分支及退出行为。另用不提供任何控制台 API 的 Win32 fake 验证 `identify` 只走身份读取与关闭句柄。通过测试不代表已经验证任何真实 AI。测试结束仅清理已核对位于 `tests/.tmp/` 的本次目录。

`fixture_console.py --launch --directory <本次测试目录> --session-id <UUID> --reply-delay 2` 可启用会话模拟；不传 `--session-id` 时维持原来仅记录事件的行为。模拟模式只在自己的目录创建 `config/sessions/<pid>.json` 与 `config/projects/fixture/<UUID>.jsonl`，`ready.json` 增加 `configDir/sessionId/sessionFile/registryPath`。有效扫描码 Return 将本地草稿写为 user 行并将 registry 置 busy，延迟后写 `fixture echo: ...` assistant 行并置 idle。忙碌时一个有效 Escape 取消待回复，写 `fixture interrupted` 并恢复 idle。原始按键事件仍完整记录。它不会执行文本、调用模型或联网，适合 HTTP→controller→真实 Win32 API→fixture JSONL/SSE 的集成测试。

0.18.7 补充：上层在发送、停止等操作前不再单独启动 `identify`。一次结果经过核对的 `probe`（空闲发送时为带 `requireEmptyInput` 的 `probe`）就是该操作的原生身份证明；证明失败时再补做 `identify`，得出原进程已退出或被替换的结论。`send`、`stop` 等写入按键的操作自身的复核不变，周期性的只读身份核对仍使用 `identify`。本目录下的程序没有改动。
