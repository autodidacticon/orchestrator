# Task 2.2 evidence: exact task profiles at import and graph validation

GitHub issue #217, branch `task/GH-217/l1`, base `258cbd2`. Recorded 2026-11-28.

## Implementation

- **Graph validation** (`src/graph/load.ts`): `nodeSchema` gains `profilePolicy: z.literal('exact').optional()`.
  - Before this change, `.passthrough()` let any value through, and the 1.3 resolver treats only the literal `exact` as exact. A hand-written `profilePolicy: excat` would therefore have made an exact task portable without any notice.
  - Every other value is now a `schema` error naming the node and `profilePolicy`: `excat`, `Exact`, `""`, `null`, `true`, `portable`, and `[exact]`.
  - Every graph entry point validates through `parseGraph`: `PUT /v1/graph`, `import_graph`, `import_issues`, proposals, graph-file reloads, and the store snapshot. So no route can bypass the check.
- **Import** (`src/import/mapping.ts`):
  - A label matching `/^profile-policy:(.*)$/i` is the policy label. The prefix is case-insensitive and the value is trimmed.
  - The value is case-sensitive, like the other selector values. `exact` sets `profilePolicy: 'exact'`, and the label stays in `labels`.
  - `runner`, `model` and `effort` are still set only by their own labels, so the policy never changes them.
  - Any other value, including an empty one and `EXACT`, is collected rather than added to `ignoredLabels`. After mapping, `mapIssues` throws an `ImportError` naming every offending issue and label, with `details: { invalidProfilePolicy: [{ id, label }] }`.
  - A bad label fails the import even when a valid `profile-policy:exact` sits beside it on the same issue.
  - External issues (done, in progress, or owned by someone else) are checked too, so the check fails closed.
  - The `import_issues` MCP tool calls `mapIssues` before it calls `PUT /v1/graph` (`src/operator/mcp-server.ts`). The throw becomes a 400, and the graph route is never called, so the active graph is not replaced.
  - Labels that only resemble the prefix, such as `profile-policy-exact` and `policy:exact`, stay plain labels.
- **Resolver**: unchanged. The 1.3 gate already returns `unavailable` with reason `exact-policy` for an alternate pull worker on an exact task, and `exact` with basis `exact-policy` for the matching worker. Spawn, mixed, and off keep the exact selection.
- **Docs**: the import skill of each host (`hosts/{claude-code,codex,opencode}/skills/import/SKILL.md`) now documents the escape hatch.
  - What it does: the task stays exact in every mode, and an alternate worker is told the task is incompatible while a matching worker can still take it.
  - When to use it: for hard tool, provider or compliance requirements. A plain `runner:` label is only a preference under enabled pull equivalence, which is off by default.
  - What happens on a bad value: the import fails and the graph is left unchanged. The fix is to correct the label, not delete it.
  - The Report section tells the operator how to present that failure.
  - Run and work skills and the host READMEs are left to task 4.3.

Equivalence stays off by default. No runner, claim, spawn, or selection path changes behavior. A task without `profilePolicy` loads exactly as before, so legacy, spawn, and mixed contracts are unchanged.

## Tests (deterministic, no model calls)

- `test/graph/load.test.ts`: `profilePolicy exact` loads beside the three selectors. Seven invalid values are refused with `code: schema`, naming the node and the key.
- `test/import/mapping.test.ts`, describe `profile-policy label`:
  - The spec scenario "Exact profile imported": all four labels are kept and the payload carries the three selectors plus `profilePolicy: exact`, both in the mapped node and after `parseGraph`.
  - The prefix is case-insensitive and the value trimmed. The label alone sets no selector, and repeating it is harmless.
  - Six invalid cases throw `ImportError` naming the issue and label: `excat`, an empty value, `EXACT`, `portable`, a valid label beside an invalid one, and an invalid label on a done (external) issue.
  - Look-alike labels stay plain.
- `test/runner/resolve-profile.test.ts`, describe `profile-policy:exact from import to resolver`:
  - Chains `mapIssues`, then `parseGraph`, then `resolveProfile`. The imported exact task is `unavailable`/`exact-policy` for a Codex pull worker, with no effective profile, and `exact` for a Claude worker. It stays exact in spawn and mixed.
  - The same issue without the label translates, which confirms that an explicit runner alone does not prohibit translation.
  - The typo fails at import.
- `test/slice/import.test.ts`: an in-process daemon adopts the exact epic and its payload carries `profilePolicy: exact`. Then:
  - `mapIssues` with `profile-policy:excat` throws.
  - A `PUT /v1/graph` with `profilePolicy: excat` returns 400 `schema` naming GH-2.
  - The active graph rev, the graph file bytes, and the `graph.imported` count are all unchanged. This is the spec scenario "Typo cannot weaken exactness".
- `test/host/exact-profile-policy.test.ts`: the three import skills contain the documented escape-hatch text.

## Validation

Targeted (first run): `npx vitest run test/import/mapping.test.ts test/graph/load.test.ts test/runner/resolve-profile.test.ts test/slice/import.test.ts` gave 4 files and 88 tests, all passing.

Full check, run once without retries: `npm ci --ignore-scripts && npm run build && npm run typecheck && npm test` exited 0. Build and typecheck were clean; 168 test files passed and 9 were skipped; 2024 tests passed and 21 were skipped.

`openspec validate provider-profile-equivalence --strict` reports the change as valid.

## Limitations

- The `import_issues` MCP path (map, then 400 before the PUT) is covered by reading the code plus the unit and slice tests. It is not covered by a stdio MCP slice test, because that suite is load-sensitive (see task 2.5's attempt-1 rejection).
- Nothing calls the resolver at claim time yet (tasks 3.x). "An exact task cannot be translated" is shown at the resolver boundary with an imported payload.
