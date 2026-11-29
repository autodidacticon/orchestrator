# Task 3.3 evidence: rebuild target execution artifacts before handover

GitHub issue #223, branch `task/GH-223/l2`, base `1e2f0f7`. Recorded 2026-11-29. The design is in `docs/negotiated-claim-artifacts.md`.

## Implementation

**`src/launch/negotiation.ts`** (pure). New pieces:
- `PendingBinding.artifacts` (`BindingArtifacts`): the revision (the binding ID), the digest, `stagedAt`, the access mode, and the files staged and removed. It holds digests and names only, never content.
- `boundFields` and `boundView`: the target's runner, model, effort and commit policy on a launch. The effort is absent for an omission binding.
- `briefBindingOf` and `artifactDigest`. The digest covers the brief JSON without its token, the Markdown, and the target settings.
- `RUNNER_ARTIFACT_FILES`, `stagedName` and `SOURCE_CREDENTIAL_ENV`.
- **`staleArtifactProblems`**, the completion gate, which checks:
  - the brief JSON's runner kind and commit policy, and Codex, OpenCode or Claude blocks on the wrong target;
  - that the binding is the same one and its effective profile is the bound target;
  - the Markdown: other kinds' sentences, commit sentences that do not match, and the bound model;
  - the response's runner, model, effort and commit policy, and stale or missing runner blocks;
  - `ORCH_COMMIT_POLICY` in the environment, and source credentials (empty isolation markers are ignored);
  - other kinds' runner files, and claim-key or credential hashes.
- **`pendingResponseProblems`**: a 202 answer carries no token, brief, brief path, worktree, environment, runner block, lease, hash or `ORCH_TOKEN`.

**`src/brief/compose.ts`.** `ComposeOptions.binding` adds `BriefJson.binding` and an "Execution profile" section (`bindingLines`) covering:
- the effective runner, the full model ID, and the route with its endpoint-policy digest;
- the effort, or "none: the target has no adjustable effort (requested X)";
- the commit policy;
- the requested profile and rule, and the warning ID and message.

**`src/launch/launch.ts`.** `remoteBrief` takes optional compose options, so it can pass the binding.

**`src/loop/orchestrator.ts`.**
- **`stageBindingArtifacts`** composes the target through `boundView`, the existing `briefInput` and `composeBrief`. The sandbox, permission and commit policy therefore come from the run's authorized target configuration. A local launch writes the staged brief files atomically (temporary name, rename, mode 0600), and the source brief stays in place. One transaction rechecks the reservation, records `artifacts` and appends `launch.bindingStaged`.
- **`completeNegotiatedBinding`**, in order:
  1. Checks the staged digest, or composes a remote brief again. On a mismatch it calls `unstage`.
  2. Removes the other kinds' `mcp.json`, `shim.env` and `opencode.json`.
  3. Runs the gate over exactly what will be handed over.
  4. Promotes the staged brief.
  5. In one transaction, rechecks the reservation, pull mode, ownership and the worker, then writes the bound row: target runner, model, effort and commit policy; `binding`; live; the lease; `launch.profileBound` with the provisional source fields; and `launch.claimed`.
  6. If the transaction refuses, writes the source brief back.
- **`settleNegotiatedBindings`** is the tick pass. It runs only in pull mode, and not while the run is paused or held, matching the claim paths and the spawn pass. A new reservation calls `wake()`.
- **How the gate reads the Markdown.** It checks only the sections the composer writes: Execution profile, Definition of done, Workspace and Reporting. Its markers are matched at the start of a line. So a task description, a dependency summary or carried context that quotes another runner's sentences (for example "the Codex sandbox" or `orchestrator_heartbeat`) never blocks a binding. `binding.effective` is compared with `canonicalJson`, so key order after a Postgres JSONB reload cannot fail the comparison.
- **`runnerBlocks`** is factored out of the local claim response. A bound launch's block also carries `profile`: model, effort, effort action and control, serving provider, endpoint policy and its digest, adapter digest, and `credentialRef { runner, provider, source: 'worker' }`. A Claude Code target gets it as `claudeCode.profile`.

**`src/loop/tick.ts`.** It calls `settleNegotiatedBindings` after the prepare jobs.

## Boundaries

- This is a single happy-path completion. Bounded preparation retries, expiry rollback, crash points and recovery are left to 3.4. `src/crash.ts` is out of scope, so no new crash points were added. A failure leaves the reservation pending, and the next tick tries again without limit.
- If the daemon crashes between promoting the brief and the bind transaction, the translated brief is left on disk next to an exact row. 3.4's recovery must handle this case using the durable `pendingBinding.artifacts` record.
- **Deviation:** the 3.2 notes assign completion to 3.4. This task adds the thin completion step (`completeNegotiatedBinding`), because "before success" cannot be shown without a success path. 3.2's test `complete()` helper does not patch the row's runner fields. The bound row written here does, and it is now the single source of truth.
- **Known limits, left for 3.4:**
  - When a reservation lapses, its `*.staged` brief files stay in `.orchestrator/`. They hold the launch token and the translated brief, and nothing serves them.
  - Stale runner files removed before the gate or the transaction are not restored when it refuses. The worker loop writes its own files.
  - Retries are unbounded.
  - A remote launch may bind to a daemon-commit target. The remote push/seal eligibility rule is not enforced here.
