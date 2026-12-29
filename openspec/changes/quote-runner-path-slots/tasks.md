## 1. Composition

- [x] 1.1 Add `ShellWord` slot values to `substitute`, escaped for the quoting context of each slot
- [x] 1.2 Give the fixed path slots, the work loop brief and agy's own slots as words
- [x] 1.3 Read escapes, line continuations, here documents and command substitutions, so a slot after or inside them gets the quotes the shell reads there
- [x] 1.4 Fill a here document delimiter's slots as written on both lines, and end a `$(...)` where the shell does, past case patterns, comments and here document bodies
- [x] 1.5 Read `case` and `esac` as keywords only where the shell does, and end `$((...))` arithmetic at its own parentheses, with no here documents in it
- [x] 1.6 Skip a command substitution nested inside double quotes with its own scanner, and read a redirection's operand as a word

## 2. Verification

- [x] 2.1 Compose tests that run each runner kind's default template and quoted templates through `/bin/sh` for a path with a space and a quote
- [x] 2.2 A compose test that a shell-safe path is filled as written
- [x] 2.3 A compose test of slots after an escaped space, a line continuation, an empty slot and a here document, and inside a command substitution, backquotes and here document bodies
- [x] 2.4 Tests of here document delimiter slots, `<<''`, and command substitutions holding a case pattern, a comment or a here document
- [x] 2.5 Tests of cases that use `case` and `esac` as words, an empty case, and arithmetic holding a shift across a line break
- [x] 2.6 Tests of a quoted command substitution inside another and of redirections to and from a file named `case`
