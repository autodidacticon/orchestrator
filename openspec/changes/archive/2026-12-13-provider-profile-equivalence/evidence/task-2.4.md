# Task 2.4: spawn-runner availability diagnostics and alternative profiles

GH-218, branch `task/GH-218/l1`, base `1dd83f8`.

## What was built

- **Check** (`src/runner/availability.ts`). `probeRunner` runs once per runner kind. It is bounded (at most 64 PATH
  directories and a 2 s timeout per kind) and never runs a process. It reads the adapter (none, a command runner, or
  another runner), the template's first word, and the PATH the child shell gets (`allowedEnv('runner')`).
  - **`missing`** is used only when absence is provable: no adapter, a bare name found in no PATH directory, or an
    absolute path that is absent or not executable.
  - **`available`** means the kind's own CLI was found.
  - **`unknown`** covers everything else: a found custom program, shell syntax (`$`, quotes, `PATH=`, wrappers,
    compound commands), a relative path, an unset or uninspected PATH, an in-process adapter, and errors or timeouts.
  - Every diagnosis says `authentication: unknown` and `modelAccess: unknown`.
- **Cache.** `RunnerAvailabilityCache` keeps diagnoses for 30 s, keyed on adapter, template and PATH.
  - A configured command or a new PATH is checked again at once.
  - `refresh()` drops all entries, and concurrent callers share one pass.
- **Alternatives** (`spawnAlternatives` in `src/runner/resolve-profile.ts`) is pure. It uses the same matrix and
  policy as the pull resolver:
  - an exact rule, then same-author preservation, then the role cell;
  - effort through `mapEffort`, under the policy's own `allowLossyEffort` (otherwise `lossy-effort-disallowed`), and never an omission;
  - OpenCode only on routes the policy selected;
  - candidates are runners checked `available` only;
  - it works with equivalence `off`;
  - it returns `selectors` to apply by hand, and `unmapped` entries with reasons.
- **Orchestrator.** New methods: `runnerProbeInputs`, `checkRunnerAvailability`, `refreshRunnerAvailability`,
  `runnerMissing`, `hasUnavailableRunner`, `spawnAlternativesFor`, `runnerUnavailable`, `runnerAvailabilityReport` and
  `noteRunnerHold`.
  - The replaceable `runnerProbe` field is the test seam.
  - `status.runnerAvailability` is new.
- **Tick** (`src/loop/tick.ts`). In spawn and mixed mode, each admission pass checks first (served from the cache).
  - **Spawn:** a ready task whose exact selection's runner is `missing` is filtered out of the candidates, next to
    the profile hold.
  - **Spawn and mixed:** `spawnDueLaunches` leaves a claimable launch of a missing runner parked.
  - A `task.runnerUnavailable` event (`applied: false`, with alternatives) and a warning are emitted once per
    diagnosis, and again after a refresh.
- **Surfaces.**
  - `GET /v1/runners/availability` and `POST /v1/runners/availability/refresh` take the operator token.
  - The wait digest has a new `runnerUnavailable` key, also in the no-graph literal.
  - The MCP `status` tool has a new optional `refreshRunners`, so the tool count is unchanged. The wait description
    names the new digest key.
- **Docs.** `docs/spawn-runner-availability.md` covers the check table, cache and refresh, spawn and mixed behavior,
  alternatives, and a report example.

## Design choices and limits

- **Mixed mode does not hold at admission.** A pull worker may claim the launch and run its own CLI. Only the daemon's
  fallback spawn is withheld, so no attempt is spent. Pull mode runs no check.
- **Absent custom programs.** A custom program that is itself absent from PATH is `missing`, because `/bin/sh -c`
  would exit 127. When it is present, it is `unknown`.
- **Held tasks and quiescence.** A held task does not prevent quiescence, the same as the profile hold.
- **Prepare limitation.** A launch whose prepare command was already running when the runner went missing still
  spawns after the prepare (`src/launch/prepare.ts` is out of scope). That spawn fails through normal handling.
