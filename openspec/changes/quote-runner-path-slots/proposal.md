## Why

Runner command templates are run by `/bin/sh -c`, and their path slots were pasted in raw. A daemon whose data directory lies under a path with a space (a configuration file beside a repository in such a folder, or `ORCH_HOME` there) composed `--mcp-config /Users/someone/My Projects/app/.../mcp.json ... < /Users/someone/My Projects/app/.../brief.md`, which the shell split, so no launch started its agent. A single quote in the path made the command fail to parse. Quoting every slot would break a template that already quotes one.

## What Changes

- `substitute` fills a path slot as one shell word for the quotes it stands in: unquoted, it is single-quoted unless every character is shell-safe; inside double quotes a backslash, `"`, `$` and a backtick are escaped; inside single quotes each `'` is closed, escaped and reopened; inside bash's `$'...'`, where `/bin/sh` reads it as bash does, a backslash and `'` are escaped; in a here document body a backslash, `$` and a backtick are escaped, and in a body whose delimiter is quoted it is pasted as written. In a `${...}` word inside double quotes or a here document, a quote character and `}` are written by `printf`. Each backquoted command around the slot escapes it once more.
- `substitute` finds where each slot stands with mvdan/sh's shell parser, the `sh-syntax` package run as WebAssembly and loaded on first use. It reads the template with a stand-in in place of each word slot, as POSIX sh and, when that fails, as bash; a template holding `$'` is read as bash first when `/bin/sh` reads `$'...'` as bash does. A slot in a comment or a here document delimiter, a slot that is not part of one word, and every slot of a template that neither reading parses are pasted as written.
- `fixedSlots` gives `{brief}`, `{briefJson}`, `{mcpConfig}` and `{worktree}` as words; the Codex and OpenCode work loop brief and agy's `{agyAddDir}`, `{agySettings}` and `{agyBrief}` are words too. Option lists, flags and validated tokens are still pasted as written.
- A path made of letters, digits and `_@%+=:,./-` composes exactly as before, so existing templates and ordinary paths are unchanged. agy's own slots, which were always single-quoted, are now quoted only when needed; the program gets the same arguments.
- The check command's allow rules are read as before.

Not proposed: escaping a slot for a shell that reads a string of the template, such as `sh -c "..."`.

## Impact

- Capabilities: `toolchain-discovery` (ADDED `Path slots reach the shell as one word`).
- Code: `src/runner/command.ts`, `src/runner/slot-context.ts`, `src/runner/{codex,opencode,agy}.ts`.
- Dependencies: `sh-syntax` (MIT, no dependencies of its own, about 4 MB of WebAssembly).
- Tests: `test/toolchain/compose.test.ts`.
