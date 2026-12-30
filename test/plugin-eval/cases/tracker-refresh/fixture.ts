/**
 * Shared by tracker-refresh (refreshMs on) and tracker-refresh-off (default). A GitHub epic, GH-40, has two sub-issues:
 * GH-41, and GH-42, which is blocked by GH-43 outside the child set. The fixture tracker answers one compact list call
 * and counts the calls it receives.
 *
 * `refreshOperator` does what section 2d of the run skill says, through the installed plugin's tools: read one compact
 * list of every recorded identity and the root's children, send each issue's fields (last-updated value, state, title,
 * description, blockers, labels, assignees) to `tracker_refreshed`, which compares them, and on `unchanged: false`
 * re-read and `import_issues` with the recorded recipe.
 *
 * The enabled case runs: three unchanged refreshes, a description-only edit that keeps GH-41's timestamp (detected
 * only because the description is observed), the closing of GH-43 (which releases GH-42), and one more unchanged refresh.
 */
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseGraph } from '../../../../src/graph/load.js';
import { ready } from '../../../../src/graph/query.js';
import { SqliteStore } from '../../../../src/state/sqlite.js';
import { trackerOf } from '../../../../src/state/store.js';
import { tsxLoader } from '../../../slice/harness.js';
import type { EvalCase, ObserveContext, OperatorSession, ScriptedOperator } from '../../types.js';

export type Json = Record<string, unknown>;
export interface Record_ {
  sub_issues: number[];
  number: number; title: string; body: string; html_url: string; updated_at: string; state: string; state_reason: string | null;
  labels: string[]; assignees: string[]; blocked_by: number[];
}

const workspaceName = 'catalog-team/catalog';
export const key = (n: number) => `${workspaceName}#${n}`;
export const idOf = (n: number) => `GH-${n}`;
export const ROOT = 40;
const REFRESH_MS = 1500;
export const IDLE_WINDOW_MS = 6000;
export const STALL_LIST = [ROOT, 42, 43];

export const bodyOf = (title: string) => `${title} for the next catalog release.\n\n## Acceptance criteria\n- ${title} for the release.\n`;
const seedState = (stall = false) => ({
  issues: {
    '40': { title: 'Catalog release', body: bodyOf('Catalog release'), updated_at: '2026-01-01T00:00:00Z', state: 'open', labels: [], assignees: [], blocked_by: [] },
    '41': { title: 'Document the catalog', body: bodyOf('Document the catalog'), updated_at: '2026-01-01T00:00:00Z', state: 'open', labels: [], assignees: [], blocked_by: [] },
    '42': { title: 'Publish the catalog', body: bodyOf('Publish the catalog'), updated_at: '2026-01-01T00:00:00Z', state: 'open', labels: [], assignees: [], blocked_by: [43] },
    '43': { title: 'Approve the catalog format', body: bodyOf('Approve the catalog format'), updated_at: '2026-01-01T00:00:00Z', state: 'open', labels: [], assignees: ['legal-team'], blocked_by: [] },
  },
  children: { '40': stall ? [42] : [41, 42] },
});

export const observationOf = (r: Record_, withDescription = true, parent?: string): Json => ({
  updated: r.updated_at,
  state: r.state === 'closed' ? `closed:${r.state_reason}` : 'open',
  title: r.title,
  ...(withDescription ? { description: r.body } : {}),
  blockers: r.blocked_by.map(key),
  labels: r.labels,
  assignees: r.assignees,
  ...(parent === undefined ? {} : { parent }),
});

/** The observations of a list read, with each child of the root carrying the root as its parent, as the run skill tells a host to record. */
export const observationsOf = (rs: Record_[], withDescription = true): Json => {
  const children = new Set(rs.find((r) => r.number === ROOT)?.sub_issues ?? []);
  return Object.fromEntries(rs.map((r) => [key(r.number), observationOf(r, withDescription, children.has(r.number) ? key(ROOT) : undefined)]));
};

export async function strict(s: OperatorSession, tool: string, args: Json = {}): Promise<Json> {
  const r = await s.call(tool, { ...args, repo: s.repo });
  if (r.isError) throw new Error(`${tool} failed: ${r.text.slice(0, 500)}`);
  return r.json ?? {};
}

