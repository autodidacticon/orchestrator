# Task 3.1 evidence: negotiated claim validation and the pending-binding record

GitHub issue #220, branch `task/GH-220/l1`, base `46de115`. Recorded 2026-11-28.

## Implementation

### `src/launch/negotiation.ts` (new, pure)

**`parseNegotiation(fields)`** validates the negotiation fields of `POST /v1/claims` together. Every refusal is a 400 with code `invalidNegotiation` and the `field` it names.
- A request with neither `executionProfile` nor `claimKey` keeps the exact path. `graphRev` or `policyDigest` sent alone is refused.
- Each of `executionProfile` and `claimKey` requires the other.
- `claimKey` must be 16 to 256 characters, the verify-claim bounds, with no surrounding whitespace. Only its SHA-256 hex (`keyHash`) is kept.
- `executionProfile.protocol` must be 1. The answer lists the supported protocols.
- The profile goes through the 1.1 `parseExecutionProfile`. That refuses invalid identities: an entry of another runner, unsafe or traversal model IDs, a gateway entry without its endpoint-policy digest, an empty inventory, unknown fields, and a sent `digest` that does not match the profile's content digest.
- `graphRev` and `policyDigest` are optional revision strings: what the worker's preview saw.

**`checkNegotiation(request, context)`** checks a valid request against the run, in this order. None of the checks reads a launch for handover or writes anything.
1. **Runner filter.** The profile's runner must be inside the request's `runner` filter (400 `invalidNegotiation`, field `executionProfile.runner`).
2. **Mode.** The run must be in pull mode and `runner.profileEquivalence.mode` must be `pull-equivalent`. Otherwise the answer is 409 `negotiationUnavailable`, naming `mode` or `policyMode`. Mixed and spawn stay exact-only, as design §1 requires.
3. **Revisions.** A sent `graphRev` other than the graph in force is 409 `staleGraph`. A sent `policyDigest` other than the effective policy's digest is 409 `stalePolicy`. The effective policy includes durable overrides. Each answer carries the current value.
4. **Allowed targets.** Each inventory entry is authorized on its own by route (runner, serving provider, endpoint policy) and author. One that `allowedTargets` does not cover is 409 `disallowedTarget`, field `executionProfile.inventory.<i>`. One allowed author behind OpenRouter never authorizes another, and an inventory can narrow the run's targets but never widen them. This follows the pull-runner scenario "Worker cannot widen its allowed targets" literally: the whole claim is refused, not just that entry.

