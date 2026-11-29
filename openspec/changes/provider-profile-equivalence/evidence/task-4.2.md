# Task 4.2 evidence: profile negotiation in the Claude workflow and the remote worker loop

GH-229. First attempt (branch task/GH-229/l1) on base ed53943, rebased onto 0c9bc1f; this launch (task/GH-229/l2) cherry-picked those eight commits onto base 835ee5c without conflicts and added the approved MCP scope extension. Launch l3 cherry-picked l2 onto base 1c1499e without conflicts and fixed a race in the MCP slice test. Documentation is in `docs/remote-profile-negotiation.md`.

## Implementation

| Area | Change |
| --- | --- |
| `src/worker/loop.ts` (remote loop) | **Profile.** The optional `ORCH_WORKER_EXECUTION_PROFILE` or `ORCH_WORKER_EXECUTION_PROFILE_FILE` is read by `executionProfileOf` and validated and digested with the daemon's `parseExecutionProfile`. A profile whose runner is outside `ORCH_WORKER_RUNNER` is refused. When the profile is set, each round previews (`POST /v1/claims/preview`). `planFromPreview` then picks the claim. |
| | **Claims.** A negotiated claim carries `executionProfile`, `claimKey` (24 random bytes per process), `graphRev` and `policyDigest`. An own `pendingBinding` or a `held` launch is repeated negotiated first, then exact on 409 `workerHoldsLaunch` or `negotiationUnavailable`. An exact candidate gets an exact claim with `runner: exactRunner`, named by task id when negotiation is available. |
| | **202 and 200.** A 202 is repeated with the identical body after `retryAfterMs`, bounded by `expiresAt` and `MAX_PENDING_REPEATS`. On a 200, `boundProfileMismatch` releases a binding whose runner or model is not in the profile, before any agent runs. One `profile-warning` line is printed per warning id, before `agent-start`. |
| | **Stop rule and fallbacks.** The loop stops on the preview's own verdict instead of `workByKind`. Each incompatible reason is logged once. An older daemon (the preview answers 404 without `preview: true`) gets one warning and the legacy path. |
| | **Task filter and omission.** `ORCH_WORKER_TASK` restricts the plan to its own task and is never replaced. A profile declaring `features.effortOmission` is refused at start when `ORCH_WORKER_COMMAND` would still send an effort (`templateEffortConflict`). |
| `hosts/claude-code/workflows/work.js` (Claude workflow) | **Profile.** Optional `args.executionProfile` (runner `claude-code`) plus `args.claimKey`; each loop appends `.<n>`. The script cannot make randomness, and a resumed run must reuse the key. A wrong runner, an empty inventory or a missing or short key starts no loop. |
| | **Claimer.** The negotiating claimer (still `claimModel`) previews, claims by the same rules, repeats a 202 at most 10 times via `wait`, and returns the binding's runner, model and warning. It takes its verdict and counts from the preview. |
| | **Worker.** The script checks the bound model against the inventory and releases on a mismatch (MCP `release` with `launchId` and `reason`). It logs the warning once, before the worker, and runs the worker agent with the claim's bound `model` and `effort`. Three consecutive `claim` verdicts with nothing claimed end a loop. Without a profile, the claimer prompt and schema are unchanged. |
| `src/operator/mcp-server.ts` (approved scope extension) | The operator MCP tool `claim` takes optional `executionProfile`, `claimKey`, `graphRev` and `policyDigest` and forwards them unchanged to `POST /v1/claims`; absent, the request body is byte-for-byte the legacy one (JSON drops undefined fields). Its description now says a negotiated claim may answer 202 `pending` with `retryAfterMs` and no token, and that a 200 carries `binding`. |
| `src/worker/http.ts` | No change was needed. Preview and claim use the existing client. |

Equivalence stays off by default. No run configuration was changed. Spawn, mixed and equivalence-off runs see only exact claims.

## Validation

### Tests

**`test/provider-profile-equivalence/task-4.2/remote-loop.test.ts`** runs a real daemon (slice harness, remote pull run, bare origin, scripted agent):

- **Claude source, Codex worker.** A Claude-source task under pull-equivalent is taken by a Codex-profile loop. The tests check:
  - `workByKind.codex` is 0;
  - the preview carries no key;
  - the claims include a 202, and every claim carries the same key and digest;
  - no status read happens before the claim;
  - exactly one warning, printed before `agent-start`, with the text `claude-code/claude-opus-5-5/high to codex/gpt-6.2-astra/high`;
  - the report is accepted and the launch is bound as codex/gpt-6.2-astra/high;
  - one `launch.claimed` and one `launch.profileBound`;
  - the key appears in no output or event.
- **Lost 200.** A 200 lost in transit is retried and gets the same launch: one claim, one binding, one warning.
- **Equivalence off.** A Codex profile never claims the Claude task and idle-exits on its own verdict, with no status reads and one `incompatible T1: runner-filter` line. A Claude profile then claims it with the exact body `{workerId, access, runner: "claude-code"}`, with no binding and no `negotiated` event field.
- **No profile.** No preview request and the legacy claim body.

**`test/worker/loop.test.ts`** gains 8 cases on a fake daemon:

- settings parsing and refusals;
- `planFromPreview` rules, including the task filter;
- a task-filtered loop's exact claim keeps `taskId: T7`;
- omission refused with `{effort}` or `{model}#high` templates, and accepted without them;
- `boundProfileMismatch` and `warningLine`, including an omitted effort;
- older daemon fallback;
- 202 repeats with an identical body every 1000 ms, stopping at expiry;
- mismatch release with no agent, and the held exact fallback.

