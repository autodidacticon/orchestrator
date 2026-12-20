## Why

Round-2 empirical probes on `agy` 1.5.13 (`2026-12-19-agy-probe-round-2`) and the shim readiness announcement (`2026-12-19-shim-readiness-announcement`) reversed the `2026-11-20-harness-integration-shape` no-go for headless `agy` under Shape A (`C1, C2, C4, C5, C6, C7, C8, C9, C11` pass; `C3` and `C10` accepted `partly` at Stop B). Adding `runner.kind: "agy"` lets the daemon, `orchestrator-work --runner agy`, and `orchestrator-worker` (`ORCH_ACCESS=remote` on a signed-in host) execute tasks with Google Antigravity workers.

## What Changes

- Register `agy` in `RUNNER_DESCRIPTORS` (`src/runner/registry.ts`) with `defaultModel: "gemini-4-neon"`, `defaultEffort: "medium"`, `effortLevels: ["low", "medium", "high", "xhigh"]`, `effortFallback: { max: "xhigh", ultra: "xhigh" }`, `commit: "agent"`, `workLoop: true`, and `needsDerivedTools: true`.
- Implement `src/runner/agy.ts` and `src/runner/agy-parse.ts` (`< 600` lines each):
  - Pre-spawn model/effort validation against probed `agy` 1.5.13 rules (`--model <base> --effort <level>` for base names, omitting `--effort` for effort-suffixed and no-effort `gemini-pro-orchestrator*` slugs, and refusing unsupported or conflicting combinations before spawning; never falling through to Claude or Codex).
  - Multi-author inventory metadata (`author` `google|anthropic|openai`, `servingProvider: "antigravity"`, configured slug ID) while leaving `coding-v1` equivalence matrix unmapped.
  - Stream-JSON invocation with no `-p` (`--input-format stream-json --output-format stream-json --print-timeout <t> --disable-slash-commands --add-dir <zzDir> --settings <json> < <briefJsonl>`), writing the brief envelope to a `0600` file outside the worktree.
  - Per-launch shim registration under `<runDir>/zz-agy/<launchId>` (`0700`) for local worktrees and `<cloneDir>_zz_agy/<launchId>` (`0700`) for remote clones (sorting lexicographically after the checkout), with `timeoutSeconds: ceil(maxWaitMs / 1000) + 60` and `--orch-env-file` pointing to a `0600` file outside both the checkout and `--add-dir` (never putting the token in `mcp_config.json`), plus deterministic exit and startup-sweep cleanup across daemon, `orchestrator-work`, and `orchestrator-worker`.
  - Derived `--settings` `permissions.allow` (`command(...)`, trailing-slash `write_file(<dir>/)` / `read_file(<dir>/)` with no `*`, `mcp(orchestrator/*)`, `read_file(~/.gemini/antigravity-cli/mcp/orchestrator/)`) and `permissions.deny` (`mcp(orchestrator_operator/*)`, `mcp(*_orchestrator_operator/*)`).
  - Exact `agy` variables in `AGENT_ENV` (`AGY_CLI_DISABLE_AUTO_UPDATE`, `AGY_ACCOUNT`, `AGY_ADC_AUTH`, `AGY_LLM_GATEWAY_MODELS`, `ANTIGRAVITY_PROJECT_ID`, `ANTIGRAVITY_CONFIG_REL_DIR`, `ANTIGRAVITY_EXECUTABLE_DATA_DIR`, `GEMINI_API_KEY` — no wildcards) and `AGY_*`, `ANTIGRAVITY_*` in `CHECK_DENIED_ENV`.
  - Usage (`UsageSource` `"agy"`, `input = input_tokens + cache_read_tokens`, `cachedInput = cache_read_tokens`, `output = output_tokens`, omitting `reasoningOutput` to avoid double-pricing) and unpriced-slug cost handling (`costUsd` omitted).
  - Exit classification for `authFailed`, `unknownModel`, `unknownFlag`, `printTimeout`, `permissionDenied`, and `mcpStartupFailed`.
- Guardrail architecture edit (`.agents/guardrails.json`): add `"agy"` to `feature_public_entrypoints` and `"src/runner/agy.*"` (plus `"src/runner/adapter-runner.*"`) to `domain-independent-of-daemon-and-storage.cannot_import_globs`.
- Update Helm chart `autoscaling.worker.runners` kind list (`deploy/chart/orchestrator/templates/autoscaling.yaml`, `values.yaml`) to include `agy` while keeping container/KEDA `GEMINI_API_KEY` worker images out of scope (`unverified`).

