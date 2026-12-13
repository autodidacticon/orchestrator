## MODIFIED Requirements

### Requirement: Codex plugin MCP server: timeouts and variables
`hosts/codex/.mcp.json` SHALL set `startup_timeout_sec: 60` (a first start may fetch through npx), `tool_timeout_sec` above `WAIT_CAP_MS / 1000 + 30` (180), and `env_vars` forwarding exactly `PATH`, `HOME`, `ORCH_HOME`, `ORCH_WAIT_CAP_MS`, `ORCH_REPO`, `ORCH_URL`, `ORCH_REMOTE`, `ORCH_OPERATOR_TOKEN`, `ORCH_WORKER_TOKEN`, `CODEX_HOME`, `CODEX_THREAD_ID`, and `CODEX_API_KEY`, in that order. The configuration template SHALL forward the same variables. A host test SHALL pin the `env_vars` list.

#### Scenario: Timeouts pinned
- **WHEN** the host tests read `hosts/codex/.mcp.json`
- **THEN** `startup_timeout_sec` is 60 and `tool_timeout_sec` is above `WAIT_CAP_MS / 1000 + 30`

### Requirement: Codex plugin MCP server: environment
The plugin SHALL preserve the host baseline and forward the allowlisted variables. Its daemon and spawned Codex workers SHALL inherit `CODEX_HOME` for session authentication. Batch tools SHALL use the calling thread’s host identity and the worker credential for worker-authorized routes. The plugin SHALL omit `OPENAI_API_KEY`.

#### Scenario: Local child identity

- **WHEN** a fresh native child redeems a private bootstrap
- **THEN** the MCP server uses host-supplied MCP request metadata `_meta.threadId`, falls back to its per-chat CODEX_THREAD_ID when metadata is absent, and refuses startup when neither supplies an identity

#### Scenario: No OpenAI key forwarded
- **WHEN** the host tests read `env_vars` in `hosts/codex/.mcp.json`
- **THEN** it is exactly `PATH`, `HOME`, `ORCH_HOME`, `ORCH_WAIT_CAP_MS`, `ORCH_REPO`, `ORCH_URL`, `ORCH_REMOTE`, `ORCH_OPERATOR_TOKEN`, `ORCH_WORKER_TOKEN`, `CODEX_HOME`, `CODEX_THREAD_ID`, `CODEX_API_KEY`, so `OPENAI_API_KEY` is not forwarded

## ADDED Requirements

### Requirement: Codex plugin MCP server: remote daemon variables
The forwarded `ORCH_URL` SHALL let the server reach a remote daemon. `ORCH_REMOTE` SHALL mark a loopback `ORCH_URL`, such as a `kubectl port-forward`, as remote (operator-control "Container mode: port-forwarded daemon"). `ORCH_OPERATOR_TOKEN` SHALL be the operator token such a daemon requires. `CODEX_API_KEY` is the key variable `codex exec` reads.

#### Scenario: Port-forwarded cluster daemon
- **WHEN** a Codex session has `ORCH_URL=http://127.0.0.1:18080`, `ORCH_REMOTE=1` and `ORCH_OPERATOR_TOKEN` set
- **THEN** all three reach the plugin's operator server, which sends operator calls to that URL with the token and starts no local daemon
