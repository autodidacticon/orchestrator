# Negotiated binding lifecycle

Provider-profile-equivalence task 3.4. This document covers how a negotiated pull binding completes, retries, expires and recovers after a crash. Reservation and ownership are described in task 3.2, and artifact rebuilding in `docs/negotiated-claim-artifacts.md` (task 3.3). Everything here applies only when `runner.profileEquivalence.mode` is `pull-equivalent`, which is off by default. Exact, spawn and mixed launches never carry these records.

## States

A negotiated binding lives on its launch row:

| State | Row | Durable record |
| --- | --- | --- |
| **reserved** | `claimable` | `pendingBinding` (worker, claim-key and credential hashes, profile digest, target, `expiresAt`) |
| **staged** | `claimable` | `pendingBinding.artifacts` (revision, digest, staged file names; no content) |
| **promoting** | `claimable` | `pendingBinding.promotion` (`{ revision, at }`), written before the worktree is touched |
| **bound** | `live` | `binding` (frozen record), target runner/model/effort/commit policy, worker, task lease |
| **delivered** | `live` | `binding.deliveredAt`, set on the owner's first 200 |

`pendingBinding.failures` counts the reservation's failed preparation tries. It holds only the count, the time, and a stable `BindingFailureCode`:

- `worktreeMissing`
- `stageFailed`
- `stagedUnreadable`
- `digestMismatch`
- `gateRefused`
- `promotionFailed`
- `promotionInterrupted`
- `settleFailed`

The record is served with the 202 receipt, so the detail (paths, error text) goes only to the log and to the `launch.bindingFailed` and `launch.bindingReset` events.

`Launch.bindingBackoff` lists targets that are temporarily refused for this launch.

**Delivery order.** `deliveredAt` is recorded before the 200 is written. A crash between the two therefore counts as handed over, and a lapse after it spends the attempt. The other order is worse: if the 200 went out and the record did not, the launch could be released while its worker holds the token, and a second launch would then run beside it. Exact claims work the same way (`claim.afterRecord`).

**Undelivered launches.** An undelivered bound launch is not subject to the time-budget or stuck checks, because no agent has run. Only its lease bounds it.

The reservation lifetime is `leaseTtlMs`, measured from the reservation.

**Exclusion.** While a binding is *reserved*, *staged* or *promoting*, no exact claim, no other negotiated claim and no spawn pass takes the launch (`activeBinding`):
- A *reserved* or *staged* binding excludes them only until `expiresAt`.
- A *promoting* binding excludes them whatever its expiry, because the brief on disk may already be the target's.

## Transitions

| From | Event | To | Record |
| --- | --- | --- | --- |
| parked | negotiated claim passes the reservation transaction | reserved | `launch.bindingReserved`; the answer is 202 |
| reserved | tick stages the target brief under staged names, then records the digest | staged | `launch.bindingStaged` |
| staged | the gate passes; the intent transaction | promoting | (row field) |
| promoting | stale runner files removed, staged brief renamed into place, bind transaction | bound | `launch.profileBound`, `launch.claimed` |
| bound | the owner repeats the claim, gets 200 with the token | delivered | (row field, no event) |
| reserved / staged | counted failure below `prepareFailureLimit` | same | `launch.bindingFailed` (gate refusal, staging error, missing worktree) |
| staged / promoting | digest mismatch, unreadable staged file, failed rename, refused bind transaction | reserved | `launch.bindingReset`: the source brief is restored first, then `artifacts` and `promotion` are cleared |
| reserved / staged / promoting | `failures.count` reaches `prepareFailureLimit` | parked | `launch.bindingRolledBack` (`preparationFailed`) plus a `bindingBackoff` entry for the target, kept for `leaseTtlMs` |
| reserved / staged / promoting | `expiresAt` passes, checked by the tick in every mode, paused or not | parked | `launch.bindingRolledBack` (`expired`) |
| reserved / staged, expired | an exact claim takes the launch | live (exact) | `launch.bindingRolledBack` (`exactClaim`); staged files removed |
| bound, not delivered | the lease lapses with no agent call | ended | `launch.released` (`bindingUndelivered`) through the uncharged `released` row; the task is prepared again |
| delivered | the lease lapses | ended | the ordinary `expireClaim` (kept release with progress, failed attempt without) |

**What a rollback leaves unchanged.** It never ends the launch or changes the task, so the launch ID, token, attempts and task lease all stay. It restores the source brief when a promotion was recorded or the brief on disk names a binding. It removes staged briefs and temporary files, then clears `pendingBinding` in one transaction. No model ran, so no attempt is spent and no work is destroyed.

**Retry budget.** The bound on preparation retries is the existing `prepareFailureLimit` (default 3). There is no new configuration key.

**The backoff.** It applies to the claim, to the reservation recheck and to the preview, all through `eligibilityFor`, with the reason `bindingBackoff`. A worker's poll therefore cannot reserve, fail and roll back in a tight loop. Other targets and exact workers are unaffected.

## Crash recovery

`recover()` calls `recoverNegotiatedBindings()` before parked launches are inspected or prepared again, and before the first tick. No completion is in flight after a restart, so the durable record alone decides what happens:

- **Expired reservation:** rolled back as above.
- **Unexpired reservation that has anything staged or promoted, or a translated brief on disk:** reset to *reserved*. The source brief is restored and the staged files are removed. The same worker keeps its receipt, and the tick stages and completes the binding again.
- **Parked launch with no reservation:** any staged leftovers are removed, and a translated brief on disk is replaced by the source brief.
- **Lost worktree:** only the record is settled. Recovery prepares the worktree again from the row, which writes the source brief.
- **Bound launch:** handled by the ordinary live-claim recovery. An expired lease on a launch whose token was never delivered is released without spending an attempt.

## Crash points

`BINDING_FAULT_POINTS` (`src/launch/negotiation.ts`) are, in order:

1. `afterReserve`
2. `afterStageWrite`
3. `afterStageRecord`
4. `afterIntent`
5. `afterRemove`
6. `afterPromoteJson`
7. `afterPromote`
8. `afterBind`
9. `afterDeliver`

Each is prefixed with `binding.`. `Orchestrator.bindingFault` is a test hook: when it returns true, `BindingCrash` is thrown, and the binding code never catches it. Without a hook, setting `ORCH_CRASH_AT` to a point's name exits the daemon with code 137, as `src/crash.ts` does. These points are not part of `CRASH_POINTS`.

What a crash leaves, and what recovery does with it:

| Crash after | Left on disk / in the store | Restart, unexpired | Restart, expired |
| --- | --- | --- | --- |
| `afterReserve` | reservation, no files; the worker never saw the 202 | kept; the retry gets the same 202 | rolled back |
| `afterStageWrite` | staged files with no record | staged files removed; restaged | rolled back, files removed |
| `afterStageRecord` | staged files and their record | reset; restaged | rolled back |
| `afterIntent` | promotion intent, nothing touched | reset; restaged | rolled back |
| `afterRemove` / `afterPromoteJson` / `afterPromote` | intent; stale files gone; brief partly or fully promoted | source brief restored, reset, completed again | source brief restored, rolled back |
| `afterBind` | bound row, token never served | the owner's retry gets 200 | released, no attempt |
| `afterDeliver` | delivered | owner continues | ordinary lease expiry |

In every case there is at most one `launch.claimed` and one `launch.profileBound` per launch, no spawn, and no attempt spent before the token is handed over.
