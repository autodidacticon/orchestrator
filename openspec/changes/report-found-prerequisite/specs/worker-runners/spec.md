## MODIFIED Requirements

### Requirement: Codex runner command composition
The Codex runner SHALL spawn `DEFAULT_CODEX_COMMAND`, or `runner.codex.command` when it is set:

`codex exec --json {ephemeral} {ignoreUserConfig} -C {worktree} -m {model} -c model_reasoning_effort='"{effort}"' -s {sandbox} {codexOverrides} -o {worktree}/.orchestrator/last-message.txt - < {brief}`

The template SHALL use only flags verified against the Codex CLI. It SHALL NOT contain `--full-auto` or `--dangerously-bypass-approvals-and-sandbox`, and it SHALL have no `{allowedTools}` slot.

#### Scenario: Default composition
- **WHEN** a codex launch with model `gpt-6-astra` and effort `xhigh` is spawned under the default `runner.codex` and `maxWaitMs`
- **THEN** the command contains `codex exec --json`, `--ephemeral`, `--ignore-user-config`, `-C <worktree>`, `-m gpt-6-astra`, `model_reasoning_effort='"xhigh"'`, `-s workspace-write`, the approval keys for all six tools, `required=true`, `startup_timeout_sec=30`, and `tool_timeout_sec=3660`, and ends with ` - < <brief>`
- **AND** the command contains no token

#### Scenario: Keys change the command
- **WHEN** `runner.codex` sets `toolTimeoutSec: 120`, `ephemeral: false`, `networkAccess: true`, and `sandbox: danger-full-access`
- **THEN** the command has `tool_timeout_sec=120`, no `--ephemeral`, `sandbox_workspace_write.network_access=true`, and `-s danger-full-access`

#### Scenario: Operator approval string
- **WHEN** `runner.codex.mcpApproval` is set
- **THEN** it replaces the default approval overrides verbatim
