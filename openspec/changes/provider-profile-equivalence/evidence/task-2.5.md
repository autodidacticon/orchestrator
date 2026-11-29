# Task 2.5 evidence: gateway and self-hosted endpoint policies

GitHub issue #219. First written on branch `task/GH-219/l1` (base `bcf4da2`); carried unchanged by cherry-pick to `task/GH-219/l2` (base `6ea6892`). Recorded 2026-11-28.

## Implementation

The static shape of an endpoint policy was already validated in 1.1: a nonempty gateway allowlist, `requireParameters`, fallback `none` by default, no fallback on local or direct routes, and a pinned local base URL. Task 2.5 adds the parts that apply at resolution and execution time.

### `src/runner/endpoint-policy.ts` (new, pure)

- **`endpointPolicyDigestOf(policy)`** is the `contentDigest` of the defaults-filled entry. An inventory entry's `endpointPolicyDigest` must equal it.
- **`requiredEnforcement(policy)`** lists what an adapter must enforce for each route kind:
  - gateway: `model-pin`, `provider-only`, `require-parameters`, `fallback-control`;
  - local: `model-pin`, `base-url-pin`;
  - direct: `model-pin`.
- **`checkRouteEligibility(entry, policies, {deployment, effortOmitted})`** passes an OpenCode entry only when all of the following hold:
  - the policy exists and serves the entry's serving provider;
  - the entry pins the run's policy digest;
  - the adapter declares every required enforcement (a missing declaration proves nothing);
  - `requiredControls: tools` is met by tool support, and `reasoning` is met by an adjustable control with no omission;
  - on a local route, the entry has a deployment identity equal to the reviewed cell's checkpoint, quantization and runtime.
- **`routeDirective(policy, model, deployment?)`** builds what task 4.4's adapter must send:
  - For a gateway, OpenRouter `provider: { only, allow_fallbacks, require_parameters: true }`. `allow_fallbacks` is true only for `within-allowlist`. The directive names exactly one model, with no `models` fallback list or auto-router.
  - For local and direct routes, a pinned base URL or route with `allowFallbacks: false`.
  - The policy's `constraints` are carried through unchanged.
- **`permitsFallback(bound, from, to)`** allows a fallback only on a gateway policy with `within-allowlist`, only for the same bound model, and only to another allowlisted endpoint. Local, local-only and direct routes never fall back.
- **`checkServedBackend(bound, served)`** flags each of these as a violation, even when the backend serves the right model:
  - a different model;
  - a different route kind (a cloud backend on a local or local-only route);
  - an endpoint outside the allowlist;
  - an unreported gateway endpoint;
  - a base URL other than the pinned one.
- **`remainingEndpoints(policy, tried)`** returns the whole allowlist before the first attempt and, after that, only the untried remainder when fallback is permitted. An empty list means the route is exhausted, which is a normal runtime failure and never a reason to widen.

### `src/runner/equivalence.ts` (validation additions)

- **Inventory enforcement field.** Inventory entries take an optional `routeEnforcement` (an enum of the five enforcements above). It is valid on OpenCode entries only and may not list a value twice. Because it is optional and has no default, existing profile digests are unchanged.
- **`gatewayAuthorOf`.** On an OpenRouter selector, the author segment must equal the declared author. This applies to cells, rules and inventory entries. A `deepseek` label on `openrouter/moonshotai/kimi-k3.1-pro` is refused, so an author authorization never covers another author behind the gateway.
- **`isLocalBaseUrl`.** A `localOnly` policy must pin a loopback, `localhost`, `.local`, RFC 1918, link-local or IPv6 unique-local/link-local base URL. The same weights on a public host are a cloud endpoint. Any local policy needs an http(s) base URL.

### `src/runner/resolve-profile.ts` (integration)

- **Translated path.** `resolveRoute` calls `checkRouteEligibility` after choosing the target. It checks again after effort mapping when the binding omits effort. A failure is `route-policy` for that route. The reviewed deployment is taken from the matched cell, else the rule target, else a selected cell for that route and model.
- **Exact `matching-worker` path.** This path applies the same check, so an exact OpenCode binding cannot bypass its endpoint policy.
- **Verified digest.** The bound `effective.endpointPolicyDigest` is now the verified digest, not one the worker merely asserted.

### `src/runner/equivalence-config.ts`

Configuration now refuses a policy alias that conflicts with the bundled registry, naming the field (for example `aliases.0.alias`). This closes the 1.3 follow-up: before this change, such a policy passed configuration and every source became `unknown-source`.

