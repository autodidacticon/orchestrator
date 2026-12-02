# Running the orchestrator on Kubernetes

With its default remote access, the chart selects `runner.destination: remote-pool`. A standalone daemon applies this selection before scheduling. Use the host or CLI `run` command to resume a graph. For existing deployments, see the [worker destination migration table](worker-destination-migration.md).

This is the runbook for a cluster deployment made with the Helm chart in `deploy/chart/orchestrator`. It covers each step in order: build and push the images, create the Secrets, install, scale the worker and verifier pools, operate the run through a port-forward with the operator token, and check the deployment with the smoke script.

`deploy/README.md` explains each piece the chart renders: the daemon, the workers and the verifiers, probes, resources, the disruption budget, network policies, store and git credentials, and GitHub branch protection. This page links to it rather than repeating it. The specification is `openspec/specs/cluster-runtime/spec.md`.

For a public cloud cluster, [`docs/cloud-deployment.md`](cloud-deployment.md) adds the opt-in TLS Ingress for the operator API, the provider-neutral `examples/cloud.yaml`, offline validation, the inputs only the operator can supply, and the live checks still open.

## What the chart installs

One release in one namespace renders:

| Resource | Name (release `orchestrator`) | Notes |
|---|---|---|
| Deployment | `orchestrator` | the daemon: one replica, `Recreate`, an `emptyDir` with no volume claim, a fresh clone of `origin.url` on every start |
| Deployment | `orchestrator-worker` | the worker pool, `worker.replicas` (default 0) |
| Deployment | `orchestrator-verifier` | the verifier pool, `verifier.replicas` (default 1) |
| Service | `orchestrator` | ClusterIP on 8080; outside the cluster only through the opt-in Ingress |
| Ingress | `orchestrator` | only with `ingress.enabled` (default off): the operator API over TLS, see [`cloud-deployment.md`](cloud-deployment.md) |
| ConfigMap | `orchestrator-config` | `orchestrator.yaml`. The daemon pod carries its checksum, so a change rolls the daemon |
| Cluster (CloudNativePG) | `orchestrator-postgres` | the run's state; only with `postgres.cnpg.create` (default) |
| PodDisruptionBudget | `orchestrator` | see `deploy/README.md` "Disruption budget" |
| NetworkPolicy | `orchestrator-ingress`, `orchestrator-worker-egress` | see `deploy/README.md` "Network policies" |

The default fullname is the release name when the name contains `orchestrator`, and `<release>-orchestrator` otherwise. Every selector also carries `app.kubernetes.io/instance: <release>`, so two releases in one namespace never select each other's pods. The chart renders no Namespace and no Secret, and it takes no credential as a value.

The chart is the install path. The kustomize layouts (`deploy/base`, `deploy/overlays/*`) remain as the fixtures of `deploy/smoke.sh` on kind. `test/host/chart.test.ts` checks that the chart, given `test/fixtures/chart/github-overlay.yaml`, renders the same pod templates, `orchestrator.yaml`, PodDisruptionBudget, NetworkPolicies, Service and Postgres Cluster as `kubectl kustomize deploy/overlays/github`. The only differences it allows are the release label in selectors and the config checksum.

Defaults that differ from `deploy/base`: `runner.access: remote` and `verifier.mode: remote` (`runner.access` and `verifierMode` in the values), and the verifier pool starts at one replica. API authentication is on: the render fails until `auth.existingSecret` names the token Secret. `auth.enabled=false` turns it off, for a one-user preview only.

## Prerequisites

- `kubectl` and `helm` (Helm 3 or 4; checked with v4.2.2).
- The CloudNativePG operator in the cluster, unless you use an external Postgres (`postgres.cnpg.create=false`, see "Create the Secrets"):

  ```sh
  kubectl apply --server-side -f https://raw.githubusercontent.com/cloudnative-pg/cloudnative-pg/release-1.24/releases/cnpg-1.24.1.yaml
  ```

- A network plugin that enforces NetworkPolicy. Without one, the policies are accepted but have no effect.
- A repository the daemon can clone and push to, that has the integration branch (`main` unless `integrationBranch` is set). For GitHub, follow `deploy/README.md` "A GitHub origin" for the keys and branch protection.

