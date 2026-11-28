## 1. Overlay

- [x] 1.1 `deploy/overlays/github`: base, `components/git-ssh`, its own `orchestrator.yaml` (`runner.access: remote`, `verifier.mode: remote`, `git.originUrl`), and `REPO_URL` equal to `git.originUrl`
- [x] 1.2 `deploy/overlays/github/known_hosts`: GitHub's public host keys, checked against `https://api.github.com/meta`
- [x] 1.3 `test/host/deploy.test.ts`: Secrets referenced and not rendered, the config against the base, one URL, no private key

## 2. Smoke

- [x] 2.1 `deploy/smoke.sh`: `origin_launch_branches` and `origin_trailer_commits` after block B, read with `git ls-remote origin` in the daemon container
- [x] 2.2 `--origin <git url>` with `origin_scratch` and `origin_reachable`; `ORIGIN_TASKS` and `ORIGIN_BRANCH`; argument refusals
- [x] 2.3 `test/host/smoke.test.ts`: dry-run order, arguments, and `--origin` run for real against local bare repositories (pass, no branch, no trailer, no launch trailer, unreadable, no branch, scratch removed)

## 3. Notes and checks

- [x] 3.1 `deploy/README.md`: "A GitHub origin" (setup, Secrets, host keys, branch protection) and the smoke test's M6 checks and `--origin`
- [x] 3.2 `openspec validate m6-github-origin --strict`
- [x] 3.3 `npm run typecheck`, `npm test` and `bash deploy/smoke.sh --fresh`
