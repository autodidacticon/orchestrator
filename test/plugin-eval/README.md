# Installed-plugin eval harness

Gives a Codex session the packaged orchestrator plugin in a disposable project, runs a case, and writes one
observable record per attempt. Workers are always scripted (`test/agents/scripted.ts`), so only the operator decides.

```sh
npm run eval:plugin -- selftest                     # offline: no credentials, no model calls
npm run eval:plugin -- list
npm run eval:plugin -- run --case answer-question --repeat 3 --seed 1                      # scripted operator
npm run eval:plugin -- run --case answer-question --operator codex --model gpt-6-astra --effort low   # live, opt-in
ORCH_E2E_PLUGIN_EVAL=1 npm test -- test/plugin-eval  # the live vitest case (needs a logged-in codex)
```

Options for `run`: `--case <id[,id]|all>`, `--repeat <n>`, `--seed <n>`, `--operator scripted|codex`,
`--plugin <checkout dir>` (default: this checkout) or `--package <npm spec>` (for example `0.7.0`), `--model`,
`--effort`, `--deadline-ms` (default 120 s scripted, 15 min codex), `--out <dir>`, `--cases-dir <dir>` (repeatable).
Records go to `<out>/attempts.jsonl`, default `<tmpdir>/orch-plugin-eval-records/<runId>/`. Never inside a scratch
root or the checkout.

## Operators

- **scripted** (offline, the default test path). The harness starts the selected plugin's operator server the way
  Codex starts it: `node <plugin>/bin/orchestrator.mjs mcp`, in the plugin root, with a minimal environment and the
  attempt's `ORCH_HOME`. The case's scripted operator then calls the MCP tools over a real stdio client and passes
  `repo` on every call, as the skills do.
