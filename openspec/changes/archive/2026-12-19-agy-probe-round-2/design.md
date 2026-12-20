## Context

`agy --version` on the probe host remains `1.5.13` (`/opt/homebrew/bin/agy`). Between `2026-11-20` and `2026-12-19`, the live `agy models` catalog retired `gemini-3.8-flash-*`, `gemini-4-argon-*`, and `gpt-oss-120b-medium` and added `gemini-helium-*` and `gemini-4-carbon-*` (`R2-N0-preflight`, `R2-N1-probe-38flash`). Round 2 ran 7 zero-token checks, 11 headless CLI model runs on `gemini-4-hydrogen-low` / `gemini-4-hydrogen`, and 1 Antigravity 2.0 `run_workflow` `flash_lite` check (12 model runs total, 607,911 inclusive tokens, 132.1 s active runtime).

## Decisions

1. **Identifier**: `agy` across `RunnerKind`, `hosts/agy/`, `UsageSource`, config keys, and `ORCH_E2E_AGY*` opt-in variables.
2. **Track 2 (`runner.kind: "agy"`) — Go under Shape (A) (reversing `2026-11-20` no-go)**:
   - Core cells C1 (`<runDir>/zz-agy/<launch>` and `<clone>_zz_agy/<launch>` sorting after the working directory, plus `--orch-env-file` `0600` outside the worktree), C5 (`timeoutSeconds: 3660` and `--print-timeout 0` across a `305 s` `block`), and C11 (`SIGTERM` to `-agyPid` terminating `antigravity`, shell child, and grandchild in `312 ms` with zero survivors) now grade `pass`.
   - Non-core cells C4 (`--settings` `permissions.allow`/`deny` with trailing-slash directory prefixes `write_file(<dir>/)`), C6 (worktree commit), C7 (effort verification and pre-model conflict refusal), C8 (`input = input_tokens + cache_read_tokens`, `cachedInput = cache_read_tokens`, `output = output_tokens`, `reasoningOutput` omitted because `output_tokens` already includes `thinking_tokens` on Gemini routes), and C9 (six distinct exit classes with announcing shim) grade `pass`, and C2 has a verified workaround (`POST /v1/launches/:id/ready` -> `mcpStartupFailed`).
   - C3 (`partly`) is accepted because explicit `permissions.deny` rules continue the turn to `block(needsAccess)` (`R2-C3b-explicit-deny`) while unlisted actions emit structured `result.denied_actions` classified losslessly as `permissionDenied` (`R2-C3a-unlisted-deny`).
   - C10 (`partly`) is accepted under cached sign-in (`GEMINI_API_KEY` scratch-`HOME` `unverified`) with `--disable-slash-commands`, `--settings` `permissions.deny` disabling `mcp(*_orchestrator_operator/*)` and `mcp(orchestrator_operator/*)`, and worker-gated `SessionStart` (`R2-H2-worker-isolation`).
   - Operational defaults: `defaultModel: "gemini-4-neon"`, `defaultEffort: "medium"`, `commitPolicy: "agent"`, `coding-v1` equivalence matrix unmapped.
3. **Track 1a (`hosts/agy/`) — Go**:
   - Native plugin layout validated by `agy plugin validate --strict --json`, using `${PLUGIN_ROOT}/bin/orchestrator.mjs`, `timeoutSeconds: 180`, root `hooks.json` (`SessionStart` `injectSteps`, no `Stop` release hook), and skill directories matching frontmatter names (`skills/orchestrator-{import,run,review,work}/SKILL.md`).
4. **Track 1b (`this-session` session workers) — No-go (pruned)**:
   - `run_workflow` `agent()` lacks exact model slugs, `effort`, `cwd`, and `call_tool` (`R2-H3-antigravity2-workflow`), and plugin MCP servers receive no verified `conversationId` or session identity (`R2-H1-operator-mcp.jsonl`). Operators run local workers via `orchestrator-work --runner agy`.
