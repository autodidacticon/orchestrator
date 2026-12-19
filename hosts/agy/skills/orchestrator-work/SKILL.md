---
name: orchestrator-work
description: Guide pull-mode Google Antigravity (`agy`) worker execution from a shell with `orchestrator-work --runner agy`, from an Antigravity session. Use when a run is in `pull` or `mixed` mode and holds `agy` launches.
---

# Work parked `agy` launches from a shell (Antigravity host)

Use the operator MCP tools (`call_mcp_tool` (`ServerName`: `orchestrator_operator` or `<plugin>_orchestrator_operator`, `ToolName`: `"<tool>"`)). Pass `repo`, set to the absolute
path of this session's working directory, on every operator tool call.

## Why Antigravity uses the shell work loop

Antigravity sessions do not run `this-session` native workers:
- `run_workflow` `agent()` accepts only tier aliases (`inherit`, `flash_lite`, `flash`, `pro`), with no exact model slug, no `effort`, no external worktree `cwd`, and no `call_tool` route to the session's MCP servers.
- Plugin MCP servers receive no `conversationId` or per-chat session identity in their environment or MCP handshake.

Never call `attach_session` with `nativeWorkers` or attempt to work a claimed launch inside this chat or through `run_workflow`. Instead, either run headless workers through the daemon (`mode: "spawn"`, `destination: "headless"`) or ask the user to start `orchestrator-work --runner agy` from a terminal shell.

## 1. Check the run state

Call `status` with `repo`. Verify:
- `mode` is `pull` or `mixed` (if the user wants unattended local execution without a separate shell, offer `configure` / `start` with `mode: "spawn"` instead).
- Resolve any `needsConfig` (`checkCommand`) or `profiles` with `held: true` first using the `orchestrator-run` skill so parked launches become claimable (`status.claimableByKind.agy`).

## 2. Provide the exact shell command

Give the user the command to run in a separate terminal in the repository (where `agy` is signed in):

```sh
npx orchestrator-work --runner agy --workers <n> --run-tag <tag> --capacity <config.capacity>
```

(From a checkout of `@autodidacticon/orchestrator`, `node hosts/codex/bin/work.mjs --runner agy --workers <n> --run-tag <tag> --capacity <config.capacity>`.)

When `runner.profileEquivalence.mode` is `pull-equivalent` and the user supplies an authorized `agy` execution profile JSON file (`protocol: 1`, `runner: "agy"`, `servingProvider: "antigravity"`), append `--execution-profile <file>`.

Do not start `orchestrator-work` as a background command from inside this session.

## 3. Monitor while the loop runs

Once the user starts the shell loop, follow the `orchestrator-run` skill's Monitor section:
- Active workers appear in `status.workers` as `<tag>-1..<n>` with `shimReady` once each worker's MCP shim initializes.
- Relay `openQuestions` verbatim and send replies with `answer`; review milestones with `orchestrator-review`.
- The shell loop stops automatically when `workByKind.agy.verdict` is `finished`, `stalled`, or `human` (waiting on a question or milestone review). Tell the user to re-run the shell command after a question is answered or a rejected milestone is unblocked.
