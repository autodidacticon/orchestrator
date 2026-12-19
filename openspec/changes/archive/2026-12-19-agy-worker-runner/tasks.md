## 1. Core `agy` Runner, Parser & Registry

- [x] 1.1 Update `.agents/guardrails.json` (`"agy"` in `feature_public_entrypoints` and `"src/runner/agy.*"` in `domain-independent-of-daemon-and-storage.cannot_import_globs`)
- [x] 1.2 Implement `src/runner/agy-parse.ts` (`parseAgyUsage`, `classifyAgyFailure`, `agyKnownAuthorOf`, `resolveAgySelection`)
- [x] 1.3 Implement `src/runner/agy.ts` (`AgyRunner`, `prepareAgyLaunch`, `composeAgyCommand`, `agyPermissions`, `cleanupAgyLaunch`, `sweepAgyScratch`) and add `DEFAULT_AGY_COMMAND` in `src/runner/command.ts`
- [x] 1.4 Register `agy` in `src/runner/registry.ts`, `src/runner/adapter.ts`, `src/runner/runner.ts` (`UsageSource`), `src/runner/equivalence-{schema,validate}.ts`, and `src/health/budgets.ts`

## 2. Config, Environment, Executors & Chart

- [x] 2.1 Add `runner.agy` config & override leaves (`src/config.ts`, `src/runs/resolve.ts`, `src/loop/{claim-harness,orchestrator}.ts`, `src/operator/{cli,mcp-server}.ts`, `src/index.ts`)
- [x] 2.2 Add exact `agy` variables to `AGENT_ENV` and `AGY_*`/`ANTIGRAVITY_*` to `CHECK_DENIED_ENV` (`src/runs/childEnv.ts`)
- [x] 2.3 Wire `agy` into `orchestrator-work` (`hosts/codex/lib/work-support.mjs`, `hosts/codex/bin/work.mjs`), `orchestrator-worker` (`src/worker/launch-work.ts`), and `deploy/chart/orchestrator/{templates/autoscaling.yaml,values.yaml}`

## 3. Verification

- [x] 3.1 Add `test/runner/agy.test.ts`, `test/slice/agy-runner.test.ts`, and extend `test/runs/env-allowlist.test.ts` and `test/deploy/autoscaling-chart.test.ts` covering real fixtures, fake-CLI argv/stdin rejection, block > cap, announcements, permissions, usage, priced vs unpriced cost ceilings, env sentinels across all 3 executors, and SIGTERM process-group cleanup
- [x] 3.2 Pass `openspec validate agy-worker-runner --strict`, `test/host/openspec-strict`, `guardrails.py --stage fast`, and `.agents/bin/verify --full --all`
