# Task 3.6: preserve remote execution and scheduling constraints

GH-226, branch `task/GH-226/l1`, base `7d2e5b3`.

Provider profile equivalence stays off by default. Nothing here changes exact, spawn or mixed behaviour. Every new check runs only on the negotiated path, which exists only in pull mode with `runner.profileEquivalence.mode: pull-equivalent`.

## Behaviour

These follow the pull-runner delta "Translation preserves execution constraints", scenario "Remote policy is incompatible".

**One rule.** `executionConstraintRefusal` in `src/launch/negotiation.ts` is pure. It returns a reason and a detail, or nothing. The checks run in this order:
- `accessMismatch`: the worker's access is not the launch's.
- `commitPolicyChanged`: the commit policy recorded on the target is not the one its runner is authorized for now. That happens when an operator changed `runner.<kind>.commit` or the Codex sandbox while the binding was pending.
- `remoteNeedsAgentCommit`: a remote launch with a target whose runner commits as the daemon. A remote submit is sealed through origin from the tip the worker pushed, and the daemon holds no tree to commit. So the target cannot meet the remote push/seal contract. This is the same rule and reason that admission uses (`src/loop/tick.ts`), and the detail names the `commit` key to set. The commit policy is never rewritten to fit, and a remote agent commit never becomes a local daemon commit.

A local launch accepts either commit policy, as before.

**Where it applies** (`src/loop/orchestrator.ts`):
- **`eligibilityFor`**, after the resolver's answer and before the backoff check. The named claim, the unnamed claim, the reservation recheck and the preview all decide through it, so they agree:
  - the named claim gets 409 `ineligible` with the reason;
  - the unnamed claim gets 404 `nothingEligible`, listing the launch under `incompatible` with the reason;
  - the preview lists it under `incompatible`;
  - nothing is written in any of these cases.
- **The preview's `preparing` count.** It used to call `bindingOf` directly. It now leaves out tasks whose target the run's access rules out, so a Codex worker on a remote daemon-commit run is not told that work is coming.
- **The settle pass.** For an unexpired, unpromoted reservation it rechecks the constraint against the configuration in force. If the check fails, the reservation is rolled back with the new reason `constraintsChanged`. This spends no attempt and keeps the launch id, token, branch, base and the task's lease.
- **The bind transaction**, next to 3.5's `retargetRefusal`. A policy change that lands mid-promotion is refused there. The source brief is restored, and the next pass rolls the reservation back with `constraintsChanged`.

**Accounting is unchanged by design.**
- A binding never creates a launch. It updates the parked row in place: runner, model, effort, commit policy, `binding`, live, and the lease timestamps.
- Launch id, task, branch, base SHA, attempt, launch number, token, worktree, access and graph revision stay as they are, and so does the task's lease, which still points at this launch.
- Admission counts the task as running, which takes one capacity slot. It holds the task's scope through `held`, which counts running tasks and any task with a claimable launch. Its dependants become ready only after it integrates.
- These hold in every binding state: reserved, bound, and rolled back.

## Tests

`test/provider-profile-equivalence/task-3.6/constraints.test.ts` has 12 tests.
- **Unit tests of `executionConstraintRefusal`.** They cover each reason and its order, and check that the detail names the `commit` key for Codex and Claude Code. Remote with an agent-commit target and local with either policy pass.
- **Remote run, Codex under the default workspace-write sandbox (daemon commit).**
  - The named claim gets 409 `ineligible`/`remoteNeedsAgentCommit`, with the detail naming `runner.codex.commit`. The unnamed claim gets 404 with `incompatible` naming the reason. The preview has no eligible work, names the reason, and shows `claimable 0, preparing 0`.
  - Nothing is written: the row is identical and there is no `launch.bindingReserved` event, including after a tick.
  - The exact remote claim of a Claude Code worker still gets 200 with `access: remote` and the same launch, branch and base, and no `worktree`. The configuration is untouched.
- **Preparing count.** A remote task still preparing counts as `preparing: 0` for the Codex worker when Codex commits as the daemon, and `preparing: 1` when `runner.codex.commit: agent`.
- **Remote run with `runner.codex.commit: agent`.**
  - The preview lists the launch as negotiated, with an effective `commitPolicy: agent`.
  - Reserve, then tick: the bound row is `live`, runner `codex`, commit policy `agent`, access `remote`, no worktree.
  - The retained fields are identical before reservation, after reservation and after binding: `launchId`, `taskId`, `branch`, `baseSha`, `attempt`, `launchNo`, `token`, `worktree`, `access`, `graphRev`, the lease's launch, and the task's attempts. There is still one launch.
  - The owner's 200 is remote-shaped: no `worktree` or `briefPath`, the same token, branch and base, `ORCH_COMMIT_POLICY` not `daemon`, and a brief that tells the worker to push the branch to origin. There is one `launch.claimed` with `access: remote`.
  - Codex under `danger-full-access` derives the agent policy and is eligible remotely.