## Build and push the images

One image serves the daemon, the workers and the verifiers. It holds Node, git and ssh, and no project toolchain (`deploy/README.md` "Daemon image"). Build it from a clone of this repository, at the tag of the version you deploy:

```sh
REGISTRY=ghcr.io/<owner>          # your registry
VERSION=0.8.0                     # the chart's appVersion, or your own tag
docker build -t "$REGISTRY/orchestrator:$VERSION" .
docker push "$REGISTRY/orchestrator:$VERSION"
```

Workers need an agent. The Claude worker image is built from the daemon image and runs Claude Code (`deploy/README.md` "Claude worker image"):

```sh
docker build -f deploy/worker-claude/Dockerfile --build-arg PROJECT_BASE="$REGISTRY/orchestrator:$VERSION" \
  -t "$REGISTRY/orchestrator-worker-claude:$VERSION" deploy/worker-claude
docker push "$REGISTRY/orchestrator-worker-claude:$VERSION"
```

A project whose agent or check needs a toolchain builds an image `FROM` one of these that installs it. It then sets that image as `worker.image` or `verifier.image`. For a private registry, create a `docker-registry` Secret and name it in `imagePullSecrets`. On kind, `kind load docker-image <image>` replaces the push.

The values that select images:

```yaml
image: { repository: ghcr.io/<owner>/orchestrator, tag: "0.8.0", pullPolicy: IfNotPresent }
worker:
  image: { repository: ghcr.io/<owner>/orchestrator-worker-claude }   # the tag defaults to image.tag
verifier:
  image: {}                                                           # empty: the daemon image
```

## Create the Secrets

Every credential is a Secret you create in the release's namespace; the values file names it. Never commit a key or a token, and never put one in `config:`, because the ConfigMap is not a Secret.

```sh
NS=orch
kubectl create namespace "$NS"
```

**API tokens** (required while `auth.enabled`). The daemon reads both tokens. The workers and verifiers read only the worker token (`deploy/README.md` "API authentication"):

```sh
kubectl -n "$NS" create secret generic orchestrator-api-tokens \
  --from-literal=operator="$(openssl rand -hex 32)" \
  --from-literal=worker="$(openssl rand -hex 32)"
```

Values: `auth.existingSecret: orchestrator-api-tokens`, plus `auth.operatorKey` and `auth.workerKey` when your keys are not `operator` and `worker`.

