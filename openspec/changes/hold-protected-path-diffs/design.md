## Decisions

- The match runs in `publishVerified`, after the check and before the squash, because the in-process and the remote verifier both publish there and the check has already passed: a red job fails as before and is never held.
- A held job keeps `held: { holdId, files, head, rebasedSha, fingerprint }` on its row; the fingerprint covers each protected change's path, kind, modes and objects. Accepting sets `held.accepted` and puts the job back in the queue. When the head is unchanged, in either verifier mode, the run squashes the stored verified commit with no second check; when it moved, or the commit is gone, the full rebase and check run, and the job holds again unless the protected changes match the fingerprint the operator accepted.
- A rename counts as the deletion of the old path, so moving a protected file away holds the job.
- A rejection fails the job with `failureKind` `heldRejected`; the tick fails the task with the operator's reason as message and output, and the retry's brief names the failed branch as for a failed check.
- Globs reuse the scope matcher, so a glob naming a directory covers the files beneath it.
- An unreadable diff fails the job, so a failed git read never reads as no change.
- A hold is recorded, listed and decided only for the task's current submission; a hold that arrives after a cancel or a reopen is discarded.
- One sweep per tick deletes the ref of every job that has ended, after the ending is durable; a held, queued or running job keeps its ref.
- A held job is a wait for the operator: status and work verdicts count it as human, never as verification, and the daemon may go idle.
- Each hold gets a new `holdId`, shown in `heldForAccept`; accept and reject name it and answer 409 when it is not the task's current hold, so a late answer never reaches a replacement hold. Both routes always use the `credentialed` route class, whatever the current list: the operator token is required even when no tokens are configured and for a hold persisted before the list was emptied, so a local process without the credential cannot decide.
