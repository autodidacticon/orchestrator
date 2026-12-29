## ADDED Requirements

### Requirement: Path slots reach the shell as one word
Every runner template's path slots (`{brief}`, `{briefJson}`, `{mcpConfig}`, `{worktree}`, a work loop's brief, and agy's `{agyAddDir}`, `{agySettings}` and `{agyBrief}`) SHALL reach `/bin/sh` as the value exactly, one word where words are read, whatever its characters and wherever the slot stands as `/bin/sh` reads the template: unquoted, quoted, in a `$(...)` or backquoted command, or in a here document. A value of only shell-safe characters SHALL be filled as written.

#### Scenario: Data directory under a path with a space
- **WHEN** a launch's worktree is `/Users/someone/My Projects/owner's app/.orchestrator-run/worktrees/L1` and a runner kind's default template is composed for it
- **THEN** the program `/bin/sh -c` starts gets the MCP config, worktree and agy paths as one argument each and reads the brief on stdin

#### Scenario: Template that quotes a slot
- **WHEN** a template writes `"{worktree}"`, `'{worktree}'` or `"{worktree}"/y` for a worktree whose path holds a space, a quote, `$`, a backtick or a backslash
- **THEN** each argument is the path, followed by `/y` for the last, with no quote character added and nothing expanded

#### Scenario: Template with here documents and command substitutions
- **WHEN** a template has a here document whose body holds a lone `"` or `'`, writes `run\ #1` or a line continuation before a `#`, and reads the brief with `"$(cat "{brief}")"`, for a worktree whose path holds a space and a quote
- **THEN** every slot after them gets the quotes the shell reads there, each argument is the path or the brief exactly, and a slot in a here document body reaches its program as the path

#### Scenario: Template with a `#` in a parameter default
- **WHEN** a template writes `: ${LABEL:-release #1}; agent < "{brief}" {worktree}` for a worktree whose path holds a space and a quote
- **THEN** the agent reads the brief on stdin and gets the worktree as one argument

#### Scenario: Ordinary path
- **WHEN** every character of a worktree's path is a letter, a digit or one of `_@%+=:,./-`
- **THEN** the composed command is the template with the paths pasted in as written

#### Scenario: Slot in a parameter default
- **WHEN** a template writes `${OVERRIDE:-{worktree}}`, `"${OVERRIDE:-{worktree}}"` or a here document line `${OVERRIDE:-{worktree}}`, for a worktree whose path holds a space, a single and a double quote and a `}`
- **THEN** each argument, and the here document line, is the path exactly with `OVERRIDE` unset and `OVERRIDE`'s value with it set, under macOS `/bin/sh` and dash

#### Scenario: Template neither shell parses
- **WHEN** a template is not valid POSIX sh or bash, such as `prog "{worktree}" {worktree} (`
- **THEN** every slot is filled with its value as written, as before path slots were words
