# Task 7.2 evidence: preserve negotiated claim recovery across policy changes (#241)

Review baseline: `2f529ed` (GH-211 v1, rejected). Launch base: `338182e`. Branch: `task/GH-241/l1`.

## The defect

The daemon's negotiated claim already answered its owner's repeat from the binding record before any run check
(`negotiatedClaim`: held record, then own reservation, then `checkNegotiation`). Discovery and planning did not:

- **`previewClaims`** (`src/loop/orchestrator.ts`) ran `checkNegotiation` before it located the worker's held launch or
  reservation. With the worker's target removed from `allowedTargets`, the owner's preview answered 409
  `disallowedTarget`. Both the local and the remote loop stop on a refused preview, and the Claude claimer returns
  an error. A direct negotiated retry by the owner still got 200.
- **Equivalence off or a mode change**: the preview answered 200 but said `claimWith: "exact"`. It also counted the
  worker's own reservation as someone else's (`reserved`, not `claimable`).
- **Local `claimPlan`** (`hosts/codex/bin/work.mjs`): with `negotiation.available: false` it turned a held launch into
  an exact claim. With `claimWith: "exact"` it ignored the worker's own `pendingBinding`. An exact claim for a
  negotiated record is refused with `claimNotOwned`, so the loop never continued its own binding. The lease then
  lapsed undelivered.
- Remote `planFromPreview` already put `pendingBinding` and `held` first. It was stranded only by the preview's 409.

The repro file named in the task (`/private/tmp/ppe-review-reclaim-repro.mjs`) was outside this worker's readable
paths, so it was not run. The scenarios were rebuilt from the task text as the tests below. Each test failed on the
launch-base sources (see "Before and after").

## What changed

- **`previewClaims`** separates recovery from new-claim eligibility. It now finds the worker's held launch and its own
  active reservation first.
  - **Recoverable record.** A negotiated record made for the same execution-profile digest is recoverable. When the
    negotiation check refuses (`disallowedTarget`, or `negotiationUnavailable` for equivalence off or a non-pull mode),
    the preview answers 200 with `negotiation: { available: false, code }` and
    `recovery: { claim: "negotiated", state: "held" | "pending", launchId, taskId, bindingId }`.
  - **Recovery-only preview.** Under a `disallowedTarget` refusal, the preview offers no new candidates: `eligible`
    is empty and the new-work preparing count is 0.
  - **Own reservation.** It counts as claimable whenever it is recoverable, and is no longer listed under `reserved`.
  - **Held exact launch.** It is recoverable too: the exact claim hands it back by worker id, and no profile policy
    governs that. The preview gives `held` and no `recovery`.
  - **Still refused.** The runner-filter check (400) still comes first, as in the claim. A worker with nothing to
    recover still gets 409 `disallowedTarget`. A changed profile digest is not recoverable: the preview refuses it,
    and the claim answers `profileChanged`.
  - **No secrets.** `recovery` holds only public ids. The preview still sends no token, brief, worktree or key.
- **Local `claimPlan`**: `recovery` or `pendingBinding` selects the negotiated claim first, whatever `claimWith` and
  `negotiation` say. The process's single claim key is reused. After a held-launch plan, an exact claim follows when
  the negotiated claim is refused with `workerHoldsLaunch`, `negotiationUnavailable` or `disallowedTarget`
  (`HELD_EXACT_CODES`). In that case `disallowedTarget` no longer stops the loop. This applies only to a held launch
  without `recovery`, which is an exact one.
- **Remote `planFromPreview`**: `recovery` selects the negotiated claim. Its existing `pendingBinding` and `held`
  rules are kept. The held-launch exact fallback also accepts `disallowedTarget`.
- **Claude workflow claimer** (`hosts/claude-code/workflows/work.js`, audited):
  - Rule (a) now reads "It has recovery, or pendingBinding, or held, … the negotiated claim (whatever
    negotiation.available and claimWith say)". It sends the loop's own key.
  - The exact fallback applies only to a held launch without `recovery`, and includes `disallowedTarget`.
  - Before this change, rule (a) already covered `pendingBinding` and `held`. The claimer was stranded only by the
    preview's 409.
- **Unchanged**: the claim's ownership checks (`ownershipRefusal`: credential and claim key, then profile digest),
  `negotiatedClaim`, the exact path, binding completion, and `setMode`, which still refuses a spawn path while a
  binding is pending.
- **Docs**: `docs/local-profile-negotiation.md` has the plan rule, the answers table and a new section, "Recovery
  across policy changes". `docs/remote-profile-negotiation.md` has the plan rule.

## Tests (`test/provider-profile-equivalence/task-7.2/`)

All of these use real SQLite and a real Orchestrator, with no provider calls.

