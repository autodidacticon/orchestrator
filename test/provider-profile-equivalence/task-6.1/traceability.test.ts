/**
 * provider-profile-equivalence task 6.1: acceptance traceability is complete.
 *
 * scripts/verify-profile-equivalence.mjs (structural mode) is run as a subprocess against the committed manifest: every
 * `#### Scenario:` of the three delta specs and every P1 row of adversarial-review.md has an entry naming tests that
 * exist, no entry is stale, and docs/profile-equivalence-acceptance.md is generated from it. The negative cases prove
 * the check fails on a missing scenario, a stale entry, a renamed test and an empty evidence list. Running the named
 * tests (`--run`) is a separate step recorded in evidence/task-6.1.md; this suite never nests vitest.
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const SCRIPT = path.join(root, 'scripts/verify-profile-equivalence.mjs');
const MANIFEST = path.join(root, 'test/fixtures/equivalence/e2e/acceptance-manifest.json');
const CHANGE = path.join(root, 'openspec/changes/archive/2026-12-13-provider-profile-equivalence');
type Entry = { spec: string; requirement: string; scenario: string; evidence: Array<{ file: string; test: string }>; note?: string };
const manifest = JSON.parse(readFileSync(MANIFEST, 'utf8')) as { entries: Entry[] };

const tmp = mkdtempSync(path.join(tmpdir(), 'orch-ppe-6-1-trace-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

function verify(entries?: Entry[]): { code: number | null; out: { ok: boolean; scenarios: number; p1: number; structural: string[] } } {
  const args = [SCRIPT];
  if (entries) {
    const f = path.join(tmp, `m-${Math.random().toString(36).slice(2)}.json`);
    writeFileSync(f, JSON.stringify({ entries }));
    args.push('--manifest', f);
  }
  const r = spawnSync(process.execPath, args, { cwd: root, encoding: 'utf8' });
  return { code: r.status, out: JSON.parse(r.stdout) };
}

const count = (file: string, re: RegExp) => (readFileSync(path.join(CHANGE, file), 'utf8').match(re) ?? []).length;

describe('task 6.1 acceptance traceability', () => {
  it('every delta-spec scenario and every P1 counterexample names existing tests, and the acceptance document is in sync', () => {
    const { code, out } = verify();
    expect(out.structural).toEqual([]);
    expect(code).toBe(0);
    // Counted independently of the script: the three spec files' scenarios and the review's P1 rows.
    const scenarios = ['graph-import', 'model-selection', 'pull-runner'].reduce((n, s) => n + count(`specs/${s}/spec.md`, /^#### Scenario: /gm), 0);
    expect(out.scenarios).toBe(scenarios);
    expect(out.p1).toBe(count('adversarial-review.md', /^\|\s*P1\s*\|/gm));
    expect(manifest.entries).toHaveLength(scenarios + out.p1);
  });

  it('the scripted end-to-end graph is evidence for each of its six cases', () => {
    const e2e = manifest.entries.filter((e) => e.evidence.some((ev) => ev.file === 'test/profile-equivalence-e2e/graph.test.ts'));
    const titles = new Set(e2e.flatMap((e) => e.evidence.filter((ev) => ev.file === 'test/profile-equivalence-e2e/graph.test.ts').map((ev) => ev.test.split(':')[0])));
    expect([...titles].sort()).toEqual(['mixed with the policy on', 'pull with the policy off (the default)', 'pull-equivalent', 'spawn with the policy on and Codex missing']);
  });

  it('fails on a missing scenario, a stale entry, a renamed test and an empty evidence list', () => {
    const [first, second, third, ...rest] = manifest.entries;
    const missing = verify([second!, third!, ...rest]);
    expect(missing.code).toBe(1);
    expect(missing.out.structural).toContain(`no entry: ${first!.spec} :: ${first!.requirement} :: ${first!.scenario}`);

    const stale = verify([...manifest.entries, { ...first!, scenario: 'A scenario no spec has' }]);
    expect(stale.out.structural).toContain(`stale entry (no such scenario or P1 row): ${first!.spec} :: ${first!.requirement} :: A scenario no spec has`);

    const renamed = verify([{ ...first!, evidence: [{ ...first!.evidence[0]!, test: 'a test title that does not exist' }] }, second!, third!, ...rest]);
    expect(renamed.out.structural.some((p) => p.includes('no test titled "a test title that does not exist"'))).toBe(true);

    const empty = verify([{ ...first!, evidence: [] }, second!, third!, ...rest]);
    expect(empty.out.structural.some((p) => p.startsWith('no evidence: '))).toBe(true);
  });
});
