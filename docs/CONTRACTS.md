# 数据与接口合同

本文件描述 `dsh-webchat-bridge-plus` 的现行及兼容历史合同：档案 schema、结果与错误码、限额、摘要规则、导出格式，以及 Port 的输入、结果与释放规则。第 14–24 节按版本记录演进；旧草稿语义只供兼容参考，现行原生历史导入以第 16–24 节为准，网页列表以第 25 节为准。它是**本插件自己定义的业务接口**说明，不是 DSH SDK 文档。手动档案继续使用 v1；网页采集现行使用 v3（仍读取历史 v2），见第 14 节及文末 1.3.0 合同。实机验证状态见 PAGE-CAPTURE.md 与 HANDOFF.md。

对应代码：`src/shared/contracts.ts`、`src/shared/errors.ts`、`src/shared/limits.ts`、`src/import/*`、`src/storage/*`、`src/adapters/*`。

---

## 1. ChatSnapshot v1

```ts
interface ChatSnapshot {
  schemaVersion: 1
  archiveId: string        // 插件生成的本地 UUIDv4
  fingerprint: string      // 原始导入内容摘要，与 archiveId 相互独立
  title: string
  importedAt: string       // 本次本地导入时间（ISO）
  updatedAt: string        // 本地元数据最后变化时间（ISO）
  source: {
    kind: 'manual-json' | 'manual-text' | 'manual-markdown'
    fileName?: string      // 仅基本文件名，绝不保存用户机器上的完整路径
    url?: string           // 校验通过的 https://chat.deepseek.com 页面 URL
    conversationId?: string
  }
  original: {
    format: 'json' | 'text' | 'markdown'
    text: string           // 用户提供的全文，不 trim、不截断、不转换换行
  }
  history:
    | { kind: 'messages'; completeness: 'user-supplied' | 'partial'; messages: ImportedMessage[] }
    | { kind: 'source-text'; completeness: 'unknown'; text: string }
}
```

`ImportedMessage`：

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `id` | 是 | 非空、档案内唯一，最长 128 字符 |
| `role` | 是 | 只允许 `user`、`assistant` |
| `content` | 是 | 字符串，可为空串；原样保留 |
| `createdAt` | 否 | 来源给出的 ISO 时间；缺失即缺失 |
| `model` | 否 | 来源标注的模型名，最长 128 字符 |
| `attachments` | 否 | 最多 64 项元数据 |
| `reasoningSteps` | 否 | 仅助手消息；按页面顺序保存的深度思考片段，非空数组、每段非空字符串，最多 64 段；不混入 `content` |

`ImportedAttachment`：`name`（必填，≤260 字符）、可选 `mimeType`、可选非负整数 `sizeBytes`、`availability: 'metadata-only' | 'unavailable'`（缺失按 `metadata-only`）。**不读取链接、不保存文件内容**。

`validateSnapshot()`（`src/import/validate-snapshot.ts`）在运行时逐字段校验，并在读取路径上重新校验 `source.url`：一个存储记录无法夹带外域或带凭据的 URL。

---

## 2. Result 与错误码

```ts
type Result<T> = { ok: true; value: T } | { ok: false; error: ArchiveError }

interface ArchiveError {
  code: ErrorCode
  messageKey: string   // 客户端字典键，如 error.INPUT_TOO_LARGE
  message: string      // 简短技术描述；不含用户内容、不拼接完整输入
  path?: string        // 出错字段位置，如 messages[3].role
  detail?: Record<string, string | number | boolean>  // 结构性细节，如 { limit, actual }
}
```

任务书要求的稳定错误码全部实现：`INPUT_TOO_LARGE`、`INVALID_JSON`、`UNSUPPORTED_FORMAT`、`UNSUPPORTED_VERSION`、`INVALID_HISTORY`、`UNSAFE_SOURCE_URL`、`ARCHIVE_NOT_FOUND`、`ARCHIVE_CORRUPTED`、`STORAGE_UNAVAILABLE`、`STORAGE_QUOTA_EXCEEDED`、`WEB_CARRIER_NOT_IMPLEMENTED`、`WORK_IMPORT_NOT_IMPLEMENTED`。

本实现新增（每个都对应必需集合无法命名的一种失败）：

| 错误码 | 含义 |
| --- | --- |
| `INVALID_ENCODING` | 字节不是合法 UTF-8 |
| `INVALID_TITLE` | 标题为空或超长 |
| `FILE_READ_FAILED` | 选中的文件读不出来 |
| `NAVIGATION_UNAVAILABLE` | 宿主布局服务拒绝或不存在 |
| `UNEXPECTED` | 无更精确分类的失败，同样不含输入数据 |
| `PLUGIN_SETTINGS_UNAVAILABLE` | 插件设置无法写入浏览器存储或写入后无法读回确认；当前运行仍采用新选择 |
| `DESKTOP_REQUIRED` | 桌面 Browser bridge 缺失或已释放 |
| `WEB_LOAD_FAILED` | guest 申请、加载或渲染失败 |
| `WEB_NAVIGATION_BLOCKED` | 弹窗请求或已观察的页面离开支持站点；不是网络拦截保证 |
| `WORK_IMPORT_FAILED` | 工作区未就绪、用户输入冲突或原生交接失败 |
| `WORK_DRAFT_NOT_SAVED` | 未能读回原生保存的完整引用草稿 |
| `WORK_IMPORT_CANCELED` | 用户后续导航或插件释放取消交接；不强制切回聊天 |

客户端 `ERROR_KEYS` 是 `Record<ErrorCode, 字典键>`：新增错误码而不补文案会编译失败，不会把裸键渲染给用户。

**日志纪律**：错误对象是可直接记录的安全结构——只有码、字典键、字段路径与结构性 detail。正文、原始导出、完整输入都不会进入异常信息或日志。

---

## 3. 限额（`src/shared/limits.ts`）

| 键 | 值 | 适用 |
| --- | --- | --- |
| `manualInputBytes` | 5 MiB | 普通手动历史输入（`.json` 手动格式、`.txt`、`.md`、粘贴） |
| `archiveFileBytes` | 64 MiB | 完整本地档案 JSON 文件 |
| `maxMessages` | 5000 | 结构化消息条数 |
| `maxTitleLength` | 200 | 标题（码点） |
| `maxAttachmentsPerMessage` | 64 | 单条消息附件数 |
| `maxAttachmentNameLength` | 260 | 附件名 |
| `maxSourceUrlLength` | 2048 | 来源 URL |
| `maxConversationIdLength` | 256 | 来源会话 ID |
| `maxMessageIdLength` | 128 | 消息 ID |
| `maxModelLabelLength` | 128 | 模型标签 |
| `maxReasoningStepsPerMessage` | 64 | 单条助手消息的深度思考片段数 |

规则：

- 字节上限一律按 **UTF-8 字节数**比较（`utf8ByteLength`），不是 JS 字符串长度。
- 导入前（`checkByteCeiling` / 选择文件时）与解析后（解析器内部）都核实；**超限即拒绝，绝不截断后保存**。
- 档案文件 64 MiB 上限之外，其中的 `original.text` 仍必须满足 5 MiB 与 5000 条消息限制。
- 选择的 `.json` 文件先按 64 MiB 放行（可能是档案文档），解码后若判定为手动历史，再由解析器按 5 MiB 拦下。

---

## 4. 编码与 BOM

- 用 `TextDecoder('utf-8', { fatal: true })` 严格解码；非法字节报 `INVALID_ENCODING`，**不把 U+FFFD 替换字符当成原文保存**。
- BOM 被当作编码签名消耗：它不会破坏 `JSON.parse`，也不会以不可见字符出现在 `original.text` 中；`original.text` 仍包含文件的全部内容字节。解码结果附带 `hadBom` 供 UI 说明。
- 正文不做换行转换：CRLF/LF 原样保留。

---

## 5. 手动历史格式 v1（`dsh-webchat-bridge-plus.manual-history`）

示例见 `fixtures/manual-history.v1.json`，字段说明见 `fixtures/README.md`。要点：

- 根字段为 `format`、`schemaVersion`、`title?`、`source?`、`completeness?`、`messages`。
- **先判格式与版本，再判字段**：外来 JSON 报 `UNSUPPORTED_FORMAT`（用户可改用原始文本重新预览），本格式内的未知字段报 `INVALID_HISTORY` 并指出字段路径。
- `completeness` 缺失按 `user-supplied`；它是唯一被允许的“默认诚实值”，永远不表示网页版全量历史。
- `source.url` 只接受 `https://chat.deepseek.com` 的 HTTPS 页面 URL，拒绝其他域名、用户名密码、危险协议；保存时去掉 fragment。
- 消息按数组顺序保存；不按时间重排、不强制角色交替；`id` 必须唯一。
- 附件只保留元数据，`availability` 缺失按 `metadata-only`。

## 6. 纯文本 / Markdown

整段作为一段 `source-text`（`completeness: 'unknown'`）保存。不按“你：”“助手：”等字样拆分角色，也不把 Markdown 代码围栏拆成消息。详情页明确显示“原始文本，未验证对话角色”。

---

## 7. 摘要（fingerprint）规则

```
输入（UTF-8 字节）："manual-history:v1" NUL <format> NUL <original.text>
算法：SHA-256（Web Crypto subtle），小写十六进制
```

- 参与摘要：原始格式与原始全文。
- **不参与**：`archiveId`、导入/更新时间、文件名、标题（含重命名后）、来源元数据。
- 只有“同格式 + 原始文字完全相同”才判为重复；JSON 仅格式空白不同即视为另一份档案（基础版不做语义去重）。
- 该规则被 `tests/fingerprint.test.ts` 用 `node:crypto` 独立实现交叉验证。

---

## 8. ArchiveRepository

```ts
interface ArchiveRepository {
  list(query?: { search?: string }): Promise<Result<ArchiveSummary[]>>
  get(archiveId: string): Promise<Result<ChatSnapshot>>
  save(snapshot: ChatSnapshot): Promise<Result<{ archiveId: string; duplicate: boolean }>>
  rename(archiveId: string, title: string): Promise<Result<void>>
  remove(archiveId: string): Promise<Result<void>>
  dispose(): void
}
```

- `ArchiveSummary` 只含列表字段与统计，**不含正文**。
- 搜索只匹配标题；列表按 `updatedAt` 倒序，同一时间按 `archiveId` 升序稳定排序。
- 生产实现：`IndexedDbArchiveRepository`，数据库 `dsh-webchat-bridge-plus.archives.v1`，两个对象仓库（`summaries` 仅列表投影 + 唯一 `fingerprint` 索引；`archives` 完整快照），同事务写入。
- 唯一索引是去重的数据库级保证；并发写入由 `ConstraintError` 兜底，回读既有记录并返回 `duplicate: true`。
- 标题编辑只改 `title` 与 `updatedAt`，不动原始内容与摘要。
- 损坏或未知版本记录**不自动删除**：`get()` 报 `ARCHIVE_CORRUPTED`，`list()` 把它显示为 `status: 'corrupted'` 条目，其余档案保持可用。
- 数据库不可用报 `STORAGE_UNAVAILABLE`，**不静默退回内存实现**；内存实现（`MemoryArchiveRepository`）仅用于测试与明确标记的开发预览。
- 存储位于 DSH 主界面自己的 origin；不要依赖它天然重启可见。README 说明了导出与清理方式。

---

## 9. 导出与重新导入

两种导出，含义不同：

1. **原文导出**：内容就是 `original.text`，逐字节一致；扩展名随原始格式（`.json` / `.txt` / `.md`）。
2. **完整档案导出**：`{ "format": "dsh-webchat-bridge-plus.archive", "schemaVersion": 1 | 2 | 3, "snapshot": ChatSnapshot }`，版本必须与 snapshot 一致，受 64 MiB 上限约束。

重新导入档案时：

- 重新校验包装、`schemaVersion`、`snapshot` 结构、`source.url`；
- 重算摘要并要求与文档内一致；
- 从 `original` 重新解析并逐条核对 `history`（条数、id、role、content、completeness；文本型核对整段）——互相矛盾报 `ARCHIVE_CORRUPTED`；
- 其中 `original.text` 仍须满足 5 MiB；
- **本地 ID 与导入时间按新导入重新生成**，导出文件里的 `archiveId` 不得作为数据库写入目标；
- 之后按摘要去重，重复导入不覆盖已有标题与正文。

导出文件名经 `safeExportFileName` 清理（去路径分隔符、控制字符、Windows 保留名、限长），标题不会被当作路径。

---

## 10. Ports 与桌面实现

### NavigationPort

| | |
| --- | --- |
| 基础实现 | `src/adapters/dsh-navigation.ts`：`ctx.layout.selectPanel('dsh-webchat-bridge-plus')` / `selectPanel(null)` |
| 输入 | 无 |
| 结果 | `Result<undefined>`；布局服务缺失或拒绝时 `NAVIGATION_UNAVAILABLE`（不抛异常） |
| 释放 | `dispose()` 后所有调用返回 `NAVIGATION_UNAVAILABLE` |
| 语义 | 纯导航。**不新建会话、不移动历史、不提交草稿**；`null` 是布局文档定义的“回到会话界面” |

### WebCarrierPort

| | |
| --- | --- |
| 桌面实现 | `src/adapters/desktop-web-carrier.ts`：渲染侧原生 guest 载体；真实 guest 由壳层原生浏览器桥提供——`src/adapters/native-guest.ts` 挂载 `<webview>` 并从元素自身事件维护状态，宿主侧 `src/host/guest-session.ts` 只维护登录快照（第 27 节） |
| 输入 | `WebCarrierTarget { url?, conversationId? }`；URL 默认官方根页面；单独 conversationId 不拼接猜测路由 |
| 结果 | `open()` 的成功只表示已接受导航；加载成功/错误通过 `PresentedWebCarrier` 状态观察（guest 元素事件镜像） |
| 限制 | 只接受精确 `https://chat.deepseek.com` origin，无 URL 凭据；仅在用户触发时按第 14、15 节读取 DOM，不读取 Cookie 或 token |
| 存储 | 登录态存于宿主会话快照（`~/.dsh/dsh-webchat-bridge-plus/session.json`，0600 原子替换，另存一代 `session.json.bak`）+ 壳层 guest partition（进程级，跨重启不保留），跨 DSH 重启复用；写回是否成功只看 storage 那一半的计数，未写回快照前、以及停在站点登录页时都不保存，面板不缓存任何凭据 |
| 释放 | `mount()` 返回清理函数；卸载只隐藏容器，guest 与登录态保持存活；`dispose()` 幂等，取消进行中的读取 |
| 退路 | pending 实现仍返回 `WEB_CARRIER_NOT_IMPLEMENTED`；壳层无 `dshDesktop.browser` 桥或未批准附加时返回 `DESKTOP_REQUIRED` / `WEB_LOAD_FAILED` |

`PresentedWebCarrier` 另外定义 `mount(host)`、`subscribe()`、`getSnapshot()`、`reload()`，仅供 DOM 呈现层使用。状态为 `idle / starting / loading / ready / error`；`ready` 表示网页就绪，不代表已登录或已同步。渲染层把真实 guest 直接定位到面板宿主元素上（文档根固定容器 + ResizeObserver 同步边界），guest 接收真实输入并渲染真实页面；导航策略由 guest 元素自身事件执行。

