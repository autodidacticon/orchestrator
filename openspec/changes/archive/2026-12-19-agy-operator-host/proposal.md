## Why

Round-2 empirical probes on `agy` 1.5.13 (`2026-12-19-agy-probe-round-2`, `R2-N4-plugin-cli`, `R2-H1-host-plugin`, `R2-H2-worker-isolation`) verified the Antigravity plugin schema (`plugin.json`, `mcp_config.json` with `${PLUGIN_ROOT}` and `timeoutSeconds`, root `hooks.json` `SessionStart` protojson `injectSteps`, and strict folder-equals-skill-name discovery). Adding `hosts/agy/` (Track 1a) lets an Antigravity CLI or Antigravity 2.0 session import, run, monitor, and review orchestrated runs through `orchestrator_operator` while executing no work in the operator session (`this-session` Track 1b was pruned at Stop B).

## What Changes

- Create `hosts/agy/` operator host plugin:
  - `hosts/agy/plugin.json` (`name: "orchestrator-agy"`, `version` matching `package.json`, strict kebab-case validated by `agy plugin validate --strict`).
  - `hosts/agy/package.json` (`private: true`, pinning `@autodidacticon/orchestrator` at the published package version) and `hosts/agy/node_modules/` in `.gitignore`.
  - `hosts/agy/bin/orchestrator.mjs`: fourth copy of the dependency-free plugin launcher (`checkout` -> local `node_modules` -> `npx`) synchronized across peer hosts.
  - `hosts/agy/mcp_config.json`: registers `orchestrator_operator` via `node` + `["${PLUGIN_ROOT}/bin/orchestrator.mjs", "mcp"]` with `timeoutSeconds: 180` (`> WAIT_CAP_MS / 1000 + 30`).
  - `hosts/agy/hooks/session-start.mjs` (byte-identical across all four hosts), `hosts/agy/hooks/session-start-agy.mjs` (worker-gated wrapper emitting `{}` for worker launches and `{"injectSteps":[{"systemMessage":{"systemMessage":"..."}}]}` when runs need attention), and root `hosts/agy/hooks.json` (`SessionStart` with `timeout: 10`, declaring no `Stop` or session-end hook so attachments close only when stdio closes).
  - `hosts/agy/skills/orchestrator-{import,run,review,work}/SKILL.md` (plus `orchestrator-run/references/*.md`): folder names matching frontmatter `name` per `agy plugin validate --strict`; `orchestrator-{import,run,review}` held in lockstep with `hosts/codex/skills/{import,run,review}` via `call_mcp_tool` substitution and block-hash assertions, passing `repo` on every operator call; `orchestrator-work` guiding Track-2 shell `orchestrator-work --runner agy` execution.
- Add `test/host/agy-host.test.ts` and extend `test/host/ownership.test.ts`, `test/host/unmetered-skill.test.ts`, `test/host/exact-profile-policy.test.ts`, and `test/provider-profile-equivalence/task-6.1/contracts.test.ts` across all four hosts (`claude-code`, `codex`, `opencode`, `agy`).

## Capabilities

### Modified Capabilities
- `host-integration`: Add the `Antigravity host` requirement covering `hosts/agy/` plugin manifest, launcher, `mcp_config.json` timeout, worker-gated `SessionStart` hook (and absence of `Stop` release hooks), and `orchestrator-{import,run,review,work}` skill editions.

## Impact

- `hosts/agy/**`, `hosts/{claude-code,codex,opencode}/hooks/session-start.mjs`, `hosts/{codex,opencode}/bin/orchestrator.mjs`, `.gitignore`
- `test/host/{agy-host,ownership,unmetered-skill,exact-profile-policy}.test.ts`, `test/provider-profile-equivalence/task-6.1/contracts.test.ts`
