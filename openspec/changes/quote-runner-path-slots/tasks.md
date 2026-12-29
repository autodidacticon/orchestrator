## 1. Composition

- [x] 1.1 Add `ShellWord` slot values to `substitute`, escaped for the quoting context of each slot
- [x] 1.2 Give the fixed path slots, the work loop brief and agy's own slots as words
- [x] 1.3 Read escapes, line continuations, here documents and command substitutions, so a slot after or inside them gets the quotes the shell reads there

## 2. Verification

- [x] 2.1 Compose tests that run each runner kind's default template and quoted templates through `/bin/sh` for a path with a space and a quote
- [x] 2.2 A compose test that a shell-safe path is filled as written
- [x] 2.3 A compose test of slots after an escaped space, a line continuation, an empty slot and a here document, and inside a command substitution, backquotes and here document bodies
