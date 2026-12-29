## Decisions

- A slot value is either a string, pasted as written, or a `ShellWord`, escaped by `substitute`. The type says which, so a runner cannot quote a fragment such as the allow list or the Codex overrides by mistake, and a path cannot be pasted raw.
- `substitute` reads the template's quoting as POSIX sh does (single quotes, double quotes, backslash escapes and `#` comments) and escapes each word for the state at its slot. The alternatives were to single-quote every path slot, which hands a template that writes `"{brief}"` literal quote characters, and a second slot spelling such as `{brief:q}`, which leaves every existing unquoted template broken under a spaced path.
- Unquoted, a word is left as written when every character is in Python `shlex.quote`'s safe set. Ordinary paths, and every test and log line that shows a composed command, keep their text.
- The escaping is POSIX, so it holds for bash in sh mode (macOS) and dash (Debian and Ubuntu `/bin/sh`).
