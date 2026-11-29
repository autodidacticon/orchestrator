# Evaluating a provider profile matrix

The coding-v1 matrix (`src/runner/coding-v1.ts`) is proposed routing policy. It was inferred from provider role guidance and is not measured equivalence. Before it, or a later revision, becomes a bundled recommendation, run representative repository tasks across its cells and record their pass rate, cost and latency.

`scripts/evaluate-profile-matrix.mjs` is the recipe for that evaluation, and it is opt-in. It plans the runs and summarizes the results, but it never runs a model. You run the script with `node` directly. It is not an npm script and is not part of `npm test`.

> **Status: no live evaluation has been performed.** The repository has dry-run plans and tests only. No provider was called and no results are recorded. Every plan says the same thing in `liveEvaluation`. Profile equivalence stays off (`runner.profileEquivalence.mode: off`) until the owner decides to enable it. This recipe reads and writes no run policy, and a good result does not enable anything.

## 1. Plan (dry run, the default)

```sh
npm run build                                   # the script loads dist/src/runner/coding-v1.js
node scripts/evaluate-profile-matrix.mjs --out plan.json
```

The plan crosses each task with every cell of its role:

- **Reference cells, per role:** Claude Code, Codex, and OpenCode-Anthropic.
- **Open-weight cells:** all twelve candidates, called through OpenRouter.

Each `(cell, task)` pair becomes one of two things:

- **A planned run** (`runs[]`), carrying:
  - the exact model ID;
  - the effort mapping from the registry's own `mapEffort`, with its action, loss and rule;
  - an `invocation` (argv plus the prompt on stdin);
  - `readyForLive`.
- **An excluded pair** (`excluded[]`), carrying the registry's reason, such as `unsupported-effort`. No pair is dropped silently.

The plan also records:

- `matrix.revision` and `matrix.digest`: the content digest `codingV1Digest()`, not only the name;
- `inputs`, including `tasksDigest`;
- the result schema;
- `planDigest`.

The plan has no timestamp, path, host name or random value, so the same inputs and registry content produce byte-identical output. `summarize` re-checks `planDigest` and refuses a plan that has been edited.

| Option | Effect |
| --- | --- |
| `--tasks <file.json>` | Use your own task set (same shape as the bundled one) instead of the bundled tasks. |
| `--repeats <n>` | Plan n runs per pair (default 1). Outputs are not deterministic; repeats measure spread. |
| `--role <role>`, `--cell <id>` | Limit the plan. Both are repeatable. An unknown role or cell is an error. |
| `--endpoint-policy <id>` | Name the enforced endpoint policy that the OpenCode cells run under. Until you name one, OpenCode runs carry a blocker and `readyForLive: false`. The script never invents one. |
| `--allow-lossy-effort` | Instead of excluding a pair whose effort the target cannot preserve, apply that cell's class remap candidate (for example class A `medium → high`) or, for an unadjustable class E cell, omit effort. Each change is recorded as an `evaluation.<cell>.…` rule with its loss. Without the flag, only exact effort preservation is planned. |
| `--out <file>` | Write the plan to this file. Without it, the plan goes to stdout. |

With the bundled tasks and defaults, the plan has 34 runs and 8 excluded pairs:

- **Class E cells:** with no adjustable effort, they cannot preserve any requested level.
- **DeepSeek V4.1 Flash (class A):** the general tasks request `medium`, which class A lacks.

With `--allow-lossy-effort`, the plan has 42 runs and nothing excluded.

### Representative tasks

The bundled tasks replay six real changes from this repository, two per role:

| Role (effort) | Tasks |
| --- | --- |
| complex (high) | the profile resolver; nested OpenCode IDs |
| general (medium) | the `profilePolicy: exact` escape hatch; the worker loop's `ORCH_WORKER_RUNNER` filter |
| economical (low) | the API timer cap; the brief-path fallback |

Each task gives:

- `replay.base`: the parent commit to start from, as a full 40-character SHA;
- the prompt, which restates the commit message and names the new exports the hidden tests import;
- `check.restore`: restores the hidden tests from `replay.commit`;
- `check.command`: runs those tests.

A test checks that every base is its commit's parent and that every hidden test exists at that commit. No reference solution has been replayed through `check.command`. Before relying on the task set, check each task once against its own commit to confirm that the check passes.

## 2. Run (optional, manual, paid)

Only an operator runs this step, deliberately, with their own credentials, in scratch worktrees. The script has no live mode: `run` and `--live` are refused. For each run in `runs[]` whose `readyForLive` is true:

1. Create an isolated copy of the repository at the task's `replay.base`, for example a fresh clone whose history ends at the base. Never use the main checkout or an active run's worktree. A plain `git worktree` shares the object store, so the agent could read `replay.commit`, which holds the answer.
2. Start `invocation.argv` with the task's prompt on stdin. `argv` carries only the model and the effort. Add the permission and sandbox flags the runner needs to edit files (see `src/runner/command.ts`), and use the same flags for every cell of a runner. Measure the wall-clock time from start to exit as `latencyMs`.
3. After the agent exits, fetch `replay.commit` into the copy, then run `check.restore` and `check.command`. A run succeeds when the command exits with code 0.
4. Append one result record to a JSONL file:

```json
{"schema":"orchestrator.profile-evaluation.result/v1","planDigest":"sha256:…","matrixRevision":"coding-v1","matrixDigest":"sha256:…",
 "runId":"kimi-k3.1-pro--resolve-profile--r1","cellId":"kimi-k3.1-pro","taskId":"resolve-profile","repeat":1,"runner":"opencode",
 "plannedModel":"openrouter/moonshotai/kimi-k3.1-pro","reportedModel":"moonshotai/kimi-k3.1-pro",
 "effort":{"requested":"high","effective":"high"},"success":true,"checkExitCode":0,"latencyMs":412000,
 "cost":{"usd":0.83,"source":"reported"},"startedAt":"2026-12-01T10:00:00Z"}
```

Rules for the record:

- **Cost.** Use the cost the provider or gateway reported (`reported`) or a known route price (`route-price`). If neither is available, write `{"usd": null, "source": "unknown"}`. Never record an unknown cost as 0.
- **Reported model.** `reportedModel` is the ID that the usage report names, or `null` if there is none. For an open-weight cell, the direct API ID without the `openrouter/` prefix is accepted as the same model.

## 3. Summarize

```sh
node scripts/evaluate-profile-matrix.mjs summarize --plan plan.json --results results.jsonl --out summary.json
```

The summary first validates every record against the plan. It refuses:

- a wrong plan or matrix digest;
- an unplanned run, or a mismatched cell, model or effort;
- `success` that disagrees with the exit code;
- unknown cost given as a number;
- duplicates.

For each cell, it reports:

- planned, recorded and missing runs;
- successes and success rate;
- latency: median, mean and max;
- cost: the total and mean of known costs, the number of runs with unknown cost, and `complete`, which is false when any cost is unknown.

A record whose `reportedModel` is not one of the cell's accepted IDs is listed under `discrepancies` and left out of the aggregates. Its cost is never attributed to the planned model. If no results are recorded, `liveEvaluation.performed` is false and the summary repeats the statement that no live evaluation was performed.

## 4. Adopt

An evaluation informs a reviewed matrix revision under a new name. It never edits coding-v1, whose content digest is pinned. When you compare results:

- Evaluate each deployment and route separately. A quantized or self-hosted serving does not inherit a gateway cell's score or controls.
- Read a lossy effort remap as a different condition from preserved effort.
