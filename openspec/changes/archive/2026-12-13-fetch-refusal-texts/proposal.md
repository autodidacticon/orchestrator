## Why

The review of CLOUD-M2 v4 (ORC-107, GitHub #107) found by reading the code that `classifyFetchFailure` only knows the texts of a refused credential (authentication failed, permission denied, HTTP 401 or 403, no credential prompt). Some hosts answer a credential that lacks access as if the repository did not exist. GitHub, for example, answers `remote: Repository not found.` and `fatal: repository '...' not found`. That text fell through to `unreachable`, so the fetch was retried without end. #97 had removed that behaviour only for the texts it knew. A repository that was deleted or renamed gives the same text.

## What Changes

- `src/workspace/origin.ts`: `classifyFetchFailure` also answers `refused` for an answer that the repository was not found or cannot be accessed:
  - `Repository not found`;
  - `fatal: repository '<url>' not found`, which is git's own text for an HTTP 404;
  - GitLab's `could not be found or you don't have permission to view it`;
  - `repository does not exist`.

  Bitbucket's `repository access denied` was already refused, through the existing `access denied` text.
- The rule for any other text is unchanged and is now stated in the spec: it is `unreachable` and retried without a limit, because a network failure must not block a task. This change names more refusals. It does not bound a failure that repeats with the same text, because a repeated DNS or connection failure would then block the task.
- The classifier still never reads these texts as refusals:
  - `does not appear to be a git repository`. Git prints it for a local path that is missing, and a plain ssh git server (`git-upload-pack` with no host layer) prints it for a missing repository too. It stays unreachable by choice: the text is also what a mistyped or not yet created path gives. Treating it as a refusal would block tasks the operator can fix by restoring the path, which the existing ORC-97 test does by renaming the bare repository back;
  - `Could not read from remote repository` and its hint `make sure ... the repository exists`, which git prints after an ssh connection failure as well;
  - `Could not resolve host`, `Failed to connect`, `Connection refused`, `Connection timed out`.
- The same classifier is used by `Origin.fetchRef`, `fetchVerifyRef`, the `ls-remote` lookups and `src/verify/remote.ts`, so those paths now treat a not-found answer as refused too. The remote workspace (`src/workspace/remote-workspace.ts`) answers `originRefused` for it instead of `originUnreachable`. Startup recovery (`landedOnOrigin` in `src/launch/recovery.ts`) does not read the kind: every failed fetch there is still unreachable, and the job stays deferred.
- `originFailed` in `src/verify/remote.ts` classifies a remote verifier's whole `originFailed` output, which is the verifier's git output for origin, not the check command's output. That output naming a missing repository is now a refusal. This was already the case for the texts #97 named. The file is outside this change's scope and is not edited.

## Texts checked

Each row says where the text came from:

- **observed**: printed by git 2.55.0 on this machine against a local fake remote, `LC_ALL=C`, `GIT_TERMINAL_PROMPT=0`. The script is `evidence/observe.mjs` and its output is `evidence/observed.txt`.
- **documented**: taken from the host's documentation and issue reports, as recalled. Not reproduced against the host in this change: web access was not available, and real repository access was not to be changed.

| Host | Transport | Text | Source | Class |
|---|---|---|---|---|
| any (git client) | https, HTTP 404 with a text body | `remote: Repository not found.` then `fatal: repository '<url>/' not found` | observed (fake server returning 404 with body `Repository not found.`) | refused (new) |
| any (git client) | https, HTTP 401, prompts off | `fatal: could not read Username for '<url>': terminal prompts disabled` | observed | refused (already) |
| any (git client) | https, HTTP 403 | `fatal: unable to access '<url>/': The requested URL returned error: 403` | observed | refused (already) |
| any (git client) | https, closed port | `fatal: unable to access '<url>/': Failed to connect to 127.0.0.1 port 1 ...: Couldn't connect to server` | observed | unreachable |
| any (git client) | local path, missing | `fatal: '<path>' does not appear to be a git repository` / `fatal: Could not read from remote repository.` / `Please make sure you have the correct access rights and the repository exists.` | observed | unreachable |
| any (git client) | https, unknown host | `fatal: unable to access '<url>/': Could not resolve host: <host>` | documented (git/curl text; already in the ORC-97 test) | unreachable |
| any (git client) | ssh, connection refused or timed out | `ssh: connect to host <host> port 22: Connection refused` (or `Connection timed out`) / `fatal: Could not read from remote repository.` | documented (OpenSSH text) | unreachable |
| GitHub | https | `remote: Repository not found.` / `fatal: repository 'https://github.com/<o>/<r>.git/' not found` | documented (GitHub docs, "Error: Repository not found"; the issue's facts) | refused (new) |
| GitHub | ssh | `ERROR: Repository not found.` / `fatal: Could not read from remote repository.` | documented (GitHub docs, "Error: Repository not found") | refused (new) |
| GitHub | ssh, key refused | `git@github.com: Permission denied (publickey).` | documented (GitHub docs, "Error: Permission denied (publickey)") | refused (already) |
| GitLab | https | `remote: The project you were looking for could not be found or you don't have permission to view it.` / `fatal: repository '<url>/' not found` | documented (GitLab issue reports) | refused (new) |
| GitLab | ssh | `remote: The project you were looking for could not be found or you don't have permission to view it.` (inside a banner of `remote:` lines) / `fatal: Could not read from remote repository.` | documented (GitLab issue reports) | refused (new) |
| Gitea | https | an HTTP 404, so git's `fatal: repository '<url>/' not found` (and `remote: ...` when the body is text) | documented (Gitea answers 404); git's text observed above | refused (new) |
| Gitea | ssh | `Gitea: ... repository does not exist ...` | documented (Gitea issue reports; exact wording varies by version and is not verified) | refused (new) when it holds `repository does not exist` |
| Bitbucket Cloud | https | `remote: Repository not found` / `fatal: repository '<url>/' not found` | documented (Atlassian community answers) | refused (new) |
| Bitbucket Cloud | ssh, missing repository | `repository does not exist.` (older servers prefix `conq: `) / `fatal: Could not read from remote repository.` | documented (Atlassian community answers) | refused (new) |
| Bitbucket Cloud | ssh, no access | `repository access denied.` (older servers prefix `conq: `) | documented (Atlassian community answers) | refused (already, as `access denied`) |
| plain ssh git server | ssh, missing repository | `fatal: '<path>' does not appear to be a git repository` / `fatal: Could not read from remote repository.` | documented (git-upload-pack text; the same text was observed for a local path) | unreachable (by choice, see above) |

A text not in this table, such as a localized message or a host that phrases a refusal some other way, stays `unreachable`. Origin reads git under `LC_ALL=C`, so git's own texts are in English. A host's `remote:` lines are whatever the host sends.

## Capabilities

### New Capabilities

### Modified Capabilities
- `integration-pipeline`: MODIFIED "Fetch failures are classified". It now counts a repository-not-found answer as a refusal and states the rule for a text the classifier does not know.

## Impact

- `src/workspace/origin.ts` (the classifier and its comment).
- Tests in `test/slice/origin-failures.test.ts`:
  - a slice test: every fetch is answered with GitHub's not-found text, and the task blocks as `pushRefused` at `git.pushRefusalLimit` with that text;
  - classifier cases for every row of the table;
  - an `Origin.fetch` against a local fake HTTP server that answers 404, then against a closed port. The not-found fetch is refused, and the closed port is unreachable;
  - slice tests: a fetch to a closed port, a fetch that cannot resolve the host (an `uploadpack` fixture printing curl's text), and a fetch that times out (a stalled `uploadpack` and a 300 ms `git.remoteTimeoutMs`) are each retried past the limit as unreachable and never block. The last two publish once origin answers again.
- The existing timeout and missing-local-path tests are unchanged.
- No change to `src/verify/verifier.ts` or `src/verify/push-retry.ts`: the refused and unreachable paths there already do what the spec asks.