### `src/runner/catalog.ts` (new, pure): catalog refresh is an explicit, versioned operation

`refreshCatalog({ snapshot, revision, basedOn })` takes a dated catalog snapshot that the operator fetched and normalized. The snapshot has `source: openrouter`, `fetchedAt` and `models[{ id, tools, efforts }]`. In `efforts`, a list gives the advertised levels, `null` means gateway-wide acceptance, and an absent field means no selector.

The function compares each of the twelve coding-v1 candidates with the snapshot and reports each as `unchanged`, `controls-changed`, `tools-changed` or `missing`, with the observed class (A–E, `gateway-wide` or `unclassified`). Listed models that the matrix does not name are reported as `unreviewed` and are never added.

It returns a new revision, named and digested and based on `coding-v1` plus its digest, as a proposal for review. It refuses each of the following:
- a bundled revision name such as `coding-v1`, or an unsafe one;
- an unknown base;
- an undated snapshot;
- unsafe, traversal, mutable (`openrouter/auto`) or duplicate catalog IDs.

The function never fetches anything. It never changes `coding-v1`, `BUNDLED_MATRICES` or a claim. The resolver and preview never read its output.

Equivalence stays off by default. No claim, admission or spawn path calls the resolver yet, and the exact legacy, spawn and mixed selection paths are untouched.

## Tests

`test/runner/endpoint-policy.test.ts` has 54 deterministic, offline tests.

`test/runner/resolve-profile.test.ts` was updated. Its OpenCode entries now pin real policy digests (`endpointPolicyDigestOf`) instead of an all-zero digest, and they declare a capable adapter. The only changed assertion is the `openai-direct` expected `endpointPolicyDigest`, which is now the real digest.

| Criterion | Cases |
| --- | --- |
| OpenRouter allowlist and parameter enforcement | An empty allowlist, `requireParameters: false` and an unknown fallback mode are refused. Fallback defaults to `none`. `openrouter` as a local route, or as local-only, or with a base URL, is refused. The gateway directive has the exact `provider.only` / `allow_fallbacks: false` / `require_parameters: true` and no `models` key, and it carries constraints. The digest ignores key order and changes with any routing field. |
| Bounded same-model fallback | Fallback is off by default. `within-allowlist` permits only another allowlisted endpoint and the same model, never the failed endpoint, an outside endpoint, or another model. `remainingEndpoints` runs down to `[]` and never widens. A served backend outside the allowlist, with no endpoint reported, or `openrouter/auto` is a violation. |
| Local deployment policies | A local policy needs an http(s) base URL and no fallback or endpoints. Local-only on a public URL is refused. 13 `isLocalBaseUrl` cases. The local directive pins the base URL and deployment, and refuses without a deployment. The reviewed deployment binds with its identity. A changed quantization, checkpoint or runtime, a missing deployment, or an adapter without `base-url-pin` gives `route-policy`. The local deployment lacks the high level that class A declares on OpenRouter, so a high task is `unsupported-effort` (gateway controls do not transfer). |
| Author authorization never covers a gateway | `openrouter` as an allowed author is refused. A mislabelled author on a Kimi selector is refused in targets, rules and inventory. An allowed DeepSeek route does not make a Kimi-only worker eligible, and a Kimi cell outside `allowedTargets` is refused. |
| Unsupported adapters are ineligible | No enforcement declared; missing `fallback-control`; missing `require-parameters`; a stale policy digest. Each gives `route-policy` with a detail naming the gap. A matching worker's exact OpenCode binding is held to the same check. `routeEnforcement` on a Claude entry, a duplicate, or an unknown value is refused. |
| Required controls | `tools` required with `tools: false` gives `route-policy`. `reasoning` required on an unadjustable omission target gives `route-policy`, and the same omission binds without the requirement. |
| Local-only prohibits cloud fallback | A gateway backend on a local-only binding is a violation ("never substitutes a cloud endpoint"). `permitsFallback` from local to OpenRouter, or to another local server, is refused. At resolution, an ineligible local-only route is not replaced by the same GLM weights on OpenRouter, because that route has no selected cell. |
| Catalog refresh is explicit and versioned | An unchanged snapshot gives all twelve candidates `unchanged`, with an order-independent digest. Drift (A→B levels, `null`, no tools, a dropped model, an unreviewed new model) is reported, while `codingV1Digest()` and a resolved binding stay unchanged. Reused, unsafe or unknown revision names, undated snapshots, and shell, traversal, mutable or duplicate IDs are refused. With `fetch` stubbed to throw, both resolution and refresh succeed without calling it. |
| Configuration | A policy alias redefining `sonnet` is refused at `aliases.0.alias`, and a consistent restatement is accepted. |

