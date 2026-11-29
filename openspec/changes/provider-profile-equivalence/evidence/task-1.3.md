# Task 1.3 evidence: the pure mode-aware resolver

GitHub issue #214, branch `task/GH-214/l1`, base `74937b9`. Recorded 2026-11-28.

## Implementation

`src/runner/resolve-profile.ts` is a new pure module. It has no store, clock, randomness, discovery, or process access. It builds on the 1.1 types and the 1.2 lookups.

### Exports

- **`exactSelection(task, kind, defaults)`** is the existing selection rule, lifted out of `Orchestrator.selectionOf`, which now delegates to it. Behavior is unchanged: the runner selector over the run kind, then the model of that kind's shape or its default, then the effort or the kind's fallback (claude-code and opencode turn `ultra` into `max` and record `effortRequested`). This is the only live code path the task touches.
- **`captureSource(task, runKind, defaults, registry)`** captures the portable source from the raw selectors, before any kind fallback:
  - The model is identified by exact registry lookup only.
  - With no runner selector, the selector's registered runner is the source runner. `gpt-6.2-astra` on a claude-code run is therefore a Codex source.
  - An explicit runner that the selector does not belong to gives `contradictory-source`.
  - An explicit effort is kept as written, so `ultra` stays `ultra`.
  - Missing keys come from the **source kind's** leaves. A leaf that is unconfirmed under the hold is listed in `missing`.
- **`resolveProfile(input)`** returns a `ResolutionResult`. Its order is described in the next section.
- **`matchRule`** picks the most specific exact rule: runner and effort set, then effort, then runner, then model only. It matches the rule's source model by canonical identity.
- **`intersectControl`** intersects declared controls with the worker's.

### Resolution order

1. **Gate.** Each of the following returns the existing selection (`exact`, with basis `equivalence-off`, `spawn`, `mixed`, or `exact-policy`) to no worker or to a worker of that runner:
   - policy mode `off`;
   - run mode `spawn` or `mixed`;
   - task `profilePolicy: exact`.

   Any other worker gets `mode-not-pull`, with the detail "translation to another provider requires pull mode" or "profile equivalence is off", or `exact-policy`.
2. **Capture.** If any key is unconfirmed, the result is `missing-source-default` for **every** worker, legacy included. A worker's own defaults never confirm a source.
3. **Exact.**
   - A legacy worker (no execution profile) gets the source's exact selection, basis `legacy-worker`.
   - So does a negotiating worker on the source runner whose inventory lists the model, basis `matching-worker`. On Claude Code and Codex the inventory may list a registered alias instead (`haiku` for `claude-haiku-5-5`). That worker's inventory must still declare the effort level.
   - The selection's effort goes through the kind's existing fallback.
   - Unknown and contradictory sources stop here for every other worker.
4. **Translate**, once for each distinct route in the worker's inventory:
   1. Refuse a route outside `allowedTargets` (`disallowed-target`).
   2. Restrict the inventory to allowed authors, so a gateway never authorizes another author behind it.
   3. Run `targetModel`: the matched rule, then same-author preservation, then the role cell.
   4. Check that the target author is allowed and that the worker lists the target model (`missing-target-metadata`, which `targetModel` does not check for rules or Claude Code/Codex cells).
   5. Call `mapEffort` against the declared controls intersected with the inventory entry's. The declared controls come from the selected cell, the bundled reference cell, or the open-weight effort class on OpenRouter. `omissionSupported` comes from `features.effortOmission`.
5. **Assemble.** The result is `translated`, with these parts:
   - `source` and `effective`;
   - `ruleId`: the exact rule id, the selected or bundled cell id, or `coding-v1.same-author`;
   - `effortRuleId`, for example `coding-v1.ultra-to-max`;
   - `matrix`, `policyDigest`, and `matrixDigest`;
   - a warning. Its id is `pw-` plus a digest of the binding key, both profiles, the rule, both digests, and the execution-profile digest. Its message states both profiles and any loss. An omission reads "requested high; target has no adjustable effort". An upward remap warns about cost or latency.
   - An omission binds `effort: null` with `effortControl: unadjustable`.

### Changes to existing code

- **`ResolutionResult` (1.1 type) reshaped.** `exact` now carries the launch `selection` and its `basis`, plus an optional `source`. An unregistered model has no author, yet spawn, mixed, and off must still return its legacy selection. `translated` and `TranslationWarning` gain `matrixDigest` and an optional `effortRuleId`. Nothing else imported these types.
- **`Orchestrator.selectionOf`** now calls `exactSelection`. The unused selection imports were removed.

Nothing in the claim, admission, preview, or spawn paths calls `resolveProfile` yet. The default policy is mode `off`, and the active run's runner and policy are unchanged.

### Interpretation decisions

1. **A matching worker must still be an allowed target.** The pull-runner delta ("Negotiated claim execution profile") says a negotiated claim’s selected entry SHALL satisfy the allowed-target policy, so a source-runner worker whose listed entry is outside `allowedTargets` gets `disallowed-target`. A Kimi task on an OpenCode worker that lists Kimi is refused unless moonshotai is allowed. A legacy worker keeps exact-runner behavior. If the matching worker does not declare the level, resolution falls through to translation, where an exact same-model remap or omission rule can bind it; without such a rule the result is `unsupported-effort`.
2. **Inventories narrow every route.** A translated target must appear in the worker's inventory on that route, for Claude Code and Codex as well as OpenCode.
3. **Ties are ambiguous, never first-wins.** Across a worker’s routes, the best precedence wins: rule, then same-author, then role cell. Two different bindings at the same precedence are `ambiguous-cell`. Within one route, two rules that match equally specifically are also `ambiguous-cell`. This can happen because 1.1’s duplicate check canonicalises only through the policy’s own aliases, so `sonnet` and `claude-sonnet-5-5` rules both pass configuration.
4. **The source runner of an unregistered model.** Without a runner selector it is the run kind, and the existing shape rule decides whether the model binds. Only a worker on that runner can take it.
5. **The source effort is not lowered.** An explicit claude-code pin with `ultra` is captured as `ultra` for negotiation, so a Codex worker would keep ultra and a Luna target needs loss. The matching Claude worker's exact path still applies the existing `ultra` to `max` fallback.
6. **Unregistered OpenCode source IDs.** A registered nested OpenCode ID such as `openrouter/deepseek/deepseek-v4.1-flash-1017` is recognized through the registry before task 1.4 widens `OPENCODE_MODEL_PATTERN`. An unregistered model binds only by the live `isModelNameFor` rule, so an unregistered `openrouter/a/b` gets the same selection as `exactSelection` today and widens automatically with 1.4.

