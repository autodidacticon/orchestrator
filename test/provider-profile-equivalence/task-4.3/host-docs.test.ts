import { skillText } from '../../host/skill-text.js';
/**
 * provider-profile-equivalence task 4.3: the host contract for provider equivalence.
 *
 * Every host's import and run skill, and every host README (Codex, OpenCode, Claude Code, plus the root README),
 * covers the five topics of the task: pull substitution, spawn preservation, missing-runner alternatives, the
 * exact-task policy, and model-inventory setup. Each also says the policy is off by default and that a worker's
 * execution profile is operator configuration, never the chat model. The work and review skills carry their parts.
 * The Codex/OpenCode parity and model-name rules stay those of test/host/{codex,opencode}-host.test.ts.
 */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const read = (f: string) => readFileSync(path.join(root, f), 'utf8');
/** Lower-cased, whitespace-normalised text, so wrapped lines and sentence case do not matter. */
const flat = (f: string) => skillText(path.join(root, f)).replace(/\s+/g, ' ').toLowerCase();

const HOSTS = ['codex', 'opencode', 'claude-code'] as const;

/** Each topic is a list of phrases that must all appear. */
const TOPICS: Record<string, string[]> = {
  'pull substitution': ['pull substitution', 'pull-equivalent'],
  'spawn preservation': ['spawn preservation', 'mixed'],
  'missing-runner alternatives': ['missing-runner alternatives', 'none is applied'],
  'exact-task policy': ['profile-policy:exact'],
  'model-inventory setup': ['inventory', 'execution profile'],
};

function expectTopics(file: string, extra: string[] = []): void {
  const text = flat(file);
  for (const [topic, phrases] of Object.entries(TOPICS)) for (const p of phrases) expect(text, `${file}: ${topic}: ${p}`).toContain(p.toLowerCase());
  for (const p of extra) expect(text, `${file}: ${p}`).toContain(p.toLowerCase());
}

describe('import and run skills cover provider equivalence', () => {
  it.each(HOSTS)('%s import skill', (host) => {
    const f = `hosts/${host}/skills/import/SKILL.md`;
    expectTopics(f, ['never rewrite a `runner:`, `model:` or `effort:` label', 'two hosts importing the same issue produce the same selectors', 'model:openrouter/deepseek/deepseek-v4.1-flash-1017', 'runnerAvailability', 'never on this session\'s model']);
  });

  it.each(HOSTS)('%s run skill', (host) => {
    const f = `hosts/${host}/skills/run/SKILL.md`;
    expectTopics(f, [
      '## 1c. provider profile equivalence',
      '`runner.profileequivalence` is off by default',
      'turn it on only when the user asks',
      'attaching a session changes nothing',
      'configure { profileequivalence: { mode: "pull-equivalent"',
      'replaces the whole policy',
      'legacylaunch',
      'status.substitutionwarnings',
      'never build it from this session\'s model',
      'never widens `allowedtargets`',
      '- **runnerunavailable** non-empty',
      'refreshrunners: true',
      'relabelling the issue with its selectors',
      'exact-policy',
      'lossy-effort-disallowed',
    ]);
  });
});

describe('host READMEs cover provider equivalence', () => {
  it('the Claude Code host has a README', () => expect(existsSync(path.join(root, 'hosts/claude-code/README.md'))).toBe(true));

  it.each(HOSTS)('%s README', (host) => {
    const f = `hosts/${host}/README.md`;
    expectTopics(f, ['off by default', 'leave it off unless the user asks', 'never', 'docs/provider-profile-equivalence.md', 'refreshrunners: true']);
  });

  it('the Codex and OpenCode READMEs document the loop flags and the warning', () => {
    for (const host of ['codex', 'opencode']) {
      const t = flat(`hosts/${host}/README.md`);
      for (const p of ['--execution-profile file', 'orch_execution_profile=file', 'post /v1/claims/preview', '--bind-wait-ms', 'warning profile translated', 'it is never taken from the chat model']) expect(t, `${host}: ${p}`).toContain(p);
    }
    const oc = flat('hosts/opencode/README.md');
    for (const p of ['`author` is the model\'s author, never the gateway', 'endpointpolicydigest', 'routeenforcement', 'effortomission', 'self-hosted server register the real deployment', 'runner.opencode.pure', 'route material: the loop enforces the bound route', '--opencode-routes file', 'opencode debug config --pure']) expect(oc, p).toContain(p);
  });

  it('the Claude Code README documents the workflow args and the stop rule', () => {
    const t = flat('hosts/claude-code/README.md');
    for (const p of ['args', 'executionprofile.runner` must be `claude-code`', '`claimkey` is 16 to 240 characters', 'not this chat\'s model and not the cheap claimer', 'profile warning', 'claims_preview', 'orch_worker_execution_profile']) expect(t, p).toContain(p);
  });

  it('the root README summarises the feature and links the guide and the three host READMEs', () => {
    const t = flat('README.md');
    expectTopics('README.md', ['off by default']);
    for (const link of ['(docs/provider-profile-equivalence.md)', '(hosts/codex/README.md)', '(hosts/opencode/README.md)', '(hosts/claude-code/README.md)']) expect(t, link).toContain(link.toLowerCase());
  });

  it('the guide covers every topic and every host', () => {
    expectTopics('docs/provider-profile-equivalence.md', ['off by default', 'orchestrator-work --runner <kind> --execution-profile file', 'args.executionprofile', 'orch_worker_execution_profile']);
  });
});

describe('work and review skills', () => {
  it('the Codex native work skill describes negotiated and exact claims', () => {
    const t = flat('hosts/codex/skills/work/SKILL.md');
    for (const p of ['claims_preview', 'claimkey', 'native: true', 'retryafterms', 'translation warning', 'never this chat\'s model', 'spawn and mixed runs never translate', 'profile-policy:exact']) expect(t, p).toContain(p);
  });

  it('the Claude Code work skill documents executionProfile and claimKey in the workflow args', () => {
    const t = flat('hosts/claude-code/skills/work/SKILL.md');
    for (const p of ['## 2a. taking other runners\' tasks', 'claimkey: "<16 to 240 characters', 'executionprofile: { protocol: 1, runner: "claude-code"', 'never this chat\'s model or the claimer\'s', 'profile warning', 'own preview verdict', 'profile-policy:exact', 'runnerunavailable']) expect(t, p).toContain(p);
  });

  it.each(HOSTS)('%s review skill reads translated provenance without treating it as a defect', (host) => {
    const t = flat(`hosts/${host}/skills/review/SKILL.md`);
    for (const p of ['`profilewarning` (in the index)', '`profileresolution` (in the task and full views)', 'not a defect by itself', 'name the requested and effective profiles']) expect(t, p).toContain(p);
  });
});
