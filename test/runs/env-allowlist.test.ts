/**
 * Credential and environment hygiene (GH-36): spawned agents, check and prepare commands, git subprocesses and the
 * worker and verifier loops' children take only allowlisted variables from the parent environment. An unrelated
 * sentinel secret never reaches them; the built-in lists and the configured `runner.env`, `verifier.env` and
 * `git.env` names do; the check never gets a model API, operator or git credential; git authenticates with a
 * mounted key through `GIT_SSH_COMMAND`. See openspec/changes/archive/2026-12-13-m6-environment-hygiene.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { configSchema } from '../../src/config.js';
import {
  AGENT_ENV,
  AGY_AGENT_ENV,
  allowedEnv,
  CHECK_DENIED_ENV,
  childEnv,
  clearWithheldStoreUrls,
  DEFAULT_ENV_ALLOW,
  envPolicyFromEnv,
  matchesAny,
  resetEnvPolicy,
  setEnvPolicy,
  setStoreWithholding,
  sshEnv,
} from '../../src/runs/childEnv.js';
import { SubprocessRunner } from '../../src/runner/subprocess.js';
import type { Launch } from '../../src/state/store.js';
import { verifierSettings } from '../../src/verifier/loop.js';
import { runCheck } from '../../src/verify/verifier.js';
import { gitOut } from '../../src/worker/clone.js';
import { agentEnv, workerSettings } from '../../src/worker/loop.js';
import { git } from '../../src/workspace/git.js';
import { makeRepo } from '../slice/harness.js';

/** An unrelated secret the daemon (or a loop) holds: no child may see it. */
const SENTINEL = 'ORCH_TEST_SENTINEL_SECRET';
const SENTINEL_VALUE = 'sentinel-Vq8-do-not-leak';
const SET: Record<string, string> = {
  [SENTINEL]: SENTINEL_VALUE,
  AWS_SECRET_ACCESS_KEY: 'aws-Zt3-secret',
  GH_TOKEN: 'gh-Rr5-operator-token',
  ANTHROPIC_API_KEY: 'sk-ant-Mm2-model-key',
  OPENAI_API_KEY: 'sk-openai-Pp1-model-key',
  ORCH_TEST_RUNNER_ONLY: 'runner-ok',
  ORCH_TEST_CHECK_ONLY: 'check-ok',
  ORCH_TEST_GIT_ONLY: 'git-ok',
  GIT_SSH_COMMAND: 'ssh -i /from/parent',
  GIT_AUTHOR_NAME: 'Parent Author',
};

let tmp: string | undefined;
let saved: Record<string, string | undefined> = {};

beforeEach(() => {
  saved = Object.fromEntries(Object.keys(SET).map((k) => [k, process.env[k]]));
  Object.assign(process.env, SET);
});

afterEach(() => {
  for (const k of Object.keys(SET)) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  resetEnvPolicy();
  clearWithheldStoreUrls();
  if (tmp) rmSync(tmp, { recursive: true, force: true });
  tmp = undefined;
});

const lines = (text: string) => text.split('\n');
const has = (text: string, name: string) => lines(text).some((l) => l.startsWith(`${name}=`));

function expectNoSecrets(text: string, label: string): void {
  expect(text, label).not.toContain(SENTINEL_VALUE);
  expect(has(text, SENTINEL), label).toBe(false);
  expect(text, label).not.toContain('aws-Zt3-secret');
  expect(text, label).not.toContain('gh-Rr5-operator-token');
}

