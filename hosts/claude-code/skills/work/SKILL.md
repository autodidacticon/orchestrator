---
name: work
description: Add this session's subagents as workers to an orchestrated run, or switch the run's mode, through the bundled workflow. The run skill already works a pull-mode run; use this to add workers from another session, to work a run that was started in spawn mode, or when the user asks to "work the run" or "run the tasks here".
---

# Work a run with session subagents

The daemon prepares each launch (worktree, brief, token) and parks it; your workers claim
launches, do the work in the prepared worktree, and report through the operator tools. The
`run` skill does this by itself for a run in `pull` mode. Use this skill to add workers from a
second session, to work a run that is in `spawn` mode, or to switch modes; then handle what
the workflow hands back: questions, reviews, and the end.

Use `run` to start or resume a graph. Follow the workflow below for an existing
legacy run accepting this session’s workers. When status has an exclusive
destination, report its owner and leave dispatch to that owner.

## 1. Prerequisites

- A graph must be loaded: call `start` and then `status`; if no graph is loaded, use the
  `import` skill first. `start` also returns the resolved configuration: report the check
  command, the integration branch, and the worker kind, model and effort (`config.runnerKind`,
  `config.model`, `config.effort`; defaults `claude-opus-5-5` at `medium` for `claude-code`,
  `gpt-6-astra` at `medium` for `codex`, and `anthropic/claude-opus-5-5` at `medium` for
  `opencode`, changeable with `configure`, and overridable per
  task by `runner`/`model`/`effort` in its payload or `runner:`/`model:`/`effort:` labels) with
  their sources in one line, for example "detected: npm test on main; workers claude-opus-5-5
  at medium (default)", or for a codex run "detected: npm test on main; workers codex
  gpt-6-astra at medium (file); sandbox workspace-write, daemon commits", or for an opencode run
  "detected: npm test on main; workers opencode anthropic/claude-opus-5-5 at medium (default);
  permission derived, agent commits" (no allow-list part for codex or opencode), and when `needsConfig`
  names `checkCommand`, follow the run skill's section 1b (find the test command in
  `CLAUDE.md`, the README, or the root manifests and set it with `configure`, or ask the user)
  before running workers, since submitted work is held until it is set.
- **Worker profile.** When `status.profiles` has an entry with `held: true`, follow the run
  skill's Worker profile paragraph before running workers, since held tasks are never claimable.
- `start` reports the mode in force. A plugin-started run is already `pull`. To work a run in
  `spawn` mode, call `start` with `mode: "pull"` (workers only) or `mode: "mixed"` (the
  daemon spawns whatever nobody claims within its claim window); this switches a daemon
  already running.
- Pull-mode workers are this session's Claude subagents: the workflow claims only
  `claude-code` launches (`runner: "claude-code"` on every claim). Codex launches (a run whose
  `config.runnerKind` is `codex`, or tasks with `runner: codex` or a `runner:codex` label) are
  worked only in `spawn` or `mixed` mode, where the daemon runs the Codex agents; in `pull`
  they stay parked. OpenCode launches are the same (their pull-mode workers come from
  `orchestrator-work --runner opencode`). When `status.claimableByKind["claude-code"]` is 0 and
  only codex or opencode launches are parked, do not run the workflow; offer `start` with `mode: "spawn"` or `"mixed"` instead.

## 2. Run the workflow

Pick a worker count no larger than the run's `capacity` (from `status`), usually 2 to 4, and a
run tag such as `work-1`. Run the plugin's workflow `work.js` with the Workflow tool, passing
the capacity so the workflow clamps the count itself:

Read `workflows/work.js` from the plugin directory (`<plugin dir>/workflows/work.js`) and pass
its whole text inline as the Workflow tool's `script` input, with these `args`:

```
Workflow({ script: "<the whole text of <plugin dir>/workflows/work.js>", args: { workers: 2, runTag: "work-1", capacity: <status.config.capacity.value> } })
```

Pass the script inline: the Workflow tool loads a `scriptPath` only from the working directory, a
directory added with `/add-dir` (or `--add-dir`), or a path it returned earlier in the session, and
the plugin lives outside those, so `scriptPath` with the plugin path is refused. Use
`scriptPath: "<plugin dir>/workflows/work.js"` with the same `args` only when the plugin directory
has been added with `/add-dir`. After one inline run the Workflow tool returns a saved script path;
a re-run with the same run tag may pass that path as `scriptPath`.

