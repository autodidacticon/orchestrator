# Codex host

The orchestrator's operator session can be a Codex session. This directory holds what Codex
needs for it: the dependency-free launcher `bin/orchestrator.mjs`, a private `package.json`
that pins the published `@autodidacticon/orchestrator` package at the version the Claude Code
plugin pins, the `orchestrator-import`, `orchestrator-run`, `orchestrator-review`, and `orchestrator-work` skills
under `skills/`, and two ways to install them: the Codex plugin `orchestrator-codex`
(`.codex-plugin/plugin.json`, `.mcp.json`, `hooks/hooks.json`), or the manual registration
template `config.toml`.

## Install as a Codex plugin

The repository root's `.agents/plugins/marketplace.json` lists the plugin `orchestrator-codex`
from `./hosts/codex`. Add the repository as a marketplace and install the plugin:

```sh
codex plugin marketplace add autodidacticon/orchestrator
codex plugin add orchestrator-codex@orchestrator
```

A local checkout works as the marketplace too (`codex plugin marketplace add
/path/to/orchestrator`). `codex plugin list` shows `orchestrator-codex@orchestrator` as
installed, and `codex mcp get orchestrator_operator` shows the operator server it declares:
command `node` with args `./bin/orchestrator.mjs mcp`, its `cwd` the installed plugin root
(`~/.codex/plugins/cache/orchestrator/orchestrator-codex/<version>`), `startup_timeout_sec` 60
(the first start may fetch the package through npx), and `tool_timeout_sec` 180. The skills
are installed as `orchestrator-codex:orchestrator-import`, `orchestrator-codex:orchestrator-run`,
`orchestrator-codex:orchestrator-review`, and `orchestrator-codex:orchestrator-work`.

Codex gives a plugin's server only the variables its `env_vars` lists, plus its own baseline:
`HOME`, `LANG`, `LOGNAME`, `PATH`, `SHELL`, `TERM`, `TMPDIR` and `USER` (and
`__CF_USER_TEXT_ENCODING` on macOS). The plugin forwards
`PATH`, `HOME`, `ORCH_HOME`, `ORCH_WAIT_CAP_MS`, `ORCH_REPO`, `ORCH_URL`, `ORCH_REMOTE`,
`ORCH_OPERATOR_TOKEN`, `CODEX_HOME` and `CODEX_API_KEY`. The manual registration forwards the
same variables. The server starts the daemon with its own environment, and a spawn-mode daemon
passes that environment to the codex workers it spawns. So:

- `ORCH_URL` points the server at a remote daemon. `ORCH_REMOTE=1` marks a loopback `ORCH_URL`
  (a `kubectl port-forward`) as remote too, and `ORCH_OPERATOR_TOKEN` is the token such a daemon
  asks for (docs/kubernetes.md "Operate the run"). Set the token only for a remote daemon: a daemon
  the server starts locally inherits it and then refuses the worker routes, since its worker token is unset.
- `CODEX_HOME` keeps the workers on the session's Codex home. Without it they would use
  `~/.codex` and its `auth.json`, whatever `CODEX_HOME` the session has.
- `CODEX_API_KEY` is the key variable `codex exec` reads, for a user who authenticates by key
  rather than with `auth.json`.
- `OPENAI_API_KEY` is not forwarded. `codex exec` 0.164 ignores it: in a Codex home without
  `auth.json`, a run with only `OPENAI_API_KEY` set fails to authenticate, as with no key at all.

Any other variable your workers need, such as a model provider's key named in `config.toml`,
does not reach a daemon started from the plugin. For spawn mode, start that daemon outside Codex
(`npx --package=@autodidacticon/orchestrator orchestrator-ctl start` from a shell in the
repository, with the same `ORCH_HOME`), and the plugin's server uses the running daemon.
The probe behind these facts is `test/fixtures/codex/plugin-probe/` (see `results.json`).

The server runs in the plugin root, not in your project, and Codex tells an MCP server
neither the session's project (it advertises no MCP roots) nor its directory. So every
operator tool takes a `repo` argument, the project's absolute path, and the skills pass this
session's working directory as `repo` on every call. A call without `repo`, before any call
passed one, is refused with an error naming the argument. Called directly, pass it yourself.

