## Why

Adding a new worker runner kind (`agy`) on top of bespoke per-kind switches across `selection.ts`, `config.ts`, `runs/resolve.ts`, `brief/compose.ts`, `main.ts`, `operator/cli.ts`, `operator/mcp-server.ts`, `launch/negotiation.ts`, `hosts/codex/bin/work.mjs`, and `worker/loop.ts` both duplicates kind metadata and hits the repository's 600-line file ratchet on those shared modules. Implementing Decision 6(a) (`2026-11-20-harness-integration-shape` tasks 2.1–2.6, 2.10, 2.11) centralizes per-kind metadata in one registry, unifies the harness adapter and process-group supervisor across executors, and splits oversized shared files below 600 lines without changing existing runner defaults or behavior.

## What Changes

- Add `src/runner/registry.ts` defining one `RunnerDescriptor` per kind (`claude-code`, `codex`, `opencode`), driving `RUNNER_KINDS`, `selection.ts` tables, `zeroByKind`, `RUNNER_PROGRAMS`, `RUNNER_ARTIFACT_FILES`, brief fragments (preserving `test/fixtures/brief/*.md` byte-for-byte), and `orchestrator-work` preamble fragments.
- Add `src/runner/adapter.ts` (`HarnessAdapter`, `AdapterRunner`, `buildMultiRunner`, `parseUsageByKind`, `classifyFailureByKind`) and build `src/main.ts`'s `MultiRunner` from the registry.
- Add `src/runner/supervisor.ts` extracting shared process-group supervision (`silenceClock`, `noteEveryMs`, `watchVerdict`, `killProcessGroup`, `superviseProcess`) testable with fake time, used by `orchestrator-work` and `orchestrator-worker`.
- Include a neutral `harness` block on `POST /v1/claims` responses while preserving legacy `codex`, `opencode`, and `claudeCode` keys for older loops, and post per-kind usage in `orchestrator-worker`.
- Split oversized shared modules (`src/config.ts`, `src/runs/resolve.ts`, `src/operator/mcp-server.ts`, `src/runner/equivalence.ts`, `src/runner/resolve-profile.ts`, `src/launch/negotiation.ts`) cleanly below 600 lines and expose `registry`, `adapter`, and `supervisor` in `.agents/guardrails.json`.

## Impact

- Capabilities: `worker-runners` (ADDED `Runner descriptor registry and harness adapter`), `pull-runner` (ADDED `Neutral harness claim block`), `worker-pool` (ADDED `Per-kind remote worker usage and supervision`).
- Code: `.agents/guardrails.json`, `src/runner/{registry,adapter,supervisor,selection,availability,equivalence,equivalence-validate,resolve-profile,resolve-alternatives}.ts`, `src/{config,config-store,main}.ts`, `src/runs/{resolve,overrides}.ts`, `src/brief/compose.ts`, `src/operator/{cli,mcp-server,mcp-client}.ts`, `src/launch/{negotiation,negotiation-artifacts}.ts`, `src/loop/{orchestrator,claim-harness}.ts`, `hosts/codex/{bin/work.mjs,lib/work-support.mjs}`, `src/worker/{usage,claim-plan,launch-work,loop}.ts`.
- Tests: `test/runner/registry-supervisor.test.ts` and existing brief/runner/slice/host regression suites.