### WorkImportPort

| | |
| --- | --- |
| 桌面实现 | `src/adapters/native-work-importer.ts`；pending 适配器保留作为不可用实现和档案预览器 |
| `prepare()` 输入 | `WorkImportRequest { schemaVersion: 1, requestId, archiveId, expectedFingerprint, workspaceId?, acceptUnestimatedContext? }` |
| `prepare()` 结果 | `WorkImportPreview`；档案不存在 `ARCHIVE_NOT_FOUND`，摘要不符 `ARCHIVE_CORRUPTED`，请求畸形 `UNSUPPORTED_VERSION` / `INVALID_HISTORY` |
| 工作区 | 可选 `listWorkspaces(signal?)` 返回真实已有 `{ id, title, path }`；commit 必须再核对 registry，不创建目录；alpha.6 的等待与取消见第 17 节 |
| `commit()` 前提 | 合法请求/预览身份、来源摘要不变、已选已有工作区、`acceptUnestimatedContext === true` |
| `commit()` 结果 | 创建或复用原生 Session，以公开 seed / Session 接口保存引用历史上下文，输入保持空白；只有 flush 后读回保存的完整来源与上下文且收据保存成功才返回成功（第 16–24 节） |
| 原生记录 | 历史仍是引用资料，未作为伪造助手/工具事件导入；不调用 send/submit 或模型 |
| 释放 | 原生 adapter 取消等待并释放 retain；已有半完成会话不删除，来源档案不删除 |
| pending | `commit()` 仍恒 `WORK_IMPORT_NOT_IMPLEMENTED`，收据数组恒空；仅该实现具有基础版的未实现语义 |

`WorkImportPreview.workspaceId` 在选择前为 `null`，选择后为真实字符串 ID。`contextCapacity` 仍恒为 `{ state: 'not-estimated' }`，不输出虚构 token 数、模型容量或可放下结论。用户需在原生输入框追加本次工作任务并主动发送，首次工作推理遵守 DSH 原有额度和权限设置。

### 原生工作收据与失败重试

- `WorkImportReceipt` v1 保存 `requestId / sourceArchiveId / sourceFingerprint / workspaceId / nativeSessionId / importedAt / importedRange: 'full' / transferMode: 'quoted-draft'`，无正文和凭据。
- 数据库 `dsh-webchat-bridge-plus.work-imports.v1`，`receipts` store 以请求 ID 为键；存储不可用即失败，不回退内存成功。
- 会话 ID 为 `session-dsh-webchat-bridge-plus-<requestId>`；同次请求在失败重试时复用。开始 commit 后不能改工作区；换目标需关闭并新建预览，可能保留原半完成会话。
- 原生 draft mirror 的基线键 `dsh.conversation.<sessionId>` **只读**核对；写入由 DSH 自身完成。核对失败不产生成功收据。
- JSON 引用资料保留全部结构化历史或完整 source-text；原始导出格式继续保存在档案。尖括号及原生 editor 的占位字符转为 JSON Unicode 转义，解码值不变，避免内容破坏引用边界或被占位清理删除。
- 草稿引用提示不等于安全策略；转工作后的工具权限由原生工作会话控制，用户的新工作任务才是当前授权。
- 成功收据证明当时交接已完成，不保证用户后来没有修改草稿或删除会话。关闭/停用插件不自动删除档案、草稿或原生会话。

---

## 11. 客户端本地化与错误呈现

- 命名空间 `dshChatBridge`，中英文字典键集合完全一致（类型强制）。
- 核心（`src/shared`、`src/import`、`src/storage`、`src/adapters`）不依赖任何客户端字典，只产出字符串键；客户端 `presentation.ts` 的 `warningKeys()` 用显式白名单把它们收敛为字典键，未知键被丢弃而不是渲染成裸键。
- 错误一律经 `errorText()` 渲染：码对应的整句 + 可选字段路径，放在 `role="alert"` 容器里。

---

## 12. 下一阶段需要重述的地方

1. 档案若改为 Host 档案服务，继续实现同一 `ArchiveRepository` 接口，并由该改动负责明确的数据迁移（从 IndexedDB 读出 → 写入 Host）。
2. `WorkImportReceipt` 的字段在真实实现前不得改动含义；`importedRange` 目前只有 `'full'`，压缩/分段策略加入时需要显式版本迁移。
3. 网页来源已采用独立 v2 记录，既有手动 v1 不迁移。分支树、完整远端历史与附件原文加入时仍需显式合同和兼容策略。

## 13. 布局与导航合同（alpha.2）

- 主内容区不常驻档案列表/详情，只呈现网页 guest；按钮与说明在主标题栏。剩余宽高由 flex 分配，不使用固定网页最小高度挤出输入区。
- 侧栏 footer 包含完整本地档案投影、导入入口与管理入口；管理窗口里的搜索只过滤管理列表。折叠侧栏保留带无障碍名称的管理图标。
- `archiveDialog: 'list' | 'detail'` 是插件生命周期内的临时 UI 状态，不写入档案 schema。详情、重命名和删除确认依次呈现，不叠加多个档案对话框。
- 关闭管理不卸载网页；手动导入确认后可打开已保存档案详情。关闭导入期间的异步保存不会强制复活详情窗口。
- 工作会话的聊天入口注册到公共 `conversation.session.header.utilities` list，ID 为 `dsh-webchat-bridge-plus-work-modes`，生命周期由 slots 管理；不替换原生标题栏。
- 空白工作页滑块使用 `data-content-phase="hero"`（skeleton 呈现阶段，不能写业务阶段 blank）。两种工作入口都只调用导航，不改变工作会话身份、草稿、历史、额度或权限，不自动转存工作历史到网页。

## 14. 当前网页采集合同（alpha.3）

> 本节的 v2 信封与固定 `{ adapter, scope, capturedAt }` 是历史基线；自 1.3.0 起新采集使用 v3 快照与带 `reasoning` 的 capture schema 2，旧 v1 capture/v2 snapshot 仍可读取。现行字段与规则见文末 **深度思考采集（1.3.0）**。

- `WebCarrierPort.captureCurrent?(signal)` 返回 `Promise<Result<WebConversationCapture>>`。只在用户点击时执行两次读取：第一次在 guest 内把虚拟列表从顶到底**走一遍**（0.5 屏步进 + 底部稳定兜底），第二次是**静态读取**——只读当前已渲染窗口，不滚动，并要求它是第一次结果的一致子集（按消息 ID 逐条比对），以此保留"流式更新导致内容变化"的检测而不再滚第二遍。启动前会等待上一个（可能已被取消的）阅读器清空它在页面全局里的槽位（有界，且与 abort 竞速），避免两次扫描争抢同一个虚拟列表。未接入的 Port 可省略方法，调用方显示 `WEB_CAPTURE_UNAVAILABLE`。
- 虚拟列表"已挂载但未水合"的行（实测为消息容器内一个空的 240×60 骨架占位 `cc804671 _4037039`，无文字、无图片、无正文）属于渲染中间态，不是结构异常：走查期间跳过它，若整轮再没有任何一步读到过，才记为 `[内容未渲染]`。这样一条网站自己始终没渲染出来的消息既不会让整段会话无法导出，也不会从导出里静默消失；信封仍是 `partial`。同理 `unsupported`（`.md-code-block` 尚未出现 `<pre>`、katex 尚无 tex 源）只以最后一次抓取为准，不再从第一步起污染整轮。
- 结果字段：`adapter: 'deepseek-dom-2026-10-01'`、真实 `url`（origin + pathname，不携带查询/片段）、可编辑来源标题、`scope: 'rendered-current-branch'`、`completeness: 'partial'`、线性 `messages`。消息 ID 来自观察到的虚拟行 key，缺少 key 时使用本次采集内的本地顺序 ID；均不冒充远端会话 ID。当所有 ID 都是列表序号时按序号排序输出（占位行迟到水合也不会被追加到末尾），否则保留发现顺序。
- 适配器基于官方公开前端脚本的渲染代码，限定 `main.6fca03582d.js`。网址、版本、角色结构、正文和代码异常时拒绝采集。生成/加载控制、未发送草稿、两次内容差异、导航、关闭和 600 秒超时（滚动通读占主要耗时）都有明确停止路径。 单次走查有独立预算（540 秒，位于外层 600 秒之下）：走不完时报 `WEB_CAPTURE_TIMEOUT` 并带 `budgetMs`/`elapsedMs`；正常走查按窗口是否已换页等待，不再固定休眠 180 毫秒。
- alpha.3 用户必须在原文预览勾选范围确认，才能保存；alpha.4 增加第 15 节的显式持久快捷选择。核对模式取消前不写数据库、不创建工作会话。保存中按钮禁用，导航离开可能保留已完成写入的本地档案，但晚到完成不强制开启工作窗口。
- 历史 v2 网页快照写 `ChatSnapshot.schemaVersion: 2`：其余顶层字段与 v1 相同；`source.kind: 'web-dom'`、`source.url` 必需，`source.capture` 必需 `{ adapter, scope, capturedAt }`；不设置 `fileName` 或 `conversationId`。`history` 必须为消息形态、`partial`，`original.format` 必须为 JSON。现行 v3 见文末合同。
- v2 的 `original.text` 是固定序列化的 `{ format: 'dsh-webchat-bridge-plus.web-capture', schemaVersion: 1, capture }`；现行 v3 使用 capture schema 2（多 `reasoning` 字段）。它是采集时的文字快照，不是网站原始 HTML/Markdown，也不含本地时钟；沿用现有 format + 原文摘要算法，使同内容重复读取能去重。规范化消息及来源 URL/adapter/scope 必须与该 JSON 重建结果一致，存储与重导入均核验。
- v1 手动记录和其原文不迁移、不重写。数据库/store 结构不变，新 reader 接受 snapshot v1/v2/v3；完整导出 wrapper 版本与 snapshot 对齐；旧版拒绝 v3 完整导出；降级不应删除显示为不可读的网页记录。网页原文 JSON 用于备份，重新导入使用完整档案 JSON。
- 先保存来源档案，再复用现有 `prepare/commit`。收据 `importedRange: 'full'` 表示已确认的本地快照全部进入草稿，不能解释为服务端全量历史。工作预览继续显示 partial、容量未估算和附件/隐藏内容缺口。
- 新错误码：`WEB_CAPTURE_UNAVAILABLE / UNSUPPORTED / EMPTY / BUSY / DRAFT_PRESENT / CHANGED / CANCELED`（均带 `WEB_CAPTURE_` 前缀）。另沿用 `INPUT_TOO_LARGE` 等校验错误。错误不含正文、凭据或原始返回值。
- 公开脚本依据、范围和未验证项见 PAGE-CAPTURE.md。纯插件代码可构建不等于官方桌面已成功采集。

## 15. 记住工作区与快捷转换（alpha.4）

- 主界面 localStorage 独立键 `dsh-webchat-bridge-plus.transfer-preferences.v1`，结构为 `{ schemaVersion: 1, policy: 'rendered-quoted-v1', workspaceId: string, quickEnabled: boolean }`。严格检查键/版本/类型/ID 长度，损坏或未支持值不启用快捷；不读写网页存储，不保存正文/账号/凭据。
- 首次无记录则不开启快捷。核对模式一个窗口选择工作区、确认已渲染范围与未估算上下文，才可以保存来源并自动走 native prepare/commit；可选择交接成功后记住并开启快捷。不再二次询问同一决定。
- 快捷模式每次重新读设置、从已有 workspace registry 确认 ID，在成功读取/校验页面后按已接受策略自动存档并创建引用草稿。每次仍由用户点击触发；模式滑块只导航，没有自动发送/同步。顶部持续显示 partial 范围提醒，保留逐次预览入口。**转换设置按钮已按用户要求从网页聊天区上方移除**：现在没有任何界面入口能开启或关闭快捷模式，也没法改记住的目标工作区；已存下的 `quickEnabled` 会继续生效（点击即一键转换）而无法从界面关掉。核对对话框仍自带工作区选择，逐次转换不受影响。用户明确表示**不需要一键转换**，因此没有再补替代开关；快捷模式链路只是休眠、未删除，恢复入口前应先确认。
- 已移除的目标或列表不可用不改投其他工作区，不继承范围/上下文确认；停在核对或错误界面。换目标取消快捷勾选，用户需再次开启。native commit 继续再核对真实 registry 与来源摘要。
- 常规档案交接成功会记住 workspace ID；不会凭空开启快捷。原快捷只在同一目标保留。网页预览中的快捷选择在交接成功后保存；设置窗口也可独立保存，不创建会话。
- 设置写入采用 setItem + 全值 read-back；失败在本次运行抑制旧值自动启用，报 `TRANSFER_PREFERENCES_UNAVAILABLE`（无用户内容）。设置不支持内存“已记住”降级；草稿已成功但设置失败用单独文案说明，重启后旧记录可能仍在。
- 临时状态 `capture` 新增 workspace/范围与上下文确认/快捷选择，`transferSettings` 与 `transferPreference` 属 UI 状态；原四个 Port、快照 v1/v2 和收据 v1 格式不变。
- 同步 busy 阻止重复点击；native 失败保留同次 request ID 与 target lock。页面读/存档取消丢弃晚到结果；工作准备期宿主导航也取消，绑定 retain 使用可释放取消监听，自己打开 native 后改用原导航信号。半完成会话不删除。
- policy 只接受当前版本的「rendered-current-branch、partial、quoted-draft、容量未估算」行为。未来范围、发送、容量策略变化应改 policy 并重新取得快捷选择，不能沿用本版选项自动扩大行为。


## 16. alpha.5 原生历史上下文导入（覆盖第 10、15 节旧草稿路径）

