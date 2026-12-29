# Scheduling Policy Specification

## Purpose
How ready candidates are ordered and filtered for admission: the configurable ordering chain `scheduling.order`, applied as one stable lexicographic sort of registered stages (`criticalPath`, `priority`, `fifo` by default) with resumable waiting tasks admitted ahead of it; the `scope` a task may declare in its payload as path globs relative to the repository root; the conservative overlap rule that compares static prefixes so that two scopes overlap whenever they could touch the same files; the admission filter, on by default through `scheduling.scopes`, that skips for the tick any candidate whose scope overlaps a scope held by a running, waiting, submitted, or claimable task or by a candidate admitted earlier in the same pass; and the deferred candidates that `status` reports with the reason and the ids they overlap.

## Requirements

### Requirement: Ordering chain
The orchestrator SHALL order ready candidates for admission by a configurable chain of stages, `scheduling.order`, applied as one stable lexicographic sort: the first stage decides, each later stage breaks ties left by the stages before it, and candidates still tied after the last stage keep graph file order. The default chain SHALL be `criticalPath`, `priority`, `fifo`.

#### Scenario: Default chain on the standard fixture
- **WHEN** the standard fixture is loaded with the default chain and nothing has run
- **THEN** T1 is admitted before T5, and once T1 is done T2 is admitted before T3

#### Scenario: Ties fall through
- **WHEN** two ready tasks have the same critical path length and no priority
- **THEN** they are admitted in graph file order

#### Scenario: Resumables first
- **WHEN** capacity is one, a waiting task has an answer persisted, and a ready task has a longer critical path
- **THEN** the waiting task is resumed and the ready task waits for the next free slot

#### Scenario: Unknown stage rejected
- **WHEN** the configuration lists a stage named `nope`
- **THEN** loading the configuration fails naming `nope`

### Requirement: Critical path stage
The `criticalPath` stage SHALL rank a candidate by its critical path length as defined by the task graph, longer first.

#### Scenario: Longer chain first
- **WHEN** T1 has two task dependents in a chain below it and T5 has none
- **THEN** `criticalPath` places T1 before T5

### Requirement: Priority stage
The `priority` stage SHALL read `priority` from the candidate's payload as a number where a lower number is more urgent. A candidate whose priority is absent or not a finite number SHALL sort after every candidate with a numeric priority.

#### Scenario: Lower number first
- **WHEN** two ready tasks have equal critical path length and priorities 1 and 3
- **THEN** the task with priority 1 is admitted first

#### Scenario: Missing priority last
- **WHEN** two ready tasks have equal critical path length and only one has a priority
- **THEN** the task with a priority is admitted first

### Requirement: FIFO stage
The `fifo` stage SHALL rank candidates by graph file order. A chain consisting only of `fifo` SHALL reproduce the previous first-in first-out admission.

#### Scenario: v1 order restored
- **WHEN** `scheduling.order` is `['fifo']`
- **THEN** ready tasks are admitted in graph file order regardless of critical path or priority

### Requirement: Scope declaration
A task MAY carry `scope`, a list of path globs relative to the repository root, in its payload. A present `scope` that is not a list of non-empty strings SHALL fail graph validation naming the node. A task without a scope, or with an empty list, SHALL be unconstrained by scopes.

#### Scenario: Scope loads from the graph file
- **WHEN** a node declares `scope: ['src/api/**', 'package.json']`
- **THEN** the loaded node's payload carries that list

#### Scenario: Malformed scope rejected
- **WHEN** a node declares `scope: 'src/**'`
- **THEN** loading fails and the error names the node

### Requirement: Scope overlap rule
Two globs SHALL overlap iff the static prefix of one is a path-prefix of the static prefix of the other or the two are equal, where the static prefix is the longest leading run of path segments containing none of `*`, `?`, `[`, `{`. A glob whose static prefix is empty, such as `**` or `*`, SHALL overlap every glob. Two scopes SHALL overlap iff any glob of one overlaps any glob of the other.

#### Scenario: Prefix overlaps
- **WHEN** one scope is `src/**` and the other is `src/api/handlers.ts`
- **THEN** they overlap