### Commands

```
npx vitest run test/runner/endpoint-policy.test.ts                            → 54 passed
npx vitest run test/runner test/runs/profile-equivalence-config.test.ts      → 12 files, 335 passed
npm run typecheck                                                             → clean
openspec validate provider-profile-equivalence --strict                       → Change 'provider-profile-equivalence' is valid
```

The full check ran twice, each time without retries:

- **Run 1, commit 4fba6c4 (before the local-only fix).** Exit 1: 1 failed, 1973 passed, 20 skipped. The failure is `test/slice/store-postgres.test.ts` "when its lock-holding session is terminated the daemon exits at once" (`unflushedBatches` was not 0). This is the same load-dependent Postgres failure GH-216 reported. Source files were also being edited while this run was in progress.
- **Run 2, final commit b6e09de, after the code change below.** Exit 0: build and typecheck clean; 159 test files passed and 8 skipped; 1978 tests passed and 20 skipped. This is a new run on changed code, not a retry.

### Attempt 2 (branch `task/GH-219/l2`, base `6ea6892`)

The verifier rejected attempt 1 on one failure in `test/slice/operator-mcp.test.ts` ("wait returns on a stuck flag and nudge reaches the launch"): `import_graph` answered `accepted: false` and the test's 5 s adoption poll ran out under full-suite load. That test is not touched by this task, and nothing in this task touches graph import. The four attempt-1 commits were cherry-picked unchanged onto the new base. Commands, each run once:

```
npm ci --ignore-scripts && npm run build && npm run typecheck   → clean
npx vitest run test/slice/operator-mcp.test.ts test/runner test/runs/profile-equivalence-config.test.ts → 13 files, 352 passed
npm test                                                          → exit 0: 167 files passed, 9 skipped; 2012 tests passed, 21 skipped
```

### Local-only at claim time (fix in b6e09de)

An adversarial check found that a local-only route whose rule-chosen target failed (for example, a changed quantization) still let the resolver bind a separately selected OpenRouter cell for the same GLM weights. `translate` now drops non-local bindings whenever a local-only route chose a target and could not bind it, and reports the local failure ("local-only target; no cloud route is substituted"). A local-only route that chose no target, such as one with no cell, does not block the worker's cloud cells. With `localOnly: false`, the cloud cell binds as before. Four tests cover these cases.

Alias selectors and OpenCode `harnessIds` on OpenRouter must also name the alias's own author.

### Contract for downstream tasks (2.3, 3.1, 4.4, 6.5)

- **Enforcement declaration.** Every OpenCode inventory entry, including direct routes, must declare `routeEnforcement`. Direct routes need at least `model-pin`, local routes add `base-url-pin`, and gateway routes need `model-pin`, `provider-only`, `require-parameters` and `fallback-control`.
- **Policy digest.** An entry's `endpointPolicyDigest` must equal `endpointPolicyDigestOf` of the defaults-filled policy.
- **Adapter request (4.4).** The adapter must send `routeDirective(...)`, and it should use `checkServedBackend` and `permitsFallback` on what the gateway actually reports.

## Limitations

- **Adapter enforcement is declared, not observed.** The worker's `routeEnforcement` is a declaration. Task 4.4 must prove, with captured outgoing requests, that the installed OpenCode adapter sends `routeDirective`. Until then, a worker that declares enforcement it lacks is the remaining trust gap.
- **The execution-time functions have no caller yet.** `checkServedBackend`, `permitsFallback` and `remainingEndpoints` will be called by the adapter (4.4) and by accounting and provenance (5.x).
- **Local-only blocking applies only after a local-only route chose a target.** Such a target blocks cloud bindings at claim time. A local-only route that chose no target does not block a separately selected cloud cell; that cell is an explicit operator selection.
- **There is no operator command for catalog refresh.** Nothing calls `refreshCatalog` yet. A CLI or skill wrapper is left to later tasks (6.4 and 6.5).
- **Local-only checks the base URL's host, not where the server physically runs.** Hostnames are not resolved; the address is taken as written.
- **Snapshots must be normalized before refresh.** `refreshCatalog` reads an operator-normalized snapshot. Turning raw gateway output into that shape, and bundling an adopted revision, are manual, reviewed steps. No live catalog was fetched.
- No model or gateway was called, and equivalence was not enabled on the active run.
