# Evidence: m7-cloud-chart (#239)

Launch 167c1f1d (branch `task/GH-239/l2`, base `835ee5c`). The chart implementation is the saved checkpoint `a1be317` from `task/GH-239/l1`. It was cherry-picked cleanly onto the new base as `d3657aa`. `git diff a1be317 HEAD` over `deploy/chart`, `docs/cloud-deployment.md`, `docs/kubernetes.md`, `openspec/changes/m7-cloud-chart`, `test/deploy/cloud` and `test/host/chart.test.ts` is empty, apart from this evidence file. The operator's isolated composition check on `a1be317` therefore applies unchanged to this tree. Integrated work on the base (provider-profile-equivalence and others) is kept as it was.

No cluster was contacted. No resource was provisioned, no image pushed, no manifest applied, and no paid provider called. Live-cloud acceptance of M3/M5/M6 is **not** claimed; it stays with #41.

## 1. Opt-in TLS Ingress, fail closed

- `templates/ingress.yaml` and the `ingress` block in `values.yaml` (off by default) provide `className`, `annotations`, `hosts[].host`/`paths` and `tls[]` naming existing Secrets. The backend is Service `<fullname>`, port `api`.
- `helm template orchestrator deploy/chart/orchestrator -f deploy/chart/orchestrator/examples/minimal.yaml --show-only templates/ingress.yaml` gives `Error: could not find template templates/ingress.yaml in chart`, because the defaults render no Ingress.
- `helm template orchestrator deploy/chart/orchestrator -f deploy/chart/orchestrator/examples/cloud.yaml --show-only templates/ingress.yaml` renders a `networking.k8s.io/v1` Ingress `orchestrator` with `ingressClassName: set-ingress-class`. Its TLS entry `orchestrator-tls` covers host `orchestrator.set-domain.example.com`, and path `/` Prefix routes to backend service `orchestrator` port `api`.
- `helm template orchestrator deploy/chart/orchestrator -f deploy/chart/orchestrator/examples/cloud.yaml --set auth.enabled=false` exits 1: `ingress.enabled: the Ingress exposes the API outside the cluster, so auth.enabled must be true ...`.
- `helm template orchestrator deploy/chart/orchestrator -f deploy/chart/orchestrator/examples/cloud.yaml --set ingress.tls=null` exits 1: `ingress.tls: the Ingress serves the API only over TLS; add an entry naming an existing TLS Secret ...`.
- Tests `Helm chart: TLS Ingress` in `test/deploy/cloud/cloud-chart.test.ts` cover the rest: the defaults, the fields and Service reference, no className, fullnameOverride, every refusal (auth off, no host, empty host, no TLS, incomplete TLS entry, uncovered host), and unchanged in-cluster URLs and Service type.

## 2. Provider-neutral cloud values

- `deploy/chart/orchestrator/examples/cloud.yaml` uses marked `set-*` placeholders. It sets the explicit image `registry.example.com/set-owner/orchestrator:0.7.0`, `imagePullSecrets: registry-pull` on every pod, a CloudNativePG Cluster on `storageClass: set-storage-class` (the managed-Postgres alternative is documented alongside), the TLS Ingress, and the ingress-controller peer in `networkPolicy.extraIngressFrom`.
- CloudNativePG: the full `helm template orchestrator deploy/chart/orchestrator -f deploy/chart/orchestrator/examples/cloud.yaml` render includes `Cluster/orchestrator-postgres` on `storageClass: set-storage-class`. The daemon mounts `orchestrator-postgres-app`, key `uri`.
- Managed Postgres: `helm template orchestrator deploy/chart/orchestrator -f deploy/chart/orchestrator/examples/cloud.yaml -f test/deploy/cloud/managed-postgres.yaml --show-only templates/postgres.yaml` gives `Error: could not find template templates/postgres.yaml in chart`, so no Cluster is rendered. The same layers with `--show-only templates/deployment.yaml` show the daemon mounting the existing Secret `orchestrator-postgres`, key `uri`.
- Credential isolation, checked by test: no Secret or Namespace is rendered and no credential value appears. The operator token goes only to the daemon, the model key only to the workers, and each pool gets its own git key Secret (`orchestrator-git-daemon`, `-worker`, `-verifier`), as in M6.

