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

#### Scenario: Replay after the launch ended
- **WHEN** the worker repeats an accepted prerequisite report with the same seq and its own token after its launch ended
- **THEN** the stored acknowledgement is returned unchanged, a wrong token is refused, and the launch is not reopened

#### Scenario: Second block keeps the first checkpoint
- **WHEN** a task blocked on a prerequisite is relaunched and blocks again without new commits
- **THEN** the carried checkpoint still names the first diff, and the block names its proposal

#### Scenario: Every worker surface names the call
- **WHEN** a worker is briefed through the native Codex brief, the Claude workflow, the runner instructions, the MCP help or the OpenCode relay
- **THEN** each names `prerequisite`, and the permission lists allow it

## MODIFIED Requirements

### Requirement: Agent operations
The API SHALL expose exactly six operations on loopback: `heartbeat` with optional progress, `report` with kind `submit` or `fail`, `block` with a structured question, `prerequisite` naming a found prerequisite, `inbox` returning pending notices, and `log` with free text. `inbox` SHALL be pull-based; the orchestrator SHALL never push to an agent.

#### Scenario: Heartbeat renews the lease
- **WHEN** an agent posts `heartbeat`
- **THEN** its lease `expiresAt` is extended by the TTL

#### Scenario: Inbox is pull
- **WHEN** the orchestrator has a notice for a launch
- **THEN** the notice is returned on the agent's next `inbox` call and is not delivered any other way

### Requirement: MCP façade
A stdio MCP server launched per agent SHALL expose the six operations as tools, forward them to the HTTP API with the token from its environment, and retry through daemon restarts for the retry window before surfacing an error.

The `report` tool's description SHALL state that a submit requires a committed, clean worktree only when `ORCH_COMMIT_POLICY` is unset or `agent`.

#### Scenario: Daemon restart during a call
- **WHEN** the daemon is restarting while an agent calls the `report` tool
- **THEN** the façade retries until the daemon is back and the call succeeds within the retry window

#### Scenario: Report tool under daemon commits
- **WHEN** the façade starts with `ORCH_COMMIT_POLICY=daemon`
- **THEN** the `report` tool's description does not require a committed, clean worktree

#### Scenario: Env file
- **WHEN** the façade starts with `--orch-env-file` naming a file that holds the launch's variables, and none of them is in its environment
- **THEN** a `heartbeat` call is forwarded with the token from the file

#### Scenario: Env file missing
- **WHEN** the façade starts with `--orch-env-file` naming a file that does not exist
- **THEN** it exits 1 and stderr names the file

#### Scenario: Remote submit pushed and sealed by the façade
- **WHEN** the façade runs with `ORCH_ACCESS=remote`, `ORCH_WORKTREE` naming a clean clone whose one commit is not pushed and `ORCH_BRANCH` naming the launch branch, and the agent calls `report` with kind `submit` and no `sealedSha`
- **THEN** origin's launch branch is the clone's `HEAD`, the daemon records an `agent.report` event whose `sealedSha` is that sha, and the call is answered 200 with `accepted: true`

#### Scenario: Dirty clone refused without a round trip
- **WHEN** in remote mode the clone has a changed tracked file or an untracked file outside `.orchestrator/`, and the agent calls `report` with kind `submit`
- **THEN** the call is answered 409 `dirtyWorktree` naming the file, nothing is pushed, and the launch's `lastSignal` is still `claimed`; files under `.orchestrator/` alone leave the clone clean

#### Scenario: Failed push refused without a round trip
- **WHEN** in remote mode origin cannot be reached while the agent calls `report` with kind `submit`
- **THEN** the call is answered 503 `pushFailed` and the launch's `lastSignal` is still `claimed`; once origin is back, the same call with the same `seq` is accepted

#### Scenario: Remote mode without its variables
- **WHEN** the façade starts with `ORCH_ACCESS=remote` and no `ORCH_BRANCH`, or no `ORCH_WORKTREE`
- **THEN** it exits 1 and stderr names the missing variable

### Requirement: Worker access
A worker that holds a claimed launch SHALL use the same six operations with the launch token, either directly against the loopback API or through the token-scoped operator tools, and SHALL be subject to the same scoping, deduplication, sealing, and fencing rules as a spawned agent.

#### Scenario: Worker submits through the operator server
- **WHEN** a worker commits in the worktree and calls `launch_report` with kind `submit` and its token
- **THEN** the submission is sealed and the task is `submitted` exactly as for a spawned agent

#### Scenario: Worker loop registers the façade for its agent
- **WHEN** the Codex work loop claims a codex launch and runs `codex exec` for it
- **THEN** the command registers the shim as `mcp_servers.orchestrator` with the launch's env file, the agent reports through `orchestrator.report`, and the daemon spawned no process for the launch

#### Scenario: Fallback file is not read for a claimed launch
- **WHEN** a worker writes `.orchestrator/report.json` with a submit and stops calling the API
- **THEN** the lease expires, the task is `failed` with reason `leaseExpired`, and the file is swept with the worktree

#### Scenario: Worker fenced after release
- **WHEN** a launch is released and its former worker calls `launch_heartbeat` with the old token
- **THEN** the response is 401 and nothing changes

### Requirement: MCP façade: required and pre-approved registration
A runner whose CLI can treat an MCP server as optional or gate its tools behind approvals SHALL register the façade as required and with its tools pre-approved. For Codex this means `required=true`, plus the default and per-tool `approve` keys. OpenCode has no `required` analog (a server that cannot start is a warning and the run continues); its tools are named `orchestrator_<tool>` and are pre-approved by the permission rule `"orchestrator_*": "allow"`.

#### Scenario: Codex and OpenCode registrations
- **WHEN** the Codex runner composes a launch's command and the OpenCode runner builds a launch's config
- **THEN** the Codex command carries `mcp_servers.orchestrator.required=true`, the default tools approval mode `approve` and an `approve` approval mode for each of the six tools, and the OpenCode permission rules carry `"orchestrator_*": "allow"`

#### Scenario: Remote retry does not push again
- **WHEN** a remote worker repeats an accepted prerequisite call after changing its clone
- **THEN** the shim returns the stored acknowledgement and pushes nothing

#### Scenario: A submit after the block is accepted pushes nothing
- **WHEN** a remote shim's submit reaches a launch that is no longer running, such as after an accepted prerequisite
- **THEN** the daemon's refusal is returned before any push, and the kept branch is unchanged

#### Scenario: An accepted checkpoint is final on the worker
- **WHEN** a remote shim has sent a prerequisite that the daemon accepted or may have accepted (its reply was lost), and the worker loop, in the same launch, later relays a fallback submit or hands the launch back on termination
- **THEN** it pushes nothing to the launch branch and sends no release, so the kept commit stays as accepted

#### Scenario: A daemon older than the probe
- **WHEN** the daemon answers the shim's submit probe 400 naming the missing `sealedSha` field because it reads it as a submit without a sealed commit
- **THEN** the shim goes on with the ordinary push and submit, and no other 400 or refusal lets it push; a later launch in the same clone is not bound by an earlier launch's checkpoint


#### Scenario: A refused seal frees the checkpoint
- **WHEN** the daemon refuses a prerequisite's seal with a 4xx, or a 503 because origin could not be read, and records nothing
- **THEN** the shim removes its checkpoint record, so the worker's later fallback and hand-back still save newer work, while a lost reply or any other unknown outcome keeps the record
