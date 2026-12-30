## 1. Daemon

- [x] 1.1 Add `needsPrerequisite`, the `prerequisiteFound` transition and the `dependency` proposal kind with its edge
- [x] 1.2 Add the `prerequisite` operation: validate, seal, block, carry the sealed commit, propose the edge
- [x] 1.3 Accept a dependency proposal into the graph and unblock the task; reject leaves it blocked

## 2. Tools

- [x] 2.1 Add the `prerequisite` shim tool (sealing a remote launch's pushed tip) and `launch_prerequisite`, and name the operation in the brief

## 3. Tests

- [x] 3.1 Slice tests: refusals, kept work, freed capacity and scope, replay, accept, resume from the branch, outside issue, reject

## 4. Review fixes

- [x] 4.1 One shared request shape; replay of the stored acknowledgement; retained checkpoint; proposal-bound block
- [x] 4.2 Staged, serialized, identity-checked dependency acceptance carried through tracker imports
- [x] 4.3 Teach every worker surface and host skill; keep a remote carried diff across a fresh clone
- [x] 4.4 Fence the answer route, preserve accepted edges across refreshes, serialize remote terminal calls, and list accepted outside issues in the regular tracker refresh
- [x] 4.5 Adopt the graph snapshot, the approval, the import event and the release in one transaction; finish an interrupted accept before any other graph write and refuse an abandoned candidate at adoption; retry a failed adoption on the next load; free the checkpoint after a refused seal
