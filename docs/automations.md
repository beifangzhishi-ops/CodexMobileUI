# Independent scheduled tasks (CodexMobileUI)

## Architecture

The **per-computer Gateway process** owns the scheduler. The shared Web UI
posts bounded `automation/*` requests to the same-origin Coordinator
`/api/automation` endpoint. For a remote host, the Coordinator calls the
registered Web Agent's peer-authenticated `/internal/automation` endpoint.
The local Web service calls the Gateway's loopback-only
`/internal/automation` endpoint with the private reminder-feed token. None of
these connections waits for a Codex App Server WebSocket. Native model/project
selection is checked by the Gateway only for model tasks.
Every task belongs to exactly one host. Model tasks also belong to a native
Codex project on that host. Execution and reminder storage are host-local.

The Gateway keeps an SQLite database at `.state/scheduler.sqlite`; it contains
task prompts, run status, timestamps, native thread IDs, and unread state. This
file is private and excluded from Git. Never serve it as a static asset or put
task contents/IDs into diagnostics. The Gateway's embedded scheduler connects
**directly to the dedicated, loopback-only App Server** using a separate
initialized native WebSocket. It never opens or starts the Desktop UI.

Model tasks require the owning Windows computer, private App Server, and
Gateway. Existing host lifecycle scripts own these processes. For model
tasks, missed occurrences are recorded and skipped. Each host owns its local
scheduling clock; calendar triggers use the task's IANA time zone.

Select **不使用模型（仅提醒）** in the task editor to create a reminder on the
primary Coordinator host (6v) when created in the shared task page. The name is optional; it needs reminder text and a schedule. Existing reminders retain their original execution host and history. The page aggregates the task list and inbox from all registered hosts, hides machine and project for reminders, and shows the owning machine and available project name for model tasks. Editing and running saved tasks use their original host; changing the execution machine of an existing task is not supported. At trigger time
the Gateway stores the reminder in the task inbox and advances the schedule in
the same transaction. The reminder path makes no native RPC or model call. The
Gateway emits at most one overdue reminder per task on recovery and records its
original due time. **立即提醒** creates an inbox entry immediately and preserves
the next scheduled time.

The Coordinator polls a bounded, authenticated feed for each registered host
and reuses the existing notification stream. Remote reads go through the
registered Web Agent with its own peer credential. Each host's Web service
reads its Gateway over loopback using a separate local token. Neither feed
connects to the App Server. Browser and supported Android system notifications open
the reminder record. With system notifications disabled, the record is
available in the task inbox.

The shared browser/WebView stores task mutations in a persistent, per-origin
local queue before returning to the list. The mounted app attempts synchronization
on save, reconnection and every five seconds, including while viewing chats.
Pending records overlay the last confirmed task list and retain their host.
Synchronization has independent host and task-type lanes, with at most one
mutation in flight per lane. Transiently failed entries rotate behind untried
entries; an offline host or slow native model check does not block another
host or a model-free reminder.
One mutation per task may be pending at a time. A failed validation or revision
conflict remains visible until dismissed. Server receipts are committed with
the task mutation in SQLite and contain only an operation hash and acknowledgement;
replaying an acknowledged create, edit, pause or delete cannot reapply it.
The confirmed task's updatedAt is the compare-and-swap revision. A one-time
reminder queued before its due time but synchronized after it is delivered
once as an overdue reminder. Model tasks retain their existing schedule and
native-validation policy. Scheduling and notification delivery stay on the
Gateway, not the browser or Android.

## Client contract (v1)

In a newly created project chat, Codex can call `schedule_task` in response
to an explicit request to schedule work. The host's Web Bridge registers the
tool with the native App Server and resolves the originating thread and its
project before sending the task to the existing Gateway. The tool can schedule
one saved task per interactive turn, use the current conversation or start a
new conversation per run, and returns the saved task ID and next run time.
Model-created tasks use a read-only permission profile. The shared task page
and `schedule_task` can use the host defaults or explicitly select a model
and one of its supported reasoning efforts. Codex can call
`list_schedule_models` to discover the current host catalog. The shared task
page can edit or pause a saved task.

