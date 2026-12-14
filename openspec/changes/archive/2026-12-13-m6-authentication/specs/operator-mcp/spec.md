## ADDED Requirements

### Requirement: Credentials
The operator MCP server SHALL send `ORCH_WORKER_TOKEN` from its environment as `Authorization: Bearer` on the worker routes it calls (claim and release), and `ORCH_OPERATOR_TOKEN` on every other route, attachments included. An agent operation SHALL send its launch token instead. With the variable unset it SHALL send no `Authorization` header.

#### Scenario: Tools against a daemon with tokens
- **WHEN** the daemon and the MCP server both have `ORCH_OPERATOR_TOKEN` and `ORCH_WORKER_TOKEN` set and the `status`, `claim` and `release` tools are called
- **THEN** the status read carries the operator token, the claim and the release carry the worker token, and each is answered by its route rather than 401
