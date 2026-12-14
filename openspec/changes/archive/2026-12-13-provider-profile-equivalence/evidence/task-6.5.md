# Task 6.5: offline catalog and gateway/adapter contract fixtures

GitHub issue #235. Branch `task/GH-235/l1`, base `78e4219`. Recorded 2026-11-29.

**No live call was made.** The fixtures prove what the orchestrator binds, sends and refuses. They do not prove that
OpenRouter or a self-hosted server honors it, or that any cell performs like its reference pair. No cell is calibrated.
Profile equivalence stays off by default, and the active run was not changed.

## What was added

Only test, fixture and docs files changed. There is no production change and no scope extension.

| Path | What it holds |
| --- | --- |
| `test/fixtures/equivalence/catalog/openrouter-2026-11-28.json` | The twelve cells, hand-written from the design tables, and a dated snapshot that agrees with them. Class E rows have no `efforts`. |
| `test/fixtures/equivalence/catalog/drift.json` | 12 drift cases and 4 refused snapshots. The drift cases: partial ladders (narrowed, gapped, extended), null efforts (`gateway-wide`), absent efforts (E), an empty array, a `none` toggle, an E model gaining a ladder, tools dropped, both changes at once, delisted, and new or `:free` variants. The refused snapshots: `openrouter/auto`, `latest`, shell syntax, no author. |
| `test/fixtures/equivalence/gateway/cells.json` | Per cell: the outcome at all six levels with no rule, the remap candidates with their direction, the omission flag, and the golden wire body. |
| `test/fixtures/equivalence/gateway/ignored-parameters.json` | 15 request bodies: 2 clean, and 13 that are dropped, changed, widened, fallback-enabled, `models`-list, auto, `:free`, or that reintroduce reasoning on omission. |
| `test/fixtures/equivalence/gateway/exhaustion.json` | Attempt walks for fallback `none`, `within-allowlist` and a single endpoint, plus 5 backends forbidden after exhaustion. |
| `test/fixtures/equivalence/deployments/local.json` | A reviewed local-only GLM 5.3 Flash deployment with its own levels and options, 4 identity variants (quantization, checkpoint, runtime, unstated quantization), a LAN policy, and 6 served backends. |
| `test/runner/equivalence-contract.test.ts` | 172 deterministic tests over these fixtures. |
| `docs/profile-equivalence-contract-evidence.md` | The per-class contract table and its limitations. |

## How each cell is evaluated

Each cell is resolved on its own route. The policy allows only that cell's author and selects only that cell, and the
worker lists only that entry. The source is the role's Claude model.

The suite checks the following for each cell:

- **Every level, with `allowLossyEffort` both off and on.** A level is preserved, or it is `unsupported-effort`. The flag
  invents nothing.
- **Each remap candidate.** Without the flag it is `lossy-effort-disallowed`. With the flag and an exact rule it is
  `remap`, with the loss direction and warning text.
- **Rules to undeclared levels** are refused by configuration.
- **Class E omission.** The chain runs `unsupported-effort`, then `lossy-effort-disallowed`, then
  `omission-unsupported`, then a binding with effort `null` that warns "requested high; target has no adjustable
  effort". A policy that requires reasoning refuses it.
- **The adapter.** The bound profile goes through `openCodeRouteForClaim` and must produce exactly the golden wire body.
  That body carries the API ID, `provider.only`, `allow_fallbacks: false`, `require_parameters: true`, and only the bound
  variant, or no reasoning field for an omission.

Across routes, the suite checks the following:

- **Two unselected candidates** of one role are `ambiguous-cell`.
- **A cell selected on one endpoint policy** does not carry to another policy of the same gateway.
- **A re-digested policy** is `route-policy` until the worker re-pins it.
- **Codex Sol to GPT-OSS** needs an exact rule.
- **The defaults stay exact.** The default policy (`off`), spawn and mixed modes, legacy workers, and `profilePolicy:
  exact` all keep the exact contract.
- **The suite is offline.** `fetch` is stubbed, and the suite asserts it was never called.

## Validation

- `npx vitest run test/runner/equivalence-contract.test.ts test/runner/endpoint-policy.test.ts`: 2 files, 226 tests,
  all passed.
- `npm run typecheck`: exit 0.
- The full check, `npm ci --ignore-scripts && npm run build && npm run typecheck && npm test`, run once with no retries:
  **exit 0**. Test files: 193 passed, 10 skipped. Tests: 2614 passed, 27 skipped.

## Findings

No production defect was found. On the first run two fixture expectations were wrong, and I corrected the fixtures, not
the code:

- **xhigh → max is upward rounding**, not downward: max ranks above xhigh. The design table lists it only as a candidate
  and does not give a direction.
- **`permitsFallback` keeps no state.** It allows a hop back to an allowlisted endpoint that was already tried, because it
  only judges the allowlist and the model. Exhaustion is decided by `remainingEndpoints`, which returns `[]`, and the
  test now asserts that contract. Today nothing in `src/` or `hosts/` calls either function outside
  `endpoint-policy.ts` (checked with `git grep`). OpenRouter itself enforces the routing through `provider.only` and
  `allow_fallbacks`, so there is no live defect. A future in-process retry loop must use `remainingEndpoints`.

## Limitations

- The wire bodies are hand-written stand-ins for proxy logs. Task 4.4's recordings from opencode 1.18.30 remain the
  capture evidence.
- The catalog snapshot was normalized from the design table, not refetched.
- No pass-rate, cost or latency evaluation was performed. See task 6.4's recipe.
- The central `tasks.md` checklist was not edited, and the change was not archived.