**Git keys** (an SSH origin, `git.ssh.enabled: true`). Create one key per identity, of type `kubernetes.io/ssh-auth`, with `ssh-privatekey` and `known_hosts`. Origin must restrict what each key may push (`deploy/README.md` "Git credentials", and "A GitHub origin" for GitHub's host keys and branch protection):

```sh
for id in daemon worker verifier; do
  kubectl -n "$NS" create secret generic "orchestrator-git-$id" --type=kubernetes.io/ssh-auth \
    --from-file=ssh-privatekey="$HOME/keys/orchestrator-$id" \
    --from-file=known_hosts=deploy/overlays/github/known_hosts
done
```

`git.ssh.secrets.{daemon,worker,verifier}` rename them. An HTTPS origin that needs a credential is not covered by the chart.

**The model key** for Claude workers, read through `worker.extraEnv`:

```sh
kubectl -n "$NS" create secret generic anthropic-api-key --from-file=ANTHROPIC_API_KEY="$HOME/keys/anthropic"
```

```yaml
worker:
  extraEnv:
    - name: ANTHROPIC_API_KEY
      valueFrom: { secretKeyRef: { name: anthropic-api-key, key: ANTHROPIC_API_KEY } }
```

**Postgres.** With `postgres.cnpg.create: true` (the default), CloudNativePG creates `<cluster>-app`, and the daemon mounts its `uri` key as the file `store.urlFile` names. Nothing has to be created. For an external database, create a Secret holding the connection URI, then set:

```sh
kubectl -n "$NS" create secret generic orchestrator-postgres --from-file=uri="$HOME/keys/orchestrator-pg-uri"
```

```yaml
postgres:
  cnpg: { create: false }
  existingSecret: orchestrator-postgres
  key: uri
  schema: ""      # store.schema; empty: orchestrator
  runId: ""       # store.runId; pin it when two deployments of one repository share the database
```

Either way the URI reaches the daemon only as a mounted file, never as an environment variable or in the ConfigMap. The role needs the privileges `deploy/README.md` "The daemon" lists.

## Install

Write a values file. `deploy/chart/orchestrator/examples/github.yaml` is a full example (a GitHub origin over SSH, Claude workers, one verifier), and `examples/minimal.yaml` is the least a deployment sets. Then:

```sh
helm lint deploy/chart/orchestrator -f my-values.yaml
helm template orchestrator deploy/chart/orchestrator -n "$NS" -f my-values.yaml > /tmp/orchestrator.yaml   # review it
helm upgrade --install orchestrator deploy/chart/orchestrator -n "$NS" -f my-values.yaml
kubectl -n "$NS" wait cluster/orchestrator-postgres --for=condition=Ready --timeout=300s     # with cnpg.create
kubectl -n "$NS" rollout status deployment/orchestrator --timeout=300s
```

The values a deployment sets most often:

| Value | Default | Meaning |
|---|---|---|
| `origin.url` | required | the repository: `REPO_URL` of the clone and `git.originUrl`, always equal |
| `origin.workerUrl` | empty | `git.workerOriginUrl`, when the pools reach origin at another URL |
| `integrationBranch` | empty (`main`) | the branch the daemon publishes to |
| `auth.existingSecret` | required while `auth.enabled` | the API token Secret |
| `postgres.*` | a CloudNativePG Cluster | see "Create the Secrets" |
| `runner.access`, `verifierMode` | `remote`, `remote` | where launches and checks run |
| `runner.env`, `verifier.env`, `git.env` | `[]` | the child-environment allowlists, for the daemon's file and the loops (`ORCH_RUNNER_ENV`, `ORCH_VERIFIER_ENV`, `ORCH_GIT_ENV`) |
| `git.name`, `git.email` | `orchestrator`, `orchestrator@orch.svc` | the daemon's commit identity |
| `git.ssh.enabled` | `false` | mount the three key Secrets |
| `worker.replicas`, `verifier.replicas` | `0`, `1` | the pool sizes |
| `worker.agent`, `worker.command`, `worker.runnerKinds` | empty | `ORCH_WORKER_AGENT`, `ORCH_WORKER_COMMAND`, `ORCH_WORKER_RUNNER`; empty keeps the image's value |
| `config` | `{}` | more `orchestrator.yaml` keys (`capacity`, `budgets`, `runner.claude.model`, ...), merged over the chart's; `git.originUrl`, `git.workerOriginUrl` and `store.url`, `urlFile`, `kind` are refused (set `origin.*` and `postgres.*`) |
| `daemon.resources`, `worker.resources`, `verifier.resources`, `daemon.cloneResources` | as `deploy/README.md` "Resources" | requests and limits |
| `daemon.startupProbe`, `livenessProbe`, `readinessProbe` | as `deploy/README.md` "Probes" | timings |
| `pdb.enabled`, `networkPolicy.enabled` | `true` | the disruption budget and the policies |
| `networkPolicy.extraWorkerEgress`, `networkPolicy.extraIngressFrom` | `[]` | allowances added to the base rules |
| `ingress.*` | off | the TLS Ingress for the operator API; refused without TLS or with auth off ([`cloud-deployment.md`](cloud-deployment.md)) |
| `auth.metricsKey`, `metrics.*`, `autoscaling.*` | off | the read-only metrics token, the Prometheus scrape (ServiceMonitor, NetworkPolicy peers) and the KEDA ScaledObjects ([`autoscaling.md`](autoscaling.md)) |

`values.yaml` documents every value. The daemon refuses to start on a bad combination: for example `runner.access: remote` with a `prepareCommand`, or `verifierMode: remote` without remote access. `test/host/chart.test.ts` runs each example's `orchestrator.yaml` through those same checks.

The run starts with an empty graph. Load one with `PUT /v1/graph` (see "Operate the run"), or with the import skill from a session that has the operator MCP server.

**Moving from the kustomize layout.** A Deployment's selector cannot be changed, and the chart's selectors carry the release label. So `helm install` into a namespace that holds a kustomize-applied `orchestrator` Deployment fails with `field is immutable`. Either install into a new namespace, or delete the three kustomize Deployments first (`kubectl -n orch delete deployment orchestrator orchestrator-worker orchestrator-verifier`). The chart's daemon resumes the run when it opens the same database with the same run id. To keep the kustomize Cluster `postgres`, set `postgres.cnpg.create=false`, `postgres.existingSecret=postgres-app` and `postgres.key=uri`, and keep the `origin.url` spelling (`deploy/README.md` "The run id"). Helm refuses to take over an object it did not create, such as the kustomize ConfigMap, Service, PodDisruptionBudget or NetworkPolicies of the same names. Delete those before installing. Do not delete the Cluster, because that deletes the run's state.

## Scale the worker and verifier pools

The pools are Deployments whose replica counts are values. Scale them with `helm upgrade`, so that the release keeps the count:

```sh
helm upgrade orchestrator deploy/chart/orchestrator -n "$NS" --reuse-values --set worker.replicas=4
helm upgrade orchestrator deploy/chart/orchestrator -n "$NS" --reuse-values --set verifier.replicas=1
```

`kubectl scale deployment/orchestrator-worker --replicas=4` works too, but the next `helm upgrade` sets the count back to the value.

- **Workers.** Each pod runs one launch at a time, so the pool needs no more pods than the run's `capacity` (`config.capacity`). On SIGTERM a worker hands its launch back with its work kept (`deploy/README.md` "The workers"), so scaling down costs no attempt. A worker exits when the run is finished, and the Deployment restarts it. Scale to 0 when a run is done, so that no agent keeps spending.
- **Verifiers.** The daemon offers one verify job at a time, so one replica is enough. Under `verifierMode: remote` at least one is needed, or no submission is ever checked. Under `local`, set 0.

**Autoscaling (optional).** Instead of fixed counts, either pool can be scaled by KEDA from the daemon's demand metrics (`GET /v1/metrics`, read back from Prometheus), including down to zero. It is off by default. [`autoscaling.md`](autoscaling.md) covers the prerequisites, the scrape, the values and how to check it.

## Operate the run

The Service is ClusterIP, and the ingress policy admits only the pools' pods. With the opt-in Ingress, operators use its HTTPS URL as `ORCH_URL` with the operator token instead ([`cloud-deployment.md`](cloud-deployment.md) "Reach the API through the Ingress"). Without it, operators reach the API through `kubectl port-forward`, which connects inside the pod's network namespace and is not filtered by the policy (`deploy/README.md` "Network policies"):

```sh
kubectl -n "$NS" port-forward service/orchestrator 18080:8080 &
export ORCH_URL=http://127.0.0.1:18080
export ORCH_REMOTE=1
export ORCH_OPERATOR_TOKEN="$(kubectl -n "$NS" get secret orchestrator-api-tokens -o jsonpath='{.data.operator}' | base64 -d)"
```

- `ORCH_URL` names the daemon. `ORCH_OPERATOR_TOKEN` is sent as `Authorization: Bearer` on every operator route. Without it, or with the wrong token, the daemon answers 401, and the clients report that the daemon requires API tokens.
- `ORCH_REMOTE=1` says the daemon at `ORCH_URL` is not this machine's, even though a port-forward makes its address loopback. Without it, a client treats a loopback `ORCH_URL` as its own daemon. The operator MCP server then ignores the URL, uses the run directory of the current repository, and may start a local daemon there. With it, neither the MCP server nor `orchestrator-ctl start` or revival ever spawns a daemon; an unreachable port-forward is reported as unreachable. No spawned agent or check inherits `ORCH_REMOTE`, `ORCH_URL` or the tokens.

**Client version.** Use version 0.8.0 or later for `ORCH_REMOTE`. The 0.7.0 CLI works through a port-forward, but its MCP server ignores a loopback `ORCH_URL`.

**orchestrator-ctl** (`npm i -g @autodidacticon/orchestrator`, or `npx --package=@autodidacticon/orchestrator orchestrator-ctl`):

```sh
orchestrator-ctl status
orchestrator-ctl config
orchestrator-ctl proposals
orchestrator-ctl answer <task> "<text>"
orchestrator-ctl review <milestone>
orchestrator-ctl accept <milestone> --sha <sha> --version <n>
```

Commands that act on local files (`start`, `stop`, `runs`, `--data-dir`) do not apply to a cluster daemon; restart it with `kubectl -n "$NS" delete pod -l app.kubernetes.io/name=orchestrator`.

**The operator MCP server.** Start the session from a shell that has the three variables exported:

- Claude Code: the plugin's `operator` server inherits the session's environment.
- Codex: the plugin forwards `ORCH_URL`, `ORCH_REMOTE` and `ORCH_OPERATOR_TOKEN` through `env_vars` (`hosts/codex/README.md`).
- Any other MCP client: run `orchestrator-mcp` (a bin of the npm package) with those variables in its environment.

The operator tools (status, answers, reviews, imports) then act on the cluster's run. Set the token only for the session that operates the cluster. A daemon started locally from a session that has `ORCH_OPERATOR_TOKEN` and no `ORCH_WORKER_TOKEN` refuses every worker route.

**Load a graph** without a session:

```sh
jq -Rs '{content: .}' graph.yaml \
  | curl -fsS -X PUT -H 'content-type: application/json' -H "authorization: Bearer $ORCH_OPERATOR_TOKEN" \
      --data-binary @- "$ORCH_URL/v1/graph"
```

**Logs.** Each daemon log line is one JSON object (`ORCH_LOG_FORMAT=json`): `kubectl -n "$NS" logs deploy/orchestrator`. The loops print one line per step: `kubectl -n "$NS" logs -l app.kubernetes.io/name=orchestrator-worker --prefix`.

## Upgrades and configuration changes

- `helm upgrade ... -f my-values.yaml` re-renders. A change to `orchestrator.yaml` (any of `config`, `runner`, `verifierMode`, `postgres`, `origin`, `integrationBranch`, `git.env`) changes the daemon pod's `checksum/config` annotation and so rolls the daemon. The daemon reads the file only at start. The new pod resumes from Postgres and origin (`deploy/README.md` "The daemon").
- File keys read only at start (`apiBind`, `apiBaseUrl`, `store.*`, `runner.env`, `verifier.env`, `git.env`) change only through the values and a roll. `orchestrator-ctl config --set` cannot change them.
- A new image tag rolls every pool. A worker hands its launch back on SIGTERM, and a verifier its job.
- `helm uninstall` deletes the CloudNativePG Cluster the chart created, and with it the run's state. Back the database up first, or install with `postgres.cnpg.create=false` against a database the release does not own. The Secrets you created are left in place.

## Check a deployment with the smoke script

`deploy/smoke.sh` is the cluster-level acceptance test (`deploy/README.md` "Smoke test"). It has two uses.

**On kind, the reference behaviour.** It builds the image, loads it into a kind cluster, installs CloudNativePG, applies `deploy/overlays/kind` (kustomize, with an in-cluster git origin and scripted workers), and asserts each milestone's claims over the API. These include the daemon restart and Postgres outage drills, the worker and verifier pools, and the launch-branch and trailer checks on origin:

```sh
kind create cluster --name orch          # once
deploy/smoke.sh --dry-run                # print each step, run nothing
deploy/smoke.sh --fresh                  # recreate the cluster, then the full pass; ends with `smoke: ok`
```

Read the output top to bottom: each assertion prints `smoke: pass: <name>`, the first failure prints `smoke: FAIL: <name>` and exits 1, and a check that does not run prints `smoke: skip: <name> (<why>)`. The smoke uses the kustomize overlay, not the chart, and runs without API tokens. The chart's parity test (see "What the chart installs") ties the two together.

**Against your deployment's origin.** After a run on a chart deployment, `--origin` reads the repository with your own git credentials, without any cluster step. It checks that every task has a launch branch and that the integration branch carries each task's `Orchestrator-Task` commit, with its `Orchestrator-Launch` trailer:

```sh
ORIGIN_TASKS="TASK-1 TASK-2" ORIGIN_BRANCH=main deploy/smoke.sh --origin git@github.com:<owner>/<repo>.git
```
