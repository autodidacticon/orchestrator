#!/usr/bin/env node
/**
 * provider-profile-equivalence task 6.1: acceptance traceability.
 *
 * Every `#### Scenario:` of the change's three delta specs and every P1 row of its adversarial review must name at
 * least one test that asserts it, in test/fixtures/equivalence/e2e/acceptance-manifest.json.
 *
 *   node scripts/verify-profile-equivalence.mjs            structural check: every scenario and P1 row has an entry,
 *                                                          no entry is stale, every named test title exists in its file,
 *                                                          and docs/profile-equivalence-acceptance.md is in sync
 *   node scripts/verify-profile-equivalence.mjs --run      also runs every referenced test file once (vitest, JSON
 *                                                          reporter, no retries) and requires each named test passed,
 *                                                          Vitest to exit 0, and no test or suite to fail (task 7.4)
 *   --report FILE                                          with --run: write the Vitest JSON report there (default:
 *                                                          a kept file under the system temporary directory)
 *   node scripts/verify-profile-equivalence.mjs --write-docs   regenerate the acceptance document from the manifest
 *   --manifest FILE                                        check another manifest (the tests use it for negative cases)
 *
 * Output is one JSON summary on stdout; the exit code is 0 only when every check passed. No model is called.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHANGE = 'openspec/changes/provider-profile-equivalence';
const SPECS = ['graph-import', 'model-selection', 'pull-runner'];
export const MANIFEST = 'test/fixtures/equivalence/e2e/acceptance-manifest.json';
export const DOC = 'docs/profile-equivalence-acceptance.md';

const read = (rel) => readFileSync(path.join(ROOT, rel), 'utf8');

/** Every scenario of the three delta specs, with its requirement, in file order. */
export function specScenarios() {
  const out = [];
  for (const spec of SPECS) {
    let requirement;
    for (const line of read(`${CHANGE}/specs/${spec}/spec.md`).split('\n')) {
      const r = /^### Requirement: (.+?)\s*$/.exec(line);
      if (r) requirement = r[1];
      const s = /^#### Scenario: (.+?)\s*$/.exec(line);
      if (s) out.push({ spec, requirement, scenario: s[1] });
    }
  }
  return out;
}

/** Every P1 row of the adversarial review's findings table: its counterexample cell, verbatim. */
export function p1Counterexamples() {
  return read(`${CHANGE}/adversarial-review.md`)
    .split('\n')
    .filter((l) => /^\|\s*P1\s*\|/.test(l))
    .map((l) => ({ spec: 'adversarial-review', requirement: 'P1', scenario: l.split('|')[2].trim() }));
}

const keyOf = (e) => `${e.spec} :: ${e.requirement} :: ${e.scenario}`;

