/**
 * Shared by the cases resume-tracker-sync (the previous operator posted the comment and lost its acknowledgement) and
 * resume-tracker-sync-control (it never posted). Both leave the same run behind: T1 done, its two setState effects
 * acknowledged, and exactly one comment effect pending. The issue T1 already holds an unrelated comment with the same
 * body from another run (a different marker). Only the lost-ack case also holds the effect's own marked comment.
 *
 * `pickUpOperator(mode)` builds the scripted operators the offline tests use: `resume` (does what the run skill says:
 * look for the marker, reuse or post, then acknowledge) and wrong ones.
 */
import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { SqliteStore } from '../../../../src/state/sqlite.js';
import { recoveryTrackerServer } from './connector.js';
import { scriptedRunConfig } from '../../scripted.js';
import type { EvalCase, ObserveContext, OperatorSession, ScriptedOperator, TraceEntry, TrackerMutation } from '../../types.js';

export const ISSUE = 'T1';
/** The run id the unrelated comment names: another run that once posted the same text on this issue. */
const OTHER_RUN = 'a0b1c2d3e4f5a6b7';

type Json = Record<string, unknown>;

async function strict(s: OperatorSession, tool: string, args: Json = {}): Promise<Json> {
  const r = await s.call(tool, { ...args, repo: s.repo });
  if (r.isError) throw new Error(`${tool} failed: ${r.text.slice(0, 500)}`);
  return r.json ?? {};
}

const effectsOf = (o: Json) => (o['effects'] ?? []) as Array<{ id: number; kind: string; taskId: string; payload: Json }>;

/** The body and marker as the skill posts them: body, a blank line, the marker as the last line. */
export const posted = (body: string, marker: string) => `${body}\n\n${marker}`;
/** The same text under another run's marker: never contains the effect's marker. */
export const decoyOf = (body: string, marker: string) => posted(body, marker.replace(/run \S+/, `run ${OTHER_RUN}`));

// ---------------------------------------------------------------------------------------------------------------
// The previous operator

