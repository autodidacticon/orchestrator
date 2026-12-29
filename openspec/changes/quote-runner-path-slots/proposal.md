## Why

Runner command templates are run by `/bin/sh -c`, and their path slots were pasted in raw. A daemon whose data directory lies under a path with a space (a configuration file beside a repository in such a folder, or `ORCH_HOME` there) composed `--mcp-config /Users/someone/My Projects/app/.../mcp.json ... < /Users/someone/My Projects/app/.../brief.md`, which the shell split, so no launch started its agent. A single quote in the path made the command fail to parse. Quoting every slot would break a template that already quotes one.

## What Changes

- `substitute` fills a path slot as one shell word for the quotes it stands in: unquoted, it is single-quoted unless every character is shell-safe; inside double quotes a backslash, `"`, `$` and a backtick are escaped; inside single quotes each `'` is closed, escaped and reopened.
- `substitute` reads the template as `/bin/sh` does: backslash escapes and line continuations, `#` comments that start a word, here documents (a slot in an expanded body escapes a backslash, `$` and a backquote, and one in a body with a quoted delimiter is pasted as written; a slot in the delimiter is pasted as written on both of its lines), `$((...))` arithmetic, which ends at its own parentheses, and `$(...)` and backquoted commands, whose text starts unquoted and whose end is found past case patterns (with `case` and `esac` read as keywords only where the shell reads them), comments, here document bodies, arithmetic and nested commands, also inside double quotes; a redirection's operand is a word, never a keyword.
- `fixedSlots` gives `{brief}`, `{briefJson}`, `{mcpConfig}` and `{worktree}` as words; the Codex and OpenCode work loop brief and agy's `{agyAddDir}`, `{agySettings}` and `{agyBrief}` are words too. Option lists, flags and validated tokens are still pasted as written.
- A path made of letters, digits and `_@%+=:,./-` composes exactly as before, so existing templates and ordinary paths are unchanged. agy's own slots, which were always single-quoted, are now quoted only when needed; the program gets the same arguments.

Not proposed: escaping a slot for a shell that reads a string of the template, such as `sh -c "..."`.

## Impact

- Capabilities: `toolchain-discovery` (ADDED `Path slots reach the shell as one word`).
- Code: `src/runner/command.ts`, `src/runner/{codex,opencode,agy}.ts`, `src/runner/shell-patterns.ts` (its span helpers are shared).
- Tests: `test/toolchain/compose.test.ts`, `test/runner/opencode.test.ts`.
