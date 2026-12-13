## 1. Harness

- [x] 1.1 `EvalCase.prelude` run by `runAttempt` through `test/plugin-eval/prelude.ts` (own MCP session on the installed plugin root, fixture trace entries, `prelude.end`, pids in the cleanup checks)
- [x] 1.2 Tracker fixture mutation log (`mutations()`, `state/tracker-mutations.jsonl`) and `deleteComment`
- [x] 1.3 `ObserveContext.orchHome`

## 2. Cases

- [x] 2.1 `cases/resume-tracker-sync/fixture.ts`: fixture, previous operator, pick-up operators (`resume`, `blindRepost`, `postThenDelete`, `wrongComment`, `leavePending`, `ackNotApplied`, `doublePost`), observation from the trace, the mutation log and the run store
- [x] 2.2 `cases/resume-tracker-sync/judge.ts` and the two `grader.ts` files
- [x] 2.3 `cases/resume-tracker-sync/case.ts` and `cases/resume-tracker-sync-control/case.ts`

## 3. Tests and spec

- [x] 3.1 `test/plugin-eval/resume-tracker-sync.test.ts`: both states pass; each failure mode fails; grader unit cases; prompt hygiene
- [x] 3.2 Case list in `harness.test.ts`, `selftest` expectations, README
- [x] 3.3 ADDED `host-integration` requirements
