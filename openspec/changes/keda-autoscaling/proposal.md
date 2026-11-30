## Why

Issue #37 (M7, optional): without autoscaling the worker and verifier pools are fixed replica counts. CPU-based autoscaling is a poor fit, because an idle worker only polls. The daemon knows its own demand, so it should publish that demand in a form Prometheus can scrape, and the chart should let KEDA scale each pool from it. The M7 milestone definition replaces the issue's queue-only wording for workers: worker demand is the claimable launches plus the launches workers hold, so a pool is never scaled down under a worker that is still working.

## What Changes

- **Endpoint.** `GET /v1/metrics` serves Prometheus text exposition (format 0.0.4) of gauges, labelled only by runner kind and (on the launch families) launch access, with every combination always present:
  - `orch_claimable`, `orch_held` and `orch_worker_demand` (claimable, zero while the run is paused, plus held), by runner and access;
  - `orch_preparing`, by runner;
  - `orch_paused`;
  - `orch_verify_queued`, `orch_verify_offered`, `orch_verify_in_flight` and `orch_verifier_demand` (queued plus offered plus in flight, less queued jobs held for want of a check command; no job counted twice).

  No task, launch, worker, verifier or run id, and no secret, is a label or a value. A scrape writes no event and is not activity for the idle exit.
- **Auth.** The route accepts the operator token or a new optional read-only metrics token, `ORCH_METRICS_TOKEN` (route class `metrics`). The worker token is refused, and the metrics token opens no other route. Like either existing token, the metrics token alone turns auth on. It is a credential: it is removed from every agent's and check command's environment, and it is flagged in a negotiated launch's environment.
- **Chart values.** The chart gains `auth.metricsKey`, which gives the daemon `ORCH_METRICS_TOKEN` from the auth Secret. It also gains:
  - `metrics.scrapeFrom`: NetworkPolicy peers admitted to the API port;
  - `metrics.serviceMonitor`: an opt-in Prometheus Operator ServiceMonitor that selects only this release's daemon Service and sends the metrics token;
  - `autoscaling.*`: opt-in KEDA ScaledObjects `<fullname>-worker` and `<fullname>-verifier`, with configurable bounds, threshold, activation, polling, cooldown, scale-down stabilization, fallback, runner filter, Prometheus address, selector and authentication.
- **ScaledObjects.**
  - Queries are restricted by default to `namespace="<ns>",service="<fullname>"`, and the worker query to `access="remote"` launches, the ones worker pods claim.
  - `ignoreNullValues` is false, so a missing metric never reads as zero.
  - A pool with autoscaling on renders no `replicas` field.
  - Defaults render byte-identical manifests, so fixed replica counts stay the default.
- **Render refusals.** The render fails on:
  - non-integer, negative or inverted bounds, or `maxReplicas` below 1;
  - a non-positive threshold or an unknown runner kind;
  - no Prometheus address;
  - worker autoscaling without `runner.access: remote`, or verifier autoscaling without `verifierMode: remote`;
  - a ServiceMonitor with no scrape token under auth.
- **NOTES.** `NOTES.txt` names the autoscaled pools, and warns when the network policy would drop the scrape.
- **Docs.** `docs/autoscaling.md` (linked from `docs/kubernetes.md`) covers prerequisites, the metrics, auth, scrape configuration, network policy, isolation, installation, tuning and verification.

## Capabilities

### New Capabilities
None.

### Modified Capabilities
- `cluster-runtime`: ADDED
  - "Demand metrics endpoint", "Demand metrics: families and labels", "Demand metrics: no ids or secrets", "Demand metrics: no activity", "Demand metrics: worker demand" and "Demand metrics: verifier demand";
  - "Metrics token" and "Metrics token: auth and child environments";
  - "Helm chart: metrics token", "Helm chart: ServiceMonitor" and "Helm chart: scrape network policy";
  - "Helm chart: autoscaling off by default", "Helm chart: KEDA ScaledObjects", "Helm chart: autoscaling trigger" and "Helm chart: autoscaling queries";
  - "Helm chart: replica bound refusals", "Helm chart: autoscaling setting refusals" and "Helm chart: autoscaling notes";
  - "Autoscaling guide".

## Impact

- Code:
  - `src/agent/auth.ts`: the `metrics` route class, `ORCH_METRICS_TOKEN`, and `authEnabled` counting it;
  - `src/agent/server.ts`: a raw-text response path, with the metrics route exempt from activity;
  - `src/loop/orchestrator.ts`: `demandMetrics()`, and `ApiResponse.raw`;
  - `src/operator/metrics.ts` and `src/operator/routes.ts`: the route;
  - `src/main.ts`, `src/runs/childEnv.ts` and `src/launch/negotiation.ts`: the new credential.
- Chart: `deploy/chart/orchestrator/{values.yaml,templates/*}`.
- Docs: `docs/autoscaling.md` and `docs/kubernetes.md`.
- Tests: `test/slice/metrics.test.ts`, `test/deploy/autoscaling-chart.test.ts` and `test/deploy/autoscaling-values.yaml`.
- Not touched: the existing JSON routes, and every default render. KEDA, Prometheus and a cluster were not run: the evidence is offline (`evidence.md`).
- The delta is ADDED-only, and the auth rule for the new route is stated here rather than by modifying `operator-control` "API authentication", so it composes with the open changes that modify `cluster-runtime`.
