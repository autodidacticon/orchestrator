## Why

GH-245. No test runs the orchestrator plugin the way a user gets it: installed into Codex as a plugin, operated by an ordinary session from a short prompt. `test/e2e/codex-operator.test.ts` registers the operator server with `-c mcp_servers.*` overrides and gives the model a step-by-step script. It records nothing beyond pass or fail. Comparing plugin revisions, models and efforts needs a harness that installs the selected plugin, runs a case in a disposable project and writes one record per attempt.

## What Changes

- New `test/plugin-eval/` harness, run with `npm run eval:plugin -- selftest | list | run ...` (`test/plugin-eval/README.md`):
  - `types.ts`: the case interface. A case is `setup`, `prompt`, an optional scripted operator, `observe`, and a separate `grader.ts`. Cases are loaded by listing a cases directory.
  - `harness.ts`: the per-attempt lifecycle, the trace and the record. Each attempt gets:
    - a scratch root with a fresh Git repository;
    - its own `ORCH_HOME`;
    - a fake tracker file;
    - a worker wrapper that logs pids.

    A deadline bounds the operator. Teardown stops the daemon with reap, kills the operator's tree, checks every pid and removes the scratch root.
  - `operators.ts` has two operators:
    - the offline scripted operator: an MCP stdio client against the selected plugin's own launcher;
    - the opt-in codex operator: installs the selected plugin into a fresh `CODEX_HOME` through `codex plugin marketplace add` and `codex plugin add`, grants approvals under the plugin key, and runs `codex exec --json`.
  - `install.ts`: plugin selection (a checkout or an npm package spec) and the identity of what is actually installed. A selection the installation does not match ends the attempt as an error.
  - Cases:
    - `answer-question`, which passes;
    - `failing-grader-example`, whose grader deliberately fails;
    - the self-test cases `hung-operator` (deadline) and `operator-error`.
  - `harness.test.ts`: the offline suite on the default `npm test` path, plus a live test gated by `ORCH_E2E_PLUGIN_EVAL=1`.
- `package.json`: script `eval:plugin`.
- Nothing under `hosts/` or `src/` changes. The harness lives under `test/`, so it is not in the package's `files` and never inside an evaluated installation.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `host-integration`: ADDED "Installed-plugin eval harness" and "Eval attempt record".

## Impact

The default test path gains one test file that starts daemons with scripted workers, about 30 s in total. It needs no credentials and makes no model calls. Live evaluation is manual and opt-in.