## 3. Deterministic offline chart tests

- `helm lint deploy/chart/orchestrator -f deploy/chart/orchestrator/examples/cloud.yaml` gives `1 chart(s) linted, 0 chart(s) failed` (INFO only: icon recommended).
- `npx vitest run test/deploy/cloud/cloud-chart.test.ts test/host/chart.test.ts`: 2 files, **31 passed** (16 + 15), 0 skipped (helm present). The suites cover default and minimal rendering, the cloud render, Ingress fields and Service references, the TLS and auth refusals, both Postgres modes, credential isolation, release and fullname behaviour, the daemon's schema and startup checks on the cloud config, and NOTES.txt. `test/host/chart.test.ts` keeps the exact nine-resource check on `minimal.yaml` and `github.yaml` and adds `cloud.yaml` to the example list.
- No live cluster was used.

## 4. Documentation

- `docs/cloud-deployment.md` sections: "What the cloud values add" / "The Ingress", "Validate offline" (lint, template and test commands), "Operator-supplied inputs", "Reach the API through the Ingress", "Live verification checklist" (M3/M5/M6, open).
- `docs/kubernetes.md` links it at line 7, in the Ingress resource row, in the `ingress.*` values row, and in the operator access section.
- KEDA and metrics are not touched (#37). Nothing was provisioned, pushed, applied or called.

## 5. OpenSpec change and composition

- `openspec validate m7-cloud-chart --strict` (run in this worktree): `Change 'm7-cloud-chart' is valid`.
- The delta is ADDED-only: seven requirements under `cluster-runtime`.
- The operator ran the composition check on `a1be317` in an isolated temporary copy, `/private/tmp/m7-chart-validation-bzyc_nc7/checkout`, with results in `results.json` there. That check is not my run; I did not repeat it, because the real archive is outside this launch's permissions. All steps passed:
  - `openspec validate m7-cloud-chart --strict`
  - helm lint with `examples/cloud.yaml`
  - helm template for CNPG and for the managed-Postgres override
  - archive of the five pending M6 changes (authentication, environment-hygiene, github-origin, helm-packaging, kubernetes-operations), then `m7-cloud-chart`, only in that copy
  - `openspec validate --specs --strict`: 21 passed, 0 failed
- Drift check: does that result still hold on the new base?
  - `git diff --stat b86c6a0 835ee5c -- openspec/specs openspec/changes/m6-authentication openspec/changes/m6-helm-packaging openspec/changes/m6-kubernetes-operations openspec/changes/m6-environment-hygiene openspec/changes/m6-github-origin` is empty. `b86c6a0` is the base of `a1be317`, and `835ee5c` is this launch's base.
  - `git diff --stat b86c6a0 835ee5c -- openspec/changes` shows only two kinds of change. `fetch-refusal-texts` is new; its only delta is `specs/integration-pipeline/spec.md`, which does not touch `cluster-runtime`. `provider-profile-equivalence` changed only evidence, tasks.md and execution-scopes.json, with no spec delta.
  - With the m7 change files unchanged too, the operator's composition result holds for this tree.
- After the evidence file was added, `openspec validate m7-cloud-chart --strict` was run again: `Change 'm7-cloud-chart' is valid`.
- No real change was archived, and the parent milestone was not accepted or closed.

## 6. Configured verifier, once, no retries

- `npm ci --ignore-scripts && npm run build && npm run typecheck && npm test` on the tree of `d3657aa` exited 0: **Test Files 190 passed | 10 skipped (200); Tests 2422 passed | 27 skipped (2449)**, duration 242 s. The run was not retried. The only later commit adds this evidence file and changes no code.
- Not performed: any live-cloud validation (install, Ingress reachability over TLS, the M3/M5/M6 live claims). These are listed as open in `docs/cloud-deployment.md` "Live verification checklist" and stay with #41.
