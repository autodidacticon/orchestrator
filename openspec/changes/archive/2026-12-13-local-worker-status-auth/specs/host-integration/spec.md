## ADDED Requirements

### Requirement: Work loop credentials
The work loop `hosts/codex/bin/work.mjs` (`orchestrator-work`) SHALL send `ORCH_WORKER_TOKEN` on the worker routes, and on `GET /v1/status` whenever it is set. It SHALL send `ORCH_OPERATOR_TOKEN` on status only when the worker token is unset, and on every other route. A request SHALL carry no credential when its variable is unset. A claim answered 400 or 401 SHALL stop the loop.

#### Scenario: Stale operator token, worker token valid
- **WHEN** a loop with a valid `ORCH_WORKER_TOKEN` and a stale `ORCH_OPERATOR_TOKEN`, run with `--max-failures 1`, claims a launch whose agent exits 0 without a report
- **THEN** the agent runs once, the loop logs "no report", releases the launch with `keep: false` and stops after one failure, and the outcome is `noReport`, not `started`

#### Scenario: No operator token, normal completion
- **WHEN** a loop with only `ORCH_WORKER_TOKEN` claims a launch whose agent submits
- **THEN** the task is done after one execution, and the loop stops by the status stop rule

#### Scenario: Startup failure without an operator token
- **WHEN** a loop with only `ORCH_WORKER_TOKEN` and `--max-failures 2` claims launches whose agent fails to start
- **THEN** each launch id is started once and released with `keep: true`, and the loop stops after two failures

#### Scenario: Token-free run
- **WHEN** neither token is set and the daemon has none
- **THEN** the loop sends no credential, and a claimed launch runs once and completes

### Requirement: Work loop launch ownership
After an agent exits, the work loop SHALL read its launch's ownership from `GET /v1/status` as `held`, `gone` (a usable 200 that does not list it), or `unknown` (no usable 200 after three reads). A usable body has a `workers` array and a `byStatus` object. An unknown launch SHALL be released, never treated as gone: a release answering 200 is held, a 409 with the daemon's not-held reason is gone, anything else `unconfirmed`. Every outcome but `started` SHALL count toward `--max-failures`.

#### Scenario: Status unreadable, release confirms
- **WHEN** `GET /v1/status` answers 500, or 200 with a body that is not JSON or is `{}`, while claims and releases work, and the agent exits without a report
- **THEN** the loop logs that ownership cannot be confirmed, releases the launch (200), and records `noReport` after one execution

#### Scenario: Status and release unreadable
- **WHEN** `GET /v1/status` answers 200 with a body that is not JSON, the release answers 500 or a 409 without the daemon's not-held reason, the agent exits without a report, and `--max-failures` is 3
- **THEN** the outcomes are `unconfirmed`, `repeated`, `repeated`, the launch has one execution, and the loop stops after three failures

#### Scenario: Unusable status while the agent runs
- **WHEN** `GET /v1/status` answers 200 with a body that is not JSON while the agent runs
- **THEN** the watcher does not end the agent; only the silence limit applies, as when the daemon is unreachable

### Requirement: Work loop never reruns a launch
The work loop SHALL keep the ids of the launches it has run, and SHALL NOT run one again. A claim that hands one back SHALL be released with the `keep` of the loop's last release of that launch (`true` if there was none), with the outcome `repeated`, which counts as a failure.

#### Scenario: A held launch handed back
- **WHEN** a launch's end could not be confirmed, and the next claim returns the same launch id
- **THEN** the agent is not started again: that launch has exactly one execution

### Requirement: Work loop idle without the event stream
When `GET /v1/events` answers 401 or 403, the work loop SHALL log it once and then wait `--poll-ms` between idle claims, without calling the stream again. A status it cannot read while idle SHALL also make it wait `--poll-ms`.

#### Scenario: Idle with only the worker token
- **WHEN** a loop with only `ORCH_WORKER_TOKEN` finds nothing claimable on a daemon with tokens
- **THEN** the event stream's 401 is logged and asked once, claims come one poll interval apart, and the loop stops by `--idle-exit-ms`
