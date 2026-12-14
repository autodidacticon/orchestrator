# Benchmark Comparison Specification

## Purpose
Compare orchestrated delivery with a single coding agent on the benchmark fixture, under one aggregate budget per arm, in matched pairs that can back, or refuse to back, a claim of an advantage.

## Requirements

### Requirement: Matched pair inputs
The comparison SHALL give each arm of a pair its own freshly materialized repository of the benchmark fixture. It SHALL record for each arm:

- the starting commit and tree;
- the requirements digest;
- the model and effort;
- the aggregate budget;
- the deadline;
- the identity of the held acceptance check (its digest and the fixture pin).

#### Scenario: Identical inputs in separate repositories
- **WHEN** a pair runs both arms
- **THEN** both arm records hold equal inputs and different repository paths
- **AND** each starting commit is the fixture's pinned commit

### Requirement: Caller-set parameters and pair validity
The caller SHALL set the model, effort, aggregate token budget (optionally a cost budget), deadline and repeats. A pair SHALL be valid only when both arms are present, their recorded inputs are equal and their repositories differ.

#### Scenario: Different inputs invalidate a pair
- **WHEN** the arms' recorded inputs differ, both arms share a repository, or an agent ran another model or effort than the pair's
- **THEN** the pair is invalid, with each reason listed

### Requirement: Aggregate accounting
The orchestrated arm SHALL be charged for its coordinator and for every worker launch of its run, retries and failed launches included. Tokens SHALL be counted as input plus output for every agent of both arms. A part without known usage SHALL make its arm's usage unknown, never zero, and list why. Cost SHALL be known only when every part has a cost.

#### Scenario: Coordinator and workers are summed
- **WHEN** the coordinator and two worker launches report usage
- **THEN** the arm's tokens are their sum and its usage is known

#### Scenario: Missing worker accounting
- **WHEN** a launch of the run's store ended without usage
- **THEN** the arm's usage is unknown, the part and its reason are listed, and the pair is invalid

### Requirement: Budget and deadline enforcement
The runner SHALL stop an arm at its deadline, recording `timeout`. It SHALL stop an arm when its known aggregate usage reaches the budget, recording `exhausted`. It SHALL record a driver failure, or a driver that does not stop within its grace after an abort, as `error` with evidence. The budget status SHALL mark exhaustion and overshoot separately.

#### Scenario: Exhaustion at the budget
- **WHEN** an arm's reported usage reaches the token budget
- **THEN** the runner aborts it and records `exhausted`
- **AND** the pair stays valid when the final usage does not exceed the budget

#### Scenario: Overshoot is marked and excluded
- **WHEN** an arm's final usage exceeds the budget
- **THEN** its budget status shows the overshoot and its size, and the pair is invalid

#### Scenario: Errors and timeouts are outcomes
- **WHEN** a driver throws, fails, hangs past the deadline, or ignores the abort
- **THEN** the arm is recorded as `error` or `timeout` with its evidence, graded, and the pair is still written

### Requirement: Grading after execution
Each arm SHALL be graded only after it has stopped, by the fixture's held acceptance command on the arm's `main`. The grade SHALL be one of:

- `passed`;
- `componentOnly`: the public per-component checks pass and the held integration check fails;
- `failed`;
- `ungraded`: the command could not run.

An ungraded arm SHALL make its pair invalid.

#### Scenario: Full success
- **WHEN** both arms commit a correct implementation
- **THEN** both are graded `passed`

#### Scenario: Component-only success
- **WHEN** an arm's components each pass their public checks but disagree on the shared format
- **THEN** the arm is graded `componentOnly`

### Requirement: Per-arm report
Every pair SHALL be appended to a pairs file whatever happened. For each arm and repeat, it SHALL report:

- hidden acceptance;
- wall time from the agent's start, with setup apart;
- aggregate tokens, and cost when known;
- budget exhaustion and overshoot;
- human interventions, or unknown;
- questions asked.

#### Scenario: Every pair is recorded
- **WHEN** a repeat ends, whatever its outcome
- **THEN** one pair line with each arm's report is appended to the pairs file

