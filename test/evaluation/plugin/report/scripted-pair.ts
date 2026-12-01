// An offline example with the real paired runner, independent workspaces and held acceptance.
import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { loadFixtureModule, runComparison, type ArmDriver } from '../../../benchmark/runner.js';

const out = process.argv[2];
if (!out) throw new Error('give a fresh output directory');
mkdirSync(path.resolve(out));
function referenceDriver(arm: ArmDriver['arm']): ArmDriver {
  return { arm, async run(ctx) {
    ctx.agentStarted();
    const fixture = await loadFixtureModule();
    fixture.applyVariant('ledger-roundtrip', 'reference', ctx.workspace);
    execFileSync('git', ['add', 'src'], { cwd: ctx.workspace });
    execFileSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=fixture@invalid', 'commit', '-qm', 'Implement reference roundtrip'], { cwd: ctx.workspace });
    const part = (role: 'agent' | 'coordinator' | 'worker', id: string, input: number, output: number) =>
      ({ role, id, known: true as const, tokens: { input, output } });
    const parts = arm === 'single' ? [part('agent', 'single', 1000, 200)] :
      [part('coordinator', 'coordinator', 2000, 300), part('worker', 'A', 1500, 400), part('worker', 'B', 1600, 500)];
    return { parts, interventions: { count: 0, items: [] }, observed: [], evidence: { scripted: true, syntheticUsage: true } };
  } };
}
const result = await runComparison({ model: 'scripted', effort: 'none', budget: { tokens: 10000 },
  deadlineMs: 60000, repeats: 1, outDir: out,
  drivers: { single: referenceDriver('single'), orchestrated: referenceDriver('orchestrated') },
});
console.log(JSON.stringify(result.summary, null, 2));
if (result.summary.validPairs !== 1 || result.summary.comparison?.passed.single !== 1 ||
    result.summary.comparison?.passed.orchestrated !== 1) process.exitCode = 1;
