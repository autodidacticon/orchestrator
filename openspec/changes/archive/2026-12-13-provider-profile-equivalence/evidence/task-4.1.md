# Task 4.1 evidence: profile negotiation in the local Codex/OpenCode work loop

GitHub issue #228, branch `task/GH-228/l1`, base `ed53943`. Recorded 2026-11-29.

## Implementation (`hosts/codex/bin/work.mjs`)

- **Configured profile.**
  - Input: `--execution-profile FILE`, or `ORCH_EXECUTION_PROFILE`. The file is the protocol's `executionProfile`
    object and is operator configuration for the worker environment. It is never built from a chat, claimer or launch
    model.
  - `loadExecutionProfile` refuses at startup, with exit 2, a file that is not a JSON object, or has a protocol other
    than 1, a `runner` other than `--runner`, or an empty inventory. The daemon validates the rest.
  - Without a profile the loop is unchanged: legacy claim body, `GET /v1/status` stop rule, no preview, no key.
- **Worker-specific discovery and verdict.** Each cycle with a profile does the following:
  - It calls `POST /v1/claims/preview` with the profile and the worker token. `authHeaders` now lists the preview as a
    worker route.
  - `claimPlan` picks one of:
    - a negotiated claim, for a negotiated candidate or the worker's own pending binding;
    - an exact claim naming a `claim: "exact"` candidate on the negotiated path (a `profilePolicy: exact` task), so it
      does not spin;
    - an exact claim when the preview says `claimWith: "exact"` (equivalence off, spawn/mixed, a held launch);
    - none.
  - With nothing claimed, the stop rule is the preview's own `verdict`, through the existing `stopByWorkVerdict`, never
    `workByKind`.
  - A daemon without the preview route (404) turns the loop back to the legacy cycle. A refused profile (400/409)
    stops the loop with the daemon's code and message.
- **Claim key.**
  - Each loop gets one 32-byte base64url key (`newClaimKey`), created lazily and kept in memory per `workerId` for the
    process lifetime.
  - Every repeat presents it again: after a 202, a thrown retry window, or in the next cycle.
  - It is never logged, never in the preview, the prompt or the result.
- **202 with bounded backoff.**
  - `negotiate` repeats the identical body after the receipt's `retryAfterMs`, at least 100ms and doubling up to 5s
    (`bindBackoffMs`).
  - The bound is `bindDeadline`: the earlier of `--bind-wait-ms` (default 120000) and the receipt's `expiresAt` plus
    5s. Past it, the cycle logs and previews again with the same key.
  - Stop signals end the wait.
- **Warning before execution.**
  - `work()` first checks that the claim's runner (`binding.target.runner`, else `runner`) is the loop's kind. If not,
    it releases with keep.
  - For a translated binding it prints one stderr line (`translationWarning`), once per warning id, before the agent
    command line. The line names the warning id, the rule, the requested and effective runner/model/effort, and any
    effort loss. An omitted effort reads "no effort"; an exact binding prints nothing.
  - A `null` effort is passed through as absent.
- **Docs.** `docs/local-profile-negotiation.md` covers the cycle, the answer table, key handling, compatibility, and
  what task 4.3 must integrate into host skills and READMEs. No skill, README, daemon or adapter file was changed.

## Tests (new, task-scoped)

**`test/provider-profile-equivalence/task-4.1/fake-daemon.test.ts`** (11 tests). The real `work.mjs` runs against a
scripted HTTP daemon.

- **Request bodies and tokens.**
  - The preview carries the profile and the worker token, and no key.
  - Four claims (three 202s, then the 200) share one byte-identical body, including the same 43-character key and the
    preview's `graphRev` and `policyDigest`.
  - Status is read with the operator token.
- **Backoff and the bound.**
  - Repeat gaps are at least 55, 115 and 235ms for `retryAfterMs` 60.
  - Under `--bind-wait-ms 1000` the first cycle gives up after two claims, and the next cycle completes with the same
    key.
- **The warning.** Exactly one WARNING line, before the `codex exec -m gpt-6.2-astra` line. The agent received the
  target model and the brief. The stop came from the preview verdict while status `workByKind.codex` said finished.
- **Key secrecy.** The key is absent from stderr, stdout and the prompt.
- **Refusals and fallback.**
  - A preview 400 stops the loop without a claim.
  - A preview 404 falls back to the exact legacy body `{ workerId, access, runner }`.
  - A profile for another runner exits 2.
- **Pure helpers.** `claimPlan`, `bindBackoffMs`, `bindDeadline`, `translationWarning` (including omission and
  remap), `loadExecutionProfile`, `newClaimKey`, `parseWorkArgs` and `authHeaders`.

**`test/provider-profile-equivalence/task-4.1/local-loop.test.ts`** (3 tests). A real daemon (slice harness) with
`test/agents/fake-codex.ts` as the codex command.

- **Translated, tokens on.** In a pull-equivalent run where T1 is a Claude Code task:
  - Status shows `claimableByKind.codex` 0 and `workByKind.codex.claimable` 0.
  - The Codex loop with a profile negotiates T1: the log shows the 202 receipt line, then the 200. The launch is bound
    with runner `codex`, model `gpt-6.2-astra`, outcome `translated`, and source `claude-code`.
  - Exactly one WARNING line carries the durable warning id and rule, before `codex exec -m gpt-6.2-astra`. There is
    one `launch.profileBound`. Every `operator.claim` is `negotiated: true`. Usage was posted with the bound model.
  - T1 is done, and the loop stopped on its preview verdict.
- **Legacy contrast.** The same run with no profile: the loop stops by the idle rule
  (`nothing claimable for codex for 1500ms`). T1 stays claimable with no reservation, and no claim negotiated.
- **Equivalence off (the default) with a profile.** The Codex task is claimed exactly and done, with no binding and no
  `launch.bindingReserved`. No claim negotiated, there is no warning, and the stop came from the preview verdict.

The pre-existing work-loop tests (`test/host/work-loop.test.ts`, `test/slice/codex-work.test.ts`, others) are
unchanged and pass. They cover the unchanged legacy path.

## Validation

- `npx vitest run test/provider-profile-equivalence/task-4.1/`: 2 files, 14 tests passed.
- Full check, run once with no retries, on the commit carrying the code and tests:
  `npm ci --ignore-scripts && npm run build && npm run typecheck && npm test`. It exited 0 with 186 files passed and
  9 skipped; 2306 tests passed and 21 skipped.

## Limitations

- The loop is tested with `--runner codex`. The OpenCode path uses the same `profileCycle`, `negotiate` and `work()`
  code, and the existing OpenCode loop tests cover its exact path. A translated OpenCode run depends on the adapter
  (task 4.4: variant/endpoint enforcement, omission sending no effort) and on an OpenCode allowed target. It is not
  exercised end to end here.
- The claim key lives in process memory. A restarted loop cannot reclaim a binding its previous process held: the
  daemon rolls back a lapsed reservation or ends a lapsed lease, as for any vanished worker.
- Host skills and READMEs are not updated (task 4.3). `docs/local-profile-negotiation.md` lists what they need.
- Equivalence stays off by default. This run's runner and policy were not changed, and no live model was called.
