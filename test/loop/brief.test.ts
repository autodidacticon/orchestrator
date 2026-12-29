import { afterEach, describe, expect, it } from 'vitest';
import { StaticRemediator } from '../../src/brief/remediate.js';
import { SlotValidator, slotValue } from '../../src/brief/template.js';
import { composeBrief, OPENSPEC_CHANGE_RULE } from '../../src/brief/compose.js';
import { parseGraph } from '../../src/graph/load.js';
import { makeHarness, type Harness } from './harness.js';
import { Orchestrator } from '../../src/loop/orchestrator.js';
import { BASE_RULES } from '../../src/toolchain/tools.js';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const fixtures = path.join(path.dirname(fileURLToPath(import.meta.url)), '../fixtures/brief');

const graph = `nodes:
  - { id: A, deps: [], description: "do A" }
  - { id: B, deps: [], description: "do B", acceptanceCriteria: [works] }
  - { id: M, kind: milestone, deps: [A, B] }`;

let h: Harness | undefined;
afterEach(() => h?.cleanup());

function withValidator(opts: Parameters<typeof makeHarness>[0], remediator?: StaticRemediator) {
  const base = makeHarness(opts);
  const orch = new Orchestrator({
    store: base.store,
    config: base.orch.config,
    graphSource: base.source,
    runner: base.runner,
    workspace: base.workspace,
    verifier: base.verifier,
    briefValidator: new SlotValidator(),
    remediator,
    clock: () => base.now.value,
  });
  base.orch = orch;
  return base;
}

describe('revision section', () => {
  const launch = { launchId: 'L2', taskId: 'T2', attempt: 1, launchNo: 2, status: 'live', token: 't', branch: 'task/T2/l2', worktree: '/w', baseSha: 'base2', graphRev: 'r', createdAt: 1 } as const;
  const input = (revision: Record<string, unknown>) => ({
    launch: launch as unknown as Parameters<typeof composeBrief>[0]['launch'],
    node: { id: 'T2', kind: 'task', payload: { title: 'x', description: 'd', acceptanceCriteria: ['a'] }, deps: ['T1'] },
    depReports: [],
    carry: { revision },
    apiBaseUrl: 'http://127.0.0.1:1',
    retryWindowMs: 1000,
    checkCommand: 'true',
    integrationBranch: 'main',
  });

  it('names the published prior commit, the upstream cause, and tells the agent to revise', () => {
    const { markdown, json } = composeBrief(input({ cause: 'upstreamReopened', upstream: 'T1', priorLaunchId: 'L1', priorBranch: 'task/T2/l1', priorPublishedSha: 'P1', priorReportSummary: 'did T2' }), { fallbackPath: '/x' });
    expect(markdown).toContain('## Revision');
    expect(markdown).toContain('upstream task `T1` was reopened');
    expect(markdown).toContain('published commit `P1`, which remains on `main` and is contained in your base commit `base2`');
    expect(markdown).toContain('Prior report: did T2');
    expect(markdown).toContain('Revise the prior work rather than redoing it');
    expect(json.context).toMatchObject({ revision: { cause: 'upstreamReopened', upstream: 'T1', priorPublishedSha: 'P1' } });
  });

  it('a killed prior launch is briefed with its branch and no sha', () => {
    const { markdown } = composeBrief(input({ cause: 'upstreamReopened', upstream: 'T1', priorLaunchId: 'L1', priorBranch: 'task/T2/l1' }), { fallbackPath: '/x' });
    expect(markdown).toContain('worked on branch `task/T2/l1` and did not publish');
    expect(markdown).not.toContain('published commit');
    const reopened = composeBrief(input({ cause: 'reopened', priorLaunchId: 'L1', priorBranch: 'task/T2/l1', priorPublishedSha: 'P1' }), { fallbackPath: '/x' }).markdown;
    expect(reopened).toContain('This task was reopened for revision.');
  });
});

describe('interrupted context', () => {
  it('names the branch, head, and WIP commit and tells the agent to continue or start over', () => {
    const launch = { launchId: 'L2', taskId: 'T2', attempt: 1, launchNo: 2, status: 'live', token: 't', branch: 'task/T2/l2', worktree: '/w', baseSha: 'base2', graphRev: 'r', createdAt: 1 } as const;
    const { markdown, json } = composeBrief(
      {
        launch: launch as unknown as Parameters<typeof composeBrief>[0]['launch'],
        node: { id: 'T2', kind: 'task', payload: { title: 'x', description: 'd', acceptanceCriteria: ['a'] }, deps: [] },
        depReports: [],
        carry: { interrupted: { priorLaunchId: 'L1', priorBranch: 'task/T2/l1', headSha: 'H1', wipCommit: 'W1', reason: 'sessionEnded', interruptions: 1 } },
        apiBaseUrl: 'http://127.0.0.1:1',
        retryWindowMs: 1000,
        checkCommand: 'true',
        integrationBranch: 'main',
      },
      { fallbackPath: '/x' },
    );
    expect(markdown).toContain('launch `L1` was interrupted (sessionEnded)');
    expect(markdown).toContain('branch `task/T2/l1` holds the work so far at `H1`');
    expect(markdown).toContain('commit `W1` is a work-in-progress commit');
    expect(markdown).toContain('squash the work-in-progress commit before submitting');
    expect(json.context).toMatchObject({ interrupted: { priorLaunchId: 'L1', headSha: 'H1', wipCommit: 'W1' } });
  });
});

