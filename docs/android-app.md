# AImix Android App

Android App 是一个只打开固定 HTTPS 入口的 WebView 外壳，加上原生的在线更新和任务通知。它和手机浏览器访问的是同一个工作台（端口 4443，见 [手机外网加密入口](remote-setup.md)）。入口地址写在 `release.json` 和 `UrlPolicy.java` 中，构建前换成自己的地址。

## 首次安装与配对

App 与浏览器分别保存 Cookie，全新安装的 App 需要单独配对一次。在电脑项目目录运行 `npm run gateway:pair`，把输出链接中 `#pair=` 后面的码粘贴到 App 的配对页；码 10 分钟内有效，只能使用一次。App 不接受任意外部链接作为启动地址，也不复制浏览器的登录状态。

第一次安装可以用 `node tools/gateway-admin.cjs download <设备ID>` 为一台已配对的浏览器签发一次性下载券（30 分钟有效），在手机浏览器里领取 APK；也可以直接从电脑传送 APK。

## 出现配对页时先核查

1. **确认正在使用哪个入口。** 独立浏览器、浏览器管理的主屏幕图标和安装的 APK 不是同一个登录容器；浏览器已经配对，不代表 App 已有凭据。
2. **先让页面检查已有连接。** 配对页会读取同源 `/gateway/session`，有效凭据可以直接恢复工作台；网络或证书异常时显示“检查连接”，不要直接当成配对丢失。必要时刷新或点“检查连接”，不要先卸载或清除数据。
3. **核对版本和服务端设备状态。** 电脑上可以用 `node tools/gateway-admin.cjs devices` 只读查看设备记录。记录有效不等于当前容器一定带着那份 Cookie。
4. 确认是全新容器或原数据已清除后，再完成首次配对。

## 在线更新

在 App 的“更多操作”中选择**检查更新**。原生更新器通过已配对的 HTTPS 连接读取正式版本信息，核对安装包大小、SHA-256、包名、递增的版本号和相同签名后，才打开系统安装器。

首次更新时系统可能要求允许 **AImix 作为安装来源**。在系统页确认后返回 App，再确认覆盖安装；App 不会自动更改该设置，也不会静默安装。取消、断网或校验失败时，原 App 和配对保持不变，可以稍后再检查。

网页逻辑更新后重新打开即可生效；涉及原生功能或权限的改动需要新版 APK。刷新和“首页”只 GET 固定入口，不恢复或重发历史 POST。卸载或清除数据会移除 App 的配对、草稿和阅读偏好。

App 内置了从旧入口地址迁移的逻辑（`OriginMigration*`、`assets/origin-migration.js`）：入口地址变更后，新版在设备本地把旧地址下保存的配对 Cookie 和非空草稿迁移到新地址，不会连接旧地址，也不覆盖新地址已有的草稿。迁移用的旧地址取自 `release.json` 的 `migratedOrigins`。

## 工作台

- 选择 **Codex** 可以打开桌面原对话或新建聊天；选择已登记的 Claude 入口可以打开对应 Claude Code 的会话。
- Claude 启动时可以在桌面路径后填写项目名，也可以选默认目录；Trust 只针对本次选择且核对一致的目录，原快捷方式、账号和代理不变。
- 回车发送一次，输入法选字时不发送。AI 的结构化问题可以点选或填写回答；未知菜单不会自动猜选项。结果未知时先核对，不重复提交。
- 在对话区向右滑动打开侧栏，侧栏打开后向左滑动关闭；纵向滚动不会误触。
- 草稿、阅读位置、筛选和字号按入口和会话保存；前后台切换或断网后只补读。每页和 DOM 最多 200 行，客户端最多缓存 600 条事件。

电脑需要开机、联网并登录 Windows。手机锁屏或切到后台时，电脑上的任务继续运行，回到前台后 App 补读记录。

## 任务通知

在 App 原生菜单“任务通知”中选择“开启任务通知”，首次按系统提示允许通知。Codex 和 Claude 的任务完成或需要回答时会提醒，通知只显示状态。

启用后，`remoteMessaging` 前台服务保留一条静默的连接提示和一条鉴权 HTTPS SSE，使用心跳、游标去重、断线退避和网络恢复重连；不轮询整段对话，也不持有永久唤醒锁。这不是厂商云推送，Android Doze 或系统后台限制可能延迟送达；需要时从“后台与省电说明”进入系统设置，允许 AImix 在后台运行。

“关闭任务通知”或连接提示中的“关闭通知”只停止监听，不停止电脑上的 AI。通知权限、系统后台限制、电脑离线和配对撤销都会影响接收。

## 包信息与权限

| 项目 | 配置 |
| --- | --- |
| 应用 ID | `com.aimix.mobile` |
| Android / 架构 | min SDK 26、target SDK 36；通用 APK，没有 ABI 专用原生库 |
| 权限 | 网络、网络状态、安装来源请求、`POST_NOTIFICATIONS`、`FOREGROUND_SERVICE`、`FOREGROUND_SERVICE_REMOTE_MESSAGING`、`RECEIVE_BOOT_COMPLETED` |
| 安装确认 | 私有 ContentProvider 提供已校验的 APK，由系统安装器请用户确认 |
| 页面与 TLS | 固定 HTTPS；禁止明文，不绕过证书错误，关闭第三方 Cookie |
| 本机数据 | 草稿和阅读偏好保存在 WebView 网站存储中；设备令牌由 HttpOnly Cookie 管理；关闭云备份和数据提取 |

## 构建与发布

源码在 [`android/app/src/main`](../android/app/src/main/)。构建使用已有的 Android SDK 36、Build Tools 36.1.0、Android Studio 自带的 JBR 和可导入 `cryptography` 的 Python，不需要在线下载 Gradle 依赖。

```powershell
npm run release:version -- <版本> <versionCode>   # 一次改齐 release.json、package.json、package-lock.json、Gradle 与清单
python tools/build-android.py                     # 版本默认取自 release.json
python tools/publish-android-release.py <版本>
```

签名身份在第一次构建时生成于 `.aimix-local/android/signing/`，之后固定不变；请离线备份，不要上传或提交。文件不成对、公私钥不匹配，或已有发布记录但签名丢失时，构建器拒绝另建身份。在其他工作树构建时用 `--signing-dir` 显式指定同一个签名目录。

构建器读回 APK 的实际包名和版本；发布器再次验签、核对摘要和固定签名身份，然后原子更新 `.aimix-local/android/releases/current.json`。`GET /gateway/app-release` 和 `GET /gateway/app-update.apk` 都要求已配对的 Cookie。不要手改发布指针绕过校验，也不要用相同的 versionCode 发布不同内容。