The plugin's `hooks/hooks.json` runs the two session hooks (section 3) through
`${PLUGIN_ROOT}`. A probe with codex-cli 0.164 showed:

- Codex reads the plugin's `hooks/hooks.json` and substitutes `${PLUGIN_ROOT}` with the installed
  plugin root before the shell runs. The hook also gets `PLUGIN_ROOT`, `CLAUDE_PLUGIN_ROOT` and
  `PLUGIN_DATA` in its environment, plus all of codex's own environment. It runs in the
  session's working directory.
- The codex process can be shared by several chats. The current end hook uses stdin
  `session_id`, never ancestry, to avoid revoking a sibling's claims.
- The SessionStart line reaches the session's context as hook context. `codex exec` does not
  print it, but the session's rollout under `$CODEX_HOME/sessions` records it.
- A SessionEnd hook gets one second unless it declares a timeout, and Codex caps a declared
  one at three seconds. The plugin declares three.
- Codex runs a plugin's hooks only once they are trusted. Review them in an interactive session
  (`/hooks`). The review records each hook in `config.toml` as
  `[hooks.state."orchestrator-codex@orchestrator:hooks/hooks.json:session_start:0:0"]` (and
  `session_end:0:0`) with `trusted_hash` and `trusted_content_hash`. The content hash was the
  same for every hook of the file, so a plugin update that changes `hooks/hooks.json` most
  likely needs a new review (not probed). Under `codex exec`, untrusted hooks are skipped with
  no message unless you pass `--dangerously-bypass-hook-trust`.

Under `codex exec` the operator tools need approvals granted in advance, as for the manual
install ("Approvals" below), but for a plugin's server they go under the plugin's key in
`config.toml`:

```toml
approval_policy = "never"

[plugins."orchestrator-codex@orchestrator".mcp_servers.orchestrator_operator]
default_tools_approval_mode = "approve"

[plugins."orchestrator-codex@orchestrator".mcp_servers.orchestrator_operator.tools.start]
approval_mode = "approve"
# ... one such table for each operator tool the session calls
```

If you added this repository as a Codex marketplace before it had
`.agents/plugins/marketplace.json`, Codex installed the Claude Code plugin as
`orchestrator@orchestrator`. Its operator server cannot start under Codex (its args use
`${CLAUDE_PLUGIN_ROOT}`, which Codex does not expand) and its skills are the Claude Code
edition. Remove it before installing this one:

```sh
codex plugin remove orchestrator@orchestrator
```

Remove the plugin itself with `codex plugin remove orchestrator-codex@orchestrator`. Use
either the plugin or the manual install below, not both: both declare `orchestrator_operator`.

## Manual install (alternative)

The two steps below register the server and the skills by hand. A manually registered server
started from your project's directory finds the repository by itself; the skills still pass
`repo`.

## 1. Register the operator MCP server