// See specs/agent-protocol "Failed work in the brief" (issue #168).
describe('failed work context', () => {
  const launch = { launchId: 'L2', taskId: 'T2', attempt: 2, launchNo: 2, status: 'live', token: 't', branch: 'task/T2/l2', worktree: '/w', baseSha: 'base2', graphRev: 'r', createdAt: 1 } as const;
  const failedWork = { priorLaunchId: 'L1', priorBranch: 'task/T2/l1', sealedSha: 'S1', baseSha: 'B1' };
  const brief = (runner: Record<string, unknown> | undefined, access?: 'remote') =>
    composeBrief(
      {
        launch: { ...launch, ...(access ? { access } : {}) } as unknown as Parameters<typeof composeBrief>[0]['launch'],
        node: { id: 'T2', kind: 'task', payload: { title: 'x', description: 'd', acceptanceCriteria: ['a'] }, deps: [] },
        depReports: [],
        carry: { priorFailure: { kind: 'checkFailed' }, verifierOutput: 'FAIL test_x', failedWork },
        runner,
        apiBaseUrl: 'http://127.0.0.1:1',
        retryWindowMs: 1000,
        checkCommand: 'true',
        integrationBranch: 'main',
      } as unknown as Parameters<typeof composeBrief>[0],
      { fallbackPath: '/x' },
    );

  it('names the failed branch and sealed commit under the agent commit policy', () => {
    const { markdown, json } = brief({ kind: 'claude-code', commitPolicy: 'agent' });
    expect(markdown).toContain('Its branch `task/T2/l1` holds the submitted work, sealed at `S1`');
    expect(markdown).toContain('merge `S1` or apply its net change, `git diff B1 S1`');
    expect(markdown).toContain('never later commits on the branch tip');
    expect(markdown).toContain('start over from your base commit');
    expect(markdown).not.toContain('failure above');
    expect(json.context).toMatchObject({ failedWork });
  });

  it('names it as an inspect-and-reapply start under the daemon commit policy', () => {
    const { markdown } = brief({ kind: 'claude-code', commitPolicy: 'daemon' });
    expect(markdown).toContain('Its branch `task/T2/l1` holds the submitted work, sealed at `S1`');
    expect(markdown).toContain('reapply its changes as file edits');
    expect(markdown).toContain('inspect its net change with `git diff B1 S1`');
    expect(markdown).not.toContain('merge `S1`');
  });

  it('tells a remote worker to fetch the branch from origin', () => {
    const { markdown } = brief({ kind: 'claude-code', commitPolicy: 'agent' }, 'remote');
    expect(markdown).toContain('git fetch origin task/T2/l1');
    expect(markdown).toContain('merging `S1` or applying its net change, `git diff B1 S1`');
  });
});

