# Verification

## PR branch — 2026-11-28

`visible-codex-pull-workers-pr` contains only the #167 changes, applied to published
`origin/main` at `0b043319a33e96abcd2c7f15945cbea36c2bbb6c`. The original preview branch
and installed Desktop plugin are unchanged. GH-34 authentication, GH-36 environment
allowlists and GH-39 shutdown draining are separate, unpublished local changes and
are excluded from this PR. Accordingly, this branch uses the published base's existing
HTTP headers and route signatures, and its native MCP test runs without API-class
tokens. The authenticated test results below describe the original local integration,
not authentication support supplied by this PR.

Build, typecheck and strict validation of `codex-native-pull-workers` pass on this
published base. The versioned CLI and Desktop reports below retain their original
preview provenance; the live runtime probes were not rerun merely to publish the PR.

**Full suite after Xcode license acceptance (2026-11-28):** tested PR head
`6220ed269220ad3332daac9b2c1890c2bbfe72f2` with
`ORCH_TEST_PG=required npm test -- --maxWorkers=4 --reporter=dot --reporter=json`.
The run passed **1,633 tests**, failed **zero**, and skipped **21** (153 files passed,
nine skipped; 162.18 seconds). PostgreSQL was required and its suites ran successfully.
The 21 skips comprise 20 opt-in host/E2E checks and the existing no-Postgres placeholder
test, which is skipped when PostgreSQL is available. All 17 configuration tests passed,
including the previously blocked pinning test. The inherited Git configuration was
preserved with the equivalent encoding below, verified byte-for-byte before execution.
No product or test changes were needed; the subsequent PR change only records this result.

The initial full suite on this branch, with automatic disposable PostgreSQL and four workers,
passed **1,632 tests**, failed **one**, and skipped **21** tests (152 files passed,
one failed, nine skipped; 182 seconds). This run used the equivalent Git environment
encoding described below and checked byte-for-byte configuration equality first.
The failure was the unchanged `test/slice/config.test.ts` configuration-pinning test:
its fixture detects `make test`, but `/usr/bin/make --version` itself refused to run
because the host had not accepted the Xcode license. The task therefore could not finish
within its 60-second wait. That run was not a clean full-suite pass. All native worker,
attachment, usage and host contract tests
passed in that run.

An isolated rerun of `test/slice/config.test.ts` reproduced the same timeout with
16 other tests passing. No test or product behavior was changed to mask that failure.

**Resolved after license acceptance (2026-11-28):** the user authorized accepting the
installed Xcode license and completed the macOS administrator prompt. `make --version`
and `xcodebuild -version` then succeeded. The same configuration suite passed all
**17 tests** in 8.69 seconds, including the previously blocked pinning test. The rerun
used the same equivalent Git environment encoding, with `ORCH_TEST_PG=off` and one
worker. No product or test changes were needed. This targeted rerun was followed by
the successful full-suite run recorded above.

## Original local integration — 2026-11-27

Implementation is on `visible-codex-pull-workers`, based on local main `7f3dccb`.
That base includes GH-39 shutdown draining, GH-34 API authentication and GH-36
environment allowlists. The local main commits were not published at verification
time, so this feature branch was not pushed with someone else's unpublished work.
The installed plugin and active project run were not changed.

## Checks

- `npm run build` and `npm run typecheck`: passed after integration with that base.
- `openspec validate codex-native-pull-workers --strict`: passed. The full run also
  passed the host test that archives pending changes in a temporary copy and validates
  the resulting specs.
- Full deterministic run, `ORCH_TEST_PG=off npm test -- --maxWorkers=4 --reporter=dot`:
  1,595 passed, eight failed, 102 skipped; 152 files passed, two failed, 11 skipped.
  All eight failures were in the existing shell fallback suites described below.
- Rerun of `test/host/work-loop.test.ts` and `test/slice/codex-work.test.ts` with the
  equivalent Git environment encoding below: **58 passed, zero failed**.
- PostgreSQL run with `ORCH_TEST_PG=required` and a disposable local cluster, covering
  the seven suites that consume `testPostgres`: **123 passed, one opt-in test skipped**.
- Authentication and native MCP integration: **28 passed, three opt-in host tests
  skipped** across `test/slice/auth.test.ts`, `test/slice/codex-native-mcp.test.ts`
  and `test/host/codex-host.test.ts`. The native MCP fixture runs both with and without
  operator/worker tokens and verifies renewal through silence and a question, terminal
  renewal stop, transport cleanup, once-only usage and correct pricing.
- After adding credential forwarding to both Codex registration forms,
  `ORCH_E2E_CODEX_HOST=1` with the template/plugin/`codex mcp get` tests: **four passed**.
  The installed Codex CLI parsed the actual TOML template successfully.
- `git diff --check`: passed.

The full run's eight failures are not described as a clean full-suite pass. The existing
`hosts/codex/bin/work.mjs:agentProcessEnv` deletes empty inherited values, including
`GIT_CONFIG_VALUE_*`, but retains `GIT_CONFIG_COUNT` and its keys. This host supplies
intentional empty Git config overrides. The fallback module is unchanged from the base.
The targeted rerun converted all ordered COUNT/KEY/VALUE overrides into Git's
`GIT_CONFIG_PARAMETERS` encoding, including empty values, and asserted byte-for-byte
equality of `git config --list --null` before running the tests. It did not remove or
relax any Git configuration and changed no global or repository settings. The broader
shell-environment issue remains outside this feature.

## Real Codex acceptance

`ORCH_E2E_CODEX_NATIVE=1 npm test -- test/e2e/codex-native.test.ts` passed using
`codex-cli 0.171.0` in 343 seconds against a disposable repository and the real Git
verifier. Five launches received five distinct children. Two ran concurrently with
different model/effort profiles; a dependent launch followed a reviewed gate; a human
question was answered; a child was interrupted and replaced without spending a failure
attempt. All four completed children recorded runtime usage. A command exceeded the
lease TTL while MCP renewal kept the launch alive.

The real runtime run preceded the final rebase onto the authentication/environment
changes. The final usage adapter was then rechecked against the same four actual child
histories, and the integrated authenticated/unauthenticated MCP tests passed after the
rebase. See `test/fixtures/codex/native-pull-2026-11-27.md` and its JSON evidence for
the mappings, runtime profiles and usage normalization details.

## Desktop follow-up — 2026-11-28

The installed local preview was loaded in Desktop and exercised through the actual
operator MCP connection and native collaboration tools. Two concurrent launches and
one dependent completed with three distinct children, one completed turn per child,
the requested model/effort profiles, integrated files and recorded runtime usage.
The user's screenshot verifies three separate completed entries in the Subagents panel.
It also contains two older probe entries, which are not launches from this fixture.

Desktop spawn returns a task handle rather than a UUID. The skill now obtains the
child's own CODEX_THREAD_ID and requires binding acknowledgement before edits/submission.
The fresh dependent C exercised this corrected handshake in one turn. The native skill
contract test and strict OpenSpec validation passed; the final Codex/OpenCode/OpenSpec
host regression run passed 29 tests, with six opt-in tests skipped. See
`test/fixtures/codex/desktop-native-2026-11-28.md`, its JSON evidence and screenshot.

This closes the one-visible-child-per-launch check. The provided image does not show
the earlier live state or an opened child detail view; those UI interactions were not
independently observed because Computer Use disallows access to Codex Desktop. Native
workers still require the coordinator's host and MCP transport to remain available;
no indefinite survival after host shutdown is promised.
