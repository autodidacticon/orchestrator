## 1. Host Package, Manifest, Launcher, MCP & Hooks

- [x] 1.1 Add `hosts/agy/node_modules/` to `.gitignore`, create `hosts/agy/plugin.json` and `hosts/agy/package.json`
- [x] 1.2 Add byte-synchronized `hosts/agy/bin/orchestrator.mjs` and `hosts/agy/hooks/session-start.mjs`, plus `hosts/agy/hooks/session-start-agy.mjs`, `hosts/agy/mcp_config.json`, and `hosts/agy/hooks.json`

## 2. Skills (`orchestrator-import`, `orchestrator-run`, `orchestrator-review`, `orchestrator-work`)

- [x] 2.1 Create `hosts/agy/skills/orchestrator-{import,run,review}/SKILL.md` (and `orchestrator-run/references/*.md`) as Codex editions with `call_mcp_tool` substitution and `repo` on every operator call
- [x] 2.2 Create `hosts/agy/skills/orchestrator-work/SKILL.md` documenting Track-2 `orchestrator-work --runner agy` shell execution and why `this-session` is unsupported

## 3. Host Tests & Validation

- [x] 3.1 Add `test/host/agy-host.test.ts` (manifest, `agy plugin validate --strict`, launcher without `orchestrator` on `PATH`, `mcp_config.json` `timeoutSeconds >= 180`, no `Stop` hook, worker-gated `session-start-agy.mjs`, and skill block hashes) and extend `test/host/{ownership,unmetered-skill,exact-profile-policy}.test.ts` and `test/provider-profile-equivalence/task-6.1/contracts.test.ts`
- [x] 3.2 Pass `openspec validate agy-operator-host --strict`, `test/host/openspec-strict`, `guardrails.py --stage fast`, and `.agents/bin/verify --full --all`
