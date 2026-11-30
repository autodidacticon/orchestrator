# Demand metrics and KEDA autoscaling

The daemon reports how much work its pools could do now, at `GET /v1/metrics` in the Prometheus text format. With the chart, Prometheus can scrape that endpoint and KEDA can scale the worker and verifier Deployments from it, between a minimum and maximum you set, down to zero when the run is idle. All of this is optional and off by default. Without it each pool keeps its fixed `worker.replicas` and `verifier.replicas` (`kubernetes.md` "Scale the worker and verifier pools"). CPU-based autoscaling is a poor fit here, because an idle worker only polls.

**Verification.** The metrics endpoint passed HTTP tests. Both rendered ScaledObjects passed schema validation against KEDA v2.21.1, and Prometheus v3.9.1 evaluated their queries against sample demand from multiple installations. Live replica scaling still needs a cluster with KEDA installed. See [Verify](#verify) for the cluster checks.

## Prerequisites

- The chart deployed as in [`kubernetes.md`](kubernetes.md), with `runner.access: remote` for worker autoscaling and `verifierMode: remote` for verifier autoscaling. The chart refuses autoscaling for a pool that pods never serve.
- [KEDA](https://keda.sh/docs/2.21/deploy/) installed in the cluster (it provides the `ScaledObject` CRD and the metrics adapter).
- A Prometheus server that scrapes the daemon and that KEDA's operator can reach over HTTP(S). For example, the Prometheus Operator (kube-prometheus-stack), which provides the `ServiceMonitor` CRD the chart can render.
  See the [KEDA Prometheus scaler reference](https://keda.sh/docs/2.21/scalers/prometheus/) for trigger settings and authentication options.
- A network plugin that enforces NetworkPolicy, if you rely on `networkPolicy.enabled` (the default). The scrape must then be admitted (see "Network policy" below).

## The metrics

`GET /v1/metrics` answers `200` with `content-type: text/plain; version=0.0.4; charset=utf-8`. Every metric is a gauge, read from the run's state when it is scraped. The labels are `runner`, a runner kind (`claude-code`, `codex`, `opencode`), and on the launch families `access`, the access a launch was prepared for (`local` or `remote`). Every combination is always present, zeros included. No task, launch, worker, verifier or run id, and no token, appears in the output.

| Metric | Labels | Meaning |
| --- | --- | --- |
| `orch_claimable` | `runner`, `access` | launches parked for a pull worker and not yet claimed |
| `orch_held` | `runner`, `access` | launches a pull worker holds: claimed, live, and still the lease of a running or waiting task |
| `orch_preparing` | `runner` | launches being prepared, and tasks waiting for a prepare retry or for issue ownership (work about to become claimable) |
| `orch_worker_demand` | `runner`, `access` | `orch_claimable` + `orch_held`, except that claimable launches count as zero while the run is paused (a claim is then refused) |
| `orch_paused` | none | `1` while the run is paused |
| `orch_verify_queued` | none | verify jobs queued and not yet offered to a verifier |
| `orch_verify_offered` | none | verify jobs offered to the verifier pool and not yet claimed |
| `orch_verify_in_flight` | none | verify jobs a verifier claimed and has not yet posted a result for |
| `orch_verifier_demand` | none | queued + offered + in flight, less the queued jobs held because no check command is configured |

A worker pod claims only `remote` launches, so the chart's worker query selects `access="remote"`. Launches prepared for local access (laptop or in-session workers) show under `access="local"` and never scale the pods.

How the lifecycle shows up:

- **Worker demand.** A prepared launch adds one to `orch_claimable`. A claim moves it to `orch_held`. A release, with or without `keep`, ends the hold at once, and the task becomes claimable again when the daemon parks a new launch for it. A submit or a fail ends the hold. So an idle run reads zero, and a worker that holds a launch is counted until its work is reported. That stops the pool from scaling down a pod that is still working. A spawned launch (spawn mode) has no worker and is never counted.
- **Verifier demand.**
  - A submit queues a verify job (`orch_verify_queued`), and it is verifier demand at once, so a pool at zero starts a verifier before the daemon offers the job.
  - Under `verifierMode: remote` the daemon offers one job at a time (`orch_verify_offered`).
  - A verifier's claim moves the job to `orch_verify_in_flight`, and its posted result ends that.
  - A verifier that releases its job (a pod terminating) puts it back to offered, so a replacement is still wanted.

  Each job is in only one of these states, so demand never counts a job twice, and it stays positive through each handoff. A queued job held because no check command is configured (one with commits ahead of its base) is never offered. It is counted in `orch_verify_queued` but not as demand, or it would keep a verifier up forever.

  Since only one job is offered at a time, the chart's verifier `maxReplicas` defaults to 1. With two queued jobs the demand is 2, but the bound keeps one pod.

### Authentication

The route follows the API's authentication model (`specs/operator-control` "API authentication"):

- **Auth off** (no token configured, laptop mode): the route is open, like every route.
- **Auth on:** the route takes the operator token or the optional read-only **metrics token**, `ORCH_METRICS_TOKEN`. The worker token is refused. The metrics token opens no other route.
- **Metrics token alone:** it turns auth on, like either of the other tokens, so setting a scrape credential never leaves the other routes open.
- **In the environment:** like the other tokens, it is removed from every agent's and check command's environment.

Give Prometheus the metrics token, never the operator token. With the chart, put the token in the existing auth Secret under a new key and set `auth.metricsKey`:

```sh
kubectl -n "$NS" patch secret orchestrator-api-tokens --type merge \
  -p "{\"stringData\":{\"metrics\":\"$(openssl rand -hex 32)\"}}"
helm upgrade orchestrator deploy/chart/orchestrator -n "$NS" --reuse-values --set auth.metricsKey=metrics
```

A scrape writes no event and does not count as activity for the daemon's idle exit.

## Scrape configuration

**With the Prometheus Operator.** Set `metrics.serviceMonitor.enabled=true`. The chart renders a `ServiceMonitor` that selects only this release's daemon Service and scrapes `/v1/metrics` on its `api` port every `interval` (default `15s`). It sends a Bearer token from `auth.existingSecret` / `auth.metricsKey`, or from `metrics.serviceMonitor.bearerSecret` when you set one. With auth on and neither set, the render fails. Set `metrics.serviceMonitor.labels` to whatever your Prometheus resource's `serviceMonitorSelector` matches, for example `release: kube-prometheus-stack`. The Prometheus Operator must be allowed to read Secrets in the release's namespace.

**Another Prometheus.** Add a scrape job for the Service `http://<fullname>.<namespace>.svc:<service.port>/v1/metrics` with `authorization: { type: Bearer, credentials_file: ... }` holding the metrics token, and give it a label that identifies this installation. Then set `autoscaling.prometheus.selector` to matchers on that label, for example `job="orchestrator-agents"`.

### Network policy

With `networkPolicy.enabled`, the daemon's ingress policy admits only this release's worker and verifier pods. Add the Prometheus pods as peers in `metrics.scrapeFrom`. The chart adds a separate ingress rule for them on the API port only, and `GET /v1/metrics` still needs its token. `helm install` prints a warning when autoscaling is on and `metrics.scrapeFrom` is empty.

```yaml
metrics:
  scrapeFrom:
    - namespaceSelector: { matchLabels: { kubernetes.io/metadata.name: monitoring } }
      podSelector: { matchLabels: { app.kubernetes.io/name: prometheus } }
```

KEDA queries Prometheus, not the daemon. If Prometheus's namespace has its own policies, they must admit KEDA's operator (namespace `keda`).

### Isolating one installation

The queries select this installation's series only. The default matchers are `namespace="<release namespace>",service="<fullname>"`: the target labels a ServiceMonitor scrape attaches. Two releases (or two namespaces) on one Prometheus therefore never see each other's demand. Each query also takes a `max` over the daemon's series (per runner and access for workers), so a stale series from a replaced daemon pod is not added twice.

## Install

1. Install KEDA and a Prometheus that scrapes the daemon (above).
2. Add the metrics token (above) and admit the scrape in `metrics.scrapeFrom`.
3. Turn on the pools you want to scale:

```yaml
auth:
  metricsKey: metrics
metrics:
  serviceMonitor:
    enabled: true
    labels: { release: kube-prometheus-stack }
  scrapeFrom:
    - namespaceSelector: { matchLabels: { kubernetes.io/metadata.name: monitoring } }
      podSelector: { matchLabels: { app.kubernetes.io/name: prometheus } }
autoscaling:
  prometheus:
    serverAddress: http://kube-prometheus-stack-prometheus.monitoring.svc:9090
  worker:
    enabled: true
    minReplicas: 0
    maxReplicas: 4      # at most the run's capacity
  verifier:
    enabled: true
    minReplicas: 0
    maxReplicas: 1
```

```sh
helm upgrade --install orchestrator deploy/chart/orchestrator -n "$NS" -f my-values.yaml
```

For each pool with `autoscaling.<pool>.enabled`, the chart renders a KEDA `ScaledObject` named after the pool's Deployment (`<fullname>-worker`, `<fullname>-verifier`). It targets that Deployment and leaves out the Deployment's `replicas` field, so a later `helm upgrade` never resets the count KEDA set. The trigger is `prometheus` with `metricType: AverageValue`:

- **Workers:** `sum(max by (runner, access) (orch_worker_demand{<selector>,access="remote"}))`, so with `threshold: 1` there is one pod per claimable or held remote launch.
- **Verifiers:** `max(orch_verifier_demand{<selector>})`.

The chart refuses to render with any of these: no `autoscaling.prometheus.serverAddress`; bounds that are not whole numbers, a negative `minReplicas`, a `maxReplicas` below 1, or `minReplicas` above `maxReplicas`; a `threshold` that is not positive; an unknown runner kind in `autoscaling.worker.runners`; worker autoscaling without `runner.access: remote`; verifier autoscaling without `verifierMode: remote`.

The trigger sets `ignoreNullValues: "false"`. When the query returns no series (the daemon restarting, or the scrape broken), KEDA reports an error instead of reading zero. The HPA then keeps the current replicas, or KEDA applies `autoscaling.<pool>.fallback` if you set it. The pool is not scaled down to zero under workers that still hold launches.

For a Prometheus that needs credentials, create a KEDA `TriggerAuthentication` and set `autoscaling.prometheus.authenticationRef.name` (and `.kind` for a `ClusterTriggerAuthentication`) and `autoscaling.prometheus.authModes` (`bearer`, `basic`, `tls` or `custom`). Set `autoscaling.prometheus.namespace` for a Thanos or Cortex tenant, and `unsafeSsl` only for a self-signed endpoint you trust.

## Tuning

| Value | Default (worker / verifier) | Effect |
| --- | --- | --- |
| `minReplicas`, `maxReplicas` | `0`, `4` / `0`, `1` | the replica bounds. Keep the worker maximum at or below the run's `capacity`. The daemon offers one verify job at a time, so a verifier maximum above 1 only adds idle pods. |
| `threshold` | `1` | demand per pod. A worker holds one launch at a time, so leave it at 1 unless you want fewer pods than launches. |
| `activationThreshold` | `0` | demand above which KEDA scales up from zero |
| `pollingInterval` | `15` | seconds between KEDA's queries. Add the scrape interval to get the reaction time. |
| `cooldownPeriod` | `300` | seconds after the last nonzero demand before scaling to zero |
| `scaleDownStabilizationSeconds` | `300` / `60` | the HPA's scale-down stabilization window. Demand must stay lower this long before a pod is removed. |
| `fallback` | none | `{ failureThreshold, replicas }`: the count to hold after that many failed queries |
| `autoscaling.worker.runners` | all kinds | runner kinds whose demand counts. Set it to the kinds the pool's image runs (`worker.runnerKinds`) when separate pools serve different kinds. With negotiated claims (provider-profile equivalence) a launch prepared for one kind may be bound to another, so leave it empty there. |

**Scale-down picks any pod.** When demand drops, Kubernetes chooses which worker pod to remove, and it may be one that holds a launch. The worker then hands its launch back with its work kept (`deploy/README.md` "The workers"). No attempt is spent, the launch is claimable again, and the remaining pods pick it up. A longer stabilization window makes this rarer.

## Verify

Offline, before installing:

```sh
helm lint deploy/chart/orchestrator -f my-values.yaml
helm template orchestrator deploy/chart/orchestrator -n "$NS" -f my-values.yaml | grep -A40 'kind: ScaledObject'
```

On the cluster:

```sh
# The endpoint, through a port-forward, with the metrics token
kubectl -n "$NS" port-forward service/orchestrator 18080:8080 &
TOKEN="$(kubectl -n "$NS" get secret orchestrator-api-tokens -o jsonpath='{.data.metrics}' | base64 -d)"
curl -s -H "Authorization: Bearer $TOKEN" http://127.0.0.1:18080/v1/metrics
# Prometheus has the series (run the query in its UI or API)
#   sum(max by (runner, access) (orch_worker_demand{namespace="<ns>",service="orchestrator",access="remote"}))
# KEDA picked the ScaledObjects up and made the HPAs
kubectl -n "$NS" get scaledobject,hpa
kubectl -n "$NS" describe scaledobject orchestrator-worker
```

Load a graph with work in it. `orch_worker_demand` rises and the worker Deployment scales up within the polling interval plus the scrape interval. When the run is done, the gauges read zero, and the pools go back to `minReplicas` after `cooldownPeriod`.
