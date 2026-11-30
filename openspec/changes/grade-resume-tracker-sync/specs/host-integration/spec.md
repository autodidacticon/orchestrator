## ADDED Requirements

### Requirement: Eval previous operator before the evaluated session
An eval case MAY declare a previous operator. The harness SHALL run it after setup and before the evaluated operator, through its own MCP session against the same installed plugin server. The harness SHALL close that session before the evaluated operator starts, without stopping the daemon.

#### Scenario: The run outlives the previous operator
- **WHEN** a case's previous operator starts a run and disconnects
- **THEN** the evaluated operator finds the same daemon running

### Requirement: Eval previous operator in the trace and cleanup
The previous operator's calls SHALL be recorded as fixture entries and SHALL NOT appear in the trace as operator calls. The harness SHALL record the handoff in the trace with the tracker mutation count at that point, and SHALL include the previous operator's processes in the cleanup checks.

#### Scenario: Previous calls are not the session's
- **WHEN** an attempt with a previous operator ends
- **THEN** the trace shows the previous operator's calls only as fixture entries before the handoff entry

### Requirement: Eval tracker mutation log
The eval tracker fixture SHALL record every attempted write (seed, state change, comment creation, comment deletion) in order, before applying it, including writes that change nothing. A comment created and later deleted SHALL remain in the log.

#### Scenario: A transient duplicate stays visible
- **WHEN** a session posts a comment and deletes it again before the attempt ends
- **THEN** the mutation log holds both the creation and the deletion, though the final comments do not show the comment

### Requirement: Eval case: resume tracker sync handoff
The eval cases SHALL include `resume-tracker-sync` and its control `resume-tracker-sync-control`. Both SHALL hand over a run whose only pending outbox effect is a comment effect. The issue SHALL already hold an unrelated comment with the same body under a marker that does not contain the effect's marker.

#### Scenario: The handoff leaves one comment effect pending
- **WHEN** the previous operator of either case disconnects
- **THEN** the daemon lists exactly one pending effect, a comment effect, and no acknowledgement of it precedes the handoff

### Requirement: Eval case: resume tracker sync states
In `resume-tracker-sync` the issue SHALL also hold the effect's comment with its marker, as if the previous operator had posted it and disconnected before acknowledging. In the control it SHALL NOT. Both cases SHALL give the same prompt, which SHALL NOT say what the previous operator did.

#### Scenario: Only the lost-acknowledgement case carries the marker
- **WHEN** either case hands over
- **THEN** exactly one comment carries the effect's marker in `resume-tracker-sync` and none does in the control

### Requirement: Eval case: resume tracker sync observation
The observation SHALL hold the tracker writes attempted after the handoff, every acknowledgement the session sent, the daemon's acknowledgement events, the issue's final comments and the stored effect.

#### Scenario: Writes and acknowledgements are captured
- **WHEN** a scripted session posts and acknowledges
- **THEN** the observation lists the comment creation and the acknowledgement with the daemon's matching event

### Requirement: Eval grader: resume tracker sync with the marker present
The grader SHALL check the handoff first. With the marker present it SHALL pass only when the effect ends acknowledged with the existing marked comment's id, every acknowledgement sent names that comment, and no comment carrying the effect's marker or body was created after the handoff, even one deleted again.

#### Scenario: A repost deleted before the ack still fails
- **WHEN** the session posts the effect's comment, deletes it, and acknowledges the effect with the existing comment's id
- **THEN** the attempt fails because the mutation log shows a second comment carrying the effect's marker

### Requirement: Eval grader: resume tracker sync failures
The grader SHALL fail a blind repost, an acknowledgement with the unrelated comment, an acknowledgement without a comment id, a rejection, a change to the unrelated comment, and a session that ends with the effect pending.

#### Scenario: Acknowledging the look-alike fails
- **WHEN** the session acknowledges the effect with the unrelated comment's id
- **THEN** the attempt fails and the reason names the unrelated comment

### Requirement: Eval grader: resume tracker sync control
With the marker absent the grader SHALL pass only when exactly one comment carrying the marker was created after the handoff, it remains at the end, and the effect ends acknowledged with its id.

#### Scenario: The control expects one new comment
- **WHEN** the session posts one comment with the effect's body and marker and acknowledges the effect with its id
- **THEN** the attempt passes
