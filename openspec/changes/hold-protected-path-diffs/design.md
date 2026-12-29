## Decisions

- The match runs in `publishVerified`, after the check and before the squash, because the in-process and the remote verifier both publish there and the check has already passed: a red job fails as before and is never held.
- A held job keeps `held: { files, head, rebasedSha }` on its row. Accepting sets `held.accepted` and puts the job back in the queue. When the head is unchanged the run squashes the stored verified commit with no second check; when it moved, or the commit is gone, the full rebase and check run, and only files outside the accepted list can hold the job again.
- A rename counts as the deletion of the old path, so moving a protected file away holds the job.
- A rejection fails the job with `failureKind` `heldRejected`; the tick fails the task with the operator's reason as message and output, and the retry's brief names the failed branch as for a failed check.
- Globs reuse the scope matcher, so a glob naming a directory covers the files beneath it.
