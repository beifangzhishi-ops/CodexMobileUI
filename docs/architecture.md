# CodexMobileUI 架构

## Browser-local viewer preference (2026-11-27)

The browser stores its viewer device in localStorage independently of other
browsers. The default is primary host 6v; users may select any registered
host or Mobile App mode. Mobile App mode leaves displayed paths unchanged
and uses the existing private file download flow (browser save in a browser,
native system save in Android). The actual Android WebView always uses Mobile
App mode. The loopback machine identity probes and CORS endpoint are retired.
Viewer identity is presentation-only and never changes the thread owner or
the authenticated publication target.

## Windows client delivery (retired 2026-11-27)

The standalone Electron/EXE client is retired. Windows uses the browser; Android uses the shared WebView. The Windows host services and official Codex runtime remain supported.

## 单一 UI

`web/src/` 的 React 应用是 **唯一** 聊天界面。Web 浏览器直接加载 6v 的 Web Coordinator；Android `App.tsx` 是极薄的 Expo/WebView 容器，只做内网入口发现、返回键和系统文件保存/分享。旧的 React Native 聊天页、账户页、侧栏、视觉编辑器、手机原生 OAuth 与独立会话状态逻辑均已删除。移动断点使用 `web/src/desktop.css`。

Android `src/storage/database.ts` 仍使用原 SQLite 文件 `codexmobileui.db`，只读取/保存 `mobile_network` 的 coordinator 与 `hosts` 机器表。升级时不主动删除旧设备上的其他表或已有数据。模型和会话状态来自目标电脑 Codex App Server，不在手机中复制一份真相。

## 主机和网络

```text
浏览器或 Android WebView
    |
    | HTTPS / WSS 4190  （仅 Tailnet）
    v
6v Web Coordinator 127.0.0.1:4190
    |                                  |
    | 本机 6v                          | noha 私有 peer 连接/令牌
    v                                  v
6v Codex App Server 127.0.0.1:45891   noha Web Agent 127.0.0.1:4191
                                            |
                                            v
                                      noha Codex App Server 127.0.0.1:45891
```

6v、noha 各自拥有独立的 Codex App Server、Gateway（48889，loopback + 自己的 Tailscale IPv4）、`.state`、`.runtime/managed`、`%LOCALAPPDATA%\CodexMobileUI\CodexHome`、登录凭据、项目和任务调度器数据库。手机保存私有 Tailnet HTTPS 网页入口。原有 6v Gateway 的内网端口 48889 继续提供机器发现。旧的 48888 和公网 8443 Funnel 移动入口已经废弃。

## 内核版本与进程

共享设置通过同源 `POST /api/runtime` 传递主机、内核和操作。Coordinator 在本机执行或通过私有鉴权的 `/internal/runtime` 路由到目标 Agent。主机以每个内核独立的锁串行化安装与选择，浏览器只查询状态、检查最新版本和发起安装。运行版本来自 Codex 原生初始化结果或 DSH 已认证的子进程。版本目录与会话、模型配置、凭据各自独立。

MobileUI 登录启动在源码中拆成两个各主机独立的交互用户、Limited 运行级别
Windows 计划任务。`CodexMobileUI Gateway` 仅保留已验证的
`gateway-only.ps1 -Action task-run` 按需入口且没有触发器；
`CodexMobileUI Startup` 是唯一用户登录触发器，先启动并核验隔离 App Server，
再按 `gateway/main.ts` 相同的 manifest/接口选择等待恰好一个本机 Tailscale
IPv4，最后启动并核验 Gateway。启动任务只允许 Task Scheduler 的一分钟间隔、
最多三次重试，没有周期触发器或 watchdog。安装器会先验证两个任务名，再在
迁移有效旧 Gateway 登录触发器前注册新 orchestrator。

该双任务实现尚未在 6v 或 noha 注册、运行或验收；截至本次文档更新，两边仍是
此前部署状态。Web Agent、Coordinator、Desktop 和其他服务不由这组任务管理。
6v 项目是完整开发源码；noha 仅有 Host-only 运行包。仅发布编译后的 Gateway、
同版本 Web Agent 及配套模块，绝不覆盖对方私有配置、凭据、Codex Home 或运行时。

## 权限与数据边界

Web Coordinator 只接受配置的 Tailnet HTTPS 主机与端口 和同源 WebSocket Origin，不设公开的浏览器身份系统，接入设备由 Tailnet 和 ACL 控制。浏览器与 Android 发起的 RPC 均经 Web Bridge 参数白名单和目标主机 App Server 校验。禁止让客户端任意指定 Windows 文件路径、源码目录、sandbox 对象或审批结果。项目目录使用主机颁发的 locator；修改 `AGENTS.md` 和 `config.toml` 使用专用范围内的读/写 RPC 和文件版本冲突检查。Codex 的项目、会话、工具执行、模型、权限和剩余额度以所属电脑的真实服务端结果为准。

