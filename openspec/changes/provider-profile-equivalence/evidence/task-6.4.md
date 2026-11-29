# Task 6.4 evidence: the opt-in matrix evaluation recipe

GitHub issue #234, branch `task/GH-234/l1`, base `dbc98ee`. Recorded 2026-11-28.

**No live evaluation was performed.** No provider, model, or network call was made for this task. No results are recorded, and the matrix is not calibrated. Profile equivalence stays off. The recipe reads and writes no run policy. Only the owner can enable `pull-equivalent`.

## Implementation

| Path | What it holds |
| --- | --- |
| `scripts/evaluate-profile-matrix.mjs` | The recipe. Run it with `node` directly; `package.json` is unchanged. It loads the built registry `dist/src/runner/coding-v1.js`. `ORCH_EVAL_REGISTRY` may name another module, which the tests use to load the TypeScript source under tsx. |
| `docs/provider-profile-evaluation.md` | The operator recipe: plan, the optional manual live run, the result record, summarize, adopt. |
| `test/evaluation/evaluate-profile-matrix.test.ts` | 30 deterministic tests. |

### `plan`: the default, a dry run

The plan crosses representative tasks with every cell of the task's role. That is 21 cells:

- **Reference cells, per role:** Claude Code, Codex, and OpenCode-Anthropic.
- **Open-weight cells:** all twelve candidates, each with its selector, `apiId`, author, weights URL and effort class.

Each `(cell, task)` pair ends up as exactly one of two things:

- **A planned run.** It carries:
  - the exact model ID;
  - the registry's own `mapEffort` result: requested and effective effort, action, loss, and rule;
  - the runner invocation;
  - `readyForLive`.
- **An excluded pair.** It carries the registry's reason and detail.

Effort handling:

- **Default.** Only exact preservation is planned.
- **`--allow-lossy-effort`.** Each cell's class remap candidate is applied, or effort is omitted for a class E cell. Each change is a named `evaluation.<cell>.…` rule with its loss recorded.
- **Reference cells.** The bundled `coding-v1.ultra-to-max` rule still comes from `mapEffort` itself.

OpenCode cells take `--endpoint-policy` as a recorded input. Until it is named, their runs carry a blocker and `readyForLive: false`; the script never invents a policy.

The plan records:

- `matrix.revision` (`coding-v1`) and `matrix.digest`. The digest comes from `codingV1Digest()`, `sha256:7e356d68…8562`, the value pinned by task 1.2.
- `tasksDigest`, the inputs, and the result schema.
- `liveEvaluation: { performed: false, providerCalls: 0, statement }`.
- `policy.profileEquivalence: off`.
- `planDigest`.

It holds no timestamp, path, host name or random value.

Counts with the bundled tasks:

| Plan | Runs | Excluded pairs |
| --- | --- | --- |
| Default | 34 | 8: the class E cells, and DeepSeek V4.1 Flash, whose class A lacks the general tasks' `medium` |
| `--allow-lossy-effort` | 42 | 0 |

### Representative tasks

Six real repository changes are replayed, two per role:

| Role (effort) | Tasks |
| --- | --- |
| complex (high) | resolver 1.3; nested OpenCode IDs 1.4 |
| general (medium) | `profilePolicy: exact` 2.2; worker loop `ORCH_WORKER_RUNNER` filter (GH-193, without its revoked-launch slice) |
| economical (low) | API timer cap; brief-path fallback |

Each task starts at its commit's parent. The hidden tests are restored from the commit, and success is the check command's exit code 0.

### `summarize`

`summarize` validates operator-recorded JSONL results against the plan. Each record carries:

- the plan and matrix digests and the matrix revision;
- the run, cell and task;
- the planned and reported model;
- the effort;
- `success` and `checkExitCode`;
- `latencyMs`;
- `cost { usd, source }`.

For each cell it aggregates success rate, latency (median, mean, max) and known cost.

- **Unknown cost** is `usd: null`, never 0. A cell with any unknown cost reports `complete: false`.
- **Reported model.** A reported model outside the cell's accepted IDs is a discrepancy and is left out of the aggregates. For an open-weight cell, the `openrouter/` selector and the direct API ID are both accepted.

There is no live mode: `run` and `--live` are refused.

## Validation

The checks ran in this order. No run was retried; each rerun followed a code change.

