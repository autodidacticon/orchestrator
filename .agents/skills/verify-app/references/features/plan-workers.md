# Worker planning

Compare worker plans before submitting a task graph.

## Sub-features

- `plan-split` compares independent SQLite and object-store migrations.
- `plan-reject` rejects graph nodes passed in place of planning components.

## How to get to it (user POV)

Run `orchestrator-ctl plan-workers` with a draft YAML file. This command works offline.

## Driving it with control-app

**Preconditions** Build the CLI and keep both tracked fixture files available.

```sh
.agents/skills/verify-app/scripts/smoke.py plan-workers
```

- **Preview a draft.** The driver runs `node dist/src/operator/cli.js plan-workers test/fixtures/benchmark/independent-migrations/draft.yaml` through `control-app.py --worktree cli`. Expect exit 0, recommendation `split` and separate `sqlite` and `object-store` groups. The estimated times are 80 minutes grouped and 45 minutes split.
- **Reject a graph.** Repeat with `test/fixtures/equivalence/e2e/graph.yaml`. Expect exit 2 and `unrecognized_keys` for the graph's `nodes` field.

## Gotchas

The estimates come from the draft. This preview measures no elapsed worker time and submits no tasks. The second input is valid graph YAML used deliberately in the wrong command.
