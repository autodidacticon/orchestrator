## ADDED Requirements

### Requirement: Worker loop: worker token
The worker loop SHALL read `ORCH_WORKER_TOKEN` (blank counts as unset) and send it as `Authorization: Bearer` on every call that carries no launch token: the claim, `GET /v1/status`, the release and the usage post. A call on an agent route (heartbeat, report, block) SHALL carry the launch token instead. The agent command's environment SHALL NOT hold `ORCH_WORKER_TOKEN` or `ORCH_OPERATOR_TOKEN`.

#### Scenario: Token on the worker's own calls
- **WHEN** the loop runs with `ORCH_WORKER_TOKEN=wtok` against a daemon that sets the same token
- **THEN** its claim, status reads, release and usage post carry `Authorization: Bearer wtok`, its heartbeats and report carry the launch token, and the agent's environment has neither credential variable

### Requirement: Worker loop: claim refused for its credential
A claim answered 401 (no worker token, or a wrong one) SHALL end the loop as a 400 does: a `claim-refused` line, the answer on stderr, and exit 1, since waiting does not change the answer.

#### Scenario: Claim answered 401
- **WHEN** the daemon sets a worker token and the loop runs without it
- **THEN** the first claim is answered 401, the loop prints `claim-refused` and exits 1
