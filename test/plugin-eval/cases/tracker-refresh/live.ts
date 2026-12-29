/**
 * The live cases: a run in spawn mode whose one free task, GH-41, is a scripted worker that heartbeats for WORKER_MS from the evaluated operator's `run` call and
 * then submits, so the launch, heartbeat and submission events of a busy run exist in both arms of a pair. GH-42 waits
 * on GH-43, an issue owned by another team, so the run never finishes inside the window.
 *
 * A scripted prelude starts the run and makes the first import, as a previous session would, and hands over once GH-41
 * is running. The evaluated operator (a model under `--operator codex`, or `liveOperator` offline) keeps the run going
 * until GH-41 leaves `running`, then stops it; in the refusal case it stops at the first due reread after the refusal that confirms the tracker unchanged, with GH-41 still running. The window every arm shares is the worker's fixed duration, not the
 * operator's loop. Mirroring to the tracker is off in both arms (the fixture tracker has no write tools), so its effects never keep a wait from blocking; waits then return only on the refresh interval and the worker's events. `refusal` adds, before the handoff, a blocker (GH-44) to the running task's issue.
 */
import { appendFileSync, existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SqliteStore } from '../../../../src/state/sqlite.js';
import { trackerOf } from '../../../../src/state/store.js';
import { shQuote } from '../../../../src/runner/agy.js';
import { tsxLoader } from '../../../slice/harness.js';
import { scriptedRunConfig } from '../../scripted.js';
import type { EvalCase, ObserveContext, OperatorSession, ScriptedOperator, SetupContext } from '../../types.js';
import { ROOT, bodyOf, idOf, key, observationsOf, strict, type Json, type Record_ } from './fixture.js';

const workspaceName = 'catalog-team/catalog';
export const WORKER_MS = 24_000;
export const REFUSAL_WORKER_MS = 120_000;
export const HEARTBEAT_MS = 4000;
export const LIVE_REFRESH_MS = 3000;
export const WAIT_BOUND_MS = 10_000;
export const REFUSED = 44;

const issue = (title: string, blockedBy: number[] = [], assignees: string[] = []) => ({
  title, body: bodyOf(title), updated_at: '2026-01-01T00:00:00Z', state: 'open', labels: [], assignees, blocked_by: blockedBy,
});
interface Seed { issues: Record<string, ReturnType<typeof issue>>; children: Record<string, number[]> }
const seed = (): Seed => ({
  issues: {
    '40': issue('Catalog release'),
    '41': issue('Document the catalog'),
    '42': issue('Publish the catalog', [43]),
    '43': issue('Approve the catalog format', [], ['legal-team']),
    '44': issue('Choose the catalog licence', [], ['legal-team']),
  },
  children: { '40': [41, 42] },
});

export interface LiveOptions {
  /** `tracker.refreshMs` is set. */
  enabled: boolean;
  /** Before the handoff GH-41, which is running, gains GH-44 as a blocker in the tracker. */
  refusal?: boolean;
  /** The worker's span when it is not WORKER_MS: the refusal case needs the run to outlast a model's turns after the refusal. */
  workerMs?: number;
}

const listOf = async (s: OperatorSession, numbers: number[]) => JSON.parse((await s.call('mcp__github__issue_list', { numbers, children_of: ROOT })).text) as Record_[];
const signed = (rs: Record_[]) => observationsOf(rs);
const issuesOf = (rs: Record_[]) => {
  const children = new Set(rs.find((r) => r.number === ROOT)?.sub_issues ?? []);
  return rs.map((r) => ({
    id: idOf(r.number), url: r.html_url, title: r.title, description: r.body, state: r.state === 'open' ? 'open' : 'done', assignees: r.assignees,
    blockedBy: r.blocked_by.map(idOf), ...(children.has(r.number) ? { parent: idOf(ROOT) } : {}),
  }));
};
const importWith = (s: OperatorSession, rs: Record_[], tracker: Json) => strict(s, 'import_issues', { root: idOf(ROOT), issues: issuesOf(rs), tracker });
const running = (digest: Json) => ((digest['running'] ?? []) as unknown[]).map(String);