3% 额度保护默认关闭，设置只由 6v 持久化，并通过现有带凭据的私网 peer 镜像到 noha。每台电脑的 Gateway 有独立原生监控连接，不依赖网页或 UI；任一有效原生额度窗口的原始剩余比例不高于 3% 时，本机立即阻止新工作并中断已确认的精确 thread/turn。noha 设置镜像过期或尚未确认时按待同步处理，不接收新的模型工作。原生协议没有暂停队列的 RPC，因此保护不会删除或重建队列，已中断的队列项仍由用户手动恢复。

When the shared quota guard is triggered, each Gateway also follows native sub-agent activity links recursively, including descendants of already-terminal parent turns. It interrupts only verified active thread/turn pairs, repeats discovery while blocked, and does not report confirmed termination while a host or descendant scan remains unverified.

## 会话审批与问答

主对话与旁路对话按主机、Harness 和会话 ID 筛选审批卡片。输入区可以同时显示多条请求。收起卡片保留当前输入，后台会话在侧栏显示待处理标记。旁路面板关闭时，主对话行和旁路入口也会提示。

Codex 请求和结束通知由 `shared/approvalProtocol.ts` 统一校验。每条 WebSocket 连接有独立的 `ApprovalBridge`，按原生请求 ID 保存当前请求的回答约束。Coordinator 与远端 Agent 分别校验，直接连接 App Server 的一端按原始权限请求构造授权结果。MCP 表单按字段类型、枚举、范围及必填项验证，工具授权按原生请求提供的范围生成选项。文件修改审批保留路径，转发前移除补丁正文。

DSH 使用原生事件 ID 和会话 ID 处理审批及问答。事件等待原生确认时，重复提交会被拒绝。连接关闭时清空该连接的待处理事件。

## 消息和文件

图片作为原生 `localImage` 消息部分上传；普通用户文件通过 `web/attachment/*` 在实际主机写入服务器管理目录，以 Codex Desktop 原生文件引用格式发送，绝不添加 MobileUI 自造的读文件提示词。图片和普通文件合计最多 4 个，普通文件单个 8 MiB。上传分块并提供进度及取消，上传标识仅归当前连接拥有。

助手显式 Markdown 文件链接保持原文并在原位置只显示 Markdown 标签。
打开会话或调用 `workspace/publication/list` 不会创建快照；点击链接时，
Web Bridge 才要求所属 Gateway 重新读取原生线程，并验证具体
`agentMessage` item ID 与有界 link index，随后只发布该单文件。Gateway
快照保留 72 小时，单文件上限 256 MiB、总缓存上限 512 MiB，使用 64 KiB
分块；新发布不再启动夸克上传。可读取的旧夸克记录在再次点击时重新生成
私有快照。任何普通正文绝对路径都不会自动变成任意主机文件读取。

Coordinator 的 `/api/publication` 仅接受主机、opaque snapshot ID 和
download/preview 模式，提供 HEAD、单段 Range、无存储缓存和 MIME 校验。
文本预览最多 256 KiB；PDF 由打包的 PDF.js 渲染；音视频按范围读取。
HTML/SVG 预览同时由 sandboxed iframe 和外层
`sandbox; default-src 'none'` CSP 隔离，脚本、表单和远程资源不可执行。
Android 只消费服务端 ID，由 `src/core/nativePublicationDownload.ts` 保存到
自己的目录并调用系统保存/分享；浏览器复制私有 URL。两端都不取得任意主机文件读取能力。

## 发布与验证

发布版本与验收事项见 docs/roadmap.md，测试策略见 AGENTS.md。Android 仅在明确请求时构建。

## 双向 SMB 路径映射

