## MODIFIED Requirements

### Requirement: Reference manifests
`deploy/base` SHALL be a kustomization rendering a Namespace `orch`; a CloudNativePG `Cluster` `postgres`; a ClusterIP Service `orchestrator` on port 8080; the worker Deployment `orchestrator-worker` (see "Worker Deployment"); the verifier Deployment `orchestrator-verifier` (see "Verifier Deployment"); the PodDisruptionBudget `orchestrator` (see "Daemon disruption budget"); and the NetworkPolicies `orchestrator-ingress` and `orchestrator-worker-egress` (see "Network policies").

#### Scenario: Base renders every resource
- **WHEN** `kubectl kustomize deploy/base` runs
- **THEN** the output holds the Namespace, the ConfigMap, the Postgres Cluster, the worker Deployment at `replicas: 0`, the verifier Deployment at `replicas: 0`, the Recreate Deployment on an `emptyDir` reading the store URL from the Secret mounted as a file and holding no store URL, password or libpq variable in its environment, the Service, the PodDisruptionBudget and the two NetworkPolicies, and no PersistentVolumeClaim

#### Scenario: Kind overlay supplies the origin and a ready task
- **WHEN** `kubectl kustomize deploy/overlays/kind` runs
- **THEN** the output adds `git-origin` and points `REPO_URL` at it, and adds the NetworkPolicies `orchestrator-worker-egress-git-origin` and `orchestrator-ingress-smoke-workers`; its `orchestrator.yaml` is the base file plus `runner.access: remote`, `git.workerOriginUrl: git://git-origin.orch.svc:9418/fixture.git`, `verifier.mode: remote` and `capacity: 3`; the worker Deployment carries `ORCH_WORKER_AGENT=scripted` and `replicas: 0`; the verifier Deployment runs at `replicas: 1`; the overlay's `graph.yaml` is not mounted, and it holds one ready task that the daemon parks as claimable once the smoke script sends it with `PUT /v1/graph`

### Requirement: Deploy notes state who the layout is for

`deploy/README.md` SHALL state, in a section before the image section, that the reference manifests are a single-user preview on kind, which routes read the launch token and which the verify job token, that the verify claim reads no credential, who reaches the API in the reference manifests, and that the Service is not to be exposed. It SHALL name the hardening milestone as the place authentication comes from.

#### Scenario: A reader looks for the API's exposure

- **WHEN** a reader opens `deploy/README.md`
- **THEN** a section before "Daemon image" says the layout is a single-user preview on kind; that the six routes a worker calls read the launch token and the verify job routes under `/v1/verify/` (`heartbeat`, `result` and `release`) read the job token; that `POST /v1/verify/claims` reads no credential, so until the hardening milestone any pod that reaches the API, a worker's agent included, can claim a verify job and post its result; that under `verifier.mode: local` the check command runs as the daemon's user beside the store URL file, and under `remote` in a verifier pod that mounts no Secret; that a NetworkPolicy admits only pods labelled as workers or verifiers to the API, that a label is not a credential, that every user who may port-forward into namespace `orch` reaches the API, and that without a network plugin enforcing NetworkPolicy every pod in the cluster does; that the Service must not be exposed through an Ingress, a NodePort or a LoadBalancer; and that authentication comes with the hardening milestone

## ADDED Requirements

### Requirement: Resources
In `deploy/base`, every container of the Deployments `orchestrator` (the `clone` init container included), `orchestrator-worker` and `orchestrator-verifier` SHALL declare CPU and memory requests and limits. `deploy/README.md` SHALL have a section "Resources" giving each container's values and how an overlay raises them.

#### Scenario: Every container is bounded
- **WHEN** `kubectl kustomize deploy/base` or `kubectl kustomize deploy/overlays/kind` runs
- **THEN** each container and init container of the three Deployments has `resources.requests` and `resources.limits` with both `cpu` and `memory`

### Requirement: Resources: daemon probe timings
The daemon container SHALL have, on the `api` port, a startup probe on `/healthz` (period 5 s, timeout 5 s, 60 failures), a liveness probe on `/healthz` (period 10 s, timeout 5 s, 6 failures) and a readiness probe on `/readyz` (period 5 s, timeout 5 s, 3 failures). Neither the startup nor the liveness probe SHALL read `/readyz`, so a store outage or a missing branch makes the daemon unready and never restarts it.

#### Scenario: Probe timings
- **WHEN** `kubectl kustomize deploy/base` runs
- **THEN** the daemon container's `startupProbe` is `/healthz` with period 5, timeout 5 and failure threshold 60, its `livenessProbe` is `/healthz` with period 10, timeout 5 and threshold 6, and its `readinessProbe` is `/readyz` with period 5, timeout 5 and threshold 3, each on port `api`

#### Scenario: A Postgres outage restarts nothing
- **WHEN** the smoke's Postgres-outage drill freezes Postgres for ten seconds
- **THEN** `/readyz` answers 503, `/healthz` keeps answering, and the daemon pod's uid and restart count are unchanged after the thaw

