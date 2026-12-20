## 1. Probe Round 2 Evidence

- [x] 1.1 Implement `test/fixtures/agy/announcing-shim.mjs` and `test/fixtures/agy/probe-round2.mjs` with Round-1 redaction compatibility, user configuration SHA-256 verification, and 12-run budget enforcement.
- [x] 1.2 Execute zero-token preflight, headless worker probes (C1, C2/C9, C3, C4, C5/C8, C7, C10, C11, C12), and host surface probes (`agy` CLI plugin + Antigravity 2.0 `run_workflow`) into `test/fixtures/agy/round2/`.
- [x] 1.3 Append the versioned Round-2 C1-C12 re-grade and host surface summary to `test/fixtures/agy/README.md` while keeping `node test/fixtures/agy/probe.mjs --check` green.
