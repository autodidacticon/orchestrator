## Why

The check-command patterns that OpenCode's bash rules, agy's `command(...)` rules and both briefs list read a `#` after a blank inside an unquoted `${...}` as the start of a comment. For the check command `: ${LABEL:-release #1}; ./scripts/check-local` the only pattern was `: ${LABEL:-release`, so OpenCode refused the check command and the worker could not run its own check script. The shells and OpenCode's bash parser (tree-sitter-bash) read a `${...}` as one word up to its closing `}`, so a `;`, `&&`, `|`, parenthesis, newline or `<<` inside one also split the command where the shell does not.

## What Changes

- The splitter reads an unquoted `${...}` as part of its word up to the closing `}`, with nested `${...}`, quotes, backslash escapes and substitutions inside it read as they are elsewhere. A substitution inside one still gives its commands patterns of their own.
- The end of a `$(...)` is found the same way, so a `)` inside a `${...}`, or a `}` inside a `$(...)` within one, does not end it early.
- `\$` and the `$$` parameter open no expansion, and a bare `{` does not nest, so a `#` after them still starts a comment.
- Inputs without an unquoted `${` or `$$` split as before. The only other input that changes is `$$(`, which no shell runs.

## Capabilities

### Modified Capabilities
- `worker-runners`: the check-command patterns keep a parameter expansion whole.

## Impact

`src/runner/shell-patterns.ts` and `test/runner/opencode.test.ts`. The OpenCode and agy runners and their briefs take the patterns from `checkCommandPatterns` unchanged.

A double-quoted `${...}` that holds its own double quotes, such as `"${A:-"a; b"}"`, is still read as two quoted strings, as before. Reading it would take a stack of nested quote contexts in place of the one quote state the splitter keeps.
