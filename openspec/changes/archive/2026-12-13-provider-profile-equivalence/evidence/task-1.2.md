# Task 1.2 evidence: the coding-v1 matrix, open-weight candidates, and alias registry

GitHub issue #213, branch `task/GH-213/l1`, base `9aacb0d`. Recorded 2026-11-28.

## Implementation

`src/runner/coding-v1.ts` is a new data module built on the 1.1 types in `src/runner/equivalence.ts`. No live selection, configuration, claim, or graph path imports it. Profile equivalence stays off by default, and the legacy, spawn, and mixed contracts are unchanged. `selection.ts` is not touched.

**Role placement is a policy inference.** The module header, `CODING_V1_POLICY_NOTE`, and this report all say the same thing: each row is proposed routing policy, inferred from provider role guidance and the Claude families. It is not measured equivalence, a benchmark result, or a cost equivalence.

### Data

- **Reference rows** (`CODING_V1_REFERENCE_ROWS`):

  | Role | Anthropic | Codex | OpenCode-Anthropic |
  | --- | --- | --- | --- |
  | complex | `claude-opus-5-5` | `gpt-6.2-astra` | `anthropic/claude-opus-5-5` |
  | general | `claude-sonnet-5-5` | `gpt-6.2-sol` | `anthropic/claude-sonnet-5-5` |
  | economical | `claude-haiku-5-5` | `gpt-6-luna` | `anthropic/claude-haiku-5-5` |

  - Ladders: Claude low–max; Astra and Sol low–ultra; Luna low–max.
  - No OpenCode-using-OpenAI cell is bundled. It must be configured.
