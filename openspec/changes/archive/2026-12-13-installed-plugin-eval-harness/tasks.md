## 1. Harness

- [x] 1.1 Case interface (`test/plugin-eval/types.ts`): setup, prompt, scripted operator, observe; grader in a separate `grader.ts` with labels; cases discovered by directory
- [x] 1.2 Attempt lifecycle (`harness.ts`): scratch root per attempt (Git repo, ORCH_HOME, fake tracker, worker wrapper), deadline, teardown with reap, pid and directory checks
- [x] 1.3 Record (`attempts.jsonl`): case, repeat, seed, revision, plugin identity, model/effort, elapsed time, outcome, reason, explicit missing usage, ordered trace of operator calls/results, daemon events and fixture writes; every attempt appended
- [x] 1.4 Plugin selection and identity (`install.ts`): checkout or package spec; Codex marketplace install into a fresh CODEX_HOME; identity read from the installed root; a mismatch is an error

## 2. Operators and cases

- [x] 2.1 Scripted operator over the plugin's own MCP launcher; codex operator over `codex exec --json` with plugin-key approvals
- [x] 2.2 Cases `answer-question` (passes) and `failing-grader-example` (fails on purpose); self-test cases `hung-operator` and `operator-error`
- [x] 2.3 Command `npm run eval:plugin -- selftest | list | run`

## 3. Tests and spec

- [x] 3.1 `test/plugin-eval/harness.test.ts`: lifecycle with cleanup after pass, failure, error and timeout; same-seed independence; grader-label leak; identity and approvals; live test behind `ORCH_E2E_PLUGIN_EVAL=1`
- [x] 3.2 ADDED `host-integration` "Installed-plugin eval harness" and "Eval attempt record"
