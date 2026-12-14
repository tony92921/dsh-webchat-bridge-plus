# 持久浏览器载体改造方案（草案，待确认）

> **状态：已被取代（2026-10-09）。** 本文档描述的 Playwright 持久浏览器方案已整体废弃：插件宿主运行在 DSH harness 的 utility process 中，没有 Electron 主进程能力，因此无法解析 guest 的 `webContents`（详见 HANDOFF.md 的 “renderer-only guest” 记录与 CONTRACTS.md 第 27 节）。现行实现回到壳层原生浏览器 guest，并把全部生命周期与读取放到渲染侧；`src/host/browser-engine.ts`、`src/host/guest-engine.ts`、`src/host/browser-host.ts` 与 `playwright-core` 依赖均已删除。本文仅作为历史设计记录保留。

> 目标：dsh-webchat-bridge-plus 网页聊天**跨 DSH 重启免登录**，同时保留面板体验（真实页面/气泡、转工作、滚动采集）。
> 改造前状态已备份：`D:\AI\DeepSeek Harness\backups\dsh-webchat-bridge-plus\20261008-211153\`（源码+已装插件+tgz+profile package.json+restore.ps1）。

## 背景（机制事实）

- DSH 官方 webview（`dshDesktop.browser`）分区是**进程级内存**（无 `persist:`），主进程 `will-attach-webview` 硬校验分区=租约，**无法持久化、无法换分区** → 登录必然随重启丢失（官方网页聊天同样）。
- dsh-webchat 的免登录：**宿主进程里跑 Playwright 持久浏览器**（`chromium.launchPersistentContext(磁盘 profile)`），cookie 落盘，与 DSH 进程生死无关。
- dsh-webchat-bridge-plus **已有宿主半边**（`src/index.ts` → `applyHistoryHost`），可扩展。

## 架构（与 dsh-webchat 同构）

```
web GUI（client 半边）                宿主进程（host 半边 = lib/index.js）
┌─────────────────────┐        ┌────────────────────────────────────┐
│ 面板 UI（现有）      │  fetch │ Playwright 浏览器引擎（新）          │
│ 载体层 DesktopWeb…   │ ─────▶ │  - chromium.launchPersistentContext │
│ 帧流渲染（新）       │  ws/SSE │  - 磁盘 profile（~/.dsh/dsh-chat-   │
│ 输入转发（新）       │ ◀───── │    bridge/browser-profile）         │
└─────────────────────┘        │  - page.evaluate（复用 reader 脚本） │
                               │  - 导航白名单/权限拒绝/下载拦截       │
                               └────────────────────────────────────┘
```

- **host 半边新增**：`src/host/browser-engine.ts` —— 浏览器引擎（launch/登录/profile/评估/导航）+ `/api/dsh-webchat-bridge-plus/*` 路由 + 帧流端点；沿用现有 `src/host/history-service.ts` 的宿主注册模式。
- **client 半边载体重写**：`src/adapters/desktop-web-carrier.ts` 从"Electron `<webview>`"改为"宿主 RPC + 帧流"（保留 `PresentedWebCarrier`/`WebCarrierPort` 契约，面板其余代码尽量不动）。
- **复用**：guest 端 reader 脚本（滚动采集 `readRenderedConversation`、历史读取）不变，`executeJavaScript` → `page.evaluate` 一行适配；history RPC、转工作/导入流程、面板 UI、气泡、侧栏切换全部不动。
- **新依赖**：`playwright-core`（生产依赖；profile 已有该包，npm 会去重）。
- **安全闸（host 侧补回）**：权限全拒（`browserContext.grantPermissions([])` 思路 + CDP 拦截）、下载拦截（CDP `Browser.setDownloadBehavior` deny / Playwright 无直接拦截→用 `page.on('download')` 丢弃）、导航白名单（仅 `https://chat.deepseek.com` 域）、不落盘任何读取的凭证（profile 目录即凭证，用户已同意）。
- **数据目录**：`join(process.env.DSH_HOME ?? HOME, '.dsh', 'dsh-webchat-bridge-plus', 'browser-profile')`（同 dsh-webchat 惯例）。

## 待确认：面板呈现方式（影响工作量与体验）

| 方案 | 面板内容 | 交互 | 工作量/风险 |
| --- | --- | --- | --- |
| **A 帧流镜像**（CDP screencast JPEG → ws → `<img>`+输入转发） | 真实 DeepSeek 页面（视觉不变） | 鼠标/键盘/滚轮经坐标转发；剪贴板粘贴需转发 | 大：渲染管道+输入管道新写，IME/选择/右键等细节易粗糙 |
| **B 自定义气泡 UI**（仿 dsh-webchat：宿主读会话→面板画气泡） | 自绘气泡列表（非真实页面） | 本地 React 组件，交互无转发问题 | 中：照 dsh-webchat 成熟模式；但面板不再是真实页面 |
| **C 帧流镜像（瘦身版）**：只镜像+只读输入，不做完美 IME/右键 | 真实页面 | 基础可用，细节有限 | 中：先跑通核心链路 |

> 注：方案 B 其实等于"再实现一个 dsh-webchat"，而 dsh-webchat 已装可用；方案 A/C 才真正保留"真实页面"体验。

## 实施步骤

1. （已确认）备份现状 ✅
2. host 半边：Playwright 引擎 + 路由 + 帧流端点 + 安全闸
3. client 半边：载体层适配（保留契约）+ 面板呈现（按上面选定方案）
4. 登录流：首次在面板/独立窗口登录 → profile 持久 → 重启免登录
5. 测试：载体/引擎合成测试更新 + `npm run verify` 全绿
6. 安装到 profile + 打包 + 实机验证（重启 DSH 后免登录）
7. 更新 CONTRACTS.md / PAGE-CAPTURE.md / HANDOFF.md

## 回滚

任何一步失败：DSH 完全退出 → 运行备份目录 `restore.ps1` → 重启即恢复改造前可用状态（旧行为：重启重登）。
