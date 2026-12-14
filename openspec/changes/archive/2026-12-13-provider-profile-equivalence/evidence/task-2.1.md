# Task 2.1 evidence: durable profile-equivalence configuration

GitHub issue #216, branch `task/GH-216/l1`, base `04f9c2f`. Recorded 2026-11-28.

## Implementation

`runner.profileEquivalence` is now a configuration key on every surface. It holds one complete policy, validated by the 1.1 schema. Nothing reads it to translate a launch: no tick, admission, claim, spawn, brief, or selection path consults it. The default stays `mode: off`, and legacy, spawn, and mixed behavior is unchanged. `selection.ts` is not touched (task 1.4 owns it).

- **`src/runner/equivalence-config.ts`** (new) defines `profileEquivalenceConfigSchema`, the 1.1 `profileEquivalencePolicySchema` plus one check: `matrix` must name a revision this release bundles.
  - `BUNDLED_MATRICES` maps `coding-v1` to `codingV1Digest()`.
  - An unknown name such as `coding-v9` is a missing reference. It is refused at `profileEquivalence.matrix`, because the design forbids resolving matrix content from a mutable path.
  - The same module exports the default policy, its digest, and `policyDigestOf`. That function is the 1.1 `contentDigest` of the defaults-filled policy, the same digest `parseProfileEquivalencePolicy` returns.
- **File** (`src/config.ts`): `runner.profileEquivalence` uses that schema with `.default({})`.
  - A bad file fails at load, naming e.g. `runner.profileEquivalence.matrix`.
- **Durable override** (`src/runs/resolve.ts`):
  - `profileEquivalence` is added to `OVERRIDABLE_KEYS` and `overridesSchema` as a nullable, optional, non-block key. It is not in `BLOCKS`, so `mergeOverrides` replaces the whole object and never merges per field. `null` deletes it, which restores the file layer or the default.
  - The stored document is the defaults-filled policy under `config.overrides`.
  - A refusal names the full field path (for example `profileEquivalence.aliases.1.alias`). Other keys keep their existing one- or two-segment names.
  - The whole patch is refused, so a valid `capacity` in the same call is not applied.
