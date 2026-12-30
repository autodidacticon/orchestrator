## 1. Splitter

- [x] 1.1 Read an unquoted `${...}` as part of its word in `checkCommandPatterns`, up to its closing `}`
- [x] 1.2 End a `$(...)` past a `${...}` it holds, and past a `}` inside a `$(...)` within one
- [x] 1.3 Open no expansion at `\$` or `$$`, and nest none at a bare `{`

## 2. Verification

- [x] 2.1 Tests of a `#`, separators, a newline, `<<`, quotes, escapes, nesting and substitutions inside a default, with expected lists from tree-sitter-bash 0.25.0 and the commands dash and bash 5 run
- [x] 2.2 Tests that a `#` after `\${`, `$${`, a bare `{` or a closed expansion is still a comment