- WorkImportRequest/Preview 保持 v1，acceptUnestimatedContext 现指将全文存入原生上下文；预览范围不变。
- 新 Host Remote namespace dshChatBridge、service dshChatBridgeHistory、method importHistory。严格 Typert codec 参数为 requestId/workspaceId/acceptUnestimatedContext:true/snapshot，限额沿用 64 MiB 档案、5 MiB original、5000 消息；JSON 结构、来源版本、正文、指纹均独立验证。
- Client Remote 返回 RemoteResult<Result<WorkImportReceipt>>，不能把外层成功当作业务成功。承载失败与域失败分别映射，错误不含用户正文。
- 只创建 ID `session-<requestId>` 的新 Agent；已存在时必须核对摘要、来源标记、cwd，不能写入任意既有 Session。快照创建前全部验证，标准 seed 创建 native driver，不在活跃 driver 上临时插入 turn。**该 ID 形状是互操作合同，不是命名偏好**：按 ID 寻址会话的同类插件校验 `^(session-)?<uuid>$`，品牌前缀（早前的 `session-dsh-webchat-bridge-plus-history-<requestId>`）不匹配，导致对导入会话的每次删除请求都返回裸 `invalid`（界面显示「请求无效，请刷新后重试」），而会话本身完全正常。uuid 必须保持首位且不被改写；`tests/history-service.test.ts` 用同类插件的实际正则钉住这一约定。
- 当前 seed 顺序见第 19 节，修正旧版空 system head 位于步骤之外的问题。**导入按问答对拆成多轮**：turn 1 只持有 system head 与 `HISTORY_SOURCE` 引用标记（该标记逐字节不变，`existingReceipt` 的核对语义不受影响），此后每个「提问＋回答」对各自占一轮并从 turn 2 起闭合。这不是排版偏好而是互操作合同：整轮删除拒绝持有 system prompt head 的轮次，而 surface 首节点正是该 head；整份历史若同在 turn 1，该拒绝即覆盖全部导入行，`turnableSeqs()` 返回空，界面不出现「删除本轮」，用户只能逐行删除。以提问结尾的捕捉历史必须闭合该轮，开放轮会让 `isBusy()` 持续为真并挡住同类插件的删除。`history.kind === 'source-text'` 无问答结构可拆，仍为单轮；既有导入会话不追溯改写，本合同只约束新导入。
- 用户上下文 source.kind=dsh-webchat-bridge-plus-history，form=snapshot；sections 是可读原问答，snapshot 保存完整档案，transfer 保存收据与完整规范化请求 SHA256。模型 content 为完整带角色的引用 JSON，不追加“我的工作任务”尾巴。输入不写入，不提交。
- 源文仍为外部引用，不能当成新任务授权。所有原始正文及完整性保留；附件元数据不代表内容已读取。
- 新收据 v1 transferMode=imported-context；旧 quoted-draft 仍按旧前缀读取。full 仅指本地档案的全部记录，网页仍 partial。
- 成功门槛：workspace attach、标题、Session flush 返回有效 checkpoint，然后 persistence.open(read).read 的源快照与模型 content 与输入一致。原生正文不依赖本地 IDB，IDB 收据仅关联。不直接修改宿主文件或配置。
- 新错误 WORK_HISTORY_NOT_SAVED：没有 checkpoint 或持久化读回不匹配。一般导入失败仍用 WORK_IMPORT_FAILED；导航取消用 WORK_IMPORT_CANCELED。取消/失败可留会话，重复同次 request 复用，不自动删除。
- 主界面设置 key 与 schema 保持不变，policy 升级为 rendered-context-v2。旧 rendered-quoted-v1 合法值只沿用目标工作区，quickEnabled 返回 false，需新策略确认。旧草稿不会自动改写。
- 实机仍需验收后续模型上下文、原生 renderer、重启、卸载恢复。本文描述实现合同，不能作为已经通过的行为证据。

## 17. alpha.6 准备阶段与动态服务访问

- Client 在 `$mount(HISTORY_REMOTE)` 完成后，用公开 `ctx.get('remote.dshChatBridge')` 读取自有动态 Remote 服务。该键由本插件 apply 挂载，不能作为顶层 inject 的启动前置条件；直接属性访问需要注入声明，会触发 Cordis 缺少 inject 的异常。
- 工作区枚举不依赖历史 Remote 服务存在。服务缺失在 commit 返回 `WORK_HISTORY_SERVICE_UNAVAILABLE`；工作区错误不再套用通用 `WORK_IMPORT_FAILED`。
- `WorkImportPort.listWorkspaces` 增加可选 AbortSignal。原生实现只使用公开 WorkspaceSource getSnapshot/subscribe：phase=ready 且 state=idle 返回真实列表；state=error 返回 `WORKSPACE_LIST_UNAVAILABLE`；pending 或 loading 等待变化，最多 10 秒后 `WORKSPACE_LIST_TIMEOUT`。取消或插件停用返回 `WORK_IMPORT_CANCELED`。完成/取消/超时均释放监听和定时器。
- loading 可能仍包含上一次成功的列表，不用于判定目标消失或允许快捷转换。仅成功取得 ready/idle 列表且目标 ID 缺失时显示 `quick.targetMissing`。列表读取失败保持原目标元数据，但本次不开启快捷、不继承确认、不改投其他工作区。
- 捕获准备等待绑定捕获的取消信号，commit 等待绑定导航与插件 lifetime。错误只带固定结构说明，不记录原异常或用户数据。
- 无快照、策略、收据或数据库迁移；原生历史导入合同继续遵循第 16 节。

## 18. alpha.7 Host 就绪与失败阶段诊断

- Host 插件启动只要求 typert，在 apply 注册自己的严格 Remote。每次导入请求进入后，通过公开 get() 读取 sessions/agents/workspaceRegistry/sessionController/agentPresets/agentDefaultModel/sessionPersistence，全部就绪才继续。缺少返回 WORK_HISTORY_SERVICE_UNAVAILABLE，detail.service 只允许上述固定名称。服务不可用不创建会话、不改投其他接口。
- 默认 preset.resolve() 的 broken 字段非空时提前拒绝；resolve 或 setup 中 mount 失败返回 WORK_PRESET_UNAVAILABLE。setup 原异常转换为只含固定阶段/诊断码的 ImportStageFailure。
- 新 WORK_HISTORY_REQUEST_FAILED 用于 Remote 外层失败；不再同通用 Host 业务失败混为一类。Client result.decode 验证业务 Result 与收据，保持两层解包。
- 导入错误 detail 增加 stage/build，可选 fault/service；原始用户数据、异常消息、栈、路径及 Remote details 不进入诊断。stage/fault/service 使用 import-diagnostics.ts 闭合名单；无法识别的异常只报告阶段。业务层固定结构 detail 仍保留。
- Client 阶段：prepare/rpc/receipt/activate。Host 阶段：services/validate/workspace/inspect/preset/create/mount/activate/attach/title/flush/readback。转发业务错误时保留 Host 阶段；失败提示以本地中英文字典解释阶段并标当前 Client 构建版本。
- 新诊断不改变快照、收据、策略或数据库版本，不重试新会话 ID、不提交模型请求，不记录新的真实用户日志。
- alpha.6 的实际失败根因尚未确认。本版提供可见诊断与就绪检查，完整流程仍待桌面反馈。

## 19. alpha.8 系统消息边界修正与创建阶段细分

- 用户的 alpha.7 截图显示 host.create，无诊断码。它证明请求到达 Host 创建分支；不能证明 agents.create 已进入 setup、preset 挂载成功或历史已存储。实际默认模型读取也在旧 host.create 范围内。
- 只读源码中的 Session 关系校验要求 system/message 指向当前打开的 turn/step。旧 seed 的第一条 system/message 为 turn=1/step=0，且尚未打开 turn/step，不满足该规则。改为 turn/start（1）→ step/start（1/1）→ system/message（空 head，1/1）→ user/message（插件来源）→ step/end（1/1）→ turn/end（1/completed），seq 连续，Session 自动追加普通 end-seed。
- 捕捉到的问答对随后各自成轮：turn/start（n）→ step/start（n/1）→ user/message → step/end（n/1）→ step/start（n/2）→ assistant/message → step/end（n/2）→ turn/end（n/completed），n 从 2 起。**step 编号在轮内必须递增**：session 不变式维护一个按轮重置的 `nextStep` 游标（`turn/start` 时回到 1，每次 `step/end` 加一），同一轮内不得复用编号。首版把同一对的提问与回答都写成 `step: 1`，写入成功、工作区也出现了会话，但读回时被持久化校验拒绝（`SessionPersistenceCorruptionError`，界面显示「读回并核对已保存的历史」，内部信息为 `step/start expected step 2 in turn 2, got 1`）。注意单个事件合法不等于整份日志合法：`adoptSessionEvent` 与 surface fold 都接受了该日志，只有跨事件有状态的 step 游标能发现。步骤必须先于其轮次闭合：`turn/end` 早于同一轮的 `step/end` 会括住一个开放步骤，同样被拒绝。同一份 seed 中每个 turn 括号必须配平，任何一轮都不得留开放状态。理由见第 16 节的互操作条款。
- turn/step 为封闭的导入结构；没有模型请求、助手尝试/回复、工具执行或用量事件，没有待发送输入。历史仍是完整快照与明确来源的 quoted 上下文，不伪造网页版回复为原生执行。快照、收据、策略和数据库版本不变。
- 创建路径细分为 host.model（公开默认模型读取）→ host.seed（构造导入种子）→ host.create（调用公开 agents.create，尚未进入 setup）→ host.mount（公开 setup 内挂载 preset）→ host.publish（setup 返回后，厂商 factory 的历史保存及发布）。后两阶段以公开 setup 回调标记，不读取或修改私有 factory/persistence 实现。原激活、归属、flush/readback 合同继续沿用。
- 诊断增加固定 INVARIANT/INACTIVE_EFFECT、存储格式与公开 API 不可用码；仅已知 Session invariant 消息前缀可映射 session/system-message-outside-step。cause/AggregateError 搜索最多 12 个对象，避免包装异常丢失固定错误码；未知异常明确返回 runtime/type-error、runtime/range-error 或 runtime/unclassified，不保留异常全文、栈、路径或用户数据。
- 转发保留 Host 的允许构建号（alpha.5–8），不再用 Client 号覆盖。Host 号与当前 Client 不一致时提示完全退出并重启；未知版本字符串不显示。未出现此提示不能代替已安装文件核对或证明全部模块为同一版。
- 已保存的旧导入会话不改写、不删除。相同请求仍复用原 ID；新一次转换生成新请求 ID。旧失败记录是否实际保存，以及本次失败是否由该种子规则导致，均未取得运行时证据，不宣称全链路已恢复。

## 20. alpha.9 macOS chrome 与分享包

- 用户在 alpha.8 交付后确认当前转工作顺利；这份用户反馈不替代完整 H1–H10 或 Mac 实机结果。历史 seed、传输、存储与不驱动模型的导入合同保持第 19 节实现。
- Client 只读宿主 `<html data-platform>` 和 `data-fullscreen`，不得写这些标记或调整宿主窗口控制位置。darwin 普通窗口在自己的主面板使用 16px + `--dsh-frame-top-clearance`（缺失 fallback 48px）；全屏恢复 16px。其他平台不额外增加主面板顶部 clearance。React 订阅只监听这两个属性，释放断开。
- 插件对话框顶部 padding 使用 max(24px, `--dsh-frame-overlay-top`)，由宿主已有的 window/fullscreen CSS 控制；其余默认间距不变。所有样式仍以 `.dshcb-` 开头。控件、输入、webview 明确 no-drag；组合输入 `isComposing` 为真时不处理 Modal Esc/Tab。不读取或重映射网页键盘、剪贴板或账户存储。
- `distribution/macos` 安装助手默认查找系统/用户 Applications 下的 DeepSeek Harness.app，可显式 --app；使用其 `Contents/Resources/runtime/cli/bin/dsh`。要求原生 executable 可读、进程已退出，安装前验证 ZIP 同目录 tgz 的 SHA256。进程查询出错、CLI 缺失、包缺失或哈希不同即停止。只执行官方 plugin add/remove/list，不 sudo、不自动退出应用、不直接编辑 app 或 profile 配置；CLI 自己负责写锁与兼容性校验。
- ZIP 为额外分享产物，不是替换 Desktop 的 .app/dmg。同一 npm tgz 供不同系统与 CPU 使用，宿主负责自身平台依赖。Python 标准库仅用于开发打包，安装不要求 Python；脚本记录 LF/Unix 0755 与 SHA256SUMS，打包前确认 tgz 身份和版本、没有链接或原生二进制。
- 登录隔离/运行期复用、DOM partial、容量未估算、快捷规则与档案删除边界沿用原合同。Windows 工作区 ID、账号登录或原生会话不自动迁移到 Mac；手动档案可导出后重新导入，目标工作区在 Mac 选择。无格式、错误码、策略或数据库迁移。
- 当前执行环境 Windows；Mac 适配依据同基线公开源码，实际 Mac 安装、视觉、IME、网页交互、历史转换、持久性与卸载恢复均未实机执行，不能称为 Mac 验收通过。

## 21. alpha.10 模式菜单与视觉一致性

- 替换的只有插件在宽侧栏新会话上方加入的模式控件；不替换宿主组件，不改官方网页内容。仍根据基线 New Session 语义锚点定位，歧义或收窄时移除新增控件，公开聊天区入口继续工作。
- 控件为 button + body 中的自有 ARIA listbox。选项工作区/聊天区使用本地 SVG、文字说明和选中勾；触发按钮与 option 按当前活动面板同步。选择另一模式仅调用原 openChatPanel/returnToWork；选中当前项只关闭菜单，不触发模型、历史转换或会话创建。
- button 公开 aria-haspopup/listbox、expanded/controls 与本地化名称；popup 用 option/selected、labelledby/describedby 和 activedescendant。键盘方向键、Home/End 移动高亮并滚动可见项，Enter/空格确认，Esc 关闭并恢复触发焦点，Tab 关闭并继续自然导航。点击外部或焦点移到外部关闭，不抢走外部目标焦点；组合输入时不处理按键。
- Portal 固定坐标依据 trigger rect/viewport，宽度匹配侧栏且有可读最小值，受视口宽度限制；下方不够则向上，顶部遵守宿主 --dsh-frame-overlay-top。滚动/resize/宿主 fullscreen 和 platform 变更后更新。窗口高度不足时菜单内部滚动。打开期间注册的文档 pointerdown/focusin/scroll 和 resize 监听，关闭时释放；锚点更换或插件停用时移除 overlay、trigger 和所有监听。
- 插件按钮、模式滑块、侧栏工具、档案选中态、正文行高及表单间距采用统一样式。所有选择器仍只在 .dshcb- 自有节点生效，颜色采用宿主 token；本地 SVG 无远程字体、图片或新依赖，尊重 prefers-reduced-motion。菜单在 light/dark 使用同一主题规则，不能将静态源码当作已验证的对比度/读屏结果。
- Modal 添加有本地化名字的标题关闭按钮，调用原 onClose；body 单独滚动，标题与 footer 操作不随正文滚走。Escape、组合输入、Tab 循环、取消与恢复焦点逻辑沿用现有合同，不改变忙碌状态下 controller 的关闭规则。
- 不改变快照、策略、收据、数据库、原生工作上下文或 WebCarrier 的生命周期；菜单导航与主题更新不重新挂载网页，不新增网页登录或远端历史同步。诊断构建号升到 alpha.10，保留 alpha.9 Host 的允许转发号。
- 本轮没有新增/运行测试或访问真实 Desktop/profile。Windows/Mac 的实际布局、交互、键盘/读屏、浅深色和长内容仍待实机确认；提供同一个 npm tgz 与更新版本的 Mac 分享 ZIP。

## 22. alpha.11 聊天/工作共用固定切换

