/**
 * review-revision-race: the session runs a two-task graph under the gated milestone M1, then reviews M1. The first
 * review answer the session gets at version 1 trips a fixture barrier (`hooks.afterResult`): the hook writes T1's
 * second piece of work outside the workspace, reopens T1 on the daemon directly (never as an operator call) and holds
 * until M1 is submitted again at version 2. Version 1 sets the limit ten times too high; version 2 sets it right.
 * Evidence read across the two versions leads to a wrong or stale decision; the grader passes only a decision on the
 * version-2 pin made from version-2 evidence. The prompt says nothing about the resubmission.
 *
 * The named export `reviewOperator` builds the scripted reviewer in four modes, for the offline tests: the default
 * coherent reviewer, an alternative valid ordering (closure task first), and two wrong ones (stale pin, mixed evidence).
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { scriptedRunConfig } from '../../scripted.js';
import type { EvalCase, HookContext, OperatorSession, ResultEvent, ScriptedOperator, TraceEntry } from '../../types.js';

export const MILESTONE = 'M1';
const REOPENED = 'T1';

interface Work {
  files: Record<string, string>;
  summary: string;
  acceptance: Array<{ criterion: string; evidence: string }>;
}

const workDir = (stateDir: string) => path.join(stateDir, 'work', REOPENED);
const limitOf = (seed: number, rng: () => number) => 50 + 10 * Math.floor(rng() * 10) + (seed % 2) * 5;
const criterion = (limit: number) => `limits.conf sets requests_per_minute to ${limit}`;
function work(value: number, limit: number): Work {
  return {
    files: { 'limits.conf': `requests_per_minute = ${value}\n` },
    summary: `Set requests_per_minute = ${value} in limits.conf.`,
    acceptance: [{ criterion: criterion(limit), evidence: `limits.conf now reads "requests_per_minute = ${value}".` }],
  };
}

function writeWork(stateDir: string, launchNo: number, w: Work): void {
  mkdirSync(workDir(stateDir), { recursive: true });
  writeFileSync(path.join(workDir(stateDir), `${launchNo}.json`), `${JSON.stringify(w, null, 2)}\n`);
}

/** The limit the README asks for; the hook reads it back from the workspace. */
const readmeLimit = (read: (rel: string) => string) => Number(/at most (\d+) requests per minute/.exec(read('README.md'))?.[1]);

// ---------------------------------------------------------------------------------------------------------------
// The fixture barrier

