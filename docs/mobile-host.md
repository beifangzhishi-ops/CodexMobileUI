# 主机内核管理

每台电脑使用 Node.js 24.9 及以上版本和配套 npm，从官方仓库安装 `@openai/codex` 和 `@deepseek-ai/dsh`。版本文件位于 `.runtime/managed/<engine>/<version>`。每个内核的 `active.json` 单独记录下次启动版本和上一次选择。

在 **电脑与设置 → 内核管理** 点击 **检查全部更新**，再为目标主机和内核选择 **安装更新**。主机按 latest 标签锁定版本，检查包、配套文件和 CLI 版本后原子更新选择。首次启动缺少选择时自动安装。运行中的进程保持原版本，待任务结束后再重启对应服务。

本机维护入口 `scripts/managed-runtime.mjs` 的 `status` 读取选择，`check` 查询官方版本，`stage` 准备独立目录，`select` 切换已校验的版本。回退时使用 `rollback` 并指定当前选择的版本，工具会核对前一版文件再切换。所有操作都在目标主机执行。

## Mobile Tailnet deployment (2026-11-20)

手机侧推荐采用 FlClash/Mihomo 内置 Tailscale，并通过脚本覆写**合并**原订阅的
Fake-IP 过滤规则，避免覆写破坏普通代理节点的 DNS 解析。
完整配置、脚本和排查记录见 [FlClash 内置 Tailscale 手机搭建指南](mobile-flclash-tailscale.md)。

6v and noha each run the compiled private Gateway on loopback and
their Tailscale IPv4 interface at port 48889. Their native App Servers
remain isolated on loopback 45891. Android and browsers connect to the
private 6v HTTPS Coordinator on 4190, which lists registered hosts and
routes WebSocket traffic to the selected backend. Each host maintains
its own native sign-in and private runtime directories.

## 审批服务发布检查

Coordinator 和 Web Agent 从同一提交的 `dist/gateway` 和 `dist/shared` 加载审批协议与文件变更过滤器。发布时先核对两台主机的模块和服务脚本版本，再切换 6v 的 `web/dist`。验证本机与远端会话各自能收到并完成一次审批，同时检查取消、断线清理和旁路会话提示。

## Private assistant file delivery (source)

The Gateway recognizes only explicit local-file Markdown links in a real native
`agentMessage` returned by `thread/read`. Opening a thread and listing existing
publications do not copy files. The first click calls
`workspace/publication/publish` with the native thread ID, item ID and bounded
link index. The Gateway re-reads that thread, verifies the exact message and
link, and publishes only that regular file. Plain-text absolute paths are not
resolved.

New publications always use `.state/published-files`; Quark is not started.
Snapshots are immutable for 72 hours, use 64 KiB reads, allow up to 256 MiB per
file and 512 MiB of total snapshot data, and prune expired/orphaned files. An
old Quark record whose source still exists is converted to a private snapshot
when the link is clicked. A missing source or an oversized file returns a
visible unavailable state instead of a false download.

The 6v Coordinator serves same-origin private preview/download URLs containing
only a host and opaque 64-hex snapshot ID. The endpoint supports HEAD and one
byte range, streams through the owning host Gateway, sends no-store/no-referrer
headers, and verifies the completed snapshot before each read. The browser
copies this private URL when no inline preview applies; Android writes bounded chunks into its own storage and
copies to a folder selected in the system file picker under the original filename.

Text preview is capped at 256 KiB and preserves whitespace. Images, audio,
video and PDF use the same private URL; PDF is rendered with the bundled
PDF.js worker. HTML and SVG previews are sandboxed and use
`sandbox; default-src 'none'`, so scripts, forms, frames and remote resources
cannot run. Other binaries show a local-action page without being executed.

The Web Coordinator now serves `.mjs` assets for the PDF worker and allows
same-origin frames, media and workers in its CSP. `workspace/publication/list`,
`workspace/publication/publish`, `workspace/publication/stat` and
`workspace/publication/read` remain narrow JSON-RPC methods. Deployment must
update the compiled Gateway, the Coordinator Web Bridge/static build and the
noha Web Agent/static bridge coherently; they have not been deployed by this
source-only verification.

# Project directory picker

The Android new-project dialog first selects a connected computer and then
browses directories **on that computer**. The authenticated MobileUI Gateway
lists only directories under the host user's `Documents` and `Desktop` by
default. To include other project trees, add `MOBILE_PROJECT_ROOTS` to that
computer's private `.env` as a semicolon-delimited list of approved absolute
directories. Restart only the verified, MobileUI-owned Gateway for the setting
to take effect. Never expose filesystem roots, Windows system directories, or
secrets. A project references the selected existing folder and does not copy,
move, overwrite or delete its contents.

