# Orchestrator Feature Map

Follow [the launch and isolation instructions](../../SKILL.md) from the repository root. Build once with `npm run build`. Run `.agents/skills/verify-app/scripts/smoke.py all` for the sweep or pass one feature name. Each invocation owns its slot through cleanup.

## Sweep order

1. [Worker planning](plan-workers.md) compares grouped and split plans offline and rejects a submitted graph as a draft.
2. [Daemon startup and discovery](core-smoke.md) checks readiness, an empty run and the derived npm permissions.
3. [Capacity overrides](capacity.md) sets the worker limit and restores its default.
4. [Pause and resume](pause-resume.md) checks both transitions through a separate status read.
5. [Antigravity (`agy`) planning and toolchain](agy-toolchain.md) plans workers and verifies `agy` runner configuration, defaults, toolchain discovery and status buckets.
6. [Graph import](graph-import.md) loads a dependency, rejects a self-loop and verifies the accepted revision on disk.

The five online recipes share a fresh pull-mode daemon during a sweep. Each individual online run includes the startup checks. The graph runs last so earlier checks see an empty run. No model, tracker, remote repository or Postgres server is needed.

## Proof

Use the printed `.agents/evidence/<run>-sweep.json` to find each action and readback. A complete sweep has 23 step artifacts, including two expected rejections. A failed attempt leaves its individual artifacts for diagnosis. Record the failed precondition and rerun from a fresh slot.