#### Scenario: Disjoint siblings do not overlap
- **WHEN** one scope is `src/api/**` and the other is `src/ui/**`
- **THEN** they do not overlap

#### Scenario: Glob characters end the static prefix
- **WHEN** one scope is `src/{api,ui}/**` and the other is `src/ui/**`
- **THEN** they overlap, because the static prefix of the first is `src`

#### Scenario: Bare wildcard overlaps everything
- **WHEN** one scope is `*` and the other is `docs/README.md`
- **THEN** they overlap

### Requirement: Scope filter at admission
When `scheduling.scopes` is enabled, which is the default, the orchestrator SHALL walk the ordered candidates and SHALL skip for this tick any candidate whose scope overlaps the scope of a task that holds its scope or of a candidate admitted earlier in the same pass.

#### Scenario: Deferred while the blocker runs
- **WHEN** T2 with scope `src/api/**` is running and T3 with scope `src/api/users/**` becomes ready
- **THEN** T3 is not launched, it is recorded as deferred with reason `scopeOverlap` and `with` containing T2, and it is launched on the first tick after T2's work is published

#### Scenario: Overlapping siblings launch one at a time
- **WHEN** T2 and T3 are both ready with the same scope, capacity is two, and nothing is running
- **THEN** only the first in chain order is launched and the other is deferred with it

#### Scenario: Waiting, submitted, and claimable tasks hold their scope
- **WHEN** the only task overlapping a ready candidate is `waiting` on a question, is `submitted` and awaiting verification, or has a claimable launch
- **THEN** the candidate is deferred

#### Scenario: Scopes disabled
- **WHEN** `scheduling.scopes` is false and two overlapping tasks are ready with free capacity
- **THEN** both are launched and nothing is deferred

### Requirement: Resumable tasks ahead of the ordering chain
Resumable waiting tasks SHALL be admitted before any ordered candidate and SHALL NOT be ordered by the chain.

#### Scenario: Resumed task takes a slot before ordered candidates
- **WHEN** capacity is two, waiting task T4 has an answer persisted, and T2 and T3 are ready
- **THEN** T4 is resumed and takes the first free slot, T2 is launched in the second, and T3 waits

### Requirement: Unregistered ordering stage
A stage name that is not registered SHALL fail configuration validation naming the stage.

#### Scenario: Unregistered stage after a registered one
- **WHEN** `scheduling.order` is `['criticalPath', 'nope']`
- **THEN** configuration validation fails with an error that names `nope`

### Requirement: Held scopes and deferral record
A task holds its scope while it is `running`, `waiting`, or `submitted`, and while it has a claimable launch; it releases it when its work is published or when it leaves those states for `failed`, `blocked`, `cancelled`, or `unstarted`. A skipped candidate SHALL be recorded as deferred with reason `scopeOverlap` and the ids it overlaps.

#### Scenario: Blocked blocker releases its scope
- **WHEN** A with scope `src/api/**` is running, B with scope `src/api/users/**` is deferred behind it, and A fails its last attempt and becomes `blocked`
- **THEN** on the next tick B is launched and nothing is deferred

#### Scenario: Released claimable launch releases its scope
- **WHEN** in pull mode A's claimable launch is claimed and then released, so A returns to `unstarted`
- **THEN** on the next tick A, first in file order, is admitted again with a claimable launch, and B stays deferred with `with` containing A

#### Scenario: Every overlapping id listed
- **WHEN** A with scope `src/api/**` is running, C with scope `src/ui/**` is submitted, capacity is full, and E with scope `src/**` is ready
- **THEN** E is recorded as deferred with reason `scopeOverlap` and `with` `['A', 'C']`

### Requirement: Scope filter disabled
When `scheduling.scopes` is disabled, nothing SHALL be deferred.

#### Scenario: Overlapping tasks admitted together
- **WHEN** `scheduling.scopes` is false, capacity is free for all three, and A, B and E with overlapping scopes are ready
- **THEN** A, B and E are all launched and the deferred list is empty

### Requirement: Provider limit pools
Launches that share a provider account or API limit SHALL draw from a named pool. A launch SHALL belong to the first pool of `limits.pools` whose `runners` and `models` lists it matches (an omitted list matches all), else to a pool named by its runner kind.

