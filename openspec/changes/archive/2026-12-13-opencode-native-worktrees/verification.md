# OpenCode native worker verification

The installed OpenCode 1.18.30 stock TUI attached to an already-open parent before dispatch. The test invoked the native run tool, imported its graph into a disposable daemon and used a local streaming provider. Task B depended on verified task A.

The stock leader + Down shortcut opened a child transcript containing the final report. Both children ran `pwd` through OpenCode's shell tool. Each integrated sentinel contained its own daemon-assigned worktree path. Both child sessions had the bound root parent. The provider received four worker requests (one tool call and one final answer per child), all with the requested high effort. It received zero parent requests. The daemon accepted both reports and both child-bound usage records.

Reproduce on a checkout containing the shared native attachment and receipt APIs with `python3 test/fixtures/opencode/native/stock_tui.py`. The fixture creates and removes its repository, daemon home and OpenCode directories.

`test/host/opencode-native.test.ts` exercises duplicate offers, stale child transcripts, cancellation and version refusal before attachment. OpenCode 2.4.3 is refused because direct child completion can wake the parent and quiet one-shot automation inherits the parent directory.
