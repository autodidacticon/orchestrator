# Deploying the orchestrator on a public cloud cluster

This page covers the cloud-specific part of a deployment made with the Helm chart in `deploy/chart/orchestrator`: the opt-in TLS Ingress for the operator API, the provider-neutral example `examples/cloud.yaml`, how to validate a cloud values file offline, the inputs only the operator can supply, and the live checks that are still open. `docs/kubernetes.md` is the runbook for everything else (images, Secrets, install, scaling, operating, upgrades). The specification is `openspec/changes/m7-cloud-chart` until it is archived into `openspec/specs/cluster-runtime/spec.md`.

**Status.** This page and the chart were checked offline only: `helm lint`, `helm template` and the chart tests. No cluster was provisioned, no image pushed, no manifest applied, and no provider called. It makes no live-cloud acceptance claim for M3, M5 or M6; those stay open on issue #41 until the checklist below has been run on a real cluster. KEDA and metrics are separate work (issue #37).

## What the cloud values add

`examples/cloud.yaml` starts from the M6 chart defaults (API authentication on, `runner.access: remote`, `verifierMode: remote`, the PodDisruptionBudget and both NetworkPolicies) and adds:

| Value | In the example | Why |
|---|---|---|
| `image.repository`, `image.tag` | `registry.example.com/set-owner/orchestrator`, `0.7.0` | an explicit registry and tag; never rely on `appVersion` or a floating tag |
| `worker.image.repository` | `registry.example.com/set-owner/orchestrator-worker-claude` | the Claude worker image, same tag |
| `imagePullSecrets` | `[{ name: registry-pull }]` | a private registry; set on every pod |
| `postgres.cnpg.storage.storageClass` | `set-storage-class` | the CloudNativePG Cluster's volume class; `instances: 2`, `10Gi` |
| `postgres.existingSecret` (commented) | `orchestrator-postgres` | the managed-Postgres alternative; `test/deploy/cloud/managed-postgres.yaml` turns it on |
| `ingress.*` | class `set-ingress-class`, host `orchestrator.set-domain.example.com`, TLS Secret `orchestrator-tls` | the operator API from outside the cluster |
| `networkPolicy.extraIngressFrom` | the controller's namespace and pod labels (`set-ingress-namespace`, `set-ingress-controller`) | the daemon's ingress policy admits only the pools otherwise |
| `git.ssh.enabled` | `true` | one deploy key per identity, as in M6 |
| `worker.extraEnv` | `ANTHROPIC_API_KEY` from `anthropic-api-key` | the model key, workers only |

Every value starting with `set-`, and every `example.com` host, is a placeholder. The example holds no credential and the chart renders no Secret: every credential is a Secret you create and the values only name. The credential split is M6's: only the daemon reads the operator token, the workers and verifiers read the worker token, only the workers read the model key, and each of the daemon, worker and verifier pods mounts only its own git key Secret.

### The Ingress

`ingress.enabled` (default `false`) renders a `networking.k8s.io/v1` Ingress named `<fullname>`:

```yaml
ingress:
  enabled: true
  className: set-ingress-class          # ingressClassName; empty: the cluster's default IngressClass
  annotations: {}                       # controller-specific, e.g. cert-manager.io/cluster-issuer: set-issuer
  hosts:
    - host: orchestrator.set-domain.example.com
      paths:                            # empty: one path /, pathType Prefix
        - { path: /, pathType: Prefix }
  tls:
    - secretName: orchestrator-tls      # an existing kubernetes.io/tls Secret; the chart never renders it
      hosts: [orchestrator.set-domain.example.com]
```

Every path routes to the Service `<fullname>` on its port `api`. The Service stays ClusterIP, and `apiBaseUrl` and the pools' `ORCH_API` stay the in-cluster Service URL (`http://<fullname>.<namespace>.svc:8080`): the pools never go through the Ingress.

The Ingress is treated as public, so the render fails closed. `helm template` and `helm upgrade` exit non-zero with a message naming the value when the Ingress is enabled and:

- `auth.enabled` is false (and, as in M6, when `auth.existingSecret` is empty);
- `ingress.hosts` is empty, or an entry has no `host`;
- `ingress.tls` is empty, an entry has no `secretName` or no `hosts`, or a rule host is in no TLS entry.

There is no setting that exposes the API without TLS or without the tokens. The Ingress exposes every route, including the worker routes; they need the worker token. To expose less, list only the paths you want under `hosts[].paths`.

## Validate offline

None of these commands contacts a cluster. Run them from a clone of this repository with your values file (`my-cloud.yaml`, written from `examples/cloud.yaml`):

```sh
CHART=deploy/chart/orchestrator
helm lint "$CHART" -f "$CHART/examples/cloud.yaml"
helm lint "$CHART" -f "$CHART/examples/cloud.yaml" -f test/deploy/cloud/managed-postgres.yaml
helm template orchestrator "$CHART" -n orch -f "$CHART/examples/cloud.yaml" > /tmp/cloud.yaml
helm template orchestrator "$CHART" -n orch -f "$CHART/examples/cloud.yaml" -f test/deploy/cloud/managed-postgres.yaml > /tmp/cloud-managed.yaml

# Your own values, the same way; review the rendered manifests before any install.
helm lint "$CHART" -f my-cloud.yaml
helm template orchestrator "$CHART" -n orch -f my-cloud.yaml > /tmp/my-cloud.yaml
grep -n '^kind:' /tmp/my-cloud.yaml          # no Secret, no Namespace; one Ingress

# The chart tests: lint, render, Ingress fields and refusals, both Postgres modes, credential isolation.
npx vitest run test/deploy/cloud test/host/chart.test.ts
```

