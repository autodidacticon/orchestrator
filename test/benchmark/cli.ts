/**
 * GH-252: compare orchestrated delivery with a single agent under a shared budget (docs/benchmark-compare.md).
 *
 *   npm run bench:compare -- run --live --arms single,orchestrated --model <id> --effort <level> \
 *       --budget-tokens <n> [--budget-usd <x>] --deadline-ms <ms> [--repeats 1] [--price-in <usd/Mtok> \
 *       --price-out <usd/Mtok> [--price-cached <usd/Mtok>]] [--plugin <checkout> | --package <npm spec>] \
 *       [--out <dir>] [--keep]
 *   npm run bench:compare -- summarize <pairs.jsonl>
 *
 * `run` without `--live` refuses: the real arms spend model tokens and need a logged-in `codex`. Every pair is
 * appended to <out>/pairs.jsonl whatever happened (errors and timeouts are outcomes), and <out>/summary.json holds
 * the summary, which excludes invalid pairs from any comparison.
 */
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { CHECKOUT_ROOT } from '../plugin-eval/harness.js';
import type { PluginSelection } from '../plugin-eval/install.js';
import { codexOrchestratedArm, codexSingleArm, type Price } from './arms.js';
import { type Arm, summarize } from './compare.js';
import { runGranularity } from './granularity.js';
import { readPairs, runComparison, type ArmDriver } from './runner.js';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    image: { type: 'string' },
    live: { type: 'boolean', default: false },
    arms: { type: 'string', default: 'single,orchestrated' },
    'worker-granularity': { type: 'boolean', default: false },
    model: { type: 'string' },
    effort: { type: 'string' },
    'budget-tokens': { type: 'string' },
    'budget-usd': { type: 'string' },
    'deadline-ms': { type: 'string' },
    repeats: { type: 'string', default: '1' },
    'price-in': { type: 'string' },
    'price-out': { type: 'string' },
    'price-cached': { type: 'string' },
    plugin: { type: 'string' },
    package: { type: 'string' },
    out: { type: 'string' },
    keep: { type: 'boolean', default: false },
  },
});

function num(name: string, v: string | undefined, required = true): number | undefined {
  if (v === undefined) {
    if (required) throw new Error(`--${name} is required`);
    return undefined;
  }
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`--${name} must be a positive number, not ${v}`);
  return n;
}

async function main(): Promise<number> {
  const command = positionals[0] ?? 'help';
  if (command === 'summarize') {
    const file = positionals[1];
    if (!file) throw new Error('summarize needs <pairs.jsonl>');
    const pairs = readPairs(path.resolve(file));
    process.stdout.write(`${JSON.stringify(summarize(pairs[0]?.runId ?? 'unknown', pairs), null, 2)}\n`);
    return 0;
  }
  if (command !== 'run') {
    process.stderr.write('usage: bench:compare -- run --live --model <id> --effort <level> --budget-tokens <n> --deadline-ms <ms> [--repeats n] [--arms single,orchestrated] ... | summarize <pairs.jsonl>\n');
    return 2;
  }
  if (!values.live) {
    process.stderr.write('run starts the real arms, which spend model tokens and need a logged-in codex: pass --live to opt in\n');
    return 2;
  }
  if (!values.model || !values.effort) throw new Error('--model and --effort are required');
  const arms = values.arms.split(',').map((a) => a.trim()).filter(Boolean) as Arm[];
  if (!arms.length || arms.some((a) => a !== 'single' && a !== 'orchestrated')) throw new Error(`--arms must list single and/or orchestrated, not ${values.arms}`);
  if (values.plugin && values.package) throw new Error('give --plugin or --package, not both');
  const sel: PluginSelection = values.package ? { kind: 'package', spec: values.package } : { kind: 'checkout', path: path.resolve(values.plugin ?? CHECKOUT_ROOT) };
  const priceIn = num('price-in', values['price-in'], false);
  const priceOut = num('price-out', values['price-out'], false);
  if ((priceIn === undefined) !== (priceOut === undefined)) throw new Error('give both --price-in and --price-out, or neither');
  const price: Price | undefined = priceIn !== undefined ? { input: priceIn, output: priceOut!, ...(values['price-cached'] ? { cachedInput: num('price-cached', values['price-cached'])! } : {}) } : undefined;
  const drivers: Partial<Record<Arm, ArmDriver>> = {};
  if (arms.includes('single')) drivers.single = codexSingleArm({ image: values.image, price });
  if (arms.includes('orchestrated')) drivers.orchestrated = codexOrchestratedArm(sel, { image: values.image, price });
  const runId = `${new Date().toISOString().replace(/[:.]/g, '-')}-${process.pid}`;
  const outDir = path.resolve(values.out ?? path.join(tmpdir(), 'orch-bench-compare-records', runId));
  const usd = num('budget-usd', values['budget-usd'], false);
  const run = values['worker-granularity'] ? runGranularity : runComparison;
  const res = await run({
    runId,
    model: values.model,
    effort: values.effort,
    budget: { tokens: num('budget-tokens', values['budget-tokens'])!, ...(usd !== undefined ? { costUsd: usd } : {}) },
    deadlineMs: num('deadline-ms', values['deadline-ms'])!,
    repeats: num('repeats', values.repeats)!,
    drivers,
    outDir,
    keep: values.keep,
    log: (l) => process.stderr.write(`${l}\n`),
  });
  process.stdout.write(`${JSON.stringify(res.summary, null, 2)}\nrecords: ${res.file}\n`);
  return 0;
}

main().then(
  (code) => (process.exitCode = code),
  (err: unknown) => {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 2;
  },
);
