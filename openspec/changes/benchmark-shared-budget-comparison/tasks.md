## 1. Comparison core

- [x] 1.1 `test/benchmark/compare.ts`: usage parts and aggregation (an unknown part makes the arm unknown), budget status (exhausted and overshoot apart), grades, pair judgement and summary over valid pairs only
- [x] 1.2 `test/benchmark/runner.ts`: one fresh repository per arm, deadline and budget aborts, driver errors and stalls as outcomes, `accept --rev main` after execution, `pairs.jsonl` and `summary.json`

## 2. Live arms and command

- [x] 2.1 `test/benchmark/arms.ts`: the single Codex agent and the orchestrated arm (installed plugin, coordinator session, Codex workers), worker usage read from every launch row of the run's store, daemons reaped before grading
- [x] 2.2 `test/benchmark/cli.ts` and `npm run bench:compare`: `run --live` for either or both arms, `summarize`

## 3. Tests and docs

- [x] 3.1 `test/benchmark/compare.test.ts`: full success, component-only success, exhaustion (exact and overshoot), missing accounting (including a real store), timeouts and errors, input and model mismatch, summary, and the opt-in refusal
- [x] 3.2 `docs/benchmark-compare.md`