- **Defaults unchanged.** `selection.ts`, the claim paths and equivalence defaults are untouched. This run's runner
  and policy were not changed.

## Tests

- `test/runner/availability.test.ts` (14 tests) covers:
  - template parsing;
  - missing, available and unknown classification;
  - the PATH bound and the timeout;
  - a real file-system probe whose found `claude` script would touch a marker file, and the marker is never created;
  - the cache TTL, key changes, refresh and a shared pass;
  - alternatives: Opus→Astra and Haiku→Luna under the default (off) policy, ultra→max only under `allowLossyEffort` (otherwise `lossy-effort-disallowed`), unknown
    models, OpenCode without a cell or with a selected cell, and purity.
- `test/loop/runner-availability.test.ts` (10 tests) covers:
  - spawn hold: no launch, 0 attempts, no transition, the selection and payload unchanged, one warning with a Codex
    proposal, status and digest entries, and other kinds launching;
  - the cache;
  - a present CLI with unknown login launches;
  - custom or shell-syntax commands launch;
  - in-process adapters hold nothing;
  - after a refresh, the task launches with its original claude-code/opus/high profile and Codex never spawns;
  - a configured command is rechecked at once;
  - mixed mode stays claimable past the window with no attempt, and a claim still takes it;
  - pull mode is unchecked;
  - an `authFailed` runtime failure is reported normally, with a `launch.runnerAlternatives` event and no reroute.
- `test/provider-profile-equivalence/task-2.4/routes.test.ts` (1 test) runs the real API and real probe. A codex
  task configured to an absent absolute path is held. The slice's `node …` command is `unknown`, and its task runs.
  The routes refuse the worker token with 401, and refresh appends its event. Its single runner first reads as
  `notCommandRunner` (unknown), and the test then probes it as a per-kind command adapter.

## Check

The check command's steps were run one at a time: `npm ci --ignore-scripts`, `npm run build`, `npm run typecheck` and
`npm test`. They were not run as one chained line.

- **Run 1, on e952ae1:** ci, build and typecheck were clean. `npm test` (1143 s) gave 2211 passed, 16 failed and
  21 skipped.
  - Each failure was one timeout in a different unrelated file: slice, verifier, journal over Postgres, a SQLite
    two-connection test, and the host work loop.
  - Every one of those files ran for about 930 s of wall time against 20 to 180 s per-test limits. This points to a
    host pause during the run.
  - Diagnostic: those 16 files run alone all passed, 275 tests in 77 s.
- **Review fixes, 09a75a5:**
  - Only a per-kind `MultiRunner` command adapter is probed. A single runner that serves every kind is `unknown`,
    so test harnesses never depend on the host PATH.
  - `authFailed` and `unknownModel` runtime failures of a spawned launch add a `launch.runnerAlternatives` event.
    Nothing is rerouted.
  - Proposals follow the policy's `allowLossyEffort` and never propose an omission.
- **Run 2, final tree 09a75a5:** build and typecheck were clean. `npm test` (1876 s) gave 2226 passed, 2 failed and
  21 skipped.
  - Both failures were 240 s timeouts in `test/crash/crash.test.ts`, which spawns real daemons:
    `tick.afterPhase3` and the cascade `tick.afterPhase2`. That file took 1875 s in the full run.
  - Diagnostic: `npx vitest run test/crash/crash.test.ts` alone passed 40/40 in 150 s.
  - The crash harness runs claude-code tasks through a `node …` command, which the check classifies `unknown`
    (customCommand), so it is never held.
- **Task tests, all passing:** `test/runner/availability.test.ts` 14/14, `test/loop/runner-availability.test.ts`
  10/10 (adds the runtime-failure case), `test/provider-profile-equivalence/task-2.4/routes.test.ts` 1/1.
- **Tool count:** the MCP tool count is unchanged at 35, because `refreshRunners` is a parameter of the existing
  `status` tool.
- **Limitation:** no full-suite run came out entirely green. Both runs lost tests only to timeouts in files that pass
  on their own.
