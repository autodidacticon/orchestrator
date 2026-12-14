# Task 3.4 evidence: binding completion, bounded retries, expiry and crash recovery

GitHub issue #224, branch `task/GH-224/l1`, base `b84c76f`. Recorded 2026-11-29. The state transitions are documented in `docs/negotiated-binding-lifecycle.md`.

## Implementation

### `src/launch/negotiation.ts`

New fields on `PendingBinding`:
- `promotion`: the durable intent, written before the worktree is touched.
- `failures`: the count, a `BindingFailureCode` and the time. It holds codes only, because the record is served with the 202.

New fields on `BoundBinding`:
- `deliveredAt`.
- `promotion` is now dropped.

`activeBinding` now also treats a reservation that is mid-promotion as reserved after its expiry. `unexpiredBinding` gates staging and completion.

New exports:
- `undelivered`;
- `BindingBackoff`, `targetKeyOf` and `backoffFor`;
- `BindingRollbackReason`;
- `BINDING_FAULT_POINTS` (nine points) and `BindingCrash`;
- `isBindingScratch`.

### `src/state/store.ts`

`Launch.bindingBackoff`, a document field with no schema change.

### `src/loop/orchestrator.ts`

**Completion.** The order is:
1. Digest check.
2. Gate, run before anything on disk changes.
3. Intent transaction.
4. Stale-file removal and renames.
5. Bind transaction. It requires an unexpired reservation with the same promotion.

A failed rename or a refused bind transaction runs `resetBindingArtifacts`: the source brief is restored first, then `artifacts` and `promotion` are cleared.

**Bounded retries.** Counted failures (`recordBindingFailure` or a counted reset) reach `prepareFailureLimit`, the existing key with default 3. Then `rollbackBinding('preparationFailed')` runs and adds a `bindingBackoff` entry for the target, for `leaseTtlMs`. `eligibilityFor` refuses a backed-off target with the reason `bindingBackoff`, so the claim, the reservation recheck and the preview all agree. Other targets and exact workers are unaffected.

**Expiry.** `settleNegotiatedBindings` rolls back expired reservations, and resets interrupted promotions, in every mode and even while paused or held. Staging and completion still run only in pull mode, not while paused or held. An exact claim that takes a lapsed reservation records `launch.bindingRolledBack` (`exactClaim`) and removes the staged files.

**Rollback** keeps the launch ID, token, attempts and task lease. It restores the source brief when a promotion was recorded or the brief on disk names a binding, then removes staged and temporary files.

**Recovery.** `recoverNegotiatedBindings()`:
- Expired reservations are rolled back.
- Unexpired reservations with staged, promoted or translated state are reset to reserved for the same worker.
- Launches with no reservation lose their scratch files and any translated brief.
- A lost worktree has only its record settled.

**Handover.**
- The owner's first 200 records `binding.deliveredAt`, with no event, before the answer is returned.
- `expireUndelivered` releases a bound launch whose token was never handed over (no `deliveredAt`, no agent call) through the uncharged `released` row with the end reason `bindingUndelivered`. The task is then prepared again with no attempt spent.

**Fault seam.**
- `Orchestrator.bindingFault` is the test hook: it throws `BindingCrash`, which the binding code never catches.
- With `ORCH_CRASH_AT` set to a point's name, the daemon exits with code 137.

### `src/loop/tick.ts`

- `expireUndelivered` is asked before `expireClaim`.
- An undelivered launch skips `checkTimeBudget` and `checkStuck`, both of which charge an attempt.

### `src/launch/recovery.ts`

- `recoverNegotiatedBindings` runs before the parked-launch loop.
- `expireUndelivered` runs before `expireClaim` for live claims whose lease expired.

### Outside the delta scope

- `src/crash.ts` and `src/config.ts` are unchanged. There is no new crash point in `CRASH_POINTS` and no new configuration key.
- `src/operator/routes.ts` and `src/launch/prepare.ts` were not needed.

## Decisions

- **Delivery is recorded before the 200 is written.** A crash between the two counts as handed over, and a later lapse spends the attempt. The reverse order could release a launch whose worker already holds the token, so a second launch could run concurrently. Exact claims behave the same way (`claim.afterRecord`).
- **Recovery resets an unexpired binding instead of resuming the bind directly.** Regenerating the artifacts is idempotent and goes through the same digest and gate as the first try.
- **Recovery is not counted as a failure; an in-process interrupted promotion is.**

## Tests: `test/provider-profile-equivalence/task-3.4/recovery.test.ts` (67 tests, no model calls)

### Crash matrix (54 tests)

The matrix covers 9 fault points × unexpired or expired at restart × SQLite, the journal over SQLite, and the journal over Postgres. Postgres ran.

The binding is driven as the daemon drives it: claim, stage, complete, then the owner's repeat. It stops with `BindingCrash`. The store is reopened and a fresh `Orchestrator` runs `recover()`.

Every case asserts:
- at most one `launch.claimed` and one `launch.profileBound`;
- no spawn;
- the store check (`b.check`).

**Before the bind** (`afterReserve`, `afterStageWrite`, `afterStageRecord`, `afterIntent`, `afterRemove`, `afterPromoteJson`, `afterPromote`):
- The same launch ID and token, `claimable`, the source runner, model and commit policy, and no `binding`.
- Attempts 0 and no `launch.claimed`.
- The brief on disk equals the source brief, and no staged or temporary file remains.

