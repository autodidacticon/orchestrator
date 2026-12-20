## Context

Round-2 probes (`R2-N4-plugin-cli`, `R2-H1-host-plugin`, `R2-H2-worker-isolation`, `R2-H3-antigravity2-workflow`) established four empirical constraints for Google Antigravity (`agy` 1.5.13 and Antigravity 2.0):
1. `agy plugin validate <dir> --strict --json` validates root `plugin.json`, `mcp_config.json`, root `hooks.json`, and `skills/`, and rejects any skill whose folder name differs from its frontmatter `name` (`skills/orchestrator-{import,run,review,work}/SKILL.md`).
2. `${PLUGIN_ROOT}` expands inside `mcp_config.json` `args`, plugin MCP servers start with `cwd` equal to the plugin directory (requiring `repo` on every operator tool call) and `timeoutSeconds` in seconds (`180` > `WAIT_CAP_MS` 90 s), and Antigravity lazy-loads MCP tools via `call_mcp_tool` (`ServerName` `orchestrator_operator` or `<plugin>_orchestrator_operator`).
3. Root `hooks.json` runs `SessionStart` (`timeout: 10`) expecting JSON (`{"injectSteps":[{"systemMessage":{"systemMessage":"..."}}]}` or `{}`), while `Stop` fires on every normal turn completion (`terminationReason: "NO_TOOL_CALL"`) and must never release session attachments.
4. Track 1b (`this-session` workers) is unsupported because `run_workflow` `agent()` accepts only tier aliases without exact model slug, effort, `cwd`, or `call_tool`, and plugin MCP servers receive no `conversationId`.

## Goals / Non-Goals

**Goals:**
- Deliver `hosts/agy/` passing `agy plugin validate hosts/agy --strict --json` with zero errors and zero warnings.
- Keep `bin/orchestrator.mjs` and `hooks/session-start.mjs` byte-identical with peer hosts while gating `SessionStart` in `hooks/session-start-agy.mjs` so headless `agy` workers never receive operator startup notices.
- Keep `orchestrator-import`, `orchestrator-run`, and `orchestrator-review` mechanically pinned against `hosts/codex/skills/` by substitution and block-hash tests, and ship `orchestrator-work` for Track-2 shell `orchestrator-work --runner agy` pools.

**Non-Goals:**
- Track 1b (`this-session` native workers), Antigravity IDE verification (unrun -> `unverified`), or colliding with `.agents/plugins/marketplace.json` (owned by Codex).

## Decisions

1. **Folder names equal skill frontmatter names**: Place skills at `hosts/agy/skills/orchestrator-{import,run,review,work}/SKILL.md` so `agy plugin validate --strict` passes without warnings.
2. **No `Stop` or session-end hook**: Declare only `SessionStart` in `hosts/agy/hooks.json`; session attachment ends when the MCP server's stdio closes, matching OpenCode.
3. **Worker-gated `SessionStart` JSON wrapper**: `hooks/session-start-agy.mjs` checks `ORCH_LAUNCH_ID` and `<cwd>/.orchestrator/brief.md` (from stdin hook payload `cwd` and `process.cwd()`) before running `hooks/session-start.mjs` and wrapping non-empty output in `injectSteps`.
