# Tasks

## 1. Import ownership

- [x] 1.1 Add normalized assignees and tracker identity, preserve ownership in payloads, and exclude other owners; verify mapping cases for all three backends and malformed identity data.

## 2. Durable assignment before launch

- [x] 2.1 Add assignment requests, admission gating, status/work discovery, recovery and acknowledgement validation; verify pending, success, conflict, retry, obsolete request and legacy behavior with loop and API tests.
- [x] 2.2 Exercise durable assignment through the fake tracker and daemon restart, including failure and duplicate acknowledgement; verify on SQLite and journal stores.

## 3. Host integrations and documentation

- [x] 3.1 Update all host import/run skills for connected-account resolution, ownership preservation, read-before-write and verification in Linear/Jira/GitHub; verify host coverage and document the API and concurrency limits in README.

## 4. Integrated validation

- [x] 4.1 Run typecheck, relevant regression tests, build and strict OpenSpec validation; review the diff and record any validation limitations.
