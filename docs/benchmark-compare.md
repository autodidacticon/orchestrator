# Orchestrated delivery vs one agent under a shared budget

`test/benchmark/` runs matched pairs on the benchmark fixture (`docs/benchmark-fixture.md`). Each pair has two arms:

- **orchestrated:** the installed plugin, with a coordinator session and Codex coding workers;
- **single:** one Codex agent.

Both arms get the same requirements, model, effort, aggregate token budget and deadline. The held integration check grades each arm after it has stopped.

```sh
# Opt-in: real arms spend model tokens and need a logged-in codex.
npm run bench:compare -- run --live --arms single,orchestrated --model gpt-6-astra --effort low \
  --budget-tokens 2000000 --deadline-ms 3600000 --repeats 3 \
  [--budget-usd 5 --price-in 1.25 --price-out 10 --price-cached 0.125] \
  [--plugin <checkout> | --package <npm spec>] [--out <dir>] [--keep]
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
- when the arm's known aggregate usage reaches the token budget, or the cost budget when cost is known (`exhausted`).

A driver failure, or a driver that does not stop within the grace after an abort, is an `error`. Every outcome is recorded with `evidence`:

- the exit code or signal;
- stderr and event tails;
- the log path;
- the launches and event counts of the run's store;
- the abort reason.

The drivers:

- **single:** `codex exec --json -s workspace-write` in the arm's repository, under a fresh `CODEX_HOME` that holds only `auth.json`. The prompt is a fixed preamble followed by the requirements verbatim. Work the agent leaves uncommitted is committed to `main` by the driver; `evidence.committedByHarness` records this. If that commit fails, the arm is an `error`: it is never graded on the stubs.
- **orchestrated:** `test/plugin-eval/install.ts` installs the selected plugin into a fresh `CODEX_HOME`, as the plugin eval harness does. A mismatch is an error. Then a read-only coordinator `codex exec` session is told to use the run skill: start in spawn mode with the given model and effort, import the graph, answer questions, wait for `finished`, and stop. The prompt carries the same requirements verbatim. After the coordinator exits or is stopped, the driver stops every daemon under the arm's `ORCH_HOME` with `reap`, so nothing acts while the held check runs.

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

- The Codex sandboxes keep the agents from writing outside their workspaces, but they can read the disk, including the checkout's `test/fixtures/benchmark/*/held`. Nothing in a workspace or prompt names the checkout. The runner does not keep an agent from reading it.
- Each live coordinator chooses its own `start` arguments. The pair's model and effort are checked against every launch row, and a mismatch invalidates the pair.