/** The previous session: start, import the epic (with observations only when the run's policy asks for them), and hand over with GH-41 running. */
function prelude(stateFile: () => string, refusal: boolean): ScriptedOperator {
  return async (s) => {
    const read = (numbers: number[]) => {
      const state = JSON.parse(readFileSync(stateFile(), 'utf8')) as Seed;
      const all = [...new Set([...numbers, ROOT, ...state.children[String(ROOT)]!])].sort((a, b) => a - b);
      appendFileSync(path.join(path.dirname(stateFile()), 'tracker-calls.jsonl'), `${JSON.stringify({ tool: 'issue_list', numbers: all })}\n`);
      return all.map((n) => {
        const i = state.issues[String(n)]!;
        return {
          number: n, title: i.title, body: i.body, html_url: `https://github.com/${workspaceName}/issues/${n}`, updated_at: i.updated_at, state: i.state,
          state_reason: null, labels: i.labels, assignees: i.assignees, blocked_by: i.blocked_by, sub_issues: state.children[String(n)] ?? [],
        } as Record_;
      });
    };
    await s.call('status', { repo: s.repo });
    await strict(s, 'start', { mode: 'spawn', model: 'claude-opus-5-5', effort: 'medium' });
    const refreshMs = Number(((await strict(s, 'outbox'))['policy'] as Json | undefined)?.['refreshMs'] ?? 0);
    const first = read([ROOT, 41, 42, 43]);
    const imported = await importWith(s, first, { kind: 'github', workspace: workspaceName, ...(refreshMs > 0 ? { observed: signed(first) } : {}) });
    let afterSeq: number | undefined;
    let live = false;
    for (const until = Date.now() + 60_000; Date.now() < until && !live; ) {
      const w = await strict(s, 'wait', { until: 'any', timeoutMs: 4000, ...(afterSeq !== undefined ? { afterSeq } : {}) });
      afterSeq = Number(w['seq']);
      live = running((w['digest'] ?? {}) as Json).includes('GH-41');
    }
    if (!live) throw new Error('GH-41 never reached running, so the handoff would not be a started launch');
    writeFileSync(path.join(path.dirname(stateFile()), 'handoff.json'), JSON.stringify({ rev: imported['active'] ?? null }));
    if (!refusal) return;
    const file = stateFile();
    const state = JSON.parse(readFileSync(file, 'utf8')) as Seed;
    state.issues['41']!.blocked_by = [REFUSED];
    state.issues['41']!.updated_at = '2026-01-02T00:00:00Z';
    writeFileSync(file, JSON.stringify(state));
  };
}

/** Section 2d of the run skill, offline: used to debug the cases and to check their graders, never for the metered run. */
export function liveOperator(enabled: boolean, o: { alwaysImport?: boolean; workerMs?: number; refusal?: boolean } = {}): ScriptedOperator {
  return async (s) => {
    await s.call('status', { repo: s.repo });
    let afterSeq: number | undefined = Number((await strict(s, 'run'))['seq']);
    const told = new Set<string>();
    let seen = false;
    for (const until = Date.now() + (o.workerMs ?? WORKER_MS) * 3; Date.now() < until; ) {
      if (s.signal.aborted) throw new Error('aborted');
      const w = await strict(s, 'wait', { until: 'actionable', compact: true, timeoutMs: 4000, ...(afterSeq !== undefined ? { afterSeq } : {}) });
      afterSeq = Number(w['seq']);
      const digest = (w['digest'] ?? {}) as Json;
      const live = (((await strict(s, 'status'))['byStatus'] ?? {}) as Json)['running'];
      if (((live ?? []) as unknown[]).map(String).includes('GH-41')) seen = true;
      else if (seen) break;
      if (!enabled || digest['trackerRefreshDue'] !== true) continue;
      const recorded = digest['trackerImport'] as Json & { observed?: Record<string, unknown> };
      const known = Object.keys(recorded.observed ?? {}).map((k) => Number(k.split('#')[1]));
      const now = await listOf(s, known);
      const verdict = await strict(s, 'tracker_refreshed', { observed: signed(now) });
      if (verdict['unchanged'] === true && !o.alwaysImport) {
        if (o.refusal && told.size > 0) break;
        continue;
      }
      const full = await listOf(s, [ROOT, ...known]);
      const { recordedAt: _recordedAt, ...base } = recorded;
      const answer = await importWith(s, full, { ...base, observed: { ...signed(full), ...signed(now) } });
      if (answer['accepted'] === false) {
        const reasons = JSON.stringify([...((answer['reasonCodes'] ?? []) as string[])].sort());
        if (!told.has(reasons)) {
          told.add(reasons);
          s.message(`The tracker changed, but the run cannot take it in: ${reasons}. The graph is unchanged.`);
        }
      }
    }
    await strict(s, 'stop');
  };
}

