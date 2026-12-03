## ADDED Requirements

### Requirement: Direct first dispatch from the attached Codex parent

The installed Codex work skill SHALL place a self-contained `## Direct batch invocation` section before `## Fresh child prompt`. A parent supplied this contract in the owning chat SHALL invoke authenticated `codex_ready_batch` as its first dispatch action without a skill reread or tool discovery. The section SHALL give the callable method and argument substitution rules for repository, bounded positive capacity, authorized profile and optional wait.

#### Scenario: Successful receive

- **WHEN** the owning chat has free capacity and receives launch entries
- **THEN** it spawns one fresh native child per entry using the supplied identity, profile and full launch guidance, and leaves ambiguous spawns to daemon reconciliation

#### Scenario: No work or denied receive

- **WHEN** a receive is empty or denied
- **THEN** the parent spawns no child, stops on denial and respects bounded waits and explicit same-chat resumption
