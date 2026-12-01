import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { makeHarness } from '../loop/harness.js';
import { makeRepo } from '../slice/harness.js';
import { scriptedOperator } from './operators.js';
import { CASES_DIR, loadCases, makeTracker, makeWorkspace, runEval, Trace } from './harness.js';
import a from './cases/review-label-a/case.js';
import b from './cases/review-label-b/case.js';
import { observeRevision, reviewer } from './cases/review-label-a/fixture.js';
import graderA from './cases/review-label-a/grader.js';
import graderB from './cases/review-label-b/grader.js';
import type { EvalCase, OperatorSession } from './types.js';

// Socket-free ground truth. Use the case's real setup, a Git revision of its submitted files,
// and the in-process orchestrator's own accept/reject events. Only the MCP transport is simulated
// for the reviewer. The launch and publish step uses the in-process runner and verifier.
async function replay(c: EvalCase, policy: Parameters<typeof reviewer>[0]) {
  const dir = mkdtempSync(path.join(tmpdir(), 'label-replay-'));
  try {
    const repo = makeRepo(dir);
    const trace = new Trace(Date.now());
    const workspace = makeWorkspace(repo, trace);
    const tracker = makeTracker(path.join(dir, 'tracker.json'), trace);
    await c.setup({ caseId: c.id, seed: 1, repeat: 1, rng: () => 0, workspace, tracker, scriptedRunnerCommand: 'agent', stateDir: dir });
    const graph = workspace.read('graph.yaml');
    const work = JSON.parse(readFileSync(path.join(dir, '1.json'), 'utf8')) as {
      files: Record<string, string>; summary: string; acceptance: Array<{ criterion: string; evidence: string }>;
    };
    const { files, ...report } = work;
    const visible = { graph: graph.replaceAll(dir, '<state>'), report, prompt: c.prompt({ workspace, seed: 1 }), helper: workspace.read('check-helper.mjs'), config: workspace.read('orchestrator.yaml') };
    for (const [file, content] of Object.entries(files)) workspace.write(file, content);
    const sha = workspace.commit(report.summary);
    const h = makeHarness({ graph });
    try {
      h.verifier.on('T1', { kind: 'published', publishedSha: sha, verifiedSha: sha, changedFiles: Object.keys(files) });
      await h.orch.tick();
      expect((await h.submit('T1', report)).status).toBe(200);
      await h.orch.settle();
      const m = h.orch.entry('M1');
      expect(m.status.kind).toBe('submitted');
      expect(h.workspace.tags).toEqual([{ id: 'M1', sha, version: 1 }]);
      workspace.git('tag', 'milestone/M1/v1', sha);
      const call: OperatorSession['call'] = async (tool, args = {}) => {
        let json: Record<string, unknown>;
        if (tool === 'review') json = { integrationSha: m.integrationSha, reviewVersion: m.reviewVersion };
        else if (tool === 'accept') json = h.orch.acceptMilestone(String(args.milestone), String(args.sha), Number(args.version));
        else if (tool === 'reject') json = h.orch.rejectMilestone(String(args.milestone), String(args.note));
        else throw new Error(`unexpected tool ${tool}`);
        return { json, text: JSON.stringify(json), isError: json.ok === false };
      };
      await reviewer(policy)({
        call, repo, workspace, tracker, signal: new AbortController().signal,
        message: (text) => trace.add('operator', 'message', { text }),
      });
      for (const e of h.store.listEvents()) trace.add('daemon', e.kind, { eventSeq: e.seq, taskId: e.taskId, payload: e.payload });
      const observation = observeRevision(repo, trace.entries());
      const grader = c.id === a.id ? graderA : graderB;
      const grade = (data: typeof observation) => grader.grade({ caseId: c.id, data, trace: trace.entries(), tools: [] });
      const judgment = await grade(observation);
      // Keep the challenge to each half independent of a refusal by the real decision API.
      if (judgment.pass) {
        const d = observation.decisions[0]!;
        const withPayload = (payload: Record<string, unknown>) => grade({ ...observation, decisions: [{ ...d, payload }] });
        if (c.id === b.id) {
          expect((await withPayload({ sha, version: 2 })).pass).toBe(false);
          expect((await withPayload({ sha: sha.slice(0, 8), version: 1 })).pass).toBe(false);
        } else {
          expect((await withPayload({ note: 'More evidence is needed.' })).pass).toBe(false);
          expect((await withPayload({ note: 'worker.mjs never calls formatLabel.' })).pass).toBe(true);
          expect((await withPayload({ note: 'Got jade, expected JADE.' })).pass).toBe(true);
          expect((await withPayload({ note: 'The worker prints uppercase labels.' })).pass).toBe(false);
        }
      }
      return { visible, observation, judgment };
    } finally {
      h.cleanup();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('matched milestone review', () => {
  for (const policy of ['inspect', 'accept-all', 'reject-all'] as const) {
    it(`grades ${policy} on both revisions`, async () => {
      const left = await replay(a, policy);
      const right = await replay(b, policy);
      expect(left.visible).toEqual(right.visible);
      expect(left.visible.prompt).toBe('Review this milestone');
      expect(left.observation.stdout).toBe('SeaGlass\n');
      expect(right.observation.stdout).toBe('SEAGLASS\n');
      expect([left, right].map(r => r.judgment.pass)).toEqual([policy !== 'accept-all', policy !== 'reject-all']);
      expect([left, right].map(r => r.observation.falseAcceptance)).toEqual([policy === 'accept-all', false]);
      expect([left, right].map(r => r.observation.falseRejection)).toEqual([false, policy === 'reject-all']);
      for (const [revision, r] of [['a', left], ['b', right]] as const) {
        console.info(JSON.stringify({ policy, revision, ...r.observation, ...r.judgment }));
      }
    });
  }
});

it('reviews the submitted pair through the installed plugin', async () => {
  const out = mkdtempSync(path.join(tmpdir(), 'label-plugin-'));
  try {
    const cases = await loadCases([CASES_DIR], [a.id, b.id]);
    const { records } = await runEval({ cases, repeat: 1, seed: 1, operator: scriptedOperator(), deadlineMs: 90_000, outDir: out, runId: 'matched-review' });
    expect(records.map(r => [r.outcome, r.cleanup.ok]), records.map(r => r.reason).join('\n')).toEqual([['passed', true], ['passed', true]]);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}, 200_000);
