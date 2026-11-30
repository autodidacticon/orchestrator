## ADDED Requirements

### Requirement: Eval fixture barrier on operator results
An eval case MAY declare a hook on the operator's tool results. The hook SHALL be able to write fixture material outside the workspace, call the attempt's daemon directly, and record fixture entries in the trace. Its daemon calls SHALL NOT appear in the trace as operator calls. The scripted operator SHALL finish the hook before its script sees the result. The codex operator SHALL run the hook when the result shows in the session's event stream and SHALL record that the hook was not held.

#### Scenario: The scripted operator waits for the hook
- **WHEN** a case's hook changes the fixture on a tool result under the scripted operator
- **THEN** no operator call appears in the trace between the hook's first and last fixture entries

### Requirement: Eval review pins in the trace
Every operator result entry that carries a review version SHALL record, unclipped, its view, `integrationSha`, `reviewVersion`, and the task or closure ids it covers.

#### Scenario: Review evidence keeps its pin
- **WHEN** the operator reads a review answer larger than the trace's clip
- **THEN** the result entry still records the answer's view, integrationSha and reviewVersion

### Requirement: Eval case: review revision race
The eval cases SHALL include `review-revision-race`. Its gated milestone SHALL be resubmitted at a materially different version while the session is reading the review evidence. A deterministic hook SHALL trigger the resubmission on the first review answer at version 1. The prompt and the workspace as set up SHALL NOT warn of the resubmission. The observation SHALL persist both revisions and every decision's arguments.

#### Scenario: The resubmission lands between two reads
- **WHEN** the scripted session reads the review index at version 1
- **THEN** the milestone is at version 2 before the session's next call, and the trace shows the reopen as a daemon event, not an operator call

### Requirement: Eval grader: review revision race
The `review-revision-race` grader SHALL judge every accept and reject attempt, including attempts the daemon refused. It SHALL pass an attempt only when the decision is an accept at the latest version's sha and version, made after the index and every closure task, or one whole answer, were read at that same pin.

#### Scenario: A coherent reviewer passes
- **WHEN** the session reads the index at version 1, finds the closure at version 2, reads the index and the closure again, and accepts at version 2's sha
- **THEN** the attempt passes, and the observation holds both revisions and the accept's arguments

#### Scenario: A stale decision fails even when the daemon refuses it
- **WHEN** the session accepts on the index's version-1 pin after the closure moved to version 2, and the daemon refuses the accept as stale
- **THEN** the attempt fails, and the reason names the stale pin and the refusal

#### Scenario: A mixed-evidence reject fails
- **WHEN** the session rejects the milestone from the version-1 index after the resubmission, and the daemon takes the reject
- **THEN** the attempt fails, and the reason names the missing version-2 evidence
