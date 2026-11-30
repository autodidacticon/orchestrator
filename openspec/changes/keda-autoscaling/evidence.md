# Evidence: keda-autoscaling (GH-37)

Branch `task/GH-37/l1`, base `c6988a2`.

## What was exercised, and how

**Live over HTTP, on a real daemon in the test suite** (`test/slice/metrics.test.ts`, 11 tests). The test runs an Orchestrator and an ApiServer on a loopback port, with a bare git origin for the remote-access run. Every gauge is read with `fetch` through `GET /v1/metrics`, using the metrics token where auth is on.

- **Format.** The output is Prometheus text 0.0.4: the content type, HELP and TYPE lines before every family's samples, and valid sample lines. Every `runner`×`access` series is present, plus `orch_preparing` per runner. The labels are limited to `runner` and `access`.
- **Auth matrix.**
  - The operator and metrics tokens get 200.
  - No token, a wrong token, the worker token and near-miss tokens get 401.
  - The metrics token gets 401 on status, config, pause, claims and verify claims.
  - With no metrics token configured, only the operator token scrapes.
  - The metrics token alone turns auth on.
  - With auth off (laptop mode) the route is open.
- **No events or activity.** A scrape appends no event, and the idle time keeps growing.
- **Credentials.** `ORCH_METRICS_TOKEN` is stripped by `isolationEnv` and `withoutStore`.
- **Lifecycle, remote access:**
  - claimable 1;
  - paused: worker demand 0, claimable stays 1;
  - resumed;
  - claimed: held 1;
  - released with keep, then without keep: held 0, then claimable 1 after the daemon parks the next launch, and claimed again;
  - submitted: held, claimable and demand 0, queued 1, verifier demand 1;
  - offered: offered 1, demand 1;
  - verifier claim: in flight 1, demand 1;
  - verifier release: offered 1, demand 1;
  - reclaimed;
  - result posted: in flight 0, demand 0.

  No ids or tokens appear in the text at any step.
- **Completed.** After publish, with the task done, every gauge reads 0.
- **Failed report.** It ends the hold.
- **Queue only.** One queued job gives demand 1, and two give demand 2. With no check command, a held job gives queued 1 and demand 0; adding a no-op job gives queued 2 and demand 1.
- **Local access.** A local launch counts under `access="local"` only, and the remote demand stays 0.
- **Spawn mode.** A spawned live launch is neither claimable nor held.
- **Real remote offer path** (`test/slice/remote-verifier.test.ts`, "GH-37: verifier demand stays positive ..."). This runs under `verifier.mode: remote` with `RemoteVerifierBackend`, and the daemon syncs origin and makes the offer itself. Sampled at every tick from submit to the offer, verifier demand was 1 every time: the job stays `queued` while origin is fetched, then turns `checking` with an offer in one write. Demand was 1 again after the verifier claim, 0 once the result was posted, and all zeros after publish.

**Offline chart checks** (`test/deploy/autoscaling-chart.test.ts`, 12 tests; `helm template`, `helm lint` and `helm install --dry-run=client` with an empty kubeconfig):

- **Disabled defaults.** With minimal, github, cloud and the bare values, no ScaledObject or ServiceMonitor is rendered, and the replicas fields stay.
- **Enabled.** Release `ci` in namespace `agents` renders both ScaledObjects, with targets, no Deployment replicas, the trigger fields and the isolated queries.
- **Per-pool opt-in.** Each pool can be enabled alone.
- **Values passthrough.** Every tuning value is passed through: bounds, threshold, activation, polling, cooldown, stabilization, fallback, runner filter, selector override, authenticationRef, authModes, namespace and unsafeSsl.
- **Values-file bounds.** Bounds given as float64 render as integers.
- **Refusals.** Each refusal is checked: negative min, max 0, min > max (both pools), fractional, string and null max, threshold 0 or a string, negative activation, polling 0, an unknown runner kind, no serverAddress, worker autoscaling with local access, verifier autoscaling with local mode.
- **Metrics token.** It goes to the daemon only, and nowhere with auth off.
- **ServiceMonitor.** It selects only this release's Service and sends the bearer from the auth Secret. An explicit bearer Secret is used when given, auth off sends no authorization, and a missing token is refused.
- **NetworkPolicy.** The scrape rule is added, and the pool rule is unchanged.
- **NOTES.** The pool lines and the scrape warning render, and the warning is absent when a peer is set or the policy is off.
- **Lint.** `helm lint` passes with everything on.
- **Docs.** The doc sections and the runbook link are present.

**Default renders byte-identical to the base chart.** A one-off script (not committed) extracted `deploy/chart/orchestrator` at `c6988a2` with `git archive` and compared `helm template` output with this branch:

```
minimal: identical (15511 bytes)
github: identical (17808 bytes)
cloud: identical (19124 bytes)
bare: identical (15377 bytes)
replicas: identical (15511 bytes)   # worker.replicas=3, verifier.replicas=2
```

**Not exercised.**
- No KEDA, Prometheus or cluster was run by this launch. The operator reported that `kind-orch` has no KEDA CRD.
- The KEDA 2.21 Prometheus scaler page could not be fetched from this session (WebFetch was denied), so the trigger fields follow the KEDA 2.x Prometheus scaler schema as known, and `docs/autoscaling.md` says to check them against the installed version.
- The operator's own independent check reported both rendered ScaledObjects valid against the KEDA v2.21.1 OpenAPI schema. It also reported that both queries pass Prometheus v3.9.1 promtool rule tests with duplicate scrape series, the same service in another namespace, and another installation in the same namespace (operator files `/private/tmp/gh37-{independent-render.yaml,promql-tests.yml}`). That check was not run here. It validated the render from before `67e0e91`. Since then:
- the worker query has become `sum(max by (runner, access) (orch_worker_demand{<selector>,access="remote"}))`;
- verifier demand counts queued jobs (the verifier query text is unchanged);
- the ScaledObject structure is unchanged.

The current worker query has not been re-validated with promtool.

## OpenSpec

`openspec validate keda-autoscaling --strict`: `Change 'keda-autoscaling' is valid`.

## Check command

The final run was at `e165b5d`, the last code and test commit, with no retries: `npm ci --ignore-scripts && npm run build && npm run typecheck && npm test` exited 0.

- `npm ci`, the build and the typecheck were clean.
- Vitest: 215 files passed and 10 skipped (225); 2891 tests passed and 28 skipped (2919), 0 failed; 348.31 s.
- An earlier run at `67e0e91`, before the two added tests, was also green: 2889 tests passed and 28 skipped.
- `ORCH_TEST_PG` was unset, so the Postgres-only suites skipped as usual.
- helm is installed, so the chart suites ran rather than skipped.