- The 3.2 contract is kept: the first claim and every pending repeat answer 202, and the claim request never completes anything.
- Equivalence stays off by default. No configuration default changed, and the active run's runner and policy are untouched. Exact, spawn and mixed launches get no `binding` field and no `profile` block. No model was called.

## Tests

`test/provider-profile-equivalence/task-3.3/artifacts.test.ts` has 14 tests and makes no model calls.

T1's task description quotes Codex and OpenCode brief sentences. The Codex and OpenCode bindings still complete, which covers the untrusted-text case. A paused run completes nothing, and the reservation completes after resume.

**Claude to Codex under workspace-write with daemon commits**, on SQLite, the journal over SQLite, and the journal over Postgres:
- The 202 is secret-free. After staging, the repeat gets the same receipt and the source brief is unchanged on disk. No event carries the token.
- After the tick, the row is the Codex target, live, with its lease. `binding.artifacts.removed` is `['mcp.json']`, and there is one `profileBound` event.
- The owner gets 200 with the token. The `codex` block has workspace-write settings, `ORCH_COMMIT_POLICY: daemon` and `profile`, and there is no `opencode` block.
- The handover passes the gate. The brief has the Codex runner block, the daemon commit text and the warning ID, and none of the agent-commit text.
- No `mcp.json`, staged or temporary file is left. The daemon's `ANTHROPIC_API_KEY` and `OPENROUTER_API_KEY` values appear nowhere.

**Claude to OpenCode/OpenRouter (DeepSeek V4 Pro):**
- `opencode.profile` has the full model ID, `effortAction: preserve`, the endpoint policy and its digest, and `credentialRef` naming openrouter.
- No credential is in the environment.
- The brief names the model, route and digest and has only OpenCode sentences.

**Omission (Claude haiku/high to Qwen3 Coder Next):** the row and the response have no effort, `profile` has `effort: null` with omit and unadjustable, and the brief says it has no adjustable effort.

**Remote launch:** the brief on the row is rebuilt, the response has no worktree, and the handover passes the gate.

**Refusals:**
- **Lapsed reservation:** it is not completed, the source brief stays, and an exact claimant gets the Claude brief with no binding and no `codex` block.
- **Tampered staged brief:** its digest fails, it is unstaged, and the next tick completes it with the correct brief.
- **Gate refusal:** an injected `ANTHROPIC_API_KEY` in the environment keeps the launch claimable and unpromoted, with no `profileBound` and a secret-free 202. Once the key is removed, the next tick completes the launch.
- **Equivalence off:** exact claims have no binding text.

**Pure gates:** a consistent set passes, and each of 21 kinds of mutation is named. The `pendingResponseProblems` cases are covered too.

**Mutation checks**, each run on the task-3.3 tests and reverted with `git checkout`:
1. With stale-file removal skipped, 7 tests fail: the gate refuses completion while `mcp.json` remains.
2. With the gate disabled, the gate-refusal test fails.
3. With the bound row's runner and model not patched, 7 tests fail.

## Validation

- After the review fixes (commit fa96b80), `npx vitest run test/provider-profile-equivalence test/loop/negotiation.test.ts test/slice/negotiation-route.test.ts test/loop/claims-preview.test.ts test/loop/remote-brief.test.ts test/loop/remote-claim.test.ts`: 97 passed.
- The check command `npm ci --ignore-scripts && npm run build && npm run typecheck && npm test` was run in full four times:
  1. **Failed at typecheck.** The test used a `skip` field that does not exist on `Backend`; it was fixed to `it.skipIf(!b.available)`.
  2. **On 8ef3d53, sleep-tainted** (details below).
  3. **On 8ef3d53, passed.**
  4. **On fa96b80, after the review fixes:** exit 0, run once with no retries. 176 test files passed and 9 were skipped; 2136 tests passed and 21 were skipped.

  The 8ef3d53 runs in detail:
  - **Sleep-tainted run failed:** exit 1, 19 tests failed in 18 files, and 2116 passed. Every failure was a timeout of roughly 800 s: 15,543 s of test time fell inside a 1,574 s run, which looks like the host slept. None of the failures is in negotiation, brief or claim code.
  - **The 18 failing files on their own:** 340 tests passed and 1 was skipped.
  - **Run 2 passed:** 176 test files passed and 9 were skipped; 2135 tests passed and 21 were skipped. The test count rose from 2122 at base by the 13 tests in task-3.3.
  - The second run is a rerun after a host-sleep failure, not a clean first pass.