The launcher resolves the package from a checkout (this directory's grandparent), then from
`hosts/codex/node_modules` (`npm install` here), then from `npx` at the pinned version, so
nothing needs to be on PATH but `node` (22.13 or newer).

Primary manual form: append the block in `config.toml` to `~/.codex/config.toml` (or a
project's `.codex/config.toml`), with `<hosts/codex>` replaced by the absolute path of this
directory:

```toml
[mcp_servers.orchestrator_operator]
command = "node"
args = ["/path/to/orchestrator/hosts/codex/bin/orchestrator.mjs", "mcp"]
startup_timeout_sec = 30
tool_timeout_sec = 180
```

The id is `orchestrator_operator`, with an underscore; the tools are then
`mcp__orchestrator_operator__<tool>`. `tool_timeout_sec` must be at least the operator
server's `wait` cap in seconds plus 30. The cap is 90 seconds, and `launch_block` waits up to
it as well, so Codex's default of 60 seconds would abandon those calls before they return.

Alternative: `codex mcp add` writes the entry for you but cannot set `tool_timeout_sec`, so
lower the server's cap below Codex's default instead. `ORCH_WAIT_CAP_MS` lowers both the cap
and the `wait` default:

```sh
codex mcp add orchestrator_operator --env ORCH_WAIT_CAP_MS=30000 -- node /path/to/orchestrator/hosts/codex/bin/orchestrator.mjs mcp
```

Verify either form with:

```sh
codex mcp get orchestrator_operator
```

It lists the server as enabled, transport `stdio`, command `node`, and the launcher and `mcp`
as its args (and, for the `codex mcp add` form, `ORCH_WAIT_CAP_MS` under env). Remove it with
`codex mcp remove orchestrator_operator`.

## 2. Install the skills

Codex discovers skills in `~/.codex/skills/<name>/SKILL.md` (under `CODEX_HOME`) and in a
repository's `.agents/skills/<name>/SKILL.md`. Link or copy each skill under its name; Codex
0.163 follows a symlinked skill directory in both places.

```sh
ln -s /path/to/orchestrator/hosts/codex/skills/import ~/.codex/skills/orchestrator-import
ln -s /path/to/orchestrator/hosts/codex/skills/run ~/.codex/skills/orchestrator-run
ln -s /path/to/orchestrator/hosts/codex/skills/review ~/.codex/skills/orchestrator-review
ln -s /path/to/orchestrator/hosts/codex/skills/work ~/.codex/skills/orchestrator-work
```

A target repository that vendors the skills can put them in its own `.agents/skills/` instead,
so that they are found whenever Codex works in that repository.

`[[skills.config]]` entries with a `path` do not add a skill. They select a skill Codex has
already discovered, for example `enabled = false` to hide one, and a `path` outside the
discovery directories loads nothing.

The native `orchestrator-work` skill uses Codex collaboration tools to create a fresh visible
child for each pull-mode launch; it does not require Claude Code's workflow runtime. A fresh
run defaults to `spawn` unless native pull work is requested or `orchestrator.yaml` chooses
a mode. Existing running modes are preserved. The shell worker remains the explicit
fallback for unavailable native tools or independent operation (section 4). The test command is looked up in
`AGENTS.md`, with `CLAUDE.md` as the fallback when a repository has no `AGENTS.md`. The
toolchain line always names the runner kind.

## 3. Session hooks (optional)

`config.toml` also holds `[[hooks.SessionStart]]` and `[[hooks.SessionEnd]]` blocks that run
`hooks/session-start.mjs` and `hooks/session-end.mjs` with `node`. SessionStart is shared with Claude Code; Codex SessionEnd uses thread identity. They need `features.hooks = true`, which is on by
default in Codex 0.163; the template's `[features]` table sets it. If your config already has
a `[features]` table, add `hooks = true` to it instead.

- SessionStart (`startup|resume|clear`) prints one line naming the runs under `ORCH_HOME` that
  need a session or a human. Codex adds the line to the session's context.
- SessionEnd posts stdin `session_id` and the reason to every alive daemon. Only attachments
  bound to that Codex thread end; their claims are released with keep. Missing identity
  does nothing, and no ancestry fallback can revoke sibling threads. The observed Codex
  SessionEnd reason is `"other"`.

Without the hooks, nothing is lost but the startup notice: the operator server ends its own
attachment when Codex closes its stdio, and the daemon ends any attachment whose process is
dead.

Codex runs a configured hook only after it is trusted. The trust is recorded under
`hooks.state` in `config.toml` after you review the hook in an interactive session. Under
`codex exec`, untrusted hooks do not run unless you pass `--dangerously-bypass-hook-trust`.

## 4. Codex work loop (pull mode)

`bin/work.mjs` is the Codex host's pull-mode worker. It is also the package executable
`orchestrator-work`. Start it from a shell in the target repository while the run is in
`pull` or `mixed` mode:

```sh
node /path/to/orchestrator/hosts/codex/bin/work.mjs --workers 2 --run-tag cx --capacity 4
# or, from an install of the package: npx orchestrator-work --workers 2 --run-tag cx
```

- Each of the N loops claims launches prepared for `codex` (`workerId cx-<n>`). It runs
  `codex exec` in the claimed worktree with the command a spawned launch gets: the same
  orchestrator MCP registration, approvals, sandbox and model. On stdin it passes a short
  preamble followed by the brief. When codex exits, the loop posts the token usage and then
  claims again.
- A codex that fails to start is released with `keep`. After `--max-failures` (default 3)
  launches in a row that ended without codex running or reporting, a loop stops.
- A loop stops when the run is finished or stalled, when nothing is claimable and nothing is
  being prepared for codex (`status.preparingByKind.codex` is 0) while
  a question or review waits on a human, or after `--idle-exit-ms` (default 120000) with
  nothing claimable for codex.
- The daemon is found by `--url`, `ORCH_URL`, or the run directory of `--repo` (default: the
  current directory).
- Ctrl-C terminates the codex processes and releases their launches with `keep`.
- Progress lines go to stderr. A summary JSON goes to stdout on exit. Each launch's codex
  output is in `<worktree>/.orchestrator/codex-work.log`.
- When codex starts, the loop prints the session's thread id once per launch:
  `cx-1: T3 codex session <thread_id> (kept: codex exec resume <thread_id>)`, or
  `(ephemeral: not kept)` under the default `runner.codex.ephemeral: true`.

The shell path supports independent CLI workers. For visible workers in the current chat,
use the native skill below. Neither path implies that a native child survives host shutdown.

### Provider profile equivalence (taking other runners' tasks)

Profile equivalence is off by default. Leave it off unless the user asks for it. The full guide,
with every example below run by the test suite, is `docs/provider-profile-equivalence.md` in the
repository.

- **Pull substitution.** When the run sets `runner.profileEquivalence.mode: pull-equivalent`
  (for example `mode: pull-equivalent`, `matrix: coding-v1` and `allowedTargets` for
  `{ runner: claude-code, provider: anthropic }` and `{ runner: codex, provider: openai }`), a
  loop started with an execution profile also takes tasks that ask for Claude Code or OpenCode.
  The daemon translates runner, model and effort through the matrix: for example a Claude Code
  task at the run default (Opus at `medium`) runs as `codex/gpt-6.2-astra/medium` under rule
  `coding-v1.complex.codex`. The issue's own selectors are not changed.
- **The execution profile** is operator configuration: the models this loop's `codex` is set up
  and authorized to run. It is never taken from the chat model. Pass it with
  `--execution-profile FILE` or `ORCH_EXECUTION_PROFILE=FILE`:

  ```sh
  node /path/to/orchestrator/hosts/codex/bin/work.mjs --workers 2 --run-tag cx --execution-profile ~/.config/orchestrator/codex-profile.json
  ```

  <!-- example: codex-profile -->
  ```json
  {
    "protocol": 1,
    "runner": "codex",
    "inventory": [
      { "runner": "codex", "author": "openai", "model": "gpt-6.2-astra",
        "effortControl": { "kind": "levels", "levels": ["low", "medium", "high", "xhigh", "max", "ultra"] } },
      { "runner": "codex", "author": "openai", "model": "gpt-6.2-sol",
        "effortControl": { "kind": "levels", "levels": ["low", "medium", "high", "xhigh", "max", "ultra"] } }
    ]
  }
  ```

  **Model inventory setup:** list only the models and effort levels this Codex install really
  runs. The inventory can narrow what the loop takes; it never widens the run's
  `allowedTargets`. Without a profile the loop is the exact, legacy loop.
- With a profile, each cycle reads `POST /v1/claims/preview` and stops on that worker-specific
  verdict, not on `workByKind.codex`. A `202` from the claim is repeated with the same claim key
  for up to `--bind-wait-ms` (default 120000). Before `codex exec` starts, a translated launch
  prints one line:
  `cx-1: T1 WARNING profile translated (warning pw-…, rule coding-v1.complex.codex): requested claude-code/claude-opus-5-5/medium, executing codex/gpt-6.2-astra/medium: …`.
- **Exact tasks.** A task labelled `profile-policy:exact` is never translated: the preview lists it
  as `exact-policy` and a matching worker takes it.
- **Spawn preservation.** Spawn and mixed runs never translate. In spawn mode the daemon runs the
  issue's requested runner whatever provider operates the run. When that runner is provably
  missing, the task is held without an attempt, and `status.runnerAvailability` lists
  **missing-runner alternatives** (for example a `codex` profile for a missing `claude`). None is
  applied. Install the runner and refresh (`status { refreshRunners: true }`), relabel and
  re-import, or switch to pull with `pull-equivalent` and run this loop with a profile.
- For visible workers, use `orchestrator-work` with the same authorized execution profile.
  The coordinator negotiates each pull claim and binds it to a fresh native Codex subagent.

## Native pull workers

Invoke the `orchestrator-work` skill in an interactive Codex chat to work a pull/mixed run
with visible children. The coordinator claims each Codex launch, creates a fresh named child
with the claim's model/effort, and binds task/launch/worker/child IDs durably. It handles
questions and milestone reviews in the same chat. The shell executable with the same name
remains the fallback; the skill does not run it for native work.

Desktop may return a native task handle instead of a thread UUID when spawning. The child
reports its own `CODEX_THREAD_ID`; the coordinator binds it and acknowledges success before
the child edits or submits. Keep the task handle for native messages and the UUID for daemon
mapping and usage. A missing identity or acknowledgement ends the attempt safely with keep.

Prerequisites: native collaboration tools, local daemon, per-chat operator server, readable
persisted Codex history for accounting, and write permission for the run's worktree directory.
Call `attach_session` with this chat's `CODEX_THREAD_ID`; native claims require the daemon to
echo that identity and `nativeWorkers: 1`. Update daemon, operator server and hook together.
Missing `session_id` in a Codex end hook is a no-op; own transport/process cleanup remains.
The attachment identity is immutable for an operator server. An older daemon cannot pass
the native handshake, so an upgrade cannot silently reintroduce ancestry cleanup.

Native children inherit the current chat's permissions. `runner.codex.sandbox` and
`networkAccess` configure CLI workers, not an already running native host. Grant only the
run's worktree directory when necessary (CLI `--add-dir <run>/worktrees`, or the host's
workspace permission control). Each child tests a disposable file there before edits. A
denial releases with keep and names the exact path. Use daemon commits for protected Git
metadata. The workflow never enables full access to work around a denial.

Under pull-mode provider equivalence the coordinator can preview with its authorized Codex
execution profile and make a negotiated native claim. It waits for the binding, reports
the translation warning and spawns the visible child at the effective model and effort.
For a restricted chat, the daemon can allocate new local worktrees in a private absolute
directory under a writable root. Set `ORCH_WORKTREES_DIR` for the daemon process before
starting it and use a separate directory per run. Existing launches retain their recorded paths.

The coordinator's MCP server renews native leases during long commands and human waits;
renewal does not count as progress and does not defeat silence/time limits. Closing that
server or ending its identified chat releases its claims with keep. A child's end cannot
release its siblings or parent's claims. Workers are not guaranteed to survive app shutdown.

`launch_usage` reads only the bound child's runtime history under `CODEX_HOME` (default
`~/.codex`), validates direct parent, child, model and a single completed turn, deduplicates
response IDs and checks final cumulative totals. It posts through existing once-only usage
accounting and pricing. Missing/incompatible/unfinished records stay pending or unmetered,
never zero; parent tokens are separate. Do not reuse or resume a finished child for another
launch. The adapter's observed formats are Codex `0.171.0-alpha.13.2` and CLI `0.171.0`; newer formats fail closed
when required evidence differs. Existing shell/spawn accounting remains available.

