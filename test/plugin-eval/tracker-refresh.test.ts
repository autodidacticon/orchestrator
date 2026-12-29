import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import idleCase from './cases/tracker-refresh-idle/case.js';
import idleOffCase from './cases/tracker-refresh-idle-off/case.js';
import refusalCase from './cases/tracker-refresh-refusal/case.js';
import replayCase from './cases/tracker-refresh-replay/case.js';
import replayOffCase from './cases/tracker-refresh-replay-off/case.js';
import stallCase from './cases/tracker-refresh-stall/case.js';
import offCase from './cases/tracker-refresh-off/case.js';
import enabledCase from './cases/tracker-refresh/case.js';
import { refreshOperator } from './cases/tracker-refresh/fixture.js';
import { liveOperator } from './cases/tracker-refresh/live.js';
import { CASES_DIR, loadCases, runEval } from './harness.js';
import { scriptedOperator } from './operators.js';

const out = mkdtempSync(path.join(tmpdir(), 'eval-refresh-'));
afterAll(() => rmSync(out, { recursive: true, force: true }));

// Source: GitHub issue #289 acceptance criteria, applied by an operator that follows the run skill through the installed plugin.
async function attempt(id: string, operator?: ReturnType<typeof refreshOperator> | ReturnType<typeof liveOperator>) {
  const [c] = await loadCases([CASES_DIR], [id]);
  if (!c) throw new Error(`case ${id} missing`);
  if (operator) c.def = { ...c.def, scripted: operator };
  const result = await runEval({ cases: [c], seed: 1, repeat: 1, operator: scriptedOperator(), deadlineMs: 110_000, outDir: out, runId: `${id}-${operator ? 'control' : 'ref'}-${Date.now()}` });
  return result.records[0]!;
}

describe('tracker refresh through the installed plugin', () => {
  it('with refreshMs on: unchanged refreshes import nothing, a timestamp-tie edit and a closed blocker import once each, and GH-42 is released', async () => {
    const record = await attempt(enabledCase.id);
    expect(record.outcome, record.reason).toBe('passed');
    expect(record.cleanup.ok).toBe(true);
  }, 120_000);

  it('with refreshMs on and a tracker that never changes: one import, then one list and one report per refresh inside the same window as the refresh-off arm', async () => {
    const record = await attempt(idleCase.id);
    expect(record.outcome, record.reason).toBe('passed');
  }, 120_000);

  it('with refreshMs off over the same window and the same unchanged tracker: one import, no refresh, no observations sent', async () => {
    const record = await attempt(idleOffCase.id);
    expect(record.outcome, record.reason).toBe('passed');
  }, 120_000);

  it('releases a run stalled on an outside blocker when it closes, with no user action', async () => {
    const record = await attempt(stallCase.id);
    expect(record.outcome, record.reason).toBe('passed');
  }, 120_000);

  it('rejects a host that imports at every refresh of an unchanged tracker', async () => {
    const record = await attempt(idleCase.id, refreshOperator(true, { alwaysImport: true, idleWindowMs: 6000 }));
    expect(record.outcome).toBe('failed');
  }, 120_000);

  it('with refreshMs off: one import, one tracker read, no refresh facts', async () => {
    const record = await attempt(offCase.id);
    expect(record.outcome, record.reason).toBe('passed');
  }, 120_000);

  it('rejects a host that imports at every refresh', async () => {
    const record = await attempt(enabledCase.id, refreshOperator(true, { alwaysImport: true }));
    expect(record.outcome).toBe('failed');
  }, 120_000);

  it('rejects a host whose observation omits the description, because it misses the timestamp-tie edit', async () => {
    const record = await attempt(enabledCase.id, refreshOperator(true, { noDescription: true }));
    expect(record.outcome).toBe('failed');
  }, 120_000);

  it.each([[replayCase.id], [replayOffCase.id]])('the live replay case %s passes for an operator that imports nothing over the unchanged tracker', async (id) => {
    const record = await attempt(id);
    expect(record.outcome, record.reason).toBe('passed');
  }, 120_000);

  it('the live replay case rejects an operator that imports at every refresh', async () => {
    const record = await attempt(replayCase.id, liveOperator(true, { alwaysImport: true }));
    expect(record.outcome).toBe('failed');
  }, 120_000);

  it('the live refusal case passes when a blocker added to a running task is reported once across several refreshes', async () => {
    const record = await attempt(refusalCase.id);
    expect(record.outcome, record.reason).toBe('passed');
  }, 120_000);
});
