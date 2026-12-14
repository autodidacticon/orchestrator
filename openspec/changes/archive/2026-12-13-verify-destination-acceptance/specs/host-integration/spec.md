## MODIFIED Requirements

### Requirement: Codex plugin MCP server: environment
The plugin SHALL preserve the host baseline and forward the allowlisted variables. Its daemon and spawned Codex workers SHALL inherit `CODEX_HOME` for session authentication. Batch tools SHALL use the calling thread’s host identity and the worker credential for worker-authorized routes. The plugin SHALL omit `OPENAI_API_KEY`.

#### Scenario: Local child identity

- **WHEN** a fresh native child redeems a private bootstrap
- **THEN** the MCP server uses host-supplied MCP request metadata `_meta.threadId`, falls back to its per-chat CODEX_THREAD_ID when metadata is absent, and refuses startup when neither supplies an identity

#### Scenario: No OpenAI key forwarded
- **WHEN** the host tests read `env_vars` in `hosts/codex/.mcp.json`
- **THEN** it is exactly `PATH`, `HOME`, `ORCH_HOME`, `ORCH_WAIT_CAP_MS`, `ORCH_REPO`, `ORCH_URL`, `ORCH_REMOTE`, `ORCH_OPERATOR_TOKEN`, `ORCH_WORKER_TOKEN`, `CODEX_HOME`, `CODEX_THREAD_ID`, `CODEX_API_KEY`, so `OPENAI_API_KEY` is not forwarded
