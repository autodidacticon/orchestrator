# Claude Code host

This directory is the Claude Code plugin: the `import`, `run`, `review` and `work` skills, the
`workflows/work.js` worker workflow, the session hooks, and the launcher that runs the operator MCP
server. Installation and the run's configuration are in the repository's root `README.md`
("From a Claude Code session"). This page covers how the plugin's workers take part in provider
profile equivalence. The full guide, whose examples the test suite runs, is
`docs/provider-profile-equivalence.md` in the repository.

## Native workers in this session

Run `/orchestrator:run --destination this-session graph.yaml` from the repository. Omit the graph path to resume. On Claude Code 2.1.333 or later with function hooks and background agents enabled, the plugin claims work over its operator connection. Open `/tasks` to view workers. Each receives the prepared worktree, inherits the session's permissions and runs with the claimed model and effort. Stop pauses further dispatch until the command is invoked again.

The command also accepts a JSON object after `--destination this-session` with the run's `path`, `content` or `nodes`, and an optional `executionProfile` for the host's advertised models and effort levels. The default inventory uses the session's current model. A host that disables function hooks requires an explicit choice of another destination.

## Provider profile equivalence

Profile equivalence is off by default (`runner.profileEquivalence.mode: off`). Leave it off unless
the user asks for it. With it off, or without an execution profile, the workflow claims only
`claude-code` launches exactly, as before.

- **Pull substitution.** With `mode: pull-equivalent` in a `pull` run, the workflow's workers can
  take tasks that ask for Codex or OpenCode when the matrix maps them to a Claude model the
  workers are configured for. For example a task asking for `codex`, `gpt-6.2-sol` and `high`
  runs as `claude-code/claude-sonnet-5-5/high`. The issue's own selectors are not changed. Each
  translated launch shows one line before its worker starts:
  `<worker>: profile warning <id> for <task>: <message> (runs ...)`.
- **The execution profile** describes the worker subagents, not this chat's model and not the
  cheap claimer. It is operator configuration: ask the user which models the workers may run.
  Pass it, with a claim key, in the workflow's `args`:

  <!-- example: workflow-args -->
  ```json
  {
    "workers": 2,
    "runTag": "work-1",
    "capacity": 4,
    "claimKey": "work-1-6f1c0e2a9b7d4c35",
    "executionProfile": {
      "protocol": 1,
      "runner": "claude-code",
      "inventory": [
        { "runner": "claude-code", "author": "anthropic", "model": "claude-opus-5-5",
          "effortControl": { "kind": "levels", "levels": ["low", "medium", "high", "xhigh", "max"] } },
        { "runner": "claude-code", "author": "anthropic", "model": "claude-sonnet-5-5",
          "effortControl": { "kind": "levels", "levels": ["low", "medium", "high", "xhigh", "max"] } }
      ]
    }
  }
  ```

  `executionProfile.runner` must be `claude-code`. `claimKey` is 16 to 240 characters; use a new
  one for each workflow run and the same one to resume it. It appears in the workflow transcript,
  like the launch token in a worker prompt.
- **Model inventory setup.** List only the Claude models and effort levels the subagents may run.
  The inventory can narrow what the workers take; it never widens the run's `allowedTargets`.
  Claude has no `ultra`: a task asking for `ultra` is not taken (`lossy-effort-disallowed`)
  unless the run sets `allowLossyEffort: true`, which allows the named ultra-to-max loss and
  reports it in the warning.
- **Stop rule.** With a profile, each claimer reads `claims_preview` and the loop stops on its
  worker-specific verdict, not on `workByKind["claude-code"]`, so it keeps working while every
  parked task names another runner but maps to Claude.
- **Exact tasks.** A task labelled `profile-policy:exact` is never translated; a worker whose
  runner matches it still takes it.
- **Spawn preservation.** Spawn and mixed runs never translate: the daemon runs the issue's
  requested runner whatever provider operates the run. When that runner is provably missing (for
  example `codex` is not installed), the task is held without an attempt and
  `status.runnerAvailability` lists **missing-runner alternatives** (for example a
  `claude-code` profile). None is applied. Install the runner and refresh
  (`status { refreshRunners: true }`), relabel the issue with an alternative's `selectors` and
  re-import, or switch the run to pull with `pull-equivalent` and run the workflow with a profile.

The remote worker loop (`orchestrator-worker`) takes the same profile in
`ORCH_WORKER_EXECUTION_PROFILE` or `ORCH_WORKER_EXECUTION_PROFILE_FILE`; see
`docs/remote-profile-negotiation.md`.
