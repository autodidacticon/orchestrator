# Pause and resume

An operator can hold scheduling and release it again before any work starts.

## Sub-features

- `pause` and `pause-status` confirm the scheduling hold.
- `resume` and `resume-status` confirm the hold is cleared.

## How to get to it (user POV)

Use `orchestrator-ctl pause` and `orchestrator-ctl resume`. The current scheduling state is visible in `GET /v1/status`.

## Driving it with control-app

**Preconditions** The helper starts a [fresh daemon](core-smoke.md) with an empty graph state and no budget hold.

```sh
.agents/skills/verify-app/scripts/smoke.py pause-resume
```

- **Pause.** The helper sends `pause` to the slot URL through `control-app.py --worktree cli`. Require exit 0 and `paused` true. Confirm the same flag on a separate `control-app.py --worktree http` request to `/v1/status`.
- **Resume.** Run `resume` through the CLI. Require exit 0 and `paused` false, then confirm false through HTTP.

## Gotchas

A budget ceiling can prevent resumption in a populated run. This recipe never overrides a budget. On a fresh run the status can still say `graph not loaded` throughout both actions.
