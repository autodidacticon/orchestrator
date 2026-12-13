# Benchmark Fixture Specification

## Purpose
Give a benchmark runner one fixed coding milestone to hand, unchanged, to an orchestrated arm and a single-agent arm, and a separately held acceptance command that judges both without either arm seeing the answers.

## Requirements

### Requirement: Reproducible starting repository
The benchmark fixture SHALL materialize its starting tree as a new git repository with exactly one commit on its fixture branch. The commit SHALL use a fixed identity and date, no user or system git configuration, no templates or hooks, and file modes from the manifest. The resulting tree and commit SHALL equal the pinned values in the manifest; the command SHALL fail when they differ.

#### Scenario: Two materializations agree with the pin
- **WHEN** `materialize` runs twice into two empty directories outside the checkout
- **THEN** both repositories have the pinned tree and commit on `main` and a clean working tree

#### Scenario: A destination inside the checkout is refused
- **WHEN** `materialize` is given a destination inside the checkout that holds the fixture, or a directory that is not empty
- **THEN** it exits 2 with the reason and writes no workspace

### Requirement: Milestone content
The starting tree SHALL hold the requirements, two independently implementable tasks with disjoint files, an integration requirement stating a user outcome, and public checks that run with no dependencies and no network access.

#### Scenario: Two independent tasks and an integration requirement
- **WHEN** `describe` runs
- **THEN** it lists tasks A and B with disjoint scopes and no dependency between them, and the integration requirement's section

#### Scenario: Public checks run offline
- **WHEN** the public checks run in a starting workspace and in one holding the reference
- **THEN** they need no install step, fail on the stubs and pass with the reference

### Requirement: Held acceptance command
The fixture SHALL provide an acceptance command, run outside any agent workspace, that judges a workspace's working tree. It SHALL take only the candidate paths from the workspace, place them in a fresh copy of the pristine starting tree, and run the public checks and the hidden integration checks there. It SHALL exit 0 when both pass, 1 when either fails, and 2 on a usage error. The hidden checks SHALL use only the contract stated in the requirements.

#### Scenario: The reference passes
- **WHEN** `accept` runs on a workspace holding the complete reference
- **THEN** it exits 0 with the public and hidden checks all passing

#### Scenario: A partial implementation fails
- **WHEN** `accept` runs on a workspace where only the exporter is implemented
- **THEN** it exits 1, the importer's public checks fail and the hidden backup-and-restore checks fail

#### Scenario: Components that disagree on the interface fail
- **WHEN** `accept` runs on a workspace whose exporter and importer each pass their own public checks but use different note encodings
- **THEN** it exits 1 with every public check passing and the hidden round trips of notes with special characters failing by assertion

#### Scenario: A published commit is judged with --rev
- **WHEN** the workspace's `main` holds the reference but its working tree still holds the stubs, and `accept` runs with `--rev main`
- **THEN** it judges the files of `src/` at that commit, exits 0 and reports the commit it judged

#### Scenario: Edited tests do not change the verdict
- **WHEN** a candidate rewrites the public tests or the command-line tool
- **THEN** `accept` still runs the pristine tests and tool, and the verdict depends only on the candidate's `src/`

### Requirement: Identical arms with nothing held reachable
Both arms SHALL receive the same initial tree and the same user requirements. The orchestrated arm's task descriptions SHALL be verbatim sections of those requirements. Neither workspace SHALL contain the reference, the variants, the hidden checks or any git object not reachable from the starting commit. The runner invocation SHALL be documented.

#### Scenario: The arms are identical
- **WHEN** the fixture is materialized for the single and the orchestrated arm
- **THEN** both have the same commit, tree, object set, file bytes, requirements text and digest, and only the orchestrated arm's output adds a task graph built from whole sections of the requirements

#### Scenario: No answer is reachable from a workspace
- **WHEN** either arm's workspace is inspected
- **THEN** its files are exactly the starting files and none equals a held file, every object is reachable from the single starting commit and none is a held file's blob, and it has one ref, no remote, no alternates, no shallow file and no path back to the checkout in its configuration

### Requirement: Ledger component submissions
The orchestrated ledger graph SHALL assign each worker its own component requirement and component check. The milestone SHALL retain the round-trip requirement. Both arms SHALL be graded on their assembled result using the same pristine public tests and held checks.

#### Scenario: Both submission orders
- **WHEN** reference workers submit disjoint files from the same starting commit in either order
- **THEN** both components publish in one launch each without conflict retries, and the final commit passes all twelve held checks

#### Scenario: Interface mismatch
- **WHEN** both components satisfy their public tests but disagree on the escaping contract
- **THEN** the held round-trip checks fail the assembled result