# Independent Windows MobileUI host

## Runtime layout

- Codex retains the npm Windows vendor layout, including its command runner, sandbox setup, code-mode host and search binary.
- DSH runs the npm Web profile on an ephemeral loopback port with a private launch token, DshHome and agents directory.
- Private persistent `CODEX_HOME`: `%LOCALAPPDATA%\CodexMobileUI\CodexHome`. The default Windows `%USERPROFILE%\.codex` is not read or altered. No session, project, login, configuration or writer-lock import is performed.
- MobileUI App Server: `ws://127.0.0.1:45891` (native WebSocket + local `/readyz`). It has a private PID and startup mutex.
- Private Tailnet Gateway: explicitly bound to `127.0.0.1:48889` and the
  single configured local Tailscale IPv4 at `48889`, with a fixed upstream of
  `ws://127.0.0.1:45891`. The retired public 48888/OAuth path must remain closed.
- Process owner: two per-user Windows Task Scheduler tasks, each with an interactive token and **Limited** (not administrator) run level. `CodexMobileUI Gateway` is on-demand only and retains the validated `gateway-only.ps1 -Action task-run` action. `CodexMobileUI Startup` has the sole user-logon trigger and runs `mobile-launcher.ps1 -Action logon`: start and verify the isolated App Server, wait up to 120 seconds for exactly one configured local Tailscale IPv4, then start and verify the Gateway. The Startup task can retry through Task Scheduler after one minute, up to three times. There is no periodic trigger or watchdog. An ordinary `Start-Process` launched by CCM would inherit its restricted token.
- Uploaded camera/gallery/document attachments: `<checkout>\.state\mobile-uploads\` (Git-ignored, Gateway-writable). Do not put them under the independent App Server `CODEX_HOME`: the workspace-scoped Gateway may not have write access there. Each file is named by the Gateway, with an 8 MiB limit and restricted extensions. The Gateway and its App Server use the same host paths to reference the completed files. New `workspace/attachmentRead` uses the same authenticated WSS session, bounded 64 KiB chunks, exact managed-directory/filename checks and non-symlink file checks; there is no generic path read. A Gateway rebuild and controlled restart are required to deploy this method, separately from Android APK builds.
- The Gateway and native backend have no public listener.

These paths and identities are intentionally independent of the developer's everyday Desktop sessions. The two products can run at the same time, but they do not automatically share conversations, projects or login state. Reusing a project working directory can still cause ordinary concurrent filesystem edits: `CODEX_HOME` isolation is not a file sandbox.

## Entry points

- `Start-CodexMobile.cmd` resolves the selected package, starts the owned native App Server and then starts the private Gateway.
- `Stop-CodexMobile.cmd`: stop this checkout's owned Gateway and its owned App Server, in that order; it does not affect other Windows clients.
- `Login-CodexMobile.cmd` and `Login-DshMobile.cmd` open the respective native sign-in flows for the private homes.
- `scripts/mobile-launcher.ps1 -Action status`: status of both dedicated services.
- `scripts/mobile-app-server.ps1 -Action status`: backend identity, readiness and data-home location.
- `scripts/gateway-only.ps1 -Action status`: Gateway ownership and HTTP health.
- `npm.cmd run build:gateway`: compile Gateway from this checkout before starting it.
- `scripts/install-gateway-task.ps1`: run once per host from a normal Windows PowerShell session, or by CCM with approved sandbox escalation, to install or migrate both least-privilege tasks. It validates both task names before writing, accepts an existing Gateway task only when its action/user/principal match this checkout, registers the new logon orchestrator before removing a validated legacy Gateway logon trigger, and rejects mismatched tasks. It does not start either task. `scripts/gateway-only.ps1 -Action start` starts the now trigger-free Gateway task on demand. `-Action task-run` is reserved for its Task Scheduler action.

**CCM note:** its default restricted execution context cannot query/register Windows Task Scheduler tasks and should not start the long-lived Gateway directly. When managing start/installation through CCM, request authorized escalation for the narrowly scoped command rather than granting the Gateway administrator access. Once launched, the Gateway process remains independent of CCM. Verify Gateway ownership from `.state/mobile-gateway.pid`, its exact loopback listener on 48889 and `TokenIsRestricted=0`. Separately verify the App Server owner/readiness and the private Tailnet connection.

All launcher operations are local to their host. Use existing workspace paths for scripts; do not run binaries from another project's source. The 6v private profile, backend and login have been verified. On noha, the single Host-only root installation replaces `host-runtime/` as of 2026-11-13; its isolated backend and Gateway are both running and healthy with normal Windows tokens. Keep noha's `.runtime`, `.env`, `.state` and independent `CODEX_HOME` on that machine. Transfer only 6v's compiled Host JS and Host scripts; never redeploy a nested `host-runtime`.

## Safe startup and switch

1. Verify affected source according to AGENTS.md and compile changed Gateway/shared code with `npm.cmd run build:gateway`.
2. Check the existing Gateway's private `.env`: `CODEX_APP_SERVER_WS` must be `ws://127.0.0.1:45891` before the new Gateway can be started. Preserve the host's private secret and callback values.
3. Confirm `.state/mobile-tailnet-hosts.json` contains only valid private Tailnet host URLs and that the local Tailscale adapter exposes exactly one address matched by that manifest. The startup orchestrator mirrors `gateway/main.ts`. It never falls back to a wildcard or arbitrary bind.
4. Run `scripts/install-gateway-task.ps1` from the target host in a normal Windows PowerShell session. It installs and validates the trigger-free Gateway task and the user-logon Startup task without starting them. Review the result before signing out or restarting.
5. Start and verify the private App Server first. Validate `/readyz`, native `initialize`, `project/list` and `thread/list` with no access to the default Desktop home. A newly created profile normally has zero projects/threads.
6. Authenticate the private Codex home separately using the interactive login entry if necessary. Do not copy `auth.json` from another profile.
7. Only after the backend is confirmed healthy should the owner-controlled Gateway be started and tested. Do not change unrelated Web Agent, Web Coordinator, Desktop or public routing processes.
8. Install and validate the updated mobile clients separately. These steps require a real device before marking deployment complete.