describe('allowlists by channel', () => {
  it('each channel keeps PATH and HOME and drops the sentinel, an AWS key and an operator token', () => {
    for (const ch of ['runner', 'verifier', 'git'] as const) {
      const env = allowedEnv(ch);
      expect(env['PATH'], ch).toBe(process.env['PATH']);
      expect(env['HOME'], ch).toBe(process.env['HOME']);
      expect(env[SENTINEL], ch).toBeUndefined();
      expect(env['AWS_SECRET_ACCESS_KEY'], ch).toBeUndefined();
      expect(env['GH_TOKEN'], ch).toBeUndefined();
    }
  });

  it('model credentials reach agents only; the git transport pointer reaches git only', () => {
    expect(allowedEnv('runner')['ANTHROPIC_API_KEY']).toBe('sk-ant-Mm2-model-key');
    expect(allowedEnv('runner')['OPENAI_API_KEY']).toBe('sk-openai-Pp1-model-key');
    expect(allowedEnv('verifier')['ANTHROPIC_API_KEY']).toBeUndefined();
    expect(allowedEnv('git')['ANTHROPIC_API_KEY']).toBeUndefined();
    expect(allowedEnv('git')['GIT_SSH_COMMAND']).toBe('ssh -i /from/parent');
    expect(allowedEnv('runner')['GIT_SSH_COMMAND']).toBeUndefined();
    expect(allowedEnv('verifier')['GIT_SSH_COMMAND']).toBeUndefined();
    // The git identity reaches all three.
    for (const ch of ['runner', 'verifier', 'git'] as const) expect(allowedEnv(ch)['GIT_AUTHOR_NAME'], ch).toBe('Parent Author');
  });

  it('a configured name reaches only its own channel', () => {
    setEnvPolicy({ runner: ['ORCH_TEST_RUNNER_ONLY'], verifier: ['ORCH_TEST_CHECK_ONLY'], git: ['ORCH_TEST_GIT_ONLY'] });
    expect(allowedEnv('runner')).toMatchObject({ ORCH_TEST_RUNNER_ONLY: 'runner-ok' });
    expect(allowedEnv('runner')['ORCH_TEST_CHECK_ONLY']).toBeUndefined();
    expect(allowedEnv('verifier')).toMatchObject({ ORCH_TEST_CHECK_ONLY: 'check-ok' });
    expect(allowedEnv('verifier')['ORCH_TEST_GIT_ONLY']).toBeUndefined();
    expect(allowedEnv('git')).toMatchObject({ ORCH_TEST_GIT_ONLY: 'git-ok' });
    expect(allowedEnv('git')['ORCH_TEST_RUNNER_ONLY']).toBeUndefined();
  });

  it('the check never gets a model, operator or git credential, even when verifier.env names it or a wildcard matches it', () => {
    setEnvPolicy({ verifier: ['ANTHROPIC_API_KEY', 'OPENAI_*', 'GH_TOKEN', 'GIT_SSH_COMMAND', 'AWS_*', 'ORCH_TEST_*'] });
    const env = childEnv('/tmp/data', { ANTHROPIC_API_KEY: 'from-extra' });
    for (const k of ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GH_TOKEN', 'GIT_SSH_COMMAND', 'AWS_SECRET_ACCESS_KEY']) expect(env[k], k).toBeUndefined();
    expect(env['ORCH_TEST_CHECK_ONLY']).toBe('check-ok');
    expect(env[SENTINEL]).toBeUndefined();
    expect(env['ORCH_HOME']).toBe(path.join('/tmp/data', 'child-home'));
    // The wildcard ORCH_TEST_* passed the names it matches, but the sentinel ends in _SECRET: denied for the check.
    expect(env['ORCH_TEST_RUNNER_ONLY']).toBe('runner-ok');
  });

  it('every built-in runner and git name is outside the check deny list only when it is no credential', () => {
    for (const p of DEFAULT_ENV_ALLOW.verifier) expect(matchesAny(p.replace('*', 'X'), CHECK_DENIED_ENV), p).toBe(false);
    expect(matchesAny('NPM_TOKEN', CHECK_DENIED_ENV)).toBe(true);
    expect(matchesAny('STRIPE_API_KEY', CHECK_DENIED_ENV)).toBe(true);
    expect(matchesAny('AGY_ACCOUNT', CHECK_DENIED_ENV)).toBe(true);
    expect(matchesAny('AGY_ANY_OTHER', CHECK_DENIED_ENV)).toBe(true);
    expect(matchesAny('ANTIGRAVITY_PROJECT_ID', CHECK_DENIED_ENV)).toBe(true);
    expect(matchesAny('ANTIGRAVITY_RANDOM', CHECK_DENIED_ENV)).toBe(true);
    expect(matchesAny('GEMINI_API_KEY', CHECK_DENIED_ENV)).toBe(true);
    expect(matchesAny('PATH', CHECK_DENIED_ENV)).toBe(false);
  });

  it('agy agent environment lists only exact probed variable names with no AGY_* or ANTIGRAVITY_* wildcard', () => {
    expect(AGY_AGENT_ENV).toEqual([
      'AGY_CLI_DISABLE_AUTO_UPDATE',
      'AGY_ACCOUNT',
      'AGY_ADC_AUTH',
      'AGY_LLM_GATEWAY_MODELS',
      'ANTIGRAVITY_PROJECT_ID',
      'ANTIGRAVITY_CONFIG_REL_DIR',
      'ANTIGRAVITY_EXECUTABLE_DATA_DIR',
      'GEMINI_API_KEY',
    ]);
    for (const entry of AGY_AGENT_ENV) expect(entry).not.toContain('*');
    expect(AGENT_ENV).not.toContain('AGY_*');
    expect(AGENT_ENV).not.toContain('ANTIGRAVITY_*');
    expect(matchesAny('AGY_RANDOM_VAR', AGENT_ENV)).toBe(false);
    expect(matchesAny('ANTIGRAVITY_RANDOM_VAR', AGENT_ENV)).toBe(false);
    expect(matchesAny('AGY_ACCOUNT', AGENT_ENV)).toBe(true);
    expect(matchesAny('ANTIGRAVITY_PROJECT_ID', AGENT_ENV)).toBe(true);
  });

  it('withholding still removes an allowlisted store variable on a daemon that withholds', () => {
    process.env['DATABASE_URL'] = 'postgres://u:pw@h/db';
    try {
      setEnvPolicy({ runner: ['DATABASE_URL'], verifier: ['DATABASE_URL'], git: ['DATABASE_URL'] });
      expect(childEnv('/tmp/data')['DATABASE_URL']).toBeUndefined();
      setStoreWithholding(false);
      expect(childEnv('/tmp/data')['DATABASE_URL']).toBe('postgres://u:pw@h/db');
    } finally {
      delete process.env['DATABASE_URL'];
    }
  });

  it('refuses an entry that is not a name or pattern, in the config file and in a loop setting', () => {
    expect(() => setEnvPolicy({ runner: ['BAD NAME'] })).toThrow(/runner\.env/);
    expect(configSchema.safeParse({ runner: { env: ['OK_*'] }, verifier: { env: ['A'] }, git: { env: ['B'], sshKeyFile: '/k' } }).success).toBe(true);
    const bad = configSchema.safeParse({ verifier: { env: ['$(rm -rf /)'] } });
    expect(bad.success).toBe(false);
    expect(JSON.stringify(bad.error?.issues)).toContain('verifier.env');
    expect(() => envPolicyFromEnv({ ORCH_GIT_ENV: 'A,B=c' })).toThrow(/ORCH_GIT_ENV/);
    expect(envPolicyFromEnv({ ORCH_RUNNER_ENV: 'A, B  C', ORCH_GIT_SSH_KEY_FILE: ' /k ' })).toEqual({ runner: ['A', 'B', 'C'], verifier: [], git: [], sshKeyFile: '/k', knownHostsFile: undefined });
  });
});

describe('spawned children print their environment', () => {
  const launchAt = (worktree: string): Launch => ({ launchId: 'L1', taskId: 'T1', attempt: 1, launchNo: 1, status: 'live', token: 'tok', branch: 'task/T1/l1', worktree, baseSha: 's', graphRev: 'r', createdAt: 1 });

  it('a spawned agent gets the runner list, the configured runner.env names and its launch variables, and not the sentinel', async () => {
    tmp = mkdtempSync(path.join(tmpdir(), 'gh36-agent-'));
    setEnvPolicy({ runner: ['ORCH_TEST_RUNNER_ONLY'] });
    const out = path.join(tmp, 'agent.env');
    const runner = new SubprocessRunner({ command: `env > '${out}'`, logDir: path.join(tmp, 'logs') });
    await runner.spawn(launchAt(tmp), { ORCH_LAUNCH_ID: 'L1', ORCH_TOKEN: 'tok' });
    await waitForFile(out);
    const text = readFileSync(out, 'utf8');
    expectNoSecrets(text, 'agent');
    expect(text).toMatch(/^ORCH_TEST_RUNNER_ONLY=runner-ok$/m);
    expect(text).toMatch(/^ANTHROPIC_API_KEY=sk-ant-Mm2-model-key$/m);
    expect(text).toMatch(/^ORCH_LAUNCH_ID=L1$/m);
    expect(has(text, 'ORCH_TEST_CHECK_ONLY')).toBe(false);
    expect(has(text, 'GIT_SSH_COMMAND')).toBe(false);
    expect(has(text, 'PATH')).toBe(true);
  });

  it('a check command gets the verifier list and verifier.env, and no model, operator or git credential', async () => {
    tmp = mkdtempSync(path.join(tmpdir(), 'gh36-check-'));
    setEnvPolicy({ runner: ['ORCH_TEST_RUNNER_ONLY'], verifier: ['ORCH_TEST_CHECK_ONLY'] });
    const r = await runCheck('env', tmp, 30_000, 1 << 20, tmp);
    expect(r.code).toBe(0);
    expectNoSecrets(r.output, 'check');
    expect(r.output).toMatch(/^ORCH_TEST_CHECK_ONLY=check-ok$/m);
    for (const k of ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GIT_SSH_COMMAND', 'ORCH_TEST_RUNNER_ONLY']) expect(has(r.output, k), k).toBe(false);
    expect(r.output).toMatch(/^ORCH_HOME=.*child-home$/m);
  });

  it('git and a hook it runs get the git list, git.env and the mounted key as GIT_SSH_COMMAND, and nothing else', async () => {
    tmp = mkdtempSync(path.join(tmpdir(), 'gh36-git-'));
    const repo = makeRepo(tmp);
    const key = path.join(tmp, 'id_ed25519');
    const known = path.join(tmp, "known hosts'x");
    writeFileSync(key, 'not a real key\n');
    setEnvPolicy({ git: ['ORCH_TEST_GIT_ONLY'], sshKeyFile: key, knownHostsFile: known });
    const r = await git(repo, ['-c', 'alias.penv=!env', 'penv']);
    expectNoSecrets(r.stdout, 'git');
    expect(r.stdout).toMatch(/^ORCH_TEST_GIT_ONLY=git-ok$/m);
    for (const k of ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'ORCH_TEST_RUNNER_ONLY', 'ORCH_TEST_CHECK_ONLY']) expect(has(r.stdout, k), k).toBe(false);
    // The key is named, never its contents; the mounted key wins over the parent's GIT_SSH_COMMAND.
    const ssh = sshEnv()['GIT_SSH_COMMAND'] as string;
    expect(ssh).toBe(`ssh -i '${key}' -o IdentitiesOnly=yes -o UserKnownHostsFile='${known.replace(/'/g, `'\\''`)}' -o StrictHostKeyChecking=yes`);
    expect(lines(r.stdout).filter((l) => l.startsWith('GIT_SSH_COMMAND='))).toEqual([`GIT_SSH_COMMAND=${ssh}`]);
    expect(r.stdout).not.toContain('not a real key');
    // The bounded path (remote commands) builds the same environment.
    const bounded = await git(repo, ['-c', 'alias.penv=!env', 'penv'], { timeoutMs: 30_000 });
    expect(has(bounded.stdout, SENTINEL)).toBe(false);
    expect(bounded.stdout).toContain(`GIT_SSH_COMMAND=${ssh}`);
  });

  it('git authenticates through GIT_SSH_COMMAND: a fetch from an ssh origin runs the command naming the mounted key', async () => {
    tmp = mkdtempSync(path.join(tmpdir(), 'gh36-ssh-'));
    const repo = makeRepo(tmp);
    const key = path.join(tmp, 'deploy-key');
    writeFileSync(key, 'not a real key\n');
    setEnvPolicy({ sshKeyFile: key });
    // A stand-in ssh on PATH records its arguments and fails, as a refused connection would.
    const bin = path.join(tmp, 'bin');
    const record = path.join(tmp, 'ssh-args.txt');
    mkdirSync(bin);
    writeFileSync(path.join(bin, 'ssh'), `#!/bin/sh\necho "$@" > '${record}'\nexit 255\n`, { mode: 0o755 });
    const savedPath = process.env['PATH'];
    process.env['PATH'] = `${bin}${path.delimiter}${savedPath ?? ''}`;
    try {
      const r = await git(repo, ['fetch', 'git@origin.example:org/repo.git'], { allowFail: true, timeoutMs: 30_000 });
      expect(r.code).not.toBe(0);
    } finally {
      process.env['PATH'] = savedPath;
    }
    const args = readFileSync(record, 'utf8');
    expect(args).toContain(`-i ${key} -o IdentitiesOnly=yes`);
    expect(args).toContain('git@origin.example');
  });
});

describe('worker and verifier loops', () => {
  it('the worker agent environment holds the runner list, ORCH_RUNNER_ENV names, the launch variables and the worker key, not the sentinel', () => {
    const s = workerSettings({ ORCH_API: 'http://d', ORCH_WORKER_AGENT: 'scripted', ORCH_RUNNER_ENV: 'ORCH_TEST_RUNNER_ONLY', ORCH_GIT_SSH_KEY_FILE: '/var/run/secrets/orchestrator/git/ssh-privatekey' });
    expect(s.envPolicy?.runner).toEqual(['ORCH_TEST_RUNNER_ONLY']);
    setEnvPolicy(s.envPolicy!);
    const env = agentEnv(s, { launchId: 'L9', token: 'tok9', taskId: 'T9' }, '/clone');
    expect(env[SENTINEL]).toBeUndefined();
    expect(env['GH_TOKEN']).toBeUndefined();
    expect(env['AWS_SECRET_ACCESS_KEY']).toBeUndefined();
    expect(env['ORCH_TEST_RUNNER_ONLY']).toBe('runner-ok');
    expect(env['ORCH_TOKEN']).toBe('tok9');
    expect(env['ORCH_WORKTREE']).toBe('/clone');
    expect(env['GIT_SSH_COMMAND']).toBe(`ssh -i '/var/run/secrets/orchestrator/git/ssh-privatekey' -o IdentitiesOnly=yes`);
    // Without the setting there is no envPolicy in the settings and the agent gets no git transport pointer.
    expect(workerSettings({ ORCH_API: 'http://d', ORCH_WORKER_AGENT: 'scripted' }).envPolicy).toBeUndefined();
    resetEnvPolicy();
    expect(agentEnv(s, { launchId: 'L9', token: 'tok9', taskId: 'T9' }, '/clone')['GIT_SSH_COMMAND']).toBeUndefined();
  });

  it('a malformed loop list is refused as a setting (the bins exit 2)', () => {
    expect(() => workerSettings({ ORCH_API: 'http://d', ORCH_WORKER_AGENT: 'scripted', ORCH_RUNNER_ENV: 'A=b' })).toThrow(/ORCH_RUNNER_ENV/);
    expect(() => verifierSettings({ ORCH_API: 'http://d', ORCH_VERIFIER_ENV: 'x;y' })).toThrow(/ORCH_VERIFIER_ENV/);
    expect(verifierSettings({ ORCH_API: 'http://d', ORCH_VERIFIER_ENV: 'NPM_CONFIG_REGISTRY' }).envPolicy?.verifier).toEqual(['NPM_CONFIG_REGISTRY']);
  });

  it("the worker's clone git (gitOut) takes the git list, not the loop's whole environment", async () => {
    tmp = mkdtempSync(path.join(tmpdir(), 'gh36-gitout-'));
    const repo = makeRepo(tmp);
    const out = await gitOut(repo, ['-c', 'alias.penv=!env', 'penv'], { EXTRA_FOR_GIT: 'x' });
    expectNoSecrets(out, 'gitOut');
    expect(out).toMatch(/^EXTRA_FOR_GIT=x$/m);
    expect(out).toMatch(/^GIT_TERMINAL_PROMPT=0$/m);
    expect(has(out, 'ANTHROPIC_API_KEY')).toBe(false);
  });
});

async function waitForFile(file: string, ms = 10_000): Promise<void> {
  const until = Date.now() + ms;
  for (;;) {
    try {
      const t = readFileSync(file, 'utf8');
      if (t.includes('PATH=')) return;
    } catch {
      /* not yet */
    }
    if (Date.now() > until) throw new Error(`${file} was not written`);
    await new Promise((r) => setTimeout(r, 50));
  }
}
