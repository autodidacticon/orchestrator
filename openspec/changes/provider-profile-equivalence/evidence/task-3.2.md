# Task 3.2 evidence: exclusive reservation and negotiated-claim idempotency

GitHub issue #222, branch `task/GH-222/l1`, base `0f70ffd`. Recorded 2026-11-29.

## Implementation

### `src/launch/negotiation.ts`

- **`PendingBinding.credentialHash`** (optional): the SHA-256 hex of the bearer credential the reserving request presented. Laptop mode presents none, and then no hash is stored: `credentialHashOf('')` is undefined, so `''` is never hashed.
- **`BoundBinding`** is the reservation frozen at its first successful claim. Its fields are `state: 'bound'` and `boundAt`, with no `expiresAt`, and it keeps both hashes. **`completeBinding(pending, now)`** builds it.
- **`ownershipRefusal(record, request, credentialHash, launch)`** checks a repeat in this order:
  1. The credential and the claim key. Both use constant-time comparison, and a mismatch on either gets the same 409 `claimNotOwned` with the same message, so a caller cannot tell which secret was wrong.
  2. The execution-profile digest. A different digest gets 409 `profileChanged` (route, endpoint-policy, quantization and adapter changes all change the digest).
  - Comparison rule: both credential hashes absent counts as a match; one absent refuses.
- **`negotiatedRecord(launch)`** returns `binding ?? pendingBinding`. A live row carrying either one is negotiated-owned, so the check fails closed even if a later completion step left the reservation record on the row.
- **`checkRunnerFilter`** is split out of `checkNegotiation`, which still calls it first.
- **`publicBinding`** now drops `credentialHash` as well as `keyHash`.

### `src/state/store.ts`

`Launch.binding?: BoundBinding` is a field on the document, like `pendingBinding`. SQLite, the journal and Postgres carry it with no schema change, and a test reloads it unchanged after a restart on all three.

### `src/operator/routes.ts`

`POST /v1/claims` passes `bearerOf(req)` as `credential`, but only for a negotiated request. It travels beside `args` and is added after the `operator.claim` event is appended, so it never reaches the event.

### `src/loop/orchestrator.ts`

**`claim()`, exact (legacy-shaped) path.** A worker ID that holds a negotiated-owned live launch, or an active reservation, gets 409 `claimNotOwned`. The answer carries no token and nothing is written, whether or not `taskId` or `runner` is sent. Exact launches keep their per-worker-ID idempotency unchanged. The exact grant now rechecks inside its transaction that the launch is still `claimable` and unreserved; if not, it returns 409 `reserved`.

**`negotiatedClaim()`, now async.** It runs in this order:
1. Native requests are refused, then the runner filter is checked.
2. **Bound repeat.** If the worker's held live launch carries a negotiated record:
   - `ownershipRefusal` runs;
   - a different `taskId` gets 409 `workerHoldsLaunch`;
   - otherwise the answer is 200: the existing `claimResponse(held, repeated: true)` plus `binding: publicBinding(record)`.

   The matrix is never resolved again, and this happens before the mode, revision and target checks. A matching retry therefore gets the same binding after the policy changes, or even after it is switched off.
3. **Pending repeat.** The worker's own active reservation runs `ownershipRefusal`. If that passes, the answer is the same 202 receipt.
4. **Fresh request.** `checkNegotiation` runs. A worker that holds an exact launch then gets `workerHoldsLaunch`, so 3.1's order is kept and `negotiationUnavailable` still comes first when the policy is off. Then the launch is chosen and reserved.

**Reservation transaction.** `reservationRecheck` runs inside it and reads everything from the store again. It refuses, with the matching code, if any of these changed:
- the mode, the policy, or the policy and graph revisions;
- the launch is no longer `claimable`, now has an active reservation, or is no longer owned by its task;
- the worker now holds a live launch or another reservation;
- the launch is no longer eligible with the same target.

Nothing awaits between choosing the launch and this transaction. Only the bound-repeat branch awaits, to read the brief, and it writes nothing.

