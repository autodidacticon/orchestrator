# Task 2.3: worker-specific claims preview

GH-221, branch `task/GH-221/l1`.

## What was built

- **Route.** `POST /v1/claims/preview` (`src/operator/routes.ts`) is a worker-class route, like `POST /v1/claims`.
  `isWorkerRoute` in `src/agent/auth.ts` lists it, so clients send `ORCH_WORKER_TOKEN` on it. With auth on, the operator
  token is refused (401). A `claimKey` in the body is refused with 400: the preview takes no secret.
- **Operator tool.** `claims_preview` (`src/operator/mcp-server.ts`) is a worker tool. It neither registers nor sends an
  attachment.
- **`Orchestrator.previewClaims`** (`src/loop/orchestrator.ts`) is synchronous and read-only. It authorizes in the
  claim's order:
  1. access;
  2. attachment;
  3. storable ids;
  4. the runner filter;
  5. `parseProfileField` and `checkNegotiation`. A contradicted filter gets 400, and a disallowed target gets 409.
     `negotiationUnavailable` is reported, not refused.
- **One eligibility rule.** `eligibilityFor` = `resolveProfile` (bindingKey = launch id) + `bindingOf`. The negotiated
  claim and the preview both call it.
  - `bindingOf` was lifted out of `pendingBindingFor` in `src/launch/negotiation.ts`, which now calls it.
  - On the exact path (no profile, equivalence off, spawn/mixed, or a held launch), the preview applies the exact claim's
    own runner filter, returned as `exactRunner`.
- **Shared verdict facts.** `workFacts()` was lifted out of `status()`, and both read it. `workByKind` and
  `claimableByKind` are computed exactly as before.
- **Response.** `verdict` (`workVerdict` over this worker's `counts`), `eligible`, `incompatible` (reason/detail),
  `reserved`, `negotiation`, `claimWith`, `exactRunner`, `graphRev`, `policyDigest`, `matrixDigest`, and `held` /
  `pendingBinding` (public, without `keyHash`).
- **Docs.** `docs/claims-preview.md` covers authorization, decision rules, count semantics, overlapping per-worker
  counts, and response examples captured from the test fixture.

## Design choices

- **Off, spawn or mixed.** With a profile, the preview answers 200 with `negotiation.available: false`, `claimWith:
  "exact"`, and only exact candidates. It never offers a candidate that the claim it advertises refuses.
- **Exact-policy tasks.** A `profilePolicy: exact` task on the negotiating worker's own runner is declined by the
  negotiated claim (3.1). The preview lists it with `claim: "exact"`, because an exact claim naming it succeeds, so an
  upgraded loop does not read as idle.
- **Held launches.** A worker holding a live launch is told `claimWith: "exact"`, which hands the launch back. A
  negotiated claim would be refused with `workerHoldsLaunch`, so the preview never advertises one.
- **Per-worker counts.**
  - `claimable` = candidates, plus the worker's own pending reservation (negotiated path), plus its held launch.
  - `preparing` = not-yet-parked launches it could take, plus launches reserved by others.
  - `working` = live launches of its kinds, plus its held launch.
  - Counts overlap across workers, and the response says not to sum them.

## Tests

- **`test/loop/claims-preview.test.ts`** (12 tests, SQLite harness, pull-equivalent policy and default-off):
  - A Codex worker sees translated Claude tasks T1 and T2, its exact Codex task T3, and T4 refused with `exact-policy`.
  - The snapshot (launches, tokens, workers, reservations, entries, attempts, leases, event seq, config overrides) is
    unchanged by the preview.
  - `status.workByKind` and `claimableByKind` are unchanged (`codex.claimable` stays 1).
  - Parity: the claim reserves the preview's first candidate with the same `target`, `ruleId` and `warning`.
  - Overlap: Codex 3 + Claude 4 = 7 counts for 4 parked launches.
  - A stale preview loses to another worker's reservation with 409 `reserved`, and the next preview lists the launch
    under `reserved`.
  - An unmapped worker gets reasons named, with nothing allocated.
  - Refusals match the claim: bad profile, bad protocol, contradicted filter, disallowed target, bad or empty runner,
    wrong or unknown access, ended attachment.
  - Legacy previews equal `workByKind[kind]` for each kind.
  - With equivalence off, the preview says the exact claim is the one to send, and that exact claim succeeds.
  - Mixed mode gives exact candidates only.
  - A held launch counts on both paths and steers to the exact claim; a held launch of another kind is not idle.
  - A paused run gives the verdict `paused`.
  - No response carries a launch token, the claim key or `keyHash`.
- **`test/slice/claims-preview.test.ts`** (3 tests):
  - HTTP auth classes: none, wrong, or operator token gives 401; the worker token passes; `clientAuthHeaders` sends the
    worker token.
  - Over HTTP: no event, no launch change, `claimKey` refused, an unstorable workerId refused, and the next claim still
    succeeds.
  - The `claims_preview` MCP tool works end to end over stdio.

## Validation

- `npm ci --ignore-scripts && npm run build && npm run typecheck && npm test` on the tree rebased onto main fcdbef7 passed on its first run, with no retries: 173 files passed and 9 skipped; 2095 tests passed and 21 skipped.
- `npx vitest run test/loop/claims-preview.test.ts test/loop/negotiation.test.ts test/slice/claims-preview.test.ts` passed.
- Adding the tool raised the MCP tool count from 34 to 35. With coordinator approval, the count was updated in test/slice/worker-tools.test.ts and test/slice/operator-mcp.test.ts.

## Limits

- Worker loops do not use the preview yet. That is tasks 4.1 and 4.2.
- Equivalence stays off by default. No run configuration was changed, and no live model calls were made.
- The `missing-source-default` reason normally never reaches a parked launch, because the profile hold keeps such tasks
  unprepared. It is covered by the resolver tests of 1.3, not here.
