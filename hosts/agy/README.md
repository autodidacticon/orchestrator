# Antigravity host

An Antigravity session can operate `@autodidacticon/orchestrator` through the operator MCP server, and headless `agy` processes can execute worker launches in local worktrees or on signed-in remote hosts. This directory holds the Antigravity operator plugin `orchestrator-agy`: `plugin.json`, a private `package.json` that pins `@autodidacticon/orchestrator` at the release version, the dependency-free launcher `bin/orchestrator.mjs`, `mcp_config.json`, `hooks.json` with `hooks/session-start.mjs` and `hooks/session-start-agy.mjs`, and four skills under `skills/`.

Verified against `agy` 1.5.13 on macOS in the Antigravity CLI and Antigravity 2.0. See `test/fixtures/agy/README.md` and `test/fixtures/agy/round2/`. Antigravity IDE was not run and is `unverified`.

## 1. Install the operator plugin

The launcher resolves `@autodidacticon/orchestrator` from a checkout at this directory's grandparent, then from `hosts/agy/node_modules` after `npm install` in `hosts/agy`, and finally from `npx` at the pinned version. Only `node` 22.13 or newer needs to be on `PATH`.

Validate the plugin directory with `agy`:

```sh
agy plugin validate /path/to/orchestrator/hosts/agy --strict
```

Install the plugin into your Antigravity plugin directory by copying or linking `hosts/agy` under `~/.gemini/config/plugins/orchestrator-agy`:

```sh
mkdir -p ~/.gemini/config/plugins
ln -s /path/to/orchestrator/hosts/agy ~/.gemini/config/plugins/orchestrator-agy
```

Do not modify `.agents/plugins/marketplace.json` in this repository. That file belongs to the Codex plugin marketplace for `orchestrator-codex`.

When Antigravity loads `hosts/agy`, `mcp_config.json` registers the operator MCP server:

```json
{
	"mcpServers": {
		"orchestrator_operator": {
			"command": "node",
			"args": [
				"${PLUGIN_ROOT}/bin/orchestrator.mjs",
				"mcp"
			],
			"timeoutSeconds": 180
		}
	}
}
```

- Antigravity expands `${PLUGIN_ROOT}` in `args` and starts the MCP server with its working directory set to the plugin directory, not your target repository. Pass `repo`, set to the absolute path of your target repository, on every operator tool call.
- Antigravity exposes a plugin-loaded server to `call_mcp_tool` as `<plugin_dir>_orchestrator_operator`, such as `orchestrator-agy_orchestrator_operator`. A workspace `.agents/mcp_config.json` registration without a plugin wrapper uses `orchestrator_operator`.
- `timeoutSeconds` is `180`, above the operator server's 90-second `WAIT_CAP_MS` for `wait` and `launch_block`. A lower timeout cuts `wait` calls before they return.

For a manual workspace registration without installing the plugin, merge the `orchestrator_operator` entry into `<repo>/.agents/mcp_config.json` with `/path/to/orchestrator/hosts/agy/bin/orchestrator.mjs` in place of `${PLUGIN_ROOT}/bin/orchestrator.mjs`.

## 2. Session hooks and skills

`hooks.json` declares one `SessionStart` command hook with a 10-second timeout:

```json
{
	"orchestrator-session": {
		"SessionStart": [
			{
				"type": "command",
				"command": "node ./hooks/session-start-agy.mjs",
				"timeout": 10
			}
		]
	}
}
```

