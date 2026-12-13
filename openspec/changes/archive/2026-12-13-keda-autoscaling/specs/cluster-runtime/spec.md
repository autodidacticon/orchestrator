## ADDED Requirements

### Requirement: Demand metrics endpoint
The daemon SHALL serve `GET /v1/metrics` with status 200 and `content-type: text/plain; version=0.0.4; charset=utf-8` in the Prometheus text exposition format. Each family SHALL be a gauge with `# HELP` and `# TYPE` lines before its samples, and the text SHALL end with a newline. The counts SHALL be read from the run's state. Before a graph is loaded the route SHALL answer with zeros, not an error.

#### Scenario: Valid exposition
- **WHEN** `GET /v1/metrics` is called on a run with no claimable work
- **THEN** the answer is 200 with the Prometheus content type, and every family has its HELP and TYPE lines before its samples

### Requirement: Demand metrics: families and labels
The families SHALL be:

- labelled by `runner` and `access`: `orch_claimable`, `orch_held` and `orch_worker_demand`;
- labelled by `runner`: `orch_preparing`;
- unlabelled: `orch_paused`, `orch_verify_queued`, `orch_verify_offered`, `orch_verify_in_flight` and `orch_verifier_demand`.

`runner` is a runner kind and `access` is a launch's access (`local`, `remote`); there SHALL be no other label. Every combination SHALL be present, zeros included.

#### Scenario: Every series present
- **WHEN** the metrics are read on a run with no work
- **THEN**:
  - each runner-and-access family has a zero sample for each of `claude-code`, `codex` and `opencode` under both `local` and `remote`;
  - `orch_preparing` has one zero sample per runner kind;
  - each unlabelled family has one sample

#### Scenario: Local access
- **WHEN** a launch prepared for local access is claimable and then claimed
- **THEN** it counts under `access="local"`, and the `access="remote"` worker demand stays 0

### Requirement: Demand metrics: no ids or secrets
No task, launch, worker, verifier, job or run id SHALL appear in the metrics, and no launch, job or API token.

#### Scenario: No ids or secrets
- **WHEN** a worker holds a launch and a verifier holds a job, and the metrics are read
- **THEN** the text contains none of the task id, launch id, launch token, worker id, verifier id, job id, job token or API tokens

### Requirement: Demand metrics: no activity
A request to `GET /v1/metrics` SHALL append no event and SHALL NOT count as activity for the idle exit.

#### Scenario: A scrape is not activity
- **WHEN** the metrics are read repeatedly on an idle daemon
- **THEN** no event is appended and the daemon's idle time keeps growing

### Requirement: Demand metrics: worker demand
The worker gauges SHALL be counted per runner kind (and launch access):

- `orch_claimable`: launches in status `claimable`;
- `orch_held`: live launches claimed by a worker that still hold their running or waiting task's lease (never a spawned launch);
- `orch_preparing`: launches being prepared, plus tasks waiting for a prepare retry or issue ownership;
- `orch_worker_demand`: claimable (zero while paused) plus held.

`orch_paused` SHALL be 1 while the run is paused.

#### Scenario: Claim, release and report
- **WHEN** a task's launch is parked and claimed, then released with `keep` and claimed again, then released without `keep` and claimed again, and then submitted
- **THEN**:
  - `orch_claimable` is 1 when the launch is parked;
  - `orch_held` is 1 after each claim, and 0 at each release;
  - `orch_claimable` is 1 again once the daemon parks the next launch;
  - after the submit, the held, claimable and worker-demand gauges are 0

#### Scenario: Paused run
- **WHEN** the run is paused with one claimable launch
- **THEN** `orch_paused` is 1, `orch_claimable` is 1 and `orch_worker_demand` is 0

#### Scenario: Failed report
- **WHEN** a worker holding a launch reports `fail`
- **THEN** `orch_held` drops to 0

### Requirement: Demand metrics: verifier demand
These SHALL count unapplied verify jobs, each in one state only:

- `orch_verify_queued`: status `queued`;
- `orch_verify_offered`: `checking` with an offer, no verifier and no result;
- `orch_verify_in_flight`: `checking` with an offer, a verifier and no result;
- `orch_verifier_demand`: the sum of the three, less queued jobs held for want of a check command (sealed sha differs from base).

#### Scenario: Verify job lifecycle
- **WHEN** a submitted task's job is queued, offered, claimed by a verifier, released by it, claimed again, and the verifier posts its result
- **THEN** `orch_verifier_demand` is:
  - 1 while queued, before any offer;
  - 1 while offered;
  - 1 while claimed;
  - 1 after the release;
  - 0 once the result is posted

#### Scenario: Queue only
- **WHEN** two jobs are queued and none is offered
- **THEN** `orch_verify_queued` and `orch_verifier_demand` are both 2

#### Scenario: Held for want of a check command
- **WHEN** no check command is configured, a job with commits ahead of its base is queued, and a no-op job is queued
- **THEN** `orch_verify_queued` is 2 and `orch_verifier_demand` is 1

#### Scenario: Completed
- **WHEN** the job is published and the task is done
- **THEN** every demand gauge reads 0