- 共享设置保存在 6v `.state/file-path-hosts.json`（仅 IP / 共享名），
  默认 `6v=100.76.74.124/6v1f`、`noha=100.96.30.32/noha`，
  共享名对应各自 `C:\` 根。浏览器独立保存查看者设备偏好。
- 网页/Android 的用户输入只有在含绝对路径时才调用目标主机的
  `web/pathResolve`。请求经过现有 WebSocket 白名单；目标主机通过 Node
  受限的 stat/access 验证本机和远程 SMB 候选，唯一匹配才变换。
  相同绝对路径同时存在于两台主机则禁止自动选择，用户需提供明确 UNC。
- 浏览器和 Android 文件选择使用受限上传流程；用户输入的绝对路径仍通过跨主机路径解析。
- 助手回复只在原有显式文件链接显示上投影本机/UNC 路径；普通文本、代码及
  Codex 原生输出均保持不变。手机沿用原始链接拥有者的文件下载服务。
- 6v `.state/file-path-overlays.json` 仅存 user turn 与路径替换对，浏览器
  `thread/read` 后用它还原用户界面的原始输入，不把原始路径覆盖回模型上下文。
- 上线时必须同步两端 Web Bridge 及 noha Agent 随附的 `pathResolver.mjs`、
  `pathSettings.mjs`、`pathOverlays.mjs`，不修改现有私密配置。
  对不同运行账户的 SMB 可读性、真实模型读取文件、手机文件引用/下载分别验收。

## Native projects and global rules

The sidebar lists independent Codex Projects and DSH Workspaces across hosts, displaying the device and Harness for each row. DSH projects use workspaceId and native sessionIds; matching directories never merge projects. Native project IDs, conversations and execution directories remain owned by the host. Project rules are edited via the native host file service. Global rules synchronize within each Harness using revision checks, persisted merge bases and Git three-way merging. Offline hosts reconcile when reachable; overlapping edits require explicit resolution.

Native conversation adapters assign the required host, backend and native ID when decoding list or creation responses. Shared UI operations resolve backend ownership from these catalogs, reject unknown or ambiguous ownership, and require an explicit backend for new-chat sends. Native ID syntax is validated at the adapter boundary, not used to select a backend. Codex-only side chats use the Codex adapter directly after native creation. Sidebar metadata is reconciled independently of message-only changes.

## Connection ownership

The Coordinator admits at most eight browser sockets per registered host and Harness, plus sixteen independent notification sockets. An Agent admits up to twelve private peer sockets per Harness, leaving capacity for the host-level Codex completion monitor. Admission follows the existing origin, host and peer-authentication checks. Each admitted socket releases its exact slot on close; a 30-second WS heartbeat terminates peers after two unanswered pings. The browser shares a host-keyed reconnect supervisor across its Codex and DSH adapters: one connection generation, handshake deadline and retry timer per host. Adding or removing a host does not reset other hosts; successful native readiness resets retry backoff. Pending operations never move to a replacement socket.

Host-level control connections remain available for native approvals, questions and list changes. DSH session-history follows are separate subscriptions: a non-visible, confirmed idle session without pending interaction releases its follow and journal after a 30-second grace period, while active/running/pending follows are retained. Opening the session again obtains a native snapshot.

**Decision: retain independent control connections per page.** Cross-tab multiplexing is intentionally not a refactoring goal. Native approval ownership, attachment receipts, request correlation and disconnect recovery are connection-scoped. A SharedWorker or leader-election layer would add a second transport/lifecycle protocol across browser tabs and Android WebView without a demonstrated resource benefit. Optimize native history subscriptions, duplicate reads and projection/rendering first. Revisit connection sharing only if measured multi-tab resource use establishes a material bottleneck; preserve native ownership and independent failure domains if revisited.

The initial DSH journal is the latest native page plus any pages needed to find the current turn boundary. Older pages are loaded explicitly and merged into the current journal without dropping live deltas. Search within a chat covers the loaded messages and the UI identifies that limitation. Visible history is reacquired after an idle release, failed follow, or new connection; a previously confirmed follow cannot suppress a new native snapshot after disconnect. A confirmed project creation is acknowledged independently of the optional native rename; if the requested name is unconfirmed the UI shows the returned name and offers ordinary project rename instead of retrying creation. The draft attachment hook owns file identities and preview URLs. The Web Bridge's browser RPC policy is a separate, mode-aware validator.

Chat identity is the tuple (host, Harness, native ID). Selection, draft/send navigation, approval hints, per-conversation controls, shared pins and completion records retain that tuple. Commands accept explicit conversation references and verify catalog ownership. Goal, queue, permissions, compaction and context values are read from the owning adapter, never merged by a host/id-only key. Project mutations, directory operations, rules and file publication explicitly select their owning adapter. New conversation links include the Harness; older Android notifications without it resolve only when both catalogs are available and exactly one match exists. Existing shared pins/completions require a one-time, native-catalog-verified migration while both shared-state writers are stopped; never infer ownership from ID spelling or discard a record. The local display-only unread keys and expanded-project keys have changed scope.

Composer delivery owns the in-flight mutation latch, optimistic submission lifecycle, upload cancellation and classification of rejected versus unconfirmed sends. Draft revisions and navigation remain UI-owned; a late callback may only promote the originating navigation and clear the exact submitted draft/attachment revision. A confirmed native result remains confirmed if a local rendering/state callback fails.

The production Gateway configuration accepts only the fixed private upstream and private listener. Historical OAuth protocol tests inject a test transport and retain their real token store in test fixtures; the deployed host bundle excludes that implementation. Host-only updates verify a code manifest and apply changes in the existing deployment root, recording the source Git revision and leaving host-private state in place. Git is the only durable code history: recovery installs a rebuilt known-good revision, not a copy of previous binaries.
