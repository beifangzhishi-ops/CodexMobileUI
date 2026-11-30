# DSH integration

Development branch: feat/dsh-backend.

## Runtime and interface
- Snapshot the installed DeepSeek Harness Desktop carrier, fingerprint all files and verify the complete copy before promotion. Start the native web profile on loopback with dedicated DSH_HOME and DSH_AGENTS_HOME.
- On authenticated boot, retain the verified carrier and one newest rollback snapshot; prune only older fingerprint-named directories. Recover a stale lease only when both recorded owner and child PIDs are confirmed dead. Ambiguous leases, still-running orphans and stale recovery guards remain fail-closed; do not kill unknown processes. Graceful bridge signals stop the monitor and owned child; forced termination recovery remains an operational limitation.
- Private /api/dsh and /peer/dsh routes use validated operations over native Typert HTTP and multiplexed streams. Projects resolve to the verified first directory of each existing project. DSH owns its sessions and workspace registration.
- Shared web chat selects Codex or DSH. DSH exposes its own model catalog and permission presets. Native control projections drive model, plan, goal, queue and context display. DSH submits text and attachments using native input parts and upload receipts.
- DSH has no quota or balance display, permanent delete or attached side-chat control. Archive uses the native archive operation.
- Authentication and API key configuration take place on the computer in the dedicated DshHome. No account sign-in or credential editing interface in MobileUI.
- Shared search combines native DSH and Codex hits; the DSH launcher supplies a fixed --patch overlay enabling the native in-memory SQLite index at first-search. Search failures retain title results and explicitly identify missing body results.
- Direct-child catalog entries open bounded parent-authorized native streams with paged history. Question answers use native foreground wait claims or continued-question RPCs, validated against the actual pending questions.
- On first DSH activation, persist a read-only completion-monitor opt-in. The monitor reads native root journal turn/end events independently of browsers and resumes after bridge restart, with separate durable per-session cursors. noha forwards notices using the private bearer-authenticated endpoint; 6v merges these into the existing notification feed. No tool/analysis text or inherited fork/child completion is sent. DSH notification deep links activate the backend if needed. Polls are bounded, with possible delay and bounded historical recovery.
- Shared Settings selects the backend. DSH global AGENTS.md uses revision-checked writes in the dedicated home; Settings API edits native non-secret scalar fields with schema revisions.

## Validation
- 6v Desktop snapshot launch, authenticated event stream, session list, workspace and session creation, follow, rename, archive, permission, skill catalog and file upload passed native offline probes.
- Permission and plan commands, Settings mutation, global rule file saving and the native control baseline passed the protocol-only probe. No model inference was used; the new profile returned an empty model catalog.
- 21 targeted DSH bridge, runtime, notification and original Codex notification tests passed. Web production build and Gateway compilation passed at earlier checkpoints.
- Both 6v (0.2.1-rc.5) and noha (0.2.1-rc.2) passed the isolated native protocol-only probe, including search, permission, plan, rule/config writes, file upload, archive, unowned child rejection and an independent read-only completion monitor. The noha test used a temporary transferred source subset, not deployment. Both isolated model catalogs were empty; no model turns or live completion delivery were exercised. Temporary probe homes and transfer staging were removed.
- Release work: validate actual turn streaming and approval results, attachments in completed turns, goal/queue/compaction, full history replay, search results with populated histories, native plugin interaction, real question and subagent streams, live notification delivery, automation, path mapping, forced-termination/orphan recovery and both-host end-to-end behavior. Advanced YAML editor remains to be implemented.
- Scheduling: native DSH exposes schedule/catalog, list, update, delete and history; creation is agent-tool scoped, rather than a direct RPC for the existing MobileUI task editor. Reuse the existing shared scheduler with an explicit DSH execution backend instead of maintaining two independent task stores. This adapter is not implemented yet.
- Codex runtime cleanup is a separate task. Keep release changes isolated until validation is complete.
