---
name: orchestrator-run
description: Start the orchestrator for this repository from a Codex session and monitor the run, surfacing agent questions, milestone reviews, completion and stalls. Use when the user wants to run, resume, or watch an orchestrated run.
---

# Run and monitor (Codex host)


Use the operator MCP tools (`mcp__orchestrator_operator__<tool>`). Pass `repo`, set to the absolute
path of this session's working directory, on every operator tool call. Report digests to the user.

## Start or resume

Call `run` once. Pass the requested `destination` (`this-session`, `headless`, or `remote-pool`).
In an interactive Codex chat with native child tools, read this chat's `CODEX_THREAD_ID` and
pass it as `threadId`. Other hosts omit that field. A verified native attachment defaults to
itself and a standalone client defaults to headless. An explicit destination or
`runner.destination` in orchestrator.yaml takes precedence on a new run.

When authoring a new native graph, compare the components that share a contract and can start and finish at the same dependency boundaries. Show one worker covering their checks and separate workers covering each check. Use the read-only `orchestrator-ctl plan-workers <draft.yaml>` preview for small shared-contract work or substantial independent branches. State the basis and expected critical-path saving. Keep submitted graphs, tracker issues, owners and dependencies as supplied.

Pass a supplied graph as its repository-relative `path`, or pass `content` or `nodes`.
To resume, give just the repository or `runId`. Report the destination, its source and
any unavailable reason. When `observing` is true, monitor the owning session's run.
A destination conflict or capability refusal requires an operator choice. Supply
`fallback: "headless"` only when the operator explicitly chooses it. Use `import_graph`
for graph updates. If the graph is missing, ask for its source.

When `run` returns `legacyRouting`, keep the existing consumers. For mixed, report
the claim window and its headless fallback. If a fresh local pull request returns
`destinationRequired`, ask whether to use the native session or a shell pool.
If the daemon returns `destinationProtocolUnsupported`, continue existing workers
and explain that selecting a destination requires a daemon upgrade.
For a session destination, the owning chat drives its native workers. For a pool
destination, monitor the pool. For headless, monitor the daemon.

For requested native pull workers, follow `orchestrator-work`.

Report the check command, integration branch, worker kind, model and effort with their
sources, worker-specific settings and each profile group's sources and task count. For pull
or mixed mode, follow [worker modes and sessions](references/workers.md) and respect other
sessions' held launches. For missing configuration, held profiles, approvals, budget accounting
or provider substitution, read [configuration](references/configuration.md). Obtain the user's
choice for held defaults. Full details are available via `status`.

## Monitor

For spawn call `wait` with `until: "actionable"`, `compact: true` and `afterSeq` from
`run` or the preceding wait. For detailed progress or pull/mixed use `until: "any"`.
Continue after a timeout. Surface configuration changes and failures in events.
At finish the compact digest includes completed IDs.

The bounded timeout is below the server's `tool_timeout_sec`.

On every return, including completion, check the latest digest. When `outboxReady` is true,
drain effects before acting on the digest. If `trackerAnswersFromComments` is true and a
question is open, relay eligible answers. When `trackerRefreshDue` is true, refresh the tracker (section 2d).

Follow [tracker synchronization](references/tracker.md)
for these cases and tracker errors.

- For an open question, answer from the operator's supplied requirements when they determine
  the answer. Consult the relevant requirement only as needed. Present a question that needs
  a human decision verbatim and send the user's reply with `answer`.
- For `awaitingReview`, use `orchestrator-review`.
- For `heldForAccept`, tell the user which task and files held the job and wait; follow [run interventions](references/interventions.md).
- For a configuration or profile hold, use the configuration reference. For access requests,
  missing runners, stuck or stalled launches, budget pauses, deferred scopes, proposals,
  reopening, pausing or stopping, follow [run interventions](references/interventions.md).
- When `finished` is true, report the completed tasks and milestones. Call `stop` if requested.
