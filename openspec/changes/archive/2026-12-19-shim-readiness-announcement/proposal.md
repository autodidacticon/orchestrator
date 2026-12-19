## Why

Harnesses without a `required` MCP server contract (`agy` headless, or `opencode` without stderr WARN output) exit 0 after running a turn even when the per-launch `orchestrator` MCP shim never started (`test/fixtures/agy/round2/records/R2-C2-C9-badshim.json`). Without a durable readiness signal from the shim itself, the daemon, `orchestrator-work`, and `orchestrator-worker` cannot distinguish a failed shim startup from an agent that completed a turn and exited without calling `report`.

## What Changes

- Add an idempotent `POST /v1/launches/:id/ready` agent route authenticated by the launch bearer token.
- Have `orchestrator-mcp-shim` post `/v1/launches/:id/ready` asynchronously after MCP `initialize` succeeds without blocking the stdio handshake, working in both local and `ORCH_ACCESS=remote` modes.
- Persist `shimReadyAt` (and agent-shim contact `shimContactedAt`) on the `Launch` row so readiness survives daemon restarts and neither resets stuck timers nor counts as a progress signal.
- Classify `mcpStartupFailed` across the daemon, `orchestrator-work`, and `orchestrator-worker` only when a launch using an announcing shim exited without a report, without announcing (or shim API contact), and with no stronger failure diagnosis (`authFailed`, `unknownModel`, `unknownFlag`, `printTimeout`, `startupContended`, `permissionDenied`, `sandboxDenied`, `mcpApprovalRefused`, or missing CLI `127`). Reported launches, legacy non-announcing shims, and native session workers are never reclassified.
- Split touched files above the 600-line guardrail (`src/runner/opencode.ts`, `hosts/codex/bin/work.mjs`, `src/worker/loop.ts`) into colocated modules under 600 lines while keeping `src/loop/orchestrator.ts` line-neutral.

## Impact

- Capabilities: `agent-protocol` (ADDED `Shim readiness announcement`), `worker-runners` (ADDED `Unannounced shim startup classification`).
- Code: `src/agent/{mcp-shim,server}.ts`, `src/runner/{runner,shim-command,claude-code,codex,opencode,opencode-parse}.ts`, `src/state/store.ts`, `src/launch/launch.ts`, `src/loop/{orchestrator,shim-ready}.ts`, `hosts/codex/{bin/work.mjs,lib/work-support.mjs}`, `src/worker/{loop,claim-plan,launch-work}.ts`.
- Tests: `test/slice/shim.test.ts` and `test/slice/shim-readiness-kinds.test.ts` (per-kind regression tests for `claude-code`, `codex`, and `opencode`).
