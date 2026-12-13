# Capacity overrides

An operator can change how many launches may run concurrently and restore the previous configuration source.

## Sub-features

- `capacity-set` and `capacity-read` apply and inspect a runtime override.
- `capacity-clear` and `capacity-default` remove the override and inspect the fallback.

## How to get to it (user POV)

Use `orchestrator-ctl config --capacity 3` and `orchestrator-ctl config --clear capacity`. Read the resolved settings with `GET /v1/config`.

## Driving it with control-app

**Preconditions** Start with the [fresh daemon](core-smoke.md). Its scratch config leaves capacity unset. The helper performs startup automatically.

```sh
.agents/skills/verify-app/scripts/smoke.py capacity
```

- **Set.** The helper runs the capacity command through `control-app.py --worktree cli`. Expect exit 0 and `ok` true. An independent `control-app.py --worktree http` read of `/v1/config` must show `config.capacity.value` 3 with source `argument`.
- **Clear.** The clear command must return success. Read the same endpoint again and require value 2 with source `default`.

## Gotchas

Overrides persist in a run. Use only the disposable daemon. A capacity supplied by a real repository file would change the expected fallback.
