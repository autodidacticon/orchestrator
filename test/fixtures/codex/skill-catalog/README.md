# Short skill catalog experiment

This fixture measures fresh native Codex children on two tasks in a scratch Git project. The control uses the host's stock catalog renderer and default token allowance. The project installs sixteen small archive skills and one lot-receipt skill alongside the host's bundled skills. Both arms have the same skill files. The treatment passes `-c skills.max_context_tokens=1` to the isolated coordinator process. Only the rendered catalog is constrained. A worker can still inspect the project's installed skills.

The control is a stock **rendering policy** applied to this fixture inventory. The M26 worker's 41 installed skills and its 18,908 first-response input tokens belong to a different environment.

## Run

Use a disposable directory for `CODEX_HOME` and sign into that profile independently. Supply a new sibling results directory under the system temporary directory. The fixture starts four real parent sessions and allows up to 240 seconds per parent and child together. Choose a model available to that account.

```sh
scratch=$(mktemp -d)
mkdir "$scratch/profile"
CODEX_HOME="$scratch/profile" codex login
python3 run.py --profile "$scratch/profile" --run-dir "$scratch/results" --model gpt-6.2-sol
```

Run this from the directory containing the scripts. For a zero-inference capability check, append `--probe-only` and choose a fresh results directory. It invokes `app-server --strict-config --print-startup-config` in each arm, then reads the rendered catalog and native spawn tool schema from `debug prompt-input`. A probe does not need a login. The measured runs use `exec --strict-config`. The project trust setting and catalog override apply only to the corresponding command. The fixture uses a scratch HOME and the supplied temporary CODEX_HOME, never reads an operator credential, and writes private raw output only to disposable storage.

On CLI 0.171.0 the rendered spawn schema accepts `task_name`, `message`, `fork_turns`, `model` and `reasoning_effort`, with additional properties forbidden. The current ready-batch work skill passes precisely these launch inputs. No role selector, catalog budget or arbitrary config override is exposed at that boundary. The one-token setting therefore affects an isolated parent and its descendants. It cannot be selected independently for siblings by this production spawn tool. The fixture measures worker usage separately from the parent.

## Controls and accounting

Each coordinator requests exactly one native `trial` child with `fork_turns="none"`, passes the same task text across arms, and waits for completion. All four cases use low effort, workspace-write sandbox and never approval. Arithmetic needs only the shared project instruction to prefix the answer. The receipt task names a business operation and lot number. Only the installed procedure supplies the series and checksum formula. A passing receipt requires the project prefix, series and checksum. The skill's body is absent from the catalog in both arms.

The private results directory contains raw parent JSONL and stderr. `results.json` contains only allowlisted measurements and controls. To recompute using the same disposable profile after inference, run `python3 measure.py RESULTS_DIRECTORY PROFILE_DIRECTORY`. The extractor binds each child by its native parent ID, checks one completed turn, deduplicates response IDs and reconciles summed input, cached input and output against the host's final thread totals. Other input equals input minus cached input. Output includes reasoning. Child elapsed time runs from task start through task completion. The trace labels “lookup” and “read” describe operations within a tool call, so a call can have both labels. Instruction-body evidence requires the actual synthetic procedure to appear in a tool result.

## Observed results

All four native children completed successfully. The signed-in stock children received 54 skill entries totaling 14,666 entry characters, including bundled, plugin and fixture skills. Both short children received zero entries. The earlier standalone stock prompt probe showed 21 entries totaling 3,213 characters. The live stock transcripts additionally listed skills from the disposable profile's plugin cache. Use the child transcript for comparisons. No initial catalog contained the instruction bodies.

| Task | Catalog | First input | Total cached input | Total other input | Total input | Output | Responses | Child seconds | Final answer |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| Arithmetic | Stock | 19,728 | 0 | 19,728 | 19,728 | 8 | 1 | 4.978 | BENCH/23 |
| Arithmetic | Short | 15,712 | 13,440 | 2,272 | 15,712 | 8 | 1 | 3.197 | BENCH/23 |
| Receipt | Stock | 19,736 | 33,024 | 6,633 | 39,657 | 88 | 2 | 6.237 | BENCH/QV8-26 |
| Receipt | Short | 15,720 | 45,184 | 2,811 | 47,995 | 135 | 3 | 9.637 | BENCH/QV8-26 |

Neither arithmetic child used a tool. The stock receipt worker read the target SKILL.md directly in one shell call. The short receipt worker used `rg --files --hidden -g '!.git'`, saw the target path, then read AGENTS.md and that SKILL.md in a second shell call. Both read results contained the series QV8 and the modulo-97 formula. For lot 37 the checksum is (37 × 11 + 7) mod 97 = 26. Neither worker needed a retry. Two preliminary launch attempts stopped at configuration validation before inference because the original trust override misparsed a dotted temporary pathname. The replay script uses an inline TOML table that also accepts dotted paths.

Shortening the catalog saved 4,016 first-response input tokens in each task. Arithmetic retained its single response and used 4,016 fewer total input tokens. The receipt required one extra lookup and one additional model response, consumed 8,338 more total input tokens and 47 more output tokens, and took 3.400 seconds longer. The short receipt used 3,822 fewer uncached input tokens. The stock arithmetic trial was first and had no cached input. Cache warmth, service latency and model variation confound cost and timing comparisons. This is one observation per cell at a one-token catalog limit, on local skills discoverable by filename in a small repository. Hosted or externally indexed skills, larger repositories, intermediate limits and independently controlled sibling workers need separate evidence.

The four rows, parent/child/turn bindings, effective controls, catalog projections and observed tool operations are in [results.json](results.json).
