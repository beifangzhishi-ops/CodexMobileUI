# DSH integration

Development branch: feat/dsh-backend.

## Runtime and interface
- Snapshot the installed DeepSeek Harness Desktop carrier, fingerprint all files and verify the complete copy before promotion. Start the native web profile on loopback with dedicated DSH_HOME and DSH_AGENTS_HOME.
- Private /api/dsh and /peer/dsh routes use validated operations over native Typert HTTP and multiplexed streams. Projects resolve to the verified first directory of each existing project. DSH owns its sessions and workspace registration.
- Shared web chat selects Codex or DSH. DSH exposes its own model catalog and permission presets. Native control projections drive model, plan, goal, queue and context display. DSH submits text and attachments using native input parts and upload receipts.
- DSH has no quota or balance display, permanent delete or attached side-chat control. Archive uses the native archive operation.
- Authentication and API key configuration take place on the computer in the dedicated DshHome. No account sign-in or credential editing interface in MobileUI.
- Shared search combines native DSH and Codex hits; the DSH launcher supplies a fixed --patch overlay enabling the native in-memory SQLite index at first-search. Search failures retain title results and explicitly identify missing body results.
- Direct-child catalog entries open bounded parent-authorized native streams with paged history. Question answers use native foreground wait claims or continued-question RPCs, validated against the actual pending questions.
- Shared Settings selects the backend. DSH global AGENTS.md uses revision-checked writes in the dedicated home; Settings API edits native non-secret scalar fields with schema revisions.

## Validation
- 6v Desktop snapshot launch, authenticated event stream, session list, workspace and session creation, follow, rename, archive, permission, skill catalog and file upload passed native offline probes.
- Permission and plan commands, Settings mutation, global rule file saving and the native control baseline passed the protocol-only probe. No model inference was used; the new profile returned an empty model catalog.
- Seven DSH bridge, settings, child authorization and question validation tests passed. Web production build passed. Gateway compilation passed at the previous checkpoint.
- 6v (0.2.1-rc.5) native offline search endpoint and unowned child rejection passed after enabling the index. noha (0.2.1-rc.2) contains the required method declarations; native runtime validation remains.
- Release work: validate actual turn streaming and approval results, attachments in completed turns, goal/queue/compaction, full history replay, search results with populated histories, native plugin interaction, real question and subagent streams, notifications, automation, path mapping, runtime lifecycle/cleanup and both-host end-to-end behavior. Advanced YAML editor remains to be implemented.
- Codex runtime cleanup is a separate task. Keep release changes isolated until validation is complete.
