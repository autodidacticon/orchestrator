# Integration Pipeline Specification

## Purpose
Repository layout, one worktree per launch, the serialized verifier job pipeline (rebase, check, squash with trailers), compare-and-swap publication, conflict handling, foreign-commit detection, and milestone tagging, with the rebase replaying only the commits after the merge base of the integration head and the sealed sha and the published outcome recording the files it changed, where a reopen never rewrites the integration branch and a revision of a reopened task lands as one further trailer commit on top of its prior one.

## Requirements

### Requirement: Repository layout
The orchestrator SHALL manage one repository per instance. Its primary clone SHALL keep the integration branch checked out and SHALL never be used for work. Each launch SHALL get its own worktree from the shared object store, in a directory named by the launch id, on the branch `task/<id>/l<launches>`. The worktree SHALL be removed after the launch ends and the branch SHALL be retained.

#### Scenario: Agent cannot check out the integration branch
- **WHEN** an agent runs `git checkout main` inside its worktree
- **THEN** git refuses because the branch is checked out in the primary clone

#### Scenario: Worktree removed, branch kept
- **WHEN** a launch ends for any reason
- **THEN** its worktree directory no longer exists and its branch still does

### Requirement: Base selection
A launch SHALL start from the integration head observed at claim time, recorded as `baseSha` in the lease and stated in the brief. Because every dependency is `done` before a task is ready, the base MUST already contain the dependencies' published work.

#### Scenario: Base contains dependencies
- **WHEN** T2 is launched after T1 was published
- **THEN** T2's `baseSha` is at or after T1's published commit

#### Scenario: Base follows origin
- **WHEN** a person pushes commit H to origin's integration branch while pushing is on
- **THEN** the next observed integration head is H

### Requirement: Verifier serialization and job states
The verifier SHALL process `submitted` tasks one at a time in submission order as durable jobs with states `queued`, `checking`, `verified`, `publishing`, `published`, `failed`, and `conflict`.

#### Scenario: Jobs are serialized
- **WHEN** two tasks are submitted within the same tick
- **THEN** the second job does not start until the first reaches a terminal state

### Requirement: Rebase and conflict handling
The verifier SHALL create a temporary worktree at the current integration head and rebase `sealedSha` onto it. On conflict the job SHALL end as `conflict`, `integrationRetries` SHALL increase, and while below the cap (default 3) the task SHALL return to `unstarted` with context naming the conflicting files, the tasks published since `baseSha`, and the previous branch; at the cap the task SHALL become `failed` with reason `integrationCapExceeded`.

#### Scenario: First conflict retries with context
- **WHEN** T2 and T3 both modify `shared.ts`, T3 is published first, and T2's rebase conflicts
- **THEN** T2 is `unstarted` with `integrationRetries` 1 and its next brief names `shared.ts`, T3, and branch `task/T2/l1`

#### Scenario: Cap exhausted
- **WHEN** a task conflicts for the fourth time with the cap at 3
- **THEN** the task is `failed` with reason `integrationCapExceeded`

### Requirement: Check and verified tree
The verifier SHALL run the effective check command, read when the job starts checking, with a timeout on the rebased tree and SHALL record the rebased head as `verifiedSha`. A non-zero exit or a timeout SHALL fail the task with the command output attached and SHALL increase `attempts`. The check command SHALL apply in every runner mode.

#### Scenario: Red check fails with output
- **WHEN** the check command exits non-zero
- **THEN** the task is `failed` with the captured output and the next brief includes it

#### Scenario: Timeout is a failure
- **WHEN** the check command exceeds its timeout
- **THEN** it is killed and the task is `failed` with reason `checkTimeout`

#### Scenario: Unresolved command holds the job
- **WHEN** T1 is submitted while `checkCommand` is unresolved
- **THEN** T1's job stays `queued`, T1 stays `submitted`, no attempt is spent, and `needsConfig` names `checkCommand`

#### Scenario: Held job runs once the command is set
- **WHEN** the operator sets `checkCommand` to `npm test` while T1's job is held
- **THEN** the next tick runs `npm test` on T1's rebased tree and, when it passes, publishes T1's sealed work

#### Scenario: Declared no-op needs no command
- **WHEN** T1 is submitted with `noChanges` and no commits ahead of `baseSha` while `checkCommand` is unresolved
- **THEN** T1's job runs at once, publishes no commit, and T1 is `done` without any command being run

### Requirement: Squash with trailers
The verifier SHALL squash the rebased range into one commit whose tree is byte-identical to the verified tree and whose message is the report summary followed by the trailers `Orchestrator-Task: <id>` and `Orchestrator-Launch: <launchId>`.

#### Scenario: One commit per task
- **WHEN** a task with three commits on its branch is verified
- **THEN** the integration branch gains exactly one commit, its tree equals `verifiedSha`'s tree, and both trailers are present

### Requirement: Compare-and-swap publication
Publication SHALL update the integration ref with a compare-and-swap that expects the head observed when the job started. If the expected head no longer matches, the job SHALL return to `queued`. `publishedSha` and the task's `done` transition SHALL be recorded in one transaction.

#### Scenario: Head moved during verification
- **WHEN** another publication lands while a job is checking
- **THEN** the compare-and-swap fails and the job is requeued from the rebase step

#### Scenario: Done and published together
- **WHEN** publication succeeds
- **THEN** the same transaction records `publishedSha` and sets the task `done`

#### Scenario: Origin moved before publication
- **WHEN** a person pushes commit H to origin after T1 is verified and squashed but before it is pushed
- **THEN** the push fails its lease, the job is requeued once, and T1 is then published as a child of H on origin and in the clone, with both commits kept

### Requirement: Foreign commit detection
A sweep SHALL flag any commit on the integration branch that lacks an `Orchestrator-Launch` trailer and SHALL report it in status. With `git.pushIntegration` on, commits that arrive on origin are expected: the sweep SHALL consider only commits on the clone's integration branch that `refs/remotes/origin/<branch>` lacks.