- **`daemon.test.ts` (9 tests).** Each of {equivalence off, Codex target removed} is crossed with {pending 202, bound
  but not handed over, handed over with the 200 lost}. In each case:
  - The owner's preview is 200 with `recovery`, an empty `eligible` and verdict `claim`, and holds no token, key,
    credential or worktree.
  - `claimPlan` returns negotiated, and `planFromPreview` returns negotiated (with and without a task filter).
  - These get no token: another worker id, a wrong key, a wrong credential, the owner's exact claim, and an exact
    claim naming T1 from another worker. The wrong key and the owner's exact claim both get `claimNotOwned`.
  - A fresh worker's negotiated claim for T2 is refused with the code of the policy in force, and T2 stays unreserved.
  - The owner's repeat gets the same `bindingId`, launch and token. In the lost-200 case it is the same token as the
    lost answer.
  - The counts are unchanged: launches, reservations (1), bindings (1) and attempts.

  Also covered:
  - a changed profile, which is not recovered (`profileChanged`);
  - a mode change on a live binding, which keeps recovery, while `setMode('mixed')` is refused while a binding is
    pending;
  - a held exact launch after its target was narrowed away: the preview is 200 with `held` and no `recovery`, the
    negotiated claim gets `disallowedTarget`, and the exact claim returns the same launch. A worker with nothing held
    still gets 409.
- **`local-loop.test.ts` (6 tests).** The real `work.mjs` process with fake codex runs against a real daemon through a
  recording proxy, `loop-fixtures.ts`. The proxy changes the policy at the chosen moment and loses one answer (502),
  so the loop goes back through the preview. This covers the same six change × state cases. In each case:
  - T1 is done on one launch (attempt 1), by `cx-1`.
  - A preview after the change offered `recovery` with the state and `bindingId`.
  - Every claim was negotiated with one claim key.
  - There was one reservation, one binding, one `codex exec` and one warning.
  - The intruder's negotiated claim at the change got 409 with no token.
  - T2, the dependent Claude-source task, was never reserved, bound or claimed.
- **`remote-loop.test.ts` (6 tests).** `runWorkerLoop` (scripted agent, real remote clone and push) checks the same
  six cases with the same assertions, plus: every claim body carries `claimKey: KEY` and the profile digest, there is
  one `agent-start`, and the key appears in no output or event.
- **`claude-workflow.test.ts` (3 tests).**
  - The rendered claimer prompt has rule (a) for `recovery`, `pendingBinding` and `held`, ahead of rule (b), with the
    loop's key `<claimKey>.1` and the narrowed exact fallback.
  - For equivalence off and for the Claude target removed, rule (a) is applied as written to the real daemon previews
    of the pending and held states. The owner's negotiated claim continues (202, then 200 with the launch token).
  - The owner's exact claim and another loop's key or worker id get no launch. A worker with nothing to recover gets
    no `recovery`, and gets 409 when its target was removed.

### Before and after

The four task-7.2 files were run with the launch-base `src/loop/orchestrator.ts`, `hosts/codex/bin/work.mjs` and
`src/worker/loop.ts` checked out:

- `daemon.test.ts`: 8 of 9 failed. Only the `profileChanged` case passed, because it was unchanged behaviour.
- `local-loop.test.ts`: 6 of 6 failed.
  - Narrowed: the preview's 409 stopped the loop with T1 not done.
  - Policy off: the loop never continued its binding, and the test timed out.
- `remote-loop.test.ts`: 6 of 6 failed.
  - Narrowed: the preview's 409 kept the loop from claiming, and the test timed out.
  - Policy off: the remote loop already recovered the claim. These failed only on the new `recovery` assertion,
    which matches the task's note that `planFromPreview` already kept held retries.

With the change, all 24 pass.

## Runs

- Focused: the task-7.2 suites, 24 tests, all passed.
- Existing related suites, all green after the change (119 tests):
  - `test/loop/claims-preview.test.ts`
  - `test/loop/negotiation.test.ts`
  - `test/worker/loop.test.ts`
  - `test/provider-profile-equivalence/task-3.2`
  - `test/provider-profile-equivalence/task-4.1` (including the `claimPlan` table in `fake-daemon.test.ts`, which is
    unchanged: legacy-shaped input without `recovery` keeps its old plan)
  - `test/provider-profile-equivalence/task-4.2`
- `npm run build` and `npm run typecheck` are clean.
- The full check, `npm ci --ignore-scripts && npm run build && npm run typecheck && npm test`, exited 0 at `3518d01`
  (launch base `338182e`): 207 files passed and 10 skipped; 2757 tests passed and 28 skipped. The branch was then
  rebased onto main `ce2831b` (GH-242's test-only changes) and the check was run again before the report.

## Limitations

- **Process restart.** A restarted local `work.mjs` process has a new claim key, so it cannot recover a binding the
  old process held. This is unchanged and intended: the key is the ownership proof. The launch's lease lapses as
  before, and an undelivered one spends no attempt.
- **Out of scope.** No delta spec or acceptance-manifest entry was added: those files are outside the 7.2 scope.
  `docs/claims-preview.md` and the pull-runner delta "Worker-specific claim preview" should gain the `recovery` field
  and the recovery-only 200. Owner: the coordinator or task 7.4.
- **Claude claimer.** It is an agent that follows the prompt. The test checks the rendered prompt and applies its rule
  to real previews. It does not run a model.
