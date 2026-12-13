---
name: verify-app
description: "Verify Orchestrator changes through the built orchestrator-ctl CLI and the daemon HTTP API. Use for worker planning, toolchain discovery, capacity, pause and resume, or graph import. Capture evidence without touching a live run."
---

# Verify Orchestrator

Read the [Feature Map](references/features/README.md) and the recipe matching the change. The operator CLI and HTTP API are the surfaces under test. MCP, host plugins, the graph viewer, remote pools and model-backed work need separate coverage.

## Doctor

Run from the repository root with Git, Python 3, npm and Node.js 22.13 or newer. Use `--worktree` even in the main checkout. Each path gets a separate port and state directory.

```sh
.agents/bin/control-app.py --worktree doctor
.agents/bin/control-app.py --worktree info
```

Expect `http_listening` to be false and `managed_processes` to be empty. Check that `state_dir` is unused. An occupied slot may belong to another verification. Leave it alone and use a different checkout. Doctor reports the slot, while the launch checks below establish application readiness.

## Launch

Install dependencies with `npm ci` if missing, then rebuild the working tree. The helper runs preflight, launches the daemon for online features, drives the selected checks and cleans up in one invocation.

```sh
npm run build
.agents/skills/verify-app/scripts/smoke.py all
```

The helper clones the local Git HEAD into the slot as a test target. It runs the **current build** from this checkout against that target. The scratch `orchestrator.yaml` sets `apiBind` to `127.0.0.1`, `apiPort` to the slot port and `runner.mode` to `pull`. A private `HOME` and `ORCH_HOME` isolate SQLite, graph files and run records. The helper passes no inherited operator URL, tokens or database configuration.

The launch uses `control-app.py --worktree launch --wait-http /readyz -- node dist/src/main.js --repo` with the clone path. It matches the PID, repository and URL in `daemon.json` to the launch before driving the CLI. A fresh instance must answer `status` with `graph not loaded` and discover the npm test command.

## Drive

Run one named recipe in place of `all` for a focused check. For example, after building, run `.agents/skills/verify-app/scripts/smoke.py graph-import`. The [executable helper](scripts/smoke.py) uses `control-app.py --worktree cli` with `node dist/src/operator/cli.js` and an explicit `--url` for online commands. It uses `control-app.py --worktree http` for API assertions. The offline `plan-workers` recipe needs no daemon. Avoid bare `orchestrator-ctl` commands here because they can discover or revive a real run.

## Evidence

Each CLI or HTTP assertion writes a JSON file under `.agents/evidence/`. The final `<run>-sweep.json` records the exact actions, expected results, artifact names and cleanup report. Inspect the action and its independent readback. For graph imports, compare the accepted revision, status revision and saved graph checksum. The driver checks complete responses and saves bounded previews.

Report the feature, command, observed result and proof path. If a check fails, report the failing step and missing precondition. Keep its evidence and leave untested surfaces marked as unverified.

## Cleanup

The helper runs `.agents/bin/control-app.py --worktree cleanup` on success or failure after it owns the slot. It checks for a free port, no managed processes and no scratch directory, then reopens every proof before writing the sweep record.

After an interruption, use `.agents/bin/control-app.py --worktree info` to confirm the slot and PID belong to your attempt. Only then run the cleanup command above and repeat doctor. Keep `.agents/evidence/` out of Git. Update the recipes with `/maintain-verification-skill` when user-facing behavior changes.
