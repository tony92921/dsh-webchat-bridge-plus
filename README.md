<p align="center">
  <a href="./README.md"><img src="./assets/lang-zh.svg" alt="简体中文" height="30"></a>
  <a href="./README.en.md"><img src="./assets/lang-en.svg" alt="English" height="30"></a>
</p>

# dsh-webchat-bridge-plus

**在 DeepSeek Harness 中无缝切换网页版聊天与工作区，一键把聊天会话导入工作。**

<p align="center">
  <a href="https://github.com/tony92921/dsh-webchat-bridge-plus/releases/latest">下载最新版本</a> ·
  <a href="#安装">安装指南</a> ·
  <a href="./docs/COMPATIBILITY.md">兼容性</a> ·
  <a href="./LICENSE">MIT License</a>
</p>

> 插件是独立社区项目，当前验证基线为官方 **DeepSeek Harness Desktop 0.4.0-rc.1**，并保留旧版宿主（0.2 / 0.3）的回退路径。

实际界面：聊天区、网页会话侧栏以及「转为工作」入口。

<p align="center">
  <img src="./assets/screenshot-chat.png" alt="dsh-webchat-bridge-plus 实际界面：聊天区、网页会话列表与转为工作按钮" width="100%">
</p>

导入前核对当前网页对话：选择目标工作区与使用模式，并可逐条删除不需要的消息。

<p align="center">
  <img src="./assets/screenshot-import-dialog.png" alt="核对当前网页对话：选择工作区、导入模式并预览消息" width="720">
</p>

## 从聊天到工作

你可以先在 DeepSeek 网页端讨论需求、分析问题、整理方案，然后把当前聊天导入工作区，继续处理项目。

| 功能 | 使用体验 |
| --- | --- |
| 聊天 / 工作切换 | 主区域顶部共用切换按钮，进入聊天后可随时返回原工作会话。 |
| 内嵌官方网页 | 在 DSH 内登录 DeepSeek 网页、打开历史对话并继续聊天。 |
| 网页历史侧栏 | 项目列表下面显示已加载网页会话，可搜索标题、点击打开、刷新及加载更多。 |
| 一键转工作 | 核对来源、选择目标工作区并开启快捷转换后，后续点击即可自动导入。 |
| 原生历史上下文 | 问答及来源直接保存到新工作会话中，输入框保持空白，直接提出下一条工作任务。 |
| 深度思考内容 | 开启插件设置「采集深度思考内容」后，网页采集会临时展开每条助手回复的思考折叠区，按顺序读取全部片段并恢复原状态；导入工作会话后，每段思考独立显示并与最终回答分开。默认关闭。 |
| 独立聊天档案 | 本地档案位于项目会话下方，可搜索、重命名、导出和删除。 |
| 手动导入 | 支持 UTF-8 `.txt`、`.md`、插件历史 JSON 和插件档案 JSON。 |

网页聊天使用官方页面。导入历史只创建会话和保存上下文，不提交任务或调用模型；后续工作请求由 DeepSeek Harness 正常处理。插件不需要修改官方桌面源码或替换 EXE / app.asar。

## 安装

### 从 npm 安装（推荐）

先启动一次官方 DSH 完成初始化，再完全退出（包括托盘后台），然后：

```powershell
$dsh = Join-Path $env:LOCALAPPDATA 'Programs\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd'
& $dsh plugin --profile desktop add dsh-webchat-bridge-plus
```

安装后重新打开 DSH。升级同样使用 `add`：`& $dsh plugin --profile desktop add dsh-webchat-bridge-plus@latest`。

npm 包内已包含构建产物，安装时不需要构建授权，也不需要额外的编译工具。

### 从 GitHub Release 安装