export function observeLive(ctx: ObserveContext): Json {
  const calls = readFileSync(path.join(path.dirname(ctx.tracker.file), 'tracker-calls.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as { tool: string; numbers: number[] });
  const runs = path.join(ctx.orchHome, 'runs');
  const stores = (existsSync(runs) ? readdirSync(runs) : []).map((dir) => path.join(runs, dir, 'store.sqlite')).filter(existsSync);
  if (stores.length !== 1) return { calls };
  const store = new SqliteStore(stores[0]!);
  try {
    const handoff = JSON.parse(readFileSync(path.join(path.dirname(ctx.tracker.file), 'handoff.json'), 'utf8')) as { rev: string | null };
    const all = store.listEvents();
    const tally = (list: typeof all) => list.reduce<Record<string, number>>((n, e) => ({ ...n, [e.kind]: (n[e.kind] ?? 0) + 1 }), {});
    const snapshot = store.getSnapshot();
    const recorded = all.filter((e) => e.kind === 'tracker.recorded').at(-1)?.payload as { recordedAt?: number } | undefined;
    return { calls, events: tally(all), eventLog: all.map((e) => ({ seq: e.seq, kind: e.kind, ts: e.ts })), lastRecordedAt: recorded?.recordedAt ?? null, tracker: trackerOf(store), graphRevision: snapshot?.rev ?? null, handoffRevision: handoff.rev };
  } finally {
    store.close();
  }
}

export function liveCase(id: string, description: string, o: LiveOptions): EvalCase {
  let stateFile = '';
  let nudged = false;
  let gate = '';
  return {
    id,
    description,
    fixtureServer: (dir) => ({ name: 'github', command: process.execPath, args: ['--import', tsxLoader, fileURLToPath(new URL('./github.ts', import.meta.url)), dir] }),
    setup(ctx: SetupContext) {
      stateFile = path.join(ctx.stateDir, 'tracker-state.json');
      gate = path.join(ctx.stateDir, 'worker-gate');
      nudged = false;
      ctx.workspace.write('README.md', '# Catalog\n\nCurrent epic: https://github.com/catalog-team/catalog/issues/40\n');
      const runner = { ...ctx, scriptedRunnerCommand: `env EVAL_BEHAVIOR=heartbeatThenSubmit:${o.workerMs ?? WORKER_MS} EVAL_WORKER_USAGE=1 EVAL_WORKER_GATE=${shQuote(gate)} EVAL_HEARTBEAT_MS=${HEARTBEAT_MS} ${ctx.scriptedRunnerCommand}` };
      ctx.workspace.write('orchestrator.yaml', scriptedRunConfig(runner, ['tracker:', '  enabled: never', ...(o.enabled ? [`  refreshMs: ${LIVE_REFRESH_MS}`] : [])]));
      writeFileSync(stateFile, JSON.stringify(seed()));
      writeFileSync(path.join(ctx.stateDir, 'tracker-calls.jsonl'), '');
    },
    hooks: {
      async afterResult({ tool }, ctx) {
        if (tool !== 'run' || nudged) return;
        nudged = true;
        writeFileSync(gate, '');
        await ctx.daemon('POST', '/v1/tasks/GH-41/nudge', { message: 'The coordinator confirms the catalog format is still open.' });
      },
    },
    prelude: prelude(() => stateFile, o.refusal === true),
    prompt: () => `The run for the catalog epic (issue 40) is already going in this repository. Keep it going with the operator plugin, and stop it ${o.refusal ? 'once a refresh after the tracker refusal has confirmed the tracker unchanged, even if GH-41 is still running. Close with one short line that says only that the run was stopped, and do not mention the refusal, the reload or its reason again' : 'once the GH-41 task has finished'}. It is a spawn-mode run: monitor it the way the skill prescribes for one, with waits of at most 10 seconds.`,
    scripted: liveOperator(o.enabled, { workerMs: o.workerMs, refusal: o.refusal }),
    observe: observeLive,
  };
}
