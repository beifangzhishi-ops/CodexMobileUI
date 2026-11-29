# DSH integration development checkpoint

Branch: feat/dsh-backend. Not a release.

- Runtime: snapshot the installed DeepSeek Harness Desktop carrier, recursively hash all files, stage a complete copy and verify before promotion. Start its native web profile on loopback with a dedicated DSH_HOME and DSH_AGENTS_HOME. Desktop data and credentials must not be imported.
- Bridge: dedicated /api/dsh and /peer/dsh private WebSocket routes, using explicit operation validation and native Typert HTTP/stream calls. Projects resolve to the first verified existing Codex project root on the host; DSH owns sessions and workspace registration.
- Browser: experimental backend selector and DSH journal adapter reuse the existing chat view. DSH does not have Codex quotas, permanent delete or attached side chats.
- Validation on 6v: complete Desktop snapshot started and native authentication/event subscription succeeded. Session listing, permission catalog, project/session creation, follow snapshot and rename succeeded. The independent profile returned an empty model catalog (no login). Permission RPC initially failed argument validation; corrected the generated wire name to agentId (and skills/list to request.sessionId). This correction still needs native retesting. Three bridge unit tests and an initial web TypeScript check passed.
- Outstanding before deployment: independent account sign-in, native settings editing, attachment uploads/display, plan/goal/queue/compaction and live projections, approval/turn streaming and history replay correctness including compaction, search, notifications, automation, lifecycle crash recovery, and both-host end-to-end validation. Hide unsupported controls; never route a DSH operation to Codex as a fallback. No model request or APK build performed.
- Codex runtime cleanup is a separate task. Do not deploy or merge this incomplete branch.

