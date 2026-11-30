## 1. Work loop

- [x] 1.1 `hosts/codex/bin/work.mjs` `authHeaders(route, env)`: the worker token on `GET /v1/status` when set, else the operator token; the event stream keeps the operator token
- [x] 1.2 `ownershipOf` and `ownership()`: `held`, `gone` or `unknown`, retried three times (`OWNERSHIP_READS`, `OWNERSHIP_BACKOFF_MS`)
- [x] 1.3 `work()`: an unknown launch is released and the answer settles it (200 held, 409 gone, else `unconfirmed`); the usage post and release never throw
- [x] 1.4 `afterClaim`: never run a launch id twice (`repeated`, released with keep); back off after `unconfirmed` or `repeated`
- [x] 1.5 Idle: `waitForWork` falls back to `--poll-ms` after a 401 or 403 from `/v1/events` (logged once); an unreadable idle status waits `--poll-ms`; a claim answered 400 or 401 stops the loop

## 2. Tests and docs

- [x] 2.1 `test/host/work-auth.test.ts`: units, plus the real loop against a daemon with tokens: worker token only, stale and missing operator token, no report, startup failure, idle wait, status and release failures through a proxy, token-free, and the negotiated Codex path
- [x] 2.2 `README.md` and `docs/claims-preview.md`: the work loop's credentials
- [x] 2.3 `evidence/gh-244.md`: the results for the next M6 review
