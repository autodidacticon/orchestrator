## MODIFIED Requirements

### Requirement: Fetch failures are classified
A failed fetch at the start of a verifier job SHALL be classified from git's output. Origin declining the credentials or the access, or answering that the repository was not found, is a refusal. Any other text, a timeout included, SHALL be unreachable. A refused fetch SHALL count against `git.pushRefusalLimit` and SHALL block the task as `pushRefused` at the limit. An unreachable fetch MUST NOT count and SHALL be retried without a limit.

#### Scenario: An expired credential blocks the task
- **WHEN** every fetch fails with "Authentication failed", and `git.pushRefusalLimit` is 3
- **THEN** the job is requeued twice as a refusal, and the third refusal blocks the task with kind `pushRefused` and a message that says the fetch was refused and holds "Authentication failed", with `attempts` unchanged

#### Scenario: A repository origin does not find blocks the task
- **WHEN** every fetch fails with "Repository not found", and `git.pushRefusalLimit` is 3
- **THEN** the job is requeued twice as a refusal, and the third refusal blocks the task with kind `pushRefused` and a message that holds origin's text, with `attempts` unchanged

#### Scenario: An unreachable origin is retried without a limit
- **WHEN** the fetch cannot reach origin more times than `git.pushRefusalLimit`
- **THEN** each failure requeues the job as unreachable with no refusal counted, and the task stays `submitted` and publishes once origin answers

#### Scenario: A host that cannot be resolved, reached or answers too late is retried
- **WHEN** the fetch fails with "Could not resolve host", with "Failed to connect", or times out after `git.remoteTimeoutMs`, more times than `git.pushRefusalLimit`
- **THEN** each failure is unreachable, no refusal is counted and the task is not blocked

#### Scenario: A text the classifier does not know is retried
- **WHEN** a fetch fails with a text that names neither a refusal nor a missing repository
- **THEN** it is classified unreachable and no refusal is counted
