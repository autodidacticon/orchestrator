## 1. Protocol & Daemon

- [x] 1.1 Add `POST /v1/launches/:id/ready` agent route and `Orchestrator.announceShimReady` storing durable `shimReadyAt` on `Launch` without resetting progress or stuck timers
- [x] 1.2 Trigger non-blocking `announceReady` after MCP `initialize` in `src/agent/mcp-shim.ts` and tag shim requests with `x-orch-shim: 1`
- [x] 1.3 Add `isAnnouncingShim` and `resolveShimStartupFailure` in `src/runner/shim-command.ts`, plus `unknownFlag` log detection across `claude-code`, `codex`, and `opencode`

## 2. Executors & File Splits

- [x] 2.1 Split `src/runner/opencode.ts`, `hosts/codex/bin/work.mjs`, and `src/worker/loop.ts` below 600 lines while keeping `src/loop/orchestrator.ts` line-neutral via `src/loop/shim-ready.ts`
- [x] 2.2 Apply `resolveShimStartupFailure` in daemon `exitedWithoutReport`, `orchestrator-work`, and `orchestrator-worker`

## 3. Verification

- [x] 3.1 Extend `test/slice/shim.test.ts` for `/ready` announcement, idempotency, stale token `401`, restart durability, `ORCH_ACCESS=remote`, and stuck-timer invariance
- [x] 3.2 Add per-kind slice tests in `test/slice/shim-readiness-kinds.test.ts` covering `claude-code`, `codex`, and `opencode`, precedence rules, reported launches, old shims, and native workers
