## ADDED Requirements

### Requirement: `orchestrator-work --runner agy` local pull loop
`orchestrator-work` SHALL accept `--runner agy`, claim `agy` launches via the neutral `harness` claim block, prepare and clean up per-launch `zz-agy` and private state directories, post `agy` usage, and NEVER fall through to Codex or Claude Code.

#### Scenario: `orchestrator-work --runner agy` executes and cleans up `agy` launches
- **WHEN** `orchestrator-work --runner agy` claims a parked `agy` launch
- **THEN** it composes the `agy` stream-json command from `claim.harness`, writes the preamble + brief JSONL envelope and `--orch-env-file` (`0600`) outside the worktree, posts parsed `agy` usage, classifies unannounced bad-shim or `denied_actions` exits, and removes per-launch external directories on exit
