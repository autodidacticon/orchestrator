## Why

M6 added API authentication (GH-34), git identity and child-environment allowlists (GH-36), probes, resources, a disruption budget and network policies (GH-39), and a GitHub origin (GH-38). Each was delivered as a kustomize base, a component or an overlay, together with prose on how to patch tokens in. A deployment had to assemble these pieces by hand. On 2026-11-18 the owner decided that a Helm chart replaces the kustomize overlays as the install path, and that M7's cloud values build on that same chart.

Operators also had no working path to a cluster daemon from the operator MCP server. A `kubectl port-forward` gives a loopback `ORCH_URL`. The MCP server takes a loopback `ORCH_URL` to mean its own local daemon, so it ignored the URL and used, or started, a daemon for the current repository. The Codex plugin also did not forward `ORCH_OPERATOR_TOKEN` to its server.

## What Changes

- New Helm chart `deploy/chart/orchestrator`:
  - It renders the daemon, worker and verifier Deployments, the Service, the `orchestrator.yaml` ConfigMap, an optional CloudNativePG Cluster, the PodDisruptionBudget and the two NetworkPolicies.
  - Values set the images (one shared image, overridable per pool), the replica counts, the token Secret reference, the origin URL (both `REPO_URL` and `git.originUrl`), and Postgres (a CloudNativePG Cluster or an existing URI Secret, plus schema and run id). They also set the git identity, the git keys and the allowlists, the probes and resources, and extra `orchestrator.yaml` keys.
  - API authentication is on by default, and the render fails until `auth.existingSecret` names the token Secret. The chart renders no Secret.
  - The daemon pod carries a checksum of `orchestrator.yaml`, so a configuration change rolls it.
  - Every selector carries the release label, and `apiBaseUrl` and `ORCH_API` name the release's Service in the release's namespace.
- `deploy/chart/orchestrator/examples/{minimal,github}.yaml`: the documented values. `helm lint` and `helm template` pass with each, and neither holds a credential.
- `docs/kubernetes.md`: the runbook. It covers building and pushing images, creating Secrets, installing, scaling both pools, operating through a port-forward with the operator token (`orchestrator-ctl` and the operator MCP server), upgrades, and the smoke script.
- `ORCH_REMOTE=1` (or `true`) makes a client treat `ORCH_URL` as a remote daemon even on a loopback host. The operator MCP server then uses that URL, and neither it nor `orchestrator-ctl` spawns a local daemon. `ORCH_REMOTE` joins the client variables removed from every child environment.
- `hosts/codex/.mcp.json` forwards `ORCH_REMOTE` and `ORCH_OPERATOR_TOKEN` to the operator server.
- The kustomize layouts stay as the kind fixtures of `deploy/smoke.sh` (see "Deviation" below).

## Capabilities

### New Capabilities
None.

### Modified Capabilities
- `cluster-runtime`: ADDED "Helm chart" and these related requirements:
  - "Helm chart: optional resources", ": example values", ": images and replicas", ": one origin URL", ": Postgres connection", ": git environment", ": git keys", ": remote defaults";
  - "Helm chart: authentication required", ": tokens by reference", ": required values", ": chart-owned keys", ": no secret values";
  - "Helm chart: configuration rolls the daemon", ": release-scoped names", ": release-scoped selectors and URLs";
  - "Helm chart matches the reference manifests";
  - "Kubernetes runbook: install" and "Kubernetes runbook: operate".
- `operator-control`: ADDED "Container mode: port-forwarded daemon" and "Container mode: remote flag withheld from children".
- `host-integration`: MODIFIED "Codex plugin MCP server: timeouts and variables" and "Codex plugin MCP server: environment" (the `env_vars` list gains `ORCH_REMOTE` and `ORCH_OPERATOR_TOKEN`); ADDED "Codex plugin MCP server: remote daemon variables".

## Deviation

The owner's decision says the chart replaces the kustomize overlays. This change makes the chart the install path but does not delete `deploy/base`, `deploy/components/git-ssh` or `deploy/overlays/*`, because `deploy/smoke.sh`, four host test files and about a dozen `cluster-runtime` scenarios use them. A parity test ties the two together: the chart, with values equivalent to `deploy/overlays/github`, renders the same pod templates, `orchestrator.yaml`, PodDisruptionBudget, NetworkPolicies, Service and Postgres Cluster as `kubectl kustomize deploy/overlays/github`. Moving the smoke onto the chart, and removing the layouts, is follow-up work.

## Impact

- Files: `deploy/chart/orchestrator/**`, `docs/kubernetes.md`, `deploy/README.md`, `README.md`, `hosts/codex/.mcp.json`, `hosts/codex/README.md`, `src/runs/lifecycle.ts`, `src/runs/childEnv.ts`.
- Tests: new `test/host/chart.test.ts` (lint, render, refusals, auth references, no credential, naming, checksum, external Postgres, git environment, scaling, the daemon's own config checks, and kustomize parity; skipped without `helm`), with `test/fixtures/chart/github-overlay.yaml`. Also `test/slice/auth.test.ts` (the operator MCP client through a loopback URL with `ORCH_REMOTE=1` and the operator token, against a slice daemon with both tokens), `test/runs/remote.test.ts` (`ORCH_REMOTE`), `test/runs/child-env.test.ts` and `test/host/codex-host.test.ts`.
- No chart install was run on a cluster. Both examples pass a server-side dry run (`kubectl apply --dry-run=server`) on the kind cluster with CloudNativePG installed. A release named `orchestrator` in a namespace that holds the kustomize Deployments is refused there, because the selectors differ and are immutable. `docs/kubernetes.md` "Moving from the kustomize layout" says what to do.
- Helm is a new tool for operators, not for `npm test`: the chart tests are skipped when `helm` is not on `PATH`.