The real CLI implementation acceptance run is recorded in
`test/fixtures/codex/native-pull-2026-11-27.md`: concurrent workers, distinct profiles, a
lease-length command, a question, gated review, dependency, interruption and fresh-child
recovery all passed. The installed preview was then exercised in Desktop on 2026-11-28:
three launches mapped to three fresh children, all submitted and integrated, and the user's
screenshot shows each as a separate completed Subagents entry. See
`test/fixtures/codex/desktop-native-2026-11-28.md` for the screenshot and runtime evidence.
The screenshot captures the completed list; live-state rendering and opening each child's
detail view were not captured.

## Workers in a Codex session

What a Codex user can see of the loop's workers. Every fact below was shown with codex-cli
0.170.0 on 2026-11-18 (`codex --version` prints `codex-cli 0.170.0`; the task that asked for
it named 0.169.0, which this machine had since updated from). Each probe was a one-line prompt
in a scratch git repository `<dir>` with `-s read-only`; the ids are the probes' own.

**A worker's session is kept only without `--ephemeral`.** The loop runs the Codex runner's
command, which passes `--ephemeral` while `runner.codex.ephemeral` is `true` (the default).

```sh
codex exec --json -s read-only -C <dir> 'Call the spawn_agent tool once to start a subagent whose task is: reply with the word pong. Wait for it with wait_agent, then reply with its answer only.' < /dev/null
# {"type":"thread.started","thread_id":"01a1f189-1873-7350-8677-4072d2c7582e"}   <- the first event
find ~/.codex/sessions -name '*01a1f189-1873*'
# ~/.codex/sessions/2026/11/18/rollout-2026-11-18T20-00-56-01a1f189-1873-7350-8677-4072d2c7582e.jsonl
head -1 <that rollout>    # session_meta: "cwd":"<dir>", "source":"exec", "originator":"codex_exec"
sqlite3 ~/.codex/state_5.sqlite "select id, source, git_branch, title, name from threads where id='01a1f189-1873-7350-8677-4072d2c7582e'"
# 01a1f189-1873-...|exec|main|Call the spawn_agent tool once to start ...|        (name is empty)
codex exec --json --ephemeral -s read-only -C <dir> 'Reply with the single word ok.' < /dev/null
# {"type":"thread.started","thread_id":"01a1f18c-d64e-71a1-a4c3-5aede570bda8"}
find ~/.codex/sessions -name '*01a1f18c-d64e*' | wc -l                                                         # 0
sqlite3 ~/.codex/state_5.sqlite "select count(*) from threads where id='01a1f18c-d64e-71a1-a4c3-5aede570bda8'"  # 0
```