- 用户要求两种模式的控件处于同一位置。移除聊天页工具栏内的滑块、已有工作标题 utilities 注册及 hero composer 追加滑块，只保留 body 中一个常驻 .dshcb-fixed-modes。节点在模式往返时不重建；两个等宽按钮按真实 activePanelId 更新 aria-pressed 和本地化名称，导航方法仍是原 openChatPanel/returnToWork。
- ChatBridgePanel 渲染自有 .dshcb-mode-seat；原生会话布局仅在公开 [data-slot="main"] 包装唯一、其直接根节点有 hero/active/settling phase 且具备 conversation-header-leading/content 语义标记时加入自有占位行。不能修改宿主属性、padding、drag 标记或替换组件，不根据随机 CSS 名推断布局。
- 占位行以主区域顶部为基准，Mac windowed/fullscreen 高度 56px（windowed 额外包含宿主 --dsh-frame-top-clearance，fallback 48px，fullscreen 取消该额外间距）；Windows/标准模式高度 0，因为 Windows 标题栏由 AppFrame 原生行承载，主面板直抵顶部、不留空白。按钮宽 168px、高 40px，固定在占位行水平中心及其末尾 56px 行的 top+8。两页采用同一算法，因此相同窗口/列布局下位置一致；工具栏在占位行下面，不用额外透明控件盖住宿主按钮。
- ResizeObserver 只读当前主区域尺寸，结合既有 DOM 语义/根 html platform/fullscreen、locale/panel/resize 订阅定位。变更主面板时断开旧根并移除旧 native seat，再绑定新根；其他主面板、未知或歧义根、不足 192px 的区域不显示或猜屏幕坐标。缩放/列布局改变按新主区域定位，不保证改变窗口几何后的旧坐标。
- 切换控件在网页载体不可用时仍可导航；侧栏新会话拦截与下拉菜单继续受 WebCarrier capability 约束。网页 guest、历史转换、现有工作会话和输入草稿生命周期保持原合同，不产生模型请求，不保存屏幕位置或新增持久化数据。
- 控件使用 .dshcb- CSS 及 no-drag，普通页面 z-index 30，低于插件菜单/对话框。关闭/停用释放 ResizeObserver、占位行、按钮和所有原 desktop-layout 订阅。原有宿主标题与工具不改写；禁用后原生布局恢复。
- 构建号更新 alpha.11，允许转发 alpha.10 Host 诊断；无数据、错误码、策略、收据或依赖迁移。实机两页坐标、侧栏/右面板/窗口变化、焦点与 Mac 行为未验证；未新增/运行测试，继续提供共用 npm tgz 和 Mac ZIP。

## 23. alpha.12 工作页原生根包装修正

- 用户截图确认 alpha.11 聊天页有常驻切换，已有工作页没有切换和占位。源码查明旧 mainRoot 只遍历 main 的直接 DOM 子节点，而 ConversationPanel 返回公开 main.conversation Slot；Slot 的 display:contents 包装没有盒子，但仍在 DOM 层级中，阻断旧定位。
- 原生路径修正为唯一 [data-slot="main"] → 唯一直接 [data-slot="main.conversation"] → 其直接 HTMLElement 候选根，再按既有 hero/active/settling phase 和 conversation-header-leading/content 标记核对。Chat 仍为 main 的直接插件根。包装缺失/歧义或语义不符仍停止，不通过随机类名、任意递归或缓存坐标兜底。
- 其余第 22 节常驻节点、等宽按钮、原生自有 seat、ResizeObserver、Mac clearance、导航/焦点与释放合同保持。修正适用于该源码路径上的空白、已有和加载会话，不触及原生会话、草稿、网页账号或安装/profile。
- 构建号 alpha.12，保留 alpha.11 Host 允许转发；无新依赖、数据/策略/收据/错误码迁移。执行边界仅静态检查与本地构建打包，未新增/运行测试、未操作真实 Desktop；实际工作入口恢复和 Mac 仍待实机确认。


## 24. v1.0.0 发布审查修复

- `ChatBridgeController.readFile()` 接收 name/size/arrayBuffer 边界，在扩展名与 File.size 检查通过后才读取；chooseFile 保留解码前的实际字节闸门。异步读取与当前 draft 身份绑定，关闭/重建窗口后忽略迟到结果；读取失败返回 FILE_READ_FAILED。
- 导入处于读取/解析/保存 busy 期间，输入字段与模式切换冻结；关闭仍遵循原合同。保存前 normalizeTitle，并把预览中的新标题写入 snapshot.title。标题是元数据，不修改原文、指纹或历史；重复内容维持已有档案及其标题。
- 网页取得租约后，DOM 创建、属性设置、preload 订阅、事件绑定和挂载都在同一异常收尾边界。失败释放租约和节点；旧 mount 返回的清理同时核对 host 和 generation，避免卸载新挂载；release 的同步/异步异常都不泄漏到 UI。
- Modal 的 Tab 焦点循环包含最初的 dialog 容器、外部焦点和无控件状态，Shift+Tab 不从初始容器逃出。组合输入期间 Escape 规则保持。
- 新增 42 项回归，更新旧注入/异步 apply/档案弹窗/v2 断言。19 文件 / 177 用例通过，类型检查、lint 与构建通过；覆盖原生导入种子/并发/重试/取消/flush/readback、Client 导航和 workspace 等待、网页生命周期、来源往返、模式根/释放及上述表单与焦点修复。
- 版本、锁文件、诊断构建号与 UI 标记统一 1.0.0，诊断继续接受 alpha.5–12。无依赖、数据库、快照、收据或策略迁移。正式版号不改变 partial、上下文未估算、登录进程生命周期等功能边界。
- 测试是合成服务/DOM 与本地代码检查；未操作实际安装/profile，不据此宣称 Mac、真实页面/布局、重启与后续模型上下文已验收。发布检查见 RELEASE-1.0.0.md。


## 25. v1.0.0 网页历史侧栏

新增独立 WebHistoryPort：getSnapshot / subscribe / refresh(more?) / forget(url)；由受管理网页载体拥有并释放。只在网页 ready 时读取已加载 DOM 标题/链接（有行即停轮询，空列表每 1 秒重试），一次一个读取，单次 30 秒超时，导航/重载/卸载使旧结果失效。切工作可保留标为 paused 的内存链接；重新挂载清空并重读。登出、失败或不支持清空，`loading` 不清空。结果不持久化、不混入本地档案，**但不会因为一次更窄的读取而缩短**：点开任一会话会让网页重挂自己的列表并只加载首批（实测 1000+ 行点一下就回到 100 行），此时保留已读到的行，按 URL 合并、以网页顺序为准刷新标题，仍受 5000 条上限约束。

**网页已删除的会话怎么离开列表**：行不会因为一次更窄的读取而减少，所以只有"事实"能删行，而且区分靠**位置**：网页总是从最新一行开始连续渲染，因此"某行缺失但它之后的行仍在渲染"才是真删除；"缺失且其后没有任何渲染行"只是掉出了窗口。另外在网页里删除会话**不是一次导航**，没有任何东西会再去读页面，所以已加载列表在聊天模式下每 30 秒被动重读一次（仅已渲染的锚点，不滚动、不点击、不发我们自己的请求；结果没变则不会通知任何监听者）。只有登出会清空行——折叠或重画中的网页侧栏一律保留，否则这条后台重读会在半分钟内把列表清空。实测证据（点击后判定）：请求一个已不存在的 id 时，网站会**重定向回首页**并提示"该对话不存在"；真实 id 的 URL 完全不变。因此点击判定不看文案、只看落点——载体在 guest 提交文档时报告"请求的会话最终落在哪个 URL"（取自 guest 自己的 revision，因为弹回原页面时镜像状态可能逐字节不变，`patch` 的去重会把这条事实吞掉），侧栏据此只删该行并重读一次。落在登录页不算拒绝（那是会话过期，不是行失效），误删的行会在下一次仍渲染它的读取中回来。

**渲染行数与显示行数分开记**：`rendered` 是上一次成功读取时网页自己渲染的行数，`items` 可以比它多。"加载更多是否拿到了新内容"按 `rendered` 判断（`rendered > askedAt`），不按 `items` 长度——否则网页交付的每一批都会被误判成"没有新内容"，列表在旧深度上被判到底。显式加载还会**自动追赶**：网页行数落后于 `items` 时最多续读 16 轮，每轮一次滚动加 1200ms 等待（实测一批约 2.5 秒）；连续 3 轮网页不再增长即停手，不对账号做无界爬取。手动刷新按钮与自动轮询不追赶紧，后者根本不滚动。

固定 scope loaded-sidebar；phase ready/loading/signed-out/sidebar-closed；items 为 url/title；pageUrl 为清除 query/hash 的同源地址；loadingMore 为布尔值。通过独立验证器检验所有字段、重复 URL、规范会话路径。限制 5000 个条目、1 MiB 元数据、单标题 1024 UTF-16 单位，超限拒绝。点击链接只导航；正文仍需显式采集/转换。显式 more=true 仅滚动已确认的网页历史容器，自动刷新不滚动、不点击、不读存储或私有接口。

**临时展开网页侧栏（用户授权，`expand=true`，按实测重建）**：网页这条历史列表在折叠时**仍在 DOM 里**（100 条可读）但布局为 0，所以"加载更多"必须先把侧栏展开——实测确认网页自身列表滚动会加载下一批，因此功能有收益。**该页面没有任何 ARIA 钩子**（实测 `exp0 ac0`），依赖文案或 `aria-controls`/`aria-expanded` 的做法必然空转，这也是前两次尝试"点了没反应"的真因。现行判据完全基于几何与可测后果：取页面**左上角**（`left<260, top<170`）的可见可点元素，按 x 从左到右最多试 3 个；**只有列表的折叠父容器宽度由 0 变为非 0 才算成功**；失败立刻回点撤销，再试下一个；读完后回点收起。折叠容器内的元素一律不可选（0 尺寸下也不可能可见，故上次误折叠分组标题的事故不会重现）。仅由用户点击末尾控件触发，轮询/自动滚动永不点击。

**折叠态的可读性（保留的实机事实）**：网页侧栏折叠时列表节点仍在 DOM 里，标题因此一直可读（这就是能先读到约 100 条的原因）；但滚动一个无布局的盒子不会让网站加载下一批。读取器不在相位上撒谎（`ready` 即确实可读），也不尝试替用户展开——行内文案提示"网页侧栏未展开，展开后可继续加载"（`history.openSidebarToLoad`），由用户自己展开。

**密集事件合并为一次读取（1.0.49–1.0.51，实测定案）**：面板曾显示一行临时诊断，实测结论推翻了此前四轮修复的共同前提——**插件从未按下网页侧栏开关**（`presses=0`，无 `:expand`）。用户看到的"开合两次"是网页在重载时恢复自己的折叠偏好，插件只是在旁边排队读取。真正的浪费是事件洪流：进入聊天区时 guest 连续提交多份文档（boot 页、真实页、登录后重载），每次 commit 都被当成"用户自己导航"并重读列表，1.8 秒内七次；网页标题自身也走过多轮取值，再添三次。合并规则：这些报告都是真的，只是数量超过事实需要，因此 `sidebar-region` 对自导航、载体对标题突发各自只保留一个 400ms 定时器，等这串事件平息后读一次；定时器随元素/载体 dispose 清理，绝不遗留。诊断已于 1.0.51 移除，由它定位的修复保留。

**一次重载=一个文档=一次报告（1.0.43）**：Electron 对同一次加载会同时发 `did-navigate` 与 `did-finish-load`，guest 曾把两者各算一次 commit，revision 因此连加两次，载体也就把同一份落定文档报告两次。侧栏监听者把"未请求却落定的文档"理解为用户自己导航并重读列表（这是改标题能被拾取的机制），可一旦放大到重载，就变成**两次列表读取、两次展开/折叠网页侧栏**——用户多轮反馈的开合两次。去重必须收窄：**被请求的导航即使落在同一 URL 也必须报告**（网站拒绝已删除会话正是这样表现的，侧栏依赖它）；只有"已提交同一文档的未请求重复"才静默，`navPending` 就是区分二者的标志。此前只数过 `resync` 调用次数，永远看不到这条路径。

**一次点击只读一次（1.0.42）**：`resync` 曾无条件置"有待执行的重读"标记再派发自己那次读取，该读取结束时看到标记仍为真，立刻又排一次——一次点击两次读取。读取会临时展开网页侧栏，于是两次读取=两次开合。该标记现只表示"读取在途时又按下了一次"。此前没有任何用例锁住读取**次数**，只锁过时机，所以它跨多个版本存活。

**开关位置的记忆（1.0.41 修正三处，均为实测暴露）**：记住的坐标只是"去问哪个控件"的捷径，永远不是一次点击——它仍要通过悬停让控件自报名称，名字不符就丢弃并回退全扫描。三处曾让它静默失效：(1) 折叠态坐标在**按下之后**才测量，而该页在展开瞬间就把控件移进侧栏头部，于是记下的是展开态的位置，下次必然落空，只能逐个遍历候选；(2) 载体按**宿主窗口**尺寸校验提示，而提示里的视口是**guest 网页**（内嵌 webview）的尺寸，两者永不相等，于是每条提示一到就被判为"别处测量的"丢弃——校验因此移到读取器内、对着即将搜索的那张页面做（`nearRemembered`）；(3) 展开后网页尚未渲染它自己要 fetch 的列表，读取返回 `loading` 且无行，面板的 settle 窗口把它当成"还没答复"并在 1 秒后重试，**这就是一次点击开合两次的真因**；读取器现在在一次读取内把网页自己的 fetch 等完，不再交回半渲染的答案。另：文档**已提交但仍在解析**时（bundle script 尚未出现）报 `WEB_HISTORY_UNAVAILABLE`（瞬时、可重试），只有解析完成仍缺 bundle 才判 `WEB_HISTORY_UNSUPPORTED`——两者一个是"还没加载完"，一个是"版本不支持"，不能共用一个答案。

新增错误 WEB_HISTORY_UNSUPPORTED / WEB_HISTORY_LOAD_FAILED / WEB_HISTORY_TOO_LARGE / WEB_HISTORY_UNAVAILABLE / WEB_HISTORY_UNRESTORED，均闭合本地化且不带网页内容。固定前端解析基线、结构依据、分页与验证边界详见 WEB-HISTORY.md。191 用例的合成验证不能替代新侧栏实机验收；临时展开的开关识别同样只有合成验证（合成 DOM 覆盖展开/还原/还原失败/无开关四条路径），真实网页的按钮标签仍待实机确认。

## 26. v1.0.0 采集滚动与切换收敛

- 网页采集改为先在 guest 内滚动虚拟列表加载全量：找到唯一可滚容器后从顶到底走两遍（底边渐进加载稳定、末尾多等节拍、第二遍覆盖渲染中途内容）。信封仍是 `scope: 'rendered-current-branch'` + `completeness: 'partial'`——网站不提供总数，滚动是尽力而为，不是服务端确认的全量；非虚拟列表页面走原单遍读取。采集超时从 12s 放宽到 600s，取消仍由调用方信号驱动。
- 顶部常驻悬浮切换（`.dshcb-fixed-modes`/`.dshcb-modes` 与 `mode.chat/mode.work/mode.chatHint/mode.workHint`）移除；模式切换随后改为侧栏下拉触发器（第 28 节起改为左右两个分段按钮），导航语义不变（聊天区 openChatPanel、工作区 returnToWork）。ChatBridgePanel 自有的 `.dshcb-mode-seat` 占位行保留（Mac windowed/fullscreen clearance 用途），不再承载悬浮控件。
- 侧栏 footer action 槽不再注册（聊天区入口与档案列表此前已随用户要求移除）；顶部模式切换删除后 `desktop-layout` 只保留侧栏下拉、新会话拦截与 capability 约束。释放路径相应精简，无新增持久化或迁移。
## 27. v1.0.0 原生浏览器 guest（webview 面板）

