/**
 * The installed-plugin eval harness command (test/plugin-eval/README.md).
 *
 *   npm run eval:plugin -- selftest [--out <dir>]
 *       Offline. Runs the fixture lifecycle with the scripted operator for a passing case, a deliberately failing
 *       grader, an operator error and a hung operator (deadline), and checks each outcome and its cleanup.
 *       Needs no credentials and makes no model calls.
 *   npm run eval:plugin -- list
 *   npm run eval:plugin -- run --case <id[,id]> [--repeat 1] [--seed 1] [--operator scripted|codex]
 *       [--plugin <checkout dir> | --package <npm spec>] [--model <id>] [--effort <level>] [--deadline-ms <ms>]
 *       [--out <dir>]
 *       `--operator codex` is the opt-in live path: it installs the selected plugin into a fresh CODEX_HOME and gives
 *       a `codex exec` session the case's prompt; it spends model tokens and needs a logged-in codex.
 *
 * Records go to <out>/attempts.jsonl (default: <tmpdir>/orch-plugin-eval-records/<runId>), one line per attempt.
 */
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { CASES_DIR, CHECKOUT_ROOT, loadCases, runEval, SELFTEST_CASES_DIR, type AttemptRecord } from './harness.js';
import type { PluginSelection } from './install.js';
import { codexOperator, scriptedOperator } from './operators.js';
import type { Outcome } from './types.js';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    case: { type: 'string' },
    repeat: { type: 'string', default: '1' },
    seed: { type: 'string', default: '1' },
    operator: { type: 'string', default: 'scripted' },
    plugin: { type: 'string' },
    package: { type: 'string' },
    model: { type: 'string' },
    effort: { type: 'string' },
    'deadline-ms': { type: 'string' },
    out: { type: 'string' },
    'cases-dir': { type: 'string', multiple: true },
  },
});

const command = positionals[0] ?? 'help';
const runId = `${new Date().toISOString().replace(/[:.]/g, '-')}-${process.pid}`;
const outDir = path.resolve(values.out ?? path.join(tmpdir(), 'orch-plugin-eval-records', runId));
const roots = values['cases-dir']?.map((d) => path.resolve(d)) ?? [CASES_DIR];

function selection(): PluginSelection {
  if (values.plugin && values.package) throw new Error('give --plugin or --package, not both');
  if (values.package) return { kind: 'package', spec: values.package };
  return { kind: 'checkout', path: path.resolve(values.plugin ?? CHECKOUT_ROOT) };
}

function line(r: AttemptRecord): string {
  const bad = r.cleanup.checks.filter((c) => !c.ok);
  return `${r.case} #${r.repeat} ${r.outcome} (${r.elapsedMs} ms): ${r.reason}${bad.length ? ` [cleanup NOT ok: ${JSON.stringify(bad)}]` : ''}`;
}

async function main(): Promise<number> {
  if (command === 'list') {
    for (const c of await loadCases([...roots, SELFTEST_CASES_DIR])) process.stdout.write(`${c.id}\t${c.def.scripted ? 'scripted+codex' : 'codex'}\t${c.def.description}\n`);
    return 0;
  }
  if (command === 'selftest') {
    const expected: Record<string, { outcome: Outcome; deadlineMs: number }> = {
      'answer-question': { outcome: 'passed', deadlineMs: 120_000 },
      'failing-grader-example': { outcome: 'failed', deadlineMs: 120_000 },
      'human-decision': { outcome: 'passed', deadlineMs: 120_000 },
      'import-owned-blocker': { outcome: 'passed', deadlineMs: 120_000 },
      'review-revision-race': { outcome: 'passed', deadlineMs: 120_000 },
      'resume-tracker-sync': { outcome: 'passed', deadlineMs: 120_000 },
      'resume-tracker-sync-control': { outcome: 'passed', deadlineMs: 120_000 },
      'operator-error': { outcome: 'error', deadlineMs: 60_000 },
      'hung-operator': { outcome: 'timeout', deadlineMs: 20_000 },
    };
    const cases = await loadCases([CASES_DIR, SELFTEST_CASES_DIR], Object.keys(expected));
    const operator = scriptedOperator(selection());
    const problems: string[] = [];
    let file = '';
    for (const c of cases) {
      const e = expected[c.id]!;
      const res = await runEval({ cases: [c], repeat: 1, seed: Number(values.seed), operator, deadlineMs: e.deadlineMs, outDir, runId });
      file = res.file;
      const r = res.records[0]!;
      process.stdout.write(`${line(r)}\n`);
      if (r.outcome !== e.outcome) problems.push(`${c.id}: outcome ${r.outcome}, expected ${e.outcome} (${r.reason})`);
      if (!r.cleanup.ok) problems.push(`${c.id}: cleanup not ok ${JSON.stringify(r.cleanup.checks.filter((k) => !k.ok))}`);
      if (r.usage.available) problems.push(`${c.id}: scripted usage should be marked unavailable`);
    }
    process.stdout.write(`${JSON.stringify({ ok: problems.length === 0, records: file, problems }, null, 2)}\n`);
    return problems.length ? 1 : 0;
  }
  if (command === 'run') {
    if (!values.case) throw new Error('run needs --case <id[,id]> (see list)');
    const kind = values.operator;
    if (kind !== 'scripted' && kind !== 'codex') throw new Error(`--operator must be scripted or codex, got ${kind}`);
    const cases = await loadCases(roots, values.case === 'all' ? undefined : values.case.split(','));
    const sel = selection();
    const operator = kind === 'codex' ? codexOperator(sel, { model: values.model ?? 'gpt-6-astra', effort: values.effort ?? 'low' }) : scriptedOperator(sel);
    const deadlineMs = Number(values['deadline-ms'] ?? (kind === 'codex' ? 15 * 60_000 : 120_000));
    const res = await runEval({ cases, repeat: Number(values.repeat), seed: Number(values.seed), operator, deadlineMs, outDir, runId, onAttempt: (r) => process.stdout.write(`${line(r)}\n`) });
    const counts = res.records.reduce<Record<string, number>>((a, r) => ((a[r.outcome] = (a[r.outcome] ?? 0) + 1), a), {});
    process.stdout.write(`${JSON.stringify({ runId: res.runId, records: res.file, counts, cleanupOk: res.records.every((r) => r.cleanup.ok) }, null, 2)}\n`);
    return res.records.every((r) => r.cleanup.ok) ? 0 : 1;
  }
  process.stdout.write('usage: cli.ts selftest | list | run --case <id> [options]; see the header of test/plugin-eval/cli.ts\n');
  return command === 'help' ? 0 : 2;
}

main().then((code) => process.exit(code), (err: unknown) => {
  process.stderr.write(`${err instanceof Error ? err.stack ?? err.message : String(err)}\n`);
  process.exit(2);
});
