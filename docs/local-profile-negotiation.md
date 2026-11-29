# Local profile negotiation (Codex and OpenCode work loop)

Provider-profile-equivalence task 4.1. This page describes how the shared Codex/OpenCode local work loop,
`hosts/codex/bin/work.mjs` (`orchestrator-work`), takes part in negotiated pull claims. The daemon side is described in
`docs/claims-preview.md` (task 2.3), `docs/negotiated-claim-artifacts.md` (3.3) and
`docs/negotiated-binding-lifecycle.md` (3.4). The Claude Code workflow and the remote worker loop are covered by task
4.2. The OpenCode execution adapter is covered by 4.4. Host skills and READMEs are integrated by task 4.3.

## Turning it on

A loop negotiates only when the operator gives it an execution profile:

```sh
orchestrator-work --runner codex --execution-profile ~/.config/orchestrator/codex-profile.json
# or: ORCH_EXECUTION_PROFILE=~/.config/orchestrator/codex-profile.json orchestrator-work --runner codex
```

The file is the `executionProfile` object of the protocol:

```json
{
  "protocol": 1,
  "runner": "codex",
  "inventory": [
    { "runner": "codex", "author": "openai", "model": "gpt-6.2-astra",
      "effortControl": { "kind": "levels", "levels": ["low", "medium", "high", "xhigh", "max", "ultra"] } }
  ]
}
```

- **What it describes.** The profile describes the worker environment this loop executes: its runner and the models,
  routes and controls it is configured for. The loop never builds a profile from the model of a chat session, the
  claimer, or a launch.
- **Startup check.** At startup the loop checks that the profile is a JSON object with `protocol` 1, a `runner` equal
  to `--runner`, and a nonempty `inventory`. Otherwise it exits with code 2 and names the problem. Everything else is
  validated by the daemon, which also computes the profile digest.
- **Stable digest.** The file is read once, so the digest stays stable for the life of the process.
- **Effort omission.** An OpenCode profile may set `features.effortOmission: true` only when the installed OpenCode
  adapter really sends no effort when a binding says effort `null` (task 4.4). The loop itself passes a `null` effort
  through as absent and never fills in a default.

Without a profile the loop behaves exactly as before:

- the claim body is `{ workerId, access: "local", runner }`;
- the stop rule reads `GET /v1/status` (`workByKind.<kind>.verdict`, else the older fields);
- no preview is read, and no claim key is sent.

## One cycle with a profile

1. **Preview.** `POST /v1/claims/preview` with `{ workerId, access: "local", runner, executionProfile }` and the worker
   token (`ORCH_WORKER_TOKEN`; the preview is a worker route). It never sends a claim key.
2. **Plan** (`claimPlan`):
   - **Recovery first.** The preview's `recovery` (this worker's own held or pending negotiated record) or its
     `pendingBinding`: send the negotiated claim with the same key, whatever `claimWith` and `negotiation` say. The
     daemon answers its owner's repeat from the record before any run check, so equivalence turned off, a mode change
     or a narrowed `allowedTargets` never turns it into an exact claim (which a negotiated record refuses with
     `claimNotOwned`). See "Recovery across policy changes" below.
   - `claimWith: "negotiated"` with a negotiated candidate, or with this worker's own pending binding: send a
     negotiated claim.
   - `claimWith: "negotiated"` whose only candidates are `claim: "exact"`: send an exact claim naming that task. Such
     a task is `profilePolicy: exact` on this runner, and an unnamed negotiated claim declines it. Without the name the
     verdict would stay `claim` while nothing is taken.
   - `claimWith: "exact"` with candidates: send the legacy exact claim. This covers equivalence off (the default),
     spawn or mixed mode, and a launch the worker already holds.
   - Otherwise there is nothing to claim.
