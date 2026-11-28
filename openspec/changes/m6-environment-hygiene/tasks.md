## 1. Allowlists

- [x] 1.1 `src/runs/childEnv.ts`: `ENV_CHANNELS`, `BASE_ENV`, `DEFAULT_ENV_ALLOW`, `CHECK_DENIED_ENV`, `setEnvPolicy`/`resetEnvPolicy`/`envPolicy`, `allowedEnv`, `pickEnv`, `matchesAny`, `sshEnv`, loop settings (`envPolicyFromEnv`, `loopEnvPolicy`, `parseEnvList`); `childEnv` uses the verifier list and the deny list
- [x] 1.2 `src/config.ts`: `runner.env`, `verifier.env`, `git.env`, `git.sshKeyFile`, `git.knownHostsFile`; `src/main.ts` applies them once after resolution
- [x] 1.3 Spawn sites: `src/runner/subprocess.ts`, `src/workspace/git.ts` (`gitEnv`), `src/verify/verifier.ts` (`runCheck` through `childEnv`), `src/worker/loop.ts` (`agentEnv`, shim env), `src/worker/clone.ts` (`gitOut`), `src/worker/scripted.ts`
- [x] 1.4 `src/worker/loop.ts` and `src/verifier/loop.ts`: settings, entry applies the policy, `--help` text

## 2. Deployment

- [x] 2.1 `deploy/components/git-ssh` and `deploy/overlays/ssh-origin`: one key Secret per identity, mounted as files
- [x] 2.2 `deploy/README.md` "Git credentials"; README configuration notes

## 3. Tests

- [x] 3.1 `test/runs/env-allowlist.test.ts`: sentinel absent from agent, check, git and worker loop environments; configured names reach only their own channel; the check never gets model, operator or git credentials; `GIT_SSH_COMMAND` from the key file, also on an ssh fetch; malformed lists refused
- [x] 3.2 `test/host/deploy.test.ts`: the ssh-origin render with three identities
- [x] 3.3 Existing child environment tests updated for allowlists (`test/runs/child-env*.test.ts`, `test/slice/git-env.test.ts`)

## 4. Spec

- [x] 4.1 Deltas for agent-protocol, integration-pipeline, state-backend, cluster-runtime, worker-pool and verifier-pool; `openspec validate m6-environment-hygiene --strict`