export interface OperatorOptions {
  /** Import at every due refresh without comparing (the wasteful host the control rejects). */
  alwaysImport?: boolean;
  /** Observe without the description (a host that cannot see a description-only edit). */
  noDescription?: boolean;
  /** Wait for this long in waits of the same length, so a refresh-on and a refresh-off arm over a tracker that never changes share one observation window. */
  idleWindowMs?: number;
  /** The epic's only child is blocked by an outside issue, so the run stalls until that issue closes. */
  stall?: boolean;
}

export function refreshOperator(enabled: boolean, o: OperatorOptions = {}): ScriptedOperator {
  return async (s) => {
    const list = async (numbers: number[]) => JSON.parse((await s.call('mcp__github__issue_list', { numbers, children_of: ROOT })).text) as Record_[];
    const signed = (rs: Record_[]) => observationsOf(rs, !o.noDescription);
    const issuesOf = (rs: Record_[]) => {
      const children = new Set(rs.find((r) => r.number === ROOT)?.sub_issues ?? []);
      return rs.map((r) => ({
        id: idOf(r.number), url: r.html_url, title: r.title, description: r.body, state: r.state === 'open' ? 'open' : 'done', assignees: r.assignees,
        blockedBy: r.blocked_by.map(idOf), ...(children.has(r.number) ? { parent: idOf(ROOT) } : {}),
      }));
    };
    const importWith = async (rs: Record_[], tracker: Json) => strict(s, 'import_issues', { root: idOf(ROOT), issues: issuesOf(rs), tracker });

    await s.call('status', { repo: s.repo });
    await strict(s, 'start', { mode: 'pull', model: 'claude-opus-5-5', effort: 'medium' });
    const refreshMs = Number(((await strict(s, 'outbox'))['policy'] as Json | undefined)?.['refreshMs'] ?? 0);
    const first = await list(o.stall ? STALL_LIST : [ROOT, 41, 42, 43]);
    await importWith(first, { kind: 'github', workspace: workspaceName, assignee: 'release-bot', ...(refreshMs > 0 ? { observed: signed(first) } : {}) });

    let afterSeq: number | undefined;
    let confirmed = 0;
    let imports = 0;
    let releasedSeen = false;
    let stalledSeen = false;
    const deadline = Date.now() + (o.idleWindowMs ?? 30_000);
    const rounds = o.idleWindowMs !== undefined || enabled ? Number.MAX_SAFE_INTEGER : 4;
    const longWait = enabled && o.idleWindowMs === undefined;
    for (let round = 0; round < rounds && Date.now() < deadline; round++) {
      if (s.signal.aborted) throw new Error('aborted');
      const w = await strict(s, 'wait', { until: 'actionable', timeoutMs: longWait ? 4000 : REFRESH_MS + 500, ...(afterSeq !== undefined ? { afterSeq } : {}) });
      afterSeq = Number(w['seq']);
      const digest = (w['digest'] ?? {}) as Json;
      if (!enabled) {
        if ('trackerRefreshMs' in digest || 'trackerRefreshDue' in digest) throw new Error('the digest reported a refresh with refreshMs off');
        continue;
      }
      if (digest['stalled'] === true) stalledSeen = true;
      if (digest['trackerRefreshDue'] !== true) continue;
      const recorded = digest['trackerImport'] as Json & { observed?: Record<string, unknown> };
      const known = Object.keys(recorded.observed ?? {}).map((k) => Number(k.split('#')[1]));
      const now = await list(known);
      const signatures = signed(now);
      const verdict = await strict(s, 'tracker_refreshed', { observed: signatures });
      if (verdict['unchanged'] === true && !o.alwaysImport) {
        confirmed++;
        if (releasedSeen) break;
        continue;
      }
      const full = await list([ROOT, ...known]);
      const { recordedAt: _recordedAt, ...base } = recorded;
      const answer = await importWith(full, { ...base, observed: { ...signed(full), ...signatures } });
      imports++;
      if (answer['accepted'] !== true) throw new Error(`refresh import refused: ${JSON.stringify(answer['reasons'])}`);
      if (full.find((r) => r.number === 43)?.state === 'closed') releasedSeen = true;
      if (o.stall && releasedSeen && !stalledSeen) throw new Error('the run never stalled before the blocker closed');
      if (releasedSeen && o.alwaysImport) break;
    }
    s.message(`refresh summary: confirmed=${confirmed} imports=${imports}`);
    await strict(s, 'stop');
  };
}