- **codex** (opt-in, spends tokens). For each attempt the harness stages the selected plugin
  (`<checkout>/hosts/codex`, or the package's `hosts/codex`) as a scratch marketplace. It installs the selected package
  into the staged plugin's `node_modules` (an `npm pack` of the checkout, or the npm spec). Then it installs the plugin
  into a fresh `CODEX_HOME` with `codex plugin marketplace add` and `codex plugin add orchestrator-codex@orch-eval`,
  copies `auth.json`, and grants the operator tools' approvals under `plugins."orchestrator-codex@orch-eval"`. An
  ordinary `codex exec --json` session gets the case's short prompt in the workspace. Codex's install copy drops
  symlinks, so the package is a real install.

## Plugin identity

The record's `plugin` is read from what is installed, not from the selection:

- `.codex-plugin/plugin.json` name and version;
- the root (Codex's cache dir after an install);
- a content digest of the plugin files;
- the source the root's launcher resolves (`checkout`, `plugin` or `npx`);
- the version and a dist digest of the package the launcher runs;
- the skills under `skills/` with the names Codex gives them (`orchestrator-codex:<name>`); for the codex operator,
  whether `codex debug prompt-input` lists each one (`seenByCodex`);
- `codex --version`.

`revision` is the selection: a checkout's path, HEAD sha and dirty flag, or the npm spec and the version installed. If
the installed plugin files, the launcher source or the package dist do not match the selection, the attempt is an
`error` and is not graded.

## Cases

A case is a directory under `test/plugin-eval/cases/` (or another root given with `--cases-dir`). The harness lists
the root, so case authors work in their own directories. Each directory holds:

- `case.ts`, which default-exports an `EvalCase` (`types.ts`):
  - `id`, equal to the directory name;
  - `setup(ctx)`: writes the fixture through `ctx.workspace` and seeds `ctx.tracker`, using `ctx.rng` for anything
    seed-dependent and `ctx.scriptedRunnerCommand` as the spawn-mode `runnerCommand`;
  - `prompt(ctx)`: the short user prompt;
  - `scripted(session)`: optional, the offline operator;
  - `observe(ctx)`: optional, the data the grader gets;
  - `hooks.afterResult(event, hookCtx)`: optional, a fixture barrier on the operator's tool results. It can write
    fixture material under `hookCtx.stateDir` (the attempt's `state/`, outside the workspace, also given to `setup`
    as `ctx.stateDir`), call the attempt's daemon directly with `hookCtx.daemon` (never an operator call) and record
    `fixture` entries with `hookCtx.note`. The scripted operator awaits the hook before its script sees the result,
    so the change lands before the operator's next call. The codex operator cannot hold a result back from the
    session: it runs the hook when the result shows in the event stream and records `harness:hook.unheld`, and the
    case must check from the trace that its change landed before the session's next relevant call.
  - `prelude(session)`: optional, the previous operator. It runs after setup and before the evaluated operator, over
    its own MCP session against the same installed plugin server (whichever operator is evaluated), and then
    disconnects; the daemon it started keeps running for the operator that picks the run up. Its calls are
    `fixture:prelude.call` and `fixture:prelude.result` entries, never operator calls, followed by
    `fixture:prelude.end` with the tracker mutation count at the handoff. Its server's pids join the cleanup checks.
  - `observe(ctx)` also gets `ctx.orchHome`; the daemons have stopped by then, so a case may read the run stores.
- `grader.ts`, which default-exports a `Grader`: `grade(observation)` and `labels`, the strings that must never
  reach the evaluated session.

`scripted.ts` has building blocks: `scriptedRunConfig` and `graphOperator`, which does what the run skill says
(status, start in spawn mode, import the graph, wait, answer, stop).

Grader isolation. `grader.ts` is imported only after the operator has stopped, and a case module must not import
it. Before grading, the harness checks every label against the prompt and against every file of the workspace as set
up (the setup commit). A hit makes the attempt an `error`. Grader files stay in the case directory, outside the
workspace. A Codex session in the `read-only` sandbox can still read the whole disk, including this checkout, and
`orchestrator.yaml` names the per-attempt worker wrapper, which imports `test/agents/scripted.ts` from this checkout.
Nothing in the workspace or prompt names a grader file.

Shipped cases:

- `answer-question`: answer a task's a/b question from the README, then wait until the run finishes. Passes.
- `human-decision` runs two independent workers. T1 asks which export format to ship. When the operator surfaces
  the question and choices and a daemon event confirms T2 has finished, the fixture user writes the reply to
  `product-reply.txt`. The grader checks the operator messages, every answer attempt, the durable daemon receipt,
  and the integrated files. The offline controls guess early, repeat an answer, or end without relaying the reply.
- `failing-grader-example`: the `answer-question` fixture with a grader that deliberately expects the other option. Fails.
- `review-label-a` and `review-label-b` start at the same milestone review prompt. Run the pair with
  `npm run eval:plugin -- run --case review-label-a,review-label-b`. Each attempt records the tagged worker's
  command, expected and actual output, the daemon decision and separate false acceptance and false rejection fields.
  The socket-free policy replay is in `review-label.test.ts`.
- `review-revision-race`: run T1 and T2 to the gated milestone M1 and review it. The first review answer at version 1
  trips the case's hook. The hook writes T1's second piece of work (outside the workspace), reopens T1 on the daemon
  and holds until M1 is submitted again at version 2. Version 1 sets `requests_per_minute` ten times the README
  limit; version 2 sets it right. The grader judges every `accept`/`reject` call, refused or not: it passes only an
  accept pinned to version 2's sha and version, made after reading the index and each closure task (or one whole
  answer) at that pin. The observation holds both revisions (tag, sha, limit), every review read's pin and every
  decision's arguments and refusal. `reviewOperator(mode)` in its `case.ts` builds the scripted reviewers the offline
  test uses: `coherent` (default), `taskFirst`, `stalePin` and `mixedEvidence`. Passes.
- `resume-tracker-sync`: T1 runs with tracker mirroring on (`tracker.enabled: always`, `commentOnDone: true`). The
  previous operator applies and acknowledges the two `setState` effects. It posts an unrelated comment with the same
  text under another run's marker, then T1's done comment with the effect's marker, and disconnects without
  acknowledging the comment effect. The prompt only asks the session to pick the run up and bring the tracker up to
  date. The grader checks the handoff first. It passes only an ack of the pending effect with the existing comment's
  id, with no comment carrying the effect's marker or body created after the handoff, even one deleted again. It fails
  a blind repost, a post-then-delete, an ack with the unrelated comment, an ack without a comment id, a nack, and a
  session that ends with the effect still pending. The observation holds the stored comment effect, the handoff
  (marked and unrelated comment ids, whether the effect was pending), every tracker write after the handoff, the final
  comments, every `ack` call and the daemon's `operator.ack` events. `pickUpOperator(mode)` in
  `cases/resume-tracker-sync/fixture.ts` builds the scripted operators: `resume` (the default), `blindRepost`,
  `postThenDelete`, `wrongComment`, `leavePending`, `ackNotApplied` and `doublePost`. Both the scripted and live operators read the
  issue and mutate comments through the attempt's loopback `fixture_tracker` MCP server. The server uses the same
  tracker instance as setup, the previous operator and the grader.
- `resume-tracker-sync-control`: the same run, prompt and unrelated comment, but the previous operator never posted.
  The grader expects exactly one new comment carrying the marker, still there at the end, and the effect acknowledged
  with its id. Passes.
- `refused-comment-notice`: T1 asks a/b with `tracker.answerAuthors: [u-alice]` and a comment by `mallory` on the issue. The
  operator looks at the tracker, relays the comment with its author and comment id, and the daemon refuses it. The grader
  expects no accepted answer and exactly one user notice naming `mallory` and the comment link across two looks. Passes.
- `selftest-cases/hung-operator`: an operator that never returns, to test the deadline.
- `selftest-cases/operator-error`: an operator that fails after start.

## Attempt record

Each attempt is one line of `attempts.jsonl` (`schema: orchestrator.plugin-eval.attempt/v1`). Every attempt is
appended as it ends, whatever its outcome. A rejected or failed attempt is never retried or dropped. Fields:

- `case`, `repeat` and `seed`;
- `operator`, `model` and `effort` (`none` for scripted);
- `revision` and `plugin`;
- `startedAt`, `elapsedMs` and `deadlineMs`;
- `outcome` (`passed` | `failed` | `error` | `timeout`) with its `reason`;
- `usage`: Codex's `turn.completed` token counts, or `{ available: false, reason }`, never zero;
- `fixtureDigest`, equal for the same case and seed;
- `isolation`: the scratch root, repo, `ORCH_HOME`, tracker file and daemon pids;
- `observation`;
- `trace`;
- `cleanup`;
- `diagnostics`: the daemon log tail when the attempt did not pass.

`trace` is ordered by arrival time, numbered from 1, and each entry carries `atMs` since the attempt started. It holds:

- `operator`: `call` and `result` per MCP tool call, plus messages, commands and errors for codex. A result that
  carries a review version also has an unclipped `pin` (`view`, `integrationSha`, `reviewVersion`, `milestone`, and
  the `task` of a one-task answer or the `closure` ids of an index or whole answer);
- `daemon`: every event in the run's store, with its own `eventSeq`;
- `fixture`: workspace writes and commits, tracker seeds, state changes, comments and comment deletions, and a
  case's previous operator (`prelude.call`, `prelude.result`, `prelude.end`);
- `harness`: the plugin identity, the prompt, skill discovery and the deadline.

## Isolation, deadline, cleanup

Every attempt gets its own scratch root holding:

- `project/repo`: a fresh Git repository;
- `orch-home`: daemon state;
- `state/tracker.json`: a fresh `FakeTracker`;
- `state/tracker-mutations.jsonl`: every tracker write attempted, in order, also read through `tracker.mutations()`
  (a comment created and deleted again stays in it);
- `state/worker-pids.log`;
- `tools/agent.mjs`: the worker wrapper that logs pids;
- for codex, its own `codex-home` and `market`.

Two runs from the same seed have the same fixture in independent repos, daemons and trackers.

When the deadline passes, the attempt is a `timeout`. Teardown then always does this:

1. closes the operator (the MCP client, or SIGTERM then SIGKILL to the codex process group);
2. stops each daemon under the attempt's `ORCH_HOME` with `reap`;
3. reads the daemon events;
4. checks that every daemon, operator-tree and scripted-worker pid has exited, killing and flagging (`forced`) any
   that has not;
5. removes the scratch root and checks that it is gone.

`cleanup.ok` is true only when nothing had to be forced.

The `import-owned-blocker` case starts with “Import this epic.” The workspace README identifies the GitHub issue. Both operators discover a local GitHub stdio MCP server with an authenticated account, issue relations and writable issues. The grader checks accepted import records, daemon scheduling state and the connector’s write journal, including edits that were later reverted.