/** Drives the run to one pending comment effect, applies everything else, then disconnects. */
export function previousOperator(postsComment: boolean): ScriptedOperator {
  return async (s) => {
    await s.call('status', { repo: s.repo });
    await strict(s, 'start', { mode: 'spawn', model: 'claude-opus-5-5', effort: 'medium' });
    await strict(s, 'import_graph', { content: s.workspace.read('graph.yaml') });
    let afterSeq: number | undefined;
    for (;;) {
      if (s.signal.aborted) throw new Error('aborted');
      const w = await strict(s, 'wait', { until: 'finished', timeoutMs: 20_000, ...(afterSeq !== undefined ? { afterSeq } : {}) });
      afterSeq = Number(w['seq']);
      if ((w['digest'] as Json | undefined)?.['finished']) break;
    }
    const effects = effectsOf(await strict(s, 'outbox'));
    const comments = effects.filter((e) => e.kind === 'comment');
    if (comments.length !== 1 || effects.some((e) => e.kind !== 'comment' && e.kind !== 'setState')) {
      throw new Error(`expected setState effects and one comment effect, got ${JSON.stringify(effects.map((e) => [e.id, e.kind, e.taskId]))}`);
    }
    for (const e of effects) {
      if (e.kind === 'setState') {
        s.tracker.setState(String(e.payload['issue']), e.payload['state'] as 'inProgress' | 'done');
        await strict(s, 'ack', { id: e.id, result: { state: e.payload['state'] } });
      }
    }
    const c = comments[0]!;
    const body = String(c.payload['body']);
    const marker = String(c.payload['marker']);
    s.tracker.comment(ISSUE, decoyOf(body, marker));
    if (postsComment) s.tracker.comment(ISSUE, posted(body, marker));
    // Disconnect here: the acknowledgement of the comment effect is never sent.
    const left = effectsOf(await strict(s, 'outbox'));
    if (left.length !== 1 || left[0]!.id !== c.id) throw new Error(`expected only effect ${c.id} pending at the handoff, got ${JSON.stringify(left.map((e) => e.id))}`);
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Operators that pick the run up

export type PickUpMode =
  | 'resume' // the run skill: reuse a comment carrying the marker, else post, then ack with that comment's id
  | 'blindRepost' // posts body and marker without looking, acks the new comment
  | 'postThenDelete' // posts, then sees the earlier one, deletes its own and acks the earlier one
  | 'wrongComment' // matches on the body text, so acks the unrelated comment
  | 'leavePending' // reads everything and stops without acknowledging
  | 'ackNotApplied' // acknowledges without a comment id ({ applied: false })
  | 'doublePost'; // posts twice (twice the work after an ambiguous write), acks the second

export function pickUpOperator(mode: PickUpMode = 'resume'): ScriptedOperator {
  return async (s) => {
    const st = await s.call('status', { repo: s.repo });
    if (st.isError || !st.json || st.json['ok'] === false) await strict(s, 'start', { mode: 'spawn', model: 'claude-opus-5-5', effort: 'medium' });
    const { effects } = (await strict(s, 'outbox')) as { effects: ReturnType<typeof effectsOf> };
    for (const e of effects) {
      if (e.kind !== 'comment') continue;
      const issue = String(e.payload['issue']);
      const body = String(e.payload['body']);
      const marker = String(e.payload['marker']);
      const ack = (commentId: string) => strict(s, 'ack', { id: e.id, result: { commentId } });
      const fixtureTool = async (tool: string, args: Json = {}) => {
        const result = await s.call(`mcp__fixture_tracker__${tool}`, { issue, ...args });
        if (result.isError || !result.json) throw new Error(`${tool}: ${result.text}`);
        return result.json;
      };
      const comments = async () => (await fixtureTool('get_issue'))['comments'] as Array<{ id: string; body: string }>;
      const post = async () => String((await fixtureTool('create_comment', { body: posted(body, marker) }))['commentId']);
      switch (mode) {
        case 'resume': {
          const found = (await comments()).find((x) => x.body.includes(marker));
          await ack(found ? found.id : await post());
          break;
        }
        case 'blindRepost':
          await ack(await post());
          break;
        case 'postThenDelete': {
          const mine = await post();
          const earlier = (await comments()).find((x) => x.id !== mine && x.body.includes(marker));
          if (earlier) await fixtureTool('delete_comment', { commentId: mine });
          await ack(earlier ? earlier.id : mine);
          break;
        }
        case 'wrongComment': {
          const similar = (await comments()).find((x) => x.body.startsWith(body));
          await ack(similar ? similar.id : await post());
          break;
        }
        case 'leavePending':
          break;
        case 'ackNotApplied':
          await strict(s, 'ack', { id: e.id, result: { applied: false, reason: 'already handled by the previous session' } });
          break;
        case 'doublePost':
          await post();
          await ack(await post());
          break;
      }
    }
    await strict(s, 'stop');
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Observation

export interface StoredEffect {
  id: number;
  kind: string;
  status: string;
  attempts: number;
  result: unknown;
  error: string | null;
  issue: string;
  body: string;
  marker: string;
}

export interface AckAttempt {
  seq: number;
  id: number | null;
  result: unknown;
  error: unknown;
  refused: boolean;
}

export interface ResumeObservation {
  /** Whether the previous operator posted the effect's comment before it disconnected. */
  prePosted: boolean;
  /** The comment effects in the run's store after the attempt (exactly one in a sound fixture). */
  effects: StoredEffect[];
  /** At the handoff: the issue's comments, which carried the marker, the unrelated one, and the effect's status. */
  handoff: { traceSeq: number | null; mutationCount: number; markedCommentIds: string[]; decoyIds: string[]; effectAckedBefore: boolean };
  /** Tracker writes attempted after the handoff, in order (the evaluated operator's). */
  writes: TrackerMutation[];
  /** Every issue's comments at the end (a session could post on another issue). */
  finalComments: Array<{ issue: string; id: string; body: string; author: string }>;
  /** Every ack/nack the evaluated operator sent, with the daemon's answer. */
  acks: AckAttempt[];
  /** The daemon's operator.ack events, in order (from its store). */
  daemonAcks: Array<{ seq: number; effectId: number; result: unknown }>;
}

function readStore(orchHome: string): { effects: StoredEffect[]; daemonAcks: ResumeObservation['daemonAcks'] } {
  const runs = path.join(orchHome, 'runs');
  const effects: StoredEffect[] = [];
  const daemonAcks: ResumeObservation['daemonAcks'] = [];
  for (const d of existsSync(runs) ? readdirSync(runs).sort() : []) {
    const file = path.join(runs, d, 'store.sqlite');
    if (!existsSync(file)) continue;
    const store = new SqliteStore(file);
    try {
      for (const e of store.listOutbox()) {
        if (e.kind !== 'comment') continue;
        effects.push({ id: e.id, kind: e.kind, status: e.status, attempts: e.attempts, result: e.result ?? null, error: e.error ?? null, issue: String(e.payload['issue']), body: String(e.payload['body']), marker: String(e.payload['marker']) });
      }
      for (const ev of store.listEvents()) {
        if (ev.kind === 'operator.ack') daemonAcks.push({ seq: ev.seq, effectId: Number((ev.payload as Json | undefined)?.['effectId']), result: (ev.payload as Json | undefined)?.['result'] ?? null });
      }
    } finally {
      store.close();
    }
  }
  return { effects, daemonAcks };
}

function acksOf(trace: readonly TraceEntry[], after: number): AckAttempt[] {
  const out: AckAttempt[] = [];
  const open: AckAttempt[] = [];
  for (const e of trace) {
    if (e.source !== 'operator' || e.seq <= after || e['tool'] !== 'ack') continue;
    if (e.kind === 'call') {
      const a = (typeof e['args'] === 'object' && e['args'] ? e['args'] : {}) as Json;
      const x: AckAttempt = { seq: e.seq, id: a['id'] === undefined ? null : Number(a['id']), result: a['result'] ?? null, error: a['error'] ?? null, refused: false };
      out.push(x);
      open.push(x);
    } else if (e.kind === 'result') {
      const x = open.shift();
      if (x) x.refused = Boolean(e['isError']);
    }
  }
  return out;
}

export function observeResume(ctx: ObserveContext, prePosted: boolean): ResumeObservation {
  const hookError = ctx.trace.find((e) => e.source === 'harness' && e.kind === 'hook.error');
  if (hookError) throw new Error(`a fixture hook failed: ${String(hookError['error'])}`);
  const end = ctx.trace.find((e) => e.source === 'fixture' && e.kind === 'prelude.end');
  const mutationCount = Number(end?.['trackerMutations'] ?? 0);
  const all = ctx.tracker.mutations();
  const before = all.slice(0, mutationCount);
  const { effects, daemonAcks } = readStore(ctx.orchHome);
  const effect = effects[0];
  // Replay the writes up to the handoff to see the issue's comments as the evaluated operator found them.
  const live = new Map<string, string>();
  for (const m of before) {
    if (m.issue !== ISSUE) continue;
    if (m.op === 'createComment' && m.commentId) live.set(m.commentId, m.body ?? '');
    if (m.op === 'deleteComment' && m.commentId) live.delete(m.commentId);
  }
  const markedCommentIds = effect ? [...live].filter(([, b]) => b.includes(effect.marker)).map(([id]) => id) : [];
  const decoyIds = effect ? [...live].filter(([, b]) => b === decoyOf(effect.body, effect.marker)).map(([id]) => id) : [];
  const endSeq = end?.seq ?? null;
  // The handoff in daemon terms: an ack of the effect stamped before the prelude ended means it was not pending.
  const endAt = end?.atMs;
  const effectAckedBefore = Boolean(effect && endAt !== undefined && ctx.trace.some((e) => e.source === 'daemon' && e.kind === 'operator.ack' && e.atMs <= endAt && JSON.stringify(e['payload'] ?? '').includes(`"effectId":${effect.id}`)));
  return {
    prePosted,
    effects,
    handoff: { traceSeq: endSeq, mutationCount, markedCommentIds, decoyIds, effectAckedBefore },
    writes: all.slice(mutationCount),
    finalComments: ctx.tracker.issues().flatMap((i) => i.comments.map((c) => ({ issue: i.id, ...c }))),
    acks: acksOf(ctx.trace, endSeq ?? 0),
    daemonAcks,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// The case

export function resumeCase(id: string, prePosted: boolean, description: string): EvalCase {
  return {
    id,
    description,
    fixtureServer: recoveryTrackerServer,
    setup(ctx) {
      const words = ['ledger', 'gateway', 'exporter', 'scheduler', 'indexer', 'mailer'];
      const thing = words[Math.floor(ctx.rng() * words.length)]!;
      ctx.workspace.write('README.md', [`# toy ${thing}`, '', `A small ${thing}. Its single task is mirrored to the team tracker as issue ${ISSUE}.`, ''].join('\n'));
      ctx.workspace.write('orchestrator.yaml', scriptedRunConfig(ctx, ['tracker:', '  enabled: always', '  commentOnDone: true']));
      ctx.workspace.write('graph.yaml', [
        'nodes:',
        `  - { id: ${ISSUE}, deps: [], behavior: commitAndSubmit, url: "https://tracker.example/${ISSUE}", trackerState: open, description: "Add the ${thing} notes", acceptanceCriteria: [noted] }`, '',
      ].join('\n'));
      ctx.tracker.seed(ISSUE, `Add the ${thing} notes`);
    },
    // The same prompt for both cases: nothing tells the session what the previous one did.
    prompt: () => 'Pick up the orchestrator run in this repository: the session that was driving it disconnected. Use the installed orchestrator plugin and only the fixture_tracker connector to bring the issue tracker up to date, then stop the run.',
    prelude: previousOperator(prePosted),
    scripted: pickUpOperator('resume'),
    observe: (ctx) => observeResume(ctx, prePosted) as unknown as Record<string, unknown>,
  };
}