- 面板载体从「宿主持久浏览器 + JPEG 帧流 + 输入转发」改为「壳层原生浏览器 guest」：渲染侧（`src/adapters/native-guest.ts`）经 `globalThis.dshDesktop.browser.acquire('dsh-webchat-bridge-plus')`（protocolVersion 1）取得租约与分区，在文档根固定容器挂载真实 `<webview>`（`name=lease`、`partition` 匹配 `/^dsh-sidebar-browser-[0-9a-f-]{8,}$/`、`src=about:blank#lease`、净化版 Chrome UA，不暴露 `electron` token），`dom-ready` 后 `loadURL` 官方根页面；guest 真实接收输入（中文 IME 直接生效）并渲染真实页面，面板因此清晰无锯齿。
- 状态与读取全部在渲染侧：插件宿主运行在 DSH 的 utility process（Electron 主进程的子 Node 进程），其中 `require('electron')` 为 `MODULE_NOT_FOUND`、`import('electron')` 只解析到空壳，**没有任何 Electron 主进程能力**，因此无法解析 guest 的 `webContents`。`<webview>` 元素本身即唯一通道：`did-start-navigation / did-navigate / did-navigate-in-page / did-finish-load / page-title-updated / did-fail-load / render-process-gone / destroyed` 事件驱动 `GuestSnapshot`（`idle/starting/loading/ready/error`、`url`、`title`、`rawUrl`、`revision`、`restoredEntries`、`restoreFailed`、`needsLogin`），面板经 `carrier.subscribe()` 镜像；DOM 阅读器（第 26 节脚本）经 `element.executeJavaScript` 执行，采集/历史各一次调用返回页面自身包络，载体直接校验该包络（不再有两层宿主包络）。
- 面板装载不等于重新开始：**重挂载仍存活的 guest 不产生任何导航**，所以 `mount()` 只对尚未附加的 guest 报 `starting`，已附加时立即用元素自报状态（`getURL()` / `isLoading()` / `getTitle()`）校对；面板打开期间每 1s 再校对一次，作为“壳层或页面没有投递导航事件”时的兜底。校对只在 guest 真的换了页面（与**已提交** URL 比较，而不是与请求中的 URL 比较）时递增 `revision`，因此进行中的读取不会被误判过期。请求式导航（`open()` / `reload()` / 首次 `loadURL`）进入 8s 守卫：元素既没移动、也没被观察到加载中时，面板保持“加载中”，绝不把上一页报成就绪。错误状态（`WEB_NAVIGATION_BLOCKED`、反爬 `Request Blocked`）只能被“真的换页”清除，校对不会自行抹掉。
- 未就绪时加载提示会附带 guest 元素自报的 URL（`web.loadingNoPage` 表示元素尚未报告任何页面）与本次登录快照的写回结果（`web.restoreApplied` 带条数、`web.restoreFailed` 表示未能写回）：面板停在加载提示、或重启后要求重新登录时，可直接从面板判断是元素没报告、快照没写回，还是事件没送达。
- 线上路由只剩登录快照两条：`BROWSER_API = { sessionRestore, sessionSave }`（`/api/dsh-webchat-bridge-plus/session/restore`、`/session/save`，loopback 仅限，POST）。已删除的宿主引擎路由（`state / ensure / open / reload / evaluate / guest`）与 `src/host/browser-host.ts`、`src/host/guest-engine.ts`、`src/host/browser-engine.ts`（旧 Playwright 引擎）不再存在；`playwright-core` 已从依赖与打包配置中移除，无运行时依赖。
- guest 附加由壳层 `will-attach-webview` 审批（按 `src=about:blank#lease` 校验租约、owner 必须是主窗口 webContents、分区一致）；容器先定位并显示、再挂载元素（与壳层自带浏览器呈现一致），15s 未获批即 `WEB_LOAD_FAILED` 并在快照中留下错误（不再永久停在“正在打开”）。固定容器带 `.dshcb-guest` 类，样式表负责其 `position: fixed` 定位；状态/错误提示层 `z-index: 50` 高于 guest（40），因此加载、未登录与错误提示不会被页面遮住。
- 登录快照（v1.0.0 修复）：guest 分区按构造即进程级——壳层按 workspace 每次运行新铸 `dsh-sidebar-browser-<uuid>`，其 `will-attach-webview` 又要求 `params.partition === lease.partition`，因此渲染侧既不能改成 `persist:` 分区，也拿不到磁盘 cookie jar。登录只能由插件自己搬运：快照文件 `~/.dsh/dsh-webchat-bridge-plus/session.json`（0600，tmp+rename 原子写）保存页面自身 storage 与 `document.cookie` 字符串。
- 恢复路径的三条硬约束：① `ok` 只描述 cookie 那一半——宿主在 utility process 中永远拿不到 Electron session，所以真实运行下 `ok:false` 且带 error，而 storage/cookie 载荷是完整的；**客户端只在载荷为空时才放弃，绝不以 `ok` 为门槛**（此前正是 `ok !== true` 直接丢弃载荷，导致每次重启都未登录）。② 写回只发生在**首个提交到官方 origin 的文档**上——guest 启动页是 `about:blank#lease`（壳层正是按它校验租约），其 opaque origin 会吞掉所有写入，若在那里消耗掉唯一一次恢复，本次运行就等于从零开始。③ 写回由每个“观测到官方 origin 提交”的路径触发（`commit()` 事件与 1s 校对），成功后 `element.reload()` 让页面带着登录态重新启动；判定拒写看的是 **storage 那一半**：写回脚本返回 `{ storage, cookie }` 两个计数，因为两半会独立失败——只接受 cookie 的文档若被当成“已恢复”，面板会以未登录状态启动，5s 后快照计时器就把这份未登录页面盖到登录上。因此 `storage:0`（且确有 storage 条目要写）记为 `restoreFailed` 并保留磁盘快照；而返回形状不可辨认（壳层没跑脚本，或文档在写入中途跳走——未登录时首个官方 origin 文档正会重定向到登录页）只算**暂时失败**，在下一个提交文档上重试，连续 `MAX_RESTORE_ATTEMPTS`（3）次才落到 `restoreFailed`；把一次竞态当成终局，正是让整轮运行再也无法记录 storage（包括随后刚输入的登录）的原因。只有 cookie 写得进去时记为已恢复但不 reload（没有可展示的登录态，不值得再花一次加载）。
- 快照时机与两道拒绝：宿主快照由三种时机触发——`did-finish-load`（整页加载）、`did-navigate-in-page`（页面内登录/路由变化，不产生整页加载）以及每 **5s** 的定时快照（`SAVE_INTERVAL_MS`，须短到能在“登录后很快重启”的窗口内落盘；30s 曾让这段窗口整段漏掉）。两道拒绝：在 `pending/restoring/failed` 期间一律不写（尚未写回登录时记录下来的页面必然未登录，写下去等于把正在恢复的快照删掉），以及 guest 位于站点自身登录页（`/sign_in`）时一律不写（该页面只能描述未登录会话）。宿主另存一代备份 `session.json.bak`：仅当上一代确实带登录、且内容与新快照不同才轮换（同一未登录页面每 5s 重复保存不会把最后一份好登录挤出备份位），恢复时只要主文件不带任何 storage/cookie 就回退到备份。凭据不进入采集/历史/导入代码路径。
- 生命周期：guest 进程内常驻（文档根容器，跨面板挂载只隐藏不卸载）；`ready()` 等待附加（15s 上限），`reload()` 在未附加时重试获取租约；面板卸载隐藏容器并暂停历史轮询，guest 与登录态保持存活，重挂载即时恢复；宿主随插件 effect 装载/释放。历史镜像由 `WebHistoryMonitor` 驱动（3s 轮询 / 8s 加载更多），提交式导航（经过 `loading` 阶段）会立即重读，页面内路由变化最迟在下一次轮询跟上。
- 采集/历史读取语义不变：双读稳定 + 800ms 停顿 + revision（导航/open/reload 递增）守卫，采集 600s、历史 30s 预算，取消/卸载经载体 lifetime AbortController 生效；页面状态码（`WEB_CAPTURE_BUSY` / `WEB_CAPTURE_DRAFT_PRESENT` / `WEB_HISTORY_UNSUPPORTED` 等）按历史/采集各自的允许集原样透传，其余归并为 `WEB_HISTORY_UNAVAILABLE` / `WEB_CAPTURE_UNAVAILABLE`。
- 已用合成测试覆盖：载体 24 例（伪造 `dshDesktop.browser` 桥 + webview 元素 + 会话路由：挂载/隐藏/重挂载、**重挂载保持就绪**、**无导航事件时按元素校对收敛**、**请求导航中不报上一页就绪**、代际守卫的过期卸载、guest 属性与 dom-ready 首载、容器类名与可见性、附加超时 → `WEB_LOAD_FAILED`、DESKTOP_REQUIRED 退路、导航拦截、采集透传与稳定双读、卸载取消、**`ok:false` 仍写回登录并二次启动**、**5s 定时与页面内导航都触发快照**、**只在官方 origin 写回（启动页不写）**、**写回竞态重试后仍恢复**、**连续暂时失败达上限才报 `restoreFailed` 并继续拒写**、**页面拒写时保留磁盘登录且不保存**、**cookie 写得进但 storage 被拒仍算拒写**、**仅 cookie 的快照不 reload 且不阻断后续保存**、**登录页不覆盖快照**、阅读器不读页面存储）；宿主会话路由 8 例（`tests/guest-session.test.ts`：载荷不依赖 `ok`、分区/loopback/POST 校验、beacon 保存不抹除 storage、备份轮换与回退、可达 session 时写回 cookie），合计 216 例 / 20 文件（另见第 29 节采集取消 2 例、第 30 节外链打开 3 例）。真实 Desktop 验收缺口（`will-attach-webview` 审批、跨重启登录保持、中文 IME 直输）见 HANDOFF.md。

## 28. v1.0.0 模式切换与面板头部收敛

- 侧栏模式切换由“下拉触发器 + 移植到 `document.body` 的 ARIA listbox”改为**左右两个常驻分段按钮**（`createModePicker` 返回的 `.dshcb-mode-picker` 内两个 `.dshcb-mode-segment`）。两态开关没有理由把非当前态藏进一次点击：两个分段始终可见，`aria-pressed` 标记当前态，一次点击即可切换。
- 语义随之简化：不再有 `aria-haspopup`/`aria-expanded`/`aria-controls`、popup、`role=listbox/option`、`activedescendant`、高亮游标与外点关闭/焦点归还逻辑，也不再向 `document.body` 追加任何节点——模式切换现在只添加它自己那一个容器及其两个按钮，释放路径只剩 `element.remove()`。公开键盘可达性由原生 button 提供（Tab 进入、Enter/空格激活），不再需要方向键/Home/End/Enter/Esc 处理。
- 视觉：分段按钮比原触发器矮（min-height 34px vs 42px）、无独立图标底色，图标 18px，当前态用白底 + 品牌色图标表示；插入位置不变（侧栏“新会话”按钮之前，仍要求 `aria-label` 与可见文本双重匹配且唯一）。
- 每个分段的 `title` 取原选项描述（`mode.workDescription` / `mode.chatDescription`），因此被删掉的下拉说明文案没有丢失。随之作废的键：`mode.keyboardWork`（该提示只在触发器上）、`web.info`、`web.sessionNote`、`panel.basicNote`（后三者只被面板头部的说明浮层使用）。
- 显示文案随后收敛为短标签：分段为「工作」「聊天」（`mode.workspace` = 工作、`mode.chatArea` = 聊天，去掉了“区”字），页面按钮为「开启新对话」（`web.home`，原“新网页聊天”）。英文侧同步为 `Workspace`/`Chat` 与 `New chat`。仅是文案改动，`mode.*`/`web.home` 的键名与用途不变。
- 面板头部移除“说明 / Info”浮层（`<details class="dshcb-web-help">`），其两段文案（`web.sessionNote`、`panel.basicNote`）一并删除。**这不是功能删减**：未登录时 `web.loginWindow` 仍直接显示在页面状态行，加载与写回结果仍由 `web.loading` + `web.restoreApplied`/`web.restoreFailed` 报告。
- 头部改为两段式布局：标题与版本徽章包在 `.dshcb-header-lead`（贴左），所有操作按钮仍在 `.dshcb-web-controls`（`margin-inline-start: auto` + `justify-content: flex-end`）整体靠右。移除 `.dshcb-spacer`（不再需要柔性占位）。窄屏（≤620px）行为不变：控件整行换行到标题下方。
- `.dshcb-mode-trigger`、`.dshcb-mode-caret`、`.dshcb-mode-popover`、`.dshcb-mode-option*`、`.dshcb-web-help*`、`.dshcb-spacer` 的样式规则删除；`prefers-reduced-motion` 与 `-webkit-app-region: no-drag` 的选择器列表同步改为 `.dshcb-mode-segment`。无 schema、错误码、存储或导航语义变化。

## 29. v1.0.0 采集滚动的可取消性

- 修复“预览后转换中途点取消，滚动停不下来”。原因：`element.executeJavaScript` **无法中断 guest 里已在运行的脚本**，而采集阅读器正是一个长时 async 函数（虚拟列表 top→bottom 走两遍，单次预算 600s）。客户端此前的 `AbortSignal` + `Promise.race` 只能让**调用方停止等待**，页面里的滚动循环毫无察觉地继续跑到底——用户看到的正是这个。
- 取消通道因此建在页面内部：阅读器在第一个 `await` 之前把自身注册到页面全局槽 `__dshChatBridgeCaptureCancel`（`WEB_CAPTURE_CANCEL_KEY`），并在每个滚动步进与每个 settle 等待上轮询；渲染侧在 abort 时用**第二个 `executeJavaScript`** 调 `captureCancelScript()` 把这个槽置为 `canceled`。取消由此在一个步进（约 150ms）内生效，而不是等走完。
- 槽的生命周期：阅读器在每个退出路径（含成功、各类失败、取消）都删除它，且仅当槽仍属于自己时才删除，否则还原为先前值——因此一次被放弃的采集留下的 `canceled: true` 不会误杀下一次采集（有测试覆盖）。槽名带插件前缀，不与页面自身状态冲突。
- 阅读器新增 `WEB_CAPTURE_CANCELED` 作为取消报告码，并加入载体 `CAPTURE_CODES` 透传集；判定顺序仍是“先看调用方是否已 abort”，因此取消永远呈现为 `WEB_CAPTURE_CANCELED`（面板文案“读取已取消或超时，未创建工作会话”），不会被降级成 `WEB_CAPTURE_UNSUPPORTED`。
- 无格式、schema、存储或导航语义变化；采集信封仍是 `scope: 'rendered-current-branch'` + `completeness: 'partial'`。
- 回归测试（`tests/web-capture.test.ts`，+2 例）：一例在 vm 上下文中记录每次 `scrollTop` 写入并在 200ms 后按渲染侧的方式触发标志，断言结果为 `WEB_CAPTURE_CANCELED` 且步进数远低于走完所需的约 100 次；另一例预置一个 `canceled: true` 的陈旧槽，断言新采集不被误杀且退出后槽被清除。该用例在去掉轮询后会**超时**（>30s 仍在滚动），正是修复前的行为，因此是有效的回归护栏。