**`codex resume` lists exec sessions only with `--include-non-interactive`.** The picker is a
TUI; it was read through a pty in `<dir>`, which then held three kept exec sessions, one
interactive session and the ephemeral run:

```sh
codex resume                              # 1 / 1: only the interactive session
codex resume --include-non-interactive    # 1 / 4: the interactive session and the three exec
                                          # sessions, each titled by its first prompt
                                          # ("● Use the pingworker skill."); no ephemeral run
codex resume --help                       # --all: "disables cwd filtering and shows CWD column"
```

The picker filters by the cwd it is started in, so a worker's session shows when the picker is
started in the launch's worktree (the worker ran with `-C <worktree>`), or with `--all`, which
still lists a session after its directory is gone: in a scratch `CODEX_HOME` whose probe
directory had been moved away, `codex resume --all --include-non-interactive`, started
elsewhere, showed all five of its exec sessions (`1 / 5`) and no subagent.

A worker's title is its first prompt, which for the loop is its preamble on stdin ("You are a
Codex worker started by the orchestrator's Codex work loop (worker cx-1). ..."). A prompt given
on stdin is the title as well:

```sh
codex exec --json -s read-only -C <dir> - < prompt.md   # prompt.md: "You are a Codex worker started by the orchestrator probe (worker cx-1).\nReply with the single word ok."
sqlite3 $CODEX_HOME/state_5.sqlite "select source, title from threads where id='01a1f1a2-5346-78b0-b3ac-504997a3159a'"
# exec|You are a Codex worker started by the orchestrator probe (worker cx-1).
#      Reply with the single word ok.
```