3. **Negotiated claim.**
   - The body is `{ workerId, access, runner, executionProfile, claimKey, graphRev, policyDigest }`. The revisions are
     the ones the preview saw, so a stale preview is refused (`staleGraph`, `stalePolicy`), and the next cycle previews
     again.
   - A **202** receipt means the daemon is preparing the binding. The loop repeats the identical body after the
     receipt's `retryAfterMs` (at least 100ms), doubling up to 5s (`bindBackoffMs`).
   - The wait is bounded (`bindDeadline`): `--bind-wait-ms` (default 120000), and no later than the receipt's
     `expiresAt` plus 5s.
   - Past the bound, the cycle logs that the binding is still pending and returns. The next cycle's preview shows the
     worker's own `pendingBinding`, and the loop repeats the claim with the same key. A reservation that expires
     meanwhile is rolled back by the daemon.
   - A 202 is neither idle time nor a failed launch.
4. **Stop rule.** If nothing was claimed, the loop applies the preview's worker-specific `verdict` with the same
   words and the same idle timer as `workByKind` (`stopByWorkVerdict`):
   - `finished`, `stalled` and `human` stop the loop;
   - `idle` stops it after `--idle-exit-ms`;
   - anything else keeps it polling.

   `workByKind` is never read for the stop on this path. A Codex loop therefore does not exit while every parked task
   names Claude Code but maps to its profile. The loop then long-polls the event stream from status `latestSeq`.

### Answers and what the loop does

| Answer | Loop |
| --- | --- |
| Preview 404 (a daemon without the route) | Logs once and falls back to the legacy exact cycle for the rest of the process |
| Preview 400/409 (invalid profile, disallowed target with nothing to recover, access mismatch) | Logs the daemon's code and message, then stops: the same file cannot succeed |
| Preview 5xx | Logs it, waits, and previews again |
| Claim 200 | Works the launch (below) |
| Claim 202 | Bounded backoff (above) |
| Claim 400, `disallowedTarget`, `profileChanged` | Stops with the daemon's message |
| Claim `workerHoldsLaunch`, `negotiationUnavailable` or `disallowedTarget` after a held-launch plan (no `recovery`) | Sends the exact claim, which hands back an exact held launch |
| Claim 404 `nothingEligible`; 409 `reserved`, `notClaimable`, `ineligible`, `stale*`, `negotiationUnavailable`, `claimNotOwned` | Logs it (except 404), then applies the preview verdict and waits; the next cycle previews again |

## Recovery across policy changes

The preview separates recovering existing work from eligibility for new work (PPE repair 7.2):

- When this worker id holds a negotiated launch, or has its own unexpired reservation, made for the same execution
  profile digest, the preview answers 200 with `recovery: { claim: "negotiated", state: "held" | "pending",
  launchId, taskId, bindingId }`, even when equivalence is off, the run left pull mode, or the worker's targets were
  removed from `allowedTargets`. In the last case `negotiation` reads `{ available: false, code: "disallowedTarget" }`
  and `eligible` is empty: no new candidate is offered.
- A worker that holds an exact launch also gets a 200 preview after its target was narrowed away, with `held` and no
  `recovery`; the exact claim hands the launch back.
- A worker with nothing to recover still gets the 409 `disallowedTarget`, and a new negotiated claim is refused by
  the policy in force.
- The preview carries no token, brief, worktree or key. Only the negotiated claim with the original credential, claim
  key and profile digest gets the launch; another worker id, another key or an exact request gets no token. Recovery
  reuses the one reservation, binding, launch and attempt.

`test/provider-profile-equivalence/task-7.2/` covers this for the daemon and both worker loops.

## The claim key

- **Lifetime.** Each loop (`workerId` `<runTag>-<n>`) gets one random key: 32 bytes, base64url, 43 characters. It is
  created on the loop's first negotiated claim and kept in memory for the life of the process.
- **Reuse.** Every repeat presents the same key: after a 202, after a network failure the client retried for its
  whole window, after a lost answer, and in the next cycle. The daemon therefore hands a reservation or a bound launch
  back to its owner, under the same credential, key and profile digest (task 3.2).
