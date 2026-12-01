---
name: orchestrator-run
description: Start the orchestrator for this repository from a Codex session and monitor the run, surfacing agent questions, milestone reviews, completion and stalls. Use when the user wants to run, resume, or watch an orchestrated run.
---

# Run and monitor (Codex host)


Use the operator MCP tools (`mcp__orchestrator_operator__<tool>`). Pass `repo`, set to the absolute
path of this session's working directory, on every operator tool call. Report digests to the user.

## Start or resume

- Call `status` first. When the user requested native pull work, follow `orchestrator-work`.
  Otherwise, when it reports no running daemon, call `start` with `mode: "spawn"`,
  unless the repository's `orchestrator.yaml` sets `runner.mode`; then call `start` without
  `mode` and respect the file.
- When a daemon is running, call `start` without `mode`, which leaves its mode alone. If the
  mode is `pull` or `mixed` and `status.attachments` shows another session holding launches,
  that session is working the run: leave the mode as it is and only monitor.

For native workers or a pull/mixed run, follow [worker modes and sessions](references/workers.md).
Report the check command, integration branch, worker kind, applied model and effort with
their sources. For Codex workers include sandbox and commit policy, for Claude Code workers
include allowed toolchains. Surface any mode note. For missing configuration, approval
failures, budget accounting or provider substitution, read [configuration](references/configuration.md).
If `confirmProfile` holds a default model or effort, obtain the user's choice before launching.

If the operator supplied a repository graph file, call `import_graph` once with its
repository-relative `path`. The tool reads and validates it. For inline or external graphs,
pass the supplied `content` or `nodes`. Resume a loaded graph without importing it again
unless asked to update it. For tracker imports use `orchestrator-import`. If no graph is
loaded or supplied, ask for the source. After import, check `status.profiles` and report each
group with its sources and task count. Resolve held profiles using the configuration reference.

## Monitor

For ordinary spawn runs call `wait` with `until: "actionable"`. For detailed progress or
pull/mixed use `until: "any"`. Omit `afterSeq` on the first call, then pass the preceding
response's `seq`. The bounded timeout is below the server's `tool_timeout_sec`. Continue after a timeout.

On every return, including completion, check the latest digest. When `outboxReady` is true,
drain effects before acting on the digest. If `trackerAnswersFromComments` is true and a
question is open, relay eligible answers. Follow [tracker synchronization](references/tracker.md)
for these cases and tracker errors.

- For an open question, answer from the operator's supplied requirements when they determine
  the answer. Consult the relevant requirement only as needed. Present a question that needs
  a human decision verbatim and send the user's reply with `answer`.
- For `awaitingReview`, use `orchestrator-review`.
- For a configuration or profile hold, use the configuration reference. For access requests,
  missing runners, stuck or stalled launches, budget pauses, deferred scopes, proposals,
  reopening, pausing or stopping, follow [run interventions](references/interventions.md).
- When `finished` is true, report the completed tasks and milestones. Call `stop` if requested.
