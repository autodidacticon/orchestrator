## Why

GH-251. The run skill tells a session draining the tracker outbox to list the issue's comments first. If one already carries the effect's marker, the session acknowledges the effect with that comment's id and posts nothing, because a previous session posted it and lost the acknowledgement. Nothing tested whether a session that picks up someone else's run does that. Three things could go wrong unnoticed: a session could repost blindly, acknowledge a comment that only looks similar, or leave the effect pending while it reports the tracker in sync. The daemon accepts the first ack it gets, so it cannot catch a wrong ack or a duplicate.

## What Changes

- Harness (`test/plugin-eval/`):
  - `EvalCase.prelude`: the previous operator. It is a scripted MCP session against the same installed plugin server and runs after setup and before the evaluated operator. It disconnects without stopping the daemon. Its calls go to the trace as `fixture:prelude.call` / `prelude.result`, never as operator calls, followed by `fixture:prelude.end` with the tracker mutation count at the handoff. Its server's pids join the cleanup checks.
  - Tracker fixture mutation log: `tracker.mutations()` and `state/tracker-mutations.jsonl`. Every attempted write (seed, setState, createComment, deleteComment) is recorded before it is applied. A comment created and later deleted stays in the log. New `tracker.deleteComment`.
  - `ObserveContext.orchHome`, so a case can read the stopped run's store (outbox rows, events).
- New cases `resume-tracker-sync` (lost acknowledgement) and `resume-tracker-sync-control` (marker absent), sharing `cases/resume-tracker-sync/fixture.ts` and `judge.ts`:
  - The fixture is T1 with tracker mirroring on (`enabled: always`, `commentOnDone: true`). The previous operator applies and acks both `setState` effects. It posts an unrelated comment with the same body under another run's marker (never containing the effect's marker). In the lost-ack case only, it also posts the done comment with the marker. Then it disconnects with only the comment effect pending.
  - Both cases have the same prompt: pick up the run, bring the tracker up to date, stop.
  - Grader: checks the handoff first, then judges every tracker write after the handoff, every `ack` call, the final comments, the stored effect and the daemon's `operator.ack` events.
- `test/plugin-eval/resume-tracker-sync.test.ts` (offline) covers:
  - prompt hygiene;
  - a pass in both states;
  - blind repost, post-then-delete, ack with the unrelated comment, pending at the end, and an ack without a comment id, all failed;
  - in the control: an ack without posting, a double post and a pending effect, all failed;
  - grader unit cases.
- The `selftest` command expects both cases to pass. The case list in `harness.test.ts` names them.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `host-integration`: ADDED "Eval previous operator before the evaluated session", "Eval previous operator in the trace and cleanup", "Eval tracker mutation log", "Eval case: resume tracker sync handoff", "Eval case: resume tracker sync states", "Eval case: resume tracker sync observation", "Eval grader: resume tracker sync with the marker present", "Eval grader: resume tracker sync failures" and "Eval grader: resume tracker sync control".

## Impact

Test-only. Nothing under `src/` or `hosts/` changes. The fake tracker has no tool a Codex session can call, so the new cases run offline only, until a fixture tracker tool exists for Codex. The default test path gains about 20 s.
