## ADDED Requirements

### Requirement: Container mode: port-forwarded daemon
When `ORCH_REMOTE` is `1` or `true` (case and surrounding space ignored) and `ORCH_URL` is set, a client SHALL treat `ORCH_URL` as a remote daemon URL, even on `localhost`, `*.localhost`, `127.0.0.0/8` or `::1` (a `kubectl port-forward`). Start, revival and the operator MCP server then behave as for any remote daemon URL. Any other value leaves the loopback rule unchanged.

#### Scenario: Loopback URL marked remote
- **WHEN** `ORCH_URL` is `http://127.0.0.1:18080/` and `ORCH_REMOTE` is `1`, `true`, `TRUE` or ` 1 `
- **THEN** the remote daemon URL is `http://127.0.0.1:18080`, and with `ORCH_REMOTE` empty, `0`, `false` or `yes` there is none

#### Scenario: Operator server through a port-forward
- **WHEN** a daemon with both API tokens answers on `http://127.0.0.1:<port>`, and the operator MCP client has that `ORCH_URL`, `ORCH_REMOTE=1`, `ORCH_OPERATOR_TOKEN` and an empty `ORCH_HOME`, and calls `GET /v1/status`
- **THEN** the call answers 200 with no attachment, `ORCH_HOME` stays empty, and without `ORCH_REMOTE` the same client looks for a daemon of its own repository instead

#### Scenario: Unreachable port-forward spawns nothing
- **WHEN** `ORCH_URL` is `http://127.0.0.1:9`, nothing answers there, `ORCH_REMOTE` is `1`, and revival or `start` is called for a run whose daemon crashed
- **THEN** both fail naming `127.0.0.1:9 (ORCH_URL)` as unreachable, and no `daemon.pid` is written and no daemon is alive

### Requirement: Container mode: remote flag withheld from children
`ORCH_REMOTE` SHALL be removed from every child environment, as `ORCH_URL`, `ORCH_REPO` and `ORCH_DATA_DIR` are.

#### Scenario: Removed from children
- **WHEN** an isolation environment is built for a child
- **THEN** its `ORCH_REMOTE` is empty