- **The twelve open-weight candidates** (`CODING_V1_OPEN_WEIGHT`). Each carries its role, reference pair, name, canonical author (the catalog ID's second segment, never `openrouter`), OpenCode selector, direct API ID (the selector without `openrouter/`), Hugging Face weight repository URL, effort class, and `evidenceDate: 2026-11-28`.
  - The API ID is a field kept for accounting (task 5.2), not an alias. `openai/gpt-oss-120b` registered as an alias would read as an OpenCode route served by `openai`.
- **Effort classes A–E** (`CODING_V1_EFFORT_CLASSES`) give the design's ladders.
  - E is `unadjustable`.
  - Each class lists remap candidates as data only. None is applied without a configured exact rule.
- **Alias registry** (`CODING_V1_ALIASES`, `buildAliasRegistry`, `identifySource`). It registers:
  - the Claude IDs, plus `opus`, `sonnet`, and `haiku`;
  - the OpenCode-Anthropic IDs, as harness IDs of the Claude models;
  - `gpt-6.2-astra`, `gpt-6.2-sol`, and `gpt-6-luna`;
  - the existing `gpt-6-astra` and `gpt-6-sol`;
  - `gpt-6.1-sol`, as general;
  - the twelve OpenRouter selectors.

  Lookup is exact. Prefixes, suffixes, fine-tunes, and family names are never matched. No OpenCode ID is invented for a Codex model, and no Codex ID for GPT-OSS. Policy `aliases` may restate a bundled identity or add a harness ID of the same canonical model. They are refused, all or nothing, if a selector would gain a second meaning or a model a different runner or role.
- **Versioning.** `codingV1Matrix()` returns the bundled content as plain data. A test pins its `contentDigest` (`sha256:7e356d68…8562`), so the content behind `coding-v1` cannot drift silently.
- **Evidence sources.** `CODING_V1_SOURCES` lists the catalog, reasoning-controls, routing, OpenAI, Claude, and OpenCode documentation URLs. All identities and controls were transcribed from the design's 2026-11-28 catalog snapshot. **This task did not re-fetch the catalog or call any provider.**

### Pure lookups for task 1.3

| Lookup | Behavior |
| --- | --- |
| `identifySource(registry, selector)` | Returns `IdentifiedSource` (`selectorRunner` and the canonical `RegisteredModel`), or `undefined`. |
| `sameAuthorModel(source, route)` | Returns the selector as written on its own runner and serving provider. Otherwise it returns the single registered ID of the same model, preferring the canonical ID among aliases. If none is registered, the reason is `missing-target-metadata`. |
| `roleCell(role, route, selectedCells, inventoryModels?)` | A selected cell for the role and route wins. Claude Code and Codex otherwise use the bundled reference cell. OpenCode always needs a selection: several candidates in the inventory give `ambiguous-cell`, otherwise `missing-cell`. Either way the candidate cells are returned for preview. |
| `targetModel(source, route, selected, { rule?, inventoryModels? })` | Precedence: an exact rule already matched by 1.3, then same-author preservation, then the role cell. A role cell from the source's own author with a different model is a family change and needs an exact rule. |
| `mapEffort(requested, target, { allowLossyEffort, rule?, omissionSupported? })` | Matching levels are preserved. A rule's remap (direction `up` or `down`), an omission, or the bundled `coding-v1.ultra-to-max` rule each need `allowLossyEffort`. The flag never invents a mapping. Toggle and budget controls are not levels. |
| `referenceTargetCell`, `opencodeAnthropicTargetCell`, `openWeightTargetCell` | Build cells that pass the 1.1 policy validator. |

On an OpenCode route, a preserved ID binds only when `inventoryModels` (the models the worker may actually execute) includes it; otherwise `targetModel` falls through to the selected cell, and the same-author family-change guard still applies. Task 1.3 should pass that list.

The 1.1 policy digest covers only the matrix name. Task 2.1 must persist `codingV1Digest()` alongside the policy digest so the bundled content is part of the recorded snapshot.

Rule precedence among multiple rules, mode handling, source capture before legacy fallbacks, `allowedTargets`, and inventory intersection remain task 1.3's.

### Interpretation decisions

1. The bundled ultra→max rule covers the Claude 5.5, GPT-6 Luna, and OpenCode-Anthropic reference cells, and requires `allowLossyEffort`. For open-weight cells, ultra→max is an explicit remap candidate and is never automatic. The design's open-weight table is the more specific text.
2. Claude Code and Codex routes use the bundled reference cell unless `targets` selects another. OpenCode routes always need a selected cell or an exact rule, even with a single candidate in the inventory.
3. A policy alias cannot re-role a bundled model. Use an exact rule or a new matrix revision instead.

## Tests

`test/runner/coding-v1.test.ts` has 55 deterministic tests. The twelve candidate rows (role, name, weights URL, selector, class) are transcribed by hand from design.md as test literals, not read from the module.

| Area | What the tests check |
| --- | --- |
| Twelve cells | Exact transcription; evidence date; API ID and author derivation; the eight canonical authors; every candidate cell passes `parseProfileEquivalencePolicy` |
| Every role | Claude↔Codex in both directions for all three roles; Haiku→Luna; a selected cell overrides the bundled one; OpenCode-Anthropic cells validate |
| Every effort class | A, B, C, D, and E each preserve exactly their ladder and refuse every other level, even with loss allowed; Claude and Codex reference ladders; Astra and Sol keep ultra |
| Explicit candidate selection | A selected MiniMax cell binds Sonnet; two inventory candidates are `ambiguous-cell`; one unselected candidate is `missing-cell`; a cell on another route or role does not apply |
| Reverse mapping | All twelve candidates map to their role's Claude cell. Non-OpenAI candidates map to their role's Codex cell; GPT-OSS→Codex is refused. DeepSeek V4.1 Flash high maps to GPT-6.2 Sol high |
| Same-author preservation | `opus` stays `opus`, and `gpt-6-astra` and `gpt-6.1-sol` stay themselves on Codex. Harness IDs work across harnesses. GPT-6 Astra on OpenCode/OpenAI is unresolved until a repository alias registers it, then stays GPT-6 Astra. A shared gateway is not shared authorship: a Kimi source on a worker inventorying only DeepSeek binds the selected DeepSeek cell, and stays Kimi when Kimi is inventoried |
| GPT-OSS family change | Sol→GPT-OSS is refused without a rule and allowed with an exact rule; GPT-OSS→Codex is refused; GPT-OSS→Claude works; Sonnet may select the GPT-OSS cell across authors |
| Remaps | DeepSeek medium→high (up) needs both a rule and loss; GPT-OSS max→high and Nemotron high→medium (down); a remap to an undeclared level is refused |
| Ultra loss | Luna, Claude, and OpenCode-Anthropic refuse without loss and bind max with a `down` loss and the bundled rule ID when allowed. Open-weight ultra is never automatic |
| Class E omission | Needs an omit rule, loss, and negotiated support; omission on a levels target is refused |
| Other controls | Toggle and budget controls are refused; a runner-rejected level is refused |
| Registry | Exact recognition; no guessing from prefixes, API IDs, fine-tunes, `openrouter/auto`, or the like; no invented harness IDs; bundled aliases validate alone and merged with the 1.1 fixture; additions accepted or refused as above |
| Digest | `coding-v1` content digest pinned |

### Commands

```
npx vitest run test/runner/coding-v1.test.ts test/runner/equivalence.test.ts  → 2 files, 94 passed
npm ci --ignore-scripts && npm run build && npm run typecheck && npm test     → exit 0 on 4d82993: build and typecheck clean; 155 test files passed, 8 skipped; 1798 tests passed, 20 skipped; no retries
```

## Limitations

- No live catalog fetch, provider call, or benchmark was performed. Public catalog presence proves neither account access nor equal task success.
- The roles remain an unevaluated proposal until task 6.4's opt-in evaluation.
- Nothing wires these lookups into selection, configuration, preview, or claims yet: that is tasks 1.3, 2.x, and 3.x.
