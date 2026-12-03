import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { nativeDispatchPrompt } from './native-dispatch-prompt.js';
import { CHECKOUT_ROOT, loadFixtureModule } from './runner.js';

const evidence = path.join(CHECKOUT_ROOT, 'test/evaluation/plugin/report/evidence');
const batch = '## Direct batch invocation\n\nBATCH_SENTINEL\n\n';
const child = '## Fresh child prompt\n\nCHILD_SENTINEL\n\n';

it('sends only routing and both installed sections on native parent stdin and retains the coding inputs', async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'native-dispatch-'));
  try {
    const put = (file: string, contents: string) => {
      mkdirSync(path.dirname(path.join(tmp, file)), { recursive: true });
      writeFileSync(path.join(tmp, file), contents);
    };
    for (const file of ['test/benchmark/arms.ts', 'test/benchmark/worker-parts.ts',
      'test/benchmark/native-dispatch-prompt.ts', 'test/plugin-eval/install.ts', 'package.json']) {
      mkdirSync(path.dirname(path.join(tmp, file)), { recursive: true });
      copyFileSync(path.join(CHECKOUT_ROOT, file), path.join(tmp, file));
    }
    execFileSync('git', ['init', '-q'], { cwd: tmp });
    for (const patch of ['m26-native-session-driver.patch', 'm28-native-dispatch.patch']) {
      execFileSync('git', ['apply', path.join(evidence, patch)], { cwd: tmp });
    }
    const skill = 'installed/skills/work/SKILL.md';
    put(skill, '## Other\nIGNORE_SENTINEL\n' + batch + child + '## More\nIGNORE_SENTINEL\n');
    // Replace installation and Docker transport only. Both reconstructed arm drivers write
    // their normal prompts to the stand-in executable through codexSession's real stdin.
    symlinkSync(path.join(CHECKOUT_ROOT, 'node_modules'), path.join(tmp, 'node_modules'), 'dir');
    symlinkSync(path.join(CHECKOUT_ROOT, 'src'), path.join(tmp, 'src'), 'dir');
    put('test/plugin-eval/install.ts', `
      export const withApprovals = () => '';
      export const installForCodex = async (selection, scratch) =>
        ({codexHome: scratch, identity: {root: selection.path}});
    `);
    put('test/benchmark/isolation.ts', `
      export const BENCHMARK_IMAGE = 'probe', BENCHMARK_GRAPH = 'graph.json';
      export const armContainer = () => ({args: ['capture'], remove() {}, collect() {}});
      export const isolatedWorkerParts = () => ({parts: [], launches: [], events: {}, questions: 0});
    `);
    put('docker', '#!/bin/sh\ncat > "$PROMPT_CAPTURE"\n');
    execFileSync('chmod', ['+x', path.join(tmp, 'docker')]);
    put('probe.mjs', `
      import fs from 'node:fs';
      import { codexOrchestratedArm, codexSingleArm } from './test/benchmark/arms.ts';
      const ctx = JSON.parse(fs.readFileSync('context.json', 'utf8'));
      Object.assign(ctx, {signal: new AbortController().signal, agentStarted() {}, reportUsage() {}});
      const driver = ctx.arm === 'single' ? codexSingleArm() : codexOrchestratedArm({kind:'checkout',path:'installed'});
      await driver.run(ctx);
    `);
    const fixture = await loadFixtureModule();
    for (const variant of ['single', 'oneWorker', 'twoWorkers']) {
      const workspace = path.join(tmp, variant, 'repo');
      const arm = variant === 'single' ? 'single' : 'orchestrated';
      const inputs = fixture.materialize({ dest: workspace, arm, grouped: variant === 'oneWorker' });
      const requirements = inputs.requirements + '\nREQUIREMENTS_SENTINEL';
      const scratch = path.join(tmp, variant, 'scratch');
      mkdirSync(scratch);
      put('context.json', JSON.stringify({ ...inputs, requirements, arm, workspace, scratch,
        logDir: scratch, deadlineAt: Date.now() + 30_000, model: 'probe', effort: 'low' }));
      const capture = path.join(scratch, 'stdin');
      execFileSync(process.execPath, ['--import', 'tsx', 'probe.mjs'], { cwd: tmp, timeout: 30_000,
        env: { ...process.env, CODEX_HOME: path.join(tmp, 'empty'), PATH: tmp + path.delimiter + process.env.PATH, PROMPT_CAPTURE: capture } });
      const prompt = readFileSync(capture, 'utf8');
      if (arm === 'single') {
        expect(prompt).toContain(requirements);
        continue;
      }
      expect(prompt).toContain(batch);
      expect(prompt).toContain(child);
      expect(prompt).toContain(JSON.stringify({ repo: workspace, capacity: variant === 'oneWorker' ? 1 : 2, waitMs: 30_000 }));
      for (const sentinel of ['IGNORE_SENTINEL', 'REQUIREMENTS_SENTINEL', 'LEDGER 1', 'exportLedger', 'importLedger']) {
        expect(prompt).not.toContain(sentinel);
      }
      const graph = JSON.parse(readFileSync(path.join(scratch, 'graph.json'), 'utf8'));
      expect(graph).toEqual(inputs.graph);
      for (const operation of ['exportLedger', 'importLedger']) expect(JSON.stringify(graph)).toContain(operation);
      expect(readFileSync(path.join(workspace, 'REQUIREMENTS.md'), 'utf8')).toBe(inputs.requirements);
    }
    put(skill, child);
    expect(() => nativeDispatchPrompt(path.join(tmp, 'installed'), '/repo', 1)).toThrow('Direct batch invocation');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}, 60_000);
