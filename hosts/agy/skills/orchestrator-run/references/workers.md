# Worker modes and sessions

An Antigravity session has no `this-session` native workers: `run_workflow` cannot pin exact
model slugs, reasoning effort, or an external worktree working directory, and plugin MCP servers
receive no per-session identity. `spawn` (`headless`) is the default for a new run. An explicit
`mode` overrides `runner.mode` in `orchestrator.yaml` and is applied to a running daemon, so
choose it before calling `start`:

When the mode in force is `pull` (or `mixed`), launches are parked until claimed or the
mixed claim window ends. Show `modeNote` if present, respect another session's held claims,
and offer `start` with `mode: "spawn"` or the shell work loop (`orchestrator-work` skill,
hosts/agy/README.md) that the user starts from a terminal in the repository:

    node <hosts/codex>/bin/work.mjs --runner agy --workers <n> --run-tag <tag> --capacity <config.capacity>

(`npx orchestrator-work --runner agy ...` from an install of the package; pass `--runner codex`
or `--runner opencode` for those kinds.) Each loop claims only launches of its kind
(`status.claimableByKind.agy`). For each one it runs headless `agy` with the external
`--add-dir` shim registration, `--orch-env-file`, and derived `--settings` rules a spawned
launch gets, then posts the usage. It stops when the run is finished or stalled, or when
nothing is claimable and nothing is being prepared for `agy` (`status.preparingByKind.agy` is
0) while a question or review waits. Do not start it from this session as a background command:
nobody has verified that such a process outlives the turn. While the loop runs, monitor as
usual; its workers show in `status.workers` as `<tag>-<n>`. After you answer a question, the
user restarts the loop if it stopped.

Each `agy` worker runs headless outside this session with `--disable-slash-commands`, explicit
`permissions.deny` rules blocking `orchestrator_operator`, and its MCP shim token stored in a
`0600` file outside the worktree (`<runDir>/agy-state/<launchId>/shim.env`). Its stream-json
log lives under `<runDir>/logs/<launchId>.log` (or `.orchestrator/agy-work.log` under
`orchestrator-work`).

The runner kind (`config.runnerKind`, from `runner.kind` in `orchestrator.yaml`, `start` or
`configure` with `runnerKind`, or `--set runnerKind=agy`) is `claude-code` by default,
`codex`, `opencode`, or `agy`. All four kinds run headless under `spawn`. A task can also choose its kind (`runner` in
its payload, or a `runner:<kind>` label), so one run can hold multiple kinds;
`status.claimableByKind` counts parked launches per kind.
