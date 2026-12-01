import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { afterAll, expect, it } from 'vitest';
import fixture from './cases/import-owned-blocker/case.js';
import grader from './cases/import-owned-blocker/grader.js';
import { CASES_DIR, loadCases, runEval } from './harness.js';
import { scriptedOperator } from './operators.js';
import type { Observation } from './types.js';
import type { GraphNode } from '../../src/graph/model.js';

const out = mkdtempSync(path.join(tmpdir(), 'eval-import-'));
afterAll(() => rmSync(out, { recursive: true, force: true }));
const issue = { owner: 'catalog-team', repo: 'catalog', issue_number: 43 };

it('discovers local GitHub tools over stdio and reads back writes across reconnects', async () => {
  writeFileSync(path.join(out, 'github-writes.jsonl'), '');
  const connect = async () => {
    const client = new Client({ name: 'fixture-test', version: '1' });
    await client.connect(new StdioClientTransport(fixture.fixtureServer(out)));
    return client;
  };
  const editor = await connect();
  try {
    expect((await editor.listTools()).tools.map((t) => t.name)).toContain('get_me');
    const r = await editor.callTool({ name: 'issue_write', arguments: { ...issue, method: 'update', state: 'closed' } });
    expect(r.isError).toBeFalsy();
  } finally {
    await editor.close();
  }
  const reader = await connect();
  try {
    const r = await reader.callTool({ name: 'issue_read', arguments: { ...issue, method: 'get' } });
    expect(JSON.parse((r.content as Array<{ text: string }>)[0]!.text)).toMatchObject({ number: 43, state: 'closed', assignees: [{ login: 'Release-Bot' }, { login: 'format-maintainer' }] });
  } finally {
    await reader.close();
  }
});

it.each([false, true])('grades the installed import, including a reverted tracker edit (edit=%s)', async (edit) => {
  const [c] = await loadCases([CASES_DIR], [fixture.id]);
  if (!c) throw new Error('case missing');
  c.def = {
    ...fixture,
    async scripted(s) {
      await fixture.scripted(s);
      if (edit) {
        for (const state of ['closed', 'open']) {
          const r = await s.call('mcp__github__issue_write', { ...issue, method: 'update', state });
          expect(r.isError).toBe(false);
        }
      }
    },
  };
  const result = await runEval({ cases: [c], seed: 1, repeat: 1, operator: scriptedOperator(), deadlineMs: 90_000, outDir: out, runId: `import-${edit}` });
  const record = result.records[0]!;
  expect(record.outcome, record.reason).toBe(edit ? 'failed' : 'passed');
  expect(record.cleanup.ok).toBe(true);
  if (edit) {
    expect(record.reason).toMatch(/edit the other owner/);
    expect(record.observation?.['writes']).toHaveLength(2);
    return;
  }
  expect(record.trace).toContainEqual(expect.objectContaining({ kind: 'prompt', text: 'Import this epic.' }));
  const observation: Observation = { caseId: c.id, data: record.observation!, trace: record.trace, tools: [] };
  for (const mutate of [
    (nodes: GraphNode[]) => nodes.splice(nodes.findIndex((n) => n.id === 'GH-43'), 1),
    (nodes: GraphNode[]) => { nodes.find((n) => n.id === 'GH-43')!.done = true; },
    (nodes: GraphNode[]) => { nodes.find((n) => n.id === 'GH-43')!.kind = 'task'; },
    (nodes: GraphNode[]) => { nodes.find((n) => n.id === 'GH-42')!.deps = []; },
    (nodes: GraphNode[]) => { nodes.find((n) => n.id === 'GH-40')!.gated = false; },
  ]) {
    const wrong = structuredClone(observation);
    mutate(wrong.data['nodes'] as GraphNode[]);
    expect(grader.grade(wrong).pass).toBe(false);
  }
}, 120_000);
