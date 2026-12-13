# Host-only deployment to noha

The authoritative CodexMobileUI source tree and all Android/Expo builds stay on **6v**.
Build the Windows backend/Gateway on 6v and transfer only a versioned **Host-only** bundle to noha.

## Layout

```text
6v/CodexMobileUI/
  src/, android/, App.tsx, gateway/, scripts/       # source/build machine
  scripts/package-mobile-host.ps1                    # reproducible host packer
  .tmp/noha-host-<version>-<date>/                   # ignored deployment artifact

noha/CodexMobileUI/                                  # single host-only deployment root
  Start-CodexMobile.cmd, Stop-CodexMobile.cmd, Login-CodexMobile.cmd, Login-DshMobile.cmd
  scripts/{mobile-app-server.ps1,mobile-launcher.ps1,managed-runtime.mjs,gateway-only.ps1,install-gateway-task.ps1}
  scripts/{web-bridge.mjs,runtimeManagement.mjs,login-dsh.mjs,dshHost.mjs,...}
  dist/{gateway,shared}/*.js
  node_modules/ws/
  .env                                                # noha-specific secret, never transfer
  .state/, .runtime/                                  # per-host only, never transfer
```

Noha does not carry Android/Web source or development dependencies. Do not
update or compile an old checkout in place. Avoid moving active processes by
renaming this deployment directory.

## Packaging / updates

On 6v run `npm.cmd run typecheck:gateway`, `npm.cmd run build:gateway`, then `powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts/package-mobile-host.ps1 -OutputDirectory .tmp\noha-host-<version>-<date>`. The bundle includes neither `.env` nor an auth profile, and has SHA-256 checksums.

Stage the host bundle in a fresh directory under noha’s private `.tmp` and verify the manifest. Keep the local `.env`, `.state`, `.runtime` and native homes in place. The Gateway uses the loopback App Server on 45891. The Agent uses the local peer credential and listens on loopback 4191. Check for running tasks and verify ownership before switching a service. Each host downloads its own npm kernel versions.

The current source installs two user-level Interactive/Limited tasks. The
on-demand `CodexMobileUI Gateway` task keeps the validated `-Action task-run`
entry and has no trigger. `CodexMobileUI Startup` owns the user-logon trigger,
starts and verifies the isolated App Server, waits for exactly one configured
local Tailscale IPv4, and then starts the Gateway. Its only retry is the
bounded one-minute, three-restart Task Scheduler policy. Run
`scripts/install-gateway-task.ps1` on noha only as part of an explicitly
approved deployment. It safely migrates the matching legacy Gateway logon task
and refuses mismatched task names. This source change has not been registered
or run on noha, and the existing live task/service remains untouched.

## Runtime verification

Verify Web Agent routing from the Coordinator. The managed Codex probe reads the native project and session catalogs. The isolated DSH probe checks the authenticated Web profile, session operations, plugin list and journal monitor.

For day-to-day operation, use **`Start-CodexMobile.cmd`**, **`Stop-CodexMobile.cmd`**, and **`Login-CodexMobile.cmd`** at noha's single Host-only root. Its private `CODEX_HOME` is `%LOCALAPPDATA%\CodexMobileUI\CodexHome`, separate from Desktop's `%USERPROFILE%\.codex`.

## GitHub source/release sync (private)

6v owns all source edits and Android builds. `main` is pushed to the private repository `beifangzhishi-ops/CodexMobileUI`. Only when the entire source checkout is clean and its Gateway typecheck/build pass, run `scripts/release-mobile-host.ps1 -Publish` to push an immutable `host-v<version>-<sha>` tag. GitHub Actions builds a Windows Host-only ZIP and SHA256 sidecar from that **committed tag**; it must not publish an uncommitted 6v working directory as a reproducible release.

On noha, download or transfer the verified bundle into a fresh directory under the existing root's .tmp. Do not run it as a second host installation.

- Run the staged scripts/install-host-bundle.ps1 with -Action Verify -BundleDirectory <stage> -Root <existing-root>. The manifest covers code only.
- Confirm no active turns or scheduled runs, then stop only the verified Gateway and Web Agent. Leave the native App Server and private profiles in place.
- Run the same script with -Action Apply. It verifies installed hashes, records the source commit in HOST-REVISION.txt last and leaves .env, .state and .runtime untouched. No per-file backup or rollback receipt is created.
- Restart the same owned services and verify health, native catalogs and routing. If activation fails, keep the affected services stopped, rebuild the previous known-good Git commit in a clean source worktree (or obtain its immutable release), and apply that verified bundle using the same installer. Do not keep a parallel backup history. Delete temporary staging after acceptance.
- To rebuild a commit from before the Git revision marker was introduced, run the current packer with `-SourceRoot <clean-old-worktree>` after building Gateway in that worktree; it takes the installer from the deployment tool checkout, preserves modules imported by the target revision, and labels the bundle with that revision. Verify the staged dependency closure and private network policy before applying the rebuilt bundle.

Noha does not pull the source repo. A private GitHub CLI login is needed only to download a published release. Never transfer private state or credentials.
