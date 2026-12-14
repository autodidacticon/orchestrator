# Task 5.2: account for the effective model and serving route

Branch `task/GH-233/l1` over base `0c9bc1f`.

## What changed

- **`src/health/budgets.ts`** gains these pure helpers:
  - `boundAccountingRoute(row)`: the final model and serving route of a row with a final binding, read from
    `launchProfileResolution`. It returns undefined for every other row.
  - `matchReportedModel`: compares the reported model with the bound one. The result is `same`, `normalized`
    (through `catalog-api-id`, `serving-provider-prefix` or `harness-id`), `conflict` or `unreported`.
  - `matchReportedBackend`: judges a reported backend with `checkServedBackend`, but only while the configured
    endpoint policy still has the bound digest. Otherwise the result is `unverified`.
  - `accountBoundUsage`: applies the cost precedence below.
  - `usageDiscrepancies(store)`: lists the launches whose report does not fit their binding.
- **Cost precedence.**
  1. A reported cost above 0. That is the actual cost.
  2. `budgets.prices` under the bound model's own key.
  3. Unknown.

  Some values are never used as a price key: the source model, the reported model, and the API ID it normalizes to.
  A reported 0 is set aside (`zeroCostIgnored`). When the model conflicts, the table is not used.
- **`src/loop/orchestrator.ts`.** `storeUsage` sends bound rows to `storeBoundUsage`, which writes, in one
  transaction:
  - the cost;
  - `Launch.accounting`;
  - `launch.usage` with `accounting`;
  - `launch.usageDiscrepancy`, when there is a discrepancy.

  The worker usage body accepts an optional strict field `usage.backend: { endpoint?, baseUrl? }`.
  `status.cost.usageDiscrepancies` is present only when the list is non-empty.
- **`src/state/store.ts`** gains `Launch.accounting?: RouteAccounting`. It is stored on the document, so no backend
  changes.
- **`src/worker/usage.ts`.** `usagePostBody` passes an optional backend through.
- **`docs/profile-equivalence-accounting.md`** documents the behaviour.

Rows without a final binding keep the existing path exactly: the posted model or else the launch model is priced, no
`accounting` is written, and status keys are unchanged. Equivalence stays off by default.

## Tests

The tests are in `test/provider-profile-equivalence/task-5.2/accounting.test.ts`: 23 tests, all deterministic, with no
provider calls.

| Area | What is checked |
| --- | --- |
| Normalization | `openai/gpt-oss-120b` matches `openrouter/openai/gpt-oss-120b` through the catalog API ID. A self-hosted ID matches through its serving-provider prefix, and `opus` matches `claude-opus-5-5` as a harness ID. `:free`, a change of case, a bare name, a sibling size, another provider prefix, the source model and the Codex pair model are conflicts. |
| Gateway cost | Prices are configured for both the route key and the first-party key. The route price is used (0.15, not the first-party rate). With only first-party or source prices, the cost is unknown. A reported gateway cost wins over any price. |
| Conflicting reports | The source model is reported while the source price is configured: the cost is unknown and the launch is unpriced. `status.cost.usageDiscrepancies` lists it and one `launch.usageDiscrepancy` event is appended. A reported cost with a conflicting model is still counted and flagged. |
| Claude request executed as Codex | Opus executed as GPT-6.2 Astra is priced at Astra (0.15) when both are priced, and its cost is unknown when only Opus is priced. A run-policy alias (`astra`) normalizes as a harness ID; without the alias it is a conflict. |
| Backends | An allowlisted endpoint and the pinned local URL are allowed. `fireworks`, and OpenRouter on a local-only policy, are outside. A changed or missing policy is unverified, and so is a report missing the field the policy checks. A malformed backend gets a 400 and nothing is written. |
| Unknown self-hosted cost | A reported 0 with no price stays unknown and unpriced, never 0. An explicit price for the bound key is used. |
| Unmetered | A reservation that never bound is not unmetered. A bound launch that ended with no usage is unmetered. A later post moves it to unpriced. |
| Budget | A reported cost and a route-priced cost both pause the run with `costBudget`. |
| Legacy | An exact non-negotiated claim prices the posted model as before. It has no `accounting`, and the status cost keys are unchanged. |

The integration cases bind a real negotiated launch through the 3.7 omission route: Claude haiku/high bound to
`openrouter/qwen/qwen3-coder-next`.

## Commands

- `npx vitest run test/provider-profile-equivalence/task-5.2 test/worker/usage.test.ts test/health`: 91 passed, 23 of
  them task 5.2 tests.
- The full check `npm ci --ignore-scripts && npm run build && npm run typecheck && npm test` on the final code commit
  (see the report): exit 0, with the counts given there.
- An earlier full check on commit 9046c2e, before the last four tests: exit 0, 189 files passed and 10 skipped, 2402
  tests passed and 27 skipped.

## Limitations

- `hosts/codex/bin/work.mjs` is outside this task's scope. It posts the claim's model, which is the bound model, and
  no backend.
- OpenCode's `step_finish` output carries no backend, so `backendMatch` is `unreported` on today's runners.
- All 123 `"cost"` values in the repository's OpenCode fixtures are 0. How OpenCode computes the figure was not
  observed. A reported 0 is set aside on bound rows either way.
- No live gateway or paid model call was made.

## For task 6.3 to reconcile

The main pull-runner "Worker usage" requirement prices "the posted `model` or else the launch's model". It also fixes
the body as `{ tokens, model?, costUsd? }`. This change's pull-runner delta does not modify that requirement. Spec
files are outside this task's scope, so these additions are recorded here rather than in a delta:

- **Bound pricing path.** A row with a final binding is priced only under its bound model. The posted model is
  compared, never used as a price key. This follows model-selection "Original selectors and resolved accounting".
- **`usage.backend`.** An optional, strict `{ endpoint?, baseUrl? }` on the worker usage body.
- **`launch.usageDiscrepancy`.** A new event kind.
- **`status.cost.usageDiscrepancies`.** A new status key, present only when non-empty.
- **`Launch.accounting`.** The `launch.usage` payload also gains `accounting`.
