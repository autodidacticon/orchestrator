## Why

M7 (#41) puts the orchestrator on a public cloud cluster. Milestone 14's decisions replace the parent issue's older wording: reuse the M6 Helm chart (`deploy/chart/orchestrator`, change `m6-helm-packaging`), and expose the operator API through a TLS Ingress rather than only `kubectl port-forward`. The chart has no Ingress, no cloud-shaped example, and no documented offline check of a cloud values file. This change (#239) adds those pieces in a provider-neutral form. Choosing a real cloud target and completing the M3/M5/M6 live-cloud claims stays with #41.

## What Changes

- `deploy/chart/orchestrator`: an opt-in `networking.k8s.io/v1` Ingress named `<fullname>`, off by default. It takes `ingress.className`, `ingress.annotations`, `ingress.hosts[].host` and `paths` (default `/`, `Prefix`), and `ingress.tls[]` entries that name an existing TLS Secret. Every path routes to the chart's Service `<fullname>` on its `api` port. The chart never renders the TLS Secret.
- The render fails closed when the Ingress is enabled and: `auth.enabled` is false, no host is given, a host is empty, no TLS entry is given, a TLS entry has no `secretName` or no hosts, or a rule host is not covered by a TLS entry. Each message names the value to set.
- The Service stays ClusterIP, and `apiBaseUrl` and the loops' `ORCH_API` stay the in-cluster Service URL with the Ingress on. Defaults render exactly the M6 resources, so the kind smoke fixtures and the kustomize parity test are unchanged.
- `NOTES.txt` warns when the Ingress is on while `networkPolicy.enabled` is true and `networkPolicy.extraIngressFrom` is empty, because the daemon's ingress policy then drops the controller's traffic.
- `deploy/chart/orchestrator/examples/cloud.yaml`: a provider-neutral cloud values file with marked `set-*` placeholders. It sets an explicit registry and image tag, `imagePullSecrets`, a storage class for the CloudNativePG Cluster (with the managed-Postgres Secret alternative alongside it), the TLS Ingress, and the ingress controller's peer in `networkPolicy.extraIngressFrom`. It renders no Secret and holds no credential value. Worker and verifier credentials stay as in M6: the model key goes only to the workers, the operator token only to the daemon, and each pool gets its own git key.
- `test/deploy/cloud/`: deterministic offline chart tests (helm lint/template only, never a cluster), with a managed-Postgres values layer.
- `docs/cloud-deployment.md`, linked from `docs/kubernetes.md`: offline render and validation commands, the inputs the operator supplies, and the live M3/M5/M6 verification checklist that is still open.

## Capabilities

### New Capabilities
None.

### Modified Capabilities
- `cluster-runtime`: ADDED "Helm chart: TLS Ingress", "Helm chart: Ingress hosts and TLS", "Helm chart: Ingress refusals", "Helm chart: Ingress keeps in-cluster URLs", "Helm chart: cloud example values", "Helm chart: cloud credential isolation" and "Cloud deployment guide".

## Impact

- Files: `deploy/chart/orchestrator/**`, `docs/cloud-deployment.md`, `docs/kubernetes.md`, `test/deploy/cloud/**`, `test/host/chart.test.ts` (the example list gains `cloud.yaml`; the exact nine-resource check stays on `minimal.yaml` and `github.yaml`).
- No source change. No cluster was provisioned, no image pushed, no manifest applied, and no provider was called. Live-cloud acceptance of M3/M5/M6 is not claimed; it stays with #41.
- The delta is ADDED-only, so it does not depend on the pending M6 changes being archived first. Its composition with `m6-helm-packaging`, `m6-authentication` and `m6-kubernetes-operations` was checked in a temporary copy (see `evidence.md`).
- KEDA and metrics stay with #37.
