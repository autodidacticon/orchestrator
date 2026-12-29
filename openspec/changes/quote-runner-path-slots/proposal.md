## Why

Runner command templates are run by `/bin/sh -c`, and their path slots were pasted in raw. A daemon whose data directory lies under a path with a space (a configuration file beside a repository in such a folder, or `ORCH_HOME` there) composed `--mcp-config /Users/someone/My Projects/app/.../mcp.json ... < /Users/someone/My Projects/app/.../brief.md`, which the shell split, so no launch started its agent. A single quote in the path made the command fail to parse. Quoting every slot would break a template that already quotes one.

## What Changes

- `substitute` fills a path slot as one shell word for the quotes it stands in: unquoted, it is single-quoted unless every character is shell-safe; inside double quotes a backslash, `"`, `$` and a backtick are escaped; inside single quotes each `'` is closed, escaped and reopened.
- `fixedSlots` gives `{brief}`, `{briefJson}`, `{mcpConfig}` and `{worktree}` as words; the Codex and OpenCode work loop brief and agy's `{agyAddDir}`, `{agySettings}` and `{agyBrief}` are words too. Option lists, flags and validated tokens are still pasted as written.
- A path made of letters, digits and `_@%+=:,./-` composes exactly as before, so existing templates and ordinary paths are unchanged. agy's own slots, which were always single-quoted, are now quoted only when needed; the program gets the same arguments.

Not proposed: escaping a slot for a shell nested inside the template (a command substitution, a here document, `sh -c "..."`).

## Impact

- Capabilities: `toolchain-discovery` (ADDED `Path slots reach the shell as one word`).
- Code: `src/runner/command.ts`, `src/runner/{codex,opencode,agy}.ts`.
- Tests: `test/toolchain/compose.test.ts`.