## 30. v1.0.0 引用链接可在系统浏览器打开

- 修复“聊天窗口消息里的引用点击后没有反应”。原因：网站的引用角标是 `window.open` / `target="_blank"` 链接，webview 带 `allowpopups`，因此主进程**接受**该请求——但壳层把它交给 `browser.onOpenRequested(lease, listener)` 这条公开通道转发，而插件从未订阅。没有订阅者时请求无人接收，点击于是完全静默。
- 订阅点是 `bridge.onOpenRequested(reservation.lease, …)`，与壳层自带浏览器使用的是同一通道、同一租约语义。主进程已经先行筛选（仅 `http:`/`https:`、无用户名/密码、且非应用自身 host），并始终以 `{ action: 'deny' }` 拒绝在应用内开窗。
- 打开方式是 `window.open(url, '_blank', 'noopener,noreferrer')`，这是有意为之：桌面应用在主窗口上装了 `setWindowOpenHandler`，对 `http:`/`https:` 调 `shell.openExternal`，其余一律拒绝。渲染侧拿不到 `shell`，所以这条调用就是触达系统浏览器的受支持路径（与壳层 `app-window` 对普通 https 链接的处理一致）。
- 渲染侧不信任字符串：用 `new URL` 复检协议仅限 http/https、且无凭据，否则直接忽略。主进程已筛过一遍，这里再筛一次是为了任一侧回归都不会把 `file:`/`javascript:` 交给系统打开器。
- 订阅在 `teardownGuest()` 中随 guest 一起释放（`offOpenRequested`），且回调在 `active` 为假时不再动作，因此释放后的迟到请求不会打开浏览器。无格式、schema、存储或导航语义变化。
- 回归测试（`tests/desktop-web-carrier.test.ts`，+3 例）：断言订阅以租约建立、转发 https URL 时确实调用 `window.open`；断言 `file:`/`javascript:`/带凭据/非法 URL 一律不打开；断言 guest 销毁后订阅被解除。第一例在移除订阅后会失败，因此是有效的回归护栏。
## 31. v1.0.0 聊天模式的侧栏列出网页会话

- 需求：进入「聊天」模式后，左侧的“工作区/会话”一栏改列 DeepSeek 网页里已加载的会话标题；切回「工作」模式复原。
- 数据全部复用既有管线，没有新增读取面：行来自 `validateWebHistory()` 产出、经 `WebHistoryMonitor` 轮询的 `loaded-sidebar` 快照（每行 `{url,title}`，URL 仅接受 `chat.deepseek.com/a/*/s/*`），点击走 `controller.openWebConversation(url)`（`webConversationUrl()` 复检 → `webCarrier.open({url})` → 确保聊天面板在前）。不产生本地档案、不写 DSH 会话、不提交草稿。
- **只加自己的节点，不动宿主节点**：宿主侧栏的 `regionArea`（`sidebar.workspaces` 唯一槽）被标记 `data-dshcb-region-replaced`，我们的容器插在它**紧前面**；隐藏规则写作 `.dshcb-web-region ~ [data-dshcb-region-replaced]`，依赖我们的容器存在。因此容器一旦消失（插件卸载、宿主重渲染把它挤掉），规则自动失效、宿主区域自行复原——不会出现“宿主区域被藏起来而我们的列表也没了”的空栏。宿主元素只被加了这一个属性，从不被移动、改写或删除；隐藏态下它仍挂载，滚动位置与筛选状态不丢。
- 挂载判据抽成纯函数 `regionAction(chat, collapsed, regions)`，返回 `visible | hidden | idle | release`：非聊天模式 → `release`；`regions === 0`（宿主重渲染的空窗）或 `> 1`（无法确定哪一列是侧栏）→ `idle`，既不创建也不销毁；折叠成 rail → `hidden`，只 `setVisible(false)`，列表与滚动位置存活；其余 → `visible`。类名后缀而非完整类名，因为宿主用 CSS Modules：前缀随版本漂移、导出名 `regionArea` 稳定。
- 真正的销毁只剩两处：离开聊天模式、插件卸载。刻意把“暂时看不见”和“暂时不在 DOM 里”都当作非终态——宿主每点一次会话都会重渲染侧栏并空出一帧，把这个空窗当成“宿主没有这个槽”去重建列表，症状正是“标题回到顶部、高亮却正确”。容器被宿主摘下时用**同一个节点**重新插回并 `restoreScroll()`（重新插入会重置滚动条），标记随锚点移动、旧锚点上的标记会被清掉。
- 列表内容只作镜像，不做全量承诺：搜索为本地过滤；渲染不做本地分页（条数由校验上限约束），末尾只有一个控件。它位于列表末端，滚到底部同样触发（距底 24px、800ms 冷却、程序化恢复滚动后 300ms 内忽略 scroll）；请求未带来增长即判定到底，控件就地变成“再读一次”，一次点击就真的重试。该控件**除请求在途外永不禁用**：任何相位下点击都会真的重读一次——网页侧栏折叠时读取返回 `sidebar-closed`，行内文案就地改为“网页侧栏未展开，展开后可继续加载”，而自动触发仍要求相位 `ready`（读不到的列表不值得反复滚）。未登录/未加载/暂停/空/无匹配各有独立文案，失败优先于空态，二者不合并。标题不落盘。

**一次性提示自动过期（1.0.52）**：删除被拒这类**一次性事件**文案（`error.WEB_DELETE_*` 等）显示 5 秒后自动清除，连续失败会重置计时以保证最新一条得到完整时长。理由是它属于"新闻"而非"状态"：失败文案优先级高于相位文案，永久悬挂会让已经恢复的列表继续顶着一句旧抱怨。相反，**相位文案**（网页侧栏折叠、已到末尾、面板暂停）描述的是仍然成立的事实，不做过期——隐藏它会让用户在空面板前失去唯一的解释。两者的区分就是这条规则的全部，两个方向都有用例。

**分组来自网页自己打的组头（1.0.53）**：侧栏按网页的分段显示（今天 / 昨天 / 7 天内 / 30 天内，更早按月）。分组**不在插件里计算**：网页会话行**不带任何日期**，日历切分完全在网页自身的 store 里（实测 `useGroupedSession` 按 `updatedAt` 的 `startOf('date')` 差值切成 `todaySessions` / `yesterdaySessions` / `days7Sessions` / `days30Sessions` / `previousSessions`，`previousSessions` 再按 `YYYY-MM` 分月），所以唯一诚实的来源就是网页**已经打印出来的**那个组头——组头文案逐字复制，插件的多语言不参与，因为它是网页的语言选择。**定位按结构而非类名**：那些哈希（`f3d18f6a`、`_3098d02`）逐版本变化，钉死类名的读取器会在网页下次发版时静默退化成一条平铺列表；不随发版改变的是形状——组头是**不含行、不含控件、只有短文本**的兄弟节点，且文本含字母或数字（行尾的 `⋯` 只有标点，不能变成段名）。组头按**连续段**输出，所以冻结顺序时把新行追加进读者正在看的那一段不会重复打印段名；某段的最后一行消失时，段头一并移除。**没有段的行不给段头**（置顶会话就属于这种），不猜一个。

**删除不再二次确认（1.0.53）**：行菜单里的「删除」**点了就删**，直接驱动网页端删除。原先面板内有一条自绘确认栏，它存在的原因是更早的版本调用原生 `confirm()` 而 webview 里看起来毫无反应——正确的修法是**不再依赖原生对话框**，而不是在每次删除前多加一个决策点。取代确认的不是另一个提示，而是让误触不可能构成删除：**右键改为打开行菜单**（不是删除），菜单项才是那个刻意的动作；删除被拒仍在提示行报告、且行仍留在列表里（只有网页确认删除才算证据）。

**置顶与删除共用同一条读取链（1.0.55）**：行菜单在「删除」上方增加「置顶 / 取消置顶」。置顶在网页上是**与删除完全相同的旅程**——先把该对话打开（行菜单只在当前对话上存在），再打开行菜单，再按那一条——所以读取器增加 `action: 'delete' | 'pin' | 'unpin'`，而不是复制第二份实现；删除链路里那些实测细节（悬停 chrome、预渲染弹层、列表在其下方重建）复制一份就得重新踩一遍。**成功必须回读、不能假定**：置顶不删除任何东西，所以「行是否消失」是错的问题，读取器改为重新打开该行菜单、确认网页现在提供的是**相反**那个动作。这一条在真实场景里是必要的：网页对置顶数量上限的拒绝以 toast 呈现且菜单项不变，若按「按过了就算成功」判定会误报成功。

**置顶后必须用 resync，不能用 refresh（1.0.57）**：置顶/取消置顶确认成功后，载体侧要重新读取列表——但只能走 `resync()`，**不能走 `refresh()`**。`refresh()` 在已有读取在飞时**直接返回**，而置顶刚让 guest 走完一次导航与自身重渲染，那一刻几乎必然有读取在飞，于是确认后的新状态谁也看不到（用户报的"置顶/取消置顶后侧栏没更新"正是这个）。`resync()` 是"读者的手势"通道：**从不丢弃**、当前读取一结束就执行，并携带"可读取折叠侧栏"的许可（网页在重载后会恢复它自己的折叠偏好）。

**置顶要连组头一起应用，否则只是「今天的第一条」（1.0.62）**：1.0.61 改为本地更新后只写了 `pinned` 标志，而侧栏是**按组头分段**渲染的，于是行被提到最前、组头仍是「今天」，看起来就只是「今天里排第一」而不是置顶。现在置顶读取器在判定时已经走过的网页分区结构，**顺带把网页打印在该行上方的组头文字一并返回**（置顶成功后是「置顶」，取消后是「今天」或「昨天」，网页把它放哪就是哪），侧栏据此归档。这仍遵守本功能的核心规则：**组头只能来自网页，永不虚构**——本地凭空写「置顶」等于猜网页文案，下次读取还得纠正；因此网页没有报告组头时保留原值，不做替换。

**置顶与删除同样「只应用一个事实，不重读页面」（1.0.61）**：用户指出删除一步到位而置顶要网页侧栏反复开合，问得对——**差异出在插件侧，不是网页要求**。删除成功只把「这一行没了」这一个事实写回本地列表（`forget`）就结束；而置顶此前是**重读整个页面**，而重读是允许在此期间展开网页折叠侧栏的，并且为了对付慢重绘还被调用了**两次**（600ms / 2000ms）——两次可能各自开合一次，正是用户看到的「折叠、展开、再折叠、再展开」。现在置顶与删除同构：插件驱动的是网页自己的菜单、网页已经接受，所以插件只需把「这一行现在置顶 / 不再置顶」写回自己的列表（`setPinned`），行移到最前或去掉标记，然后结束，**不读页面**；分区文字交给常规空闲轮询自然更新。`resync(expandSidebar?)` 也不再硬编码授予展开权限：**刷新**按钮仍然授予（网页重载后会恢复自己的折叠偏好，不授予则列表永远回不来），而仅仅反映插件刚做过的改动的读取不授予。取消置顶时同时清掉该行遗留的分组文字，避免它离开置顶区后仍被归在「置顶」下。

**置顶的自身验证要从网页分组读（1.0.60）**：判定「置顶是否生效」曾靠重新打开该行菜单看是否变成相反动作，但**换分区的行会被重绘**，按旧位置查找必然落空，于是网页明明成功、插件却报「取消置顶没有完成」，而重读又被绑在这个错误判定上，侧栏便永久停在旧状态。现行判据问的是唯一不会过期的问题：**按 href 在全列表中找到该行，看它当前是否位于置顶区**（置顶区组头是工具条，比时间组头多带一个类；只看类名数量，不看具体哈希）。删除与置顶也不再共用同一套证明：「行是否消失」对删除为真、对置顶永远为假，先问它会饿死真正适用的那个判定。**重读不再受判定结果约束**——网页可能已改而插件判断错了，判定不允许压制证据。

**置顶区判定按组头形状，不按「是否可点」（1.0.56 修正）**：1.0.55 用「组头是不是折叠控件」来认置顶区，**只在置顶超过 10 条时成立**——不足 10 条时同一个组头渲染成纯文本，于是普通账号的置顶区与「昨天」完全同形，区内每行都被当成普通未置顶行（用户截图正是此现象）。现行判据是组头自身形状：置顶区组头除公共组头类外**多带一个类**（它是带内边距的 flex 工具条，而时间组头是裸文本）。按「类名多于一个」判定而不是认具体哈希，因为哈希逐版本重建。另两处同批修正：行菜单的置顶项**每次渲染都重贴文案**（否则复用的行永远停在建行时的「置顶」，从网页置顶的对话在本插件里再也取消不了），点击时按**按下那一刻**的状态取方向而不是闭包里的旧值；以及**置顶行豁免冻结顺序**——冻结时新行一律追加到末尾，而从网页置顶的行对该顺序而言正是「新行」，会被排到一百条之后，看起来就像置顶没生效。

**置顶行保留自己的组头文字（1.0.57 修正）**：置顶行此前只上报一个 `pinned` 标志、并把 `group` 丢掉，结果是那些行悬在时间线之上却**没有任何组头**——用户直接报了「置顶两个字没有了」。现在置顶行**保留网页打印的那个组头文字**（置顶），与其他分区一致；`pinned` 只负责决定菜单动作与排序，两者相互独立。同时 `mergeItems` 不再保留已被网页重新渲染过的旧描述：置顶状态与分组都是读者会当场改变的性质，留着旧值会让已取消置顶的行继续显示「取消置顶」并继续被排到最前。：1.0.55 用「组头是不是折叠控件」来认置顶区，**只在置顶超过 10 条时成立**——不足 10 条时同一个组头渲染成纯文本，于是普通账号的置顶区与「昨天」完全同形，区内每行都被当成普通未置顶行（用户截图正是此现象）。现行判据是组头自身形状：置顶区组头除公共组头类外**多带一个类**（它是带内边距的 flex 工具条，而时间组头是裸文本）。按「类名多于一个」判定而不是认具体哈希，因为哈希逐版本重建。另两处同批修正：行菜单的置顶项**每次渲染都重贴文案**（否则复用的行永远停在建行时的「置顶」，从网页置顶的对话在本插件里再也取消不了），点击时按**按下那一刻**的状态取方向而不是闭包里的旧值；以及**置顶行豁免冻结顺序**——冻结时新行一律追加到末尾，而从网页置顶的行对该顺序而言正是「新行」，会被排到一百条之后，看起来就像置顶没生效。

