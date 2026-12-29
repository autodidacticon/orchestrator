## Why

With `tracker.answersFromComments` on, which is the default, the run skill relays the first human comment under a question as its answer, and nothing checks who wrote it. On a tracker where other people can comment, anyone can unblock a task and put text into the next brief. Text in issue comments has been shown to hijack coding agents (GitHub issue #288 cites the evidence).

## What Changes

- Add `tracker.answerAuthors`: a list of tracker identities allowed to answer by comment. When empty it means the account recorded as `tracker.assignee`; with neither, no comment author is allowed (fail closed).
- The `answer` operator route and MCP tool accept `author` and `commentId` together (400 for one alone, or either null); a relay names both. The daemon refuses with 403 a relayed answer whose author is not on the effective list, leaving the task `waiting` or `blocked`. An answer naming neither (typed in the session) is accepted as before.
- GitHub logins compare without case; Linear user ids and Jira account ids compare exactly.
- The tracker policy and the status digest report the effective list as `answerAuthors` and `trackerAnswerAuthors`.
- The run skill of every host passes the author and comment id, and on a 403 tells the user once with the author and the comment's link.

`answersFromComments` stays on by default: turning it off would remove the feature from single-user trackers, where it is safe.

## Capabilities

### Modified Capabilities
- `tracker-sync`: policy reported to drainers carries `answerAuthors`; a new requirement states who may answer by comment.
- `host-integration`: the run skill passes the author and handles a refusal.

## Impact

`src/config.ts`, `src/tracker/policy.ts`, `src/operator/routes.ts`, `src/operator/mcp-server.ts`, `src/loop/orchestrator.ts`, the four host run skills and their host tests.