// See specs/agent-protocol "Check command and tool rules in the brief".
describe('check command and tool rules', () => {
  const launch = { launchId: 'L1', taskId: 'T1', attempt: 1, launchNo: 1, status: 'live', token: 't', branch: 'task/T1/l1', worktree: '/w', baseSha: 'base1', graphRev: 'r', createdAt: 1 } as const;
  const base = {
    launch: launch as unknown as Parameters<typeof composeBrief>[0]['launch'],
    node: { id: 'T1', kind: 'task' as const, payload: { title: 'x', description: 'd', acceptanceCriteria: ['a'] }, deps: [] },
    depReports: [],
    carry: undefined,
    apiBaseUrl: 'http://127.0.0.1:1',
    retryWindowMs: 1000,
    integrationBranch: 'main',
  };

  it('names the detected command and lists the Bash rules in force for a spawned launch', () => {
    const { markdown, json } = composeBrief({ ...base, checkCommand: 'npm test', allowedTools: [...BASE_RULES, 'Bash(npm test:*)', 'Bash(node:*)'] }, { fallbackPath: '/x' });
    expect(markdown).toContain('Run the check command before submitting: `npm test`');
    expect(markdown).toContain('these Bash rules are in force: `Bash(git:*)`, `Bash(npm test:*)`, `Bash(node:*)`');
    expect(markdown).toContain('runs under its own permissions');
    expect(markdown).toContain('without `cd`');
    expect(markdown).toContain('`needsAccess` question naming the command');
    expect(json.checkCommand).toBe('npm test');
    expect(json.allowedTools).toContain('Bash(npm test:*)');
  });

  it('says no command is configured when unresolved, and lists no rules when none apply', () => {
    const { markdown, json } = composeBrief({ ...base }, { fallbackPath: '/x' });
    expect(markdown).toContain('No check command is configured for this repository yet');
    expect(markdown).toContain('documented test suite before submitting');
    expect(markdown).not.toContain('Run the check command before submitting');
    expect(markdown).not.toContain('Bash rules are in force');
    expect(markdown).not.toContain('## Declared scope');
    expect(markdown).not.toContain('## Milestone integration criteria');
    expect(json.checkCommand).toBeUndefined();
    expect(json.allowedTools).toBeUndefined();
  });

  it('a brief prepared after setConfig names the new command while the earlier brief is unchanged', async () => {
    h = makeHarness({ graph: 'nodes:\n  - { id: A, deps: [], description: d, acceptanceCriteria: [a] }\n  - { id: B, deps: [], description: d, acceptanceCriteria: [a] }', config: { capacity: 1 } });
    await h.orch.tick();
    const first = h.launchOf('A').launchId;
    expect(h.workspace.briefs.get(first)!.checkCommand).toBe('true');
    expect(h.workspace.briefs.get(first)!.allowedTools).toEqual([...BASE_RULES]);
    expect(h.orch.setConfig({ checkCommand: 'make check' })).toMatchObject({ ok: true });
    await h.submit('A', { acceptance: [{ criterion: 'a', evidence: 'done' }] });
    await h.orch.settle();
    expect(h.statusOf('A')).toBe('done');
    expect(h.statusOf('B')).toBe('running');
    const second = h.workspace.briefs.get(h.launchOf('B').launchId)!;
    expect(second.checkCommand).toBe('make check');
    expect(composeBrief(second, { fallbackPath: '/x' }).markdown).toContain('`make check`');
    expect(h.workspace.briefs.get(first)!.checkCommand).toBe('true');
  });

  // See specs/agent-protocol "Brief states the limits in force".
  for (const mode of ['spawn', 'pull'] as const) {
    it(`briefInput carries the stuck limits and the time budget in force (${mode} mode)`, async () => {
      const limits = { stuckAfterMs: 111_000, stuckFailAfterMs: 222_000, maxLaunchMs: 333_000 };
      h = makeHarness({
        graph: 'nodes:\n  - { id: A, deps: [], description: d, acceptanceCriteria: [a] }',
        config: { capacity: 1, runner: { mode, claimWindowMs: 60_000 }, health: { stuckAfterMs: limits.stuckAfterMs, stuckFailAfterMs: limits.stuckFailAfterMs }, budgets: { maxLaunchMs: limits.maxLaunchMs, maxRunCostUsd: 0 } },
      });
      await h.orch.tick();
      if (mode === 'pull') expect((await h.orch.claim({ workerId: 'w1', taskId: 'A' })).status).toBe(200);
      const launch = h.launchOf('A');
      const input = h.orch.briefInput(launch);
      expect(input.limits).toEqual(limits);
      expect(mode === 'pull' ? input.leaseTtlMs : undefined).toBe(mode === 'pull' ? h.orch.config.leaseTtlMs : undefined);
      expect(h.workspace.briefs.get(launch.launchId)!.limits).toEqual(limits);
      const { markdown, json } = composeBrief(input, { fallbackPath: '/x' });
      expect(json.limits).toEqual(limits);
      expect(markdown.split('\n').filter((l) => l.startsWith('- Limits:'))).toHaveLength(1);
    });
  }

  // See specs/worker-runners "Runner dispatch by launch kind" (a task-level selector).
  it('in a mixed run a codex task gets no Bash rules while a default task keeps the base rules', async () => {
    h = makeHarness({ graph: 'nodes:\n  - { id: C, deps: [], description: d, acceptanceCriteria: [a], runner: codex }\n  - { id: P, deps: [], description: d, acceptanceCriteria: [a] }', config: { capacity: 2 } });
    await h.orch.tick();
    const codex = h.workspace.briefs.get(h.launchOf('C').launchId)!;
    expect(codex.runner).toMatchObject({ kind: 'codex' });
    expect(codex.allowedTools).toBeUndefined();
    expect(composeBrief(codex, { fallbackPath: '/x' }).markdown).not.toContain('Bash rules are in force');
    const plain = h.workspace.briefs.get(h.launchOf('P').launchId)!;
    expect(plain.runner).toMatchObject({ kind: 'claude-code' });
    expect(plain.allowedTools).toEqual([...BASE_RULES]);
    expect(composeBrief(plain, { fallbackPath: '/x' }).markdown).toContain('Bash rules are in force');
  });
});

