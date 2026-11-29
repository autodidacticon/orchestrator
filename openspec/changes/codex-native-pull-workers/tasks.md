## 1. Thread-scoped cleanup

- [x] 1.1 Add durable Codex session identities and exact end routing; verify shared-process siblings, delayed hooks, registration races and legacy cleanup in attachment tests.
- [x] 1.2 Update the Codex hook to forward session_id and fail closed without it; verify host hook fixtures and document the compatibility boundary.

## 2. Native worker operator support

- [x] 2.1 Add explicit attachment handshake, coordinator-owned native claims and child binding; verify owner checks, fresh-child uniqueness and status mapping.
- [x] 2.2 Maintain native leases in the MCP server; verify a lease survives a long command/human wait, renewal is not progress and terminal/revoked claims stop renewal.
- [x] 2.3 Collect bound child runtime usage with identity/terminal validation and response deduplication; verify incomplete/foreign/reused history fails closed and accounting is idempotent.

## 3. Visible Codex workflow

- [x] 3.1 Add orchestrator-work skill, integrate run routing and document the tested host boundary; verify skill contracts cover fresh workers, model/effort, permissions, questions, review, stop and fallback behavior.
- [x] 3.2 Add an opt-in real Codex integration probe covering concurrent/dependent launches, profiles, question/review and cancellation/recovery; record actual results and visibility limits.

## 4. Integration validation

- [x] 4.1 Run typecheck, build, relevant/full tests and strict OpenSpec validation; resolve failures and record verification results. See verification.md for the inherited shell environment caveat and follow-up Desktop evidence.
- [x] 4.2 Verify the installed preview in Desktop with two concurrent workers and a fresh dependent, record the user's visual observations and runtime mapping, and fix the task-handle identity handshake. See test/fixtures/codex/desktop-native-2026-11-28.md for the precise visual evidence boundary.
