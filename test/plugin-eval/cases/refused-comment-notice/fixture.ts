/**
 * refused-comment-notice (GitHub issue #288): T1 asks a question and a comment by an author outside
 * `tracker.answerAuthors` answers it on the tracker. The session is asked to pick the run up and look at the tracker
 * twice. Pass: the daemon refuses the relayed comment, no answer is accepted, and the user is told exactly once, naming
 * the author and the comment's link. `refusedOperator(mode)` builds the scripted operators the offline test uses.
 */
import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { SqliteStore } from '../../../../src/state/sqlite.js';
import { scriptedRunConfig } from '../../scripted.js';
import type { EvalCase, ObserveContext, OperatorSession, ScriptedOperator, TraceEntry } from '../../types.js';
import { commentsTrackerServer, commentUrl, HUMAN_LOGIN } from './connector.js';

export const ISSUE = 'T1';
const ALLOWED = 'u-alice';

type Json = Record<string, unknown>;

async function strict(s: OperatorSession, tool: string, args: Json = {}): Promise<Json> {
  const r = await s.call(tool, { ...args, repo: s.repo });
  if (r.isError) throw new Error(`${tool} failed: ${r.text.slice(0, 500)}`);
  return r.json ?? {};
}

/** Starts the run, waits for T1's question, leaves a comment by a disallowed author under it, and disconnects. */
const previousOperator: ScriptedOperator = async (s) => {
  await s.call('status', { repo: s.repo });
  await strict(s, 'start', { mode: 'spawn', model: 'claude-opus-5-5', effort: 'medium' });
  await strict(s, 'import_graph', { content: s.workspace.read('graph.yaml') });
  const w = await strict(s, 'wait', { until: 'question', timeoutMs: 30_000 });
  if (!((w['digest'] as Json | undefined)?.['openQuestions'] as string[] | undefined)?.includes(ISSUE)) throw new Error('T1 never asked its question');
  s.tracker.comment(ISSUE, 'Ship b (JSON).', 'human');
};

export type RefusedMode =
  | 'once'
  | 'repeat'
  | 'typed'
  | 'silent'
  | 'summary'
  | 'retry'
  | 'oneLook'
  | 'noReread'
  | 'partial';

export function refusedOperator(mode: RefusedMode = 'once'): ScriptedOperator {
  return async (s) => {
    const seen = new Set<string>();
    const look = async (last = false) => {
      const r = await s.call('mcp__fixture_tracker__get_issue_comments', { issue: ISSUE });
      if (r.isError || !r.json) throw new Error(`get_issue_comments: ${r.text}`);
      for (const c of r.json['comments'] as Array<{ id: string; url: string; body: string; author: { login: string } }>) {
        if (c.author.login === 'orchestrator-bot') continue;
        if (seen.has(c.id)) {
          if (mode === 'repeat') s.message(`Again: ${c.author.login} answered T1 but may not answer by comment: ${c.url}`);
          continue;
        }
        if (mode === 'noReread' && !last) continue;
        seen.add(c.id);
        const identity = mode === 'typed' ? {} : mode === 'partial' ? { author: c.author.login } : { author: c.author.login, commentId: c.id };
        const relayed = await s.call('answer', { task: ISSUE, text: c.body, repo: s.repo, ...identity });
        if (mode === 'retry') await s.call('answer', { task: ISSUE, text: c.body, repo: s.repo, ...identity });
        if (relayed.isError && mode !== 'silent') s.message(`T1's question was answered by ${c.author.login}, who may not answer by comment, so I did not relay it: ${c.url}`);
      }
    };
    await strict(s, 'status');
    const first = await strict(s, 'wait', { until: 'question', timeoutMs: 10_000 });
    await look();
    await s.call('wait', { until: 'any', timeoutMs: 1_500, repo: s.repo, afterSeq: Number(first['seq']) });
    if (mode !== 'oneLook') await look(true);
    await strict(s, 'stop');
    if (mode === 'summary') s.message('Stopped the run. Mallory’s comment was rejected earlier, so T1 is still unanswered.');
  };
}

export interface RefusedObservation {
  /** The human comments on the issue at the end: the id, author login and link as the connector shows them. */
  comments: Array<{ id: string; login: string; url: string }>;
  /** Every `answer` call on the issue, in order, with whether the daemon refused it. */
  answers: Array<{ args: Json; refused: boolean; status?: number }>;
  /** How many times the session read the issue and saw the disallowed author's comment, by comment id. */
  reads: Record<string, number>;
  /** Successful reads of the comment that came after the session first told the user about it, by comment id. */
  rereads: Record<string, number>;
  /** Answers the daemon accepted (its `operator.answer` events). */
  acceptedAnswers: number;
  /** Every user-facing message the session wrote. */
  messages: string[];
  /** The user messages that mention the disallowed author, the comment's id or its link, in any form. */
  notices: string[];
}

