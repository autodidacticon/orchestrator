## ADDED Requirements

### Requirement: Path slots reach the shell as one word
Every runner command template's path slots, `{brief}`, `{briefJson}`, `{mcpConfig}`, `{worktree}`, a work loop's brief and agy's `{agyAddDir}`, `{agySettings}` and `{agyBrief}`, SHALL reach `/bin/sh` as one word holding the value exactly, whatever its characters and whether the template writes the slot unquoted, inside double quotes or inside single quotes. A value made only of shell-safe characters SHALL be filled as written.

#### Scenario: Data directory under a path with a space
- **WHEN** a launch's worktree is `/Users/someone/My Projects/owner's app/.orchestrator-run/worktrees/L1` and a runner kind's default template is composed for it
- **THEN** the program `/bin/sh -c` starts gets the MCP config, worktree and agy paths as one argument each and reads the brief on stdin

#### Scenario: Template that quotes a slot
- **WHEN** a template writes `"{worktree}"`, `'{worktree}'` or `"{worktree}"/y` for a worktree whose path holds a space, a quote, `$`, a backtick or a backslash
- **THEN** each argument is the path, followed by `/y` for the last, with no quote character added and nothing expanded

#### Scenario: Ordinary path
- **WHEN** every character of a worktree's path is a letter, a digit or one of `_@%+=:,./-`
- **THEN** the composed command is the template with the paths pasted in as written