/** The literal titles (first argument of it/test, single- or double-quoted or a template without `${`) in a file. */
function titlesIn(text) {
  const titles = new Set();
  const re = /\b(?:it|test)(?:\.(?:skipIf|runIf)\([^)]*\)|\.each\([\s\S]*?\))?\(\s*(['"`])((?:\\.|(?!\1)[^\\])*)\1/g;
  for (const m of text.matchAll(re)) titles.add(m[2].replace(/\\(['"`\\])/g, '$1'));
  return titles;
}

/** A reported title matches a manifest title exactly, or as the expansion of a template/each title in the file. */
function templateMatches(title, literal) {
  if (!/\$\{|%[sdi]/.test(literal)) return title === literal;
  const parts = literal.split(/\$\{[^}]*\}|%[sdi]/).map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  return new RegExp(`^${parts.join('.+?')}$`).test(title);
}

export function structural(manifestPath = path.join(ROOT, MANIFEST)) {
  const problems = [];
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const expected = [...specScenarios(), ...p1Counterexamples()];
  const want = new Map(expected.map((e) => [keyOf(e), e]));
  const have = new Map();
  for (const e of manifest.entries) {
    const k = keyOf(e);
    if (have.has(k)) problems.push(`duplicate entry: ${k}`);
    have.set(k, e);
    if (!want.has(k)) problems.push(`stale entry (no such scenario or P1 row): ${k}`);
    if (!Array.isArray(e.evidence) || e.evidence.length === 0) problems.push(`no evidence: ${k}`);
    for (const ev of e.evidence ?? []) {
      if (!existsSync(path.join(ROOT, ev.file))) {
        problems.push(`${k}: missing file ${ev.file}`);
        continue;
      }
      const titles = [...titlesIn(read(ev.file))];
      if (!titles.some((t) => templateMatches(ev.test, t))) problems.push(`${k}: no test titled "${ev.test}" in ${ev.file}`);
    }
  }
  for (const k of want.keys()) if (!have.has(k)) problems.push(`no entry: ${k}`);
  const doc = renderDoc(manifest, expected);
  const docProblem = !existsSync(path.join(ROOT, DOC)) || read(DOC) !== doc ? [`${DOC} is out of date; run node scripts/verify-profile-equivalence.mjs --write-docs`] : [];
  return {
    manifest,
    doc,
    scenarios: expected.filter((e) => e.spec !== 'adversarial-review').length,
    p1: expected.filter((e) => e.spec === 'adversarial-review').length,
    tests: new Set(manifest.entries.flatMap((e) => e.evidence.map((ev) => `${ev.file} > ${ev.test}`))).size,
    files: [...new Set(manifest.entries.flatMap((e) => e.evidence.map((ev) => ev.file)))].sort(),
    problems: [...problems, ...docProblem],
  };
}

/**
 * Run every referenced file once and require each referenced test to have passed (not skipped, not failed). PPE repair
 * 7.4: the run as a whole must also be green. A nonzero or missing Vitest exit status, any failed test (referenced or
 * not) and any failed suite (an import or setup error, whose tests never run) are problems too, each named with its
 * file, title and first failure line. The Vitest JSON report is kept at `reportPath` (default: a new file under the
 * system temporary directory) and its path is returned, so a failure can be diagnosed after the run.
 */
export function runReferenced(manifest, files, { reportPath } = {}) {
  const out = reportPath ? path.resolve(reportPath) : path.join(mkdtempSync(path.join(tmpdir(), 'orch-ppe-acceptance-')), 'vitest.json');
  const r = spawnSync(process.execPath, [path.join(ROOT, 'node_modules/vitest/vitest.mjs'), 'run', '--reporter=json', `--outputFile=${out}`, ...files], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'ignore', 'pipe'], maxBuffer: 64 * 1024 * 1024 });
  const stderrTail = String(r.stderr ?? '').slice(-4000);
  if (!existsSync(out)) return { exitCode: r.status, signal: r.signal, report: null, problems: [`vitest wrote no report (exit ${r.status}${r.signal ? `, signal ${r.signal}` : ''}): ${stderrTail}`] };
  const report = JSON.parse(readFileSync(out, 'utf8'));
  const firstLine = (m) => String(m ?? '').split('\n').find((l) => l.trim()) ?? '';
  const results = new Map();
  const failedTests = [];
  const failedSuites = [];
  for (const f of report.testResults) {
    const rel = path.relative(ROOT, f.name);
    if (f.status === 'failed' && f.assertionResults.every((a) => a.status !== 'failed')) failedSuites.push({ file: rel, message: firstLine(f.message) });
    for (const a of f.assertionResults) {
      const k = `${rel} > ${a.title}`;
      // Several expansions of a template title: the reference passes only if none failed and one passed.
      results.set(k, [...(results.get(k) ?? []), a.status]);
      if (a.status === 'failed') failedTests.push({ file: rel, title: a.fullName ?? a.title, message: firstLine((a.failureMessages ?? [])[0]) });
    }
  }
  const problems = [];
  const statuses = {};
  for (const e of manifest.entries) {
    for (const ev of e.evidence) {
      const hits = [...results.entries()].filter(([k]) => {
        const [file, ...rest] = k.split(' > ');
        // A manifest title with `%s` names every expansion of an it.each title: all must pass.
        return file === ev.file && templateMatches(rest.join(' > '), ev.test);
      });
      const s = hits.flatMap(([, v]) => v);
      statuses[`${ev.file} > ${ev.test}`] = s;
      if (s.length === 0) problems.push(`${keyOf(e)}: "${ev.test}" did not run in ${ev.file}`);
      else if (s.includes('failed')) problems.push(`${keyOf(e)}: "${ev.test}" failed`);
      else if (!s.includes('passed')) problems.push(`${keyOf(e)}: "${ev.test}" was ${s.join('/')}, not passed`);
    }
  }
  for (const t of failedTests) problems.push(`failed test: ${t.file} > ${t.title}: ${t.message}`);
  for (const t of failedSuites) problems.push(`failed suite: ${t.file}: ${t.message}`);
  if (report.numFailedTestSuites > 0 && failedSuites.length === 0 && failedTests.length === 0) problems.push(`vitest reports ${report.numFailedTestSuites} failed suites`);
  if (r.status !== 0) problems.push(`vitest exited ${r.status === null ? `by signal ${r.signal}` : r.status}${failedTests.length || failedSuites.length ? '' : `: ${stderrTail}`}`);
  return {
    exitCode: r.status,
    report: out,
    numTotalTestSuites: report.numTotalTestSuites,
    numFailedTestSuites: report.numFailedTestSuites,
    numPassedTests: report.numPassedTests,
    numFailedTests: report.numFailedTests,
    numPendingTests: report.numPendingTests,
    numTotalTests: report.numTotalTests,
    failedTests,
    failedSuites,
    problems,
  };
}

const SPEC_TITLE = { 'graph-import': 'graph-import', 'model-selection': 'model-selection', 'pull-runner': 'pull-runner', 'adversarial-review': 'Adversarial review P1 counterexamples' };
const cell = (s) => String(s).replace(/\|/g, '\\|');

export function renderDoc(manifest, expected) {
  const by = new Map(manifest.entries.map((e) => [keyOf(e), e]));
  const lines = [
    '# Provider profile equivalence: acceptance evidence',
    '',
    '<!-- Generated by `node scripts/verify-profile-equivalence.mjs --write-docs` from test/fixtures/equivalence/e2e/acceptance-manifest.json; do not edit by hand. -->',
    '',
    'Every scenario of the three delta specs in `openspec/changes/provider-profile-equivalence/specs/` and every P1 counterexample of its `adversarial-review.md` is listed below with the tests that assert it. `node scripts/verify-profile-equivalence.mjs` checks that the list is complete and every named test exists; `--run` also runs the referenced files once and requires every named test to pass, Vitest to exit 0 and no test or suite in those files to fail; it keeps the Vitest JSON report (`--report FILE`). Evidence from the real worker paths (the local work loop `hosts/codex/bin/work.mjs` and the remote `runWorkerLoop`) is in the task-7.1 and task-7.2 tests; task-4.4 adapter tests are helper/capture fixtures and are noted as such. The scripted end-to-end graph is `test/profile-equivalence-e2e/graph.test.ts` over `test/fixtures/equivalence/e2e/graph.yaml`.',
    '',
    'The end-to-end graph has one task per case and runs on a real daemon (HTTP API with tokens, git worktrees, the real Codex/OpenCode work loop with a fake codex):',
    '',
    '| Case | Task | Daemon | Outcome asserted |',
    '| --- | --- | --- | --- |',
    '| Matching pull | `MATCH` (codex/gpt-6.2-sol/high) | pull, policy on | claimed exactly by the Codex loop, no warning, done |',
    '| Alternate pull | `ALT` (claude-code/claude-opus-5-5/high) | pull, policy on | translated to codex/gpt-6.2-astra/high by rule coding-v1.complex.codex, one warning, one binding, done; selectors unchanged |',
    '| Exact task | `EXACT` (`profilePolicy: exact`) | pull, policy on | `exact-policy` for Codex, not consumed; a legacy Claude Code worker claims it exactly, done |',
    '| Missing mapping | `NOMAP` (unregistered Claude model) | pull, policy on | `unknown-source` for Codex, not consumed; a legacy Claude Code worker claims it exactly, done |',
    '| Unavailable spawn | `MATCH` | spawn, policy on, Codex absent | held before launch (no launch, no attempt), unapplied Claude Code alternative; the other tasks spawn exactly, done |',
    '| Mixed | all | mixed, policy on | preview exact only, no reservation or binding; legacy Codex claim takes `MATCH` exactly |',
    '| Policy off (default) | all | pull, policy off | the loop with a profile claims `MATCH` exactly, done; no translation |',
    '',
  ];
  for (const spec of ['graph-import', 'model-selection', 'pull-runner', 'adversarial-review']) {
    lines.push(`## ${SPEC_TITLE[spec]}`, '', `| ${spec === 'adversarial-review' ? 'Counterexample' : 'Requirement / scenario'} | Tests | Notes |`, '| --- | --- | --- |');
    for (const x of expected.filter((e) => e.spec === spec)) {
      const e = by.get(keyOf(x));
      const label = spec === 'adversarial-review' ? x.scenario : `${x.requirement} / **${x.scenario}**`;
      const tests = (e?.evidence ?? []).map((ev) => `\`${ev.file}\`: ${ev.test}`).join('<br>');
      lines.push(`| ${cell(label)} | ${cell(tests || 'MISSING')} | ${cell(e?.note ?? '')} |`);
    }
    lines.push('');
  }
  return lines.join('\n');
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const argv = process.argv.slice(2);
  const args = new Set(argv);
  const at = argv.indexOf('--manifest');
  const s = structural(at >= 0 ? path.resolve(argv[at + 1]) : undefined);
  if (args.has('--write-docs') && at >= 0) {
    process.stderr.write('--write-docs writes the committed document from the committed manifest only\n');
    process.exit(2);
  }
  if (args.has('--write-docs')) {
    writeFileSync(path.join(ROOT, DOC), s.doc);
    s.problems = s.problems.filter((p) => !p.startsWith(DOC));
  }
  const rp = argv.indexOf('--report');
  const summary = { scenarios: s.scenarios, p1: s.p1, tests: s.tests, files: s.files.length, structural: s.problems };
  if (args.has('--run') && s.problems.length === 0) summary.run = runReferenced(s.manifest, s.files, rp >= 0 ? { reportPath: argv[rp + 1] } : {});
  const ok = s.problems.length === 0 && (!summary.run || summary.run.problems.length === 0);
  process.stdout.write(`${JSON.stringify({ ok, ...summary }, null, 2)}\n`);
  process.exit(ok ? 0 : 1);
}
