## MODIFIED Requirements

### Requirement: Codex plugin MCP server: timeouts and variables
`hosts/codex/.mcp.json` SHALL set `startup_timeout_sec: 60` (a first start may fetch through npx), `tool_timeout_sec` above `WAIT_CAP_MS / 1000 + 30` (180), and `env_vars` forwarding exactly `PATH`, `HOME`, `ORCH_HOME`, `ORCH_WAIT_CAP_MS`, `ORCH_REPO`, `ORCH_URL`, `ORCH_REMOTE`, `ORCH_OPERATOR_TOKEN`, `CODEX_HOME`, and `CODEX_API_KEY`, in that order. A host test SHALL pin the `env_vars` list.

#### Scenario: Timeouts pinned
- **WHEN** the host tests read `hosts/codex/.mcp.json`
- **THEN** `startup_timeout_sec` is 60 and `tool_timeout_sec` is above `WAIT_CAP_MS / 1000 + 30`

### Requirement: Codex plugin MCP server: environment
Codex gives a plugin's server only its `env_vars` and its own baseline (`HOME`, `LANG`, `LOGNAME`, `PATH`, `SHELL`, `TERM`, `TMPDIR`, `USER`, and on macOS `__CF_USER_TEXT_ENCODING`). The daemon the server starts inherits the server's environment and passes it to its codex workers. `CODEX_HOME` makes the workers of a spawn-mode daemon started from the plugin use the session's Codex home and its `auth.json`. `OPENAI_API_KEY` SHALL NOT be forwarded, because `codex exec` 0.164 ignores it.

#### Scenario: No OpenAI key forwarded
- **WHEN** the host tests read `env_vars` in `hosts/codex/.mcp.json`
- **THEN** it is exactly `PATH`, `HOME`, `ORCH_HOME`, `ORCH_WAIT_CAP_MS`, `ORCH_REPO`, `ORCH_URL`, `ORCH_REMOTE`, `ORCH_OPERATOR_TOKEN`, `CODEX_HOME`, `CODEX_API_KEY`, so `OPENAI_API_KEY` is not forwarded

## ADDED Requirements

### Requirement: Codex plugin MCP server: remote daemon variables
The forwarded `ORCH_URL` SHALL let the server reach a remote daemon. `ORCH_REMOTE` SHALL mark a loopback `ORCH_URL`, such as a `kubectl port-forward`, as remote (operator-control "Container mode: port-forwarded daemon"). `ORCH_OPERATOR_TOKEN` SHALL be the operator token such a daemon requires. `CODEX_API_KEY` is the key variable `codex exec` reads.

#### Scenario: Port-forwarded cluster daemon
- **WHEN** a Codex session has `ORCH_URL=http://127.0.0.1:18080`, `ORCH_REMOTE=1` and `ORCH_OPERATOR_TOKEN` set
- **THEN** all three reach the plugin's operator server, which sends operator calls to that URL with the token and starts no local daemon
