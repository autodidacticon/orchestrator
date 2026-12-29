## 1. Daemon

- [x] 1.1 Add `tracker.answerAuthors` to the config schema.
- [x] 1.2 Decide the effective list and the author check in `src/tracker/policy.ts`.
- [x] 1.3 Refuse a relayed answer with 403 in the `answer` route; accept `author` and `commentId` together on the route and the MCP tool (400 for one alone); the daemon passes them only to the check and does not store them.
- [x] 1.4 Report the list in the policy and the digest, and keep it in the compact wait digest while a question is open.

## 2. Hosts

- [x] 2.1 Update section 2b of the Claude Code, Codex, OpenCode and Antigravity run skills and pin them in the host tests.

## 3. Tests

- [x] 3.1 Slice tests through the fake tracker: default account relayed, other author refused, listed author relayed, no account refuses, GitHub case, typed answer unchanged.
