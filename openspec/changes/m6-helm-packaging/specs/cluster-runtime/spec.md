## ADDED Requirements

### Requirement: Helm chart
`deploy/chart/orchestrator` SHALL be a Helm chart that renders the daemon Deployment (one replica, `Recreate`, a clone init container, no volume claim), the worker Deployment, the verifier Deployment, a ClusterIP Service on the API port, and a ConfigMap holding `orchestrator.yaml`. It SHALL render no Namespace and no Secret.

#### Scenario: Example values render
- **WHEN** `helm template` renders the chart with `examples/minimal.yaml` or `examples/github.yaml`
- **THEN** the output is exactly the three Deployments, the Service, the ConfigMap, the CloudNativePG Cluster, the PodDisruptionBudget and the two NetworkPolicies, with no Secret and no Namespace

### Requirement: Helm chart: optional resources
The chart SHALL render a CloudNativePG `Cluster` when `postgres.cnpg.create` is true, the daemon's PodDisruptionBudget when `pdb.enabled` is true, and the daemon ingress and worker egress NetworkPolicies when `networkPolicy.enabled` is true. All three default to true. `networkPolicy.extraWorkerEgress` rules and `networkPolicy.extraIngressFrom` peers SHALL be added after the base rules.

#### Scenario: Optional resources off
- **WHEN** the chart is rendered with `networkPolicy.enabled=false` and `pdb.enabled=false`
- **THEN** no NetworkPolicy and no PodDisruptionBudget is rendered

#### Scenario: Extra allowances
- **WHEN** the chart is rendered with one `networkPolicy.extraWorkerEgress` rule and one `networkPolicy.extraIngressFrom` peer
- **THEN** the worker egress policy has four rules, the last being the extra one, and the ingress rule's second peer is the extra one

### Requirement: Helm chart: example values
`helm lint` and `helm template` SHALL succeed for every values file in `deploy/chart/orchestrator/examples/`: `minimal.yaml` (the origin and the token Secret only) and `github.yaml` (a GitHub origin over SSH with Claude workers).

#### Scenario: Lint passes
- **WHEN** `helm lint deploy/chart/orchestrator -f <example>` runs for each example
- **THEN** it exits 0 and reports `0 chart(s) failed`

