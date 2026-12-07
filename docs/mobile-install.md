# 网页主屏幕入口与 Android App

浏览器网页、PWA 主屏幕入口和 Android APK 都可以连接 HTTPS 工作台，但安装方式、更新方式和本机登录容器各不相同。[Android App](android-app.md)

| 入口 | 打开与安装 | 更新与设备记忆 |
| --- | --- | --- |
| 浏览器网页 | 在浏览器中打开工作台 | 页面更新后重新打开即可；配对由该浏览器保存 |
| 主屏幕网页图标 / PWA | 使用浏览器的“添加到主屏幕”或“安装应用” | 仍由浏览器管理，可能是快捷方式或独立窗口；不等于安装了 APK |
| AImix Android APK | 安装同签名 APK | App 单独保存 Cookie；同签名覆盖安装并保留数据时配对不变；“更多操作 → 检查更新” |

从浏览器换到 APK 时，登录状态不会自动共享。出现配对页时，先检查当前入口、版本和服务端设备状态，再判断是否需要首次配对。[配对排查](android-app.md#出现配对页时先核查)

## 添加网页到主屏幕

浏览器提供安装事件时，可以在侧栏主动点“添加到主屏幕”；没有该事件时，页面提示去浏览器菜单里找，不会自动弹出安装窗口，也不申请通知、摄像头等权限。`beforeinstallprompt` 是否支持、何时触发由浏览器决定；添加后的图标可能仍在浏览器中打开，也可能进入独立窗口。

`manifest.webmanifest` 配置了站点根路径 `/`、黑色主题、`display:standalone`、`orientation:any` 和 SVG 图标，不包含配对码、凭据或会话信息。[源码](../manifest.webmanifest) · [安装入口脚本](../src/install-app.js)

需要 APK 时按 [Android App 说明](android-app.md)领取安装包。一次性下载券只用于首次安装；装好后使用 App 内的更新通道。不要把有时限的下载二维码保存成日常入口。

## 离线、草稿与请求边界

Service Worker 只预缓存三个固定、公开的通用资源：`/offline.html`、`/src/offline.css` 和 `/assets/app-icon.svg`。预缓存不携带凭据，并核对 MIME 类型。工作台 HTML、业务脚本、会话和 API、配对及更新接口都不进入它的缓存；非 GET 请求完全旁路，不建立离线发送队列，也不重放历史操作。[Service Worker 源码](../sw.js)

工作台的脚本和样式由浏览器自己的 HTTP 缓存保存，与 Service Worker 无关。首页不缓存，其中脚本和样式的地址带内容哈希；只有与当前内容一致的地址允许长期缓存，文件一变地址随之改变。取这些文件同样需要设备已配对。设备被撤销后，留在手机里的脚本和样式不含任何会话内容，也读不到首页和接口。

状态模块在当前入口的本机网站存储中保存未发送草稿、所选会话、阅读锚点、筛选和字号；恢复草稿只填回输入框，不自动发送。它不保存 AI 对话正文或认证令牌。浏览器与 APK 分别管理本机状态；清理对应容器的数据会清掉它的草稿和设备记忆。[状态模块](../src/session-memory.js)

断网时导航只显示连接恢复提示；真实的 HTTP 401/403 不会被伪装成成功页面。需要恢复设备会话时，使用同源只读检查；网络不可达不等于需要重新配对。手机回到前台或恢复联网后补读状态，电脑上的任务一直在原环境运行。

Service Worker 只在 HTTPS 或本机 loopback 这样的安全上下文注册；`file://` 和普通局域网 HTTP 不注册。浏览器禁用 Service Worker 或存储时，安装增强和本机状态保存可能不可用，页面会按实际情况提示。代码不调用 `skipWaiting()` 或 `clients.claim()`，不强制替换正在使用的 worker；浏览器可能回收缓存，离线页不保证永久保留。

## 集成方式

- `index.html` 引用 manifest 与安装脚本，并保留可缩放的视口。
- 本机工作台和网关提供 manifest、图标、worker、离线页及样式；业务安装脚本按工作台资源策略保护。
- CSP 允许本站的 `worker-src` 和 `manifest-src`；`/sw.js` 返回 `Service-Worker-Allowed:/`，资源保持正确的 MIME 并禁止嗅探。
- PWA 相关行为由 [tests/pwa.test.cjs](../tests/pwa.test.cjs) 用 DOM、Service Worker、fetch 和 Cache 的模拟对象验证，包括缓存白名单、非 GET 旁路、安全上下文和主动安装。