Each worker loop runs a claimer agent that claims a launch with the worker id `<runTag>-<n>`;
when nothing is claimable it waits up to 90 seconds, reads the `wait` digest, and tries again, up to
three polls before returning. The claimer makes no decisions, so it runs on a fixed cheap
model: `claude-haiku-5-5` at `low` effort. Pass `claimModel` and `claimEffort` in `args` only
when the user asks for a different claimer. On a claim the loop runs a worker agent on the
brief with the model and effort the claim carries (the task's choice, else the run default),
then claims again. A loop ends when the daemon's work verdict for `claude-code`
(`workByKind["claude-code"].verdict` in the `wait` digest) is `finished`, `stalled` or `human`,
and runs another claimer on any other verdict. In the agent view the claimer is labelled
`claim <workerId>` and the worker `work <workerId> <taskId>`, so the two agents of a loop
share the worker id. The workflow runs in the background and returns short outcomes per
launch; never paste briefs or logs into the conversation. Workers edit files in worktrees under
the run directory (`~/.orchestrator/runs/<id>/worktrees`, outside the repository), so a session
in `acceptEdits` mode prompts for each file there unless it was started with
`--add-dir ~/.orchestrator`; tell the user when the first such prompt appears.

## 2a. Taking other runners' tasks (provider profile equivalence)

Profile equivalence is off by default, and without it the workers claim only `claude-code`
launches, exactly, as described above. When the run is `pull` with
`runner.profileEquivalence.mode: pull-equivalent` (the run skill's section 1c) and the user
gives the workers' execution profile, add it with a claim key to the `args`:

```
Workflow({ script: "<the whole text of <plugin dir>/workflows/work.js>", args: { workers: 2, runTag: "work-1", capacity: <status.config.capacity.value>, claimKey: "<16 to 240 characters, new for this run>", executionProfile: { protocol: 1, runner: "claude-code", inventory: [{ runner: "claude-code", author: "anthropic", model: "claude-sonnet-5-5", effortControl: { kind: "levels", levels: ["low", "medium", "high", "xhigh", "max"] } }] } } })
```

- The profile describes the worker subagents: the Claude models and effort levels they may run.
  It is never this chat's model or the claimer's. Ask the user; never infer it. The inventory
  narrows what the workers take and never widens the run's `allowedTargets`.
- The workers then also take tasks that ask for `codex` or `opencode` when the matrix maps them
  to a model in the inventory, for example a Codex `gpt-6.2-sol` task at `high` as
  `claude-sonnet-5-5` at `high`. The task's labels are not changed. Each translated launch shows
  one `profile warning` line before its worker starts; relay it to the user in your next note.
- Each loop stops on its own preview verdict, so it keeps working while every parked task names
  another runner but maps to Claude.
- So the rule in section 1 not to run the workflow when only `codex` or `opencode` launches
  are parked does not apply to a workflow given a profile on a `pull-equivalent` run.
- A task labelled `profile-policy:exact` is never translated; it is taken only by a worker whose
  runner matches it.
- Spawn and mixed runs never translate. In spawn mode, a task whose requested runner is
  missing is held with alternatives that are never applied; follow the run skill's
  `runnerUnavailable` item.

## 3. Monitor while it runs

Do not wait for the workflow's completion notice; monitor the run yourself. Loop on `wait`
with `afterSeq` from the previous call and `until: "any"`, and act on each digest:

- **openQuestions** non-empty: show each question to the user verbatim and send the reply
  with `answer`. The worker holding that launch is polling `launch_block` and continues as
  soon as the answer is admitted; no re-run is needed. If the workflow has already ended,
  re-run it with the same run tag: the worker with the same id claims its launch back and
  collects the answer.
- **awaitingReview** non-empty: invoke the `review` skill for each milestone.
- **finished** true: report the final state and stop looping.
- **stalled** true, or `claimable` is 0 and `preparing` is 0 with no `workers` in `status` and the workflow has
  ended: report `stallRoots` and offer the `run` skill's remedies (unblock, cancel with
  release, reopen with cascade, re-import).

Between digests give the user a one-line note: claimable, workers, done counts. When the
workflow's completion notification arrives, read its outcomes and keep monitoring until the
digest says the run is finished.

## 4. Stopping

The run survives the session: parked launches stay claimable, and a launch held by one of
this session's workers is handed back with `keep` when the session ends (its branch kept,
uncommitted work committed on it, no attempt spent). A worker that must stop for an outside
reason does the same itself with `release` and `keep: true`; a worker that gives up on the
task releases without `keep`, which spends the attempt and briefs the retry with its reason.
`stop` without `reap` leaves everything for the next `start`; after an idle exit the daemon
comes back on the next tool call.