// See specs/worker-runners "Sandbox and commit policy" and specs/agent-protocol "Standalone brief".
describe('runner-specific brief text', () => {
  const launch = { launchId: 'L2', taskId: 'T2', attempt: 1, launchNo: 2, status: 'live', token: 't', branch: 'task/T2/l2', worktree: '/w', baseSha: 'base2', graphRev: 'r', createdAt: 1 } as const;
  const carry = {
    interrupted: { priorLaunchId: 'L1', priorBranch: 'task/T2/l1', headSha: 'H1', wipCommit: 'W1', reason: 'sessionEnded', interruptions: 1 },
    conflict: { previousBranch: 'task/T2/l0', files: ['src/a.ts'], since: ['T1'] },
    revision: { cause: 'reopened', priorLaunchId: 'L1', priorBranch: 'task/T2/l1' },
  };
  const base = {
    launch: launch as unknown as Parameters<typeof composeBrief>[0]['launch'],
    node: { id: 'T2', kind: 'task' as const, payload: { title: 'x', description: 'd', acceptanceCriteria: ['a'] }, deps: [] },
    depReports: [],
    carry,
    apiBaseUrl: 'http://127.0.0.1:1',
    retryWindowMs: 1000,
    checkCommand: 'npm test',
    integrationBranch: 'main',
  };
  const gitWrites = ['commit and resubmit', 'You may rebase', 'Rebase that branch or start over', 'squash the work-in-progress commit', 'commit the delta'];
  const section = (md: string, name: string) => md.split(`## ${name}\n`)[1]!.split('\n## ')[0]!;

  it('a codex launch under daemon commits gets the sandbox paragraph and read-only git text', () => {
    const { markdown, json } = composeBrief({ ...base, runner: { kind: 'codex', sandbox: 'workspace-write', commitPolicy: 'daemon' } }, { fallbackPath: '/x' });
    expect(markdown).toContain('You run under the Codex sandbox `workspace-write` with approvals disabled');
    expect(markdown).toContain("fails with 'Operation not permitted' and will not be approved at runtime. Do not retry it; ask with a `needsAccess` question naming the command.");
    expect(markdown).toContain('change `runner.codex.sandbox` for your next launch');
    expect(markdown).toContain('the orchestrator commits what is uncommitted when it accepts your report');
    expect(markdown).toContain('The orchestrator rebases your branch onto the integration head at verification');
    expect(markdown).toContain('Never merge into, push to, or check out `main`');
    expect(markdown).toContain('reapply its changes as file edits');
    expect(markdown).toContain('leave the delta in the worktree for the orchestrator to commit');
    expect(markdown).not.toContain('Bash rules are in force');
    // The sandbox blocks a command's network access, so reporting goes through the MCP server (found by the codex e2e).
    expect(section(markdown, 'Reporting')).toContain("through the `orchestrator` MCP server's tools");
    expect(section(markdown, 'Reporting')).toContain('Do not call the API from a command');
    for (const s of gitWrites) expect(markdown, s).not.toContain(s);
    expect(json.runner).toEqual({ kind: 'codex', sandbox: 'workspace-write', commitPolicy: 'daemon' });
    expect(json.allowedTools).toBeUndefined();
  });

  it('a codex launch under agent commits keeps the git-write sentences and names its sandbox', () => {
    const { markdown } = composeBrief({ ...base, runner: { kind: 'codex', sandbox: 'danger-full-access', commitPolicy: 'agent' } }, { fallbackPath: '/x' });
    expect(markdown).toContain('You run under the Codex sandbox `danger-full-access` with approvals disabled');
    for (const s of gitWrites) expect(markdown, s).toContain(s);
    expect(markdown).not.toContain('orchestrator commits what is uncommitted');
  });

  it('a claude-code launch and a brief without a runner write the same Definition of done and Workspace sections', () => {
    const allowedTools = [...BASE_RULES, 'Bash(npm test:*)'];
    const claude = composeBrief({ ...base, allowedTools, runner: { kind: 'claude-code', commitPolicy: 'agent' } }, { fallbackPath: '/x' }).markdown;
    const plain = composeBrief({ ...base, allowedTools }, { fallbackPath: '/x' }).markdown;
    for (const name of ['Definition of done', 'Workspace']) expect(section(claude, name), name).toBe(section(plain, name));
    expect(claude).toBe(plain);
    expect(claude).toContain('these Bash rules are in force: `Bash(git:*)`');
    expect(claude).not.toContain('Codex sandbox');
    expect(claude).not.toContain('MCP server');
    for (const s of gitWrites) expect(claude, s).toContain(s);
  });

  it('a claude-code launch under daemon commits gets the daemon text without a sandbox paragraph', () => {
    const { markdown } = composeBrief({ ...base, runner: { kind: 'claude-code', commitPolicy: 'daemon' } }, { fallbackPath: '/x' });
    expect(markdown).toContain('the orchestrator commits what is uncommitted when it accepts your report');
    expect(markdown).not.toContain('Codex sandbox');
    for (const s of gitWrites) expect(markdown, s).not.toContain(s);
  });
});

