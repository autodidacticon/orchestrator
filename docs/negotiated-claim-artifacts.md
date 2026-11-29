# Negotiated claim artifacts

This page covers provider-profile-equivalence task 3.3. A negotiated pull claim reserves a parked launch for one worker. Tasks 3.1 and 3.2 cover the reservation. Before the worker can execute the launch, every runner-dependent artifact is rebuilt for the bound target. The worker gets a token only after that. Bounded retries, expiry rollback and crash recovery are task 3.4.

## States

| Launch row | `pendingBinding` | Answer to the owner's repeated claim |
| --- | --- | --- |
| `claimable` | reserved, no `artifacts` | 202 with the same receipt |
| `claimable` | reserved with `artifacts` (staged) | 202 with the same receipt |
| `live` | none; `binding` holds the frozen record | 200 with the token and the target's artifacts |

A 202 receipt carries `launchId`, `taskId`, `workerId`, `bindingId`, `expiresAt`, `retryAfterMs` and the public binding. The public binding includes the artifact digest once the artifacts are staged. A 202 never carries a token, brief, brief path, worktree, environment, runner block, lease, or claim-key or credential hash. `pendingResponseProblems` in `src/launch/negotiation.ts` checks these rules, and the tests use it.

## Who does it

`settleNegotiatedBindings`, in each tick after the prepare jobs, works through every active reservation of a pull run. The claim request itself never stages or completes anything. A new reservation calls `wake()` so the tick runs promptly. In spawn or mixed mode nothing is completed; task 3.5 handles mode changes.

### 1. Stage (`stageBindingArtifacts`)

- The target is composed through `boundView(launch, target)`. This is the source row with the target's runner, model, effort and commit policy. The effort is absent for an omission binding.
- That view goes through the existing `briefInput` and `composeBrief`. The sandbox, permission, network and commit text therefore come from the run's authorized configuration for the target runner, never from the worker's profile. The brief gains a `binding` field and an "Execution profile" section covering:
  - the effective runner and model, with the route and endpoint-policy digest for OpenCode;
  - the effort, or "none: the target has no adjustable effort (requested ...)";
  - the commit policy;
  - the requested profile, the rule and the warning.
- For a local launch, `brief.json` and `brief.md` are written as `brief.json.<bindingId>.staged` and `brief.md.<bindingId>.staged`. Each file goes through a temporary name, a rename and mode 0600. The source brief stays in place, so a reservation that lapses can still serve an exact claimant the correct brief.
- A remote launch writes nothing at this step.
- One transaction rechecks the reservation and records `pendingBinding.artifacts`: the revision (the binding ID), a digest, `stagedAt`, the access mode and the staged file names. It also appends `launch.bindingStaged`. The record holds no content and no token: the digest leaves out the brief's `token`, and the environment is not part of it.

### 2. Complete (`completeNegotiatedBinding`)

1. **Read and check the digest.** A local launch reads the staged files back and checks them against the recorded digest. A remote launch composes again and compares. On a mismatch the record is dropped (`unstage`), the next tick stages afresh, and nothing is served.
2. **Remove stale runner files.** Every runner file of another kind is removed from `.orchestrator/`: `mcp.json` (Claude Code), `shim.env` (Codex) and `opencode.json` (OpenCode). The target's own file is written by the worker loop from the claim response.
3. **Gate.** `staleArtifactProblems` checks exactly what will be handed over: the brief JSON and Markdown, the claim response's `runner`, `model`, `effort`, `commitPolicy` and runner blocks, the agent environment, and the remaining files. It refuses any of these:
   - a field naming another runner, model, effort or commit policy;
   - a Codex sandbox block or an OpenCode permission block on another target;
   - Claude Code `allowedTools`, or another kind's sentences in the Markdown;
   - commit sentences that do not match the policy;
   - a source-provider credential in the environment (`ANTHROPIC_*`, `OPENAI_*`, `OPENROUTER_*`, `*_API_KEY` and the rest). Empty isolation markers do not count;
   - another kind's runner file;
   - any claim-key or credential hash.

   A refusal is logged and the launch stays pending.
4. **Promote and bind.**
   - The staged brief is renamed over `brief.json` and `brief.md`.
   - One transaction then rechecks four things: the reservation (same binding ID, unexpired), pull mode, task ownership, and that the worker holds no live launch.
   - If those hold, it writes the bound row: target `runner`, `model`, `effort` and `commitPolicy`; `binding: completeBinding(...)` with the artifact record and the removed files; `pendingBinding` cleared; `status: live` with the worker; the task's lease; `launch.profileBound`; and `launch.claimed`. The `launch.profileBound` event holds the public binding and the provisional source fields. A remote launch also gets its brief on the row.
   - If the transaction refuses, the source brief is composed again from the unchanged row and written back.

From then on, the launch row is the single source of truth. The claim response (`runnerBlocks`), `agentEnv` (`ORCH_COMMIT_POLICY`), the brief and submission sealing (`commitPolicyOf`) all read the target values. A bound launch's runner block also carries `profile`:
- the model and effort, and the effort action and control;
- the serving provider, the endpoint policy and its digest, and the adapter digest when known;
- `credentialRef: { runner, provider, source: 'worker' }`. The worker's own configuration for that route supplies the credential, and the daemon passes none.

A Claude Code target gets the same object under `claudeCode.profile`.

## Unchanged

- Exact claims, spawn and mixed launches: no `binding` field in the brief and no `profile` block.
- Equivalence is off by default. When it is off, no reservation exists and nothing here runs.
