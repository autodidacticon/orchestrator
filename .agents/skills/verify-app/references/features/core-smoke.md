# Daemon startup and toolchain discovery

Check that an operator can reach a fresh daemon and see the test command and tools derived from a Node project.

## Sub-features

- `ready` checks the repository, integration branch and store.
- `empty-status` identifies a run with no graph.
- `detected-check` and `derived-tools` verify npm detection and worker permissions.

## How to get to it (user POV)

Start `orchestrator --repo` with the target repository, then use `orchestrator-ctl status` and `orchestrator-ctl config`. The daemon exposes `GET /readyz` and `GET /v1/config` on the same port.

## Driving it with control-app

**Preconditions** Build the daemon and CLI. The local HEAD must contain a package manifest with a real npm test script and a resolvable Git branch.

```sh
.agents/skills/verify-app/scripts/smoke.py core-smoke
```

- **Start.** The helper uses `control-app.py --worktree launch` on the disposable clone. Match the recorded daemon PID, URL and repo to the launch. Expect HTTP 200 and `{"ok":true}` from `/readyz`.
- **Read status.** The CLI must exit 0 with `graph not loaded`. This is the expected empty state.
- **Check discovery.** Read `config` through the CLI and `/v1/config` through HTTP. Look for `npm test` with source `detected` and `Bash(npm run:*)` in the allowed tools. The latter permits a worker to invoke `npm run verify:guardrails`.

## Gotchas

A healthy listener alone cannot establish which checkout owns it. The helper supplies the clone path and explicit daemon URL. The npm script itself is exercised separately by running `npm run verify:guardrails` from the working tree.
