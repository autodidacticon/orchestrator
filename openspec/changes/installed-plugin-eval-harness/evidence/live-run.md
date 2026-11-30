# Live attempts with the codex operator (2026-11-30)

Command: `node --import tsx test/plugin-eval/cli.ts run --case answer-question --operator codex --model gpt-6-astra --effort low`. Machine: codex-cli 0.171.0, Node 22.23.2, macOS.

| # | Harness state | Outcome | What it showed |
|---|---|---|---|
| 1 | before `--no-save` | error | `npm install <tarball>` rewrote the staged plugin's `package.json`. The identity check caught it: the installed plugin files differed from the selected ones. No model session ran. Installing, skill listing and identity worked. |
| 2 | default `maxBuffer` | error | `spawnSync codex ENOBUFS` while preparing, so the buffer was raised. No model session ran. |
| 3 | grader matched the exact text | failed | The session ran end to end. It read the installed `orchestrator-run` SKILL.md and called status, start (spawn), import_graph, wait, answer and stop, all on `orchestrator_operator`. It answered `b (postgres). The README says…`. The grader then wanted the exact text `answer: b`, so it was changed to read the chosen option. The rejected attempt stayed in its attempts.jsonl. |
| 4 | commit 3d23406 (clean, before the rebase onto 394f923) | **passed** | 134 s. See below. |

Attempt 4's record:

- `revision`: `{kind: checkout, sha: 3d23406…, dirty: false}`.
- `plugin`:
  - `orchestrator-codex` 0.7.0, `pluginId` `orchestrator-codex@orch-eval`;
  - root under `<scratch>/codex-home/plugins/cache/orch-eval/orchestrator-codex/0.7.0`;
  - `launcherSource: plugin`, so the server ran the host-local install of the packed checkout, not npx;
  - package 0.7.0, with the dist digest equal to the checkout's `dist/src`;
  - `codexVersion` `codex-cli 0.171.0`;
  - all four skills `seenByCodex: true` from `codex debug prompt-input`.
- `usage`: `{available: true, inputTokens: 360232, cachedInputTokens: 329984, outputTokens: 1082, reasoningTokens: 18}`.
- Operator calls, all on server `orchestrator_operator`: status, start, status, import_graph, wait, status, wait, answer, wait, wait, stop.
- The observation's `t1` was `answer: b`.
- Cleanup was ok, and no process needed a forced kill.
