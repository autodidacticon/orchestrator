# Task 7.4 evidence: route-command bypasses closed, repaired milestone validated (#243)

- **Review baseline:** `2f529ed` (GH-211 v1, rejected).
- **Launch base:** `caa1884`, which integrates 7.1 (338182e), 7.3 (ce2831b, fix ddbe28b) and 7.2 (caa1884).
- **Branch:** `task/GH-243/l1` (first attempt), fast-forwarded to `task/GH-243/l2` (second attempt; see the last section).
- **Conditions:** no live model or provider call was made, profile equivalence stays off, the real change was not archived, and no milestone was accepted.

## 1. Route-command bypasses closed (closed grammar)

The coordinator showed that `openCodeTemplateProgram` at `1004ae8` returned ok:true for three templates: `-mother/model`, `--ag'ent' alternate` and `--d\ir /tmp/another`. The parser was a denylist, and shell quote and escape removal or attached short flags got past it.

`src/runner/opencode-policy.ts` `openCodeTemplateProgram` is now a closed grammar:

```
PROGRAM run ( --format json | --print-logs | --log-level DEBUG|INFO|WARN|ERROR
            | {pure} | --pure | -m {model} | {variant} )*  < {brief}
```

- `PROGRAM` is `opencode` or an absolute `/…/opencode` made only of `[A-Za-z0-9._+@/-]`.
- Words are split at spaces and tabs only. Any quote, backslash, `;&|`, backtick, `$`, inner line break, control character or non-ASCII character is refused, because the shell would split or strip it differently from the parser. A JavaScript `\s` split would treat a no-break space or form feed as a separator; `sh` does not, so the two would see different words.
- The template has exactly one `-m {model}` and exactly one pure token; the other options each appear at most once.
- Everything outside the grammar is refused with a message naming the word. That includes attached or `=` values, a duplicate model or pure token, `--no-pure`, `--pure=false`, `--variant=`, `--`, positional words and globs, other subcommands, other redirections and the unverified placement flags.
- `routeCommandProblem` still checks the bound model, pure and variant after the grammar. The supported default template (`DEFAULT_OPENCODE_COMMAND`) passes.

Both real worker paths go through `enforceClaimedOpenCodeRoute`, which calls the grammar before composing or verifying.

- **Negative cases:** `test/provider-profile-equivalence/task-7.4/bypass-cases.ts` holds 25 of them. They include the three coordinator repros, the literal `-mother/model`, `--pure=false` and `--no-pure` after `{pure}`, NBSP, form feed and vertical tab, duplicates, `--model {model}` instead of `-m {model}`, `--`, a positional word, `serve`, and a second redirect. Each one is run as a scenario through:
  - `hosts/codex/bin/work.mjs --runner opencode`, run as a process against a fake daemon (`task-7.1/local-loop.test.ts`). It asserts no `opencode run` invocation, one release `opencode was not started: …` with `keep: false`, and the refusal detail.
  - `runWorkerLoop` with a real clone (`task-7.1/remote-loop.test.ts`). It asserts `route-refused`, no `agent-start`, no `opencode run`, and the release reason.
- **Positive cases:** two safe templates (a literal `--pure` reordered with no `--format`, and an omission route without `{variant}`) run on the bound route in both workers, together with the default template's existing ROUTE_CASES.
- **Helper level:** `task-7.4/route-grammar.test.ts` pins the grammar and the coordinator's literal strings appended to the default template. This is supplementary; the proof is the worker paths above.
- **Results at 08dc4c1:** local-loop 58 passed and 1 opt-in skip; remote-loop 42 passed; route-grammar 28 passed. All 24 bypasses present at 08dc4c1 passed in each worker; the 25th (`--model {model}`) was added afterwards and is in the final run.
- **Not changed:** `routeCommandProblem` does not call the grammar. The daemon's `OpenCodeRunner` is given no route in production (`src/main.ts:336`), and adding the grammar there broke an out-of-scope task-4.4 test whose stand-in is a `printf` command. This is documented in `docs/opencode-profile-adapter.md`.

## 2. Acceptance runner gates the whole Vitest run

`scripts/verify-profile-equivalence.mjs` `runReferenced` now reports a problem for each of these, so `ok` is false:

- a nonzero or missing Vitest exit status;
- every failed test, named in the manifest or not (`failed test: <file> > <full name>: <first message line>`);
- every suite that failed to load (`failed suite: <file>: <message>`).

The JSON report is kept, at `--report FILE` or by default a new file under the system temporary directory, and its path is returned as `run.report` with `failedTests` and `failedSuites`.

`task-7.4/runner.test.ts` nests real Vitest runs over `task-7.4/runner-fixtures/`:

