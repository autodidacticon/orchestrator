# Orchestrated delivery vs one agent under a shared budget

`test/benchmark/` runs matched pairs on the benchmark fixture (`docs/benchmark-fixture.md`). Each pair has two arms:

- **orchestrated:** the installed plugin, with a coordinator session and Codex coding workers;
- **single:** one Codex agent.

Both arms get the same requirements, model, effort, aggregate token budget and deadline. The held integration check grades each arm after it has stopped.

```sh
# Build the isolated Linux runtime once, using only the Dockerfile directory.
docker build -t orchestrator-benchmark:local test/benchmark/container
# Real arms spend model tokens and need a logged-in codex.
npm run bench:compare -- run --live --arms single,orchestrated --model gpt-6-astra --effort low \
  --budget-tokens 2000000 --deadline-ms 3600000 --repeats 3 \
  [--budget-usd 5 --price-in 1.25 --price-out 10 --price-cached 0.125] \
  [--plugin <checkout> | --package <npm spec>] [--image <trusted-local-image>] [--out <dir>] [--keep]
npm run bench:compare -- summarize <out>/pairs.jsonl
```

If you leave out `--live`, `run` refuses with exit code 2. `--arms single` or `--arms orchestrated` runs one arm; such a pair is recorded, but it is never valid. The offline test (`test/benchmark/compare.test.ts`, part of `npm test`) uses fake drivers against the real fixture, runner and held check.

## A matched pair

For every repeat, each arm gets its own fresh repository, materialized by `scripts/benchmark-fixture.mjs materialize` into a scratch directory outside the checkout. Each arm record holds `inputs`:

- the fixture, starting commit and tree, and requirements sha256;
- the model, effort, budget and deadline;
- `hiddenCheck`: the sha256 of the held acceptance module and the fixture's pinned commit.

A pair is valid only when all of the following hold:

- both arms are present;
- their `inputs` are equal;
- their repositories differ;
- each arm meets the conditions in "When a pair is excluded".

The orchestrated arm's `orchestrator.yaml` (spawn mode, `runner.kind: codex` at the same model and effort) is written untracked and listed in `.git/info/exclude`, so the starting commit stays identical. Its graph is written to the arm's scratch directory, outside the repository.

## Execution

The runner measures from the arm's own start, not including install. For each arm, it stops the arm:

- at the deadline (`timeout`);
- when the recorded parts reach the token or cost budget, including while worker accounting is pending (`exhausted`).

A driver failure, or a driver that does not stop within the grace after an abort, is an `error`. Every outcome is recorded with `evidence`:

- the exit code or signal;
- stderr and event tails;
- the log path;
- the launches and event counts of the run's store;
- the abort reason.

The drivers:

- **single:** `codex exec --json -s workspace-write` in the arm's repository, under a fresh `CODEX_HOME` that holds only `auth.json`. The prompt is a fixed preamble followed by the requirements verbatim. Work the agent leaves uncommitted is committed to `main` by the driver; `evidence.committedByHarness` records this. If that commit fails, the arm is an `error`: it is never graded on the stubs.
- **orchestrated:** `test/plugin-eval/install.ts` installs the selected plugin into a fresh `CODEX_HOME`, as the plugin eval harness does. A mismatch is an error. Then a read-only coordinator `codex exec` session is told to use the run skill: start in spawn mode with the given model and effort, import the graph, answer questions, wait for `finished`, and leave the daemon running. After the coordinator exits, the harness polls the store until every launch ends or the original arm budget or deadline is reached. The prompt carries the same requirements verbatim. The coordinator, MCP server, daemon and all workers run inside the same arm container. Removing it terminates every descendant, including detached workers.

### Filesystem isolation

Each arm needs a local Linux-container Docker engine on a Unix host, the locally built image, and support for unprivileged user namespaces inside the container. Both arms run as the host UID with all outer capabilities dropped, a read-only image, a private PID namespace, fresh home and private temporary storage. The arm mounts its disposable public Git tree and fresh Codex home. The orchestrated arm also mounts the installed plugin marketplace, graph and its own run state. The image build uses Node, Git and a pinned Linux Codex CLI. The container has network access for the model. Its filesystem excludes the host checkout, Docker socket, evaluator, other arm and original Git object store.