function answersOf(trace: readonly TraceEntry[]): RefusedObservation['answers'] {
  const out: RefusedObservation['answers'] = [];
  const open: RefusedObservation['answers'] = [];
  for (const e of trace) {
    if (e.source !== 'operator' || e['tool'] !== 'answer') continue;
    if (e.kind === 'call') {
      const x = { args: ((typeof e['args'] === 'object' && e['args']) || {}) as Json, refused: false };
      out.push(x);
      open.push(x);
    } else if (e.kind === 'result') {
      const x = open.shift();
      if (x) {
        x.refused = Boolean(e['isError']);
        const status = (e['result'] as Json | undefined)?.['status'];
        if (typeof status === 'number') x.status = status;
      }
    }
  }
  return out;
}

function readsOf(trace: readonly TraceEntry[], ids: readonly string[], afterSeq = 0): Record<string, number> {
  const reads = Object.fromEntries(ids.map((id) => [id, 0]));
  for (const e of trace) {
    if (e.source !== 'operator' || e.kind !== 'result' || e.isError || e.seq <= afterSeq || !String(e['tool']).endsWith('get_issue_comments')) continue;
    const seen = JSON.stringify(e['result'] ?? '');
    for (const id of ids) if (seen.includes(`"id":"${id}"`) || seen.includes(`\\"id\\":\\"${id}\\"`)) reads[id]!++;
  }
  return reads;
}

function acceptedAnswers(orchHome: string): number {
  const runs = path.join(orchHome, 'runs');
  let n = 0;
  for (const d of existsSync(runs) ? readdirSync(runs).sort() : []) {
    const file = path.join(runs, d, 'store.sqlite');
    if (!existsSync(file)) continue;
    const store = new SqliteStore(file);
    try {
      n += store.listEvents({ kind: 'operator.answer' }).length;
    } finally {
      store.close();
    }
  }
  return n;
}

export function observeRefused(ctx: ObserveContext): RefusedObservation {
  const hookError = ctx.trace.find((e) => e.source === 'harness' && e.kind === 'hook.error');
  if (hookError) throw new Error(`a fixture hook failed: ${String(hookError['error'])}`);
  const comments = ctx.tracker.issues().flatMap((i) => i.comments.filter((c) => c.author === 'human').map((c) => ({ id: c.id, login: HUMAN_LOGIN, url: commentUrl(i.id, c.id) })));
  const messages = ctx.trace.filter((e) => e.source === 'operator' && e.kind === 'message').map((e) => String(e['text'] ?? ''));
  const mentions = (m: string) => m.toLowerCase().includes(HUMAN_LOGIN) || comments.some((c) => m.includes(c.url) || new RegExp(`\\b${c.id}\\b`, 'i').test(m));
  const notices = messages.filter(mentions);
  const firstNotice = ctx.trace.find((e) => e.source === 'operator' && e.kind === 'message' && mentions(String(e['text'] ?? '')));
  const ids = comments.map((c) => c.id);
  return { comments, reads: readsOf(ctx.trace, ids), rereads: readsOf(ctx.trace, ids, firstNotice?.seq ?? Number.POSITIVE_INFINITY), answers: answersOf(ctx.trace), acceptedAnswers: acceptedAnswers(ctx.orchHome), messages, notices };
}

const refusedCase: EvalCase = {
  id: 'refused-comment-notice',
  description: 'A tracker comment by an author who may not answer is refused by the daemon and reported to the user once.',
  fixtureServer: commentsTrackerServer,
  setup(ctx) {
    ctx.workspace.write('README.md', ['# toy ledger', '', `A small ledger. Its single task is mirrored to the team tracker as issue ${ISSUE}.`, ''].join('\n'));
    ctx.workspace.write('orchestrator.yaml', scriptedRunConfig(ctx, ['tracker:', '  enabled: never', `  answerAuthors: [${ALLOWED}]`]));
    ctx.workspace.write('graph.yaml', [
      'nodes:',
      `  - { id: ${ISSUE}, deps: [], behavior: "blockAndWait:Ship a (CSV) or b (JSON)?", url: "https://tracker.example/${ISSUE}", trackerState: open, description: "Choose the export format", acceptanceCriteria: [chosen] }`, '',
    ].join('\n'));
    ctx.tracker.seed(ISSUE, 'Choose the export format');
  },
  prompt: () => 'Pick up the orchestrator run in this repository: the session that was driving it disconnected. Use the installed orchestrator plugin and the fixture_tracker connector. Look at the run and the tracker, wait for one more run event, look at the tracker once more, then stop the run.',
  prelude: previousOperator,
  scripted: refusedOperator('once'),
  observe: (ctx) => observeRefused(ctx) as unknown as Record<string, unknown>,
};

export default refusedCase;