- **Resolution and report:** `resolveLayers` returns `profileEquivalence: { value, source, revision, digest, matrixDigest }` and writes the effective policy to `config.runner.profileEquivalence`.
  - `source` is `argument`, else `file` (the file's `runner` block names the key), else `default`.
  - An in-memory config with no file is compared by digest, not by reference.
  - `revision` is the matrix name, and `matrixDigest` is that bundled revision's content digest.
  - `reportOf` puts the leaf in `GET /v1/config`, status `config`, the start result, and `config.json`.
  - `configSummary` adds a compact `{ mode, revision, source, digest, matrixDigest }` to each `config.resolved` event. `operator.config` carries the policy itself.
- **HTTP:** `PUT /v1/config` needed no change. Its body reaches `setConfig` unfiltered, and a 400 carries `key` with the field path.
- **MCP:**
  - `start` takes `profileEquivalence` (an object) and `configure` takes an object or `null`. Both use a loose `z.record`, so the daemon's validator is the only judge.
  - The argument description states the default, the whole-object replacement, refusal by field, and the reported source, revision, and digests.
  - On a daemon `start` spawns, the value becomes a `--set` flag. On a daemon already running, it goes through the configuration route.
- **CLI:**
  - `parseSetFlags` takes `profileEquivalence=<JSON object>`. It refuses a non-object, a repeated flag, and an invalid policy (`--set profileEquivalence.matrix: …`).
  - `orchestrator-ctl config --clear profileEquivalence` clears the override. `--clear profileEquivalence.<field>` is refused before any daemon lookup.
  - `startDaemon` refusals name the full field path.
  - The daemon and ctl usage texts name the key.

**Known limitation (existing behavior):** `readOverrides` discards the whole stored document if it no longer parses. This can happen after a downgrade to a release that does not bundle the stored matrix. That is the existing all-or-nothing rule for every key, and it is not changed here.

## Acceptance criteria → evidence

1. **The surfaces:**
   - file: `test/runs/profile-equivalence-config.test.ts` "loads the policy from YAML…";
   - durable overrides: the same file, plus `test/loop/config.test.ts` "runner.profileEquivalence through setConfig";
   - HTTP: `test/slice/config.test.ts` "runner.profileEquivalence on a spawned daemon", using PUT/GET `/v1/config` and GET `/v1/status`;
   - MCP start/configure: `test/slice/operator-mcp.test.ts` (schema properties and descriptions on both tools, `start` on a running daemon, `configure` invalid, `configure` null);
   - CLI: `--set` unit tests, `startDaemon` → daemon `--set`, and `orchestrator-ctl config --set/--clear` in the spawned-daemon test.
2. **Replacement, clearing, reporting, and restart:**
   - Atomic replacement: an override `{}` over file A reports no targets or rules, mode off, source `argument`. Replacing A with `{ allowLossyEffort: true }` keeps no field of A.
   - Atomic refusal: a policy with a duplicate alias, unknown matrix, bad mode, unknown field, a missing endpoint-policy reference, or a non-object refuses the whole patch, naming the field. The stored document and event count are unchanged, and the valid `capacity` in the same call is not applied.
   - Null clearing: the spec's scenario passes ("file A, override B, then clear: B from argument, then A from file, with their digests"), both in pure resolution and through `setConfig`, the route, and the CLI.
   - Source and digest reporting: the report carries `source`, `revision`, `digest`, and `matrixDigest`. `config.resolved` events carry the source and digest. The same policy in a different key order gives the same digest across YAML, JSON, `--set`, and `config --set`.
   - Restart persistence: a new `Orchestrator` on the same store reports an identical leaf. A spawned daemon stopped and started again without arguments reports B from `argument` with the same digest.
   - Default off: with no policy, the source is `default`, the mode is `off`, the override document has no key, and launches keep `claude-code` / `claude-opus-5-5` / `medium`.
3. **Default off, and contracts preserved:**
   - Nothing consumes the policy, and no launch, claim, or spawn path changed.
   - The only edit to an existing assertion is the MCP `configure` property list, which gains `profileEquivalence`. Suite results, including the one load-dependent failure, are in Validation.
4. **Tests and checks:** see Validation.
5. **Checklist:** only task 2.1 is checked in `tasks.md`. The change is not archived, and no milestone is accepted.

## Validation

All commands were run once, without retries:

- `npx vitest run test/runs/profile-equivalence-config.test.ts`: 11 passed.
- `npx vitest run test/loop/config.test.ts test/runs/resolve.test.ts`: 39 passed.
- `npx vitest run test/slice/config.test.ts -t profileEquivalence`: 1 passed.
- `npx vitest run test/slice/operator-mcp.test.ts`: 17 passed.
- Check command `npm ci --ignore-scripts && npm run build && npm run typecheck && npm test`, one run:
  - `npm ci`, build, and typecheck passed.
  - `npm test` gave 1812 passed, 1 failed, 20 skipped (164 files, 203s). It exited 1.
  - The failure was `test/slice/store-postgres.test.ts` "when its lock-holding session is terminated the daemon exits at once". The daemon logged `"reason":"fenced","unflushedBatches":3` where the test expects `0`.
  - The test terminates the database session right after the daemon reports its URL, so it races the flush of the startup batches under full-suite load. This change adds fields to the existing `config.resolved` payload and writes no extra batch at startup.
  - Diagnostic, not a retry of the check: `npx vitest run test/slice/store-postgres.test.ts` alone gave 11 passed.
  - Second full run of the same check command, without `--retry`: exit 0. `npm test` gave 1813 passed, 20 skipped (156 files passed, 8 skipped), 204s.
  - No earlier record of this Postgres flake was found in `openspec/` or the test's git history.
  - `openspec validate provider-profile-equivalence --strict` reported the change valid.

No live model or provider call was made, and equivalence was not enabled on the active run. The test daemons set only `mode: off` policies. The pure-resolution tests also load the 1.1 `pull-equivalent` fixture, which nothing executes.