### Requirement: Daemon disruption budget
`deploy/base` SHALL render a PodDisruptionBudget `orchestrator` selecting `app.kubernetes.io/name: orchestrator` with `minAvailable: 1` and `unhealthyPodEvictionPolicy: AlwaysAllow`, so a voluntary eviction of a ready daemon is refused and an unready daemon can be evicted. The worker and verifier Deployments SHALL have no budget.

#### Scenario: Budget rendered
- **WHEN** `kubectl kustomize deploy/base` runs
- **THEN** the PodDisruptionBudget `orchestrator` has exactly `minAvailable: 1`, `unhealthyPodEvictionPolicy: AlwaysAllow` and the selector `app.kubernetes.io/name: orchestrator`, which the daemon pods carry

#### Scenario: Moving a ready daemon
- **WHEN** an operator must move a ready daemon off a node being drained
- **THEN** `deploy/README.md` "Disruption budget" tells them to delete the daemon pod, which the budget does not govern, and says that the new pod resumes the run from Postgres and origin

### Requirement: Network policies
`deploy/base` SHALL render two NetworkPolicies and no other: `orchestrator-ingress` and `orchestrator-worker-egress`. `orchestrator-ingress` SHALL select the daemon pods with policy type `Ingress` and admit only TCP 8080 from pods labelled `app.kubernetes.io/name` `orchestrator-worker` or `orchestrator-verifier`.

#### Scenario: Daemon ingress
- **WHEN** `kubectl kustomize deploy/base` runs
- **THEN** `orchestrator-ingress` selects `app.kubernetes.io/name: orchestrator`, has policy types `[Ingress]`, and one rule from a pod selector `app.kubernetes.io/name In (orchestrator-worker, orchestrator-verifier)` on TCP 8080

#### Scenario: Policies enforced on kind
- **WHEN** `bash deploy/smoke.sh --fresh` runs on kind, whose kindnet enforces NetworkPolicy
- **THEN** the workers claim over the daemon's API and push to git-origin, the verifier claims and posts results, the probes and the port-forward reach the daemon, and every assertion passes

### Requirement: Network policies: worker egress
`orchestrator-worker-egress` SHALL select the worker pods with policy type `Egress` and allow only: UDP and TCP 53 to the `k8s-app: kube-dns` pods of `kube-system`; TCP 8080 to the daemon pods; and TCP 443 and 22 to public addresses (origin and the model API, which a NetworkPolicy cannot name by host): `0.0.0.0/0` and `::/0` less the private, link-local and shared ranges.

#### Scenario: Worker egress
- **WHEN** `kubectl kustomize deploy/base` runs
- **THEN** `orchestrator-worker-egress` selects `app.kubernetes.io/name: orchestrator-worker`, has policy types `[Egress]`, and exactly three rules: DNS to kube-dns on UDP and TCP 53, the daemon pods on TCP 8080, and on TCP 443 and 22 the `ipBlock`s `0.0.0.0/0` except `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `169.254.0.0/16` and `100.64.0.0/10`, and `::/0` except `fc00::/7` and `fe80::/10`

### Requirement: Network policies: kind overlay
`deploy/overlays/kind` SHALL add, beside the base's unchanged policies, `orchestrator-worker-egress-git-origin` (worker egress to the `app.kubernetes.io/name: git-origin` pods on TCP 9418) and `orchestrator-ingress-smoke-workers` (daemon ingress on TCP 8080 from the pods `deploy/smoke.sh` labels `app.kubernetes.io/name: orchestrator-smoke-worker`).

#### Scenario: Overlay policies
- **WHEN** `kubectl kustomize deploy/overlays/kind` runs
- **THEN** `orchestrator-ingress` and `orchestrator-worker-egress` equal the base's, and the two added policies hold exactly the rule named above

### Requirement: Network policies: deploy notes
`deploy/README.md` SHALL have a section "Network policies" listing each policy's allowances, the worker destinations with their ports and purpose (the cluster DNS, the daemon, origin and the model API), that a NetworkPolicy cannot name a host and which ranges are excepted, and the allowances a deployment adds as policies of its own: a private or non-standard origin, a model API behind a proxy, the project's own commands, another API client, and the verifiers' egress.

#### Scenario: A reader looks for what the policies allow
- **WHEN** a reader opens `deploy/README.md`
- **THEN** "Network policies" names both base policies, the worker destinations with their ports, the excepted ranges, and the five kinds of added allowance with the kind overlay's two as examples

### Requirement: Network policies: operational access
`deploy/README.md` "Network policies" SHALL say which operational access stays open without a policy: the kubelet's probes, `kubectl port-forward`, `kubectl exec` and `kubectl logs`, and the API server's Service proxy, with the condition under which the proxy is refused and the policy that admits it.

#### Scenario: A reader looks for operational access
- **WHEN** a reader opens `deploy/README.md` "Network policies"
- **THEN** it names the four kinds of operational access, and says that the Service proxy passes on a one-node kind cluster and needs an ingress policy for the control plane's addresses elsewhere