// See specs/agent-protocol "Codex brief states the network limit".
describe('codex network limit in the Definition of done', () => {
  const launch = { launchId: 'L1', taskId: 'T1', attempt: 1, launchNo: 1, status: 'live', token: 't', branch: 'task/T1/l1', worktree: '/w', baseSha: 'base', graphRev: 'r', createdAt: 1 } as const;
  const base = {
    launch: launch as unknown as Parameters<typeof composeBrief>[0]['launch'],
    node: { id: 'T1', kind: 'task' as const, payload: { title: 'x', description: 'd', acceptanceCriteria: ['a'] }, deps: [] },
    depReports: [],
    apiBaseUrl: 'http://127.0.0.1:1',
    retryWindowMs: 1000,
    checkCommand: 'npm ci && npm test' as string | undefined,
    integrationBranch: 'main',
  };
  const done = (md: string) => md.split('## Definition of done\n')[1]!.split('\n## ')[0]!;
  // Phrases other tests assert absent from briefs; neither bullet may hold them.
  const forbidden = ['127.0.0.1', 'commit and resubmit', 'You may rebase', 'Rebase that branch or start over', 'squash the work-in-progress commit', 'commit the delta', 'Run the check command before submitting', 'Bash rules are in force'];
  const bulletOf = (md: string, marker: string) => done(md).split('\n').find((l) => l.includes(marker))!;

  it('networkAccess false: the full bullet after the check command bullet, and brief.json carries the field', () => {
    const { markdown, json } = composeBrief({ ...base, runner: { kind: 'codex', commitPolicy: 'daemon', sandbox: 'workspace-write', networkAccess: false } }, { fallbackPath: '/x' });
    const d = done(markdown);
    for (const s of ['no network access', 'package store outside', 'outside the sandbox', 'after you submit', 'do not ask with a', 'do not wait', 'report summary', 'A login, a credential']) expect(d, s).toContain(s);
    const lines = d.split('\n');
    const check = lines.findIndex((l) => l.startsWith('- Run the check command before submitting'));
    const bullet = lines.findIndex((l) => l.includes('no network access'));
    expect(check).toBeGreaterThanOrEqual(0);
    expect(bullet).toBeGreaterThan(check);
    const text = bulletOf(markdown, 'no network access');
    expect(text.startsWith('- Lease:')).toBe(false);
    for (const s of forbidden) expect(text, s).not.toContain(s);
    expect(json.runner?.networkAccess).toBe(false);
    expect(markdown).toContain('change `runner.codex.sandbox` for your next launch');
  });

  it('networkAccess true under workspace-write: the short bullet, which names the key and not network access', () => {
    const { markdown } = composeBrief({ ...base, runner: { kind: 'codex', commitPolicy: 'daemon', sandbox: 'workspace-write', networkAccess: true } }, { fallbackPath: '/x' });
    const d = done(markdown);
    for (const s of ['`runner.codex.networkAccess` is on', 'may still be refused', 'package store outside', 'after you submit', 'do not wait', 'A login, a credential']) expect(d, s).toContain(s);
    expect(d).not.toContain('no network access');
    expect(d).not.toContain('Your commands have network access');
    const text = bulletOf(markdown, 'may still be refused');
    for (const s of forbidden) expect(text, s).not.toContain(s);
  });

  it('danger-full-access, another kind, or no networkAccess field: neither bullet', () => {
    for (const runner of [
      { kind: 'codex', commitPolicy: 'agent', sandbox: 'danger-full-access', networkAccess: true },
      { kind: 'opencode', commitPolicy: 'agent', networkAccess: false },
      { kind: 'codex', commitPolicy: 'daemon', sandbox: 'workspace-write' },
    ] as const) {
      const { markdown } = composeBrief({ ...base, runner }, { fallbackPath: '/x' });
      expect(markdown, JSON.stringify(runner)).not.toContain('no network access');
      expect(markdown, JSON.stringify(runner)).not.toContain('may still be refused');
    }
  });

  it('with no check command the bullets speak of the test suite and promise no daemon check', () => {
    const off = composeBrief({ ...base, checkCommand: undefined, runner: { kind: 'codex', commitPolicy: 'daemon', sandbox: 'workspace-write', networkAccess: false } }, { fallbackPath: '/x' });
    const d = done(off.markdown);
    for (const s of ['no network access', 'do not wait', "the project's test suite"]) expect(d, s).toContain(s);
    expect(d).not.toContain('outside the sandbox');
    expect(d).not.toContain('after you submit');
    expect(bulletOf(off.markdown, 'no network access')).toContain("Run the parts of the project's test suite that do run");
    const on = composeBrief({ ...base, checkCommand: undefined, runner: { kind: 'codex', commitPolicy: 'daemon', sandbox: 'workspace-write', networkAccess: true } }, { fallbackPath: '/x' });
    const d2 = done(on.markdown);
    expect(d2).toContain('may still be refused');
    expect(d2).not.toContain('after you submit');
    expect(bulletOf(on.markdown, 'may still be refused')).toContain("When a part of the project's test suite is refused in this way");
  });
});