## Tests

`test/runner/resolve-profile.test.ts` has 53 deterministic tests. All inputs are literal fixtures, run through the 1.1 parsers, and no provider is called.

| Area | Cases |
| --- | --- |
| `exactSelection` parity | 9 table cases from the existing contract. Ultra falls back under claude-code and opencode, is kept under codex. A provider/model under claude-code is not bound. A Codex model with no runner runs under the run kind. Invalid values count as absent. The loop suite (`test/loop/selection.test.ts` and others) passes through the delegating `selectionOf`. |
| Gates | Off: exact, or `mode-not-pull`, and the legacy ultra→max is unchanged. Spawn: a Codex operator keeps Claude/Opus/high. Mixed: exact for the matching worker, `mode-not-pull` "requires pull mode" for an alternate. `profilePolicy: exact`: `exact-policy` for an alternate, exact for the matching worker. |
| Explicit pins | Claude/Sonnet/high claimed by Codex → codex/gpt-6.2-sol/high, with warning, rule `coding-v1.general.codex`, and matrix digest. Haiku → Luna. A Codex pin → Claude Opus. Matching and legacy workers are exact. A disallowed runner, and a target the worker does not list, are refused. Rule precedence: the most specific rule beats a model-only rule and the role cell. Equally specific rules via an alias and the canonical ID are `ambiguous-cell`. |
| Capture before fallbacks | `gpt-6.2-astra` + `ultra` with no runner on a claude-code run is captured as codex/ultra. The Codex worker and the legacy worker receive ultra. The Claude worker needs loss and then gets max, with a `down` loss and `coding-v1.ultra-to-max`. Luna refuses ultra even when the worker's inventory claims it. |
| Missing defaults | An unconfirmed codex effort leaf holds a Codex-model task for Codex, Claude, and legacy workers, even though the claude-code leaves are confirmed. Unconfirmed claude-code leaves hold a selector-less task for every worker. Explicit keys need no leaf. |
| Unknown and contradictory | An unknown model is refused for an alternate and exact for a worker listing it. Future suffixes are not guessed. A runner pin that contradicts the registry is `contradictory-source`. An unregistered nested OpenCode ID follows the live shape rule. |
| Same author and OpenCode | GPT-6 Astra stays GPT-6 Astra through a registered OpenCode ID. Without one, it is not upgraded through the selected 6.2 cell. An undeclared OpenCode target names missing metadata. Sol → GPT-OSS is refused without a family-change rule and binds with one. GPT-OSS max is unsupported. |
| Open-weight | A selected MiniMax cell binds Sonnet/high. Unselected MiniMax and DeepSeek are `ambiguous-cell`, with alternatives. Of two authors on OpenRouter, only the allowed one is a candidate, and a listed but disallowed Kimi entry cannot take even a Kimi task. A matching worker without the level falls through to a same-model remap rule. A DeepSeek source maps back to Codex Sol, keeping its full ID. DeepSeek medium is refused even with loss. An exact medium→high rule needs loss, then warns `up`. A worker-claimed medium is refused by the class A intersection. Qwen Coder Next: unsupported, then loss-disallowed, then omission-unsupported, then bound with `effort: null`. Same-author beats a role cell across routes, and equal routes are ambiguous. |
| Purity | Deep-frozen input, two calls deep-equal, input unchanged. The warning id is stable per binding key and differs across launches. |

### Commands

```
npx vitest run test/runner/resolve-profile.test.ts                    → 53 passed
npx vitest run test/runner test/loop/selection.test.ts                → 10 files, 220 passed
npm ci --ignore-scripts && npm run build && npm run typecheck && npm test → exit 0 on a0eb5ff, one run, no retries: build and typecheck clean; 157 test files passed, 8 skipped; 1866 tests passed, 20 skipped
```

## Limitations

- No live provider call, catalog fetch, or benchmark was performed.
- The following are later tasks:
  - wiring into preview (2.3), spawn availability alternatives (2.4), and claims and bindings (3.x);
  - endpoint-policy digest verification against the inventory (2.5);
  - graph validation of `profilePolicy` (2.2);
  - the nested OpenCode shape (1.4).
- The resolver trusts its caller for authentication, the runner filter, access mode, and the policy's validation. It treats only the literal `profilePolicy: 'exact'` as exact.
- If the policy’s aliases conflict with the bundled registry, `buildAliasRegistry` fails and every worker, legacy included, gets `unknown-source`. 2.1’s configuration schema does not run this check yet, so the case is reachable. Follow-up: refuse such a policy at configuration time (2.1/2.5) so the resolver never sees it.
- Portable capture can choose a different source runner than the existing hold, which uses the legacy runner: `gpt-6.2-astra` with no runner on a claude-code run is a codex source here. Admission and status must use `captureSource` when pull-equivalent is enabled (2.3 and 3.x).