- `hooks/session-start.mjs` is a byte-for-byte copy of the Claude Code and Codex startup notice script. `hooks/session-start-agy.mjs` wraps that line in the JSON object Antigravity expects: `{"injectSteps":[{"systemMessage":{"systemMessage":"..."}}]}` when runs under `ORCH_HOME` need attention, or `{}` otherwise.
- When `ORCH_LAUNCH_ID` is set or `<cwd>/.orchestrator/brief.md` exists, `hooks/session-start-agy.mjs` prints `{}` so headless worker launches receive no operator notice.
- Antigravity 1.5.13 provides six hook events: `SessionStart`, `PreToolUse`, `PostToolUse`, `PreInvocation`, `PostInvocation`, and `Stop`. It has no session-end event. `Stop` fires on every normal turn completion with `terminationReason: "NO_TOOL_CALL"`. `hosts/agy/hooks.json` therefore declares no `Stop` hook. Session attachments end when Antigravity closes the MCP server's `stdio` pipe with reason `sessionEnded`.

`agy plugin validate --strict` requires each skill folder name to equal its frontmatter `name`. `hosts/agy/skills/` ships four skills:

- `orchestrator-import` imports an epic or milestone from Linear, Jira, or GitHub Issues through `gh` into the task graph.
- `orchestrator-run` starts or resumes the daemon in `headless` or `remote-pool` mode, confirms held profiles, drains tracker outbox effects, relays agent questions, and monitors progress.
- `orchestrator-review` inspects the review index and per-task diffs of a submitted milestone, then calls `accept` or `reject`.
- `orchestrator-work` guides the user to run local pull workers from a terminal shell with `orchestrator-work --runner agy`.

`orchestrator-import`, `orchestrator-run`, and `orchestrator-review` are editions of the Codex host skills with `call_mcp_tool` substituted for `mcp__orchestrator_operator__*` and Antigravity-specific blocks pinned by SHA-256 block hashes in `test/host/agy-host.test.ts`.

## 3. Why `this-session` native workers are not supported

Antigravity sessions operate runs in `headless`, `remote-pool`, or `pull` mode with a shell worker loop. They do not execute `this-session` workers. Two round-2 probes disqualified `this-session` dispatch:

1. `run_workflow` in `test/fixtures/agy/round2/records/R2-H3-antigravity2-workflow.json` exposes `agent(prompt, schema, role, type_name, workspace, model)` with tier aliases only (`inherit`, `flash_lite`, `flash`, and `pro`). It accepts no exact model slug, no `effort`, and no external worktree `cwd`, and `call_tool` is absent from workflow scripts.
2. Plugin MCP servers in `test/fixtures/agy/round2/host/R2-H1-operator-mcp.jsonl` receive no `conversationId` or per-chat session identity in their environment or MCP `initialize` request, and Antigravity 2.0 shares one plugin MCP process across open chats.

To run local pull workers on your machine instead of daemon-spawned workers, start `orchestrator-work --runner agy` from a terminal shell.

## 4. Headless `agy` workers (`runner.kind: agy`)

`agy` workers require `agy` on `PATH` and signed in under the current user's `HOME`, where `agy models` exits `0`.

Configure `agy` in `orchestrator.yaml`, or at runtime with `orchestrator-ctl start --set runnerKind=agy`, `orchestrator-ctl config --runner-kind agy`, or `configure { runnerKind: "agy" }`:

```yaml
runner:
  kind: agy
  agy:
    model: gemini-4-neon
    effort: medium
    commit: agent
    printTimeoutSec: 0
```

### Model and effort selection

- `runner.agy.model` defaults to `gemini-4-neon` and `runner.agy.effort` defaults to `medium`.
- For a base model name such as `gemini-4-neon`, `gemini-4-hydrogen`, or `gemini-4-helium`, the runner passes `--model <base> --effort <level>` where `<level>` is `low`, `medium`, `high`, or `xhigh`. Requests for `max` or `ultra` clamp to `xhigh` and record `effortRequested`.
- Three-step base models (`gemini-4-carbon`, `claude-opus-5-5`, and `claude-sonnet-5-5`) accept `low`, `medium`, and `high`. `gpt-oss-120b` accepts `medium` only. Fixed-effort slugs (`gemini-pro-orchestrator` and `gemini-pro-orchestrator-neon`) accept no `--effort` flag.
- If a task or config specifies an effort-suffixed slug such as `gemini-4-neon-high`, the runner passes `--model gemini-4-neon-high` and omits `--effort`. Conflicting or out-of-ladder combinations fail before spawn with `UnsupportedAgySelectionError` and never fall back to Claude Code or Codex.