从 [最新 Release](https://github.com/tony92921/dsh-webchat-bridge-plus/releases/latest) 下载适合你的包。

| 平台 | 下载文件 | 状态 |
| --- | --- | --- |
| Windows | `dsh-webchat-bridge-plus-1.3.0.tgz` | 此前用户已确认转工作可用；新增网页列表尚待桌面实测。 |
| macOS Apple Silicon / Intel | `dsh-webchat-bridge-plus-1.3.0-macos.zip` | 已完成源码适配和打包，尚未实机验证。 |

### Windows

先启动一次官方 DSH 完成初始化，再完全退出，包括托盘后台。在 PowerShell 中运行安装目录自带的 CLI：

```powershell
$dsh = Join-Path $env:LOCALAPPDATA 'Programs\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd'
$package = Join-Path $env:USERPROFILE 'Downloads\dsh-webchat-bridge-plus-1.3.0.tgz'
& $dsh plugin --profile desktop add $package
```

自定义安装位置或下载目录时，修改对应路径。安装后重新打开 DSH。升级同样使用 `add` 命令；请使用桌面应用自带 CLI 管理 `desktop` profile。

### macOS

启动一次官方 DSH 完成初始化，按 **⌘Q** 完全退出。解压 ZIP，在终端进入解压目录：

```sh
/bin/bash ./install.command
```

应用不在默认位置时：

```sh
/bin/bash ./install.command --app "/你的目录/DeepSeek Harness.app"
```

安装助手使用所选 `.app` 内置 CLI，无需另装 Node、Python 或 Homebrew。详细说明见 [macOS 安装指南](./docs/MACOS.md)。

### 迁移到另一台电脑

调试好的插件是一个便携包，直接拷到另一台电脑即可安装：

1. 拷贝 `dsh-webchat-bridge-plus-1.3.0.tgz` 到目标电脑。
2. 目标电脑先启动一次官方 DSH 完成初始化，再完全退出（包括托盘后台），用同样的 CLI 安装：

```powershell
$dsh = Join-Path $env:LOCALAPPDATA 'Programs\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd'
& $dsh plugin --profile desktop add '<tgz 路径>\dsh-webchat-bridge-plus-1.3.0.tgz'
```

3. 重新打开 DSH，在侧栏选择「聊天」进入面板。
4. **登录档案不跨机复制**（凭据只留在本机档案中）：在目标机面板里登录一次 DeepSeek（约几秒），之后重启保持登录。

网页载体直接使用 DSH 桌面版自带的原生浏览器 guest（真实 `<webview>`，与侧栏内置浏览器同一通道）：无需 Playwright，也无需目标机另装 Edge/Chrome，tgz 不含任何生产依赖。面板显示的是真实页面（不是截图流），中文输入法直接在页面输入框中生效。安装后用 `dsh plugin --profile desktop list` 确认插件已注册。

## 使用

1. 在新会话上方选择「聊天」（左边为「工作」，右侧为「聊天」）。
2. 在内嵌官方网页完成登录，展开网页侧栏；DSH 侧栏「网页会话」会自动显示网页已加载列表，点击即可打开。可搜索标题，点击「从网页加载更多」继续载入。插件详情页「设置」中的「用 DSH 侧栏显示网页会话」默认开启；关闭后 DSH 侧栏不再显示这份网页列表，保留自己的项目与工作会话内容，网页仍使用自己的侧栏。同一「设置」中的「采集深度思考内容」默认关闭；开启后采集会只点击已识别的思考折叠标题，展开读取全部片段后恢复原来的展开/收起状态。
3. 点击「转为工作」，预览正文、选择已有工作区，确认采集范围及上下文提示。
4. 点击确认后，插件保存来源并创建带历史上下文的工作会话。接着输入工作任务即可，无需再把历史发送一次。
5. 勾选记住目标并开启一键转换后，下次点击「一键转工作」即可完成同样流程；仍可「预览后转换」或在「转换设置」中关闭快捷模式。

「聊天 / 工作」按钮只切换界面。切回聊天时，原工作会话和输入草稿保留；工作历史不会自动上传到网页。侧栏「导入历史」和「档案管理」提供手动导入与导出入口。

## 当前范围

- **DSH 侧栏可显示网页已加载的标题和链接，每 3 秒刷新。** 可在插件详情页「设置」中关闭「用 DSH 侧栏显示网页会话」，关闭后 DSH 只保留原项目/会话侧栏，网页列表不再出现在 DSH 侧栏；该选择保存在本机浏览器存储。折叠分组或尚未加载的记录可能缺失；计数是已加载条目数。列表仅在本次运行保留，消息正文仅在明确导入或转换时保存。网页加载失败、登出或结构不支持时会清空列表并提示。

- **采集当前已渲染分支，标记为 partial。** 长对话中尚未渲染的消息、其他分支及附件原文不会自动补全；转换前可预览核对。
- **深度思考内容默认不采集。** 开启「采集深度思考内容」后，采集器只会临时展开网页的思考折叠区，按顺序读取 `.ds-think-content` 片段并在读取后恢复原状态；设置关闭时不会点击任何网页控件。检测到思考区域但网页结构不支持时会明确提示，不会伪造内容。思考片段与最终回答分开保存，导入工作会话后每段思考作为独立折叠项显示；单条助手消息最多 64 段。
- 网页采集限定已核对的前端版本。网页升级、生成中、有未发送草稿或内容变化时，转换会停止并提示处理。
- 首次网页登录由你在官方页面完成。**登录默认不保存**：在插件详情页的「设置」标签中勾选「保存登录状态」后才开始保存，取消勾选立即停止并清除已保存的登录；勾选与取消都即时生效，不等定时。启用后登录写入本机会话快照（`~/.dsh/dsh-webchat-bridge-plus/session.json`，保留一代 `.bak`），**DSH 重启后保持登录**。壳层每次运行都会重建 guest 分区（`dsh-sidebar-browser-<uuid>`），因此登录不能依赖分区持久化。快照只覆盖官方站点（`chat.deepseek.com`）的站点存储与页面可见 cookie：采集只查询该站点、按域名过滤，且在三处（采集、读快照、恢复）都剔除 HttpOnly cookie。宿主会把访客的 `lease + partition` 绑定到已认证的宿主会话，保存 / 恢复 / 清除请求必须与这条绑定一致；旧宿主若无法核验宿主会话与分区归属，则拒绝这些操作（网页聊天仍可用，只是登录持久化关闭）。
- 不读取或复制登录凭据到 DSH 会话、模型输入或导出文件；聊天区挂载壳层原生浏览器 guest（真实 `<webview>`，页面真实渲染、中文输入法直接可用，不再有帧流/输入转发覆盖层）。选择并导入工作会话后，才使用目标工作区的正常能力。
- 本地档案未加密；导入不估算模型上下文容量、不自动缩短正文。超长历史和敏感内容请在转换前核对。
- 当前输入限额为普通文本 5 MiB、完整档案文件 64 MiB、结构化消息 5000 条，超限会拒绝，不静默截断。

全量历史同步和附件正文仍在后续计划中。更多说明见 [数据与接口合同](./docs/CONTRACTS.md)、[原生历史导入](./docs/NATIVE-HISTORY.md) 和 [后续计划](./docs/NEXT-STEPS.md)。网页列表的读取与限制见 [网页历史侧栏](./docs/WEB-HISTORY.md)。

## 卸载

完全退出 DSH 后，Windows 使用：

```powershell
& $dsh plugin --profile desktop remove dsh-webchat-bridge-plus
```

macOS 在解压目录使用：

```sh
/bin/bash ./remove.command
```

卸载不会自动删除本地档案或已导入的工作会话，可先在档案管理中导出需要保留的内容。

## 开发

需要 Node `^22.19.0 || >=24.0.0`，使用 npm 和仓库中的单一锁文件。

```sh
git clone https://github.com/tony92921/dsh-webchat-bridge-plus.git
cd dsh-webchat-bridge-plus
npm ci
npm run verify
npm run pack
python scripts/pack-macos.py
```

源码、测试、夹具和打包脚本保留在仓库中；`node_modules/`、`lib/`、缓存及 `dist/` 构建产物不提交。发布包从 GitHub Releases 下载。

当前发布检查：**32 个测试文件 / 506 个用例通过**，类型检查、lint 和构建通过。测试包含合成 DOM 与服务替身；1.3.0 的深度思考采集另在 Windows DSH 桌面版做过鼠标实机验收（见 [PAGE-CAPTURE](./docs/PAGE-CAPTURE.md) 与 [HANDOFF](./HANDOFF.md)），但不能代替 macOS 实机验收。

## 许可与致谢

代码使用 [MIT](./LICENSE) 许可。宿主与公开插件接口来自 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)，第三方来源见 [THIRD_PARTY_NOTICES](./THIRD_PARTY_NOTICES.md)。