The native runtime registers dynamic tools when the thread starts. Chats
created before the tool was added and chats without a project do not support
this entry point. Chats with the original tool schema can still create tasks
with default model settings. Create a new project chat to register the model
catalog tool and the expanded creation schema. Scheduled turns cannot create
tasks through the chat tool.

`shared/automation.ts` contains transport-neutral `TaskInput`, `Task`,
`TaskSchedule`, and `TaskRun` types; neither Node nor React imports are needed
by a browser client. Send the following over the **authenticated** Gateway
WebSocket, with normal JSON-RPC `id`, `method`, and `params` envelopes:

| Method | Params | Result |
| --- | --- | --- |
| `automation/list` | `{}` | `{data: Task[]}` |
| `automation/create` | `{task: TaskInput}` | `Task` |
| `automation/update` | `{id, patch}` | `Task` |
| `automation/toggle` | `{id, enabled: boolean}` | `Task` |
| `automation/delete` | `{id}` | `{ok: true}` |
| `automation/run` | `{id}` | `TaskRun` (accepted, not finished) |
| `automation/runs` | `{taskId}` | `{data: TaskRun[]}` |
| `automation/inbox` | `{}` | `{data: TaskRun[]}` unread results |
| `automation/read` | `{runId}` | `{ok: true}` |

Use `project/list`, `thread/list`, `model/list` from the **same selected host**
for live selectors; never hardcode a model catalog or send arbitrary host file
paths from the client. Creation/update validates the live native project and
model/effort catalog for model tasks. `modelMode: 'none'` selects a reminder;
the existing default-model value remains `model: null`. For model tasks,
`conversationMode: 'new'` creates a new native thread
every run; `resume` uses `threadId` or creates one on the first run and stores
its ID for later runs. The task list and run history are authoritative server
state. Queued mutations add `operationId` (UUID), `queuedAt` (ISO timestamp)
and, for existing tasks, `expectedUpdatedAt` to the method parameters and
return `{ok: true}` after the atomic commit. The client then reads the confirmed
list. Results with a native `threadId` open the run's chat; reminder records
open in the task page with the saved title and text.

Recurrences: `once`, `hourly`, `daily`, `weekdays`, `weekly`, or a restricted
`rrule` variant supporting `FREQ=HOURLY|DAILY|WEEKLY`, bounded `INTERVAL`,
`BYDAY`, `BYHOUR`, `BYMINUTE`. Unsupported RRULE grammar is rejected, not
silently misinterpreted. Advanced options are not full RFC 5545 support.

## Unattended safety and reliability

The runner uses only the native `:read-only` or `:workspace` named permissions
profiles and `approvalPolicy: 'never'`; it **never auto-approves privileged
operations**. App Server approval requests are denied. Worktree mode requires
a valid Git repository at the native project's root and creates a *persistent*
detached worktree under `.state/automation-worktrees/<task-id>/`, whose edits
are not automatically reset, committed, merged, or deleted.

Only one run of a task is active at a time. A runner cannot safely re-submit an
ambiguous native `turn/start` call. Gateway restarts mark in-flight runs as
`interrupted`, preserving their native thread ID for manual inspection. A failed
run is visible in the result inbox; manual `run` does not alter a task's next
scheduled occurrence. A one-shot run moves the task to completed status at
the scheduled trigger, even if its native execution later reports failure.

## Deployment and remaining validation

- Gateway is compiled with `npm run build:gateway` and launched using the
  existing owned `scripts/gateway-only.ps1` workflow; App Server continues to
  use `scripts/mobile-app-server.ps1` and its isolated `CODEX_HOME`.
- Select affected Gateway and scheduler tests using AGENTS.md. Real Git worktree integration tests require approved Full Access; run them when affected.
- Verify Android UX on device, private Tailnet reconnection, real scheduled native
  turns, paused/completed states, and wake-from-reboot handling before
  depending on unattended automation.
- Deploy the compiled Gateway module and the host-only Web Agent entry to
  noha together. Keep each host's scheduler database and Codex home local.