// Golden briefs in test/fixtures/brief: the claude-code and codex files were written by the compose before opencode had a branch.
// See specs/agent-protocol "Standalone brief" and "Check command and tool rules in the brief".
describe('golden briefs per kind', () => {
  const golden = (name: string) => readFileSync(path.join(fixtures, `${name}.md`), 'utf8');
  const launch = { launchId: 'L1', taskId: 'T1', attempt: 1, launchNo: 1, status: 'live', token: 't', branch: 'task/T1/l1', worktree: '/w', baseSha: 'base1', graphRev: 'r', createdAt: 1 } as const;
  const base = {
    launch: launch as unknown as Parameters<typeof composeBrief>[0]['launch'],
    node: { id: 'T1', kind: 'task' as const, payload: { title: 'Golden', description: 'Do the golden task.', acceptanceCriteria: ['it works'] }, deps: [] },
    depReports: [],
    apiBaseUrl: 'http://127.0.0.1:1',
    retryWindowMs: 120000,
    checkCommand: 'npm test',
    integrationBranch: 'main',
  };
  const compose = (input: Partial<Parameters<typeof composeBrief>[0]>) => composeBrief({ ...base, ...input }, { fallbackPath: '/w/.orchestrator/report.json' }).markdown;
  const tools = ['heartbeat', 'report', 'block', 'inbox', 'log'];

  it('the claude-code and codex briefs are unchanged', () => {
    expect(compose({ allowedTools: ['Bash(git:*)', 'Bash(npm test:*)', 'Bash(git status)'], runner: { kind: 'claude-code', commitPolicy: 'agent' } })).toBe(golden('claude-code'));
    expect(compose({ runner: { kind: 'codex', commitPolicy: 'daemon', sandbox: 'workspace-write' } })).toBe(golden('codex'));
  });

  it('an opencode brief under derived names the orchestrator_ tools, the deny wording, the derived patterns and the check command', () => {
    const md = compose({ runner: { kind: 'opencode', commitPolicy: 'agent', permission: { mode: 'derived', bashPatterns: ['npm test *', 'git status'] } } });
    expect(md).toBe(golden('opencode-derived'));
    for (const t of tools) expect(md).toContain(`\`orchestrator_${t}\``);
    expect(md).toContain("fails with 'The user has specified a rule which prevents you from using this specific tool call.' and will not be approved at runtime");
    expect(md).not.toContain('rejected permission');
    expect(md).toContain('each command of a chain (`&&`, `;`, `|`) must match one of them on its own.');
    expect(md).toContain('the file tools (read, glob, grep, list, edit, write)');
    expect(md).toContain('`needsAccess` question naming the command');
    // The check command's own pattern follows the derived ones.
    expect(md).toContain('these bash commands: `npm test *`, `git status`, `npm test`; every other command is denied');
    expect(md).not.toMatch(/sandbox/i);
    expect(md).not.toContain('mcp__orchestrator__');
    expect(md).not.toContain('Do not call the API from a command');
    expect(md).toContain('- API: `http://127.0.0.1:1/v1/launches/L1/...`');
    expect(md).toContain('commit and resubmit');
    // A retry brief after a runner failure names permission rules, not a sandbox.
    const retry = compose({ carry: { priorFailure: { detail: { runnerFailure: { reason: 'permissionDenied' } } } }, runner: { kind: 'opencode', commitPolicy: 'agent', permission: { mode: 'derived' } } });
    expect(retry).toContain('(model, login, MCP setup, permission rules)');
    expect(retry).not.toMatch(/sandbox/i);
  });

  // Detected from `<worktree>/openspec` unless the option says; `/w` has none, so the other goldens carry no rule.
  it('a brief for a repository with an openspec root carries the change-directory rule in its Definition of done', () => {
    const claude = { allowedTools: ['Bash(git:*)', 'Bash(npm test:*)', 'Bash(git status)'], runner: { kind: 'claude-code' as const, commitPolicy: 'agent' as const } };
    const md = composeBrief({ ...base, ...claude }, { fallbackPath: '/w/.orchestrator/report.json', openspec: true }).markdown;
    expect(md).toBe(golden('claude-code-openspec'));
    const done = md.split('## Definition of done\n')[1]!.split('\n## ')[0]!;
    expect(done).toContain(OPENSPEC_CHANGE_RULE);
    expect(done).toContain('`openspec validate <name>`');
    expect(done).toContain('Do not edit `openspec/specs/` directly');
    expect(composeBrief({ ...base, ...claude }, { fallbackPath: '/w/.orchestrator/report.json', openspec: false }).markdown).toBe(golden('claude-code'));
    for (const runner of [{ kind: 'codex', commitPolicy: 'daemon', sandbox: 'workspace-write' }, { kind: 'opencode', commitPolicy: 'agent', permission: { mode: 'allow' } }] as const)
      expect(composeBrief({ ...base, runner }, { fallbackPath: '/x', openspec: true }).markdown, runner.kind).toContain(OPENSPEC_CHANGE_RULE);
    for (const g of ['claude-code', 'codex', 'opencode-derived', 'opencode-allow']) expect(golden(g), g).not.toContain('openspec');
  });

  it('detects the openspec root in the worktree', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'brief-openspec-'));
    try {
      const at = (worktree: string) => composeBrief({ ...base, launch: { ...base.launch, worktree } }, { fallbackPath: '/x' }).markdown;
      expect(at(dir)).not.toContain(OPENSPEC_CHANGE_RULE);
      mkdirSync(path.join(dir, 'openspec'));
      expect(at(dir)).toContain(OPENSPEC_CHANGE_RULE);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('an opencode brief under allow says every command is allowed and lists no patterns', () => {
    const md = compose({ runner: { kind: 'opencode', commitPolicy: 'agent', permission: { mode: 'allow' } } });
    expect(md).toBe(golden('opencode-allow'));
    expect(md).toContain('the rules allow every command and every tool.');
    expect(md).not.toContain('these bash commands');
    expect(md).not.toMatch(/sandbox/i);
    expect(md).not.toContain('mcp__orchestrator__');
  });
});

