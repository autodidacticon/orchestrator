## ADDED Requirements

### Requirement: Antigravity host
`hosts/agy/` SHALL let a Google Antigravity (`agy` CLI or Antigravity 2.0) session operate a run without executing work in the operator session. It SHALL ship `plugin.json` (`name: "orchestrator-agy"`, `version` equal to the package version), `package.json` (`private: true`, pinning `@autodidacticon/orchestrator` at the package version, with `hosts/agy/node_modules/` git-ignored), and `bin/orchestrator.mjs` (a copy of `hosts/codex/bin/orchestrator.mjs`).

#### Scenario: Antigravity plugin manifest and strict validation
- **WHEN** `hosts/agy/` is checked by the host suite (and `agy plugin validate hosts/agy --strict --json` when `agy` is installed)
- **THEN** `plugin.json` and `package.json` match the package version and strict plugin validation reports zero errors and zero warnings

#### Scenario: Launcher resolves without orchestrator on PATH
- **WHEN** `hosts/agy/` is copied outside the repository checkout with an empty `PATH` (save `node`)
- **THEN** `bin/orchestrator.mjs mcp` resolves `plugin` when `hosts/agy/node_modules/@autodidacticon/orchestrator` is installed and `npx` pinned to `package.json`'s dependency version otherwise

### Requirement: Antigravity host: MCP configuration and hooks
`hosts/agy/mcp_config.json` SHALL register `mcpServers.orchestrator_operator` via `node` and `["${PLUGIN_ROOT}/bin/orchestrator.mjs", "mcp"]` with `timeoutSeconds` above `WAIT_CAP_MS / 1000 + 30` (`180`). Root `hosts/agy/hooks.json` SHALL declare `SessionStart` (`timeout: 10`) running `hooks/session-start-agy.mjs` (wrapping a byte copy of `hooks/session-start.mjs` in `injectSteps` JSON and emitting `{}` for worker launches) and SHALL declare no `Stop` or session-end hook.

#### Scenario: MCP timeout and hook declaration
- **WHEN** `hosts/agy/mcp_config.json` and `hosts/agy/hooks.json` are read
- **THEN** `timeoutSeconds` is at least `180` (`> WAIT_CAP_MS / 1000 + 30`), `SessionStart` has `timeout: 10`, and no `Stop` or `SessionEnd` event is declared

#### Scenario: Worker-gated SessionStart JSON wrapper
- **WHEN** `hooks/session-start-agy.mjs` runs while `ORCH_HOME` holds a run needing attention
- **THEN** it prints one JSON object with `injectSteps[0].systemMessage.systemMessage` containing `session-start.mjs`'s line for an operator session, and prints `{}` when `ORCH_LAUNCH_ID` is set or the session `cwd` holds `.orchestrator/brief.md`

### Requirement: Antigravity host: skills
`hosts/agy/skills/` SHALL hold `orchestrator-import`, `orchestrator-run`, `orchestrator-review`, and `orchestrator-work`, each folder matching its frontmatter `name`. `orchestrator-{import,run,review}` SHALL be Codex editions substituting `call_mcp_tool` (`ServerName` and `ToolName`), passing `repo` on every operator call, and pinned by block hashes in a host test; `orchestrator-work` SHALL direct pull work to `orchestrator-work --runner agy` from a shell.

#### Scenario: Antigravity skill editions held in step with Codex
- **WHEN** the Codex edition of `import`, `run`, or `review` changes in a shared block or a rewritten block of `hosts/agy/skills/orchestrator-{import,run,review}/` changes without updating its pinned block hash
- **THEN** `test/host/agy-host.test.ts` fails naming the drifted block, and every operator tool call instruction requires `repo`
