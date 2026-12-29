/**
 * provider-profile-equivalence task 6.2: the legacy exact remote workflow on the configured Postgres store, without
 * live model credentials.
 *
 * No earlier equivalence test runs on the Postgres store, so this one does. A remote pull daemon is journaled to
 * Postgres (a PgSink) with the default configuration, so profile equivalence is off. The process has every provider
 * credential variable removed. The real remote worker loop (src/worker/loop.ts, scripted agent) then runs twice:
 *
 * - A Codex-profile loop never takes the Claude Code task and stops on its own verdict, without sending a claim.
 * - A Claude Code-profile loop claims the task exactly, with the legacy body only, and works it. The launch keeps the
 *   imported runner, model and effort, has no binding, and records no negotiation event. Postgres holds the same
 *   launch as the daemon's image.
 *
 * Skipped without Postgres (see test/state/pg-db.ts); `ORCH_TEST_PG=required` turns the skip into a failed run.
 * A structural check also keeps docs/profile-equivalence-validation.md honest: every test file it names exists.
 */
import { existsSync, mkdtempSync, readFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { defaultConfig } from '../../../src/config.js';
import { parseExecutionProfile } from '../../../src/runner/equivalence.js';
import { DEFAULT_PROFILE_EQUIVALENCE } from '../../../src/runner/equivalence-config.js';
import { dumpTables, JournaledStore } from '../../../src/state/journal.js';
import { PgSink } from '../../../src/state/pg/index.js';
import { runWorkerLoop, type WorkerSettings } from '../../../src/worker/loop.js';
import { gitIn, makeRepo, makeSlice, type SliceHarness } from '../../slice/harness.js';
import { dropRun, freshRunId, pgAvailable, stopTestPostgres, testDatabase } from '../../state/pg-db.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const ALL = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
const CODEX = parseExecutionProfile({ protocol: 1, runner: 'codex', inventory: ['gpt-6.2-astra', 'gpt-6.2-sol'].map((model) => ({ runner: 'codex', author: 'openai', model, effortControl: { kind: 'levels', levels: ALL } })) });
const CLAUDE = parseExecutionProfile({ protocol: 1, runner: 'claude-code', inventory: [{ runner: 'claude-code', author: 'anthropic', model: 'claude-opus-5-5', effortControl: { kind: 'levels', levels: ALL.slice(0, 5) } }] });
if (!CODEX.ok || !CLAUDE.ok) throw new Error('fixture profiles are invalid');

/** Provider credentials a live model call would need. None may be present while the legacy workflow runs. */
const CREDENTIALS = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'OPENAI_API_KEY', 'CODEX_API_KEY', 'OPENROUTER_API_KEY', 'OPENCODE_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'AWS_BEARER_TOKEN_BEDROCK'];

const harnesses: SliceHarness[] = [];
const sinks: PgSink[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const h of harnesses.splice(0)) await h.cleanup();
  for (const s of sinks.splice(0)) {
    await s.close().catch(() => undefined);
    await dropRun(s.runId);
  }
});
afterAll(async () => {
  if (pgAvailable) await stopTestPostgres();
});

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function remotePgRun() {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'orch-ppe-6-2-')));
  const repo = makeRepo(dir);
  const bare = path.join(dir, 'origin.git');
  gitIn(dir, 'clone', '-q', '--bare', repo, bare);
  const sink = await PgSink.open({ connection: await testDatabase(), runId: freshRunId('ppe62') });
  sinks.push(sink);
  const h = await makeSlice({
    graph: 'nodes:\n  - { id: T1, deps: [], description: d, acceptanceCriteria: [a], model: claude-opus-5-5, effort: high }\n',
    dir,
    repo,
    journal: { sink },
    // No profileEquivalence key: the policy is whatever the default is.
    config: {
      leaseTtlMs: 60_000,
      apiBaseUrl: 'http://orchestrator.example:8080',
      runner: { mode: 'pull', access: 'remote', claimWindowMs: 60_000, confirmProfile: false } as never,
      git: { pushIntegration: true, originUrl: bare, fetchIntervalMs: 0 },
      health: { stuckAfterMs: 0, stuckFailAfterMs: 0, reportGraceMs: 0 },
    },
  });
  harnesses.push(h);
  await h.orch.tick();
  return { h, dir, sink };
}

interface Call {
  route: string;
  status: number;
  body: Record<string, unknown>;
}

function startLoop(h: SliceHarness, dir: string, over: Partial<WorkerSettings>) {
  const base = h.orch.apiBaseUrl;
  const calls: Call[] = [];
  const out: string[] = [];
  let err = '';
  const realFetch = globalThis.fetch;
  const fetchFn = (async (url: string | URL | Request, init?: RequestInit) => {
    const res = await realFetch(url, init);
    calls.push({ route: String(url).replace(base, ''), status: res.status, body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {} });
    return res;
  }) as typeof fetch;
  const abort = new AbortController();
  let finished = false;
  const settings: WorkerSettings = { api: base, workerId: 'w-1', cache: path.join(dir, 'cache'), agent: 'scripted', idleExitMs: 0, retryWindowMs: 5000, backoffMs: 50, backoffMaxMs: 400, maxLaunches: 1, ...over };
  const done = runWorkerLoop(settings, { fetch: fetchFn, out: (l) => out.push(l), err: (t) => void (err += t), termination: abort.signal }).finally(() => (finished = true));
  void (async () => {
    while (!finished) {
      await h.orch.tick().catch(() => undefined);
      await delay(100);
    }
  })();
  return { out, err: () => err, calls, done, abort };
}