### Requirement: Claims over valid pairs only
The summary SHALL count outcomes per arm. It SHALL compare the arms only over valid pairs, listing each excluded pair with its reasons. When no valid pair remains, it SHALL say that no claim can be made.

#### Scenario: Invalid pairs are excluded from the comparison
- **WHEN** some pairs are invalid
- **THEN** the comparison counts only the valid pairs and the summary lists the excluded repeats

#### Scenario: No valid pair
- **WHEN** every pair is invalid
- **THEN** the comparison is null and the summary says no claim can be made

### Requirement: Opt-in live command
`npm run bench:compare -- run --live` SHALL run either or both real arms. The single arm is one Codex agent. The orchestrated arm is the installed plugin with a coordinator session and Codex workers. Without `--live`, the command SHALL refuse with exit code 2 and start nothing. Before grading, the orchestrated arm SHALL stop its daemons and reap their workers.

#### Scenario: Refusal without opt-in
- **WHEN** `run` is given without `--live`
- **THEN** it exits 2 and says how to opt in

### Requirement: Live arm filesystem isolation

The live benchmark SHALL execute each single agent, coordinator, plugin and worker with the public fixture and required tools accessible and with the evaluator checkout, held reference, hidden checks and Git objects containing them outside its filesystem. Failure to establish isolation SHALL prevent live execution on the host. The evaluator SHALL grade the published commit after the arm's descendants stop.

#### Scenario: Public inputs and held paths

- **WHEN** the single agent, coordinator or spawned worker reads files in its execution environment
- **THEN** it can read the published requirements and starting sources
- **AND** it cannot open held answers, hidden checks or original Git history

#### Scenario: Backend unavailable

- **WHEN** the isolated environment cannot be created
- **THEN** the arm records an execution error and the pair cannot support a comparison

#### Scenario: Held grading

- **WHEN** an arm has stopped and its resulting main commit has been transferred
- **THEN** the evaluator grades that commit and keeps its own checks outside the candidate filesystem

### Requirement: Matched worker granularity benchmark

An opt-in comparison SHALL run one single-agent reference and two orchestrated variants per repeat. Both variants SHALL use the same installed coordinator, model, effort, fixture, verification contracts, grader, 3M-token limit and 25-minute deadline. The grouped graph SHALL assign both components to one task and the split graph SHALL assign each component to one task.

#### Scenario: Compare metered deliveries

- **WHEN** both variants publish every task, pass assembled acceptance and have complete terminal coordinator and worker accounting
- **THEN** the comparison reports per-launch and aggregate token counts, elapsed times, retries, acceptance and the paired worker-token and latency differences

#### Scenario: Incomplete delivery

- **WHEN** either variant lacks complete usage or verified delivery
- **THEN** the comparison preserves the arm evidence and excludes that repeat from the paired differences

### Requirement: Spawned benchmark worker settlement

After delivery completion, the isolated benchmark SHALL keep its daemon and spawned workers running until every launch is terminal or the original arm budget or deadline stops execution. It SHALL charge each launch ID once from the durable store, including retries and superseded attempts. A launch lacking trustworthy final usage SHALL make the pair ineligible with its reason.

#### Scenario: Worker records arrive after graph completion

- **WHEN** two workers report and the graph finishes before either child emits its terminal usage
- **THEN** the daemon can record both children before teardown, and repeated summaries include each launch once.

#### Scenario: Settlement reaches the limit

- **WHEN** a newly settled worker makes the aggregate exceed its budget
- **THEN** the arm records exhaustion and the overshoot, and the summary excludes the pair.

### Requirement: Native matched replay parent input

The native matched replay SHALL give the dispatch parent scoped routing arguments and the installed work skill's direct batch invocation and fresh child prompt sections verbatim. It SHALL omit the fixture's coding requirements from the dispatch prompt and preserve the requirements supplied to the solo agent and the coding workers in both task graphs.

#### Scenario: Grouped or split ledger replay

- **WHEN** the host selects this-session and starts a measured parent turn
- **THEN** the prompt includes the selected repository, bounded capacity, wait budget and both installed sections, with no ledger coding specification
- **AND** the solo prompt and worker task graphs retain the original fixture requirements for their respective assignments.