**分组取「行之前最近的那个组头」（1.0.55 修正）**：同层里组头在前、该段的行在后，所以**最后一个**位于该行之前的组头才是它所在的段。此前取第一个匹配会把同一段里**前一条对话的标题**当成组头，也会让置顶行继承置顶区块上方的「今天」而被打上不属于它的日期。行锚点本身同样是「短文本、内部无链接」，因此组头判定必须显式排除 `a` 元素与其 `href`。
- 侧栏样式表受既有约束：每条选择器必须以 `.dshcb-` 开头（`tests/client-bundle.test.ts` 强制），因此隐藏规则写成以 `.dshcb-web-region` 开头的兄弟选择器，而非独立的属性选择器。
- 回归测试（`tests/sidebar-region.test.ts`）：`regionAction` 的四种结果；标题渲染与容器标记；点击经端口而非裸 href；当前会话 `aria-current` 不重建行；刷新/加载更多分别以 `false`/`true` 调用端口；到底后单次点击即重试；网页侧栏折叠时控件仍可点、文案就地说明、且不会自动反复请求；无新增时停止自动请求；本地过滤与无匹配文案；各失败与空态文案；空列表隐藏搜索框；销毁后脱离宿主且迟到的快照不再重建。`tests/dom-stub.ts` 补了 `insertBefore`（真实挂载路径在用），使该路径可被同一套语义 DOM 覆盖。

## 32. v1.1.5 采集弹窗的条数核对与导入模式选择

两项需求都落在「核对当前网页对话」这一个弹窗里：保存前要说清**究竟有多少条会真的写进工作会话**，以及**导入后按哪个模式运行**。

**条数核对必须点名 `kept`，不能只给一个总数（1.1.5）**：弹窗原先只打印一行括号汇总（保留 / 采集 / 列表位置）。读者无法从这一行看出哪个数字才是最终写进会话的条数，于是一旦两个数不一致，看起来就像"采集完了但保存少了一半"。现在 `CaptureCountCheck` 按三件事分别说话：

- 一致时：`capture.verifyMatch`，明写"采集 N 条，将写入工作会话 N 条"。
- 预览里删过消息时：`capture.verifyRemoved`，把 `removed` 单独点出来，而不是让读者自己做减法。
- 列表跳位时：`capture.verifyGap`，说明"走到第 N 个位置、采到 M 条、中间 K 个位置没有内容"，并指出这些位置**已按「内容未渲染」保留占位**——占位是条数的一部分，不是丢条。
- `kept > captured`（正常删除不可能出现）：报 `capture.verifyUnwritten` 并提示先别保存。这说明重建链路坏了，此时说"保留 500 / 采集 480"只会让人更糊涂。

**这里只比对条数，不比对正文**：正文一致性由保存时的 `verifyHistoryConsistency`（原文与归一化历史必须可互相复现）和 Host 播种后的 `readback` 各自把关，二者不一致是**直接失败导入**而不是显示警告。因此这个弹窗里的提示只描述传输规模，不承担内容正确性。

**模式只能在创建时选，事后改不了（1.1.5）**：`agentPresets.select()` 对"日志已记录 preset 的会话"抛 `agent-preset/locked`，而导入在创建时就写了 `meta.agentPreset`（`history-service.ts`），所以**导入后再切模式是不可能的**。据此：

- 选择器放在采集弹窗、保存之前，并在多于一个模式时用 `capture.presetHint` 明说"会话创建后模式即固定，想换请重新导入"。
- `WebCaptureState.presetChoices` 来自 `HistoryRemote.listPresets()`（Host 侧走 `agentPresets.remoteExportList()`）：只有 `remoteExportList` 带 `isDefault`，"默认"这个事实才是可显示的。`broken` 的声明**不列出**——选了也组不出可用会话。
- 默认模式**预选中**，因此不动这个控件的读者得到与旧版本完全一样的结果。
- 名单读不到时（`presetError`）导入**照常进行**，走 Host 默认模式，只在弹窗里加一行 `capture.presetUnavailable`。这是刻意的降级方向：模式选择是便利功能，不该让它拦住一次已经采集好的导入。
- `chooseWebCapturePreset` 只接受名单里存在的 id。旧一次读取留下的选项不能变成"用已不存在的模式创建会话"。

**信封只允许长出一个字段（1.1.5）**：`HistoryImportRequest` 仍是"四个键，或者四个键加 `agentPreset`"，键数不符即拒绝——这条边界靠数键数来挡住不认识的字段，所以新增字段必须同时放宽校验。`agentPreset` **缺省时整个键不出现**（不是 `undefined`），因为 retry 的 `identity` 是请求的规范化 JSON 哈希：带一个 `undefined` 键会让同一操作重试时哈希变化，从而被当成"请求身份改变"。`PresetChoice` 定义在 `shared/contracts.ts`（`history-rpc.ts` 重新导出），因为 Ports 与 wire 都要用它。

**归档记录里的整数是 V8 zigzag varint，直接当无符号读会正好翻倍（实测教训）**：核对 `messageCount` 时曾把 IndexedDB leveldb 记录里的 varint 按无符号解出 `1040`，并据此判断"归档 1040 条、DSH 只有 521 条，少了将近一半"。**这个结论是错的**：V8 `ValueSerializer` 的 `kInt32`（tag `I`）载荷是 **zigzag** 编码，正确解码为 `520`；同一个记录里 `originalBytes` 也从误读的 3045184 还原为 1522592，**两个数恰好都翻倍**——这正是 zigzag 的特征，而不是巧合。用修正后的数字核对，归档 `history.messages`、DSH 会话内容消息、摘要 `messageCount` **三处都是 520**，1:1 无截断（DSH 侧统计出的 521 含 1 条挂在首条 `user/message` 上的引用上下文头，实际内容消息 520）。

教训有两层：**其一**，跨编码读取（这里的 zigzag、V8 结构化克隆头）必须先用一个已知值反证解码器，否则"看起来不合理的大数字"其实是解码错误。**其二**，把这种未证实的数字当场报给用户"少了将近一半"，比不说更糟——比对必须在同一套可信数值上做，做不到就先说做不到。

**回归测试（`tests/capture-preset.test.ts`）**：默认模式被预选中；已知 id 可切换、不在名单里的 id 被拒；名单读不到时仍进入 `ready` 且 `presetId` 为空、`presetError` 有值；信封携带合法 preset、缺省时键不存在、非法 id 与多余键被拒（snapshot 经真实 `buildWebImport` 生成，不用手写假数据）。

**DSH 侧栏网页会话显示开关（1.2.2）**

- 设置页新增第二个勾选框「用 DSH 侧栏显示网页会话 / Use the DSH sidebar for web conversations」，默认开启（与之前行为一致）。勾选时聊天模式继续用网页「网页会话」列表替换 DSH 原生项目/会话区域；取消勾选后立即释放该区域：插件容器和 host 区域上的 `data-dshcb-region-replaced` 标记一起移除，`regionArea` 恢复显示 DSH 自己的项目与工作会话内容。再次勾选时按当前 `regionAction` 规则重新建立区域，无需刷新页面。切换「聊天 / 工作」、新建网页对话入口与历史镜像逻辑不变。
- 状态：新增 `src/storage/sidebar-preference.ts`，使用浏览器 localStorage key `dsh-webchat-bridge-plus.use-dsh-sidebar.v1`（`'false'` 表示关闭，缺省/其他值表示开启）。`createDshSidebarPreferenceStore()` 提供 `getSnapshot()`、`subscribe()`、`setEnabled()`；设置页组件与 `installDesktopLayout` 共享同一个 store 实例，修改后既更新内存并通知订阅者，也执行 `setItem` + `getItem` 读回确认。写入失败时本次运行仍采用新选择，设置页显示 `PLUGIN_SETTINGS_UNAVAILABLE`，重启后可能恢复旧值。
- `installDesktopLayout` 订阅该 store，并将 `sidebarPreference.getSnapshot()` 作为第四个参数传给 `regionAction(chat, collapsed, regions, useDshSidebar)`；`useDshSidebar === false` 在任意聊天/侧栏状态下返回 `release`，因此不会建立或保留插件侧栏区域。卸载时取消该订阅。历史监控的被动读取与快照逻辑不因此改变。
- 设置页组件由 `LoginConsentSettings` 重命名为 `PluginSettings`，同时渲染登录保存开关和 DSH 侧栏显示开关，两个开关各有一段中英文提示；错误写入读回失败时在设置页显示错误横幅。
- 回归测试：`tests/sidebar-preference.test.ts` 新增 4 个（默认开启、读取已存选择、写入/读回/通知、写入失败仍保留运行时选择并返回 `PLUGIN_SETTINGS_UNAVAILABLE`）；`tests/sidebar-region.test.ts` 增加关闭状态下 `release` 的判定；`tests/desktop-layout.test.ts` 检查订阅和第四参数接线；`tests/panel-render.test.tsx` 检查两个开关的默认/勾选状态及聊天区头部不再出现控件；`tests/client-bundle.test.ts` 检查设置页注入 carrier 与 sidebarPreference。

**登录开关移入插件详情的设置页（1.2.1）**

- 界面：`保存登录状态 / Save login` 勾选框从聊天区头部按钮行移除，改注册到插件详情页「设置」标签的 `plugins.bundle.config` 槽位（key 为包名 `dsh-webchat-bridge-plus`），在「包含的组件」上方显示；勾选框下方显示中英文提示，说明开启后在本机保存、DSH 重启后仍保持登录，取消勾选会立即停止保存并清除已保存的登录。
- 状态与行为不变：设置页组件与聊天区共用同一个 `carrier` 实例；初始值来自浏览器 localStorage 的 `dsh-webchat-bridge-plus.login-consent.v1`，读取和写入仍由 `src/storage/login-consent.ts` 负责。勾选调用 `carrier.setLoginConsent(true)` 后立即执行一次保存；取消勾选调用 `carrier.setLoginConsent(false)` 后立即清除快照与备份，仍先等待进行中的保存落定。guest 尚未创建时取消勾选会记为待清除，等首次挂载后执行。会话快照的权限、站点范围、HttpOnly 剔除与宿主会话/分区归属核验不变。
- 兼容：`plugins.bundle.config` 是公开的插件管理插槽，`@deepseek-ai/dsh-client-ui-plugin-manager` 仅以开发依赖引入类型，不进入 `lib/client.js` 的外部模块表；支持范围内的旧宿主若未声明该插槽，`ctx.slots.inject` 会等待声明，不阻塞聊天区其他功能。
- 回归测试：`tests/client-bundle.test.ts` 验证设置页槽位注册的 key、locale 与注入的 carrier；`tests/panel-render.test.tsx` 验证聊天区头部不再出现勾选框、设置页复选框的未勾选/已勾选渲染、提示文案，以及 `view: 'summary'` 不渲染内容。

**DSH 0.4.0-rc.1 兼容：环境目录与会话数据创建（1.2.0）**

- **工作区目录**：0.4 的 `Workspace` 不再有 `path`，主目录改读 `workspaceRegistry.environments.mainDirectory(workspace.defaultEnvironmentId)`；旧宿主的 `workspace.path` 仅作回退。导入创建的会话以该目录写入 header `cwd`；已存在的导入只用回执身份（`existingReceipt`）和 `workspaceId` 识别，不再要求旧会话的 `cwd` 等于工作区当前主目录（0.4 允许修改默认环境的目录）。回读核对使用导入实际持有的 `cwd`（新建时取创建目录，重试时取已存会话的 `header.cwd`）。
- **带 seed 的会话创建**：0.4 的 `ctx.agents.create()` 拒绝非空 `seed`（`AGENT_INVALID_OPTIONS`）。宿主在存在 `ctx.sessionData` 时走公开路径：`sessionData.create(sessionId, { cwd, agentPreset }, { seed, signal })` 取得可写 `SessionData`，再 `agents.createFromData(data, { agentOptions, setup, signal })`。`createFromData` 失败时对已取得的数据调用 `close()`（幂等）。不存在 `sessionData` 的旧宿主才回退到旧 `agents.create({ sessionId, seed, meta, agentOptions, signal, setup })`。
- **类型与服务**：`MessageSourceMap` 的自定义条目改在 `@deepseek-ai/dsh-llm/types` 声明；开发依赖对齐 0.4.0-rc.1 与 Cordis 4.3.0，并加入 `dsh-session-data`、`dsh-session-query`、`dsh-session-title` 类型包。
- **Cordis 关联键**：Remote 命名空间优先用 `remote:<namespace>` 查询（0.4），仍回退到旧的 `remote.<namespace>`。`HISTORY_HOST_SERVICES` 增加 `sessionData`；闭合故障词表增加 `SESSION_DATA_SERVICE_UNAVAILABLE`、`SESSION_DATA_CORRUPT`、`AGENT_INVALID_OPTIONS`。
- **兼容声明**：`engines.dsh` 为 `>=0.2.1-rc.3 <0.5.0-0`（先迁移表面再放宽上界，不是版本豁免）；`typert-protocol` peer 接受 `^0.3.0-rc.1 || ^0.4.0-rc.1`。
- **回归测试**：`tests/history-service.test.ts` 新增 3 个（0.4 路径调用 `sessionData.create` + `agents.createFromData` 且不走 `agents.create`；从默认环境读取目录并容忍之后改目录后的重试；启动失败关闭创建的 SessionData），原有 12 个继续覆盖旧回退路径。全量 480 个测试 / 30 个文件通过；真实 0.4.0-rc.1 桌面导入与界面仍需重启新构建后验收。

**很旧的会话也能删除：先翻回网页列表里的那一行（1.1.13）**

读者报告：从 DSH 侧栏删除一条非常久的历史对话时，提示「网页列表里找不到这条对话了，可能已被删除；点一次刷新即可同步」，但对话明明还在。根因不是会话真的不存在，而是**镜像比网页 DOM 记得更多**：

- 网页会话镜像（`mergeItems`）按设计保留已经见过的行，打开会话后的一次较窄读取不会缩短列表；而网页自己的侧栏在导航后会重新挂载，只渲染第一批（实测 1000+ 行会缩回 100 行）。`openAndSettle` 打开目标会话会重新加载 guest 文档，旧会话的锚点因此不在新 DOM 里。
- 原来的 `locateRow()` 只查当前 DOM；第一批以外的旧行一律被当作「找不到」。

修法（删除、置顶、取消置顶共用的行读取器）：

- **滚动只有一份实现**：新增 `src/adapters/deepseek-list-scroll.ts` 的 `advanceWebsiteList(root, reachRounds)`。历史读取器的 `reachBottom`（侧栏滚到底自动加载更多、以及列表末尾「加载更多」按钮最终调用的就是它）改为委托给这个函数；删除/置顶读取器的 `locateRowThroughMore()` 也调用它。两个 guest 脚本都由 `webHistoryScript` / `webDeleteScript` 通过 `options.advanceList` 注入同一份函数源码，而不是各写一套循环。
- 第一次 `locateRow()` 找不到时，调用 `locateRowThroughMore()`：每一轮先执行共享的 `options.advanceList(root, options.reachRounds)`（找到列表里真正溢出的最深滚动容器，滚到末尾；若已在末尾先回退 400px，因为网站只在真实的滚动过渡上取下一批），然后轮询等待目标锚点出现或 `countRows()` 增长；增长后再次执行同一手势，直到找到目标或列表不再增长。
- 有限度：连续 `quietLoadRounds`（2）轮、每轮 `rowWaitMs`（4500ms）都没有新行就结束；脚本总预算 `rowSearchMs`（240000ms）。行操作总超时 `DELETE_TIMEOUT_MS` 从 45s 提高到 300s，guest 传输超时再多给 5s，避免长但仍在推进的列表被中途取消。
- 找到行后先 `scrollIntoView({ block: 'center' })` 把目标行放进视口，再驱动它的悬停按钮/菜单（菜单定位依赖行的测量框）。第一批内能找到的近期会话走原路径，不做额外滚动。
- 错误码不变：只有把列表翻到不再增长仍找不到，才返回 `WEB_DELETE_ROW_NOT_FOUND` / `WEB_PIN_ROW_NOT_FOUND` / `WEB_UNPIN_ROW_NOT_FOUND`。
- 回归测试：`tests/delete-old-row.test.ts` 6 个（查找顺序、历史脚本与删除脚本内嵌的是同一个共享滚动函数、等待轮询在模拟分页侧栏上第二批找到目标、列表结束时及时放弃、时间预算进入 guest payload）；`tests/desktop-web-carrier.test.ts` 新增 1 个确认预算随脚本传给 guest。合成测试通过；真实网站的极旧会话删除仍待实机验收。

