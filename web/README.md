# Shared Web client

`web/src/` is the shared responsive interface used by browsers and Android WebView. Native projects and conversations belong to their owning host and Harness. UI display preferences stay in the client; shared pins and completion markers belong to the 6v Coordinator.

## Development

Install Web dependencies with `npm.cmd --prefix web ci`. Select checks using [AGENTS.md](../AGENTS.md). Relevant commands:

- `npm.cmd --prefix web run check`: TypeScript.
- `npm.cmd --prefix web run build`: TypeScript and production bundle.
- `npm.cmd --prefix web run test`: full Web suite; build Gateway first for integration fixtures.
- From the web directory, `node --test --test-isolation=none tests/<name>.test.mjs`: targeted Web test.

Vite development preview binds to loopback. Validate affected interactions in a real browser, including the mobile viewport when appropriate.

## Services and release

6v runs `web/server/bridge.mjs coordinator` on 127.0.0.1:4190 through private Tailscale HTTPS Serve. noha runs `scripts/web-bridge.mjs agent` on 127.0.0.1:4191. The owned user tasks are `CodexMobileUI-WebCoordinator` and `CodexMobileUI-WebAgent`, launched without visible console windows.

For a static Web release, identify the actual serving process, task and release directory. Copy new hashed assets into that release's web/dist before replacing index.html atomically. Keep assets needed by connected clients. Verify that the private entry serves the new index and its referenced JS returns HTTP 200. A static-only change does not require APK packaging or App Server/Gateway restart.

For a server change, deploy the matched bridge and all required modules, including compiled Gateway/shared dependencies, using the [host runbook](../docs/mobile-host.md) and [noha host-only runbook](../docs/noha-host-only.md). Restart only affected owned services, then verify the actual private routes and relevant host behavior. Keep private configuration and data on their owning host.

## Protocol and UI

See [architecture](../docs/architecture.md), [send and sync](../docs/send-and-sync-contract.md), [activity forwarding](../docs/activity-forwarding.md) and [UI development](../docs/visual-workbench.md).
