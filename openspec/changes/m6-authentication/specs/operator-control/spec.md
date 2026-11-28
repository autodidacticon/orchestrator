## ADDED Requirements

### Requirement: API authentication
The daemon SHALL read `ORCH_OPERATOR_TOKEN` and `ORCH_WORKER_TOKEN` from its environment (blank is unset). With neither set every route SHALL answer with no credential. With either set, operator routes SHALL require the operator token and worker routes the worker token as `Authorization: Bearer`; anything else SHALL answer 401 `{ error: "unauthorized" }` before the body is read or the handler runs.

#### Scenario: Operator routes
- **WHEN** both tokens are set and an operator route (`GET /v1/config`, `GET /v1/events`, `POST /v1/pause`, `GET /v1/proposals`, `GET /v1/outbox`, `POST /v1/tasks/:id/nudge`, `PUT /v1/runner`, `POST /v1/attachments/ended`, `POST /v1/shutdown`) is called with no header, an empty token, a wrong token, the worker token, the operator token with one character added or removed
- **THEN** each answers 401 `{ error: "unauthorized" }` and nothing changes (the run is not paused), while the operator token is answered by the route

#### Scenario: Worker routes
- **WHEN** both tokens are set and `POST /v1/claims`, `POST /v1/launches/:id/release`, `POST /v1/launches/:id/usage` or a route under `/v1/verify/` is called with no header, a wrong token, the operator token, or the worker token with a character added
- **THEN** each answers 401, while with the worker token a claim is granted, a release answered by its handler, and a verify claim with nothing offered answers 404

#### Scenario: Agent routes, probes and status
- **WHEN** both tokens are set
- **THEN** an agent route answers its launch token and refuses the operator token, the worker token and no header with 401; `/healthz` and `/readyz` answer 200 with no header; `GET /v1/status` answers 401 with no header or a wrong token and 200 with either token, and carries no launch token

#### Scenario: Laptop mode
- **WHEN** neither `ORCH_OPERATOR_TOKEN` nor `ORCH_WORKER_TOKEN` is set
- **THEN** status, configuration, a worker claim and a verify claim are answered with no `Authorization` header, as before this change

#### Scenario: One token set alone
- **WHEN** only `ORCH_OPERATOR_TOKEN` is set, and again when only `ORCH_WORKER_TOKEN` is set
- **THEN** the routes of the class without a token answer 401 to every request, its own class's token and no header included

### Requirement: API authentication: route classes
Worker routes SHALL be `POST /v1/claims`, `POST /v1/launches/:id/release`, `POST /v1/launches/:id/usage` and every route under `/v1/verify/`. Agent routes (`POST /v1/launches/:id/{heartbeat,report,block,log,renew}`, `GET /v1/launches/:id/inbox`) SHALL keep the per-launch bearer and read no class token. `/healthz` and `/readyz` SHALL stay open. `GET /v1/status` SHALL take either token. Every other route, and a route registered without a class, SHALL be an operator route.

#### Scenario: A route registered without a class
- **WHEN** a route is added with `addRoute` and no class, and both tokens are set
- **THEN** it answers only the operator token

### Requirement: API authentication: constant-time comparison
Every secret the API compares SHALL be compared in constant time: the operator and worker tokens, the launch token of an agent route, the verify job token, and a verify claim's `claimKey`. Both values SHALL be reduced to SHA-256 digests and compared with `crypto.timingSafeEqual`, so neither the length nor the content of the expected value shows in the time taken; an empty or missing value SHALL never match. A route that accepts two classes SHALL compare the presented token with both.

#### Scenario: Comparison helper
- **WHEN** `secretEquals` compares `abc` with `abc`, `abd`, `abcd`, and an empty or missing value on either side
- **THEN** only `abc` with `abc` matches

### Requirement: API authentication: clients
`orchestrator-ctl`, the operator MCP server, the daemon lifecycle helpers (`health`, configuration reads and writes, the runner mode, shutdown) and the session hooks of the three hosts SHALL send `Authorization: Bearer` with `ORCH_WORKER_TOKEN` on a worker route and with `ORCH_OPERATOR_TOKEN` on every other route, read from their own environment; with the variable unset they SHALL send no header. A call that carries a launch token (an agent route) SHALL send that token instead.

#### Scenario: Which token a client sends
- **WHEN** `clientAuthHeaders` is asked for `/v1/claims`, `/v1/launches/L1/release`, `/v1/launches/L1/usage` and `/v1/verify/claims` with both variables set, and for `/v1/status`, `/v1/config`, `/v1/launches/L1/renew` and `/v1/shutdown`
- **THEN** the first four get the worker token and the others the operator token; with the variable of the route's class unset no header is sent

#### Scenario: A daemon that refuses the client's token
- **WHEN** a live daemon with tokens answers the lifecycle probe 401 because the client has no token or a wrong one
- **THEN** `daemonState` reports it alive, not healthy and `unauthorized`, and `startDaemon` and `reviveDaemon` throw `DaemonUnauthorizedError` naming `ORCH_OPERATOR_TOKEN` rather than start a second daemon

### Requirement: API authentication: deploy notes
`deploy/README.md` SHALL describe the two tokens, which routes each covers, laptop mode, and how to supply each token from a Kubernetes Secret through the environment (`valueFrom.secretKeyRef`): `ORCH_OPERATOR_TOKEN` and `ORCH_WORKER_TOKEN` on the daemon, `ORCH_WORKER_TOKEN` on the worker and verifier pods, and `ORCH_OPERATOR_TOKEN` on an operator's client. It SHALL say that the reference manifests set no token, so their API stays open until a deployment adds them.

#### Scenario: A reader looks for how to turn authentication on
- **WHEN** a reader opens "API authentication" in `deploy/README.md`
- **THEN** it names both variables, the route classes, the Secret and the `secretKeyRef` patch for each Deployment, and that the agent of a worker pod never receives the worker token
