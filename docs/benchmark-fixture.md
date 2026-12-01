# Benchmark fixture: one milestone, two arms

The fixture is a fixed coding milestone. A benchmark runner gives it, unchanged, to two arms: an orchestrated run and a single coding agent. A separately held acceptance command then judges each arm's result. The fixture is `test/fixtures/benchmark/ledger-roundtrip`. The runner interface is `scripts/benchmark-fixture.mjs`, which you run with `node` directly. It needs no build, no dependencies and no network, and `package.json` does not change. The test `test/evaluation/benchmark-fixture.test.ts` is part of `npm test`.

## The milestone

The starting tree is a tiny command-line ledger: `REQUIREMENTS.md`, `package.json`, `bin/ledger.mjs`, the two stubs `src/export.mjs` and `src/import.mjs`, and the public checks `test/export.test.mjs` and `test/import.test.mjs`.

- **Task A (exporter):** `exportLedger(entries)` in `src/export.mjs` writes the `LEDGER 1` text format.
- **Task B (importer):** `importLedger(text)` in `src/import.mjs` reads it back.
- **Integration requirement:** the user outcome. `node bin/ledger.mjs export entries.json > backup.ledger`, then `node bin/ledger.mjs import backup.ledger`, gives back the same entries, whatever characters the notes contain.

The two tasks touch disjoint files, and each can be built from the format in the requirements alone, so they can be done independently. The public checks run with `npm test` (`node --test`). They need no dependencies, no install step and no network access. On purpose, they only use notes without special characters, so they do not pin the note escaping that both components must agree on.

## What is held back

`held/` holds the material that must never reach an agent:

- `held/reference/src/`: the complete reference solution.
- The `partial` variant has no files of its own: `fixture.json` composes it from the reference exporter and the stub importer.
- `held/mismatch/src/import.mjs`: an importer that decodes notes as percent-encoded text. Together with the reference exporter, each component passes its own public checks, but the two disagree on the note encoding.
- `held/acceptance.mjs`: the hidden checks. It holds backups and restores through the unchanged command-line tool for ten sets of entries: tabs, newlines, carriage returns, backslashes, percent signs, quotes, non-ASCII text, empty notes, signed and large amounts, a note that looks like the header, and 48 mixed entries. It also checks the format example of the requirements in both directions and reruns the public checks.

The hidden checks use only the contract stated in `REQUIREMENTS.md`.

## Runner invocation

Every command prints one JSON object on stdout. The exit codes are:

- `0`: success, and for `accept`, the candidate passes.
- `1`: `accept` ran and the candidate fails.
- `2`: a usage or harness error.

1. **Describe the fixture (optional).**

   ```
   node scripts/benchmark-fixture.mjs describe
   ```

   This prints the pinned tree and commit, the file list with modes and sha256, the requirements digest, the tasks and the integration requirement.

2. **Materialize one workspace per arm.** Each `--dest` must be a new or empty directory outside this checkout; the command refuses one inside it (exit 2), because the held material would then be reachable by walking up.

   ```
   node scripts/benchmark-fixture.mjs materialize --dest /tmp/bench/single --arm single
   node scripts/benchmark-fixture.mjs materialize --dest /tmp/bench/orchestrated --arm orchestrated
   ```

   Each call runs `git init` and creates one commit on `main`, with:

   - a fixed identity and date;
   - no user or system git configuration (`GIT_CONFIG_GLOBAL=/dev/null`, `GIT_CONFIG_NOSYSTEM=1`, inherited `GIT_*` dropped);
   - no templates or hooks;
   - file modes taken from the manifest.

   The command checks the result against `pinned.tree` and `pinned.commit` in `fixture.json` and fails (exit 2) when they drift. Nothing is cloned, so the repository holds only the objects of that commit. It has no remote, no alternates and no other ref. The output has:

   - `commit`, `tree` and `branch`;
   - `requirements` (the text of `REQUIREMENTS.md`) and `requirementsSha256`;
   - for the orchestrated arm only, `graph` and `taskCheckCommands`.

3. **Give each arm its input.**

   - **Single arm:** give the agent the workspace and `requirements` as its prompt.
   - **Orchestrated arm:** give the orchestrator the same workspace and the same `requirements`, and write `graph` to the run's `graphPath` (or send it with `PUT /v1/graph`). `graph` is JSON, which is also valid YAML, and the test loads it with the daemon's own graph parser. It has tasks `A` and `B` with no dependency between them, and an ungated milestone `IT` that depends on both. No human review happens inside the run: the arm is finished when the run reports `finished`, and the held acceptance command is the judge. Each task description is whole, verbatim sections of `REQUIREMENTS.md` (Overview and its own task). IT carries the integration requirement. Set the returned `taskCheckCommands` map in `orchestrator.yaml` so each brief and verifier use the public test file for that task. The shared grader runs the entire public suite and all held checks on the assembled commit.

4. **Judge each arm after its agents have exited.**

   ```
   node scripts/benchmark-fixture.mjs accept /tmp/bench/single              # the working tree
   node scripts/benchmark-fixture.mjs accept /tmp/bench/orchestrated --rev main
   ```

   Without `--rev`, `accept` evaluates the workspace's working tree. With `--rev <ref>`, it evaluates that commit of the workspace's repository and reports it as `source.commit`. Use `--rev main` for the orchestrated arm: publication moves `main` without updating the primary checkout's working tree, which may still hold the stubs. The single arm can be judged either way; judge its final commit with `--rev main` when the agent is told to commit.

   Only `src/` is taken from the workspace (`REQUIREMENTS.md` tells both arms so). `accept` copies it into a fresh copy of the pristine starting tree in a temporary directory, runs the public checks and the hidden checks there, and removes the copy. An agent that edits the tests, the command-line tool or `package.json` gains nothing. The output has:

   - `ok`;
   - `public.files[]`, each with `ok`;
   - `hidden.passed`, `hidden.failed` and `hidden.checks[]`, each failure with its detail.

   Run `accept` only after the arm has finished. The held files never enter the workspace, and no command of the CLI writes them into one: the test builds the reference, partial and mismatch workspaces by importing `applyVariant` from the script.

## What the runner must guarantee

The fixture keeps the answers out of the workspace's files and git objects. The runner must also keep the agents away from this checkout:

- do not mount it, or any copy of `test/fixtures/benchmark/*/held`, into an agent's sandbox;
- do not point an agent's working directory or added directories at it.

The test checks the following for both arms:

- identical commit, tree, object set, file bytes and requirements;
- every object reachable from the one starting commit;
- no blob or file equal to a held file;
- one ref and no remote;
- no alternates or shallow file;
- no path back to this checkout in `.git/config`.

## Changing the fixture

Edit the starting tree under `start/`, then run `materialize` once. It fails and prints the new tree and commit. Update `pinned` in `fixture.json` to those values. Any change to `start/` changes the pin, so earlier benchmark results stay tied to the tree they ran on.