| | Command | Result |
| --- | --- | --- |
| A1 | `npx vitest run test/evaluation` | 28 of 29 passed. `run --live` was rejected with the unknown-option message rather than the no-live-mode message, so `parseArgs` now checks the command first and names `--live` explicitly. A guard self-test was added. |
| A2 | the same command | 30 passed |
| B | `npm ci --ignore-scripts && npm run build && npm run typecheck && npm test` at `566140f` | Exit 0. Build and typecheck clean. 169 files passed and 9 skipped; 2054 tests passed and 21 skipped. Those skips are pre-existing gated suites; the e2e ones need live CLIs. The 30 evaluation tests ran, including the dist-path test. |
| — | Review fix | The prompts were rewritten from each commit's message and the hidden tests' imports. The earlier prompts were guessed from truncated subjects and named a non-existent `resolveExecutionProfile`. Replay SHAs were pinned to 40 characters, and the doc gained live-run caveats. |
| A3 | `npx vitest run test/evaluation` | 30 passed |
| C | `node scripts/evaluate-profile-matrix.mjs --out a.json` and `… plan --out b.json`, then `git diff --no-index a.json b.json` | Identical files; plan `sha256:b463508d…c89599` |
| D | the full check command at the final code commit `e0fd60c` | Exit 0. Build and typecheck clean. 169 files passed and 9 skipped; 2054 tests passed and 21 skipped. All 30 evaluation tests passed. |

A scratch script, outside the repository, compared each hidden test's relative imports against its base. The only names missing at the base are the module `src/runner/resolve-profile.ts`, `splitOpencodeModel`, and `MAX_TIMER_MS`, and each prompt names them. No hidden test imports a test helper added by its commit.

The tests show:

- **Reproducibility.** Two in-process builds give identical bytes. Two CLI processes write identical files, and their digest equals the in-process plan's. The plan contains no ISO timestamp, repository path, home directory or host name. Changing repeats, the endpoint policy or the task set changes the digest, and an edited plan is refused.
- **No provider calls.**
  - The CLI runs as a child process with:
    - only node's own directory on `PATH`, so no `claude`, `codex` or `opencode`;
    - no provider keys;
    - a preloaded guard that throws on and logs `fetch`, `net`, `http`, `https` and `child_process`.
  - The guard log stays empty for `plan`, `summarize` and the refused `run`. A separate test proves the guard does catch a `fetch` and a `spawnSync`.
  - In process, a `fetch` spy is never called.
  - The script imports only `node:crypto`, `node:fs`, `node:path` and `node:url`.
- **Coverage.**
  - All 21 cells are present, with exact IDs.
  - Every `(cell, task)` pair is accounted for exactly once, both with and without the lossy option.
  - All class E cells are excluded by default and never silently dropped.
  - Lossy runs carry their rule and loss.
  - The invocations for Claude Code, Codex and OpenCode are correct.
- **Results.**
  - An empty result set reports `performed: false` with the no-live statement.
  - Aggregates are checked, including unknown cost kept as null.
  - An open-weight API ID is accepted, while a different model is flagged as a discrepancy and left out of the aggregates.
  - Thirteen invalid-record cases are refused, as are duplicates.
- **Policy.** `defaultProfileEquivalence().mode` is still `off`.
- **Task data.**
  - Each replay `base` is its commit's parent, and each hidden test exists at its commit. This test is skipped only in a shallow clone.
  - The script's effort ladder equals `EFFORT_LEVELS_ALL`.

## Limitations

- **No live results.** No provider was called. Success, cost and latency are unmeasured until an operator records results.
- **Live runs are manual.** The script does not execute runs. The operator follows the doc.
- **Approximate invocations.** Each `invocation.argv` is a minimal headless form of the runner command. It is not the orchestrator's full spawn template, which adds permissions and MCP configuration.
- **No reference replay.** No task's own commit has been run through `check.command`. The tests check bases, commits and hidden files only.
- **Answer leakage.** An agent in a plain `git worktree` could read `replay.commit`. The doc requires an isolated copy, with the commit fetched only after the agent exits.
- **Restored hidden tests can conflict with the agent's own test edits.** `check.restore` overwrites any file the agent changed at the same path. This is the intended hidden-test behavior.
- **No runtime accounting.** The result schema is self-contained and does not use task 5.2's accounting.
- **The checklist is untouched.** `tasks.md` is left to the coordinator and task 6.3, and no spec was changed.