The tests need `helm` on `PATH` and skip their helm suites without it, so check that they ran rather than skipped. The release notes come from `helm install --dry-run=client` with an empty kubeconfig, so a test of them cannot reach a cluster either. A server-side dry run (`kubectl apply --dry-run=server -f /tmp/my-cloud.yaml`) needs the target cluster and is part of the live checklist, not of offline validation.

## Operator-supplied inputs

The chart cannot choose these. Each is a placeholder in `examples/cloud.yaml` or a Secret it names:

| Input | Values | Notes |
|---|---|---|
| Registry, repository and tag | `image.repository`, `image.tag`, `worker.image.repository` | build and push as in `docs/kubernetes.md` "Build and push the images" |
| Pull Secret | `imagePullSecrets` | a `kubernetes.io/dockerconfigjson` Secret, e.g. `kubectl create secret docker-registry registry-pull ...` |
| Storage class | `postgres.cnpg.storage.storageClass`, `size`, `instances` | the provider's block-storage class; with CloudNativePG installed first |
| Or a managed Postgres | `postgres.cnpg.create: false`, `postgres.existingSecret`, `postgres.key` | a Secret holding the connection URI; the role needs the privileges `deploy/README.md` "The daemon" lists; network reach from the daemon pod |
| Ingress class and controller | `ingress.className`, `ingress.annotations` | an installed ingress controller |
| Controller peer | `networkPolicy.extraIngressFrom` | the controller's namespace and pod labels, or an `ipBlock` for a load balancer that connects from outside the cluster's pods |
| Host and TLS | `ingress.hosts`, `ingress.tls` | a DNS name pointing at the controller, and a `kubernetes.io/tls` Secret (by hand or cert-manager) |
| API tokens | `auth.existingSecret` | `orchestrator-api-tokens` with `operator` and `worker`, as in `docs/kubernetes.md` "Create the Secrets" |
| Git keys | `git.ssh.secrets.*` | `orchestrator-git-{daemon,worker,verifier}`, one per identity |
| Model key | `worker.extraEnv` | `anthropic-api-key`, workers only |
| Origin | `origin.url`, `integrationBranch` | the repository; branch protection as in `deploy/README.md` "A GitHub origin" |
| Network egress | `networkPolicy.publicPorts`, `extraWorkerEgress` | if origin or the model API sits behind a proxy or a private address |

## Reach the API through the Ingress

With the Ingress up, an operator machine needs no port-forward. The URL is not loopback, so no `ORCH_REMOTE` is needed:

```sh
export ORCH_URL=https://orchestrator.set-domain.example.com
export ORCH_OPERATOR_TOKEN="$(kubectl -n orch get secret orchestrator-api-tokens -o jsonpath='{.data.operator}' | base64 -d)"
orchestrator-ctl status
```

The operator MCP server takes the same two variables (`docs/kubernetes.md` "Operate the run"). Without the token, or with the wrong token, the daemon answers 401. Keep the operator token on operator machines only. The port-forward path in `docs/kubernetes.md` still works and needs no Ingress.

## Live verification checklist

These are not done. Each needs a real cloud cluster and is the remaining work of issue #41. Record the cluster, the chart and image versions, and the output of each step as the evidence of that issue.

- [ ] Choose the provider, region and cluster; install CloudNativePG (or provision the managed Postgres), an ingress controller and a NetworkPolicy-enforcing network plugin.
- [ ] Push the images to the registry and create every Secret named above; `helm lint` and `helm template` with the final values, then `kubectl apply --dry-run=server` against the cluster.
- [ ] `helm upgrade --install` with the final values; the Cluster (or the managed database) is reachable and the daemon becomes Ready.
- [ ] Ingress: `curl https://<host>/healthz` answers over a valid certificate; an operator route without the token answers 401 and with it 200; plain HTTP does not reach the daemon unprotected.
- [ ] NetworkPolicy: the controller reaches the daemon through `extraIngressFrom`; a pod outside the release and not in that peer cannot.
- [ ] M6: API authentication in force through the Ingress; each pool authenticates with the worker token only; every task has a launch branch on origin, and every integration commit carries its `Orchestrator-Task` and `Orchestrator-Launch` trailers (`deploy/smoke.sh --origin`); probes, disruption budget, drain and the worker egress policy behave on the cloud cluster.
- [ ] M3: the worker Deployment scaled to two or more pods claims, works and submits remote launches; the run finishes with every task on origin's integration branch and one accepted report per task in the worker logs.
- [ ] M5: every check runs in a verifier pod and never under the daemon; a passing task is published and a breaking one is blocked after its attempts with `checkFailed`.
- [ ] Restart and outage: the daemon pod deleted mid-run resumes from Postgres; a worker pod deleted mid-task releases its launch with its work kept.
- [ ] Scale the workers to 0 when the run is finished; uninstall, or keep the database, as in `docs/kubernetes.md` "Upgrades and configuration changes".