describe('task 6.2: defaults', () => {
  it('the default configuration has profile equivalence off', () => {
    expect(DEFAULT_PROFILE_EQUIVALENCE.mode).toBe('off');
    expect(defaultConfig({}).runner.profileEquivalence.mode).toBe('off');
  });
});

describe.skipIf(!pgAvailable)('task 6.2: legacy exact remote pull on the Postgres store, no credentials', () => {
  it('a Codex profile takes nothing; a Claude Code profile claims exactly and works it; Postgres holds the same unbound launch', async () => {
    for (const k of CREDENTIALS) vi.stubEnv(k, undefined);
    for (const k of CREDENTIALS) expect(process.env[k], k).toBeUndefined();

    const { h, dir, sink } = await remotePgRun();
    expect(h.store).toBeInstanceOf(JournaledStore);

    const codex = startLoop(h, dir, { workerId: 'codex-1', runnerKinds: ['codex'], executionProfile: CODEX.value, idleExitMs: 600 });
    expect(await codex.done, codex.err()).toBe(0);
    expect(codex.calls.filter((c) => c.route === '/v1/claims')).toHaveLength(0);
    expect(codex.err()).toMatch(/incompatible T1: runner-filter/);
    expect(h.store.listLaunches({ taskId: 'T1' })[0]).toMatchObject({ status: 'claimable', runner: 'claude-code' });

    const claude = startLoop(h, dir, { workerId: 'claude-1', runnerKinds: ['claude-code'], executionProfile: CLAUDE.value });
    expect(await claude.done, claude.err()).toBe(0);
    const claims = claude.calls.filter((c) => c.route === '/v1/claims');
    expect(claims.length).toBeGreaterThan(0);
    for (const c of claims) expect(c.body).toEqual({ workerId: 'claude-1', access: 'remote', runner: 'claude-code' });
    expect(claims.at(-1)!.status).toBe(200);
    expect(claude.out.some((l) => l.split(' ')[2] === 'profile-warning')).toBe(false);

    const launch = h.store.listLaunches({ taskId: 'T1' })[0]!;
    expect(launch).toMatchObject({ runner: 'claude-code', model: 'claude-opus-5-5', effort: 'high' });
    expect(launch.binding).toBeUndefined();
    // The worker worked the launch and its report was accepted.
    expect(claude.out).toContain(`worker claude-1 report accepted ${launch.launchId} T1`);
    expect(h.store.listEvents({ kind: 'agent.report' })).toHaveLength(1);
    expect(h.store.listEvents({ kind: 'launch.profileBound' })).toHaveLength(0);
    for (const e of h.store.listEvents({ kind: 'operator.claim' })) expect(e.payload).not.toHaveProperty('negotiated');

    // Postgres holds the same launch: runner, model and effort as imported, no binding.
    await h.store.durable();
    const pgRow = ((await sink.tables())['launches'] ?? []).find((r) => r['launch_id'] === launch.launchId);
    const imageRow = (dumpTables((h.store as JournaledStore).image.database())['launches'] ?? []).find((r) => r['launch_id'] === launch.launchId);
    expect(pgRow, `launch ${launch.launchId} in Postgres`).toBeDefined();
    // JSONB keeps its own key order, so the doc is compared parsed.
    const parsed = (r: Record<string, unknown> | undefined) => ({ ...r, doc: JSON.parse(String(r?.['doc'])) as unknown });
    expect(parsed(pgRow)).toEqual(parsed(imageRow));
    const doc = JSON.parse(String(pgRow!['doc'])) as Record<string, unknown>;
    expect(doc).toMatchObject({ runner: 'claude-code', model: 'claude-opus-5-5', effort: 'high' });
    expect(doc).not.toHaveProperty('binding');
  }, 120_000);
});

describe('task 6.2: the validation document', () => {
  it('names only test files that exist, and records the commands and the Postgres mode', () => {
    const doc = readFileSync(path.join(root, 'docs/profile-equivalence-validation.md'), 'utf8');
    const named = [...new Set([...doc.matchAll(/`(test\/[^`\s]+\.test\.ts)`/g)].map((m) => m[1]!))];
    expect(named.length).toBeGreaterThan(0);
    for (const f of named) expect(existsSync(path.join(root, f)), f).toBe(true);
    for (const cmd of ['npm run build', 'npm run typecheck', 'npm test', 'ORCH_TEST_PG=required']) expect(doc, cmd).toContain(cmd);
  });
});