### Command, shim registration, and secret isolation

Every executor (the daemon, `orchestrator-work --runner agy`, and `orchestrator-worker`) runs the verified `stream-json` stdin shape without `-p`:

```sh
agy --model <model> [--effort <level>] --input-format stream-json --output-format stream-json --print-timeout 0 --disable-slash-commands --add-dir '<addDir>' --settings '<settingsJson>' < '<brief.jsonl>'
```

- **External `--add-dir` ordering.** `agy` sets its primary working root from the lexicographically first workspace directory, as shown in `R2-C1a-before`, `R2-C12-C1b-worktree`, and `R2-C5-C8-C1c-clone`. The runner creates a `0700` per-launch directory that sorts after the worktree or clone: `<runDir>/zz-agy/<launchId>` for `<runDir>/worktrees/<launchId>`, or `<clone>_zz_agy/<launchId>` for remote clones. That directory holds only `.agents/mcp_config.json` (`0600`), leaving `git status --porcelain --ignored --untracked-files=all` clean in the worktree.
- **Private env and brief files.** The launch token is never placed in `mcp_config.json` or inside the worktree or remote clone. `.agents/mcp_config.json` passes `--orch-env-file <stateDir>/shim.env` (`0600`) to `orchestrator-mcp-shim`, with `timeoutSeconds` set to `max(120, ceil(maxWaitMs / 1000) + 60)`, which is `3660` at the 1-hour default. `<stateDir>/brief.jsonl` (`0600`) holds the single newline-terminated JSON user envelope `{"event":"user","message":{"role":"user","content":"..."}}`. Cleanup removes both `<addDir>` and `<stateDir>` on child exit, reap, worktree removal, and startup sweep.
- **Permissions and worker isolation.** `--disable-slash-commands` prevents user slash commands and skills from loading into workers. `--settings` grants `command(git *)`, commands derived from `allowedTools` and `checkCommand`, `mcp(orchestrator/*)`, `read_file(~/.gemini/antigravity-cli/mcp/orchestrator/)`, and trailing-slash directory rules `write_file(<dir>/)` and `read_file(<dir>/)` for the worktree and linked git common directory. Trailing `*` globs in file rules trigger a macOS Seatbelt error on `run_command` and are avoided. `--settings` also sets explicit `permissions.deny` rules blocking `mcp(orchestrator_operator/*)` and `mcp(*_orchestrator_operator/*)` so a worker cannot call an installed operator plugin.
- **Environment allowlist.** `agy` workers inherit only the base and git identity allowlists plus exact Antigravity variables (`AGY_CLI_DISABLE_AUTO_UPDATE`, `AGY_ACCOUNT`, `AGY_ADC_AUTH`, `AGY_LLM_GATEWAY_MODELS`, `ANTIGRAVITY_PROJECT_ID`, `ANTIGRAVITY_CONFIG_REL_DIR`, `ANTIGRAVITY_EXECUTABLE_DATA_DIR`, and `GEMINI_API_KEY`) and `runner.env`. `AGY_*` and `ANTIGRAVITY_*` are blocked from check and prepare commands in `CHECK_DENIED_ENV`.

### Readiness announcement, exit classification, usage, and cost

