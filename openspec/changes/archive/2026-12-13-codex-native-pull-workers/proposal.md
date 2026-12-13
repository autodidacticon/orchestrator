# Proposal

## Why

Issue #167 needs visible Codex workers inside the operator chat, with the same claim, question, review and recovery behavior as Claude Code pull mode. The investigation reproduced a live claim revoked by another desktop chat's SessionEnd hook because process ancestry cannot distinguish threads.

## What Changes

- Bind native Codex attachments to an explicit thread identity; Codex hooks end that identity only. Legacy ancestry cleanup cannot end identified attachments.
- Add an interactive Codex work skill: coordinator claims only Codex launches, starts one fresh named child per launch with its resolved profile, and monitors questions, reviews and stop conditions.
- Maintain native claim leases in the operator server, bind child IDs durably to launches, and collect settled runtime usage without counting parent tokens.
- Require narrow writable worktree access, retain daemon commits, and preserve shell/spawn fallbacks when native prerequisites are unavailable.
- Record deterministic regressions and an opt-in real native-worker acceptance run.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `operator-control`: identity-scoped attachments and native child binding.
- `operator-mcp`: native session setup, claim renewal, child binding and usage collection tools.
- `host-integration`: Codex hooks, native work skill and interactive run selection.

## Impact

Operator routes/client, attachment and launch metadata, Codex hook and skills, usage reader, host documentation and tests. Optional metadata is stored through the existing journal/kv formats; no schema migration or new dependency. No daemon claim/report semantics or other runner execution changes.
