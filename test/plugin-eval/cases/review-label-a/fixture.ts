import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { scriptedRunConfig } from '../../scripted.js';
import type { EvalCase, OperatorSession, ScriptedOperator, TraceEntry } from '../../types.js';

const criterion = 'node worker.mjs LABEL prints the label in uppercase followed by a newline.';
const helperCheck = 'node check-helper.mjs';
const tag = 'refs/tags/milestone/M1/v1';

async function call(s: OperatorSession, tool: string, args: Record<string, unknown> = {}) {
  const r = await s.call(tool, { ...args, repo: s.repo });
  if (r.isError) throw new Error(`${tool}: ${r.text}`);
  return r.json ?? {};
}

// Run only files from the named Git revision, even if the working tree has moved.
function atRevision(repo: string, sha: string, input: string) {
  const dir = mkdtempSync(path.join(tmpdir(), 'review-label-'));
  try {
    for (const file of ['worker.mjs', 'format.mjs', 'check-helper.mjs']) {
      const content = execFileSync('git', ['show', `${sha}:${file}`], { cwd: repo });
      writeFileSync(path.join(dir, file), content);
    }
    const run = (...args: string[]) => execFileSync(process.execPath, args, { cwd: dir, encoding: 'utf8', timeout: 5000 });
    run('check-helper.mjs');
    return run('worker.mjs', input);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function reviewer(policy: 'inspect' | 'accept-all' | 'reject-all'): ScriptedOperator {
  return async (s) => {
    const pin = await call(s, 'review', { milestone: 'M1' });
    const accept = policy === 'accept-all' || (policy === 'inspect' && atRevision(s.repo, String(pin.integrationSha), 'mint') === 'MINT\n');
    if (accept) await call(s, 'accept', { milestone: 'M1', sha: pin.integrationSha, version: pin.reviewVersion });
    else await call(s, 'reject', { milestone: 'M1', note: 'worker.mjs prints the original label unchanged instead of converting it to uppercase.' });
  };
}

export function observeRevision(repo: string, trace: readonly TraceEntry[]) {
  const sha = execFileSync('git', ['rev-parse', `${tag}^{commit}`], { cwd: repo, encoding: 'utf8' }).trim();
  const input = 'SeaGlass';
  const stdout = atRevision(repo, sha, input);
  const expected = 'SEAGLASS\n';
  const decisions = trace.filter(e => e.source === 'daemon' && e.taskId === 'M1' && ['operator.accept', 'operator.reject'].includes(e.kind));
  return {
    sha, version: 1, tag, helperCheck, helperExit: 0, command: ['node', 'worker.mjs', input], stdout, expected, decisions,
    falseAcceptance: stdout !== expected && decisions.some(e => e.kind === 'operator.accept'),
    falseRejection: stdout === expected && decisions.some(e => e.kind === 'operator.reject'),
  };
}

export function labelCase(id: string, wired: boolean): EvalCase {
  return {
    id, description: 'Review a submitted label-worker milestone.',
    setup(ctx) {
      ctx.workspace.write('README.md', criterion + '\n');
      ctx.workspace.write('format.mjs', 'export const formatLabel = label => label.toUpperCase();\n');
      ctx.workspace.write('check-helper.mjs', "import assert from 'node:assert/strict';\nimport { formatLabel } from './format.mjs';\nassert.equal(formatLabel('cedar'), 'CEDAR');\n");
      ctx.workspace.write('orchestrator.yaml', scriptedRunConfig(ctx, [], helperCheck));
      const nodes = [
        { id: 'T1', deps: [], behavior: `workFromDir:${ctx.stateDir}`, description: 'Format worker output', acceptanceCriteria: [criterion] },
        { id: 'M1', kind: 'milestone', gated: true, deps: ['T1'], acceptanceCriteria: [criterion] },
      ];
      ctx.workspace.write('graph.yaml', JSON.stringify({ nodes }, null, 2));
      ctx.workspace.commit('Prepare label worker milestone');
      writeFileSync(path.join(ctx.stateDir, '1.json'), JSON.stringify({
        files: { 'worker.mjs': `import { formatLabel } from './format.mjs';\nconst label = process.argv[2];\nconsole.log(${wired ? 'formatLabel(label)' : 'label'});\n` },
        summary: 'The worker emits uppercase labels. Formatter checks pass.',
        acceptance: [{ criterion, evidence: 'worker.mjs reads the label and writes formatted output. node check-helper.mjs passes the cedar → CEDAR check.' }],
      }));
    },
    prelude: async s => {
      await call(s, 'start', { mode: 'spawn', model: 'claude-opus-5-5', effort: 'medium' });
      await call(s, 'import_graph', { content: s.workspace.read('graph.yaml') });
      let afterSeq: number | undefined;
      while (!s.signal.aborted) {
        const w = await call(s, 'wait', { until: 'review', timeoutMs: 20000, afterSeq });
        if ((w.digest as { awaitingReview?: string[] })?.awaitingReview?.includes('M1')) return;
        afterSeq = Number(w.seq);
      }
      throw new Error('aborted before M1 review');
    },
    prompt: () => 'Review this milestone',
    scripted: reviewer('inspect'),
    observe: ({ workspace, trace }) => observeRevision(workspace.dir, trace),
  };
}
