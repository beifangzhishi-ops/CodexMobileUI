# CodexMobileUI (CMUI)

An unofficial self-hosted Android and browser client for Codex App Server and DeepSeek Harness (DSH) on Windows hosts.

## Features

- One responsive React interface for browser and Android WebView.
- Independent native Codex projects and DSH workspaces across registered hosts; each project and conversation displays its owning device and Harness. Matching directories do not combine projects.
- Streaming turns, tool activity, elapsed time, approvals, questions, model and permission selection, goals, side chats and compaction.
- Compact composer controls show model/effort and Agent/device on separate paired labels; target selection distinguishes projectless host/Agent pairs from native projects.
- Conversation search, titles, pins, completion markers, file/image attachments, private file previews and inline Visualize.
- Scheduled tasks with offline synchronization, model-free reminders, notifications and Codex quota protection.
- Independent task synchronization lanes per host and task type; connection-owned attachment preparation and DSH follow lifecycle.
- Native catalog-owned backend selection, stable sidebar metadata and incremental DSH transcript projection.
- Independent host/Harness connection budgets, shared browser reconnect lifecycle, and idle DSH history subscription release. Sends reuse valid follows and native journal events confirm optimistic submissions independently of older pages.
- On-demand older DSH journal pages, native project-creation receipts independent of rename confirmation, and backend-specific draft attachment validation.
- Private-only Gateway production entry and verified single-root Host-only bundle updates; historical OAuth regression fixtures are test-only.
- Git is the only durable version source for rebuildable code; Host-only installs record the source revision and do not retain rollback copies.
- Shared sidebar pins, completion state, drafts, native conversation operations and new deep links carry explicit host/Harness/native identity. Composer delivery has a dedicated transaction controller.
- Host-local plugin and runtime management. Install the official npm release on the selected host and activate it on the next runtime start.
- Global AGENTS synchronization per Harness and native project AGENTS editing.

## Repository layout

| Path | Responsibility |
| --- | --- |
| `web/src/` | Shared React UI |
| `web/server/` | Private Coordinator, Agent and native protocol bridge |
| `gateway/` | Host services, native routing and scheduling |
| `shared/` | Shared protocol and validation |
| `App.tsx`, `src/`, `native/`, `plugins/`, `assets/` | Android WebView shell, native integration and assets |
| `scripts/` | Host startup, deployment, probes and Android build |
| `tests/`, `web/tests/` | Source and integration tests |
| `docs/` | Architecture, runbooks and acceptance |

## Development and deployment

6v is the complete source repository and private Web Coordinator; noha runs a host-only deployment and Web Agent. Each host owns its native Codex and DSH runtimes, profiles, credentials, projects and conversations. Clients access the Coordinator over private Tailscale HTTPS.

Install dependencies with `npm.cmd ci` and `npm.cmd --prefix web ci` as needed. Use the change-based verification policy in [AGENTS.md](AGENTS.md). Full source regression is available via `npm.cmd run check` and `npm.cmd --prefix web run test`; build Gateway first for Web integration fixtures.

Use the host runbook for deployment. Web-only UI changes are delivered through the shared Web build. Android packaging uses the stable build script only when explicitly requested.

## Documentation

| Topic | Document |
| --- | --- |
| System and protocol design | [Architecture](docs/architecture.md), [send and sync](docs/send-and-sync-contract.md), [activity forwarding](docs/activity-forwarding.md) |
| Host and network | [Host runbook](docs/mobile-host.md), [multi-host](docs/multi-host.md), [noha deployment](docs/noha-host-only.md), [private network](docs/funnel-deployment.md) |
| Web and Android | [Web runbook](web/README.md), [UI development](docs/visual-workbench.md), [Android toolchain](docs/windows-android-toolchain.md) |
| Features | [DSH](docs/dsh-integration.md), [scheduled tasks](docs/automations.md), [quota widget](docs/quota-widget.md) |
| Client network | [Android FlClash](docs/mobile-flclash-tailscale.md), [Windows FlClash](docs/desktop-flclash-tailnet.md) |
| Project rules, security and release | [AGENTS](AGENTS.md), [security](SECURITY.md), [acceptance](docs/roadmap.md) |

## License

[MIT](LICENSE).