- **Secrecy.** The key is sent only in the negotiated claim body. It is never in the preview, never logged, never
  written to the agent prompt or the worktree, and never in the loop's JSON result.
- **After a restart.** A restarted process has a new key. It cannot take over a binding the old process held: that
  binding expires (if reserved) or its lease lapses (if bound), as for any vanished worker.

## Working a negotiated launch

- **Runner check.** Before anything runs, the loop checks that the claim's runner (`binding.target.runner`, else
  `runner`) is its own kind. A claim for another kind is released with `keep` and counted as a failed start.
- **The warning.** A **translated** binding's warning is printed once, as a single stderr line, before the agent
  command line:

  ```
  cx-1: T1 WARNING profile translated (warning pw-6aaa660f5e2d38d0, rule coding-v1.complex.codex): requested claude-code/claude-opus-5-5/medium, executing codex/gpt-6.2-astra/medium: profile translated from ... under coding-v1 rule coding-v1.complex.codex; roles are routing policy, not measured equivalence
  ```

  - The line names the durable warning id, the rule, the requested profile and the effective profile.
  - An effort change adds `; effort ultra -> max (down)`.
  - A target with no adjustable effort reads `no effort; effort requested high; the target has no adjustable effort`,
    never the requested level.
  - It is printed once per warning id in the process. An exact binding (`outcome: exact`) prints nothing.
- **Execution.** The agent then runs from the claim's own runner block (`codex` or `opencode`), with the claim's
  `model` and `effort`. The daemon rebuilt that block, the brief and the commit policy for the bound target (task 3.3).
  A bound OpenCode claim runs only on its route. The route is built from the worker's route material
  (`--opencode-routes FILE`) and inventory, then checked against `opencode debug config --pure` in the worktree. A
  claim that fails is released before `opencode run` starts; see `docs/opencode-profile-adapter.md` ("Pull workers
  enforce the route before OpenCode starts").
- **Usage.** Usage is posted with the bound model.
- **Outcome.** The loop's result lists `bindingId` and `outcome` for each negotiated launch.

## Compatibility

- **No profile.** Byte-for-byte the legacy loop. Existing tests in `test/host/work-loop.test.ts` and
  `test/slice/codex-work.test.ts` are unchanged.
- **Profile, equivalence off (the default).** The preview answers `claimWith: "exact"` and `negotiationUnavailable`, so
  the loop claims exact work with the legacy body and never sends a claim key. No binding, no warning.
- **Profile, older daemon.** The preview returns 404, and the loop falls back to the legacy cycle.
- **Spawn and mixed runs.** The preview says `exact`, and nothing is translated.

## For task 4.3 (host integration)

The host skills and READMEs (`hosts/codex/README.md`, `hosts/codex/skills/work/SKILL.md`, `hosts/opencode/README.md`,
`hosts/opencode/skills/run/SKILL.md`) still describe the loop without a profile. They should document:

- `--execution-profile` / `ORCH_EXECUTION_PROFILE` and `--bind-wait-ms`;
- that the profile is operator configuration, never inferred from the chat model;
- the one-line WARNING;
- that equivalence stays off unless `runner.profileEquivalence.mode` is `pull-equivalent`.

## Tests

- `test/provider-profile-equivalence/task-4.1/fake-daemon.test.ts` runs the loop against a scripted daemon. It checks:
  - the request bodies and tokens, the claim key reused across three 202s, and the backoff spacing;
  - the bind-wait bound and the next cycle reusing the same key;
  - the single warning before the agent, and the stop on the preview verdict;
  - a refused profile, the fallback for a daemon without the preview, and the startup refusal;
  - the pure helpers.
- `test/provider-profile-equivalence/task-4.1/local-loop.test.ts` runs the loop against a real daemon:
  - a pull-equivalent Claude Code task is discovered and negotiated by a Codex loop with tokens on (one warning
    before `codex exec`, target model, usage);
  - the same run without a profile stops by the idle rule;
  - equivalence off with a profile claims exactly.
