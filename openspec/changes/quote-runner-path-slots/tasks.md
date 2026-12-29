## 1. Composition

- [x] 1.1 Add `ShellWord` slot values to `substitute`, escaped for the quoting context of each slot
- [x] 1.2 Give the fixed path slots, the work loop brief and agy's own slots as words
- [x] 1.3 Find each slot's quoting context with mvdan/sh's parser (`sh-syntax`), read as POSIX sh and then bash, and fill every value as written when neither reading parses
- [x] 1.4 Fill a slot in a comment, in a here document delimiter or across words as written, and escape one in a here document body for its delimiter
- [x] 1.5 Keep the check command's allow rule splitter as it was
- [x] 1.6 Parse with a literal stand-in for each word slot, escape a `${...}` word inside double quotes or a here document for both bash 3.2 and dash, and read `$'...'` as `/bin/sh` reads it

## 2. Verification

- [x] 2.1 Compose tests that run each runner kind's default template and quoted templates through `/bin/sh` for a path with a space and a quote
- [x] 2.2 A compose test that a shell-safe path is filled as written
- [x] 2.3 A compose test of slots after an escaped space, a line continuation, an empty slot and a here document, and inside a command substitution, backquotes and here document bodies
- [x] 2.4 Tests of here document delimiter slots, `<<''`, a delimiter continued onto the next line, and command substitutions holding a case pattern, a comment or a here document
- [x] 2.5 Tests of cases that use `case` and `esac` as words, an empty case, and arithmetic holding a shift across a line break
- [x] 2.6 Tests of a quoted command substitution inside another, redirections to and from a file named `case`, a `#` in a parameter default, text that is not ASCII, bash-only syntax and a template neither shell reads
- [x] 2.7 Tests of slots in a `${...}` default bare, in double quotes, in single quotes inside double quotes and in a here document, with its variable unset and set and a path holding `}`, and of a slot in `$'...'`, under `/bin/sh` and dash
