# Task 1.1 evidence: equivalence policy and execution profile types

GitHub issue #212, branch `task/GH-212/l1`, base `8f69e1b`. Recorded 2026-11-28.

## Implementation

`src/runner/equivalence.ts` is a new, self-contained module. No existing selection, configuration, claim, or graph path imports it yet, so behavior with the feature off is unchanged.

- **Versioned policy** (`profileEquivalencePolicySchema`, `parseProfileEquivalencePolicy`): `version: 1`, `mode` (`off` | `pull-equivalent`, default `off`), the `matrix` revision (default `coding-v1`), `allowLossyEffort` (default false), `allowedTargets`, `endpointPolicies`, `aliases`, `targets`, and `rules`. A strict zod object plus cross-field checks, so it is all or nothing. Every refusal names its field path and the alias, rule, or cell involved. A valid policy returns its key-order-independent `sha256:` content digest (`canonicalJson` / `contentDigest`). An absent policy parses to the mode-off default.
- **Four identities kept separate:** the model `author`, the `servingProvider` (OpenCode configuration key), the `endpointPolicy` (by ID, plus `endpointPolicyDigest` in inventory), and the `deployment` (`checkpointRevision`, `quantization`, `runtime`). A gateway (`openrouter`, or the serving provider of a gateway policy) is never accepted as an author.
- **Source identity** (`sourceIdentitySchema`): an explicit alias, its canonical author and model, its canonical source runner, its role, and registered same-author `harnessIds` per runner.
- **Target inventory** (`inventoryEntrySchema`, `parseExecutionProfile`): protocol 1, the worker's runner, its inventory entries, `features.effortOmission` (default false), and a computed digest. A digest the client sends must match.
- **Effort control** is a discriminated union: `levels`, `toggle`, `budget`, or `unadjustable`. A toggle or budget is metadata, not a level.
- **Rules** (`equivalenceRuleSchema`): an exact source → target rule with `effortAction` `set` or `omit`.
- **Results:** `SourceProfile`, `EffectiveProfile` (`effort: Effort | null`, `effortControl`, `effortAction`), `EffortLoss`, `TranslationWarning`, and the `ResolutionResult` union (`exact` | `translated` | `unavailable`), together with the named `UNAVAILABLE_REASONS`.
- **Nested OpenCode model IDs** are checked by a local `isRouteModelId`: every segment has the MODEL_PATTERN shape, at least two segments, and no `.` or `..`. `selection.ts` is not touched; task 1.4 owns that shared pattern, and the two should be unified when it lands.

### Validation refusals

- **Ambiguous cells:** two selected cells for one role on the same route (runner, serving provider, and endpoint policy).
- **Duplicates:** duplicate cell, endpoint-policy, and allowed-target entries.
- **Aliases:** a duplicate alias, any alias or harness ID that names two canonical models, or two aliases of one canonical model that disagree on source runner or role.
- **Rules:** a duplicate rule ID, or two rules with the same canonical source and target route. An alias and its canonical selector count as the same source. Rules that differ only in specificity may coexist; the documented precedence for 1.3 is most-specific first.
- **Unsupported controls:**
  - a level the runner rejects (for example `ultra` on Claude Code or OpenCode);
  - a repeated level, an empty ladder, or `none`;
  - a rule level that the selected cell does not declare, including a preserved source level;
  - a preserved source level that the target runner rejects, even when no cell is selected;
  - a level set on a toggle, budget, or unadjustable target;
  - `omit` on a non-OpenCode runner or on a target with adjustable levels, or `omit` together with a level;
  - an unknown required control.
- **Malformed runner/route pairs:**
  - an OpenCode target without its serving provider or endpoint policy;
  - a route on Claude Code or Codex;
  - a Claude Code author other than anthropic, or a Codex author other than openai;
  - a gateway as author;
  - a dangling endpoint policy, or one that serves another provider;
  - a model whose first segment differs from its serving provider;
  - a model shape wrong for its runner;
  - unsafe nested segments;
  - a mutable `openrouter/auto` or `latest` target;
  - a cell or rule outside `allowedTargets`;
  - a deployment identity missing on a local route or present on a non-local route;
  - a gateway policy without a nonempty endpoint allowlist or `requireParameters`, or one marked local-only;
  - a local policy without its base URL, or with fallback.

A lossy rule is not refused at validation time when `allowLossyEffort` is false. Per design §3, the flag permits a named rule, and refusing one is a resolution outcome (task 1.3).

## Tests

`test/runner/equivalence.test.ts` has 39 deterministic tests. They read the fixtures in `test/fixtures/equivalence/policy.json` and `execution-profile.json` and mutate one field per case.

```
npx vitest run test/runner/equivalence.test.ts   → 39 passed
openspec validate provider-profile-equivalence --strict   → valid
```

Full check, run once without retries on the final code:

```
npm ci --ignore-scripts && npm run build && npm run typecheck && npm test
→ exit 0; build and typecheck clean; Test Files 154 passed | 8 skipped (162); Tests 1743 passed | 20 skipped (1763)
```

## Limitations

- The policy is not wired into configuration, claims, or preview. That is tasks 2.1, 2.3, and 3.1.
- The coding-v1 data and the resolver are not implemented. That is tasks 1.2 and 1.3.
- No model was called, and equivalence is not enabled on any run.
- `matrix` is a validated revision name only. It is not yet checked against a matrix registry; that comes with 1.2.
- `targets` entries are full cell definitions: one per role per route (runner, serving provider, endpoint policy), regardless of author. Each must fall within `allowedTargets`.
- An execution-profile digest sent by a client must equal `contentDigest` of the defaults-filled profile without `digest`. Worker loops (4.1/4.2) must compute it the same way.
- `isRouteModelId` should be unified with task 1.4's `OPENCODE_MODEL_PATTERN` once that lands.