If unexpired at restart:
- The reservation is kept for its owner, with no artifacts and no promotion.
- The owner gets the same 202 with no token. A rival negotiator and an exact claimant get 409 with no token.
- One tick completes it: the owner gets 200 with the original token and the Codex brief, with exactly one claim and one `profileBound`, and attempts 0.

If expired at restart:
- One `bindingRolledBack` (`expired`).
- An exact claimant gets 200 with the source brief and no `binding` or `codex` block.

**After the bind:**
- Unexpired: the owner gets 200 with the same token and `deliveredAt` is set; a rival gets no token, an exact claim gets 404, and attempts stay 0.
- `afterBind` with the lease expired: the launch ends with `bindingUndelivered`, attempts 0, and no `failed` transition.
- `afterDeliver` with the lease expired: an ordinary `leaseExpired` that spends 1 attempt. This is the documented post-handover case.

### Expiry

- A worker disappears while the run is paused, after staging. The tick rolls the reservation back (`expired`, `staged: true`) and the staged files are removed, with attempts 0. A second Codex worker then reserves and completes the same launch.
- An exact claim after the lapse records `exactClaim` and removes the staged files.

### Interrupted promotion

- **Half-promoted (crash after the `brief.json` rename).** Past its expiry, an exact claim gets 409 `reserved`. The tick's rollback restores the source brief (`promoted: true, restored: true`), after which the exact claim gets 200 with no binding.
- **A rename fails part-way (a staged file deleted).** The source brief is restored, one failure is counted, `promotion` and `artifacts` are cleared, and the next tick completes the binding.

### Bounded retries

- **Three gate refusals** (`prepareFailureLimit: 3`): the counts go 1, 2, and at 3 the reservation is rolled back (`preparationFailed`) with the launch's token, attempts 0, no `profileBound`, no scratch files, and a `bindingBackoff` for `codex|gpt-6.2-astra||`.
  - The backoff survives a restart.
  - A named claim gets 409 `ineligible` with `bindingBackoff`. An unnamed claim gets 404 listing T1 as `bindingBackoff`, and the preview names it.
  - An exact claim gets 200.
- **The backoff lapses** after `leaseTtlMs`, and the next claim completes.
- **A missing worktree** counts as `worktreeMissing`, and the pending answer contains neither the worktree path nor the token (`pendingResponseProblems` is empty, and the preview is checked too). At the limit the reservation is rolled back with attempts 0.
- **Startup with a lost worktree:** the staged record is cleared (`bindingReset`, not counted) and the reservation is kept.

### Handover

- **Never claimed back:** a bound launch whose owner never repeats the claim is released at lease expiry (`bindingUndelivered`, attempts 0, no spawn), and a fresh exact launch is prepared.
- **Time budget and stuck checks:** with `maxLaunchMs` 20 s and `stuckFailAfterMs` 30 s, below the lease of 60 s, an undelivered launch is not failed by them. Its lease then releases it uncharged.
- **An agent heartbeat counts as a handover:** the later lapse is an ordinary `leaseExpired` that spends 1 attempt.
- **A remote launch interrupted after its intent:** after the restart, the row's `briefJson` is still the Claude brief and the intent is cleared. The tick then completes the binding with the Codex brief on the row.

### Mutation checks

Each was run on the task-3.4 file and reverted with `git checkout` from a commit:
1. Without the `recoverNegotiatedBindings` call in `recover`, the crash-matrix tests fail on all three backends. Every pre-bind point except `afterReserve`/unexpired fails, because that case has nothing to recover.
2. With `expireUndelivered` always returning false, 4 tests fail: `afterBind`/expired on each backend, plus the handover test.
3. With `activeBinding` ignoring `promotion`, the half-promoted test fails.
4. With `rollbackIfExhausted` disabled, the 3 bounded-retry tests fail.
5. Without the tick's `!undelivered(observed)` guard, the time-budget and stuck test fails.

## Validation

- `npx vitest run test/provider-profile-equivalence test/loop/negotiation.test.ts test/slice/negotiation-route.test.ts test/loop/claims-preview.test.ts test/loop/remote-brief.test.ts test/loop/remote-claim.test.ts test/loop/prepare.test.ts test/crash`, after the first implementation: 159 passed, so the 3.2 and 3.3 tests and the crash suite are unchanged.
- Full check (`npm ci --ignore-scripts && npm run build && npm run typecheck && npm test`), run once on 3087bc4 before the review fixes: exit 0. 177 files passed and 9 were skipped; 2202 tests passed and 21 were skipped.
- Final full check, after the review fixes: recorded in the task report.

## Limits

- Crashes are simulated in-process, with a thrown `BindingCrash` and a clean store `reopen` in a fresh orchestrator, not a killed daemon process.
  - The `ORCH_CRASH_AT` exit path for binding points is untested.
  - `test/crash` does not cover these points, because `CRASH_POINTS` (`src/crash.ts`, out of scope) is unchanged. Adding them there needs a scope extension.
- Other kinds' runner files removed during a promotion (for example a leftover `mcp.json`) are not restored on rollback. Nothing in the daemon writes them for a parked launch; the worker loop writes its own.
- The 3.5 mode-change guard is not implemented. Rollback of an expired reservation runs in every mode, so a mode change cannot strand one.
- Equivalence stays off by default, no configuration default changed, and the active run was not touched. No model was called.