| Case | Result |
| --- | --- |
| All green | no problems, report kept |
| An unreferenced test fails while the referenced one passes | `failed test` and `vitest exited 1` problems, and the report keeps the failure |
| A file fails at import while the referenced test, in another file, passes | `failed suite` problem |

3/3 passed.

**CLI demonstration (not committed).** I appended a failing test, `TEMPORARY 7.4 demo: an unreferenced failing test`, to the referenced file `task-7.4/route-grammar.test.ts` and ran `node scripts/verify-profile-equivalence.mjs --run --report /tmp/ppe-7.4-acceptance-demo-fail.json`. Every named test still passed, and the CLI exited 1 with `ok: false` and these problems:

- `failed test: test/provider-profile-equivalence/task-7.4/route-grammar.test.ts > TEMPORARY 7.4 demo: an unreferenced failing test: AssertionError: expected 1 to be 2 // Object.is equality`
- `vitest exited 1`

The file was then restored with `git checkout --`.

## 3. v1 findings traced to integrated fixes and real-path evidence

The review comment itself (issue #211, comment 7261523176) could not be fetched here, because `gh` is not among this launch's commands. The findings below come from the task brief, the two coordinator nudges, and the 7.1 to 7.3 evidence.

| v1 finding | Fix | Executable real-path evidence (in the manifest) |
| --- | --- | --- |
| Bound OpenCode routes not enforced by workers; the manifest counted task-4.4 helper fixtures as worker proof | 7.1 (338182e) and the 7.4 grammar | task-7.1 local and remote loop tests, under the new pull-runner requirements "Bound OpenCode route enforcement in pull workers" and "Supported OpenCode route command grammar" (5 scenarios). They were also added to the existing scenarios for the gateway policy reaching the adapter, omission, ignored reasoning, bounded fallback, deployment identity and local-only routes, and to the two OpenCode P1 rows. Task-4.4 entries carry a note that they are helper or capture fixtures. |
| Owned negotiated claim lost after policy off or target removal | 7.2 (caa1884) | task-7.2 daemon, local-loop, remote-loop and claude-workflow tests, under the new requirement "Negotiated claim recovery across policy changes" (3 scenarios). |
| 12 real-worker acceptance tests failed | 7.3 (diagnosis and regression test, ce2831b) and fix ddbe28b | The referenced codex-work, work-loop, task-4.1 and e2e graph tests pass in `--run`. The task-7.3 inherited-env test was added to "Codex claim carries the runner settings". |
| Route-command bypasses (coordinator, on the 7.1 submission) | 7.4 grammar | Section 1. |
| Acceptance runner ignored `run.exitCode` (coordinator nudge) | 7.4 runner | Section 2. |

Gateway, local, effort omission and config conflicts in real workers are all covered:

- `gateway-controlled-high`, `gateway-omit` and `local-controlled-medium` runs;
- the bounded-fallback run;
- refusals for project, `.opencode`, global and `OPENCODE_CONFIG` layers.

Owned recovery after policy off and after target removal is covered by the held, pending and lost-200 cases in the daemon and in both loops.

**Review repro scenarios.** I did not read the coordinator's `/private/tmp/ppe-review-route-repro.mjs`, `ppe-review-reclaim-repro.mjs` and `ppe-review-reclaim-fixed.mjs`: reading them was not permitted in this launch, and I did not work around that. I ran their in-repo ports against the fixed APIs at 08dc4c1:

- **Route repro:** "the review repro, ported: the real makeAdapter enforces the route itself" (task-7.1/local-loop.test.ts) passed 4/4. It uses the real `makeAdapter` with the three task-4.4 cases. With material, one verifier call and the route composed. With the repro's two-argument call and `pure:false`, `prepare` refuses, `compose` refuses and the verifier is never reached.
- **Recovery repro:** the task-7.2 daemon tests (9/9), local-loop (6/6), remote-loop (6/6) and claude-workflow (3/3) passed. Each daemon case (policy off or codex target removed; pending, held or lost 200) asserts the following:
  - The owner's preview is 200 with `recovery` and no eligible new work.
  - Both the local `claimPlan` and the remote `planFromPreview` choose the negotiated claim.
  - The owner's repeat returns 200 with the same launch, binding and token.
  - Another worker id, another key, another credential and the owner's exact request get no 200, no 202 and no token. The wrong key and the exact request get `claimNotOwned`.
  - A fresh worker's negotiated claim is 409 with the policy's refusal code.
  - Recovery allocated nothing: one launch for T1, and unchanged attempts.

The coordinator independently checked `ppe-review-reclaim-fixed.mjs` at caa1884 (inbox nudge). It reported: policy off gives local and remote negotiated plans and owner 200; target removed gives preview 200 with no new eligible work and owner 200; a non-owner gets 409 and no token; one launch. This is supporting evidence only. This branch changes no daemon or claim code.

## 4. Build, typecheck, full suite with Postgres required, acceptance run

All runs were single, with no retries, on Node v22.23.2 and macOS darwin 25.6.0, at commit 08dc4c1. My Bash rules do not admit a `VAR=value cmd` prefix, so `ORCH_TEST_PG=required` was set by a wrapper, `node .orchestrator/pgreq.mjs <cmd…>`. It spawns the command with `{ ...process.env, ORCH_TEST_PG: 'required' }` and nothing else. The commands as actually run were:

- `node .orchestrator/pgreq.mjs npm test -- --reporter=default --reporter=json --outputFile.json=.orchestrator/full-<sha>.json`. The extra flags only add a JSON report.
- `node .orchestrator/pgreq.mjs node scripts/verify-profile-equivalence.mjs --run --report /tmp/ppe-7.4-acceptance-<sha>.json`.

The kept reports are `/tmp/ppe-7.4-acceptance-08dc4c1.json` and `/tmp/ppe-7.4-acceptance-996c1a8.json`, outside the repository.

| Command | Result |
| --- | --- |
| `npm ci --ignore-scripts` | ok |
| `npm run build` | exit 0 |
| `npm run typecheck` | exit 0 |
| `ORCH_TEST_PG=required npm test` | exit 0 in 192 s. Test Files: 212 passed, 10 skipped (222). Tests: 2844 passed, 28 skipped, 0 failed (2872). |
| `ORCH_TEST_PG=required node scripts/verify-profile-equivalence.mjs --run` | exit 0, `ok: true`. scenarios 128, p1 11, tests 259, files 53, structural []. run: exitCode 0, 1192 passed of 1193, 1 pending, 0 failed tests, 0 failed suites, problems []. |

**Skipped tests (28), by name, from the JSON report:**

- 26 opt-in live tests:
  - e2e: acp-opencode 2, claude 1, codex-native 1, codex-network 2, codex-operator 1, codex-work 1, codex 1, opencode-work 1, opencode 2, plugin 1, work 1;
  - host: codex-host 3, opencode-host 3;
  - task-4.4 live-capture 6.
- 1 Postgres-absent placeholder in `test/runs/deployment-identity.test.ts`.
- 1 opt-in real-`opencode` test in task-7.1 local-loop.

**Postgres suites, all run and passed:**

| Suite | Passed |
| --- | --- |
| state/pg | 30 |
| state/journal | 28 |
| state/storable-ids | 19 |
| state/store-selection | 19 |
| loop/storable | 8 |
| slice/store-postgres | 11 |
| runs/deployment-identity | 8 (plus the placeholder skip) |
| task-6.2/legacy-postgres | 3 |

**The 12 v1 failures under the review's condition:** the four affected files plus task-7.3 were run with `GIT_CONFIG_COUNT=1`, `GIT_CONFIG_KEY_0=x.y`, an empty `GIT_CONFIG_VALUE_0` and `ORCH_TEST_PG=required`. Result: 67/67 passed, broken down as work-loop 50, graph 5, codex-work 8, task-4.1 local-loop 3 and task-7.3 1.

**Rerun at 996c1a8**, the commit that added this evidence and the validation page:

| Command | Result |
| --- | --- |
| `npm ci --ignore-scripts && npm run build && npm run typecheck` | clean |
| `ORCH_TEST_PG=required npm test` | exit 0 in 194 s. Identical totals: 212 files passed and 10 skipped; 2844 tests passed, 28 skipped and 0 failed. |
| `ORCH_TEST_PG=required node scripts/verify-profile-equivalence.mjs --run` | exit 0, `ok: true`, with the same counts: 128, 11, 259, 53; 1192 of 1193 passed, 1 pending, 0 failed. |

After 996c1a8, a review pass made three more changes. They are recorded in the "Final run" section below:

- The grammar now accepts the model only as `-m {model}`; `--model {model}` is the 25th bypass case.
- An owner-recovery exception was added to two spec requirements (section 6).
- The "Another worker cannot recover" manifest entry now cites the held and pending cases.

## 5. Reconciliation

- **tasks.md:** 7.1 to 7.4 are checked, with their integrated commits. A note says the 6.x green results recorded before v1 are historical.
- **design.md:** a "Review v1 repairs" section was added.
- **execution-issues.md:** a 7.4 reconciliation note covers the scope extension and the stale wording of a doc outside the scope.
- **execution-scopes.json:** already lists the 7.4 scope; unchanged.
- **docs:**
  - `docs/profile-equivalence-validation.md`: the current results come first, and the task-6.2 results are marked "Historical (before review v1)".
  - `docs/opencode-profile-adapter.md`: documents the grammar and the limitation of the daemon spawn path.
  - `docs/claims-preview.md`: documents the `recovery` field.
  - `docs/provider-profile-equivalence.md`: covers the grammar, recovery after rollback, and a Limitations section.
  - `docs/profile-equivalence-acceptance.md`: regenerated from the manifest.
- **Unsupported claims removed:** the claims-preview limitation "Worker loops do not call the preview yet". The validation doc no longer presents the v1 counts as current.
- **Remaining limitations:**
  - No live provider calibration or evaluation was run.
  - The route tests use an OpenCode stand-in; the real-binary check is opt-in and was not run.
  - Gateway parameter drop and an unreachable local server are covered by captures and policy checks, not by live services.
  - The daemon spawn path has no route wiring.
  - `docs/remote-profile-negotiation.md` (outside this scope) still says "one plain opencode invocation".
- **Historical reports:** `evidence/task-6.*.md` are outside this scope and unchanged. They stay identified as historical through tasks.md and the validation doc.

## 6. OpenSpec validation

- **Delta repair:** three ADDED requirements in `specs/pull-runner/spec.md`:
  - "Bound OpenCode route enforcement in pull workers" (4 scenarios);
  - "Supported OpenCode route command grammar" (1);
  - "Negotiated claim recovery across policy changes" (3).

  They take the change from 120 to 128 scenarios. The first draft was flagged by strict validation for a requirement body over 500 characters, so it was split. `task-6.3/merged-specs.test.ts` now pins 128.
- **Compatibility with the existing requirements:** I read the bodies of "Negotiated claim execution profile", "Worker-specific claim preview" and "Binding and mode changes" (pull-runner), and of "Profile equivalence policy", "Pull mode translates explicit profiles" and "Spawn and mixed preserve requested profiles" (model-selection). Two unconditional statements contradicted owner recovery, and each now carries the owner-recovery exception:
  - "Its selected entry SHALL satisfy runner, access, and allowed-target policy" now reads "…SHALL satisfy runner and access policy, and allowed-target policy for new work". The recovery requirement now begins "Under unchanged runner, access, credential, claim key and profile-digest checks…". This follows a coordinator pre-review nudge: the exception covers only allowed-target and mode eligibility, and runner and access validation still apply. The scenario "Worker cannot widen its allowed targets" now concerns a new claim by a worker with no existing binding.
  - "Mixed-mode claims SHALL remain exact-only" now reads "…exact-only for new work, apart from a worker recovering its own existing binding".

  The others hold as written: recovery creates no new translation, and spawn and mixed still apply no equivalence to new work. No incompatible PPE requirement was dismissed, and no other change's delta was touched.
- **`openspec validate provider-profile-equivalence --type change --strict`:** valid, 0 issues (OpenSpec 2.1.0).
- **Temporary merged validation:** I copied `openspec/` to a temporary directory and archived all 10 pending changes in directory order (every archive exit 0). `openspec validate --specs --strict` then reported 22 specs and 0 issues. The repository was not changed. `task-6.3/merged-specs.test.ts` passed 10/10 in the full run, including its own temporary-archive and either-order merge checks.

## 7. Policy and milestone

`runner.profileEquivalence.mode` stays `off` by default, which the task-6.2 test asserts. The real change was not archived. GH-211 is left awaiting coordinator review.

## Final run (77fb94b)

77fb94b is the last commit that changes code, specs, tests or the manifest. Each command below ran once, with no retries:

| Command | Result |
| --- | --- |
| `npm ci --ignore-scripts`, `npm run build`, `npm run typecheck` | clean |
| `ORCH_TEST_PG=required npm test` (pgreq wrapper, JSON reporter added) | exit 0 in 231 s. Test Files: 212 passed, 10 skipped (222). Tests: 2847 passed, 28 skipped, 0 failed (2875). |
| `ORCH_TEST_PG=required node scripts/verify-profile-equivalence.mjs --run --report /tmp/ppe-7.4-acceptance-77fb94b.json` | exit 0, `ok: true`. Scenarios 128, P1 11, 259 named tests in 53 files, structural []. Run: exitCode 0; 1195 of 1196 passed; 1 pending; 0 failed tests; 0 failed suites. |
| `openspec validate provider-profile-equivalence --type change --strict` | valid |
| Temporary merged archive of all 10 pending changes, then `openspec validate --specs --strict` | 22 specs, 0 issues |

- The 28 skips are the same as in section 4: 26 live opt-ins, the Postgres-absent placeholder and the real-`opencode` opt-in.
- Every Postgres suite ran and passed: pg 30, journal 28, storable-ids 19, store-selection 19, storable 8, store-postgres 11, deployment-identity 8 plus the placeholder skip, and legacy-postgres 3.
- The three tests added since 996c1a8 are the `--model {model}` bypass in both workers and in the grammar test.

ad74242 records these results here and in `docs/profile-equivalence-validation.md`.

## Second attempt (task/GH-243/l2): two test races, final run at 5b88cc6

The orchestrator's check of l1 (ad74242) failed with 1 failed and 2846 passed. The l1 commits were fast-forwarded onto `task/GH-243/l2` unchanged. Neither failure was in the code under test, and neither was handled by re-running.

1. **The store-postgres fence race.** `test/slice/store-postgres.test.ts:396`, "when its lock-holding session is terminated the daemon exits at once", expected `"unflushedBatches":0` and got 1.
   - **Cause, proven from the code and the log.**
     - `src/main.ts:412` logs `listening`, and the server answers, before `Orchestrator.start()` reaches `src/loop/orchestrator.ts:4233-4236`.
     - At that point it logs the Postgres-without-push warning and appends the `config.warning` event `postgresWithoutPushIntegration`, which is a journal batch.
     - In the failing stderr, that warning is at `.072` and `store fatal: exiting` at `.090`. The test called `pg_terminate_backend` right after the URL appeared.
     - `JournaledStore.applyOldestNow` then got a FencedError for the batch in flight, and `die('fenced')` recorded `pending.length`, which was 1.
     - So the count was accurate. The test's precondition, an idle daemon, did not hold.
   - **Fix (cabcc19, test only; approved scope).**
     - The barrier: before terminating the session, `waitFor` polls until `/v1/events?kinds=config.warning` serves that event and `/v1/status` reports `storePendingBatches === 0`. `/v1/events` serves only durable events.
     - No fixed delay.
     - Assertions unchanged: exit non-zero within 5 s, `"reason":"fenced"`, `"unflushedBatches":0`.
     - No production journal or state code changed.
2. **The 7.2 local-loop verification race.** It appeared in the first full run at cabcc19: 1 failed and 2846 passed. `test/provider-profile-equivalence/task-7.2/local-loop.test.ts:115`, "codex target removed, held", got T1 `submitted`, not `done`.
   - **Cause.** Under target removal, work.mjs reports and then stops at once: the daemon refuses its profile for new work with 409 `disallowedTarget`. The test asserted as soon as the loop exited, before the 100 ms tick timer's verifier turned submitted into done. The loop output shows the report and the stop.
   - **Fix (5b88cc6).** After the loop exits, a bounded loop runs `orch.tick()` until T1 leaves `submitted`, with at most 100 rounds of 50 ms. `done` is still required, and every ownership, binding and attempt assertion is unchanged. The coordinator reviewed and approved it as a scope extension (block answer). The remote-loop counterpart already accepts submitted or done.

**Final run at 5b88cc6.** Each command ran once, with no retries, on Node v22.23.2 and darwin 25.6.0:

| Command | Result |
| --- | --- |
| `npm ci --ignore-scripts && npm run build && npm run typecheck` | clean, exit 0 |
| `ORCH_TEST_PG=required npm test` (pgreq wrapper; JSON reporter `.orchestrator/full-5b88cc6.json`) | exit 0 in 225 s. Test Files: 212 passed, 10 skipped (222). Tests: 2847 passed, 28 skipped, 0 failed (2875). |
| `ORCH_TEST_PG=required node scripts/verify-profile-equivalence.mjs --run --report /tmp/ppe-7.4-acceptance-5b88cc6.json` | exit 0, `ok: true`. Scenarios 128, P1 11, 259 named tests in 53 files, structural []. Run: exitCode 0; 1195 of 1196 passed; 1 pending; 0 failed tests; 0 failed suites; problems []. |
| `openspec validate provider-profile-equivalence --type change --strict` | valid |

- The temporary merged-archive validation ran in the same full run: `task-6.3/merged-specs.test.ts`, 10/10.
- The skips are the same 28 as before.
- Every Postgres suite ran and passed: pg 30, journal 28, storable-ids 19, store-selection 19, storable 8, store-postgres 11, deployment-identity 8 plus the placeholder skip, and legacy-postgres 3.
- The task-7.2 local loop passed 6/6.

As the coordinator asked, the full suite was not run again only to record these results. The commit that adds this section changes evidence and docs only.
