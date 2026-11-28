# Native pull implementation acceptance — 2026-11-27

Runtime: `codex-cli 0.171.0`. Command:

```sh
ORCH_TEST_PG=off ORCH_E2E_CODEX_NATIVE=1 \
  ORCH_E2E_CODEX_NATIVE_REPORT=/private/tmp/codex-native-167-result.json \
  npm test -- test/e2e/codex-native.test.ts
```

Passed in 343 seconds against a disposable repository with the real Git verifier,
`workspace-write`, a narrow `--add-dir` for worktrees, the checkout's operator server
and scoped SessionEnd hook. No production run or installed plugin was changed.
The accompanying JSON contains only mappings, counts and event kinds, not credentials
or conversation text. `finalAdapterCollection` records a subsequent read of the same
runtime histories after separating reasoning tokens from visible output for the existing
pricing contract. The initial run's `launches[].tokens.output` included reasoning; the final
adapter subtracts that subset, preventing double pricing. A deterministic priced MCP test
checks the final mapping.

- A and B were concurrently bound to separate native children. A used `gpt-6-sol/low`,
  B `gpt-6-astra/medium`. A's 12-second command exceeded the 5-second lease TTL.
- B opened a decision question; the coordinator sent the pre-authorized fixture answer.
- The coordinator reviewed and accepted GATE after A/B integration. A fresh child
  handled C only after the gate.
- R's first child was interrupted and its launch released with keep. A new worker ID
  and a fresh child completed the replacement. R spent no failure attempt.
- Five launches had five distinct child IDs. All four submitted launches recorded
  runtime usage once. The interrupted child had no complete turn, remained unmetered,
  and was not reported as zero usage. No parent tokens were charged to a launch.
- Delayed child SessionEnd events occurred while the coordinator progressed through
  later launches without revoking them. Transport/process and identity-end regressions
  are additionally covered by deterministic tests.

This is a real CLI runtime acceptance run through `codex exec --json`, not a screenshot
or a Desktop visual acceptance test. The earlier report documents observed CLI/TUI
native visibility and Desktop tool availability. A Desktop visual walkthrough with
this updated plugin remains a release check; no claim is made about indefinite worker
survival after host shutdown. The feature fails closed on missing native prerequisites.