**`PendingBinding`** is the durable reservation record. Its fields:
- `state: 'pending'` and `bindingId` (the retry receipt);
- the worker: `workerId`, `attachment`, `access`, `keyHash`, `protocol`, `executionProfileDigest`;
- the profiles: `outcome` (`exact` or `translated`), `source`, and `target` (the effective profile plus the target runner's `commitPolicy`; `effort` may be `null` for an omission binding);
- the rules: `ruleId`, `effortRuleId`, and `warning`;
- the revisions: `matrix`, `matrixDigest`, `policyDigest`, `graphRev`;
- the times: `reservedAt` and `expiresAt`.

Three helpers go with it:
- `pendingBindingFor` builds the record from the 1.3 resolver's result. Only `translated`, or `exact` with basis `matching-worker`, yields one.
- `activeBinding` is a pending record that has not expired.
- `publicBinding` drops `keyHash`.

### Launch documents (`src/state/store.ts`)

`Launch.pendingBinding?: PendingBinding` is a field on the launch document, not a new `LaunchStatus`. The SQLite store keeps documents as JSON. The journal ships them as row upserts, and Postgres keeps them in `doc jsonb`. All three therefore carry the record with no schema change. A row without the field is not reserved, so old rows load unchanged.

### Claim path (`src/operator/routes.ts`, `src/loop/orchestrator.ts`, `src/loop/tick.ts`)

- **Route.** The claims route passes `executionProfile`, `claimKey`, `graphRev` and `policyDigest` through only when one is present. The `operator.claim` event records `negotiated: true` and never the key or the profile.
- **Order of checks.** `claim()` first runs its existing checks: access (wrong access is still 409 with `access` and `runAccess`), attachment, native, workerId, and runner kinds. It then runs `parseNegotiation` and `checkNegotiation`. All of these come before the lookup of a held launch and before any write.
- **`negotiatedClaim`, after validation:**
  - **A worker that holds a live launch** gets 409 `workerHoldsLaunch`, with no token. Negotiated re-claims of completed bindings belong to 3.2.
  - **A worker's own pending reservation:**
    - the same key and profile digest get the same receipt (202, `repeated: true`);
    - another key gets 409 `claimNotOwned`;
    - another profile digest gets 409 `profileChanged`.

    These are the minimal pending-state checks that keep one worker from reserving two launches. Full idempotency, including completed bindings and the matrix-changed retry, is 3.2's.
  - **Choosing a launch.** A named task, or the oldest parked launch, that is unreserved and still owned by its running task. The 1.3 `resolveProfile` resolves it with:
    - the task's effective payload;
    - the kind leaves confirmed as the pull-mode profile hold confirms them;
    - the effective policy and its digests;
    - the launch ID as the binding key.

    An ineligible named task is 409 `ineligible`, with the resolver's `reason` and `detail`. With no eligible launch, the answer is 404 `nothingEligible`, listing `incompatible` launches and reasons, and nothing changes.
  - **The reservation** is one store transaction. It rechecks that the launch is still `claimable`, unreserved, and owned by its task. It then writes `pendingBinding` on the document and appends `launch.bindingReserved`, whose payload is `publicBinding`. The launch status, worker, entry, lease, and attempt are untouched.
  - **The answer** is 202 with `pending`, `launchId`, `taskId`, `workerId`, `bindingId`, `expiresAt`, `retryAfterMs` and the public binding. It carries no token, brief, environment, or claim-key hash.
- **Exclusion while a reservation stands** (pending and unexpired):
  - the exact oldest-first claim skips the launch;
  - an exact named claim gets 409 `reserved`, and so does a negotiated named claim by another worker;
  - the spawn pass (`spawnDueLaunches`) skips it inside its read-and-move transaction.
- **Expiry.** `expiresAt` is `reservedAt + leaseTtlMs`. Past it, the record no longer excludes anything (a lazy rollback). An exact claim that then takes the launch clears the stale record. Proper rollback, recovery, and bounded preparation are 3.4's.

### Scope decisions

1. **Negotiation requires pull mode and `pull-equivalent`.**
   - Off, spawn, and mixed answer `negotiationUnavailable`, and nothing changes. A modern worker then claims without the fields and gets exact work.
   - Equivalence stays off by default, so with no configuration every negotiated request is refused and no exact path changes.
   - Task 4.1/4.2 loops should fall back to a legacy claim on this code.
2. **A completed binding does not exist yet.** A reservation is answered 202 and stays pending until it expires. Rebuilding artifacts (3.3), completing to live with a lease and a token (3.4), and guarding mode changes (3.5) are later tasks. 3.2 owns exclusive racing, claim-key idempotency for completed bindings, and the M6 worker-claim-key reconciliation.
3. **Request field names.** The previewed revisions arrive as top-level `graphRev` and `policyDigest`. Preview (2.3) should return the same names.
4. **No new crash point.** Crash injection around the reservation is 3.4's.
5. **Preview must share the check.** Preview (2.3) must call `checkNegotiation` as well as `resolveProfile`. Otherwise it would report work that the stricter whole-claim `disallowedTarget` refusal turns down.
6. **Atomicity depends on no `await`.** `negotiatedClaim` is synchronous. Its mode, graph and policy checks are atomic with the reservation transaction only because nothing awaits in between. A code comment records this for 3.2.
7. **Counts still include reserved launches.** `status().claimable` and `workByKind` still count a reserved launch, so a legacy loop can see work and get a 404 until the reservation expires. Worker-specific verdicts are 2.3's and 4.x's.

## Tests (deterministic, no model calls)

- **`test/loop/negotiation.test.ts`, 25 tests.**
  - **Pure protocol:**
    - the fields travel together;
    - malformed keys, protocols and identities, digest mismatch, unknown fields, and a bad revision are each refused, naming the field;
    - the key is never kept;
    - check order: runner filter, mode gate (mixed, spawn, off), stale graph, stale policy, and disallowed target, including Kimi behind OpenRouter when only DeepSeek is allowed and a Codex profile under a Claude-only policy.
  - **On `SqliteStore`, `JournaledStore` over a SQLite sink, and `JournaledStore` over `PgSink`** (Postgres ran here):
    - **Refusals before reservation.** Invalid identity, bad digest, missing key, runner filter, stale graph, stale policy, disallowed target, wrong access, policy off, and mixed mode each leave every launch row, every entry, and the event sequence deep-equal to before.
    - **A reservation.** A Claude source becomes a Codex `gpt-6.2-astra` target with daemon commit policy. The 202 carries no token, key, or key hash. The launch stays claimable, and the entries are unchanged. The event equals the public record. After a restart the record reloads unchanged, and the sink equals the image.
    - **Repeats.** The same key and profile get the same receipt. Another key gets `claimNotOwned`, and another profile gets `profileChanged`. A legacy request naming the worker gets `reserved` and no token. Another negotiating worker gets `reserved`. A legacy worker takes the other launch. After expiry an exact claim takes it and the record is cleared.
    - **Spawn pass.** In mixed mode with a 1000 ms claim window, T2 is spawned after the window, while the reserved T1 stays `claimable` with its record. Mutation check: with the `activeBinding` guard in `spawnDueLaunches` disabled, this test fails on all three backends. It passes with the guard restored.
    - **Eligibility.** A matching Claude worker binds exactly, with no warning. A Luna-only Codex worker gets `ineligible` for a named task and 404 `nothingEligible` with reasons, and no reservation is written.
    - **Round trip.** An omission record (`effort: null`, `effortAction: omit`) survives a restart unchanged. A row without the field loads without it, and clearing it removes the key.
- **`test/slice/negotiation-route.test.ts`, 1 test, over the real HTTP API.**
  - A malformed request gets 400 naming `executionProfile`.
  - A 202 reservation carries no token.
  - Neither the `operator.claim` events nor `launch.bindingReserved` contain the claim key or its hash.
  - An exact claim without the fields still gets the other launch with its token, and its event has no `negotiated` flag.

## Validation

- `npx vitest run test/loop/negotiation.test.ts test/slice/negotiation-route.test.ts`: 26 passed (Postgres backend included).
- Check command `npm ci --ignore-scripts && npm run build && npm run typecheck && npm test`, first run, no retries: exit 0. 170 test files passed and 9 were skipped; 2047 tests passed and 21 were skipped. After the spawn-pass test was added, the second full run also exited 0: 170 test files passed and 9 were skipped; 2050 tests passed and 21 were skipped.

Equivalence stays off. No live model call was made, and the active run's runner and policy are unchanged.
