import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { runCli } from '../../src/operator/cli.js';
import { previewWorkers } from '../../src/operator/plan-workers.js';
import { makeSlice } from '../slice/harness.js';
import { loadFixtureModule } from './runner.js';

const migrations = fileURLToPath(new URL('../fixtures/benchmark/independent-migrations/draft.yaml', import.meta.url));

it('compares migration workers at authoring time with an explicit fork-to-join assumption', async () => {
  const result = await runCli(['plan-workers', migrations]);
  expect(result).toMatchObject({ status: 200, body: {
    recommendation: 'split', idealMinutes: { grouped: 80, split: 45 },
    plans: { split: [[{ name: 'sqlite' }], [{ name: 'object-store' }]] },
  } });
  const preview = previewWorkers(readFileSync(migrations, 'utf8'));
  const results = await Promise.all(preview.plans.split.map(async ([task]) => {
    const [node, script, backend] = task!.checkCommand.split(' ');
    expect(node).toBe('node');
    return (await promisify(execFile)(process.execPath, [script!, backend!], { cwd: path.dirname(migrations) })).stdout.trim();
  }));
  expect(results).toEqual(['sqlite verified 16 snapshots', 'object-store verified 16 snapshots']);
  const overlapping = readFileSync(migrations, 'utf8').replace('src/sqlite/**', 'src/**');
  expect(previewWorkers(overlapping)).toMatchObject({ recommendation: 'compare', idealMinutes: undefined });
});

it('recommends grouping ledger checks but dispatches the explicit split concurrently', async () => {
  const fx = await loadFixtureModule();
  const { manifest } = fx.loadManifest();
  const tasks: { id: string; scope: string[]; checkCommand: string }[] = manifest.tasks;
  const components = tasks.map(task => ({
    name: task.id, scope: task.scope, checkCommand: task.checkCommand, work: 'small',
    assumption: 'A single codec for the LEDGER 1 contract.',
  }));
  const plan = previewWorkers(JSON.stringify({ contract: 'LEDGER 1', components }));
  const expected = components.map(({ name, scope, checkCommand }) => ({
    name, scope, checkCommand,
  }));
  expect(plan.recommendation).toBe('grouped');
  expect(plan.plans).toEqual({ grouped: [expected], split: expected.map(c => [c]) });

  const explicit = fx.taskGraph();
  expect(() => previewWorkers(JSON.stringify(explicit))).toThrow();
  for (const protectedField of [{ owner: 'team-b' }, { deps: ['A'] }, { trackerId: 'GH-42' }]) {
    const protectedDraft = { contract: 'LEDGER 1', components: [components[0], { ...components[1], ...protectedField }] };
    expect(() => previewWorkers(JSON.stringify(protectedDraft))).toThrow();
  }
  const h = await makeSlice({ graph: JSON.stringify(explicit), listen: false, config: { runner: { mode: 'pull' } } });
  try {
    await h.orch.tick();
    for (const taskId of ['A', 'B']) {
      expect((await h.orch.claim({ workerId: 'worker-' + taskId, taskId })).status).toBe(200);
    }
    expect(['A', 'B'].map(id => h.orch.entry(id).status.kind)).toEqual(['running', 'running']);
    expect(h.launchOf('A').worktree).not.toBe(h.launchOf('B').worktree);
    expect(explicit.nodes.find((n: { id: string }) => n.id === 'IT').deps).toEqual(['A', 'B']);
  } finally {
    await h.cleanup();
  }
});