### Requirement: Metrics token
`ORCH_METRICS_TOKEN`, when set in the daemon's environment, SHALL be the token of the route class `metrics`. When auth is on, `GET /v1/metrics` SHALL accept the operator token or the metrics token, and SHALL answer 401 to any other bearer, the worker token included. The metrics token SHALL open no other route.

#### Scenario: Tokens
- **WHEN** all three tokens are set
- **THEN**:
  - `GET /v1/metrics` answers 200 with the operator token or the metrics token;
  - it answers 401 with no token, a wrong token or the worker token;
  - `GET /v1/status`, `GET /v1/config`, `POST /v1/pause`, `POST /v1/claims` and `POST /v1/verify/claims` answer 401 to the metrics token

#### Scenario: No metrics token
- **WHEN** only the operator and worker tokens are set
- **THEN** only the operator token reads the metrics

### Requirement: Metrics token: auth and child environments
Auth SHALL be on when any of `ORCH_OPERATOR_TOKEN`, `ORCH_WORKER_TOKEN` or `ORCH_METRICS_TOKEN` is set. With none set, `GET /v1/metrics` SHALL be open, like every route. `ORCH_METRICS_TOKEN` SHALL be removed from every agent's and check command's environment, and SHALL count as a credential in a negotiated launch's environment.

#### Scenario: Metrics token alone
- **WHEN** only `ORCH_METRICS_TOKEN` is set
- **THEN** auth is on and an operator route refuses a request without the operator token

#### Scenario: Stripped from children
- **WHEN** a child environment is built from an environment holding `ORCH_METRICS_TOKEN`
- **THEN** the child environment has no `ORCH_METRICS_TOKEN`

### Requirement: Helm chart: metrics token
The chart SHALL give the daemon `ORCH_METRICS_TOKEN` from `auth.existingSecret`, key `auth.metricsKey`, only when `auth.enabled` is true and `auth.metricsKey` is set. It SHALL NOT give that token to the worker or verifier pods, and SHALL render no Secret.

#### Scenario: Daemon only
- **WHEN** the chart is rendered with `auth.metricsKey=metrics`
- **THEN** the daemon container has `ORCH_METRICS_TOKEN` from the auth Secret key `metrics`, and neither pool's Deployment mentions it

### Requirement: Helm chart: ServiceMonitor
With `metrics.serviceMonitor.enabled`, the chart SHALL render a `monitoring.coreos.com/v1` ServiceMonitor named `<fullname>`. It SHALL select only this release's daemon Service, in the release namespace, and scrape `/v1/metrics` on port `api`. The Bearer token SHALL come from `metrics.serviceMonitor.bearerSecret`, or else from the auth Secret's `auth.metricsKey`. With auth on and neither source, the render SHALL fail and name `auth.metricsKey`.

#### Scenario: ServiceMonitor with the metrics token
- **WHEN** the chart is rendered as release `ci` in namespace `agents`, with `metrics.serviceMonitor.enabled` and `auth.metricsKey=metrics`
- **THEN** the ServiceMonitor `ci-orchestrator`:
  - selects namespace `agents` and the labels of Service `ci-orchestrator`;
  - scrapes `/v1/metrics` on port `api`;
  - sends Bearer credentials from the auth Secret key `metrics`

#### Scenario: No scrape token
- **WHEN** the ServiceMonitor is enabled with auth on, and with neither `auth.metricsKey` nor a bearer Secret
- **THEN** `helm template` exits non-zero naming `auth.metricsKey`

### Requirement: Helm chart: scrape network policy
The chart SHALL admit `metrics.scrapeFrom` peers to the daemon's API port through a separate rule of its ingress NetworkPolicy. The rule for the pools SHALL stay unchanged.

#### Scenario: Scrape peers
- **WHEN** `metrics.scrapeFrom` names the Prometheus pods
- **THEN** the daemon's ingress policy has its pool rule unchanged, plus a rule admitting those peers on the API port only

### Requirement: Helm chart: autoscaling off by default
Autoscaling SHALL be off by default. A pool without autoscaling SHALL keep `replicas` from `worker.replicas` or `verifier.replicas`, and the default renders SHALL be unchanged.

#### Scenario: Disabled by default
- **WHEN** the chart is rendered with the minimal, github or cloud example, or with only the required values
- **THEN** no ScaledObject or ServiceMonitor is rendered, both pool Deployments have `replicas`, and the output is byte-identical to the chart before this change

### Requirement: Helm chart: KEDA ScaledObjects
For each pool with `autoscaling.<pool>.enabled`, the chart SHALL render a `keda.sh/v1alpha1` ScaledObject named after the pool's Deployment, whose `scaleTargetRef` is that Deployment; the Deployment SHALL then have no `replicas` field. From the pool's values it SHALL set `minReplicaCount`, `maxReplicaCount`, `pollingInterval`, `cooldownPeriod`, the HPA scale-down stabilization window, and the optional `fallback`.

#### Scenario: Enabled
- **WHEN** the chart is rendered as release `ci` with both pools autoscaled
- **THEN** the ScaledObjects `ci-orchestrator-worker` and `ci-orchestrator-verifier` target the Deployments of those names, and neither Deployment has `replicas`