### Requirement: Helm chart: images and replicas
The chart SHALL take `image.repository`, `image.tag` (default: the chart's `appVersion`) and `image.pullPolicy`. `daemon.image`, `worker.image` and `verifier.image` override them per Deployment. `worker.replicas` (default 0) and `verifier.replicas` (default 1) SHALL set the pool sizes.

#### Scenario: Pools scaled from values
- **WHEN** the chart is rendered with `worker.replicas=3` and `verifier.replicas=2`
- **THEN** the worker Deployment has 3 replicas and the verifier Deployment 2

### Requirement: Helm chart: one origin URL
`origin.url` SHALL be both the clone init container's `REPO_URL` and `git.originUrl` in `orchestrator.yaml`, so the two cannot differ. `origin.workerUrl` SHALL give `git.workerOriginUrl`, and `integrationBranch` the key of that name.

#### Scenario: One origin URL
- **WHEN** the chart is rendered with `origin.url` and `origin.workerUrl` set
- **THEN** `REPO_URL` and `git.originUrl` both equal `origin.url`, and `git.workerOriginUrl` equals `origin.workerUrl`

### Requirement: Helm chart: Postgres connection
The daemon SHALL read the store URI from a mounted Secret key named by `store.urlFile`. The key is `uri` of the CloudNativePG Secret `<cluster>-app` under `postgres.cnpg.create`, and otherwise `postgres.key` of `postgres.existingSecret`. `postgres.schema` SHALL give `store.schema`, and `postgres.runId` `store.runId`.

#### Scenario: External Postgres
- **WHEN** the chart is rendered with `postgres.cnpg.create=false`, `postgres.existingSecret=pg` and `postgres.key=url`
- **THEN** no Cluster is rendered, and the daemon's `store-url` volume is the Secret `pg` with the one item `url` at path `uri`, mode 0440

### Requirement: Helm chart: git environment
`git.name` and `git.email` SHALL set the daemon's `GIT_AUTHOR_*` and `GIT_COMMITTER_*` variables. `runner.env`, `verifier.env` and `git.env` SHALL reach both `orchestrator.yaml` and the loops: `ORCH_RUNNER_ENV` on the workers, `ORCH_VERIFIER_ENV` on the verifiers, and `ORCH_GIT_ENV` on both.

#### Scenario: Allowlists reach the loops
- **WHEN** the chart is rendered with `git.env`, `runner.env` and `verifier.env` set
- **THEN** `orchestrator.yaml` carries all three, the workers have `ORCH_RUNNER_ENV` and `ORCH_GIT_ENV` but not `ORCH_VERIFIER_ENV`, and the verifiers have `ORCH_VERIFIER_ENV` and `ORCH_GIT_ENV` but not `ORCH_RUNNER_ENV`

### Requirement: Helm chart: git keys
With `git.ssh.enabled`, each identity's key Secret SHALL be mounted with mode 0400 at `git.ssh.mountPath`. The daemon's key goes in the daemon and its clone init container, with `GIT_SSH_COMMAND`. The worker's and verifier's keys go in their pools, with `ORCH_GIT_SSH_KEY_FILE` and `ORCH_GIT_KNOWN_HOSTS_FILE`.

#### Scenario: Keys as the git-ssh component mounts them
- **WHEN** the chart is rendered with `test/fixtures/chart/github-overlay.yaml`
- **THEN** the key mounts and variables equal those of `kubectl kustomize deploy/overlays/github`

### Requirement: Helm chart: remote defaults
The chart SHALL default to `runner.access: remote` and `verifierMode: remote`. Keys under `config` SHALL be merged over the keys the chart derives. The `orchestrator.yaml` that each example renders SHALL pass the daemon's schema, remote-access, remote-verifier and store checks.

#### Scenario: Example config accepted by the daemon
- **WHEN** each example's rendered `orchestrator.yaml` is parsed by the daemon's config schema, with a placeholder URL standing in for the mounted file
- **THEN** none of the remote-access, remote-verifier and store checks reports an error

### Requirement: Helm chart: authentication required
While `auth.enabled` is true (the default), the chart SHALL fail to render unless `auth.existingSecret` is set. The failure message SHALL name `auth.existingSecret` and `auth.enabled=false`. With `auth.enabled=false`, no container SHALL have `ORCH_OPERATOR_TOKEN` or `ORCH_WORKER_TOKEN`.

#### Scenario: No token Secret named
- **WHEN** the chart is rendered with `origin.url` set and no `auth.existingSecret`
- **THEN** `helm template` exits non-zero with a message naming `auth.existingSecret`

### Requirement: Helm chart: tokens by reference
The daemon SHALL read `ORCH_OPERATOR_TOKEN` and `ORCH_WORKER_TOKEN`, and the worker and verifier containers only `ORCH_WORKER_TOKEN`. Each SHALL be read through `valueFrom.secretKeyRef` on `auth.existingSecret`, with the keys `auth.operatorKey` and `auth.workerKey`.

#### Scenario: Tokens by reference
- **WHEN** the chart is rendered with `auth.existingSecret=orchestrator-api-tokens`
- **THEN** the daemon's two tokens reference that Secret's `operator` and `worker` keys, and the pools have `ORCH_WORKER_TOKEN` from `worker` and no `ORCH_OPERATOR_TOKEN`

### Requirement: Helm chart: required values
The chart SHALL fail to render without `origin.url`, and without `postgres.existingSecret` when `postgres.cnpg.create` is false. Each failure message SHALL name the missing value.

#### Scenario: Missing origin
- **WHEN** the chart is rendered with `auth.existingSecret` set and no `origin.url`
- **THEN** `helm template` exits non-zero with a message naming `origin.url`

### Requirement: Helm chart: chart-owned keys
`config` SHALL NOT set `git.originUrl`, `git.workerOriginUrl`, `store.url`, `store.urlFile` or `store.kind`. The chart SHALL fail to render when it does, naming the key and the value to set instead. The origin URLs then stay single, and no store URL is ever in the ConfigMap.

#### Scenario: Origin override refused
- **WHEN** the chart is rendered with `config.git.originUrl` set
- **THEN** `helm template` exits non-zero with a message saying to set `origin.url` instead

#### Scenario: Store URL refused
- **WHEN** the chart is rendered with `config.store.url` set
- **THEN** `helm template` exits non-zero with a message naming `config.store.url`

### Requirement: Helm chart: no secret values
No file under `deploy/chart/orchestrator` SHALL hold a credential. Every container variable named like a credential (`*TOKEN*`, `*API_KEY*`, `*PASSWORD*`, `DATABASE_URL`, `PG*`) that the examples render SHALL come from a `secretKeyRef`. The store URI SHALL reach the daemon only as a mounted file.

#### Scenario: Examples hold no credential
- **WHEN** `values.yaml` and the examples are read, and the examples are rendered
- **THEN** no private key, model key, `password:` or `token:` value appears, and every credential-named variable is a `secretKeyRef`

### Requirement: Helm chart: configuration rolls the daemon
The daemon pod template SHALL carry a `checksum/config` annotation holding the SHA-256 of the rendered `orchestrator.yaml`. A change to that file therefore rolls the daemon, which reads the file only at start.

#### Scenario: Config change changes the checksum
- **WHEN** the chart is rendered with and without `config.capacity=4`
- **THEN** the two daemon pod templates carry different 64-hex-digit `checksum/config` values

### Requirement: Helm chart: release-scoped names
Resource names SHALL be `<fullname>`, `<fullname>-worker`, `<fullname>-verifier`, `<fullname>-config`, `<fullname>-postgres`, `<fullname>-ingress` and `<fullname>-worker-egress`. The fullname is `fullnameOverride` when set. Otherwise it is the release name when that contains `orchestrator`, else `<release>-orchestrator`.

#### Scenario: Another release
- **WHEN** the chart is rendered as release `ci`
- **THEN** the daemon Deployment and its Service are `ci-orchestrator` and the ConfigMap is `ci-orchestrator-config`

### Requirement: Helm chart: release-scoped selectors and URLs
Every selector, including the NetworkPolicies' pod selectors, SHALL carry `app.kubernetes.io/instance: <release>` beside the component's `app.kubernetes.io/name`. `apiBaseUrl` and the loops' `ORCH_API` SHALL be `http://<fullname>.<release namespace>.svc:<port>`.

#### Scenario: Another release and namespace
- **WHEN** the chart is rendered as release `ci` in namespace `agents`
- **THEN** `apiBaseUrl` and both pools' `ORCH_API` are `http://ci-orchestrator.agents.svc:8080`, and the Service selects `app.kubernetes.io/name: orchestrator` with `app.kubernetes.io/instance: ci`

### Requirement: Helm chart matches the reference manifests
Rendered as release `orchestrator` in namespace `orch` with `test/fixtures/chart/github-overlay.yaml`, the chart SHALL equal `kubectl kustomize deploy/overlays/github` in the three pod templates, the replicas and strategy, the parsed `orchestrator.yaml`, the PodDisruptionBudget, the NetworkPolicies, the Service and the Cluster. The comparison ignores the release label, pod annotations and the ConfigMap's hash suffix.

#### Scenario: Parity with the github overlay
- **WHEN** `test/host/chart.test.ts` renders both, with `helm` and `kubectl` on `PATH`
- **THEN** each compared object is equal after that normalisation

### Requirement: Kubernetes runbook: install
`docs/kubernetes.md` SHALL document building and pushing the daemon and Claude worker images. It SHALL document creating the Secrets (API tokens, git keys, the model key, an external Postgres URI) without committing any value, installing with `helm upgrade --install`, and moving from the kustomize layout.

#### Scenario: Install sections
- **WHEN** `docs/kubernetes.md` is read
- **THEN** it has the sections "Build and push the images", "Create the Secrets" and "Install"

### Requirement: Kubernetes runbook: operate
`docs/kubernetes.md` SHALL document scaling both pools with `helm upgrade --set`, and state that the next upgrade undoes a `kubectl scale`. It SHALL document operating the run through `kubectl port-forward` with `ORCH_URL`, `ORCH_REMOTE=1` and `ORCH_OPERATOR_TOKEN`, for `orchestrator-ctl` and for the operator MCP server, and the smoke script with its `--origin` mode.

#### Scenario: Operate sections
- **WHEN** `docs/kubernetes.md` is read
- **THEN** it has the sections "Scale the worker and verifier pools", "Operate the run" (naming `orchestrator-ctl`, the operator MCP server, `ORCH_REMOTE` and `ORCH_OPERATOR_TOKEN`) and "Check a deployment with the smoke script"