#### Scenario: Manual commit flagged
- **WHEN** a person commits directly to the integration branch
- **THEN** the next sweep reports that commit as foreign

#### Scenario: Human commit on origin is expected
- **WHEN** a person pushes a commit without trailers to origin while pushing is on
- **THEN** the sweep does not report it, and a trailer-less commit made only in the daemon's clone is reported

### Requirement: Milestone tagging
When a gated milestone becomes `submitted`, the orchestrator SHALL tag the pinned `integrationSha` as `milestone/<id>/v<reviewVersion>`. Tag creation SHALL be idempotent. With `git.pushIntegration` on, the tag SHALL also be pushed to origin without force. The push outcome SHALL be returned and never thrown, so neither the tick nor recovery fails on it.

#### Scenario: Tag at the pinned sha
- **WHEN** MVP is submitted for review version 2
- **THEN** the tag `milestone/MVP/v2` points at MVP's `integrationSha`

#### Scenario: Repeated tagging is harmless
- **WHEN** tagging is retried after a crash
- **THEN** the tag still points at the same sha and no error is raised

#### Scenario: Accepted milestone tag on origin
- **WHEN** MVP is accepted at review version 1 while pushing is on, including after a tag push that failed while origin was unreachable
- **THEN** origin's `milestone/MVP/v1` points at MVP's reviewed `integrationSha`

#### Scenario: Conflicting tag is never moved
- **WHEN** origin already holds `milestone/MVP/v1` at another sha
- **THEN** that tag is unchanged, one `milestone.tagConflict` event is recorded, and a restart neither fails nor records another

### Requirement: Rebase from the merge base
The verifier SHALL rebase onto the integration head only the commits after the merge base of the head and `sealedSha`, and SHALL record on its published outcome the files changed between the expected head and the rebased sha, so that a branch the agent rebased onto a newer head verifies without replaying published commits and the base-moved notice can list what moved.

#### Scenario: Rebased branch verifies
- **WHEN** an agent rebases its launch branch onto the integration head after a `baseMoved` notice, commits one more change, and submits
- **THEN** verification publishes exactly one trailer commit containing only the agent's changes

#### Scenario: Changed files recorded
- **WHEN** a task is published with a commit touching `src/a.ts` and `README.md`
- **THEN** the job records `changedFiles` `["README.md", "src/a.ts"]`

### Requirement: Reopen leaves the integration branch untouched
Reopen, uncancel, and cascade SHALL NOT update the integration ref, revert or remove any published commit, or delete any milestone tag. A reopened task's next launch SHALL start from the current integration head, which contains its prior published commit, and its next publication SHALL add one further squash commit carrying the same `Orchestrator-Task` trailer and the new launch's `Orchestrator-Launch` trailer. The one-commit-per-task expectation SHALL be read per published launch.

#### Scenario: Head unchanged by reopen
- **WHEN** T1 is published at head H and then reopened with cascade over T2 and MVP
- **THEN** the integration head is still H, every tag still exists, and no foreign commit is reported

#### Scenario: Revision adds a second trailer commit
- **WHEN** reopened T1 is published again
- **THEN** the integration branch carries two commits with trailer `Orchestrator-Task: T1`, each with a distinct `Orchestrator-Launch`, and the second has the first as an ancestor

### Requirement: Check environment
The check command SHALL run with the same isolation as a spawned agent and its own allowlist ("Check environment allowlist"), with the git identity variables added, `ORCH_HOME` replaced by a directory inside the run's data directory, and `ORCH_URL`, `ORCH_REPO`, `ORCH_DATA_DIR` and `ORCH_RUN_ID` removed on every store kind. Repository code run by the check SHALL NOT be able to discover or stop any daemon of the user's through the run directory layout.

#### Scenario: Check sees an isolated home
- **WHEN** the check command is `echo "$ORCH_HOME" > home.txt && test -z "$ORCH_URL"`
- **THEN** the check passes and the recorded path is inside the run's data directory

#### Scenario: Check sees no store URL
- **WHEN** the check command is `env > check.env` on a daemon that withholds, whose environment holds `DATABASE_URL` and another variable set to the store URL, `DATABASE_URL_FILE`, and every name in `LIBPQ_VARS` with `PGPASSWORD` set, and `verifier.env` names all of them
- **THEN** `check.env` has none of those variables, not the password and not the `PGPASSWORD` value, so check output stored in job rows cannot carry them

#### Scenario: Check on a SQLite run keeps the project's database variables
- **WHEN** the check command is `env > check.env` on a daemon with a SQLite store and no Postgres input, whose environment holds `DATABASE_URL`, `APP_DATABASE` set to the same value, `DATABASE_URL_FILE`, `PGHOST` and `PGPASSWORD`, and `verifier.env` names them
- **THEN** `check.env` holds each of them with its value, has no `ORCH_URL` or `ORCH_RUN_ID` line, and its `ORCH_HOME` is inside the run directory

#### Scenario: Unrelated secret not inherited
- **WHEN** the daemon's environment holds a variable no allowlist names and the check command prints its environment
- **THEN** the output has neither the name nor its value

### Requirement: Origin as source of truth
The configuration block `git` SHALL hold `originUrl` (optional), `pushIntegration` (default `false`) and `fetchIntervalMs` (default 30000).

With `pushIntegration` off, no git command the orchestrator runs SHALL name or contact a remote.

With it on, the following SHALL hold:
- The remote `origin` of the daemon's clone SHALL be the source of truth for the integration branch.

#### Scenario: Default contacts no remote
- **WHEN** a run with `git.pushIntegration` unset publishes a task and tags and accepts a gated milestone, in a clone whose `origin` transport records any contact
- **THEN** no contact is recorded

#### Scenario: Fresh clone matches
- **WHEN** three tasks are published with `git.pushIntegration` on against a bare origin
- **THEN** each task's trailer commit is on origin's integration branch, and a fresh clone of origin has the same first-parent history as the daemon's clone

#### Scenario: Earlier publications are pushed first
- **WHEN** pushing is turned on while the clone holds a published commit origin lacks
- **THEN** the next job pushes that commit before its own, and origin ends with both