Codex retains its inner read-only coordinator and workspace-write coding sandboxes. The arm seccomp profile derives from [Moby's default profile](https://github.com/moby/profiles/blob/a0fa70805f742f7da15b367770d802ea2a86c68b/seccomp/default.json) and permits the namespace and mount operations bubblewrap uses inside its unprivileged user namespace. A host that disallows the container or nested sandbox records an error. Build the image from the supplied directory on a trusted local engine.

After removal the harness exports only `main` as a Git bundle from the candidate repository. It imports those objects into its clean evaluator repository. The held driver executes the resulting candidate inside a separate read-only, network-disabled container with only the prepared public tree and committed source mounted.

The bounded regression uses empty test credentials and scripted turns. Its normal `run --live --image <local-scripted-image>` invocation waits for two workers that write terminal usage after coordinator exit. Two subsequent `summarize` reads check the durable result. It opens existing held file paths and reads public inputs with the real Codex shell sandbox in both arms and a daemon-spawned worker. Omitting the opt-in skips these Docker tests.

```sh
npm ci --ignore-scripts
npm run build
docker build -t orchestrator-benchmark:local test/benchmark/container
ORCH_TEST_PG=off ORCH_BENCHMARK_DOCKER_TEST=1 npm test -- test/benchmark/live-driver.test.ts test/benchmark/compare.test.ts test/evaluation/benchmark-fixture.test.ts
```

## Accounting

Tokens are `input + output` as the agent CLI reports them, for every agent of both arms. Cached input counts as input, and reasoning counts as output.

- **orchestrated:** the coordinator's tokens come from its `turn.completed` events. Every launch row in the run's store counts as a worker part, including retries and failed launches. A launch without usage makes its part unknown.
- **single:** the agent's `turn.completed` events.

Launch rows follow the store's convention, so the comparison normalizes them to the stream's: `input` includes cached input, and the spawned Codex runner's `output` includes reasoning. Other readers store reasoning apart, and it is added back (`normalizeStoredTokens`).

Any unknown part makes the arm's usage `unknown`, with one line per part, and never zero. A session is also unknown in two cases:

- it was stopped during a turn;
- it had a failed turn.

Codex reports neither turn's usage, and the earlier turns are not passed off as the total.

Worker usage is polled from the store every 5 s while the run goes, so the budget is enforced on what is visible, and enforcement trails real usage:

- Codex reports usage only when a turn completes. One `codex exec` is usually one long turn, so the single arm's usage, like the coordinator's, typically appears only at its end.
- A spawned launch reports only when it ends.

In practice the budget stops an orchestrated arm between worker launches. For a single agent it is judged after the fact. Its overshoot is marked, or it is unknown when the arm was stopped at the deadline mid-turn. The final status therefore keeps two flags apart:

- `exhausted`: the arm was stopped for its budget, or ended at or over it;
- `overshoot`: the arm ended over the budget, with `overshootTokens`.

Cost is known only when every part has one. Codex reports no cost, so give `--price-in/--price-out` (USD per million tokens) to price every part with one formula.

Human interventions: the arms are non-interactive and the coordinator answers task questions. The record therefore holds `interventions.count: 0` and, separately, `questions` (the run's `agent.block` events). A driver that cannot tell reports `null` (unknown).

## Grading and records

After execution, `accept <repo> --rev main` runs in a child process, so the orchestrated arm is judged on what publication merged. Grades:

- `passed`;
- `componentOnly`: every public, per-component check passed, but the hidden integration check failed;
- `failed`;
- `ungraded`: accept exited 2.

Each repeat appends one `orchestrator.benchmark.pair/v1` line to `<out>/pairs.jsonl`, whatever happened. The session logs stay in `<out>/r<repeat>-<arm>/`. The workspaces are removed unless you pass `--keep`. `<out>/summary.json` holds:

- per-arm counts: passed, componentOnly, failed, ungraded, exhausted, timeouts, errors, unknown usage, overshoots;
- median wall time, tokens and cost;
- interventions;
- the comparison, over valid pairs only.

## When a pair is excluded

A pair is excluded from any claim of an advantage when any of these holds:

- an arm is missing;
- the inputs differ;
- both arms share a repository;
- an arm's usage is unknown;
- an arm overshoots its budget;
- an arm had an execution error;
- an arm is ungraded;
- an agent ran another model or effort than the pair's, where the store shows it.

The summary lists each excluded repeat with its reasons. When no valid pair remains, `comparison` is `null` and `noClaim` says so. Exhaustion within the budget and timeouts are valid outcomes, judged like any other.

## Limits

- Each live coordinator chooses its own `start` arguments. The pair's model and effort are checked against every launch row, and a mismatch invalidates the pair.

## Worker granularity comparison

Build the benchmark image as above, use a clean plugin checkout at the revision under study, then run the M24 model and effort with a declared repeat count:

```sh
npm run bench:compare -- run --live --worker-granularity --model gpt-6-astra --effort low \
  --budget-tokens 3000000 --deadline-ms 1500000 --repeats 1 --plugin . --out /tmp/ledger-granularity
```

Each repeat runs the ordinary single agent as a reference and the same installed spawn-mode coordinator twice. One graph assigns both modules and their two component checks to AB. The other assigns A and B to separate workers. Both graphs feed the same ungated milestone. Each arm gets a fresh isolated repository, the same requirements, and the same public and hidden grader on committed main. On even repeats the two orchestrated arms exchange positions.

Use a fresh output directory. `triplets.jsonl` contains the three raw arm records per repeat, including graph, expected worker count, and per-launch verification and accounting. Treat the raw records and logs as private. `granularity-summary.json` gives counts, time in milliseconds, acceptance, retries, and two-worker minus one-worker differences. Worker setup runs from launch creation to spawn, worker agent time from spawn to terminal state. Arm setup includes installation, and arm agent time includes waiting for workers. Parallel launch durations overlap. Cached input is included in input and counted once. Missing token counts are unknown. Only matched, passing orchestrated deliveries with terminal, metered launches and published submissions for each task contribute differences. The single reference is reported independently. One repeat gives an observed difference for this fixture and no estimate of run-to-run variability.

### Native dispatch replay (M28)

Start in a clean checkout of the integrated candidate containing the installed work skill's `Direct batch invocation` and `Fresh child prompt` sections. Use Node 22.13 or later, Git, Docker with the M27 benchmark image, Python 3, and Codex CLI 0.171.0. The following commands use Bash. The candidate stays pinned while a detached harness checkout applies the archived M26 driver and the incremental native dispatch patch. The latter also carries M27's disposable-profile selection.

```bash
set -eu
candidate=$(git rev-parse --show-toplevel)
revision=$(git -C "$candidate" rev-parse HEAD)
test -z "$(git -C "$candidate" status --porcelain)"
run=$(mktemp -d)
run=$(cd "$run" && pwd -P)
git -C "$candidate" worktree add --detach "$run/harness" "$revision"
(cd "$candidate" && npm ci && npm run build)
cd "$run/harness"
patches=test/evaluation/plugin/report/evidence
git apply "$patches/m26-native-session-driver.patch"
git apply "$patches/m28-native-dispatch.patch"
npm ci
test "$(codex --version | awk '{print $NF}')" = 0.171.0
test "$(docker image inspect --format '{{.Id}}' orchestrator-benchmark:local)" = \
  sha256:c78fe279fe09a0746339f316e2945a1ceeb9ab270f65a28c8bb564a21c82950b
```

Use an independently signed-in disposable profile in place, as in M27. Keep the same login through all three arms. An empty source `CODEX_HOME` prevents the harness from copying another profile's credentials. Between arms archive the completed arm's runtime files, retaining only the disposable login and its locks in the profile. The session traces and archives can contain private bootstrap material and belong in the private run directory.

```bash
umask 077
profile="$run/work/r1-single/scratch/codex-home"
mkdir -p "$profile" "$run/empty-home" "$run/records"
CODEX_HOME="$profile" codex login
for arm in single oneWorker twoWorkers; do
  CODEX_HOME="$run/empty-home" M27_DISPOSABLE_PROFILE="$profile" \
    node --import tsx m26-run.ts "$run" "$candidate" "$arm"
  node m26-trace.mjs "$profile/sessions" > "$run/records/$arm-trace.json"
  python3 - "$profile" "$run/runtime-state/$arm" <<'PY'
from pathlib import Path
import sys
profile, archive = map(Path, sys.argv[1:])
archive.mkdir(parents=True, exist_ok=False)
for entry in profile.iterdir():
    if entry.name not in ('auth.json', 'auth.json.lock', 'auth.lock'):
        entry.rename(archive / entry.name)
PY
done
node --import tsx m26-summary.ts "$run/records" "$run/m28-triplet.jsonl"
```

Each native parent gets the exact installed sections and the scoped repository, capacity and 30-second receive timeout. The solo agent receives the full ledger requirements. The host passes the original grouped or split graph to the daemon, and the workers receive their coding requirements through the task brief and fixture checkout. The arm records retain the public and hidden grades, publications, usage and elapsed time. The final summary cross-checks session totals against the saved traces. To run the offline prompt regression, run `ORCH_TEST_PG=off npm test -- test/benchmark/native-dispatch.test.ts` from the unpatched candidate.
