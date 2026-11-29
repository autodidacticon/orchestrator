## 1. Texts

- [x] 1.1 Observe git's texts against local fake remotes (`evidence/observe.mjs`, output in `evidence/observed.txt`) and list the texts checked per host and transport in `proposal.md`, each marked observed or documented

## 2. Classifier

- [x] 2.1 `classifyFetchFailure` in `src/workspace/origin.ts` answers `refused` for repository-not-found and repository-does-not-exist texts (repository access denied was already refused); a timeout, an unresolved or unreachable host, and a missing local path stay `unreachable`

## 3. Tests

- [x] 3.1 Slice test: a fetch answered "Repository not found" counts against `git.pushRefusalLimit` and blocks as `pushRefused` with origin's text
- [x] 3.2 Slice tests: a closed port, an unresolved host and a timeout are each retried past `git.pushRefusalLimit` as `unreachable` and never block. `Origin.fetch` is tested against a fake http host (404 refused; closed port and timeout unreachable). Classifier cases cover every row of the texts table

## 4. Spec

- [x] 4.1 MODIFIED `integration-pipeline` "Fetch failures are classified": a not-found answer is a refusal, and a text the classifier does not know is unreachable and retried without a limit
