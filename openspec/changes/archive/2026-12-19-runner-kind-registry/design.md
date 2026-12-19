## Context

`2026-11-20-harness-integration-shape` Decision 6(a) schedules tasks `2.1` through `2.6`, `2.10`, and `2.11` before adding any new runner kind: a single kind descriptor registry, a unified harness adapter and `MultiRunner` builder, registry-driven config/override/brief surfaces, a neutral `harness` claim block, and a shared fake-time-testable process-group supervisor across `orchestrator-work` and `orchestrator-worker`.

## Goals / Non-Goals

- **Goals:**
  - Single source of truth for per-kind metadata in `src/runner/registry.ts` (pure domain, safe for `src/runner/selection.ts` under `domain-independent-of-daemon-and-storage`).
  - Shared runtime `HarnessAdapter` (`src/runner/adapter.ts`) and fake-time-testable `superviseProcess` (`src/runner/supervisor.ts`) across the daemon, `orchestrator-work`, and `orchestrator-worker`.
  - Byte-identical preservation of `test/fixtures/brief/*.md` and zero behavior change for `claude-code`, `codex`, and `opencode`.
  - Bring touched `> 600`-line files (`src/config.ts`, `src/runs/resolve.ts`, `src/operator/mcp-server.ts`, `src/runner/equivalence.ts`, `src/runner/resolve-profile.ts`, `src/launch/negotiation.ts`) cleanly under 600 lines.
- **Non-Goals:**
  - Adding `agy` (handled in Change 3) or ACP shape B (`tasks 2.12`, `2.13`).

## Decisions

1. **Domain vs runtime split**: Keep `src/runner/registry.ts` dependency-free of filesystem, subprocess, and daemon modules so `selection.ts`, `config.ts`, `brief/compose.ts`, and `launch/negotiation.ts` import it cleanly; keep filesystem/subprocess preparation, command composition, usage parsing, and failure classification in `src/runner/adapter.ts`, and process-group supervision in `src/runner/supervisor.ts`.
2. **Backward-compatible neutral `harness` claim block**: `POST /v1/claims` adds `harness: { kind, settings, allowedTools?, maxWaitMs, retryWindowMs, env, profile? }` for every claimed launch while retaining `codex`, `opencode`, and `claudeCode` keys so older `orchestrator-work` and `orchestrator-worker` processes continue working unchanged; `pendingResponseProblems` also forbids `harness` on 202 pending responses.
3. **Kind-aware remote usage**: `usagePostBody` accepts `runner?: string` and delegates to `parseUsageByKind` (falling back to Claude's JSON parser for custom non-harness scripts that emit `total_cost_usd`/`usage`), allowing `orchestrator-worker` to post accurate token counts for every registered kind.