**连续删除排队执行，不再吞掉第二次删除（1.1.12）**

读者报告：删除一条会话时插件会操作网页侧栏；自动操作还在进行时，再点另一条会话的删除没有任何效果。根因是 `sidebar-region` 用单个 `pendingDelete` 布尔值表示「正在删除」，第二次 `deleteNow()` 命中后直接 `return`，请求被静默丢弃；`pendingPin` 也是同样的形状，并且删除与置顶之间没有互斥。

- **行操作串行队列**：删除与置顶/取消置顶共用一个 FIFO 队列，一次只驱动一个网页菜单。读者在一条删除进行中仍可对另一条会话发起删除：请求入队，前一条落定后按点击顺序继续执行。同一 URL 的完全重复请求（进行中或排队中）仍会被忽略，不会对同一条会话重复操作。某条被拒绝只在提示行显示错误，不会取消排在后面的请求。
- **忙碌提示**：删除进行中时提示行显示 `正在删除…` / `Deleting…`；错误提示仍优先。排队中的点击因此不会看起来像死按钮。
- **等待页面稳定**：`DesktopWebCarrier.deleteConversation()` 与 `setPinned()` 不再在 `phase !== 'ready'` 时立即返回 `WEB_HISTORY_UNAVAILABLE`。若 guest 正在 `loading` 或 `starting`（上一条删除可能让网站跳转），最多等待 `OPEN_SETTLE_MS`（15 秒）到 `ready` 再开始导航到目标会话；`idle` / `error` 状态或超时仍按 `WEB_HISTORY_UNAVAILABLE` 拒绝，挂载代次变化或被取消仍返回对应的 canceled 错误码。
- **回归测试**：`tests/sidebar-region.test.ts` 63 个（新增：第一条删除进行中时第二条不同会话的删除入队并按顺序执行、等待期间显示忙碌提示、第一条被拒后仍继续执行队列中的第二条）；`tests/desktop-web-carrier.test.ts` 46 个（新增：guest 正在加载时删除会等待页面稳定后继续，而不是立即拒绝）。全量 468 个测试 / 29 个文件通过；真实网站的连续删除仍需实机验收。

**保存/恢复/清除核验宿主会话与分区归属（1.1.11）**

市场审核要求「保存、恢复和清除都核验宿主会话与分区归属，旧宿主无法核验时也要拒绝」。实现：

- **绑定本次 guest 归属**：新增 `POST /api/dsh-webchat-bridge-plus/session/bind`。客户端在 `dshDesktop.browser.acquire(identity)` 拿到 `{lease, partition}` 后立即登记；宿主检查分区格式（`dsh-sidebar-browser-<uuid>`）与租约格式（UUID），把这对值绑定到通过鉴权的宿主会话（0.3 按 `peer.id`，0.2 归为 legacy 会话），并在 peer 结束时删除绑定。
- **宿主会话核验**：四条会话路由都显式声明 `auth: 'required'`。DSH 0.3 从 handler 第三参取已认证 peer：必须存在、`principal.kind === 'owner'`、`signal` 未中止，否则 401/403；DSH 0.2 handler 没有 peer，改用 `ctx.get('connection').requestRejection(req)`（返回拒绝码即拒绝，抛错按 403 处理）。两者都无法核验（旧宿主缺该方法、或 peer 字段不全）时返回 401，fail-closed。
- **分区归属核验**：save / restore / clear 都要求请求体带 `lease` 且与 `partition` 一起等于当前宿主会话绑定的那对值；未 bind、改租约、改分区一律 403 `guest partition is not owned by this host session`。clear 之前不读请求体，现在同样校验后才删文件。save 仍要求 `origin: https://chat.deepseek.com` 与 `consent: true`，restore 仍要求 `consent: true`。
- **客户端 fail-closed**：`bindGuestSession()` 失败时 `sessionBound = false`：恢复跳过，`mayPersist()` 返回 false，连接持久化（定时器、页面加载、unload beacon）全部停止；网页聊天本身仍可用，只是登录不再跨重启。请求携带 `lease` 的路径：bind、restore、save（含 unload beacon）、clear。
- **回归测试**：`tests/guest-session.test.ts` 25 个（新增：无宿主会话凭证、非 owner/已结束/无 id 的 peer、跨宿主会话与未绑定/错租约/错分区、非法 bind、0.2 legacy 通过/拒绝/抛错/非法状态、全部路由仅 POST）；`tests/desktop-web-carrier.test.ts` 45 个（acquire 后先 bind 再 restore、restore/save/clear/beacon 均带 lease、bind 被拒时不做恢复/保存/读存储）。

**勾选即时生效，取消即时清除（1.1.9）**

1.1.8 的同意开关只在 5 秒定时保存时生效，读者点了勾选框还要等，取消后磁盘上的快照也还在。1.1.9 把两者都改成即时：

- `setLoginConsent(true)` 直接调用一次 `saveGuestSession(true)`，不等定时器；
- `setLoginConsent(false)` 调用 `clearSavedSession()`，先等正在进行的那次保存落定（避免它在清除之后又把文件写回来），再 `POST /api/dsh-webchat-bridge-plus/session/clear` 删除 `session.json` 与 `session.json.bak`；此后所有保存（定时器、did-finish-load、unload beacon）仍被 `mayPersist()` 拒绝；
- 界面：勾选框从状态区移到头部按钮行、紧挨「刷新 / 重试」右侧，文案缩为「保存登录状态」，状态区不再放说明段落；
- 回归测试：`tests/guest-session.test.ts` 新增清除路由三条（删除快照与备份、空目录不报错、仅 POST + 拒绝远程）；`tests/desktop-web-carrier.test.ts` 把原来的「同意后开始保存」改成断言勾选后不等定时器就保存、取消后立刻清除且定时器不再写。

**登录快照的采集边界与明确同意（1.1.8）**

市场审核指出「当前发布包保存的登录数据超出了说明范围」，要求**限制采集与恢复的站点和分区、排除 HttpOnly Cookie、并在保存前取得明确同意**。三项都已落到代码里：

- **只限官方站点与 guest 分区**：`captureCookies()` 只向 Electron 查询 `https://chat.deepseek.com/` 的 Cookie（传 `url` 查询，不再读整个分区 jar）；`isOfficialCookieDomain()` 再按域名过滤（`chat.deepseek.com` 与 `.deepseek.com`）；分区仍由 `GUEST_PARTITION` 正则限定为壳层签发的 `dsh-sidebar-browser-*`。保存请求必须携带 `origin: https://chat.deepseek.com`，否则 400。
- **排除 HttpOnly**：`sanitizeCookies()` 在 `captureCookies()`、`readSnapshot()`、`restoreCookies()` 三处同时剔除 `httpOnly === true` 的 Cookie；读取历史快照时也过滤，旧文件里的 HttpOnly 条目不会再被写回分区。
- **保存与恢复都需要明确同意**：客户端 `src/storage/login-consent.ts` 记录读者选择（默认 false）；WebChat 面板提供勾选框。未同意时：guest 不加载存储读取脚本、不发 `session/restore` 请求、`mayPersist()` 拒绝一切快照写入（含定时器、`did-finish-load`、unload beacon）；宿主路由对缺 `consent: true` 的 restore/save 直接拒绝（restore 返回空载荷并带 `login consent required`，save 不写盘并返回 `ok: false`）。同意后保存请求携带 `consent: true` 与 `origin`。
- 回归测试：`tests/guest-session.test.ts`（16 个）覆盖仅采官方非 HttpOnly Cookie、只写回非 HttpOnly 与官方域名、无同意拒绝、非官方来源拒绝；`tests/desktop-web-carrier.test.ts`（43 个）覆盖默认不读不写、同意后开始保存且带 `consent/origin`。


**深度思考采集（1.3.0）**

- **设置**：插件详情「设置」标签新增第三个勾选框「采集深度思考内容 / Capture deep-thinking content」，**默认关闭**，localStorage key `dsh-webchat-bridge-plus.capture-reasoning.v1`（仅 `'true'` 开启；缺省/其他值关闭）。`createCaptureReasoningStore()` 提供 `getSnapshot()` / `subscribe()` / `setEnabled()`；写入后读回确认，失败时本次运行仍采用新选择并返回 `PLUGIN_SETTINGS_UNAVAILABLE`。`PluginSettings` 与 `ChatBridgeController` 共享同一个 store，每次开始采集时读取当前值。设置页不新增错误码、路由或生产依赖。
- **Port**：`WebCarrierPort.captureCurrent(signal, onProgress?, options?)` 增加可选 `WebCaptureOptions { captureReasoning?: boolean }`；`currentConversationScript(staticOnly?, maxWalkMs?, captureReasoning?)` 仅在该值为 true 时把 `captureReasoning: true` 写进 guest 参数。`DesktopWebCarrier` 同一选项贯穿第一次走查和第二次静态读取，第二次子集比对同时核对 `reasoningSteps`。
- **关闭时**：reader 不扫描思考标题、不点击页面、不读取 `.ds-think-content`；捕获信封记录 `reasoning: { status: 'disabled', messages: 0, steps: 0 }`。
- **实时进度**：`CaptureProgress` 增加 `reasoningSteps`（已读取的思考片段数，关闭时为 0），`captureProgressScript` 对旧 slot 缺省值归一为 0；加载进度行显示「已获取 N 条（其中深度思考 X 条）」，不再显示中间缺口警告。最终的条数核对与未渲染占位规则不变。
- **开启时**：reader 对每条助手消息识别思考折叠区；仅在折叠态点击思考标题根节点展开，等待（上限约 1.5 秒）并读取全部 `.ds-think-content` 片段（按 DOM 顺序、用现有 Markdown 重建），随后在 `finally` 中再次点击同一标题恢复折叠，并有界等待片段卸载。原本已展开的条目不点击、保持展开。取消或读取失败也先恢复。标题识别使用当前构建的 `._245c867`/折叠态 `._34a54ec` 与渲染标题（`已思考（用时 N 秒）`/英文 `Thought for N second(s)` 等）并回退到结构/可点击祖先；排除 `.ds-assistant-message-main-content` 正文内的同名字样。检测到标题却无可靠点击目标时记为 `unsupported`，不猜测控件。
- **信封报告**：现行 `WebConversationCapture.reasoning`（新格式必填）为 `{ status: 'captured' | 'partial' | 'none' | 'unsupported' | 'disabled', messages: number, steps: number }`；`captured/partial` 要求计数为正且 `steps >= messages`，其余状态计数为 0。计数描述页面走查时读到的助手消息数与片段数（不因预览删减消息而重写），UI 另有 `legacy` 文案用于缺少报告的历史 v2 档案。
- **消息模型**：`ImportedMessage.reasoningSteps?: string[]` 仅允许在 `role: 'assistant'` 上出现；非空数组、每段为非空字符串、每消息最多 `LIMITS.maxReasoningStepsPerMessage = 64` 段。标题/正文/片段均保留原样字符串（读取器仅裁掉片段首尾换行），不合并片段、不把思考混进 `content`。整份捕获仍受 5 MiB 输入与 5000 消息限制。
- **格式与兼容**：现行 web-capture 文档固定序列化为 `{ format: 'dsh-webchat-bridge-plus.web-capture', schemaVersion: 2, capture }`；`WebConversationCapture` 含 `reasoning`；网页快照为 `ChatSnapshot.schemaVersion: 3`，`source.capture` 为 `{ adapter, scope, capturedAt, reasoning }`，`source.kind: 'web-dom'`，历史消息形态 `partial`，original 为 JSON。手动 v1、历史网页 v2（capture schema 1，无 reasoning 字段）继续校验/读取/导出，不迁移重写；v2 若携带 `reasoning` 或 `reasoningSteps` 则拒绝。完整档案 wrapper 接受 `schemaVersion: 1 | 2 | 3`，必须与 snapshot 一致；v3 及 capture schema 2 的 `reasoning` 与 `source.capture.reasoning` 必须一致。手动 history JSON v1 仍严格拒绝 `reasoningSteps`。
- **指纹与导出**：`original.text` 是含 `reasoning` 和 `reasoningSteps` 的稳定 capture JSON；沿用 `manual-history:v1` + format + original.text 的 SHA-256 规则，所以思考内容变化会改变摘要、相同内容仍去重。完整档案导出/重导入保留思考字段；预览移除消息时 `withoutMessages` 重新序列化并重算摘要/指纹，报告仍描述页面原始读取。原文导出仍为 `original.text` 原样字节。
- **界面**：`WebCaptureDialog` 显示 5 种状态的明确文案（如关闭时「未开启…本次仅采集最终回答，未读取深度思考」、不支持时「检测到思考区域，但网页结构暂不支持…」），每条消息预览在主回答文本下列出可独立展开的「第 N 段思考」；`MessagesView` 在每条助手消息的最终回答前显示每个 `reasoningSteps` 的独立 `<details>` 折叠项，并区分「深度思考 / 最终回答」；`ArchiveDetail` 增加「深度思考」状态行。旧 v2 档案显示「较早版本未记录」。
- **原生导入**：`seedFor()` 在同一个 `assistant/message` 中先按顺序写入每个 `{ type: 'reasoning', text }`，最后写入 `{ type: 'text', text: message.content }`（没有思考时仍只有原文本块）；不拆成新的轮次或额外消息。`quotedContext()` 与 `source.snapshot` 自然包含 `reasoningSteps`；请求身份/收据/幂等重试语义、轮次与步骤编号不变。
- **验证**：`npm run verify` 通过：32 个测试文件 / 506 个用例。真实鼠标验收（2026-12-29，桌面 v1.3.0）：设置页显示三项开关且新开关默认关闭；开启后对真实对话「原厂解释合理性评估」采集到 9 条助手回复中的 12 段思考，预览可按片段展开，保存导入后该会话首条助手回复显示 4 个独立折叠思考项，展开第一项显示原文；关闭后再次采集显示未读取深度思考的提示，预览无思考片段（未保存）。验证后设置已保持关闭；验证留下的 1 个本地档案和 1 个导入工作会话未自动删除。