#### Scenario: Diverged clone fails loudly
- **WHEN** the clone and origin each hold a commit the other lacks
- **THEN** the job fails naming both heads and the clone's branch is not moved

### Requirement: Durable publishing record
The verifier SHALL wait until its `publishing` record is durable before it moves the integration branch or pushes to origin. If the store goes fatal while waiting, neither effect SHALL happen and no outcome SHALL be recorded. Other progress records SHALL NOT wait. This narrows state-backend "Durability before effects": the wait on entry to `run` is not enough for the effects inside it.

#### Scenario: Sink stalls after the check started
- **WHEN** the sink stalls while a job's check runs, and the job records `publishing`
- **THEN** the integration branch and origin do not move until the sink accepts that record, and the job is then published

#### Scenario: Fatal while waiting
- **WHEN** the store goes fatal while the verifier waits for the `publishing` record
- **THEN** the integration branch and origin are unchanged, no outcome is recorded, and recovery at the next start decides the job from its last durable record

### Requirement: Remote commands are bounded
With `git.pushIntegration` on, every git command that talks to origin (fetch, push, `ls-remote`) SHALL run in its own process group. When it has not finished within `git.remoteTimeoutMs` (default 120000; 0 disables the bound), the whole group SHALL be killed. A killed command SHALL be reported as a failure that names the timeout, and SHALL count as an unreachable origin.

#### Scenario: A stalled push is killed
- **WHEN** origin accepts a push connection and never answers, and `git.remoteTimeoutMs` is 2000
- **THEN** after 2000 ms the push and the process origin started for it are killed, and the job is requeued with a reason that says the push timed out

#### Scenario: A stalled fetch fails
- **WHEN** a fetch does not answer within `git.remoteTimeoutMs`
- **THEN** it is killed and reported as a failed fetch, and origin's queue is free again

### Requirement: The tick never waits for origin
While a remote command is queued or running, the tick MUST NOT wait for it: base selection SHALL keep the last fetched head, and a milestone tag push SHALL be left for a later tick. A fetch or tag push the tick starts itself SHALL be awaited at most a short bound (1 s); it runs on, bounded by `git.remoteTimeoutMs`. Startup recovery SHALL await its fetch in full.

#### Scenario: The tick keeps running during a stalled push
- **WHEN** the verifier's push is stalled
- **THEN** a tick returns without waiting for it, and base selection reads the last fetched head

#### Scenario: The tick's own fetch stalls
- **WHEN** origin stops answering fetches and nothing else is talking to it
- **THEN** base selection returns within the short bound with the last fetched head, and the fetch is killed at `git.remoteTimeoutMs`

### Requirement: Push failures are classified
A failed push of the integration branch SHALL be classified from git's output (`LC_ALL=C`). A lost lease is a `stale info` rejection. A refusal is origin declining the push: a rejected ref, a hook, failed authentication, or missing permission. Anything else, a timeout included, is an unreachable origin. Every failed push SHALL undo the clone's local swap. A lost lease SHALL requeue the job at once, with no backoff and no refusal counted.

#### Scenario: A lost lease is not a refusal
- **WHEN** origin moved between the job's fetch and its push
- **THEN** the job is requeued at once, with no backoff and no refusal counted

#### Scenario: A hook rejection is a refusal
- **WHEN** origin's pre-receive hook declines the push
- **THEN** the push is classified as a refusal, and the clone's branch is back at the job's expected head

### Requirement: Push retry backoff
A refused push, an unreachable origin, and a failed fetch at the start of a job SHALL requeue the job after a backoff. The backoff is `git.pushRetryBackoffMs` (default 30000), doubled for each earlier retry of the job, and at most 32 times the base. The job MUST NOT be started again before its backoff ends. The counts and the next retry time SHALL be kept per verifier job in the store's key-value table.

#### Scenario: An outage never blocks
- **WHEN** origin cannot be reached for many retries
- **THEN** each retry waits a longer backoff, up to 32 times the base, and the task stays `submitted`

### Requirement: Push refusal limit
Refusals SHALL be counted per verifier job. When a job's refusals reach `git.pushRefusalLimit` (default 5), the job SHALL fail with kind `pushRefused`. Its task SHALL then go from `submitted` to `blocked` with blocked kind `pushRefused` and the refusal's text as the message, and no attempt is spent. An unreachable origin MUST NOT count toward the limit.

#### Scenario: A protected branch blocks the task
- **WHEN** origin's pre-receive hook rejects every push with "Protected branch update failed", and `git.pushRefusalLimit` is 3
- **THEN** the job is requeued twice, each time after a longer backoff, and the third refusal blocks the task with kind `pushRefused` and a message holding origin's text, with `attempts` unchanged

### Requirement: Catch-up push publishes publications only
When the clone's integration branch is ahead of origin's at the start of a job, the verifier SHALL push it only if every commit origin lacks (first-parent, after the baseline) carries an `Orchestrator-Launch` trailer. A commit without one MUST NOT be pushed. It stays reported as foreign, and the job counts a refusal whose message names the commits.

#### Scenario: A commit made by hand in the clone is not pushed
- **WHEN** a trailer-less commit is made in the daemon's clone after the baseline, and a job starts
- **THEN** origin does not receive it, the commit is listed in `foreignCommits`, and the task is blocked as `pushRefused` once the refusal limit is reached

#### Scenario: Publications from before pushing was on are pushed
- **WHEN** the clone holds commits from before the baseline that origin lacks
- **THEN** the catch-up push sends them and the job verifies on top of them

### Requirement: Catch-up of the job's own squash
If the job's own launch trailer is on the clone's tip when the clone is ahead of origin, the catch-up push SHALL publish that commit as the job's publication. The job's sealed branch MUST NOT be rebased onto its own squash.

#### Scenario: The job's own squash at the tip
- **WHEN** the clone's tip is the job's own squash and origin is at the squash's parent
- **THEN** the catch-up push publishes the squash and the job is `published` at it, without a rebase

