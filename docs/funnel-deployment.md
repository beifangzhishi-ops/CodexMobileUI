# Private Tailnet deployment

The public MobileUI Funnel and OAuth entry were retired in November 2026. They are not a fallback. The current architecture is a single browser UI served by the 6v Coordinator through private Tailscale HTTPS Serve (4190). It relays authenticated peer traffic to the noha Agent (4191); both native App Servers remain loopback-only (45891). Each host Gateway serves its private loopback and manifest-matched Tailscale address on 48889. Port 48888 and public OAuth routes must remain closed.

- Preserve the private Web peer credentials, per-host runtime and dedicated native homes. Do not copy credentials or change the machine-wide proxy configuration.
- The Coordinator validates the configured Host/Origin and registered host ID; the Agent accepts only its authenticated peer. Gateway binds to loopback and exactly one configured Tailnet IPv4 adapter.
- Native model login is performed independently into each dedicated profile. The phone uses the private Coordinator HTTPS address, not an OAuth callback.
- Publications are bounded verified snapshots of explicit assistant links; no arbitrary path RPC or public file sharing.
- Use one standalone trusted Tailscale CLI invocation per operation. Do not modify unrelated Serve/Funnel routes.

See [host operation](mobile-host.md), [multi-host routing](multi-host.md), and [host bundle deployment](noha-host-only.md). The retired OAuth protocol implementation is preserved only in test fixtures to retain historical security regression coverage.