**`test/host/claude-profile-negotiation.test.ts`** has 8 cases, running `work.js` with stub agents. They cover:

- legacy prompt unchanged without a profile;
- the claimer previews with the profile and the `<key>.1` key and runs on `claude-haiku-5-5`, while the workers run `claude-sonnet-5-5`/`high` from the claim;
- one warning, before the worker;
- per-loop keys, and a `claimModel` of opus does not leak into the worker;
- a mismatch is released, not worked;
- an exact claim keeps the legacy contract;
- an older daemon falls back to the legacy claimer;
- three unclaimed `claim` rounds end a negotiating loop (a launch resets the count; the legacy claimer is not bounded);
- a pending answer keeps polling;
- an invalid profile or key starts no loop.

**`test/slice/worker-tools.test.ts`** (MCP client against a real daemon) now also checks: the claim schema lists the four fields with only `workerId` required; `executionProfile` without `claimKey` is 400 `invalidNegotiation` (`field: claimKey`); `graphRev` alone and `policyDigest` alone are each 400 naming that field; with equivalence off a full negotiated claim is 409 `negotiationUnavailable` and registers no worker; after `start { profileEquivalence: pull-equivalent }` in that test daemon, a launch parked while off is 404 `nothingEligible` / `legacyLaunch`; once released and re-prepared, a Codex-profile claim with the preview's `graphRev` and `policyDigest` answers 202 `pending: true` for T2, with no token and not marked as an MCP error; repeating the identical call reaches 200 with `binding.target` codex/gpt-6.2-astra (and no brief, as `brief: false` asks), and that launch is released before the mode switch. The legacy claim steps of that test are unchanged.

The existing `test/host/work-loop.test.ts` (task 4.1's scope) passes unedited.

### Commands

| Command | Result |
| --- | --- |
| `npx vitest run test/provider-profile-equivalence/task-4.2/remote-loop.test.ts` | 4 passed |
| `npx vitest run test/worker/loop.test.ts test/host/claude-profile-negotiation.test.ts test/provider-profile-equivalence/task-4.2` | 37 + 8 + 4 passed |
| `npx vitest run test/host/work-loop.test.ts` (earlier commit; `work.js` legacy strings unchanged since) | 50 passed |
| `npm ci --ignore-scripts && npm run build && npm run typecheck && npm test` on l1 commit 62d4eec (first attempt), run once without retries | exit 0: 186 files passed, 9 skipped; 2312 tests passed, 21 skipped |
| The same check after rebasing onto main 0c9bc1f (tasks 4.1, 5.1 and 4.4 integrated), at l1 commit 4fe6e02, run once | exit 0: 190 files passed, 10 skipped; 2403 tests passed, 27 skipped |

| `npx vitest run test/slice/worker-tools.test.ts test/slice/operator-mcp.test.ts test/host/claude-profile-negotiation.test.ts` on l2 | 3 files, 26 tests passed |
| Full check on l2 at 9f19706, run once | exit 1: 1 failed (`test/slice/worker-tools.test.ts`; it had passed alone). The later `start { mode: spawn }` answered with mode still pull, consistent with `setMode` refusing while the new negotiated 202 left a binding pending. An earlier full run on 4786578 was cancelled, not failed, when the test changed. Fixed in f1e7a6c: the test repeats the identical claim to its 200 with `binding` and releases it |
| `npm ci --ignore-scripts && npm run build && npm run typecheck && npm test` on l2 at f1e7a6c (base 835ee5c), run once without retries | exit 0: 191 files passed, 10 skipped; 2426 tests passed, 27 skipped |
| Verifier check of l2 on main 1c1499e | exit 1: `worker-tools.test.ts` got 202 where it expected 404 `legacyLaunch`. The cause was a race: the release of T2 prepares it again asynchronously, and that re-park could land after the policy was turned on. Fixed in l3 (0a35236): the test waits until T2 is claimable again before it enables the policy |
| `npm ci --ignore-scripts && npm run build && npm run typecheck && npm test` on l3 (l2's commits cherry-picked onto 1c1499e, plus 0a35236), run once without retries | exit 0: 192 files passed, 10 skipped; 2442 tests passed, 27 skipped |

No live model calls were made.

## Limitations

- **Scope extension (approved).** The operator MCP tool `claim` (`src/operator/mcp-server.ts`) now takes and forwards the optional `executionProfile`, `claimKey`, `graphRev` and `policyDigest`; without them the body sent to `POST /v1/claims` is unchanged. `test/slice/worker-tools.test.ts` checks the schema (only `workerId` required) and that the daemon receives the fields: a profile without its key is 400 `invalidNegotiation` (`field: claimKey`), and with equivalence off a full negotiated claim is 409 `negotiationUnavailable` with no worker registered. The three-unclaimed-rounds bound stays as a guard against an older MCP server.
- **The workflow's claim key is visible in its transcript.** It is part of the args and the claimer prompts, the same exposure as the launch token in the worker prompt.
- **Remote claim key is per process.** A restarted remote loop cannot repeat a prior binding; it lapses or follows its lease.
- **Other tasks.** The OpenCode adapter carrying the bound options is task 4.4. Skills and READMEs are task 4.3.
