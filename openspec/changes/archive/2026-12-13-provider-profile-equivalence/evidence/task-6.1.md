# Task 6.1: integrated profile-equivalence scenarios

GH-236, branch `task/GH-236/l1`, base 46ef7bc.

- Only tests, fixtures, one script and one generated document changed.
- No production module or spec file was edited.
- The policy stays off by default, and the active run's settings were not touched.
- No model was called.

## What was added

| Path | Purpose |
| --- | --- |
| `test/fixtures/equivalence/e2e/graph.yaml` | The scripted graph, with one independent task per case: `MATCH`, `ALT`, `EXACT`, `NOMAP`. |
| `test/profile-equivalence-e2e/graph.test.ts` | Runs the graph on a real daemon under pull-equivalent, spawn, mixed and policy-off configurations. The daemon has the HTTP API with worker and operator tokens, git worktrees, and the git verifier with check command `true`. The pull cases use the real `hosts/codex/bin/work.mjs` loop with the fake codex and run to `done`. |
| `test/provider-profile-equivalence/task-6.1/gaps.test.ts` | Scenarios and a P1 row that no earlier test asserted directly (below). |
| `test/provider-profile-equivalence/task-6.1/contracts.test.ts` | Clauses of retained claim and profile-source scenarios that the cited older tests assert only in part (below). |
| `test/fixtures/equivalence/e2e/acceptance-manifest.json` | One entry per delta-spec scenario (120) and per P1 counterexample (11). Each entry names the tests that assert it: 194 distinct tests in 45 files. |
| `scripts/verify-profile-equivalence.mjs` | Checks the manifest against the specs and the review: no missing or stale entry, and every named title exists. `--run` runs the 45 referenced files once and requires every named test to pass; an `it.each` title with `%s` requires every expansion to pass. `--write-docs` regenerates the document. |
| `test/provider-profile-equivalence/task-6.1/traceability.test.ts` | Runs the structural check in the suite and counts scenarios and P1 rows independently. It proves the check fails on a missing scenario, a stale entry, a renamed test and empty evidence. |
| `docs/profile-equivalence-acceptance.md` | The scenario-to-test matrix, with each entry's notes. It is generated from the manifest, and the suite fails if it drifts. |

## The end-to-end graph (criterion 1)

| Case | Asserted |
| --- | --- |
| Matching pull | The Codex loop with a profile negotiates `MATCH` (codex/gpt-6.2-sol/high). It gets one final binding with outcome exact, no rule and no warning, and the task reaches done. |
| Alternate pull | The same loop discovers `ALT` (claude-code/claude-opus-5-5/high), although the legacy `workByKind.codex.claimable` is 1 (only `MATCH`). `coding-v1.complex.codex` translates it to codex/gpt-6.2-astra/high. There is one `launch.profileBound`, one WARNING line and one status substitution warning. The task reaches done, and `selectionFor('ALT')` keeps the Claude request. |
| Exact task | `EXACT` (`profilePolicy: exact`) is `exact-policy` in the Codex preview. It is not reserved or bound, and no attempt is spent. A legacy Claude Code worker then claims it by name with the model, effort high and commitPolicy agent. The scripted agent finishes it. |
| Missing mapping | `NOMAP` (`claude-unregistered-9`) is `unknown-source` for Codex and is not consumed. The loop stops by its own preview verdict. The Claude Code worker then claims it exactly, and it reaches done. |
| Unavailable spawn | Spawn mode, policy on. Codex is an absent absolute path, and Claude Code is probed as installed. `MATCH` is held with no launch and 0 attempts. `task.runnerUnavailable` proposes claude-code/claude-sonnet-5-5/high (`coding-v1.general.claude-code`) with `applied: false`, and the selection is unchanged. The three Claude Code tasks spawn exactly to done, with no binding. |
| Mixed | Mixed mode, policy on. The Codex preview lists only exact work (`MATCH`). A negotiated claim naming `ALT` gets 409 `negotiationUnavailable`, which mentions pull, and no token. Nothing is reserved or bound. The legacy Codex claim takes `MATCH` exactly. |
| Policy off (default) | The loop with a profile claims `MATCH` exactly to done. There is no warning, no reservation and no negotiated claim. `ALT`, `EXACT` and `NOMAP` stay parked as Claude Code. |

## Traceability (criterion 2)

Every scenario of `specs/{graph-import,model-selection,pull-runner}/spec.md` has an entry: 120, including the retained scenarios of the modified requirements. So does every P1 row of `adversarial-review.md`: 11. Earlier task evidence did not map scenarios to tests, so the map was built by reading the tests' assertions. Task 6.1 wrote a test wherever no test asserted a THEN clause:

`gaps.test.ts`:

