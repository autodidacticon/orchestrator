## Context

Task 2.8 of `2026-11-20-harness-integration-shape` identified that harnesses lacking Codex's `required=true` MCP startup check allow a worker turn to run and exit 0 when the `orchestrator` MCP shim fails to spawn. Round-2 probe `R2-C2-C9-badshim` confirmed that `agy` 1.5.13 still exits 0 on a missing shim binary while an announcing shim (`R2-C12-C1b-worktree`, `R2-C5-C8-C1c-clone`) reliably posts `POST /v1/launches/:id/ready` right after MCP `initialize`.

## Goals / Non-Goals

- **Goals:**
  - Non-blocking, idempotent shim readiness announcement after MCP `initialize` across local and `ORCH_ACCESS=remote` launches.
  - Durable storage on `Launch` across restarts with launch-token fencing (`401` on stale or wrong tokens) and zero impact on health/stuck timers or lease renewal.
  - Uniform `mcpStartupFailed` fallback classification across daemon spawn mode, `orchestrator-work`, and `orchestrator-worker` with strict precedence below stronger failure causes and complete backward compatibility for reported launches, old shims, and native workers.
- **Non-Goals:**
  - Adding new runner kinds (handled in Change 3) or the kind descriptor registry (handled in Change 2).

## Decisions

1. **Stdio-first handshake hook**: Wrap `StdioServerTransport.send` (with `server.server.oninitialized` fallback) so the JSON-RPC `initialize` response flushes to stdout before firing an `unref()`ed background HTTP `POST /v1/launches/:id/ready`. Network failures retry within `retryWindowMs` until stdio closes; any HTTP response (including `401` or `404` from an older daemon) terminates retries immediately without crashing the shim.
2. **Non-progress durable fact**: `Orchestrator.announceShimReady` authenticates with `authenticate(launchId, token)`, writes `shimReadyAt` once inside a store transaction, appends `launch.shimReady`, and calls neither `recordProgress` nor `renewLease`. `agentCall` also records `shimContactedAt` when a request arrives from the MCP shim (`x-orch-shim: 1`) or carries an explicit agent operation other than `orchestrator-worker`'s background clone-fingerprint heartbeat, so a reported or actively-communicating launch whose `/ready` request was lost in transit is never misclassified.
3. **Precedence and legacy compatibility**: `isAnnouncingShim(shim)` inspects the configured shim command at launch preparation/spawn (default `shimCommand()` and missing/failing commands expect an announcement; existing legacy MCP scripts on disk without `/ready` and explicit `announces: false` opt out). `resolveShimStartupFailure` returns `mcpStartupFailed` only when `reported` is false, `native` is false, `shimAnnounces` is true, neither `shimReady` nor `shimContacted` was observed, the agent CLI itself spawned (`!spawnError && exitCode !== 127`), and no stronger log diagnosis (`authFailed`, `unknownModel`, `unknownFlag`, `printTimeout`, `startupContended`, `permissionDenied`, `sandboxDenied`, `mcpApprovalRefused`, or log-derived `mcpStartupFailed`) applies.
