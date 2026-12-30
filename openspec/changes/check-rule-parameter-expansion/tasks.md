## 1. Splitter

- [x] 1.1 Read an unquoted `${...}` as part of its word in `checkCommandPatterns`, up to its closing `}`
- [x] 1.2 End a `$(...)`, `<(...)` or `>(...)` by the splitter's own quote, comment, heredoc and `${...}` rules
- [x] 1.3 Open no expansion at `\$` or `$$`, nest none at a bare `{`, read `$$(` in a default as the PID and literal text, and split `$$(` elsewhere as before
- [x] 1.4 Start a comment at a `#` only at the start of a command or after a blank that no backslash escapes, with a backslash-newline leaving the word boundary before it unchanged

## 2. Verification

- [x] 2.1 Tests of a `#`, separators, a newline, `<<`, quotes, escapes, nesting, substitutions and `$$(` inside a default, with expected lists from tree-sitter-bash 0.25.0 command nodes plus the bare-assignment `x=$(...)` patterns the splitter already gave
- [x] 2.2 Tests that a `#` after `\${`, `$${`, a bare `{` or a closed expansion is still a comment
- [x] 2.3 Tests that a `${` in a substitution's comment or quoted heredoc body opens nothing, that process substitutions in a default keep their split, and that `$$(` splits as before
- [x] 2.4 Tests that a `#` after an escaped blank stays in its word, and that a backslash-newline before a `#` leaves the word boundary before it unchanged, at the top level and inside substitutions
