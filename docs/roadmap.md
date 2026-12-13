# Release and acceptance

## Release version records

Android source version is 0.2.5 (versionCode 32). Keep `app.json`, root `package.json` and both version entries in `package-lock.json` synchronized. Increment versionCode for each Android release and verify the generated APK metadata.

- Stable source baseline: `stable-2026-12-13` (`7407f7b`).
- Last Android package explicitly recorded as verified in this document: 0.2.4, versionCode 31, ARM64, embedded JS, v2 test signature.
  - SHA-256: `EF3A6F2AE6F9A0E5273F16E693106F6565EAB2E1734CF9B62154EE93C0B7929F`
  - Signing certificate SHA-256: `fac61745dc0903786fb9ede62a962b399f7348f0bb6f899b8332667591033b9c`
- 0.2.5 APK build and delivery are pending explicit request or a verified release record.

## Current acceptance backlog

- Cross-tab control-connection multiplexing is intentionally out of scope (see `docs/architecture.md`, Connection ownership). Keep per-page control connections and on-demand history follows; revisit only with measured evidence of a bottleneck.
- [ ] On both hosts, exercise real Codex/DSH approvals, questions, cancellation, disconnect recovery and native turn completion.
- [ ] Verify native project selection, identity, creation, moves and rule editing, including same-named projects and offline hosts.
- [ ] Verify Windows cold start, owned service lifecycle and private network reconnection on both hosts.
- [ ] Verify physical Android installation, cold/warm start, keyboard, touch, photos, file selection, cancel, download/share, diagnostics, notifications and quota widget.
- [ ] Verify actual model file reads under the deployed SMB account and private assistant publication end to end.
- [ ] Verify additional registered host behavior when such a host is available.

## Verification

Select tests according to AGENTS.md. Use actual browser rendering for visual changes and native turns for inference acceptance. Run full source regression for broad cross-module changes and stable releases. Run generated Android tests and package verification for Android releases. Keep pending acceptance and release-specific requirements here; use Git for completed development history.
