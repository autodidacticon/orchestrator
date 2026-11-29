# Task 1.4 evidence: nested safe OpenCode model identifiers

GitHub issue #215, branch `task/GH-215/l1`, base `32bd144`. Recorded 2026-11-28.

## Implementation

The model shape lives in one place, `src/runner/selection.ts`. Every input surface already validates through it, so the change is made there and the policy/inventory check now shares it.

- **`OPENCODE_MODEL_PATTERN`** is now `^SEG(?:/SEG)+$`, where SEG is `MODEL_PATTERN`'s segment `[A-Za-z0-9][A-Za-z0-9._:-]*`. It was `^SEG/SEG$`.
  - It accepts a serving provider plus one or more model segments, such as `opencode/a/b` and `openrouter/deepseek/deepseek-v4.1-flash-1017`.
  - Each segment must start with a letter or digit. That refuses empty segments (`openrouter//m`, a leading or trailing slash), traversal (`.` and `..`), whitespace, shell metacharacters, backslashes, and inline `#variant`.
- **`splitOpencodeModel(model)`** splits a valid selector at its first slash into `{ provider, model }` and keeps the remaining model ID whole. It returns `undefined` for an invalid selector.
- **`modelMessage('opencode')`** and the `anyModelSchema` refusal text now mention nested segments. The existing assertions that match `/provider\/model/` still hold.
- **`isRouteModelId`** in `src/runner/equivalence.ts` now delegates to `OPENCODE_MODEL_PATTERN`, replacing its local split-and-check. Policy target cells and inventory entries therefore take the same shape as graph, import, configuration and price keys.
- Claude Code and Codex keep `MODEL_PATTERN`, so any slash still fails them.

Surfaces covered, all of them through `selection.ts`:

| Surface | Path |
| --- | --- |
| Graph load | `src/graph/load.ts`: `anyModelSchema`, then `isModelNameFor(runner, …)` |
| Import labels | `src/import/mapping.ts`: `isAnyModelName`, then `isModelNameFor` |
| File config | `src/config.ts`: `modelSchemaFor('opencode')`, plus `anyModelSchema` for `budgets.prices` keys |
| CLI (`daemon --set`, `orchestrator-ctl config --set`), HTTP `PUT /v1/config`, MCP start/configure | `src/runs/resolve.ts`: `overridesSchema` through `parseSetFlags`, `parseOverridePatch` and `foldRunnerArgs`. The MCP tool schemas take plain strings and defer to the route. |
| Inventory and policy | `src/runner/equivalence.ts`: `isRouteModelId` and `isTargetModelFor` |

The OpenCode command composition substitutes the model into the shell template. Because the segment character set has no shell metacharacters, a nested selector adds only `/`, which is already allowed. Nothing in `src/runner/opencode.ts` splits the model or builds a path from it.

Profile equivalence stays off. No resolver or runner behavior changed apart from accepting the additive syntax.

## Tests

- **New: `test/runner/nested-opencode-model.test.ts`** (58 tests), one group per area:
  - **Shape.** Valid nested selectors are accepted, including all 12 coding-v1 OpenRouter selectors, and each one splits to `openrouter` plus its `apiId`.
  - **Refusals.** 23 unsafe cases, one test each: empty, leading and trailing segments; `.` and `..`; `#high`; space, tab and newline; `;`, `$()`, backtick, `|`, `&&`, quote, `>` and backslash; a hyphen-leading segment; no slash; and empty.
  - **Unchanged rules.** The Claude Code and Codex shapes are unchanged.
  - **Inventory parity.** `isRouteModelId` and `isTargetModelFor` agree with the selection pattern over the whole corpus.
  - **Graph.** A nested selector loads whole, with or without `runner: opencode`. It is refused under `runner: codex` and `runner: claude-code`, and each unsafe selector is refused naming the node and `model`.
  - **Import.** The OpenRouter selector is kept whole along with its labels and effort. Unsafe labels are listed in `ignoredLabels`, and no `model` is set.
  - **File.** A nested `runner.opencode.model` and a nested price key are accepted. `priceFor` finds the full selector but not the bare API ID. Unsafe values are refused, and the selector is refused for `claude` and `codex`.
  - **CLI.** `--set` accepts `opencode.model` and a flat `model` under opencode. It refuses the selector under claude-code and for `codex.model`, and refuses traversal and `#variant`.
  - **HTTP/MCP patch.** The patch accepts the selector flat under opencode and namespaced under any kind, and refuses it for claude-code or codex. Unsafe selectors are refused naming `opencode.model` or `model`. `foldRunnerArgs` (MCP) gives the same result.
  - **Flat binding.** An unbound flat nested model still does not apply to a claude-code run.
  - **Launch and command.** A `runner: opencode` task is prepared with the nested selector whole at its effort, while the same selector without a runner gets the claude-code default. `composeOpenCodeCommand` puts the selector into the command whole.
- **Updated: `test/runner/equivalence.test.ts`.** The real execution-profile inventory validator refuses `openrouter//model`, `openrouter/../model`, a `#high` variant, whitespace and `$(id)`, naming `inventory.0.model`. The existing tests already cover a nested inventory entry being accepted and the unsafe target-cell refusals.
- **Updated: `test/runner/selection.test.ts`.** `opencode/a/b` was asserted invalid, which the spec now reverses. It is now asserted valid. The refusal cases `opencode//b`, `opencode/../b` and `opencode/a#high` replace it, and the graph refusal uses `opencode//b`.
- **Updated: `test/slice/config.test.ts`** (opencode daemon slice). Against a real daemon, `PUT /v1/config` with `opencode.model: openrouter/../model` returns 400 naming `opencode.model`. A flat `openrouter/deepseek/deepseek-v4.1-flash-1017` returns 200, and `config.json` records it as the applied model.

## Validation

- Targeted: `npm exec -- vitest run test/runner/nested-opencode-model.test.ts` gave 58 passed, `test/runner/equivalence.test.ts` gave 39 passed, and the opencode daemon slice test gave 1 passed.
- Full check, `npm ci --ignore-scripts && npm run build && npm run typecheck && npm test`, run once on each tree:
  - **Commit 67e4bf6** (core change and first tests): build and typecheck clean; 1922 passed, 20 skipped, 0 failed.
  - **Commit 956a1fa** (final tree: adds the inventory, launch and command tests): build and typecheck clean; 1923 passed, 1 failed, 20 skipped. The failure was `test/slice/store-postgres.test.ts` > "when its lock-holding session is terminated the daemon exits at once": `unflushedBatches` was 2 where 0 was expected. This is the same load-dependent Postgres case recorded in base commit 74937b9, and this change touches nothing it uses. That file run alone (`npm exec -- vitest run test/slice/store-postgres.test.ts`) gave 11/11 passed. The full check was not rerun.

## Limitations

- Host `SKILL.md` and operator help text still say "a `provider/model` id". The wording is still accurate, and `test/host/opencode-host.test.ts` pins the host skill text by hash, so it was left unchanged.
- No live OpenCode or OpenRouter call was made. Acceptance of the selector by a real OpenCode install is not verified here.
