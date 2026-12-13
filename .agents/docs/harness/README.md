# Cross-Harness Tool Mapping (`Antigravity` / `Codex` / `Claude Code` / `OpenCode`)

All skills in `.agents/skills/` are shared across **Antigravity**, **Codex**, **Claude Code**, and **OpenCode**. When a vendored `pstack` skill names a Cursor tool or path, translate it to your active harness using the mappings below.

## 1. Canonical Paths

- **Rules**: `AGENTS.md` (imported by `CLAUDE.md` via `@AGENTS.md`)
- **Skills**: `.agents/skills/<name>/SKILL.md` (linked from `.claude/skills` and `.cursor/skills`)
- **Guardrail Config**: `.agents/guardrails.json` (and `.agents/guardrails-baseline.json` in `ratchet` mode)
- **Verification Driver**: `.agents/bin/control-app.py`
- **Verification Gate**: `.agents/bin/verify --fast` (turn-end) and `.agents/bin/verify --full` (pre-commit / ship)
- **Durable Proof Artifacts**: `.agents/evidence/` (preserved across `cleanup`)

## 2. Subagent, Worktree & UI Primitives by Harness

- **Antigravity**:
  - *Spawn worker subagent*: `invoke_subagent` (`TypeName: "self"` for writable tasks, `"research"` for read-only codebase exploration, `"browser"` for live web UI flows). Pass `Workspace: "share"` or `"branch"` (or run `agent-rig worktree <name>`) for isolated parallel edits.
  - *Fan-out / multi-stage pipelines*: `run_workflow` Python orchestration script.
  - *Checklist / progress*: `update_steps` and `update_focus`.
  - *Clarifying questions*: `ask_question` (or plain text for yes/no).
- **Codex (CLI & IDE)**:
  - *Spawn worker subagent*: `Task` / subagent tool; use `agent-rig worktree <name>` for isolated parallel git worktrees.
  - *Recurring / hill-climb loops*: `/loop` skill or `blind-eval` stager.
- **Claude Code**:
  - *Spawn worker subagent*: `Agent` (`subagent_type: "Explore"` for read-only, `"general-purpose"` or `poteto-agent` / `comment-sicko` in `.claude/agents/`, `isolation: "worktree"` for isolated checkouts). See `.agents/docs/harness/claude-code.md` for full details.
  - *Checklist / questions*: `TodoWrite` and `AskUserQuestion`.
- **OpenCode**:
  - *Subagents & commands*: `@explore` / `@general` subagents and `/verify`, `/verify-fast`, `/poteto-mode`, `/blind-eval` commands configured in `opencode.json`.
  - *Parallel isolation*: Run `agent-rig worktree <name>` to provision an isolated checkout and port pair.
