## MODIFIED Requirements

### Requirement: Policy reported to drainers
The policy, with `tracker.doneAt`, `parentInProgress`, `commentOnDone`, `commentOnFail`, `answersFromComments`, the effective `answerAuthors`, `maxAttempts`, and the run id, SHALL be reported to drainers alongside pending effects.

#### Scenario: Outbox listing carries the policy
- **WHEN** a drainer lists the outbox of a run with `tracker.enabled` at `always`
- **THEN** the answer carries the pending effects and a `policy` with `doneAt`, `maxAttempts`, `answersFromComments`, `answerAuthors` and a string `runId`

## ADDED Requirements

### Requirement: Answers relayed from comments name an allowed author
The daemon SHALL accept an `answer` that names an `author` and `commentId` only when the author is on the effective list: `tracker.answerAuthors` when non-empty, else the recorded `tracker.assignee`, else nobody. GitHub logins compare without case. It SHALL refuse another author with 403 naming the list, and an `answer` with only one of the two fields, or an empty or non-string one, with 400; neither changes the task. An `answer` with neither field SHALL be accepted as before.

#### Scenario: The connected account answers
- **WHEN** `tracker.assignee` is `u-alice`, `tracker.answerAuthors` is empty, and `answer` names the author `u-alice` and a comment id for a waiting task
- **THEN** the daemon answers 200 and the task resumes with that text

#### Scenario: Another author is refused
- **WHEN** `answer` names the author `u-bob`, who is not on the effective list, and a comment id, for a waiting task
- **THEN** the daemon answers 403, the task stays `waiting`, and no answer event is recorded

#### Scenario: A listed author answers
- **WHEN** `tracker.answerAuthors` names `u-bob` and `answer` names the author `u-bob` and a comment id
- **THEN** the daemon answers 200

#### Scenario: No account and no list
- **WHEN** no assignee is recorded, `tracker.answerAuthors` is empty, and `answer` names any author and a comment id
- **THEN** the daemon answers 403, while an `answer` with no author answers 200

#### Scenario: Incomplete relay
- **WHEN** `answer` names a `commentId` and no valid `author`, or an `author` and no `commentId`
- **THEN** the daemon answers 400, the task is unchanged, and the answer is not treated as typed

#### Scenario: Answer typed in the session
- **WHEN** `answer` names no author and no comment id
- **THEN** the daemon answers 200 as before