### Requirement: Milestone tag conflicts never throw
Tagging a milestone MUST NOT throw. When the clone already holds `milestone/<id>/v<n>` at another sha, for example a tag that `git clone` brought from origin, the tag SHALL NOT be moved or pushed, and the outcome SHALL be a conflict found in the clone. A conflict on origin SHALL be reported the same way, as found on origin. This applies with `git.pushIntegration` on or off.

#### Scenario: A tag in the clone at another sha
- **WHEN** a gated milestone is submitted and the clone holds its tag at another sha
- **THEN** the tick completes, and the tag still points at its old sha in the clone and on origin

### Requirement: Tag conflicts are recorded once
The tick, the milestone tag push and recovery SHALL record a tag outcome through one path. A conflict SHALL append one `milestone.tagConflict` event (with `sha`, `remoteSha` and `where`) and set `tagPushed:<id>:<n>` to `conflict:<sha>`. A recorded conflict MUST NOT be recorded again or retried.

#### Scenario: Recovery meets the conflict
- **WHEN** the daemon is killed after tagging a submitted milestone and before recording it, and the clone holds the tag at another sha
- **THEN** recovery completes and records one conflict with `where: clone`, and later ticks and restarts record no second conflict

### Requirement: Worktree commands are serialized per clone
Every `git worktree` command the daemon runs in a clone (adding a launch worktree, re-attaching a launch branch, removing, pruning, listing, and the verifier's temporary worktrees) SHALL wait for every such command already started in the same clone, so that no two overlap. The clone SHALL be identified by its real path, so that two spellings of one clone share the lock. A failed command SHALL release the lock to the next.

#### Scenario: Removal and add in one clone do not overlap
- **WHEN** the removal of a published launch's worktree and the next launch's `git worktree add` are started at the same time in one clone
- **THEN** one runs after the other, the add succeeds, and the removed worktree is neither on disk nor listed by `git worktree list`

#### Scenario: Two spellings of one clone share the lock
- **WHEN** worktree commands name the clone once through a symbolic link and once through its real path
- **THEN** they still run one at a time

### Requirement: Worktree removal on publish
When the tick applies a terminal verifier job, it SHALL await the removal of the job's launch worktree before later phases, and for a task now `done`, of its other ended launches' worktrees. A removal SHALL never throw and SHALL count as done only when the path is neither on disk nor registered with the clone. A worktree left behind SHALL be retried on every later tick until it is gone, with one attempt per tick while the launch is live.

#### Scenario: Worktree gone at the end of the publishing tick
- **WHEN** a task's verifier job is published while its launch is still live
- **THEN** at the end of the tick that marks the task `done`, the launch has no worktree

#### Scenario: Left-behind worktree retried
- **WHEN** the removal after a publication leaves the worktree behind
- **THEN** the next tick removes it

#### Scenario: Other ended launches of the task cleared
- **WHEN** a task is published while an earlier ended launch of the same task still has its worktree
- **THEN** that worktree is removed too

#### Scenario: Stale registration cleared
- **WHEN** a launch worktree's directory is already gone but the clone still lists it
- **THEN** the removal prunes the registration and reports the worktree gone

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

### Requirement: A slow tag push is confirmed when it completes
A milestone tag push the tick starts and stops waiting for SHALL be kept with its outcome. A later tag call for the same tag and sha SHALL use that push rather than start another. While the push runs, the call SHALL wait on it within the tick's bound. Once it has landed, the call SHALL answer pushed without pushing again, and the tag SHALL be recorded as `tagPushed:<id>:<version>`. Once it has failed, the call SHALL push again.

#### Scenario: Every tag push outlives the tick's wait
- **WHEN** origin takes longer than the tick's wait to accept every tag push
- **THEN** the tag is recorded as pushed after its first push completes, and origin receives that one push only

### Requirement: A failed local tag is retried
With `git.pushIntegration` off, a tag created in the clone for a gated milestone SHALL be recorded as `tagLocal:<id>:<version>`. On every tick, a gated milestone in `submitted` or `done` with no such record and no recorded conflict SHALL have its tag created in the clone again, idempotently. A conflict SHALL still be recorded once and not retried.

#### Scenario: The tag could not be created when the milestone was submitted
- **WHEN** a gated milestone is submitted with pushing off while `git tag` fails in the clone, and the failure later clears
- **THEN** a later tick creates `milestone/<id>/v<version>` at the milestone's `integrationSha` and records it as `tagLocal:<id>:<version>`

### Requirement: Push retry state ends with its job
The push retry state the store keeps for a verifier job (`pushRetry:<jobId>`) SHALL be removed when the job's result is applied, in the same transaction. Whatever the outcome (published, conflict, failed or `pushRefused`), no later read SHALL find retry state for that job. Because the store offers no kv delete, the entry SHALL be emptied, and an empty entry SHALL read as no state.

#### Scenario: A job published after outages
- **WHEN** a job is requeued for an unreachable origin and later publishes
- **THEN** once the job is applied, reading its push retry state finds none

### Requirement: Prepare command before the check
With the top-level file key `prepareCommand` set, the verifier SHALL run it in each job's temporary worktree after the rebase and the declared no-op test and immediately before the check command, with `prepareTimeoutMs` (default 600000) and the check command's environment ("Check environment"). The value SHALL be read once when the verifier is built; it is a file key with no override. With `prepareCommand` unset the verifier SHALL behave as it does without this requirement.

#### Scenario: Install before the check
- **WHEN** `prepareCommand` installs into `node_modules/` in the temporary worktree and the check command needs that install
- **THEN** the check passes, the submission is published and the task is `done`, and the published tree has no file under `node_modules/` even though the repository does not ignore it

#### Scenario: Non-zero exit
- **WHEN** the prepare command exits 3
- **THEN** the check command does not run, the job is `failed` with kind `checkFailed`, an attempt is spent, the first line of the job's output is `prepare command exited 3` followed by the command's output, and the task's next brief carries that output

#### Scenario: Timeout
- **WHEN** the prepare command runs longer than `prepareTimeoutMs`
- **THEN** it is killed, the check command does not run, the job is `failed` with kind `checkTimeout`, an attempt is spent, and the first line of the job's output is `prepare command exceeded <prepareTimeoutMs>ms`

#### Scenario: Output pipe held after exit
- **WHEN** the prepare command exits 0 but a process it started in another process group still holds its output pipe
- **THEN** the command is killed at `prepareTimeoutMs`, the job is recorded as `failed` with kind `checkTimeout` 2000 ms later while that process may still be alive, and the first line of the job's output is `prepare command exceeded <prepareTimeoutMs>ms`

#### Scenario: Declared no-op
- **WHEN** a declared no-op is verified with `prepareCommand` set
- **THEN** neither the prepare command nor the check command runs and the job is published at the integration head

#### Scenario: No check command
- **WHEN** a job reaches the check step with no check command
- **THEN** it fails as it does without `prepareCommand`, and the prepare command does not run

#### Scenario: Unset key
- **WHEN** `prepareCommand` is unset
- **THEN** the verifier runs only the check command and every outcome is as without this requirement

### Requirement: Failed check across a gap
A verifier run that ends `failed` with kind `checkFailed` or `checkTimeout`, or that throws, and whose run overlapped a gap in the daemon's clock SHALL be put back to `queued` instead of `failed`, once per job. No attempt SHALL be spent and the task SHALL stay `submitted`. "Check and verified tree" is unchanged.

#### Scenario: A check times out across a gap

- **WHEN** the machine sleeps longer than `health.gapAfterMs` while a check runs and the run ends `failed` with kind `checkTimeout`
- **THEN** the job is `queued` with `gapRequeues` 1 and no `rebasedSha`
- **AND** one `verify.requeued` event carries the job id and `gap: { failureKind: checkTimeout, gapMs }` with a positive `gapMs`
- **AND** the task is `submitted` with no attempt spent, and the job runs again after the hold

#### Scenario: The re-run fails across a second gap

- **WHEN** the job re-queued after a gap runs again and fails across a second gap
- **THEN** the task fails by `verificationFailed` and spends an attempt
- **AND** no second `verify.requeued` event with `gap` is appended

#### Scenario: A failure without a gap

- **WHEN** a check run during which the daemon's clock had no gap ends `failed`, including a run that began after a gap had ended
- **THEN** the task fails by `verificationFailed` and spends an attempt, and no `verify.requeued` event is appended

### Requirement: Clone follows origin
With `git.pushIntegration` on, the clone SHALL have a remote `origin` whose integration branch is the source of truth (see "Origin as source of truth"); the clone's integration branch SHALL follow it and SHALL never hold a commit origin lacks except between a local compare-and-swap and its push.

#### Scenario: Clone and origin agree after a publication
- **WHEN** a task is published with `git.pushIntegration` on
- **THEN** the clone's integration branch and origin's integration branch both point at the task's trailer commit

### Requirement: Integration head read from origin
With `git.pushIntegration` on, the integration head SHALL be read from `refs/remotes/origin/<branch>`, fetched at most once per `git.fetchIntervalMs`, with a failed fetch keeping the last observed head; while the clone's branch is strictly ahead of origin's, the clone's head SHALL be used instead.

#### Scenario: Failed fetch keeps the last head
- **WHEN** pushing is on and the fetch made for base selection fails
- **THEN** the integration head is the commit last fetched into `refs/remotes/origin/<branch>`

#### Scenario: Clone ahead of origin
- **WHEN** pushing is on and the clone's integration branch holds a publication that origin has not received
- **THEN** the integration head is the clone's head

### Requirement: Unresolved check command holds the job
While `checkCommand` is unresolved, a `queued` job whose sealed sha differs from its base sha SHALL NOT start checking: it SHALL stay `queued` with its sealed sha, the task SHALL stay `submitted`, `status` and the digest SHALL name `checkCommand` under `needsConfig`, and the job SHALL start on the first tick after a check command is set.

#### Scenario: Held across ticks, published after the command is set
- **WHEN** a task with commits ahead of its base is submitted while `checkCommand` is unresolved, several ticks pass, and the operator then sets `checkCommand` to `true`
- **THEN** the job stays `queued` with its sealed sha through those ticks, `status` and the digest name `checkCommand` under `needsConfig`, and after the command is set the job is published and the task is `done` with no attempt spent

### Requirement: Declared no-op is not held
A `queued` job whose sealed sha equals its base sha, a declared no-op, SHALL NOT be held: the verifier never reaches the check step for it, so it SHALL verify and publish at once.

#### Scenario: No-op published while the command is unresolved
- **WHEN** a task declared `noChanges` with no commits ahead of its base is submitted while `checkCommand` is unresolved
- **THEN** its job is `published` and the task is `done`, while `needsConfig` still names `checkCommand`

### Requirement: Check command kept for a running check
A job already `checking` when the command changes SHALL finish with the command it started with.

#### Scenario: Command changed during a check
- **WHEN** the check command is changed from A to B while one job is `checking` with A and another job has not reached the check step
- **THEN** the first job finishes with A and the second job is checked with B

### Requirement: Publication pushed with a lease
With `git.pushIntegration` on, the expected head SHALL be origin's head after the job's fetch, and after the local compare-and-swap the verifier SHALL push the squash commit with `--force-with-lease=refs/heads/<branch>:<expectedHead>`; a push that is rejected or fails SHALL undo the local compare-and-swap and return the job to `queued`, so the next run rebases onto origin's new head.

#### Scenario: Failed push undoes the local swap
- **WHEN** the push of a squash commit fails after the local compare-and-swap because its lease failed or origin could not be reached
- **THEN** the clone's integration branch is moved back to the expected head and the job returns to `queued`

### Requirement: Milestone tag records
The local tag SHALL be recorded as `tagged:<id>:<version>` once it exists, and the push separately as `tagPushed:<id>:<version>`.

#### Scenario: Both records after a pushed tag
- **WHEN** a gated milestone's tag is created in the clone and pushed to origin with `git.pushIntegration` on
- **THEN** the store holds `tagged:<id>:<version>` and `tagPushed:<id>:<version>`, each set to the pinned sha

### Requirement: Milestone tag push retried
A push that fails SHALL be retried on every tick for a gated milestone in `submitted` or `done` until it lands.

#### Scenario: Tag lands once origin answers
- **WHEN** the tag push of a submitted gated milestone fails because origin cannot be reached, and origin answers again later
- **THEN** later ticks push the tag again, and once a push lands the tag is on origin and `tagPushed:<id>:<version>` is recorded

### Requirement: Milestone tag held at another sha
A tag that origin holds at another sha SHALL never be moved: it SHALL be reported once as a `milestone.tagConflict` event and not retried.

#### Scenario: Conflict is not retried
- **WHEN** a tag push finds origin holding the milestone tag at another sha
- **THEN** later ticks do not push that tag again and no further `milestone.tagConflict` event is recorded

### Requirement: Check environment while withholding
While the daemon withholds (specs/state-backend "Withholding follows the store": always on a Postgres store), `DATABASE_URL`, `DATABASE_URL_FILE`, every libpq connection variable named in `LIBPQ_VARS` and every variable whose value is the resolved store URL SHALL be removed too.

#### Scenario: Withheld variables absent from the check
- **WHEN** a check command that prints its environment runs on a daemon with a Postgres store whose environment holds `DATABASE_URL`, `DATABASE_URL_FILE` and a libpq variable
- **THEN** the printed environment holds none of those variables and no value equal to the store URL

### Requirement: Check environment without withholding
While the daemon does not withhold (a SQLite store with no Postgres input), `DATABASE_URL`, `DATABASE_URL_FILE`, every libpq connection variable named in `LIBPQ_VARS` and every variable whose value is the resolved store URL SHALL reach the check unchanged when `verifier.env` names them, so a project's check can keep its own database variables, and SHALL NOT reach it otherwise.

#### Scenario: SQLite store written in the file
- **WHEN** the daemon's file sets `store.kind: sqlite` and `verifier.env: [DATABASE_URL]`, its environment holds `DATABASE_URL` and `ORCH_RUN_ID`, and the check command prints its environment
- **THEN** the printed environment holds `DATABASE_URL` with its value and has no `ORCH_RUN_ID` line

### Requirement: Check cannot reach the state database
While the daemon withholds, repository code run by the check SHALL NOT be able to reach the orchestrator's state database through its environment. The check runs as the daemon's user, so it can still read what specs/state-backend "Store credentials a child can still reach" lists; this requirement does not cover that.

#### Scenario: No variable carries the store URL
- **WHEN** the daemon withholds and a variable of the daemon's environment, of any name, holds the store URL
- **THEN** that variable is not in the check command's environment

### Requirement: Origin remote configured before use
With `git.pushIntegration` on, when `originUrl` is set, the remote `origin` SHALL be added or re-pointed to it before first use. When `originUrl` is unset and the clone has no `origin`, every operation that needs origin SHALL fail naming the missing setting.

#### Scenario: Remote re-pointed to the setting
- **WHEN** pushing is on and `git.originUrl` names a URL other than the clone's `origin`
- **THEN** the clone's `origin` is re-pointed to that URL before the first fetch or push

#### Scenario: No remote and no setting
- **WHEN** pushing is on, `git.originUrl` is unset and the clone has no `origin`
- **THEN** the job that needs origin fails with a message naming `git.originUrl`

### Requirement: Remote commands run one at a time
With `git.pushIntegration` on, all fetches and pushes of one daemon SHALL run one at a time. A fetch SHALL update `refs/remotes/origin/<branch>` only, without tags.

#### Scenario: Fetch waits for a running push
- **WHEN** the verifier's fetch is requested while a push of the same daemon is running
- **THEN** the fetch starts only after the push has ended, and it updates `refs/remotes/origin/<branch>` and no tag

### Requirement: Fetch before the expected head
With `git.pushIntegration` on, before a verifier job observes its expected head, the verifier SHALL fetch. A fetch that fails SHALL requeue the job without spending an attempt, and the `verify.requeued` event and the daemon log SHALL carry the reason.

#### Scenario: Unreachable origin at the fetch
- **WHEN** origin cannot be reached by the verifier's fetch
- **THEN** the job returns to `queued`, no attempt is spent, and the reason of the `verify.requeued` event names the failed fetch

### Requirement: Launch already on origin
With `git.pushIntegration` on, when the job's `Orchestrator-Launch` trailer is already on origin, the job SHALL be published at that commit without a further push. While a push of a squash is in flight, base selection SHALL NOT use that squash.

#### Scenario: Landed push found by its trailer
- **WHEN** a push of a job's squash landed on origin but its answer was lost, and the job runs again
- **THEN** the job is published at the commit on origin that carries its `Orchestrator-Launch` trailer and nothing is pushed again

#### Scenario: Squash in flight is not a base
- **WHEN** base selection runs while the clone's integration head is a squash whose push has not returned
- **THEN** the base is origin's head as last fetched

### Requirement: Clone brought to origin
With `git.pushIntegration` on, when the job's `Orchestrator-Launch` trailer is not on origin, the verifier SHALL bring the clone's integration branch to origin's:
- when the clone is behind, by a fast-forward that also updates the primary worktree;
- when the clone is ahead or origin has no such branch, by pushing the clone's head with a lease;
- when the two have diverged, the job SHALL fail with a message naming both shas and the clone SHALL NOT be reset.

#### Scenario: Clone behind origin
- **WHEN** origin's integration branch holds a commit the clone lacks and the clone holds none that origin lacks
- **THEN** the clone's integration branch is fast-forwarded to origin's head and the job is rebased onto that head

### Requirement: Tracking ref after a push
With `git.pushIntegration` on, after a successful push, `refs/remotes/origin/<branch>` SHALL point at the pushed commit.

#### Scenario: Pushed squash seen without a fetch
- **WHEN** the push of a squash commit succeeds
- **THEN** `refs/remotes/origin/<branch>` points at that squash before any further fetch

### Requirement: Prepare command failures
A prepare command that exits non-zero, or whose exit code is null, SHALL fail the job with kind `checkFailed` and message `prepare command exited <code>`. A prepare command that exceeds `prepareTimeoutMs` SHALL be killed and SHALL fail the job with kind `checkTimeout` and message `prepare command exceeded <ms>ms`.

#### Scenario: Exit code null
- **WHEN** the shell that runs the prepare command is killed by a signal before `prepareTimeoutMs`, so the command's exit code is null
- **THEN** the job is `failed` with kind `checkFailed` and message `prepare command exited null`

### Requirement: Prepare failure output
On either failure of the prepare command, by its exit code or by `prepareTimeoutMs`, the check command SHALL NOT run, an attempt SHALL be spent as for a failing check ("Check and verified tree"), and the job's output SHALL be the message, a newline, and the command's output tail, so the first line of the output names the prepare command.

#### Scenario: Output after the message
- **WHEN** the prepare command prints `oops` and exits 1
- **THEN** the check command does not run, an attempt is spent, and the job's output is `prepare command exited 1`, a newline, and output that ends with `oops`

### Requirement: Prepare command bounded by attempts
The verifier's prepare command SHALL have no failure count, backoff or block of its own; `maxAttempts` bounds it.

#### Scenario: Every failure spends an attempt
- **WHEN** the verifier's prepare command fails on every run of a task's jobs
- **THEN** each failure fails the job like a failing check and spends one attempt, with no retry wait and no `prepareFailed` block, until `maxAttempts` is spent

### Requirement: Prepare command output not published
The published tree SHALL be the one read before the prepare command runs ("Check and verified tree"), so nothing the command writes is published, and the verifier SHALL NOT test whether the command left the worktree clean.

#### Scenario: Files written by the command
- **WHEN** the prepare command writes files the repository does not ignore and the check passes
- **THEN** the job is published, none of those files is in the published tree, and the job does not fail for a dirty worktree

### Requirement: Prepare command that does not close
A prepare command that has not closed 2000 ms after the kill at `prepareTimeoutMs`, or that exited while another process still holds its output pipe, SHALL be recorded then as a timeout.

#### Scenario: Recorded 2000 ms after the kill
- **WHEN** the prepare command is killed at `prepareTimeoutMs` and its output has not closed 2000 ms later
- **THEN** the job is recorded then as `failed` with kind `checkTimeout`, without waiting longer for the command

### Requirement: Gap overlap read from the daemon clock
A verifier run overlapped a gap when the daemon's awake time between the run's start and the outcome's arrival is less than the wall time between them; both instants SHALL be read after a note of the clock, from the daemon's own gap list (specs/health-monitoring "Gap in the daemon's clock"), and the verifier SHALL keep no clock of its own.

#### Scenario: A gap that ended before the run
- **WHEN** a gap in the daemon's clock ended before a check run began and the run then fails
- **THEN** the run did not overlap a gap, the task fails by `verificationFailed`, and no `verify.requeued` event is appended

### Requirement: Gap requeue record
In one store transaction the daemon SHALL append `verify.requeued` with `jobId`, a `reason` naming the gap and the failure kind, and `gap: { failureKind, gapMs }`, where `gapMs` is the wall time less the awake time, and SHALL reset the job's `expectedHead`, `rebasedSha`, `verifiedSha` and `squashSha` as a `requeue` outcome does and set its `gapRequeues` to 1. Push retry state SHALL NOT change.

#### Scenario: Requeue after a check failure across a sleep
- **WHEN** a check run ends `failed` with kind `checkFailed` across a sleep of the machine
- **THEN** one `verify.requeued` event carries the job id, a reason naming the gap and `checkFailed`, and `gap.gapMs` equal to the length of the sleep, and the job is `queued` with `gapRequeues` 1 and no `expectedHead` or `rebasedSha`

### Requirement: Gap requeue count
The `gapRequeues` count SHALL be kept on the job row and SHALL NOT be cleared when the job is re-queued for another reason. A failure of a job whose `gapRequeues` is 1 SHALL be written `failed` as before, gap or no gap.

#### Scenario: Second gap failure is charged
- **WHEN** a job whose `gapRequeues` is 1 fails its check again across a second gap
- **THEN** the job is `failed` with `gapRequeues` still 1 and the task spends an attempt

### Requirement: Re-run after a gap requeue
The re-run of a job re-queued across a gap SHALL start like any queued job, after the hold that follows the gap (specs/health-monitoring "Hold after a gap").

#### Scenario: Re-run waits for the hold
- **WHEN** a job is re-queued across a gap and `health.gapHoldMs` has not yet passed since the gap
- **THEN** the job stays `queued` and no verifier run starts until the hold has passed, after which it runs and can publish

### Requirement: Outcomes outside the gap rule
A `conflict`, `published` or `requeue` outcome, another failure kind, a dropped job and a fatal store SHALL be handled as before, and `checkTimeoutMs` SHALL still count wall time. With `health.gapAfterMs` at 0 there are no gaps and the rule of "Failed check across a gap" re-queues nothing.

#### Scenario: Other failure kind across a gap
- **WHEN** a verifier run fails with kind `integrationCapExceeded` across a gap
- **THEN** the task fails and spends an attempt, and no `verify.requeued` event with `gap` is appended

#### Scenario: Gaps turned off
- **WHEN** `health.gapAfterMs` is 0 and a check fails after a jump of the clock
- **THEN** the task fails and spends an attempt

### Requirement: Check environment allowlist
The check and prepare commands SHALL take from the daemon's environment only the variables the built-in verifier list (`DEFAULT_ENV_ALLOW.verifier`: the base list of the agent allowlist and the git identity variables) or the file key `verifier.env` names. `verifier.env` is read at start, defaults to empty, and takes names or `*` patterns.

#### Scenario: A configured name reaches the check
- **WHEN** `verifier.env` is `[ORCH_TEST_CHECK_ONLY]`, the daemon's environment holds it, and the check prints its environment
- **THEN** the output holds `ORCH_TEST_CHECK_ONLY` with its value and `PATH`

### Requirement: Check environment: no credentials
The check and prepare commands SHALL NOT receive a model API credential, an operator credential or a git transport credential: no name matching `CHECK_DENIED_ENV` (among them `ANTHROPIC_*`, `OPENAI_*`, `CODEX_*`, `*_API_KEY`, `*_TOKEN`, `*_SECRET`, `*_PASSWORD`, `AWS_*`, `GIT_SSH_COMMAND`, `SSH_AUTH_SOCK`), even when `verifier.env` names it or a pattern in it matches it.

#### Scenario: Model key named in verifier.env
- **WHEN** the daemon's environment holds `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GH_TOKEN` and `GIT_SSH_COMMAND`, `verifier.env` names each of them, and the check prints its environment
- **THEN** none of them is in the output, while a name `verifier.env` also names that matches no denied pattern is

#### Scenario: Name allowed to agents only
- **WHEN** `runner.env` names `ORCH_TEST_RUNNER_ONLY` and `verifier.env` does not
- **THEN** the check's environment has no `ORCH_TEST_RUNNER_ONLY`

### Requirement: Check environment: verifier pods
A verifier pod's check and prepare commands SHALL take their environment from the verifier loop's own environment by the same rule, with `ORCH_VERIFIER_ENV` in place of `verifier.env` (specs/verifier-pool "Verifier environment allowlists").

#### Scenario: Verifier pod check
- **WHEN** a verifier pod holds `ORCH_VERIFIER_ENV=NPM_CONFIG_REGISTRY`, `NPM_CONFIG_REGISTRY` and an unrelated secret in its environment, and the check prints its environment
- **THEN** the output holds `NPM_CONFIG_REGISTRY` and not the secret

### Requirement: Git environment allowlist
Every git subprocess the orchestrator runs (the daemon's git wrapper, its plain and bounded paths, and the worker loop's clone commands), with the hooks it runs, SHALL take from its parent's environment only the variables the built-in git list (`DEFAULT_ENV_ALLOW.git`) or the file key `git.env` names, then the fixed git settings.

#### Scenario: Hook sees the git list only
- **WHEN** the daemon's environment holds an unrelated secret, `ANTHROPIC_API_KEY` and a name `git.env` lists, and a git alias or hook prints its environment
- **THEN** the printout holds the listed name, `PATH`, `HOME` and `GIT_TERMINAL_PROMPT=0`, and neither the secret nor `ANTHROPIC_API_KEY`

### Requirement: Git environment allowlist: built-in list
The built-in git list SHALL hold the base list of the agent allowlist, the git identity variables, `GIT_CONFIG_GLOBAL`, and the transport pointers `GIT_SSH_COMMAND`, `GIT_SSH`, `GIT_SSH_VARIANT` and `SSH_AUTH_SOCK`, and no model credential.

#### Scenario: Git transport pointer reaches git only
- **WHEN** the daemon's environment holds `GIT_SSH_COMMAND` and `git.env` is empty
- **THEN** a git subprocess has it, and a spawned agent and the check command do not

### Requirement: Git SSH key file
With the file key `git.sshKeyFile` set to a mounted private key, every git subprocess SHALL run with `GIT_SSH_COMMAND` set to `ssh -i '<file>' -o IdentitiesOnly=yes`, followed by `-o UserKnownHostsFile='<file>' -o StrictHostKeyChecking=yes` when `git.knownHostsFile` is set too. The key's contents SHALL NOT be put in any environment. Both keys are read at start.

#### Scenario: Fetch from an SSH origin
- **WHEN** `git.sshKeyFile` names a key file and the daemon fetches from `git@host:org/repo.git` with an `ssh` on `PATH` that records its arguments
- **THEN** the recorded arguments hold `-i <file> -o IdentitiesOnly=yes` and the host, and no git subprocess environment holds the key's contents

#### Scenario: Mounted key wins
- **WHEN** `git.sshKeyFile` is set and the daemon's environment also holds a `GIT_SSH_COMMAND`
- **THEN** a git subprocess's `GIT_SSH_COMMAND` is the one built from `git.sshKeyFile`

### Requirement: Publication is a direct push
With `git.pushIntegration` on, a publication SHALL reach origin only as a direct push of the integration branch by the daemon's own identity, with `--force-with-lease` on the expected head. It is a fast-forward of one unsigned commit whose parent is the expected head, and no pull request is opened. A rule on origin that only refuses non-fast-forward or non-linear updates SHALL therefore not refuse it.

#### Scenario: Force pushes blocked
- **WHEN** origin blocks force pushes and requires linear history on the integration branch, and nothing else
- **THEN** the publication's push is accepted

### Requirement: Publication refused by branch protection
A push refused because the branch requires a pull request, status checks or signed commits, or because it restricts who may update it, SHALL be handled as any refused push. The job is requeued after its backoff. The task is blocked with kind `pushRefused` once `git.pushRefusalLimit` refusals have been counted.

#### Scenario: Required pull requests on the integration branch
- **WHEN** origin refuses every push to the integration branch because it requires a pull request, and the daemon's identity is not on the bypass list
- **THEN** nothing is published, and after `git.pushRefusalLimit` refusals the task is `blocked` with kind `pushRefused` and origin's refusal text as its message

### Requirement: Task-specific verification commands
The repository configuration MAY declare taskCheckCommands mapping task IDs to nonempty shell commands. The worker brief and verifier SHALL select the command for the task ID when present and otherwise use the effective repository checkCommand. The verifier SHALL resolve the command when checking starts, including when it offers a job to a remote verifier. A job with a task command SHALL be eligible to verify even if the repository default is unresolved.

#### Scenario: Independently verifiable task
- **WHEN** A has a task command and a sibling is still incomplete
- **THEN** A's submission runs the configured A command on the rebased tree and may publish if it passes
