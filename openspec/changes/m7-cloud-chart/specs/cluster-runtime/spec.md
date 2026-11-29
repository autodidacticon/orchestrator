## ADDED Requirements

### Requirement: Helm chart: TLS Ingress
The chart SHALL render a `networking.k8s.io/v1` Ingress named `<fullname>` only when `ingress.enabled` is true, which is not the default. It SHALL set `ingressClassName` from `ingress.className` when given and `metadata.annotations` from `ingress.annotations`. Every path SHALL route to the chart's Service `<fullname>` on its port named `api`.

#### Scenario: Defaults render no Ingress
- **WHEN** the chart is rendered with `examples/minimal.yaml` or `examples/github.yaml`
- **THEN** no Ingress is rendered

#### Scenario: Ingress class, annotations and backend
- **WHEN** the chart is rendered as release `ci` with `ingress.enabled`, `ingress.className=nginx` and one annotation
- **THEN** the Ingress `ci-orchestrator` has `ingressClassName: nginx` and the annotation, and every path's backend is Service `ci-orchestrator` port name `api`

### Requirement: Helm chart: Ingress hosts and TLS
The Ingress SHALL have one rule per `ingress.hosts` entry, with that entry's `paths` (default one path `/`), each with its `pathType` (default `Prefix`). Its `tls` SHALL be the `ingress.tls` entries, each naming an existing TLS Secret by `secretName` with its hosts. The chart SHALL NOT render that Secret.

#### Scenario: Hosts, paths and TLS
- **WHEN** the Ingress is enabled with a host `orch.example.com` with paths `/v1` (`Prefix`) and `/healthz` (`Exact`), and a TLS entry `orch-tls` for that host
- **THEN** the Ingress has one rule for `orch.example.com` whose two paths keep their path types, `tls` names `orch-tls` for `orch.example.com`, and no Secret is rendered

#### Scenario: Default path
- **WHEN** an Ingress host is given without paths
- **THEN** its rule has the one path `/` with `pathType: Prefix`

### Requirement: Helm chart: Ingress refusals
With `ingress.enabled` true, the chart SHALL fail to render when `auth.enabled` is false, when `ingress.hosts` is empty or an entry has no `host`, when `ingress.tls` is empty, when a TLS entry has no `secretName` or no `hosts`, or when a rule host is in no TLS entry. Each failure message SHALL name the value to set. No setting exposes the Ingress without TLS or without API authentication.

#### Scenario: Authentication off
- **WHEN** the chart is rendered with the Ingress enabled and `auth.enabled=false`
- **THEN** `helm template` exits non-zero with a message naming `ingress.enabled` and `auth.enabled`

#### Scenario: TLS missing or incomplete
- **WHEN** the chart is rendered with the Ingress enabled and no `ingress.tls`, or a TLS entry without `secretName`, or a host absent from every TLS entry
- **THEN** `helm template` exits non-zero with a message naming `ingress.tls` and, for the uncovered host, that host

#### Scenario: No host
- **WHEN** the chart is rendered with the Ingress enabled and no `ingress.hosts`
- **THEN** `helm template` exits non-zero with a message naming `ingress.hosts`

### Requirement: Helm chart: Ingress keeps in-cluster URLs
Enabling the Ingress SHALL NOT change the Service type (ClusterIP), `apiBaseUrl`, the loops' `ORCH_API`, or the NetworkPolicies' base rules. The controller's traffic reaches the daemon only through a peer the operator adds in `networkPolicy.extraIngressFrom`. When the Ingress is enabled, `networkPolicy.enabled` is true and `networkPolicy.extraIngressFrom` is empty, the release notes SHALL warn that the daemon's ingress policy drops the controller's traffic.

#### Scenario: URLs unchanged
- **WHEN** the chart is rendered with `examples/cloud.yaml`
- **THEN** the Service is ClusterIP, `apiBaseUrl` and both pools' `ORCH_API` are `http://orchestrator.<namespace>.svc:8080`, and the ingress NetworkPolicy's first peer is still the release's worker and verifier pods, followed by the example's controller peer

### Requirement: Helm chart: cloud example values
`deploy/chart/orchestrator/examples/cloud.yaml` SHALL be a provider-neutral cloud values file whose deployment-specific values are marked placeholders (`set-*`, `example.com`). It SHALL set an explicit registry repository and image tag, `imagePullSecrets` by name, `postgres.cnpg.storage.storageClass`, the TLS Ingress with an existing TLS Secret, and the controller's peer in `networkPolicy.extraIngressFrom`. It SHALL show the managed-Postgres Secret alternative.

#### Scenario: Cloud render with CloudNativePG
- **WHEN** `helm lint` and `helm template` run with `examples/cloud.yaml`
- **THEN** both pass, the render holds the M6 resources plus the Ingress, the Cluster has the example's storage class, every Deployment names the example's pull Secret and image registry and tag, and no Secret is rendered

#### Scenario: Cloud render with a managed Postgres Secret
- **WHEN** `helm template` renders `examples/cloud.yaml` with `test/deploy/cloud/managed-postgres.yaml`
- **THEN** no Cluster is rendered and the daemon mounts the named Secret's key as the store URL file

### Requirement: Helm chart: cloud credential isolation
The cloud example SHALL hold no credential value, and its renders SHALL hold no Secret. They SHALL keep the M6 credential split: the daemon alone reads the operator token, the workers alone read the model key, and the daemon, worker and verifier pods each mount only their own git key Secret. Every credential-named variable SHALL be a `secretKeyRef`.

#### Scenario: Credentials stay isolated
- **WHEN** the cloud render's containers are read
- **THEN** only the daemon has `ORCH_OPERATOR_TOKEN`, only the workers have the model key, each pool mounts only its own git key Secret, and every credential-named variable is a `secretKeyRef`

### Requirement: Cloud deployment guide
`docs/cloud-deployment.md` SHALL document the offline render and validation commands, the inputs an operator supplies, reaching the API through the Ingress with `ORCH_URL` and `ORCH_OPERATOR_TOKEN`, and the live M3/M5/M6 verification checklist that stays open until a real cluster runs it. It SHALL say that it claims no live-cloud acceptance and that KEDA and metrics are separate work. `docs/kubernetes.md` SHALL link to it.

#### Scenario: Guide sections
- **WHEN** `docs/cloud-deployment.md` is read
- **THEN** it has the sections "Validate offline", "Operator-supplied inputs", "Reach the API through the Ingress" and "Live verification checklist", and `docs/kubernetes.md` links to `cloud-deployment.md`
