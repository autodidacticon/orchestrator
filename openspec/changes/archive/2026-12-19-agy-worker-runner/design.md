## Context

Change 0 recorded empirical `agy` 1.5.13 behavior (`test/fixtures/agy/round2/`), Change 1 added MCP shim readiness announcements (`POST /v1/launches/:id/ready`) and `mcpStartupFailed` fallback across all three executors, and Change 2 introduced `RUNNER_DESCRIPTORS`, `AdapterRunner`, `buildMultiRunner`, `superviseProcess`, and `< 600`-line file splits. Change 3 implements `runner.kind: "agy"` (Track 2) across the daemon, `orchestrator-work`, and `orchestrator-worker`.

## Goals / Non-Goals

**Goals:**
- Run headless `agy` workers in local worktrees (daemon spawn and `orchestrator-work --runner agy`) and signed-in remote clones (`orchestrator-worker` with `ORCH_ACCESS=remote`).
- Validate `agy` model + effort combinations before spawning, preserving requested and effective selections and naming `author` (`google|anthropic|openai`) and `servingProvider: "antigravity"` on inventory entries without modifying `coding-v1`.
- Enforce strict credential isolation: private `0600` stdin JSONL brief file, `0600` `--orch-env-file` outside both the checkout and `--add-dir`, `--disable-slash-commands`, operator MCP deny rules, and exact `AGENT_ENV` names with `AGY_*`/`ANTIGRAVITY_*` in `CHECK_DENIED_ENV`.
- Accurately parse `agy` stream-json usage (`input = input_tokens + cache_read_tokens`, `output = output_tokens`, no `costUsd`) and classify all six failure modes (`authFailed`, `unknownModel`, `unknownFlag`, `printTimeout`, `permissionDenied`, `mcpStartupFailed`).

**Non-Goals:**
- Container image, KEDA worker Deployment defaults, or `GEMINI_API_KEY` scratch-`HOME` execution (unverified at Stop A; out of scope).
- Track 1a operator plugin (`hosts/agy/`, Change 4) or Track 1b `this-session` workers (pruned at Stop B).

## Decisions

1. **Per-launch external directory layout (`<runDir>/zz-agy/<launchId>` and `<runDir>/agy-state/<launchId>`)**:
   - `agy` executes relative writes and shell commands in the lexicographically last workspace root when `--add-dir` is used (`H9b`, `R2-C1a/b/c`).
   - For `<runDir>/worktrees/<launchId>`, `--add-dir` points to `<runDir>/zz-agy/<launchId>` (`0700`) holding `.agents/mcp_config.json` (`0600`). For remote clones `<cloneDir>`, `--add-dir` points to `<cloneDir>_zz_agy/<launchId>` (`0700`).
   - Secret-bearing `shim.env` (`--orch-env-file`) and `brief.jsonl` (stdin envelope) live in a sibling private directory `<runDir>/agy-state/<launchId>` or `<cloneDir>_agy_state/<launchId>` (`0700`, files `0600`), outside both the worktree and `--add-dir`.
   - Both directories are removed when a launch ends (`AdapterRunner.reap`, `orchestrator-work` `finally`, `orchestrator-worker` `finally`) and swept for inactive launches at executor startup.

2. **Derived `--settings` permissions without Seatbelt glob failures**:
   - `R2-C12-C1b` vs `R2-C5-C8-C1c` proved that `write_file(<dir>/*)` causes macOS Seatbelt `(subpath ...)` to fail `run_command` with `globs not supported`, whereas `write_file(<dir>/)` and `read_file(<dir>/)` (trailing slash, no `*`) pass.
   - `prepareAgyLaunch` emits trailing-slash `write_file`/`read_file` rules for the worktree (and its `realpath`, plus the linked worktree's common `.git/` directory when `.git` is a `gitdir:` pointer so `git commit` can write index/objects under `commitPolicy: "agent"`), `command(git *)` plus derived toolchain/check command patterns, `mcp(orchestrator/*)`, `read_file(~/.gemini/antigravity-cli/mcp/orchestrator/)`, and `deny: ["mcp(orchestrator_operator/*)", "mcp(*_orchestrator_operator/*)"]`.

3. **Token and cost accounting**:
   - `R2-C7a/b` confirmed `agy` `output_tokens` already includes `thinking_tokens` on Gemini routes while `input_tokens` excludes `cache_read_tokens`. Since `priceUsage` sums `(input - cachedInput) + cachedInput + output + reasoningOutput`, `parseAgyUsage` sets `input = input_tokens + cache_read_tokens`, `cachedInput = cache_read_tokens`, `output = output_tokens`, and omits `reasoningOutput` and `costUsd`.

## Risks / Trade-offs

- **[Risk] Unlisted tool/command denials in `agy` end the turn with exit 0 and `result.denied_actions` (`R2-C3a`)** -> Mitigation: Derived `--settings` rules pre-authorize git, detected toolchain, `checkCommand`, worktree files, and `orchestrator` MCP tools, while `classifyAgyFailure` classifies non-empty `result.denied_actions` as `permissionDenied` (outranking `mcpStartupFailed`).
