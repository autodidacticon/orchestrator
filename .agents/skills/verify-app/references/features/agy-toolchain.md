# Antigravity (`agy`) worker planning and toolchain discovery

Plan workers and verify resolved toolchain, profile defaults, and status buckets for the `agy` runner kind through `orchestrator-ctl` and `/v1/config` + `/v1/status`.

## Sub-features

- `agy-plan` runs offline `plan-workers` on `test/fixtures/benchmark/independent-migrations/draft.yaml`.
- `agy-set-kind` switches the active run to `--runner-kind agy` via `orchestrator-ctl config`.
- `agy-config-read` reads `/v1/config` and verifies `runnerKind: "agy"`, default model `gemini-4-neon`, effort `medium`, commit policy `agent`, and derived repository `npm` toolchain rules.
- `agy-status-read` reads `/v1/status` and verifies `claimableByKind.agy` and `workByKind.agy` buckets.
- `agy-clear-kind` clears `runnerKind` back to the default `claude-code` before `graph-import`.

## How to get to it (user POV)

Run `orchestrator-ctl plan-workers <draft.yaml>` and `orchestrator-ctl config --runner-kind agy` against a running daemon.

## Driving it with control-app

**Preconditions** Build the CLI and daemon with `npm run build`.

```sh
.agents/skills/verify-app/scripts/smoke.py agy-toolchain
```

- **Plan workers.** Runs `node dist/src/operator/cli.js plan-workers test/fixtures/benchmark/independent-migrations/draft.yaml` and verifies `recommendation: "split"`.
- **Switch runner kind to `agy` and read toolchain.** Runs `orchestrator-ctl config --runner-kind agy`, reads `/v1/config` to confirm `runnerKind.value == "agy"`, `model.value == "gemini-4-neon"`, `effort.value == "medium"`, `agy.commit.value == "agent"`, and `Bash(npm run:*)`, and reads `/v1/status` to confirm `workByKind.agy.verdict == "idle"`.
- **Restore default kind.** Runs `orchestrator-ctl config --clear runnerKind` so later sweep checks start from the default kind.

## Gotchas

This recipe verifies daemon configuration, toolchain discovery, and status reporting without invoking a live `agy` model session. Live `agy` worker and host execution are covered separately by `ORCH_E2E_AGY*`.
