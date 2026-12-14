## 1. Verify installed request identity

- [x] Exercise two installed host threads without injecting process identities.
- [x] Use the issuing thread's request metadata in batch and bootstrap, with the legacy per-chat environment fallback.
- [x] Run the bounded destination and hold checks.
- [x] Obtain a matching visible Desktop trace for the installed public run before closing the milestone.

The December 13 [Desktop capture](../../../../test/fixtures/destinations/2026-12-13/codex-desktop-done.png) and [publication record](../../../../test/fixtures/destinations/2026-12-13/codex-desktop.json) resolve the remaining visibility check for [#273](https://github.com/autodidacticon/orchestrator/issues/273). All three launch IDs match. A and B published before C started. The run used a direct MCP client with the installed build and host-provided per-chat identities. The [December 2 controls](../../../../test/fixtures/destinations/README.md#codex-parent-inference) cover parent inference separately.
