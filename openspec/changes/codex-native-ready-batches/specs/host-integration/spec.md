## ADDED Requirements

### Requirement: Selected Codex session batch execution

The daemon SHALL offer a bounded collection of ready launches to the originally selected, attached Codex chat. Each instruction SHALL contain a fresh native name, effective model and effort, launch ID and private bootstrap reference. Claim and spawn receipts SHALL survive reconnect and SHALL suppress duplicate spawning after an uncertain delivery. The parent SHALL use one fresh-context native spawn per instruction. The chat MAY make a separate batch receive.

#### Scenario: Reconnect after publication

- **WHEN** prerequisite verification publishes a dependent between subscriptions
- **THEN** the owning chat can recover it on the next receive, and another chat cannot obtain it

#### Scenario: Lose part of a batch

- **WHEN** some spawn acknowledgements are lost
- **THEN** each confirmed child retains its launch and each uncertain launch is held until verified or fenced, with a fresh worktree on replacement

### Requirement: Verified Codex child bootstrap

The adapter SHALL verify the child UUID, direct parent, assigned name and first-turn profile before handing over the worktree. Repeat bootstrap SHALL recover only the same live binding. Daemon supervision SHALL renew leases separately from progress, reconcile startup failure and collect verified child-only usage.

#### Scenario: Stale child competes with replacement

- **WHEN** the supervisor fences an unconfirmed spawn or the launch is cancelled
- **THEN** the old reference cannot return a worktree or submit work against the replacement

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
