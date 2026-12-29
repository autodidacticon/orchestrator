## MODIFIED Requirements

### Requirement: Run skill mirrors: answers from comments
When the policy's `answersFromComments` is true, the skill SHALL, for every task in `openQuestions`, read the issue's comments, ignore any carrying the orchestrator marker, and relay through `answer`, with the comment's author and id, the first human comment after the latest marked one not relayed before. On 403 it SHALL tell the user once, with the author and the comment's link, never mention it again, and not retry; on 409 it SHALL report and not retry.

#### Scenario: Marked comments ignored
- **WHEN** `answersFromComments` is true, ENG-12 has an open question, and the only comment after the question carries the orchestrator marker
- **THEN** the skill relays nothing for ENG-12

#### Scenario: Comment by a disallowed author
- **WHEN** `answersFromComments` is true and the daemon answers 403 to the relay of a comment by an author outside `answerAuthors`
- **THEN** the skill tells the user once with the author and the comment's link, and does not relay or mention that comment again
