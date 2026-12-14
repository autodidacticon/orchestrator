# Live runs of the opt-in command (2026-11-30, codex-cli 0.171.0)

These are cheap runs that check the live path records errors and timeouts as outcomes with evidence. They are not a benchmark result. Every pair below is invalid, and the summary says no claim can be made.

## live-1: both arms, bogus model

```
npm run bench:compare -- run --live --arms single,orchestrated --model no-such-model-gh252 --effort low --budget-tokens 50000 --deadline-ms 240000
```

**single** ended with `error`, `codex exec exited 1`, after 3118 ms.

- Evidence: `exit {code: 1}`, last event `turn.failed`, "The 'no-such-model-gh252' model is not supported when using Codex with a ChatGPT account."
- Usage is `unknown`: no `turn.completed`.
- Graded after execution as `failed`: accept exit 1, public checks failing on the stubs, 12 hidden failures.

**orchestrated** ended with `error`, `ENOENT ... repo/.git/info/exclude`.

- This exposed a real driver bug. The fixture repository is made with `--template=`, so `.git/info` does not exist.
- Fixed: the driver now creates `.git/info` first.
- The wall and setup split for an arm that never reached its agent was also corrected: all of that time is now `setupMs`.

The pair is invalid, with these reasons:

- an execution error in both arms;
- unknown usage in both arms.

## live-2: orchestrated arm alone, bogus model (after the fix)

```
npm run bench:compare -- run --live --arms orchestrated --model no-such-model-gh252 --effort low --budget-tokens 50000 --deadline-ms 400000
```

The plugin was installed from this checkout (`orchestrator-codex@orch-eval` 0.7.0, revision 98c1ad8 dirty) into a fresh `CODEX_HOME`, with `setupMs` 104055.

The coordinator then ended with `error`, `coordinator codex exec exited 1`, after `wallMs` 3027.

- Last event: `turn.failed` with the same unsupported-model message.
- `launches: []` and `daemonsStopped: []`: no daemon was started.
- Usage is `unknown` ("coordinator: codex exec reported no turn.completed usage").
- Graded `failed` (accept exit 1).

The pair is invalid: the single arm is missing, plus the error and the unknown usage.

## live-3: single arm, real model, 20 s deadline

```
npm run bench:compare -- run --live --arms single --model gpt-6-astra --effort low --budget-tokens 200000 --deadline-ms 20000
```

The arm ended with `timeout`, "deadline of 20000 ms passed", after `wallMs` 20029.

- Evidence: `abort: timeout`, and `exit {signal: SIGTERM}` (the runner stopped the process group).
- Last event: the agent's `cat REQUIREMENTS.md; rg --files ... ..` command.
- Usage is `unknown`: it was killed before its first `turn.completed`, so it is not counted as zero.
- Graded after the stop as `failed` (accept exit 1).

The pair is invalid: the orchestrated arm is missing, and the usage is unknown.

The agent's first command listed files in the workspace's parent directory. The Codex sandbox lets an agent read outside its workspace, as `docs/benchmark-compare.md` "Limits" says.

## live-4: real orchestrated arm, low effort (after the driver fixes, 982f18c)

```
npm run bench:compare -- run --live --arms orchestrated --model gpt-6-astra --effort low --budget-tokens 3000000 --deadline-ms 1500000 --keep
```

The plugin was installed from this checkout in `setupMs` 101731. The coordinator then ran the run skill: it started the daemon, imported the graph after two `graph.rejected`, and let the run finish. It then stopped the daemon itself (`operator.shutdown`), and the coordinator exited 0.

- **Outcome:** `completed`, with `wallMs` 164109.
- **Grade:** `passed`. `accept --rev main` returned exit 0 on commit 214ab6c, with the public checks passing and 12 of 12 hidden checks passing.

**Usage:** `known`, 960187 tokens, the sum of four parts, all at gpt-6-astra/low as the launch rows show:

| Part | Input | Output |
|---|---|---|
| coordinator | 505519 | 1386 |
| worker A | 157455 | 1991 |
| worker B, first launch (ended `superseded`, still charged) | 158564 | 2263 |
| worker B, second launch | 131753 | 1256 |

All three launch rows have `usageSource: codex`, and no launch lacked usage.

- **Budget:** not exhausted, no overshoot.
- **Questions:** 0.

The pair is invalid only because the single arm is missing; this run used `--arms orchestrated`. No single-arm run with a real model was made to completion, so no matched valid pair exists yet.
