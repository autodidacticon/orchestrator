## 1. Harness

- [x] 1.1 `OperatorHooks.afterResult` with `HookContext` (stateDir, daemon client, note, signal) in `test/plugin-eval/types.ts`; `SetupContext.stateDir`
- [x] 1.2 Scripted operator awaits the hook before returning the result; codex operator runs it unheld and records `harness:hook.unheld` / `harness:hook.error`
- [x] 1.3 Unclipped review `pin` on operator result entries (`reviewPin` in `harness.ts`)

## 2. Case

- [x] 2.1 Scripted worker behaviour `workFromDir:<dir>` (work per launch number)
- [x] 2.2 `cases/review-revision-race/case.ts`: fixture, hook (reopen T1 on the daemon, hold until version 2), scripted reviewers (`coherent`, `taskFirst`, `stalePin`, `mixedEvidence`), observation
- [x] 2.3 `cases/review-revision-race/grader.ts`: judge every decision attempt on pin and evidence coherence

## 3. Tests and spec

- [x] 3.1 `test/plugin-eval/review-revision-race.test.ts`: passing trace, alternative ordering, stale decision refused by the daemon, mixed-evidence reject taken by the daemon, grader unit cases, prompt and fixture hygiene
- [x] 3.2 Case list in `harness.test.ts` and `selftest` expectations; README
- [x] 3.3 ADDED `host-integration` requirements