## Reconciliation with M6 GH-34-p3 (worker claim key)

**State found.**
- `openspec/changes/m6-authentication/proposal.md:34` lists "binding a repeated worker claim (`/v1/claims`, idempotent per worker id) to a key" as a follow-up that has not been implemented.
- No branch or commit implements p3. `git branch -a --list '*34*'` shows `task/GH-34/l1` and `task/GH-34/l2`, which hold the M6 authentication change itself (route classes, verify claim key) and not p3. `git log --all -S claimKey -- src/loop src/operator/routes.ts src/worker` finds only the provider-profile-equivalence 2.3 and 3.1 commits.
- The M6 verify-claim key (`src/verify/claims.ts`) is implemented and is the pattern followed here:
  - a key of 16 to 256 characters;
  - only its SHA-256 hash is stored;
  - 409 `claimNotOwned` with no token and nothing written;
  - constant-time comparison through the `src/agent/auth.ts` primitives.

**What this task does and does not take on.**
- This task adopts M6's code, `claimNotOwned`, and its bounds (`CLAIM_KEY_MIN`/`CLAIM_KEY_MAX`) for **negotiated** bindings only.
- It does not accept p3. Exact launches remain idempotent per worker ID, as the "Idempotent re-claim" scenario requires with equivalence off.
- When p3 lands, it can reuse `ownershipRefusal`/`sameKey` for exact launches. The negotiated rule here is then the stricter case, so there is nothing to undo.

**Credential binding today.** The worker class has one static token (`ORCH_WORKER_TOKEN`). The credential binding therefore distinguishes:
- auth on versus auth off;
- token rotation, where a binding reserved under the old token is refused under the new one.

It becomes per-worker when per-worker credentials exist. Over HTTP, any token other than the worker token gets 401 before `claim()` runs, so the wrong-credential case is tested at the orchestrator level.

## Scope notes and limits

- **No production path writes `Launch.binding` yet.** Completion (artifacts, then live with the lease) is tasks 3.3 and 3.4. The tests reach the bound state with a `complete()` helper that writes exactly the contract 3.4 must follow, in one transaction:
  - `binding: completeBinding(pending, now)`;
  - `pendingBinding` cleared;
  - `status: 'live'` with `worker.id = pending.workerId`;
  - the task's lease set.
- **Nothing clears `Launch.binding`, and nothing needs to.** A launch row never goes from `live` back to `claimable`. Only `parkLaunch` (`src/launch/launch.ts`) sets `claimable`, and it is called only for a freshly prepared launch, from `startLaunch` and `src/launch/prepare.ts`. A release or retry makes a new launch row. A leftover `binding` therefore cannot reach a later exact claimant.
- **Follow-up for 4.x.** An exact (legacy) preview for a worker ID that holds a reservation still lists exact work, but the claim now answers `claimNotOwned`. The worker loops should claim with their key once they have reserved.
- **Graph-revision recheck.** The reservation transaction rechecks the graph revision, but no test covers a graph change landing between the choice and the write. Mode and policy changes there are tested.
- The bound repeat answers with the launch's current artifacts, through the existing `claimResponse`. Rebuilding target-specific artifacts is 3.3's job.
- Equivalence stays off by default, and no configuration default changed. The active run's runner and policy are untouched. No model call was made.

## Tests (deterministic, no model calls)

**`test/provider-profile-equivalence/task-3.2/binding.test.ts`, 26 tests.** Two pure tests, then eight tests on each of SqliteStore, JournaledStore over a SQLite sink, and JournaledStore over Postgres (Postgres ran).

- **Pure ownership rule.**
  - A credential mismatch and a key mismatch give the identical 409 `claimNotOwned`.
  - A different profile digest gives `profileChanged`.
  - The comparison follows the absent/present rule, and `''` is never hashed.
- **Two providers race.**
  - A Claude worker and a Codex worker claim T1 concurrently (`Promise.all`). One gets 202 and the other 409 `reserved` with no token. There is one `launch.bindingReserved` event.
  - After completion, the launch is live for the winner only, with the reserved target, and the loser gets `notClaimable`.