### Derived `opencode` Touch List & Explicit N/A Audit

- **Touched in Change 3**: `.agents/guardrails.json`, `src/runner/{registry,adapter,adapter-runner,command,runner,equivalence-schema,equivalence-validate,agy,agy-parse}.ts`, `src/runs/{childEnv,resolve}.ts`, `src/{config,index,main}.ts`, `src/health/budgets.ts`, `src/loop/{claim-harness,orchestrator}.ts`, `src/operator/{cli,mcp-server}.ts`, `src/workspace/{workspace,git-workspace}.ts`, `hosts/codex/{bin/work.mjs,lib/work-support.mjs}`, `src/worker/{launch-work,loop}.ts`, `deploy/chart/orchestrator/{templates/autoscaling.yaml,values.yaml}`, and `test/host/work-stop.test.ts`.
- **Already registry-driven via Change 2 (no new branch needed)**: `src/brief/compose.ts`, `src/launch/{negotiation,negotiation-artifacts}.ts`, `src/operator/mcp-client.ts`, `src/runner/{availability,selection,resolve-profile,resolve-alternatives}.ts`, `src/runs/overrides.ts`, `src/worker/{claim-plan,loop,usage}.ts`, `src/workspace/workspace.ts`.
- **Deferred to Change 4 (`agy-operator-host`)**: `hosts/agy/**`, `test/host/{ownership,unmetered-skill,package,agy-host}.test.ts`, root `README.md`, `hosts/agy/README.md`.
- **Not applicable (with reason)**:
  - `src/runs/session.ts`, `src/state/store.ts` (`NativeSession`), `src/launch/dispatch.ts`, `hosts/opencode/lib/native.mjs`, `test/host/opencode-native.test.ts`: Track 1b (`this-session` native workers) pruned at Stop B on `R2-H1` (no session identity in plugin MCP env/handshake) and `R2-H3` (`run_workflow` lacks exact slug, effort, `cwd`, and `call_tool`).
  - `hosts/claude-code/**`, `hosts/opencode/**`, `hosts/codex/skills/**`, `test/host/opencode-host.test.ts`: peer-host-specific plugin assets and tests.
  - `src/runner/{coding-v1,endpoint-policy,opencode,opencode-parse,opencode-policy}.ts`, `docs/{opencode-profile-adapter,provider-profile-equivalence,provider-profile-evaluation,profile-equivalence-acceptance,profile-equivalence-validation,local-profile-negotiation,remote-profile-negotiation,negotiated-claim-artifacts,spawn-runner-availability,autoscaling}.md`, `docs/execution/2026-11-29-ppe-review-repairs.json`, `deploy/README.md`: OpenCode route enforcement and frozen `coding-v1` equivalence matrix (`agy` stays unmapped in `coding-v1`; `GEMINI_API_KEY` container worker pool unverified/out of scope).

## Capabilities

### Modified Capabilities
- `worker-runners`: `agy` runner command composition, `--add-dir` shim registration with `--orch-env-file`, derived `--settings` permissions and worker isolation, and exit failure classification.
- `model-selection`: `agy` model/effort defaults, ladder validation, pre-spawn refusal of unsupported/conflicting combinations, and multi-author inventory metadata.
- `agent-protocol`: exact `agy` environment allowlist entries, `AGY_*`/`ANTIGRAVITY_*` check-environment denial, and `agy` brief rules.
- `health-monitoring`: `UsageSource` `"agy"`, inclusive input token accounting without double-counting `thinking_tokens`, and unpriced `agy` cost accounting.
- `host-integration`: `orchestrator-work --runner agy` support without falling through to Codex or Claude.
- `worker-pool`: `orchestrator-worker` remote clone execution (`ORCH_WORKER_RUNNER=agy`, `ORCH_ACCESS=remote`) and `autoscaling.worker.runners` kind list update.

## Impact

- `src/runner/{agy,agy-parse,registry,adapter,command,runner,equivalence-schema,equivalence-validate}.ts`
- `src/runs/{childEnv,resolve}.ts`, `src/{config,index}.ts`, `src/health/budgets.ts`, `src/loop/{claim-harness,orchestrator}.ts`, `src/operator/{cli,mcp-server}.ts`
- `hosts/codex/{bin/work.mjs,lib/work-support.mjs}`, `src/worker/launch-work.ts`, `deploy/chart/orchestrator/{templates/autoscaling.yaml,values.yaml}`
- `.agents/guardrails.json`, `test/runner/agy.test.ts`, `test/slice/agy-runner.test.ts`, `test/runs/env-allowlist.test.ts`, `test/host/*.test.ts`
