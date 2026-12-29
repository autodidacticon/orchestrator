## MODIFIED Requirements

### Requirement: Policy reported to drainers
The policy, with `tracker.doneAt`, `parentInProgress`, `commentOnDone`, `commentOnFail`, `answersFromComments`, the effective `answerAuthors`, `maxAttempts`, and the run id, SHALL be reported to drainers alongside pending effects.

#### Scenario: Outbox listing carries the policy
- **WHEN** a drainer lists the outbox of a run with `tracker.enabled` at `always`
- **THEN** the answer carries the pending effects and a `policy` with `doneAt`, `maxAttempts`, `answersFromComments`, `answerAuthors` and a string `runId`

## ADDED Requirements

### Requirement: Answers relayed from comments name an allowed author
The daemon SHALL accept an `answer` that names an `author` only when the author is on the effective list: `tracker.answerAuthors` when non-empty, otherwise the account recorded as `tracker.assignee`, otherwise nobody. It SHALL compare GitHub logins without case and other identities exactly. It SHALL refuse any other relayed answer with 403 naming the list, change no task state, and record nothing. An `answer` with no `author` SHALL be accepted as before.

#### Scenario: The connected account answers
- **WHEN** `tracker.assignee` is `u-alice`, `tracker.answerAuthors` is empty, and `answer` names the author `u-alice` for a waiting task
- **THEN** the daemon answers 200 and the task resumes with that text

#### Scenario: Another author is refused
- **WHEN** `answer` names the author `u-bob`, who is not on the effective list, for a waiting task
- **THEN** the daemon answers 403, the task stays `waiting`, and no answer event is recorded

#### Scenario: A listed author answers
- **WHEN** `tracker.answerAuthors` names `u-bob` and `answer` names the author `u-bob`
- **THEN** the daemon answers 200

#### Scenario: No account and no list
- **WHEN** no assignee is recorded, `tracker.answerAuthors` is empty, and `answer` names any author
- **THEN** the daemon answers 403, while an `answer` with no author answers 200

#### Scenario: Answer typed in the session
- **WHEN** `answer` names no author
- **THEN** the daemon answers 200 as before