- After MCP `initialize`, `orchestrator-mcp-shim` posts an idempotent readiness announcement to `POST /v1/launches/:id/ready` authenticated by the launch token. `agy` exits `0` when an MCP server fails to start (`H7-badshim` and `R2-C2-C9-badshim`), so a launch that exits without submitting a report and without announcing shim readiness is classified as `mcpStartupFailed` when no stronger failure reason applies.
- Exit classifications from `stream-json` and diagnostics follow fixed precedence: `unknownFlag` on exit `2` or an unknown option, `unknownModel` on `invalid model selection`, `authFailed` on an OAuth prompt or login timeout, `printTimeout` on exit `3` or `AGY_ERROR` with `reason: "print_timeout"`, `permissionDenied` when `result.denied_actions` is non-empty after an unlisted tool action auto-denies and ends the turn, and `mcpStartupFailed` when an announcing shim never reached `/ready`. An explicit `permissions.deny` match returns a tool error in-turn so the model can call `block` with `needsAccess` (`R2-C3b-explicit-deny`).
- Usage is read once from the final `result.usage` record with `source: "agy"`: `input = input_tokens + cache_read_tokens`, `cachedInput = cache_read_tokens`, and `output = output_tokens`. Probed Gemini routes include `thinking_tokens` inside `output_tokens` where `total_tokens = input_tokens + output_tokens`, so `reasoningOutput` is omitted to prevent double-counting.
- `agy` reports token counts and no USD cost. A model slug without a `budgets.prices` entry is unpriced, not free. Its cost remains unknown and increments `cost.unpricedLaunches`, while priced slugs count toward `budgets.maxRunCostUsd`.

### Pull mode and remote workers

Run local pull workers from a terminal shell in the target repository:

```sh
npx orchestrator-work --runner agy --workers 2 --run-tag agy --capacity 2
```

From a checkout of this repository, run `node /path/to/orchestrator/hosts/codex/bin/work.mjs --runner agy --workers 2 --run-tag agy`. Starting the loop as a background command inside an Antigravity session is `unverified`.

On a remote host where `agy` is installed and signed in under the worker user's `HOME`, `orchestrator-worker` with `ORCH_ACCESS=remote` claims remote `agy` launches when `ORCH_WORKER_RUNNER=agy` and `ORCH_WORKER_COMMAND=agy` are set. It prepares `<clone>_zz_agy/<launchId>` and `<clone>_agy_state/<launchId>` outside the clone, omits `.orchestrator/mcp.json` inside the clone, and posts parsed `agy` usage before completing or releasing the claim.

`GEMINI_API_KEY` authentication under a scratch `HOME`, a container worker image for `agy`, and KEDA worker-pool scaling with `agy` pods were not run and are `unverified`. The Helm chart's `autoscaling.worker.runners` list accepts `agy` for deployments that supply their own signed-in worker hosts.

### Provider profile equivalence

`coding-v1` leaves `agy` unmapped by default, so enabling `coding-v1` alone never translates tasks to or from `agy`. Custom `runner.profileEquivalence` targets and rules can target `agy` workers (`servingProvider: "antigravity"`, with `author` set to `google`, `anthropic`, or `openai`) when `orchestrator-work --runner agy` or `orchestrator-worker` is given an authorized `--execution-profile <file>`:

```json
{
	"protocol": 1,
	"runner": "agy",
	"inventory": [
		{
			"runner": "agy",
			"author": "google",
			"servingProvider": "antigravity",
			"model": "gemini-4-neon",
			"effortControl": {
				"kind": "levels",
				"levels": ["low", "medium", "high", "xhigh"]
			}
		}
	]
}
```

## 5. Tests

Offline unit, host, and subprocess slice suites run in `npm test`:

```sh
npx vitest run test/runner/agy.test.ts test/slice/agy-runner.test.ts test/host/agy-host.test.ts
```

Three opt-in live suites call a real model when `agy` is installed and signed in (`agy models` exits `0`), and skip with a warning (`unverified`, not a pass) when `agy` is missing or signed out:

```sh
ORCH_E2E_AGY=1 npm test -- test/e2e/agy
ORCH_E2E_AGY_WORK=1 npm test -- test/e2e/agy-work
ORCH_E2E_AGY_HOST=1 npm test -- test/e2e/agy-host
```
