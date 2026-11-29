# Proposal

## Why

Open issues assigned to someone else are currently scheduled, and starting work never records an assignee. Linear, Jira and GitHub Issues need an ownership policy that preserves existing assignments and records the account taking responsibility before execution starts.

## What Changes

- Import normalized assignee identities; leave issues owned by other accounts as external dependencies.
- Resolve the connected account by default, or a user-specified account, and persist that concrete identity with the tracker.
- Request assignment through the durable outbox before launch and wait for verified acknowledgement. Conflicts and assignment failures prevent execution.
- Teach all host import/run skills how to read, preserve and assign ownership in Linear, Jira and GitHub, including GitHub's multiple assignees.
- Keep legacy tracker records without an assignment identity compatible; new skill imports enable ownership automatically.

## Capabilities

### New Capabilities
- `issue-ownership`: Admission gated on confirmed tracker ownership, assignment effect acknowledgements, and vendor drainer behavior.

### Modified Capabilities
- `graph-import`: Assignee fields, ownership-aware mapping and the recorded assignment identity.
- `tracker-sync`: Assignment effects and their durable request events alongside transition-derived state/comment effects.

## Impact

Import schemas and summaries, tracker record, launch admission, status/work discovery, outbox acknowledgement validation, all three host skills, README and regression tests. No tracker credentials or direct vendor clients enter the daemon. No new dependencies or database columns are needed.
