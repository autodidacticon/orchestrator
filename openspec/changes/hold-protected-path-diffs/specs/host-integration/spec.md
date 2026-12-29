## ADDED Requirements

### Requirement: Run skill mirrors: held jobs
For each entry of the digest's `heldForAccept` the run skill of every host SHALL tell the user the task and the files that held its job, wait for the user, and send `accept_held` with the entry's `holdId`, or `reject_held` with the entry's `holdId` and the user's reason.

#### Scenario: Held job
- **WHEN** the digest lists a held job
- **THEN** the skill reports the task and its files and waits for the user's accept or reject