#### Scenario: Pool of a launch
- **WHEN** `limits.pools` names `shared` for runners `claude-code` and `codex`
- **THEN** launches of either kind draw from `shared`, and an `opencode` launch draws from the pool `opencode`

### Requirement: Exhausted pool holds new launches
A death diagnosed `providerLimit` SHALL mark its pool exhausted until the reset time the log named, else until `limits.defaultResetMs` (default 15 minutes) after the death. The mark SHALL be durable, appended as a `pool.exhausted` event, and a later reset SHALL replace an earlier one but never shorten a hold. Until the reset time admission SHALL NOT launch a task on the pool and a parked launch on it SHALL NOT be spawned.

#### Scenario: One pool is exhausted
- **WHEN** a `claude-code` launch dies on a limit that resets in 90 seconds and a `codex` task is ready
- **THEN** the `codex` task launches, no further `claude-code` task launches until the reset, and held tasks launch at the next tick after it

### Requirement: A held pool is enforced at every start boundary
Every path that starts or hands out a launch SHALL decide the hold on the pool it would execute on, a negotiated target's when bound: claims, previews, offers, prepared spawn, recovery relaunch. The final spawn SHALL check again directly before the process exists, and a native or pull worker's first-start receipt, asked after its setup, SHALL settle alike; on a held pool, end the launch and return its task to `unstarted` with no attempt spent.

#### Scenario: Pool exhausted between admission and spawn
- **WHEN** a prepared launch's pool becomes exhausted before the runner spawns it
- **THEN** the launch ends as `poolExhausted`, its task is `unstarted` with `attempts` unchanged, and it is admitted again after the reset

#### Scenario: A pull worker begins after its pool ran out
- **WHEN** a claimed pull worker asks to begin after its setup and its pool is exhausted
- **THEN** the daemon ends the launch as `poolExhausted` uncharged and answers `hold`, and the worker starts nothing

#### Scenario: A pull worker gets no positive answer
- **WHEN** a pull worker's first-start request is lost, refused or answered with a server error
- **THEN** the worker starts no agent and hands the launch back, while an older daemon answering 404 leaves the claim as the authorization

#### Scenario: A pull worker finds a start already authorized
- **WHEN** a pull worker's first-start request is answered `reconcile` or `observe`
- **THEN** the worker starts no agent and releases nothing, leaving the launch to the consumer that holds the authorization

#### Scenario: A pre-start handback after an authorized start
- **WHEN** a release marked `unstarted` arrives for a launch whose first-start receipt exists
- **THEN** the daemon refuses it with `startAuthorized` and the launch stays live, unless it names the attempt id the grant was issued to

#### Scenario: A lost first-start reply
- **WHEN** the consumer that was granted a first start repeats its begin or hands the grant back, naming the attempt id it sent with the first begin
- **THEN** the repeat is told to spawn again and the handback returns the unused grant uncharged, while a begin or handback with another attempt id changes nothing

#### Scenario: A verified limit when status cannot show ownership
- **WHEN** a pull worker's agent exits on a verified provider limit and status shows its task running with no live launch ID that names it
- **THEN** the worker sends the scoped limit release and the daemon records it only for the launch that worker holds, while a live launch ID of another launch for the task confirms a successor and any other exit leaves it alone

#### Scenario: A preview names the hold
- **WHEN** a worker previews claims while the pool of a parked launch's target is exhausted
- **THEN** the launch is listed as incompatible with reason `poolExhausted`, as a claim would refuse it

### Requirement: A held pool costs nothing else
A launch not yet started on an exhausted pool SHALL end as `poolExhausted` at the next tick and return its task to `unstarted`, so a held task takes no capacity or scope and spends no attempt; after the reset it re-enters normal admission, and tasks on other pools SHALL be admitted as usual. The daemon SHALL NOT count itself quiescent while a pool holds a task.

#### Scenario: A held task defers nothing
- **WHEN** capacity is 1 and the only ready task is held by an exhausted pool
- **THEN** no launch is created, no attempt is spent and the status report counts the task as held