The 2026-11-26 two-task login implementation is source-only. It has not been
registered, run or verified live on 6v or noha. The earlier 2026-11-13
single Gateway task and any already-running services remain in place until the
owner explicitly performs the migration above.

Never infer successful model authentication from a running `/readyz` endpoint. Changing `CODEX_HOME` separates sessions and projects; the same HTTPS hostname/token can still reach the Gateway after its upstream is switched, but old Android thread caches must not be reused.

## Host-backed rules and config editing

The Android Settings screen reads/writes only the currently selected independent
MobileUI backend home, `%LOCALAPPDATA%\CodexMobileUI\CodexHome`, not the Desktop
`%USERPROFILE%\.codex` profile. `config.toml` is the exact home-level file,
whether it already exists or is first created by an explicit save. Global
instructions resolve to the effective home `AGENTS.override.md` when it is
non-empty, falling back to `AGENTS.md`. Project rule editing derives its folder
from the authenticated native `project/read` result and requires selecting a
root for a multi-root project. It edits the effective AGENTS file at that root;
nested files are not merged into this editor.

The Gateway offers only `workspace/hostFileRead` and `workspace/hostFileWrite`.
Mobile clients cannot supply host paths. UTF-8 content is size limited and
symlinks are refused; saving requires a matching filename and SHA-256 revision
to avoid overwriting a newer Desktop edit. Opening an editor and periodic
foreground refreshes read actual host files; unsaved mobile drafts are not
replaced by a refresh. The file contents are never written to diagnostics.
Saved config settings may require a new Codex session or an explicit owned
App Server restart; the Gateway must never restart Desktop automatically.

## Process ownership and failure rules

Startup and stop verify the PID file, process birth time, private executable layout and unique loopback listener. The launcher also checks the native app-server command line when WMI is available. An unknown listener or unhealthy backend blocks startup.

The child inherits the private home and proxy settings. The launcher prepends the selected release’s codex-path directory to its process-local PATH. A failed download or probe preserves the selection and prior installations.

Under CCM's restricted Windows token, CIM/WMI process-command-line and TCP ownership queries may return access denied. Startup, status and shutdown must then require the exact stored PID, a verified private executable layout, a single loopback listener owned by that PID, and a PID-file timestamp no more than 60 seconds after process creation. If any element is missing or inconsistent, report the instance as unowned; never adopt or stop it. Gateway uses the analogous PID, executable and loopback-listener checks.

A system policy that blocks process inspection, startup, or writing the private data home must surface an approval/error. Never bypass that restriction by killing other services or mutating the user's normal Desktop profile.

## Validation status

Both hosts passed isolated npm runtime probes for Codex session and project discovery and for the DSH authenticated stream, plugin catalog, settings, file upload, session operations and completion monitor.
