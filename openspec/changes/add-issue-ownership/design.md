# Design

## Context

See proposal.md for motivation. The daemon has no vendor credentials. Host skills fetch normalized issues and drain durable effects; the same store API runs over SQLite and a journaled Postgres sink.

## Goals / Non-Goals

Gate new execution on confirmed ownership while retaining the existing connector boundary. This does not implement vendor webhooks, continuous reassignment monitoring, automatic unassignment, or mutual exclusion between independent runs using the same account.

## Decisions

- `assignees?: string[]` holds stable vendor identities. Missing remains unknown for compatibility; new skills always fetch and send the full list. Imported issues with any other owner become external nodes with `externalCause: ownership` and appear in `assignedAsExternal`. Own in-progress issues remain tasks on re-import; unassigned in-progress issues still follow the existing status rule. GitHub logins compare case-insensitively; opaque Linear/Jira ids compare exactly.
- `tracker.assignee?: string` is the resolved connected account, with an explicit override for dedicated accounts. New imports always provide it; old clients remain compatible. No credentials or display names are stored as identity.
- `assign` is a separate effect requested in a transaction with `tracker.assignmentRequested`, before launch preparation. A durable per-task pointer references the current effect and its graph/tracker/previous-launch context. Repeated ticks and restart reuse the request. A newly admitted attempt, graph revision, or changed tracker requires a new check. Recovery within an already admitted attempt retains ownership.
- Admission waits for `assigned: true, assignees: [target]`. The API validates this shape. A conflict or failed effect blocks with a recoverable reason; unblocking clears the pointer. Obsolete requests are acknowledged as skipped by reconciliation and excluded from the external drainer listing.
- `ownershipPending` exposes held task ids; these count as preparing in work discovery and prevent idle exit. Assignment checks follow scheduling and brief validation, so an invalid brief does not claim an issue.
- Skills read before write and verify afterward. GitHub uses additive assignment; Jira and Linear use their single-assignee field. A failure to read or verify is an error, never evidence that the issue is unassigned. Assignment stays in place after completion or cancellation.

## Risks / Trade-offs

- Vendor assignment APIs do not offer a common atomic compare-and-set → re-read immediately before and after the narrow write; document that concurrent human edits cannot be globally locked. Never deliberately overwrite an observed owner.
- A drainer is now required for new ownership-enabled imports → expose the hold in status and worker discovery, and block on exhausted failures.
- Skills implement vendor calls rather than a compiled adapter → exercise the durable protocol with a fake tracker, cover all hosts' instructions, and record that live vendor mutation is not part of automated validation.
- Graph reload during a pending assignment → invalidate the old request and do not let its acknowledgement release the new task context.

## Migration Plan

Ship schemas, daemon, and bundled skills together. Existing tracker records lacking `assignee` retain old behavior; re-import with the new skill enables ownership. No SQL migration is needed because kinds and payloads are stored as text/JSON. An older drainer must not be used for a run with assignment effects.


## Vendor references

Identity and assignment fields were checked against the connected tool schemas and the official [Linear API guide](https://linear.app/developers/graphql), [Jira issue API](https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issues/), and [GitHub assignee API](https://docs.github.com/en/rest/issues/assignees).