- **Policy changed while the binding is pending.**
  - Remote, agent to daemon: the settle pass rolls the binding back with `constraintsChanged`. No `profileBound` is recorded and the retained fields are unchanged. The next negotiated claim is refused with `remoteNeedsAgentCommit`, and the exact claim works.
  - Local, daemon to agent: the binding is rolled back with `constraintsChanged`. A new reservation records `agent` and binds.
  - Mid-promotion: the fault hook changes the policy at `binding.afterPromote`. The bind transaction refuses, with no `profileBound` and no `claimed`. The next tick rolls back with `constraintsChanged`, and the row has the same token and source brief.
- **Scheduling accounting**, with capacity 2. T1 has scope `src/a/**`. T2 overlaps it with `src/a/x.ts`. T3 depends on T1. T4 is independent.
  - Through reserve and bind, T1's retained fields are unchanged and T1 still has one launch. T2 stays deferred for scope overlap and T3 has no launch.
  - Status counts T1 once, as Codex working. `claimableByKind` shows only T4.
  - T4 is claimed, submitted and integrated, which frees its slot, and still neither T2 nor T3 starts.
  - T1 is submitted under its bound policy and integrates, with its attempts unchanged. Then T2 and T3 each get a launch.
- **Expired reservation**, with capacity 1. A reservation that expires and rolls back keeps the retained fields and the slot. T5 does not start, and T2 stays deferred.

**Mutation checks.** Each guard was disabled in turn and the 3.6 tests were run. Every mutation fails at least one test:

| Guard disabled | Failing tests (of 12) |
| --- | --- |
| constraint check in `eligibilityFor` | 2 |
| constraint filter in the preview's `preparing` count | 1 |
| `constraintsChanged` rollback in the settle pass | 3 |
| constraint recheck in the bind transaction | 1 |

## Changed tests outside the declared scope

The coordinator approved a scope extension (coordination commit `b86c6a0`) for these two tests. Each bound a remote launch to Codex under the default workspace-write sandbox, which commits as the daemon. That is exactly what 3.6 now refuses, and they were the only failures in a full run of the implementation tree:
- `test/provider-profile-equivalence/task-3.3/artifacts.test.ts`, "a remote launch": now sets `runner.codex.commit: agent`, and the bound row's expected `commitPolicy` is `agent` instead of `daemon`.
- `test/provider-profile-equivalence/task-3.4/recovery.test.ts`, "a remote launch interrupted after its intent": now sets `runner.codex.commit: agent`.

No other assertion changed.

## Check

I ran `npm ci --ignore-scripts && npm run build && npm run typecheck && npm test` once on the final code tree, `9289055`, with no retries. Only this evidence file changed after that commit.

- **Result:** exit 1. Test files: 182 passed, 1 failed, 9 skipped. Tests: 2265 passed, 1 failed, 21 skipped.
- **The one failure** was `test/slice/store-postgres.test.ts`, "when its lock-holding session is terminated the daemon exits at once". A shutdown log line under full-suite load did not contain `"unflushedBatches":0`.
  - It is unrelated: the file does not touch negotiation.
  - Run alone with `npx vitest run test/slice/store-postgres.test.ts`, it passed 11/11.
  - It also passed in the earlier full run of the implementation tree.

Earlier check runs:
- **On `bc4e8b2`:** the run stopped at typecheck. Four `e.payload` "possibly undefined" errors in the new test were fixed in `9289055`.
- **On `a5b32f0`**, before the approved test edits: this was a discovery run, `npm run build && npm test`, with no `npm ci` and no typecheck. Typecheck would have failed on that tree with the errors above. The 3.3 and 3.4 edits were made while it ran. Result: 2264 passed and 21 skipped. The only failures were the two out-of-scope remote tests listed above.

Targeted runs on the final tree:
- `test/provider-profile-equivalence/task-3.6`: 12/12 passed.
- `test/provider-profile-equivalence/task-3.3` and `task-3.4`: 81/81 passed.

## Limitations

- The remote push/seal contract is modelled as it is at admission: the target's commit policy must be `agent`. On a remote launch, the push is done by the report tool's MCP server or by the worker loop, outside the agent's sandbox. So Codex `networkAccess` is not a constraint, and no further sandbox rule was invented.
- `docs/negotiated-binding-lifecycle.md` is out of scope. The new transition belongs there: a reserved or staged binding goes back to parked with `launch.bindingRolledBack` (`constraintsChanged`) when its target no longer satisfies the launch's constraints. Task 6.3 or the coordinator should add it.
- `accessMismatch` cannot be reached through the claim routes today, because both refuse a worker whose access is not the run's before negotiating. It is defence in depth for the recheck and the bind transaction.
