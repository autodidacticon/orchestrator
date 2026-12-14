## 1. Daemon

- [x] 1.1 `src/agent/auth.ts`: route class `metrics`, `ORCH_METRICS_TOKEN` in `tokensFromEnv` and `CREDENTIAL_VARS`, `authEnabled` counting it
- [x] 1.2 `src/loop/orchestrator.ts`: `demandMetrics()` (claimable, held, preparing, worker demand per kind; queued, offered, in-flight, verifier demand), `ApiResponse.raw`
- [x] 1.3 `src/operator/metrics.ts` and the route `GET /v1/metrics` (`operator` or `metrics`); `src/agent/server.ts` raw-text responses, the route exempt from activity
- [x] 1.4 The new credential in `src/runs/childEnv.ts` docs, `src/launch/negotiation.ts` and the startup warning in `src/main.ts`

## 2. Chart

- [x] 2.1 `values.yaml`: `auth.metricsKey`, `metrics.scrapeFrom`, `metrics.serviceMonitor`, `autoscaling.prometheus`, `autoscaling.worker`, `autoscaling.verifier`
- [x] 2.2 `templates/autoscaling.yaml` and the `_helpers.tpl` validators and ScaledObject; pool Deployments without `replicas` when autoscaled
- [x] 2.3 `templates/servicemonitor.yaml`, the Service's selector labels when it is on, the scrape rule in `networkpolicy.yaml`, `ORCH_METRICS_TOKEN` in the daemon
- [x] 2.4 `NOTES.txt`: autoscaled pools and the scrape warning

## 3. Tests

- [x] 3.1 `test/slice/metrics.test.ts`: exposition format, auth matrix, no event or activity, credential stripping, demand across claim/pause/release/fail/submit/offer/verify-claim/verify-release/result/publish
- [x] 3.2 `test/deploy/autoscaling-chart.test.ts`: disabled defaults, enabled renders, per-pool opt-in, passthrough of every tuning value, float64 bounds, every refusal, metrics token, ServiceMonitor, NetworkPolicy, NOTES, lint, the guide

## 4. Documentation

- [x] 4.1 `docs/autoscaling.md`; `docs/kubernetes.md` row and link

## 5. Verification

- [x] 5.1 `openspec validate keda-autoscaling --strict`
- [x] 5.2 Default renders byte-identical to the base chart
- [x] 5.3 The configured check, once, recorded in `evidence.md`