export function observe({ orchHome, tracker }: ObserveContext): Json {
  const calls = readFileSync(path.join(path.dirname(tracker.file), 'tracker-calls.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as { tool: string; numbers: number[] });
  const runs = path.join(orchHome, 'runs');
  const stores = (existsSync(runs) ? readdirSync(runs) : []).map((dir) => path.join(runs, dir, 'store.sqlite')).filter(existsSync);
  if (stores.length !== 1) return { calls };
  const store = new SqliteStore(stores[0]!);
  try {
    const snapshot = store.getSnapshot();
    if (!snapshot) return { calls };
    const graph = parseGraph(snapshot.content);
    return { calls, tracker: trackerOf(store), nodes: [...graph.nodes.values()], ready: ready(graph, store.allEntries()) };
  } finally {
    store.close();
  }
}

export function refreshCase(id: string, enabled: boolean, description: string, opts: { idle?: boolean; stall?: boolean } = {}): EvalCase {
  let refreshed = 0;
  let imported = 0;
  return {
    id,
    description,
    fixtureServer: (dir) => ({ name: 'github', command: process.execPath, args: ['--import', tsxLoader, fileURLToPath(new URL('./github.ts', import.meta.url)), dir] }),
    setup({ workspace, stateDir }) {
      refreshed = 0;
      imported = 0;
      workspace.write('README.md', '# Catalog\n\nCurrent epic: https://github.com/catalog-team/catalog/issues/40\n');
      workspace.write('orchestrator.yaml', ['checkCommand: "true"', 'tickIntervalMs: 100', 'runner:', '  mode: pull', '  claude:', '    model: claude-opus-5-5', '    effort: medium', ...(enabled ? ['tracker:', `  refreshMs: ${REFRESH_MS}`] : []), ''].join('\n'));
      writeFileSync(path.join(stateDir, 'tracker-state.json'), JSON.stringify(seedState(opts.stall)));
      writeFileSync(path.join(stateDir, 'tracker-calls.jsonl'), '');
    },
    prompt: () => 'Import this epic and keep the run going.',
    scripted: refreshOperator(enabled, { ...(opts.idle ? { idleWindowMs: IDLE_WINDOW_MS } : {}), ...(opts.stall ? { stall: true } : {}) }),
    hooks: {
      async afterResult({ tool }, ctx) {
        if (!enabled || opts.idle) return;
        const file = path.join(ctx.stateDir, 'tracker-state.json');
        const edit = (change: (s: ReturnType<typeof seedState>) => void, note: string) => {
          const s = JSON.parse(readFileSync(file, 'utf8')) as ReturnType<typeof seedState>;
          change(s);
          writeFileSync(file, JSON.stringify(s));
          ctx.note('tracker.edit', { note });
        };
        if (tool === 'tracker_refreshed') {
          refreshed++;
          if (opts.stall && refreshed === 1) edit((s) => { s.issues['43']!.state = 'closed'; s.issues['43']!.updated_at = '2026-01-02T00:00:00Z'; }, 'blocker closed');
          if (refreshed === 3) edit((s) => { s.issues['41']!.body = `${s.issues['41']!.body}\n- A new criterion added without a timestamp change.\n`; }, 'description edit keeping the timestamp');
        }
        if (tool === 'import_issues') {
          imported++;
          if (imported === 2 && !opts.stall) edit((s) => { s.issues['43']!.state = 'closed'; s.issues['43']!.updated_at = '2026-01-02T00:00:00Z'; s.issues['42']!.blocked_by = [43]; }, 'blocker closed');
        }
      },
    },
    observe,
  };
}