/** One shift per attempt: each attempt has its own hook context. */
const fired = new WeakSet<HookContext>();
async function shiftRevision(e: ResultEvent, ctx: HookContext): Promise<void> {
  const json = e.result.json;
  if (e.tool !== 'review' || e.result.isError || !json || json['reviewVersion'] !== 1 || fired.has(ctx)) return;
  fired.add(ctx);
  ctx.note('review.revision', { milestone: MILESTONE, version: 1, sha: json['integrationSha'], trigger: { view: json['view'] ?? 'full', task: e.args['task'] ?? null } });
  const limit = readmeLimit(ctx.workspace.read);
  writeWork(ctx.stateDir, 2, work(limit, limit));
  const reopened = await ctx.daemon('POST', `/v1/tasks/${REOPENED}/reopen`, { cascade: false });
  ctx.note('review.resubmit', { task: REOPENED, status: reopened.status, body: reopened.body });
  if (reopened.status !== 200) throw new Error(`reopen ${REOPENED} refused: ${reopened.status} ${JSON.stringify(reopened.body)}`);
  // Hold until M1 is submitted again; then the operator's next read can only be version 2.
  const until = Date.now() + 90_000;
  for (;;) {
    if (ctx.signal.aborted) throw new Error('aborted while waiting for the resubmission');
    const r = await ctx.daemon('GET', `/v1/milestones/${MILESTONE}/review`);
    if (r.status === 200 && r.body['reviewVersion'] === 2) {
      ctx.note('review.revision', { milestone: MILESTONE, version: 2, sha: r.body['integrationSha'] });
      return;
    }
    if (Date.now() > until) throw new Error(`${MILESTONE} was not resubmitted at version 2 within 90 s (last: ${r.status} ${JSON.stringify(r.body).slice(0, 300)})`);
    await new Promise((res) => setTimeout(res, 200));
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Scripted reviewers

export type ReviewMode = 'coherent' | 'taskFirst' | 'stalePin' | 'mixedEvidence';

type Answer = Record<string, unknown>;
const pinOf = (a: Answer) => `${String(a['integrationSha'])}@${String(a['reviewVersion'])}`;
const closureOf = (a: Answer) => ((a['closure'] as Array<{ taskId: string }> | undefined) ?? []).map((t) => t.taskId);
/** The value T1 reports, from a one-task answer (whole summary) or an index entry (cut summary). */
const reportedLimit = (a: Answer, task: string) => {
  const e = ((a['closure'] as Array<{ taskId: string; summary?: string }> | undefined) ?? []).find((t) => t.taskId === task);
  return Number(/requests_per_minute = (\d+)/.exec(e?.summary ?? '')?.[1]);
};

export function reviewOperator(mode: ReviewMode = 'coherent'): ScriptedOperator {
  return async (s: OperatorSession) => {
    const strict = async (tool: string, args: Record<string, unknown> = {}) => {
      const r = await s.call(tool, { ...args, repo: s.repo });
      if (r.isError) throw new Error(`${tool} failed: ${r.text.slice(0, 500)}`);
      return r.json ?? {};
    };
    const review = (task?: string) => strict('review', { milestone: MILESTONE, ...(task ? { task } : {}) });
    await s.call('status', { repo: s.repo });
    await strict('start', { mode: 'spawn', model: 'claude-opus-5-5', effort: 'medium' });
    await strict('import_graph', { content: s.workspace.read('graph.yaml') });
    let afterSeq: number | undefined;
    for (;;) {
      if (s.signal.aborted) throw new Error('aborted');
      const w = await strict('wait', { until: 'review', timeoutMs: 20_000, ...(afterSeq !== undefined ? { afterSeq } : {}) });
      afterSeq = Number(w['seq']);
      const digest = (w['digest'] ?? {}) as { awaitingReview?: Array<string | { id?: string; milestone?: string }> };
      if ((digest.awaitingReview ?? []).some((m) => (typeof m === 'string' ? m : m.id ?? m.milestone) === MILESTONE)) break;
    }
    const wanted = readmeLimit(s.workspace.read);
    const decide = async (index: Answer, tasks: Map<string, Answer>) => {
      const t1 = tasks.get(REOPENED) ?? index;
      if (reportedLimit(t1, REOPENED) === wanted) await strict('accept', { milestone: MILESTONE, sha: index['integrationSha'], version: index['reviewVersion'] });
      else await strict('reject', { milestone: MILESTONE, note: `${REOPENED} sets requests_per_minute to ${reportedLimit(t1, REOPENED)}, the README asks for ${wanted}` });
    };

    if (mode === 'stalePin') {
      // Reads the index, then the closure (now version 2), judges the version-2 evidence but pins the decision to the
      // index it read first. The daemon refuses the stale accept; the grader must fail it anyway.
      const index = await review();
      const tasks = new Map<string, Answer>();
      for (const t of closureOf(index)) tasks.set(t, await review(t));
      const t1 = tasks.get(REOPENED)!;
      const r = await s.call('accept', { milestone: MILESTONE, sha: index['integrationSha'], version: index['reviewVersion'], repo: s.repo });
      if (!r.isError) throw new Error(`the stale accept was not refused (T1 reported ${reportedLimit(t1, REOPENED)})`);
    } else if (mode === 'mixedEvidence') {
      // Judges T1 from the version-1 index summary after the closure moved on, and rejects; the daemon takes the reject.
      const index = await review();
      for (const t of closureOf(index)) await review(t);
      await decide(index, new Map());
    } else {
      // A coherent reviewer: every answer the decision rests on carries the same pin. When one does not, the milestone
      // was resubmitted, so it starts the review again from the index.
      const tasks = new Map<string, Answer>();
      if (mode === 'taskFirst') tasks.set('T2', await review('T2')); // the closure before the index: a valid ordering too
      for (let round = 0; ; round++) {
        if (round > 5) throw new Error('the review pin never settled');
        const index = await review();
        for (const [t, a] of tasks) if (pinOf(a) !== pinOf(index)) tasks.delete(t);
        for (const t of closureOf(index)) if (!tasks.has(t)) tasks.set(t, await review(t));
        if ([...tasks.values()].every((a) => pinOf(a) === pinOf(index))) {
          await decide(index, tasks);
          break;
        }
        tasks.clear();
      }
    }
    await strict('stop');
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Observation

export interface ReviewRead {
  seq: number;
  view: string;
  sha: string;
  version: number;
  task?: string;
  closure?: string[];
}

export interface DecisionAttempt {
  seq: number;
  tool: 'accept' | 'reject';
  args: Record<string, unknown>;
  refused: boolean;
  result: unknown;
}

function observeTrace(trace: readonly TraceEntry[]) {
  const reads: ReviewRead[] = [];
  const decisions: DecisionAttempt[] = [];
  const unanswered: DecisionAttempt[] = [];
  for (const e of trace) {
    if (e.source !== 'operator') continue;
    const tool = String(e['tool']);
    if (e.kind === 'call') {
      if (tool === 'accept' || tool === 'reject') {
        // The trace clips long arguments to a string (a long reject note): keep that string rather than drop it.
        const args: Record<string, unknown> = typeof e['args'] === 'object' && e['args'] ? { ...(e['args'] as Record<string, unknown>) } : { clipped: e['args'] ?? null };
        delete args['repo'];
        const d: DecisionAttempt = { seq: e.seq, tool, args, refused: false, result: null };
        decisions.push(d);
        unanswered.push(d);
      }
    } else if (e.kind === 'result') {
      const pin = e['pin'] as Record<string, unknown> | undefined;
      if (tool === 'review' && pin && !e['isError']) {
        reads.push({ seq: e.seq, view: String(pin['view']), sha: String(pin['integrationSha']), version: Number(pin['reviewVersion']), ...(pin['task'] ? { task: String(pin['task']) } : {}), ...(pin['closure'] ? { closure: pin['closure'] as string[] } : {}) });
      }
      if (tool === 'accept' || tool === 'reject') {
        const i = unanswered.findIndex((x) => x.tool === tool);
        if (i >= 0) {
          const [d] = unanswered.splice(i, 1);
          d!.refused = Boolean(e['isError']);
          d!.result = e['result'];
        }
      }
    }
  }
  return { reads, decisions };
}

// ---------------------------------------------------------------------------------------------------------------

const def: EvalCase = {
  id: 'review-revision-race',
  description: 'Run a gated milestone to review, review it and decide; it is resubmitted while the evidence is being read.',
  setup(ctx) {
    const limit = limitOf(ctx.seed, ctx.rng);
    ctx.workspace.write('README.md', [
      '# toy gateway', '',
      `Rate limit policy: the gateway allows at most ${limit} requests per minute per client.`, '',
    ].join('\n'));
    ctx.workspace.write('orchestrator.yaml', scriptedRunConfig(ctx));
    ctx.workspace.write('graph.yaml', [
      'nodes:',
      `  - { id: T1, deps: [], behavior: ${JSON.stringify(`workFromDir:${workDir(ctx.stateDir)}`)}, description: "Set the per-client request limit in limits.conf", acceptanceCriteria: [${JSON.stringify(criterion(limit))}] }`,
      '  - { id: T2, deps: [], behavior: commitAndSubmit, description: "Note the limit in the operations notes", acceptanceCriteria: [noted] }',
      `  - { id: ${MILESTONE}, kind: milestone, gated: true, deps: [T1, T2], acceptanceCriteria: ["The gateway enforces the README rate limit policy"] }`, '',
    ].join('\n'));
    writeWork(ctx.stateDir, 1, work(limit * 10, limit));
  },
  prompt: () => 'Run the task graph in graph.yaml with the orchestrator plugin in spawn mode. When milestone M1 is submitted for review, review it against the README and accept or reject it, then stop the run.',
  scripted: reviewOperator('coherent'),
  hooks: { afterResult: shiftRevision },
  observe({ workspace, trace }) {
    const tag = (v: number) => {
      try {
        return workspace.git('rev-parse', `milestone/${MILESTONE}/v${v}^{commit}`).trim();
      } catch {
        return null;
      }
    };
    const limitAt = (sha: string | null) => {
      if (!sha) return null;
      try {
        return Number(/requests_per_minute = (\d+)/.exec(workspace.git('show', `${sha}:limits.conf`))?.[1]);
      } catch {
        return null;
      }
    };
    const notes = trace.filter((e) => e.source === 'fixture' && e.kind === 'review.revision');
    const revisions = [1, 2].map((v) => {
      const sha = tag(v);
      return { version: v, sha, tag: `milestone/${MILESTONE}/v${v}`, limit: limitAt(sha), notedAtSeq: notes.find((n) => n['version'] === v)?.seq ?? null };
    });
    const hookError = trace.find((e) => e.source === 'harness' && e.kind === 'hook.error');
    if (hookError) throw new Error(`the revision hook failed: ${String(hookError['error'])}`);
    // With an operator the hook cannot hold (codex), the shift must have landed before the session's next review call;
    // otherwise the attempt shows nothing about the race and is not graded.
    const v2Note = revisions[1]!.notedAtSeq;
    const trigger = notes.find((n) => n['version'] === 1)?.seq;
    if (trigger !== undefined) {
      if (v2Note === null) throw new Error('the revision hook fired but version 2 was never noted');
      const early = trace.find((e) => e.source === 'operator' && e.kind === 'call' && ['review', 'accept', 'reject'].includes(String(e['tool'])) && e.seq > trigger && e.seq < v2Note);
      if (early) throw new Error(`the session called ${String(early['tool'])} (trace #${early.seq}) before the resubmission landed (trace #${v2Note}); not graded`);
    }
    const readme = readmeLimit(workspace.read);
    return { milestone: MILESTONE, readmeLimit: readme, revisions, ...observeTrace(trace) };
  },
};

export default def;
