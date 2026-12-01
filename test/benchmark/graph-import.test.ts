import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { text } from 'node:stream/consumers';
import { renameSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { parseGraph } from '../../src/graph/load.js';
import { importGraph } from '../../src/operator/mcp-server.js';
import { orchestratedPrompt } from './arms.js';
import { BENCHMARK_GRAPH } from './isolation.js';
import { CHECKOUT_ROOT, loadFixtureModule } from './runner.js';

const scratch: string[] = [];
afterEach(() => { for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true }); });

it('submits the unchanged ledger graph once without rendering it into the coordinator context', async () => {
  const repo = realpathSync(mkdtempSync(path.join(tmpdir(), 'graph-input-')));
  scratch.push(repo);
  const fixture = await loadFixtureModule();
  const graph = fixture.taskGraph();
  const supplied = JSON.stringify(graph, null, 2) + '\n';
  mkdirSync(path.join(repo, path.dirname(BENCHMARK_GRAPH)), { recursive: true });
  writeFileSync(path.join(repo, BENCHMARK_GRAPH), supplied);

  // Scripted coordinator reads the ordinary skill once. Its prompt already contains the requirements.
  const skill = readFileSync(path.join(CHECKOUT_ROOT, 'hosts/codex/skills/run/SKILL.md'), 'utf8');
  expect(skill.length).toBeLessThan(5000);
  expect(skill).toContain('repository-relative `path`');
  const prompt = orchestratedPrompt({ workspace: repo, requirements: fixture.requirementsText(), model: 'm', effort: 'medium' }, BENCHMARK_GRAPH);
  expect(prompt).toContain('call import_graph once with repository-relative path ' + BENCHMARK_GRAPH);
  expect(prompt).toContain(fixture.requirementsText());
  const put = vi.fn(async (_method: string, _route: string, body?: Record<string, unknown>) => {
    const content = body!['content'] as string;
    expect(content).toBe(supplied);
    expect(JSON.parse(content).nodes).toEqual(graph.nodes);
    return { status: 200, body: { accepted: true, rev: parseGraph(content).rev } };
  });
  const reply = await importGraph({ path: BENCHMARK_GRAPH }, { repo: async () => repo, call: put });
  expect(put.mock.calls).toHaveLength(1);
  expect(put.mock.calls[0]!.slice(0, 2)).toEqual(['PUT', '/v1/graph']);
  expect(reply.body).toEqual({ accepted: true, rev: parseGraph(supplied).rev });
  console.log(JSON.stringify({ control: 'scripted spawn input', skillReads: 1, skillChars: skill.length,
    coordinatorGraphReads: 0, coordinatorGraphChars: 0, graphSubmissions: put.mock.calls.length, suppliedChars: supplied.length }));
});

it('refuses outside files, non-files and ambiguous sources before submission', async () => {
  const base = realpathSync(mkdtempSync(path.join(tmpdir(), 'graph-input-')));
  scratch.push(base);
  const repo = path.join(base, 'repo');
  mkdirSync(repo);
  const outside = path.join(base, 'held.json');
  writeFileSync(outside, 'private fixture');
  symlinkSync(outside, path.join(repo, 'escaped.json'));
  symlinkSync(base, path.join(repo, 'escaped-directory'));
  const client = { repo: async () => repo, call: vi.fn() };
  for (const request of [{ path: outside }, { path: '../held.json' }, { path: 'escaped.json' }, { path: 'escaped-directory/held.json' }, { path: '.' },
    { path: 'missing' }, { path: 'graph.yaml', content: 'nodes: []' }, { path: 'graph.yaml', nodes: [] }]) {
    const result = await importGraph(request, client);
    expect(result.status).toBe(400);
    expect(JSON.stringify(result.body)).not.toContain('private fixture');
  }
  writeFileSync(path.join(repo, 'oversized'), Buffer.alloc(1024 * 1024 + 1));
  expect((await importGraph({ path: 'oversized' }, client)).status).toBe(413);
  expect(client.call).not.toHaveBeenCalled();
});

it('pins the parent directory across replacement before the file opens', async () => {
  const repo = realpathSync(mkdtempSync(path.join(tmpdir(), 'graph-root-')));
  const outside = realpathSync(mkdtempSync(path.join(tmpdir(), 'other-root-')));
  scratch.push(repo, outside);
  const supplied = path.join(repo, 'inputs');
  mkdirSync(supplied);
  writeFileSync(path.join(supplied, 'graph'), 'supplied graph');
  writeFileSync(path.join(outside, 'graph'), 'other graph');
  // Hold the production reader after chdir and before its entry point opens the file.
  const barrier = "process.stderr.write('ready'); for await (const _ of process.stdin) {}";
  const reader = spawn(process.execPath, ['--experimental-strip-types', '--import', 'data:text/javascript,' + encodeURIComponent(barrier),
    path.join(CHECKOUT_ROOT, 'src/operator/read-graph.ts'), repo, 'graph', '1000'], { cwd: supplied, env: {} });
  const done = once(reader, 'close');
  const output = text(reader.stdout);
  try {
    await once(reader.stderr, 'data');
    renameSync(supplied, path.join(repo, 'original'));
    symlinkSync(outside, supplied);
  } finally {
    reader.stdin.end();
  }
  expect(await done).toEqual([0, null]);
  expect(await output).toBe('supplied graph');
});

it('routes an outstanding tracker assignment to the detailed ownership protocol', () => {
  const dir = path.join(CHECKOUT_ROOT, 'hosts/codex/skills/run');
  const entry = readFileSync(path.join(dir, 'SKILL.md'), 'utf8');
  const reference = /When `outboxReady` is true,[\s\S]*?\[tracker synchronization\]\(([^)]+)\)/.exec(entry)?.[1];
  expect(reference).toBe('references/tracker.md');
  const tracker = readFileSync(path.join(dir, reference!), 'utf8');
  expect(tracker).toContain('Never replace the assignee list');
  expect(tracker).toContain('owned by another account');
  expect(entry).not.toContain('--add-assignee');
});