- **Deterministic interleave.**
  - A hook runs the Codex worker's whole claim between the Claude worker's choice and its transaction. Codex wins and Claude gets 409 `reserved`, with one event.
  - An exact claimant interleaved the same way against a negotiated reservation is refused by the exact grant's new recheck: 409 `reserved`, no token.
  - Changes landing between the choice and the transaction are refused by the recheck, and no reservation is written:
    - the policy switched off: `negotiationUnavailable`;
    - the policy replaced, so its digest changed: `stalePolicy`;
    - the run mode set to mixed: `negotiationUnavailable`.
- **Changed profile.** In both the pending and the bound state, the answer is 409 `profileChanged`. Launches, entries and the event log are deep-equal before and after.
- **Legacy impersonation.** In both the pending and the bound state, six attempts get 409 `claimNotOwned`, no token in the body, and no change:
  - `workerId` alone;
  - `workerId` with `taskId`;
  - `workerId` with `runner`;
  - the wrong key;
  - the wrong credential;
  - no credential.

  The owner then gets 200 `repeated: true` with its token and a public binding that has neither hash.
- **Matrix changes between retries.**
  - The policy is replaced so that Codex is no longer allowed, and a fresh Codex negotiation gets `disallowedTarget`.
  - The owner's pending retry gets the same receipt.
  - The owner's bound retry gets the original `bindingId`, `target`, `warning.id` and `policyDigest`, and its token, and appends no event.
  - With the policy then switched off, the owner still gets 200.
- **Exact contracts.**
  - Exact re-claims by worker ID still return `repeated: true` with the same token.
  - A worker holding an exact launch gets `workerHoldsLaunch` when it negotiates, and `negotiationUnavailable` first when the policy is off.
- **One reservation per worker, and the bound record on restart.**
  - A second named negotiation by the same worker gets `workerHoldsLaunch`, and there is only one reservation.
  - After a restart the bound record reloads equal to the one written, and the journal sink and Postgres equal the image.

**`test/provider-profile-equivalence/task-3.2/route.test.ts`, 1 test, over the real HTTP API with worker and operator tokens.**
- The reservation records `credentialHashOf(workerToken)`.
- A legacy `{ workerId }` claim with the valid worker token gets 409 `claimNotOwned`. It appends nothing except the route's own `operator.claim` audit event and leaves the reservation unchanged.
- None of these appears in the claim answers, `/v1/claims/preview`, `/v1/status` or any event: the claim key, the worker token, the key hash, the credential hash, or (before ownership is proven) the launch token.
- After completion, the owner's repeat gets its token.
- After completion, a preview naming the bound worker ID, with or without its profile, contains neither hash nor the launch token. The status after completion contains no launch token either.

**`test/loop/negotiation.test.ts`, updated.** In 3.1's test, a legacy request naming the reserving worker now expects `claimNotOwned` instead of `reserved`. It is still refused with no token, and the test still checks that nothing changed.

**Mutation checks**, each run on `binding.test.ts` and reverted afterwards:
1. With the reservation recheck disabled (`reservationRecheck` returns early), the interleave test fails on all three backends.
2. With the legacy `claimNotOwned` guard removed, the impersonation test fails on all three ("pending: workerId alone: expected 200 to be 409").
3. With the exact grant's recheck removed, the interleave test fails on all three.

## Validation

- `npx vitest run test/provider-profile-equivalence/task-3.2`: 27 passed (Postgres backend included).
- `npx vitest run test/loop/negotiation.test.ts test/slice/negotiation-route.test.ts test/loop/claims-preview.test.ts test/loop/remote-claim.test.ts`: 46 passed after the one assertion update.
- Check command `npm ci --ignore-scripts && npm run build && npm run typecheck && npm test`, no retries:
  - First run, on commit ab9dff0: exit 0. 175 test files passed and 9 were skipped; 2119 tests passed and 21 were skipped.
  - Second run, after the extra tests: exit 0. 175 test files passed and 9 were skipped; 2122 tests passed and 21 were skipped (commit d97de97).
