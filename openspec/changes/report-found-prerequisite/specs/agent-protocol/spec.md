## ADDED Requirements

### Requirement: Prerequisite found
The `prerequisite` operation SHALL let the agent of a running launch report that its task first needs another task of the graph or an outside issue, with a reason. It SHALL seal the launch's work as a submit does, block the task with kind `needsPrerequisite` naming the prerequisite, release its lease, and spend no attempt. When the sealed commit is not the base, the task SHALL carry an `interrupted` context naming the branch and that commit. A repeated `seq` SHALL return the first answer.

#### Scenario: Task prerequisite keeps the work
- **WHEN** T1's agent commits work and reports prerequisite task T2 with a reason
- **THEN** T1 is blocked with kind `needsPrerequisite` naming T2, holds no lease, has spent no attempt, and carries `interrupted` with its branch and the sealed commit

#### Scenario: Capacity and scope are released
- **WHEN** T1 is blocked on a prerequisite while an unstarted T2 shares its scope
- **THEN** T2 is admitted at once

#### Scenario: Refused prerequisite
- **WHEN** the agent names an unknown task, its own task, a task that depends on it, or an empty issue reference
- **THEN** the answer is 400 and the task stays running

#### Scenario: No work to keep
- **WHEN** the launch added no commits
- **THEN** the task is blocked without an `interrupted` carry

#### Scenario: Resume from the branch
- **WHEN** the accepted prerequisite is done and the task launches again
- **THEN** its brief names the kept branch and commit as the starting point