**A session has no name of its own; it is found by its cwd or its thread id.** `codex exec
--help` has no option that names a session (`--thread-source` only classifies it). Codex knows
session names (`codex archive --help`: "Session id (UUID) or session name"), but an exec
session's `name` in `threads` is empty. `codex exec resume <thread_id>` resumes one by id
(`codex exec resume --help`: "Conversation/session id (UUID) or thread name").

**`codex agents` lists exec sessions.** Read through a pty (`codex agents --no-daemon`, after
"Continue without trusting" at its hook review): the "Agent command center" groups sessions by
project cwd. After all the probes it showed `<dir> 3`: the interactive session (○ "Use
pingworker skill") and the two exec sessions of that day (● "Use the pingworker skill.", ● "Call
the spawn_agent tool once ..."), each "Inactive". It showed neither the ephemeral run nor any
subagent. It is a recent view, not the whole history: an exec session from the day before in
the same `<dir>` was not in it.

**A session can start subagents, and a plugin's skill can ask it to.** The collaboration tools
are `spawn_agent`, `wait_agent`, `send_message`, `followup_task`, `list_agents` and
`interrupt_agent`. In the first probe above:

```sh
grep -o '"multi_agent_version":"[^"]*"' <its rollout>     # "v2"
sqlite3 ~/.codex/state_5.sqlite "select * from thread_spawn_edges where parent_thread_id='01a1f189-1873-7350-8677-4072d2c7582e'"
# 01a1f189-1873-...|01a1f189-2b9f-7f90-a955-62af1b9fb0c8|open
sqlite3 ~/.codex/state_5.sqlite "select source, agent_nickname, agent_path from threads where id='01a1f189-2b9f-7f90-a955-62af1b9fb0c8'"
# {"subagent":{"thread_spawn":{"parent_thread_id":"01a1f189-1873-...","depth":1,...}}}|Volta|/root/pong_reply
```

- The child has its own rollout file and `threads` row, linked in `thread_spawn_edges`. It is
  not a row of its own in either resume picker (the four rows above include no child) nor in
  `codex agents` (`<dir> 3` above holds three subagents' parents and none of the three).
- The exec `--json` stream does not carry the spawn: it shows a `collab_tool_call` item with
  `"tool":"wait"` and empty `receiver_thread_ids`, then the agent's answer "pong".
- A skill asks for one as a prompt does. A plugin `pingplug` (`.codex-plugin/plugin.json` with
  `"skills": "./skills/"`, holding `skills/pingworker/SKILL.md`, which says to call
  `spawn_agent` once), installed in a scratch `CODEX_HOME` with `codex plugin marketplace add`
  and `codex plugin add pingplug@probe-market`: `codex exec ... 'Use the pingworker skill.'`
  read `.../plugins/cache/probe-market/pingplug/0.0.1/skills/pingworker/SKILL.md`, answered
  "pong", and its thread has a `thread_spawn_edges` row. A repository skill
  (`.agents/skills/pingworker/SKILL.md`) does the same.
- Subagents are visible in the interactive TUI. `codex -s read-only -C <dir> 'Use the
  pingworker skill.'` (read through a pty, the folder trusted by a `-c projects=...` override)
  showed "• Started `/root/pingworker`", "• Waiting for agents", "• Completed
  `/root/pingworker`" and the footer hint "← agents"; the child is a `threads` row whose
  `source` is `{subagent: ...}`.

**What the feature flags change.** `codex features list` shows `multi_agent` deprecated and
`true`, `multi_agent_v2` stable and `false`, and `subagent_thread_environments` and
`runtime_agent_instances` under development and `false`. Those flags do not decide whether a
session has the tools; `agents.enabled` does. Each run below asked for one subagent, and to
answer "none" when it had no `spawn_agent`:

```sh
codex exec ... --disable multi_agent "<prompt>"     # "pong"; spawn_agent and the five others; "multi_agent_version":"v2"
codex exec ... --enable multi_agent_v2 "<prompt>"   # "pong"; the same six tools; "v2"
codex exec ... -c agents.enabled=false "<prompt>"   # "none"; no collaboration tool; "multi_agent_version":"disabled"
```

The later investigation in `test/fixtures/codex/visible-workers-2026-11-27.md` verified
native child MCP calls, external worktree permissions with a narrow CLI `--add-dir`, and
bounded child activity after the parent turn. It reproduced shared-process attachment
revocation, which the scoped hook above addresses. The older probe here describes CLI/TUI
visibility only; it does not establish a Desktop UI acceptance run for this implementation.

## Approvals

In an interactive Codex session, Codex asks before each operator tool call. Under
`codex exec`, approvals cannot be given, and every operator tool call is refused unless they
are granted in advance:

```toml
approval_policy = "never"

[mcp_servers.orchestrator_operator]
default_tools_approval_mode = "approve"

[mcp_servers.orchestrator_operator.tools.wait]
approval_mode = "approve"
# ... one such table for each operator tool the session calls
```

Under `approval_policy = "never"` the Codex runner's probes found that a tool call needs both
the default and the per-tool `approve`. The opt-in end to end
`test/e2e/codex-operator.test.ts` (`ORCH_E2E_CODEX_OPERATOR=1`) passes these keys as `-c`
overrides, for every operator tool, and drives a spawn-mode run to `finished`.