// See specs/worker-runners "Sandbox and commit policy".
describe('opencode launches: permission in the brief input and commit policy', () => {
  const graph = 'nodes:\n  - { id: O, deps: [], description: d, acceptanceCriteria: [a], runner: opencode }';
  const done = { acceptance: [{ criterion: 'a', evidence: 'done' }] };

  it('fills the derived bash patterns, git first, and no allowedTools or sandbox', async () => {
    h = makeHarness({ graph, config: { runner: { claude: { allowedTools: ['Bash(npm test:*)', 'Bash(git status)'] } } } });
    await h.orch.tick();
    const brief = h.workspace.briefs.get(h.launchOf('O').launchId)!;
    expect(brief.allowedTools).toBeUndefined();
    expect(brief.runner).toEqual({ kind: 'opencode', commitPolicy: 'agent', permission: { mode: 'derived', bashPatterns: expect.arrayContaining(['git *', 'npm test *', 'git status']) } });
    expect(brief.runner?.permission?.bashPatterns?.[0]).toBe('git *');
    expect(new Set(brief.runner?.permission?.bashPatterns).size).toBe(brief.runner?.permission?.bashPatterns?.length);
    const md = composeBrief(brief, { fallbackPath: '/x' }).markdown;
    expect(md).toContain('`npm test *`');
    expect(md).toContain('`git status`');
  });

  it('under permission: allow fills no patterns', async () => {
    h = makeHarness({ graph, config: { runner: { opencode: { permission: 'allow' } } } });
    await h.orch.tick();
    expect(h.workspace.briefs.get(h.launchOf('O').launchId)!.runner).toEqual({ kind: 'opencode', commitPolicy: 'agent', permission: { mode: 'allow' } });
  });

  it('commits as the agent by default: no ORCH_COMMIT_POLICY and the daemon does not commit at submit', async () => {
    h = makeHarness({ graph });
    expect(h.orch.commitPolicyFor('opencode')).toBe('agent');
    await h.orch.tick();
    const l = h.launchOf('O');
    expect(l).toMatchObject({ runner: 'opencode', commitPolicy: 'agent' });
    expect(h.orch.agentEnv(l)).not.toHaveProperty('ORCH_COMMIT_POLICY');
    expect(composeBrief(h.workspace.briefs.get(l.launchId)!, { fallbackPath: '/x' }).markdown).toContain('commit and resubmit');
    expect(await h.submit('O', done)).toMatchObject({ status: 200, body: { accepted: true } });
    expect(h.workspace.autoCommits).toEqual([]);
  });

  it('under runner.opencode.commit: daemon the shim gets the daemon variant and the daemon seals a dirty submit', async () => {
    h = makeHarness({ graph, config: { runner: { opencode: { commit: 'daemon' } } } });
    expect(h.orch.commitPolicyFor('opencode')).toBe('daemon');
    await h.orch.tick();
    const l = h.launchOf('O');
    expect(l).toMatchObject({ runner: 'opencode', commitPolicy: 'daemon' });
    // The shim phrases its report tool from this variable (test/slice/shim.test.ts covers the wording).
    expect(h.orch.agentEnv(l)['ORCH_COMMIT_POLICY']).toBe('daemon');
    expect(composeBrief(h.workspace.briefs.get(l.launchId)!, { fallbackPath: '/x' }).markdown).toContain('the orchestrator commits what is uncommitted when it accepts your report');
    h.workspace.markProgress(l.launchId, 'wip', true);
    expect(await h.submit('O', done)).toMatchObject({ status: 200, body: { accepted: true, sealedSha: `auto-${l.launchId.slice(0, 8)}` } });
    expect(h.workspace.autoCommits).toMatchObject([{ launchId: l.launchId }]);
    expect(h.store.listEvents({ kind: 'agent.report', taskId: 'O' })[0]?.payload).toMatchObject({ committedByOrchestrator: true });
  });
});

describe('slot validation', () => {
  it('reports missing required slots; arrays count; milestones are skipped', () => {
    const g = parseGraph(graph);
    const v = new SlotValidator();
    expect(v.validate(g.nodes.get('A')!, g.nodes.get('A')!.payload)).toEqual({ ok: false, missing: ['acceptanceCriteria'] });
    expect(v.validate(g.nodes.get('B')!, g.nodes.get('B')!.payload)).toEqual({ ok: true });
    expect(v.validate(g.nodes.get('M')!, {})).toEqual({ ok: true });
    expect(slotValue({ x: ['a', ' ', 'b'] }, 'x')).toBe('a\nb');
    expect(new SlotValidator({ d: { source: 'description', required: true, minLength: 10 } }).validate(g.nodes.get('A')!, g.nodes.get('A')!.payload)).toEqual({ ok: false, missing: ['d'] });
  });

  it('blocks a ready task with the missing slot list (policy block)', async () => {
    h = withValidator({ graph });
    await h.orch.tick();
    expect(h.orch.entry('A').status).toMatchObject({ kind: 'blocked', reason: { kind: 'insufficientSpec', missing: ['acceptanceCriteria'] } });
    expect(h.statusOf('B')).toBe('running');
    expect(h.orch.status().stallRoots).toContain('A');
  });

  it('review mode lands the candidate as needsDecision; unblock applies it', async () => {
    const rem = new StaticRemediator(() => ['remediated criterion']);
    h = withValidator({ graph, config: { onInsufficient: 'remediate', remediateMode: 'review' } }, rem);
    await h.orch.tick();
    expect(rem.calls).toEqual([{ taskId: 'A', missing: ['acceptanceCriteria'] }]);
    expect(h.orch.entry('A').status).toMatchObject({ kind: 'blocked', reason: { kind: 'needsDecision', candidate: { acceptanceCriteria: ['remediated criterion'] } } });
    expect(h.orch.unblock('A', { acceptCandidate: true })).toEqual({ ok: true });
    await h.orch.tick();
    expect(h.statusOf('A')).toBe('running');
    const brief = h.workspace.briefs.get(h.launchOf('A').launchId)!;
    expect(brief.node.payload['acceptanceCriteria']).toEqual(['remediated criterion']);
    expect(h.store.getPayloadOverlay('A', h.orch.graph().rev)).toEqual({ acceptanceCriteria: ['remediated criterion'] });
    const { json } = composeBrief(brief, { fallbackPath: '/x' });
    expect(json.acceptanceCriteria).toEqual(['remediated criterion']);
  });

  it('auto mode launches directly with the candidate applied', async () => {
    h = withValidator({ graph, config: { onInsufficient: 'remediate', remediateMode: 'auto' } }, new StaticRemediator());
    await h.orch.tick();
    expect(h.statusOf('A')).toBe('running');
    expect(h.workspace.briefs.get(h.launchOf('A').launchId)!.node.payload['acceptanceCriteria']).toBe('candidate acceptanceCriteria');
  });

  it('strict ingest mode rejects the whole graph', async () => {
    h = withValidator({ graph, config: { validateAt: 'ingest' } });
    await h.orch.tick();
    expect(h.orch.hasGraph()).toBe(false);
    expect(h.store.listEvents({ kind: 'graph.rejected' })[0]?.payload?.['reasons']).toEqual(['A: missing acceptanceCriteria']);
    expect(h.store.listLaunches()).toEqual([]);
  });
});