#### Scenario: One pool only
- **WHEN** only the worker pool is autoscaled
- **THEN** only `<fullname>-worker` is rendered, and the verifier Deployment keeps `verifier.replicas`

### Requirement: Helm chart: autoscaling trigger
Each ScaledObject SHALL have one `prometheus` trigger with `metricType: AverageValue` and `ignoreNullValues: "false"`. It SHALL set `serverAddress`, `threshold` and `activationThreshold` from the values. It SHALL also set `authenticationRef`, `authModes`, `namespace` and `unsafeSsl` when they are configured.

#### Scenario: Trigger fields
- **WHEN** the worker pool is autoscaled with `threshold=2`, `authenticationRef.name=prom-auth` and `authModes=bearer`
- **THEN** the trigger has `threshold: "2"`, `ignoreNullValues: "false"`, `authModes: bearer` and `authenticationRef` `prom-auth` of kind `TriggerAuthentication`

### Requirement: Helm chart: autoscaling queries
The worker query SHALL be `sum(max by (runner, access) (orch_worker_demand{<selector>,access="remote"}))`, with a `runner=~` matcher added when `autoscaling.worker.runners` is set. The verifier query SHALL be `max(orch_verifier_demand{<selector>})`. The selector SHALL default to `namespace="<release namespace>",service="<fullname>"`, and `autoscaling.prometheus.selector` SHALL replace it.

#### Scenario: Isolated to one installation
- **WHEN** the chart is rendered as release `ci` in namespace `agents` with both pools autoscaled
- **THEN** both queries select `namespace="agents",service="ci-orchestrator"`

#### Scenario: Selector and runner filter
- **WHEN** `autoscaling.prometheus.selector` is `job="orch-ci"` and `autoscaling.worker.runners` is `codex, opencode`
- **THEN** the worker query is `sum(max by (runner, access) (orch_worker_demand{job="orch-ci",access="remote",runner=~"codex|opencode"}))`

### Requirement: Helm chart: replica bound refusals
With a pool autoscaled, the chart SHALL fail to render, naming the value, in each of these cases:

- `minReplicas` is not a whole number, or is negative;
- `maxReplicas` is not a whole number, or is below 1;
- `minReplicas` is greater than `maxReplicas`.

Whole numbers SHALL be accepted both from a values file and from `--set`.

#### Scenario: Inverted bounds
- **WHEN** the worker pool is autoscaled with `minReplicas=5` and `maxReplicas=2`
- **THEN** `helm template` exits non-zero with a message naming `autoscaling.worker` and both bounds

#### Scenario: Bounds from a values file
- **WHEN** `minReplicas` and `maxReplicas` are both 2 in a values file
- **THEN** the ScaledObject has integer bounds 2 and 2

### Requirement: Helm chart: autoscaling setting refusals
With a pool autoscaled, the chart SHALL fail to render, naming the value, when any of these holds:

- `autoscaling.prometheus.serverAddress` is empty;
- `threshold` is not a positive number;
- `activationThreshold` is negative;
- `pollingInterval` is below 1;
- `autoscaling.worker.runners` names an unknown runner kind;
- worker autoscaling is on with a `runner.access` other than `remote`;
- verifier autoscaling is on with a `verifierMode` other than `remote`.

#### Scenario: Local verification
- **WHEN** the verifier pool is autoscaled with `verifierMode=local`
- **THEN** `helm template` exits non-zero naming `autoscaling.verifier.enabled` and `verifierMode`

#### Scenario: No Prometheus
- **WHEN** a pool is autoscaled without `autoscaling.prometheus.serverAddress`
- **THEN** `helm template` exits non-zero naming `autoscaling.prometheus.serverAddress`

### Requirement: Helm chart: autoscaling notes
`NOTES.txt` SHALL name the replica bounds of each autoscaled pool and the selector the queries use. It SHALL warn when autoscaling is on, `networkPolicy.enabled` is true and `metrics.scrapeFrom` is empty.

#### Scenario: Scrape warning
- **WHEN** both pools are autoscaled with the network policy on and no `metrics.scrapeFrom`
- **THEN** the notes warn that Prometheus cannot scrape the daemon; with a scrape peer, or with the policy off, they do not

### Requirement: Autoscaling guide
`docs/autoscaling.md`, linked from `docs/kubernetes.md`, SHALL document:

- the prerequisites;
- each metric and its lifecycle;
- the metrics token;
- the scrape configuration;
- `metrics.scrapeFrom`;
- how queries are isolated;
- installation;
- tuning;
- what an empty query result does;
- the scale-down caveat;
- verification.

It SHALL state that it was checked offline only.

#### Scenario: Guide sections
- **WHEN** the guide is read
- **THEN**:
  - it has sections for prerequisites, the metrics, scrape configuration, install, tuning and verify;
  - it names `ORCH_METRICS_TOKEN`, `metrics.scrapeFrom` and `ignoreNullValues`;
  - it links the KEDA Prometheus scaler reference
