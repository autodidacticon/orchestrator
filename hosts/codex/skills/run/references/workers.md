# Worker modes and sessions

A Codex session can run visible native workers through the `orchestrator-work` skill
(hosts/codex/README.md, "Workers in a Codex session"). Each launch gets a fresh child with
its resolved model and effort. `spawn` remains the default for a new run unless native
pull work is requested. An explicit `mode` overrides `runner.mode` in `orchestrator.yaml`
and is applied to a running daemon, so choose it before calling `start`:

When the mode in force is `pull` (or `mixed`), launches are parked until claimed or the
mixed claim window ends. Use the `orchestrator-work` skill in this chat when native tools,
thread-scoped attachment support and worktree permissions are available. Its exact path claims
Codex launches; under pull equivalence the work skill can also negotiate launches for Codex.
It keeps one fresh visible child per launch. Honor another
session's held claims; add workers only within the requested count and available capacity.
Show `modeNote` if present. If native prerequisites are missing, explain which one failed
and offer `start` with `mode: "spawn"` or the existing shell worker:

    node <hosts/codex>/bin/work.mjs --workers <n> --run-tag <tag> --capacity <config.capacity>

(`npx orchestrator-work ...` from an install of the package.) The loop claims only `codex`
launches (`status.claimableByKind.codex`). For each one it runs `codex exec` with the command
a spawned launch gets, then posts the usage. It stops when the run is finished or stalled, or
when nothing is claimable and nothing is being prepared for codex
(`status.preparingByKind.codex` is 0) while a question or review waits. Do not start it from
this session as a background command: nobody has verified that such a process outlives the
turn. A Claude Code launch that requires an exact match needs a Claude Code worker. While the loop
runs, monitor as usual; its workers show in `status.workers` as `<tag>-<n>`. After you answer
a question, the user restarts the loop if it stopped.

Each codex worker is one `codex exec` outside this session, so it does not show here. By default
it runs with `--ephemeral` and leaves no Codex session behind. Tell the user that
`runner.codex.ephemeral: false` in `orchestrator.yaml` keeps each worker's session, so that
`codex resume --include-non-interactive` and `codex agents` list it (plain `codex resume`
lists no `codex exec` session). The key is read when the daemon process starts (`configure`
has no key for it), so a running daemon needs `stop` and `start` to apply it;
`config.codex.ephemeral` in the `start` result shows the value in force. The default stays
`true`. To find the session of a launch: run
`codex resume --include-non-interactive` in the launch's worktree
(`<run directory>/worktrees/<launchId>`; the loop's log line for the launch names it), since
the picker shows the sessions of its own directory (`--all` lifts that and shows each
session's directory, which still works once the worktree is removed), and pick the row
titled "You are a Codex worker started by the orchestrator's Codex work loop"; or take the thread id that `orchestrator-work` prints for the launch
(`codex session <thread_id>`) and run `codex exec resume <thread_id>`. A session has no name
to search by.

The runner kind (`config.runnerKind`, from `runner.kind` in `orchestrator.yaml`, `start` or
`configure` with `runnerKind`, or `--set runnerKind=codex`) is `claude-code` by default or
`codex`. Both kinds run headless under `spawn`. A task can also choose its kind (`runner` in
its payload, or a `runner:<kind>` label), so one run can hold both kinds;
`status.claimableByKind` counts parked launches per kind.