// ORC-132. See specs/agent-protocol "Prepare command in the brief".
describe('prepare command in the Definition of done', () => {
  const launch = { launchId: 'L1', taskId: 'T1', attempt: 1, launchNo: 1, status: 'live', token: 't', branch: 'task/T1/l1', worktree: '/w', baseSha: 'base', graphRev: 'r', createdAt: 1 } as const;
  const base = {
    launch: launch as unknown as Parameters<typeof composeBrief>[0]['launch'],
    node: { id: 'T1', kind: 'task' as const, payload: { title: 'x', description: 'd', acceptanceCriteria: ['a'] }, deps: [] },
    depReports: [],
    apiBaseUrl: 'http://127.0.0.1:1',
    retryWindowMs: 1000,
    checkCommand: 'npm test',
    integrationBranch: 'main',
  };
  const BULLET = '- Dependencies are installed: the orchestrator ran `npm ci` in this worktree before you started, outside any sandbox. Do not run it again unless your change needs it.';
  const done = (md: string) => md.split('## Definition of done\n')[1]!.split('\n## ')[0]!.split('\n');
  let hp: Harness | undefined;
  afterEach(() => {
    hp?.cleanup();
    hp = undefined;
  });

  it('the bullet is on the line after the check command bullet, and brief.json carries prepareCommand', () => {
    const { markdown, json } = composeBrief({ ...base, prepareCommand: 'npm ci' }, { fallbackPath: '/x' });
    const lines = done(markdown);
    const check = lines.findIndex((l) => l.startsWith('- Run the check command before submitting'));
    expect(check).toBeGreaterThanOrEqual(0);
    expect(lines[check + 1]).toBe(BULLET);
    expect(json.prepareCommand).toBe('npm ci');
  });

  it('a codex launch without network access: check command, prepare and network bullets in that order', () => {
    const { markdown } = composeBrief({ ...base, prepareCommand: 'npm ci', runner: { kind: 'codex', commitPolicy: 'daemon', sandbox: 'workspace-write', networkAccess: false } }, { fallbackPath: '/x' });
    const lines = done(markdown);
    const check = lines.findIndex((l) => l.startsWith('- Run the check command before submitting'));
    const prepare = lines.indexOf(BULLET);
    const network = lines.findIndex((l) => l.includes('no network access'));
    expect(check).toBeGreaterThanOrEqual(0);
    expect(prepare).toBe(check + 1);
    expect(network).toBeGreaterThan(prepare);
  });

  it('without prepareCommand there is no bullet and no field', () => {
    const { markdown, json } = composeBrief(base, { fallbackPath: '/x' });
    expect(markdown).not.toContain('Dependencies are installed');
    expect('prepareCommand' in json).toBe(false);
  });

  it('briefInput carries prepareCommand only when the key is set', async () => {
    const g = 'nodes:\n  - { id: A, deps: [], description: d, acceptanceCriteria: [a] }';
    hp = makeHarness({ graph: g, config: { prepareCommand: 'install' } });
    hp.orch.prepareRunner = () => new Promise(() => {});
    await hp.orch.tick();
    const [withKey] = hp.store.listLaunches({ taskId: 'A' });
    expect(hp.orch.briefInput(withKey!).prepareCommand).toBe('install');
    hp.cleanup();
    hp = makeHarness({ graph: g });
    await hp.orch.tick();
    const input = hp.orch.briefInput(hp.launchOf('A'));
    expect('prepareCommand' in input).toBe(false);
  });
});
