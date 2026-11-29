# Validation

- `npm run typecheck`: passed.
- `npm run build`: passed.
- Targeted import, ownership, tracker, scheduling, state, HTTP/MCP and host regression suites: 19 files, 184 tests passed, 6 environment-dependent host checks skipped.
- `ORCH_TEST_STORE=journal npm exec vitest run test/loop/ownership.test.ts test/slice/ownership.test.ts test/slice/tracker-sync.test.ts test/slice/outbox.test.ts`: 4 files, 22 tests passed.
- `openspec validate add-issue-ownership --strict`: passed.
- The OpenSpec archive-in-a-temporary-copy regression passed, including validation of the resulting main specs.
- `git diff --check`: passed.

The tests cover identity mapping across all three vendors, other-owner and multiple-owner exclusion, own in-progress re-import, pending assignment without worktree/launch, spawn/pull/mixed admission, invalid/duplicate acknowledgements, lost acknowledgement recovery, closing and reopening durable storage, permission exhaustion, cancellation/reopen, retries, and graph revisions including restoration of an earlier revision before a tick.

Vendor calls are made by the existing host-skill drainer architecture and were exercised with a fake tracker; no live Linear, Jira, or GitHub issues were mutated. Read-before-write and verification cannot provide an atomic cross-vendor ownership lock or fence later human edits and independent runs using the same account.

Implementation was completed in an isolated worktree on branch `issue-ownership` after a concurrent orchestrator run reset the original checkout. The original checkout's unrelated work was preserved.
