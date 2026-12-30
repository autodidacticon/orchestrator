## 1. Splitter

- [x] 1.1 Read an unquoted `${...}` as part of its word in `checkCommandPatterns`, up to its closing `}`
- [x] 1.2 End a `$(...)`, `<(...)` or `>(...)` by the splitter's own quote, comment, heredoc and `${...}` rules
- [x] 1.3 Open no expansion at `\$` or `$$`, nest none at a bare `{`, and split `$$(` as before

## 2. Verification

- [x] 2.1 Tests of a `#`, separators, a newline, `<<`, quotes, escapes, nesting and substitutions inside a default, with expected lists from tree-sitter-bash 0.25.0 command nodes plus the bare-assignment `x=$(...)` patterns the splitter already gave, and the commands dash and bash 5 run
- [x] 2.2 Tests that a `#` after `\${`, `$${`, a bare `{` or a closed expansion is still a comment
- [x] 2.3 Tests that a `${` in a substitution's comment or quoted heredoc body opens nothing, that process substitutions in a default keep their split, and that `$$(` splits as before
