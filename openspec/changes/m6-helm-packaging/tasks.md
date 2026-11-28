## 1. Chart

- [x] 1.1 `deploy/chart/orchestrator`: Chart.yaml, values.yaml, helpers, and templates for the daemon, worker and verifier Deployments, the Service, the ConfigMap, the CloudNativePG Cluster, the PodDisruptionBudget and the NetworkPolicies
- [x] 1.2 Values for images, replicas, the token Secret, origin, Postgres (CloudNativePG or an existing Secret), the git identity, keys and allowlists, probes, resources, the policies and extra config
- [x] 1.3 Refuse to render without `origin.url`, or with `auth.enabled` and no `auth.existingSecret`; render no Secret; add the config checksum on the daemon pod
- [x] 1.4 `examples/minimal.yaml` and `examples/github.yaml`; `helm lint` and `helm template` pass with both; a server-side dry run on kind with both

## 2. Tests

- [x] 2.1 `test/host/chart.test.ts`: lint, kinds rendered, refusals, token references, no credential values, release names and URLs, checksum, external Postgres, git environment, scaling and extra policies, the daemon's own config checks
- [x] 2.2 Parity with `kubectl kustomize deploy/overlays/github` through `test/fixtures/chart/github-overlay.yaml`

## 3. Operator clients through a port-forward

- [x] 3.1 `ORCH_REMOTE` in `remoteDaemonUrl` (src/runs/lifecycle.ts), and `ORCH_REMOTE` in `CLIENT_VARS`
- [x] 3.2 `hosts/codex/.mcp.json` forwards `ORCH_REMOTE` and `ORCH_OPERATOR_TOKEN`; host test and `hosts/codex/README.md`
- [x] 3.3 `test/runs/remote.test.ts` and `test/runs/child-env.test.ts`

## 4. Runbook and checks

- [x] 4.1 `docs/kubernetes.md`; pointers in `deploy/README.md` and `README.md`
- [x] 4.2 `openspec validate m6-helm-packaging --strict`
- [x] 4.3 `npm ci --ignore-scripts && npm run build && npm run typecheck && npm test`