- **graph-import "Same issue imported by two hosts".** The same tracker issues are mapped and adopted on a Claude Code run and on a Codex run. The payloads and graph files are identical. The two runs' workers then preview different effective profiles, and the selectors stay.
- **model-selection "Attaching does not reconfigure a run".** Three alternate-provider previews leave the configuration report, the mode override and the parked rows unchanged.
- **model-selection "Unknown model fails the launch".** With the policy off, a spawned launch for `not-a-model` ends `exited` at once. `launch.failed` is charged, the transitions are running, failed, blocked, and the refusal is in the launch log. The runner command stands in for a CLI that rejects the model.
- **pull-runner "New session sees live work".** After a bind, later Codex and Claude sessions see nothing claimable. A rival negotiated claim gets 409 and a legacy claim gets 404, both without a token. The owner gets the same launch and token. A bound repeat with a changed adapter (effort-transport) digest gets 409 `profileChanged`. The row and `brief.json` are unchanged.
- **P1 "A worker advertises an arbitrary provider/model or privileged sandbox".** Profiles carrying `sandbox`, `apiKey`, `credentials` or `commitPolicy` are refused by the parser and the claim route. There is no token and no echoed secret. A well-formed Codex profile outside the daemon's allowed targets binds nothing.

`contracts.test.ts`:

- **Claim filters.** A null, empty or unknown runner filter gets a 400 that names the kinds, and the launch stays claimable. A named live task and a named task of another kind each get 409, and no row changes.
- **One launch per worker.** The 409 names the held launch.
- **Re-claim.** An idempotent re-claim leaves the lease and the row unchanged.
- **Empty run.** It answers 404 with `paused: false`.
- **Claim response.** A claim carries the task's model, effort high, runner and commit policy together. A task declaring only `claude-sonnet-5-5` is claimed with the run-default effort.
- **Live with a pid.** A named claim of a launch spawned in mixed mode (live with a pid) gets 409 `live`, and no launch changes.
- **P1 `runner:claude-code` wording.** Each host's import skill says a plain `runner:` label is a preference that pull equivalence may translate only once enabled, and that `profile-policy:exact` is for hard requirements.
- **Profile sources.** Configure reports source `argument` for both model and effort. A codex task on a claude-code run keeps the codex defaults with source `default`, and `selectionFor` returns only runner, model and effort.
- **Execution-profile digest.** The endpoint-policy digest, the deployment quantization and the adapter digest each change the digest that the bound check compares (`parseExecutionProfile` digests every field).

These clauses are not asserted directly. Each is recorded in its manifest entry's `note` and shown in the acceptance document for task 6.3:

- Alias atomicity uses a duplicate alias; the one-alias-two-models refusal is checked at the validator.
- The MiniMax cell's warning text.
- The Luna/ultra preview proposal. The preview names `lossy-effort-disallowed`.
- "Without asking again". The loss is decided once in the durable binding.
- The `opencode/big-pickle` refusal naming the node. It is asserted with the nested selector.
- The codex unbound-model leaf source.
- A daemon-level launch failure when every gateway endpoint is down.
- A gateway silently dropping a parameter at runtime. The defence asserted is `require_parameters` plus refusing adapters that cannot enforce it.
- The local Qwen unreachable server. It is a recorded OpenCode capture; the claim-time cases cover every deployment fixture.
- GPT-OSS max. It is refused before any binding, so no request exists.

No new assertion failed against production, so no production defect or scope extension was needed.

## Commands and results

| Command | Result |
| --- | --- |
| `npx vitest run test/provider-profile-equivalence/task-6.1 test/profile-equivalence-e2e` | 4 files, 25 tests passed. |
| `node scripts/verify-profile-equivalence.mjs` | ok: 120 scenarios, 11 P1 rows, 194 tests, 45 files, no structural problem. |
| `node scripts/verify-profile-equivalence.mjs --run` | ok on the final test tree. It runs each referenced file once without retries: 1039 tests passed, 0 failed, 0 skipped, and every one of the 194 named tests passed. |
| `npm ci --ignore-scripts && npm run build && npm run typecheck && npm test` | Exit 0 on the final tree. 199 files passed and 10 skipped. 2672 tests passed and 27 skipped (the pre-existing environment-conditional suites). Run once, without retries. |

An earlier `--run` failed only because the matcher compared `%s` titles literally; it was fixed in `d372476`.

## Limitations

- No live provider, gateway or CLI was called. The Codex side is the repository's fake codex, and the Claude Code side is the scripted agent.
- The spawn case probes availability as the production per-kind command runners, as task 2.4's API test does. The slice runs every kind through one SubprocessRunner. The probe reads a `claude` file that is never executed.
- Equivalence remains off by default. This run stays in spawn mode, and none of its settings were changed.
