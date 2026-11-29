/**
 * provider-profile-equivalence repair 7.3 (GH-242): the work loop keeps the worker's own empty variables.
 *
 * The review run of the acceptance suite (GH-211 v1) was started from Codex Desktop, whose shells carry
 * `GIT_CONFIG_COUNT=10` with `GIT_CONFIG_VALUE_0` and `GIT_CONFIG_VALUE_5` set to the empty string (an empty
 * `credential.<url>.helper` resets the helper list). The work loop (hosts/codex/bin/work.mjs `agentProcessEnv`) deleted
 * every empty value of the merged environment, the inherited ones included, so the agent ran with the count and the
 * keys but without those values, and every git command it ran failed with `missing config value GIT_CONFIG_VALUE_0`:
 * the agent exited without a report, twice, and the task was blocked (12 failures in four files).
 *
 * specs/agent-protocol "Agent environment: claim env block": a removed name appears in the claim's `env` block as an
 * empty value, which the work loop deletes; a name that is passed does not appear there, so the worker's own value
 * stays. This test runs the real loop with the synthetic equivalent of that environment, plus `DATABASE_URL` and
 * `PGHOST`, which the claim's block blanks (the daemon withholds the store's variables): the agent keeps the inherited
 * empty value and loses the blanked names, and the task is done. No model is called.
 */
import { type ChildProcess, spawn } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { agentFailures, agentFailuresFile, fakeCodex, loopDiagnostics, makeSlice, type SliceHarness, tsxLoader } from '../../slice/harness.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const workMjs = path.resolve(here, '../../../hosts/codex/bin/work.mjs');

/** The shape of Codex Desktop's git configuration: an empty value that resets a list (synthetic URL, no credentials). */
export const INHERITED_GIT_CONFIG = { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'credential.https://example.invalid/.helper', GIT_CONFIG_VALUE_0: '' } as const;
/** Names the claim's env block blanks while the daemon withholds; synthetic values. */
const BLANKED = { DATABASE_URL: 'postgres://example.invalid/none', PGHOST: 'example.invalid' } as const;
const KEPT = { FAKE_INHERITED_MARK: 'kept' } as const;
const WATCHED = [...Object.keys(INHERITED_GIT_CONFIG), ...Object.keys(BLANKED), ...Object.keys(KEPT)];

let h: SliceHarness | undefined;
let child: ChildProcess | undefined;
afterEach(async () => {
  child?.kill('SIGKILL');
  child = undefined;
  await h?.cleanup();
  h = undefined;
});

/** A bin directory whose `codex` records the watched variables (null when absent), then runs the fake codex. */
function binDir(h: SliceHarness): { bin: string; captures: string } {
  const bin = path.join(h.dir, 'bin');
  const captures = path.join(h.dir, 'env-captures');
  mkdirSync(bin, { recursive: true });
  mkdirSync(captures, { recursive: true });
  const dump = `import { writeFileSync } from 'node:fs';
const names = ${JSON.stringify(WATCHED)};
writeFileSync(${JSON.stringify(captures)} + '/' + process.ppid + '.json', JSON.stringify(Object.fromEntries(names.map((k) => [k, process.env[k] ?? null]))));
`;
  writeFileSync(path.join(bin, 'dump-env.mjs'), dump);
  writeFileSync(path.join(bin, 'codex'), `#!/bin/sh\nnode ${path.join(bin, 'dump-env.mjs')} || exit 1\nexec node --import ${tsxLoader} ${fakeCodex} "$@"\n`, { mode: 0o755 });
  return { bin, captures };
}

describe('task 7.3: the work loop keeps the worker environment it inherits', () => {
  it('an inherited empty GIT_CONFIG_VALUE_0 reaches the agent unchanged, names the claim blanks are removed, and the task is done', async () => {
    h = await makeSlice({ graph: `nodes:\n  - { id: T1, title: One, description: d, acceptanceCriteria: [a], deps: [], behavior: commitAndSubmit }\n`, config: { runner: { mode: 'pull', kind: 'codex' } } });
    await h.waitFor(() => h!.store.listLaunches({ status: 'claimable' }).length === 1);
    // The claim's env block blanks the store variables (the precondition of the removal half).
    const [parked] = h.store.listLaunches();
    expect(h.orch.agentEnv(parked!)).toMatchObject({ DATABASE_URL: '', PGHOST: '' });

    const { bin, captures } = binDir(h);
    let stderr = '';
    child = spawn(process.execPath, ['--import', tsxLoader, workMjs, '--url', h.orch.apiBaseUrl, '--poll-ms', '300', '--workers', '1', '--run-tag', 'ev', '--idle-exit-ms', '20000'], {
      env: { ...process.env, ...INHERITED_GIT_CONFIG, ...BLANKED, ...KEPT, PATH: `${bin}${path.delimiter}${process.env['PATH'] ?? ''}`, FAKE_AGENT_FAILURES: agentFailuresFile(h) },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    child.stderr!.on('data', (d: Buffer) => (stderr += d.toString()));
    const c = child;
    const done = new Promise<number | null>((resolve) => c.on('close', resolve));

    await h.waitFor(() => h!.orch.entry('T1').status.kind === 'done', 60_000, loopDiagnostics(h, () => stderr, ['T1']));
    const timer = setInterval(() => void h?.orch.tick(), 100);
    const code = await done.finally(() => clearInterval(timer));
    expect(code, stderr).toBe(0);
    expect(agentFailures(h)).toEqual([]);

    const files = readdirSync(captures);
    expect(files).toHaveLength(1);
    const seen = JSON.parse(readFileSync(path.join(captures, files[0]!), 'utf8')) as Record<string, string | null>;
    // Inherited, and empty: kept as it is, so git still parses its command-line configuration.
    expect(seen).toMatchObject({ GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: INHERITED_GIT_CONFIG.GIT_CONFIG_KEY_0, GIT_CONFIG_VALUE_0: '' });
    // Blanked by the claim's env block: removed.
    expect(seen).toMatchObject({ DATABASE_URL: null, PGHOST: null });
    // Inherited and not named by the claim: the worker's own value.
    expect(seen['FAKE_INHERITED_MARK']).toBe('kept');

    const [l] = h.store.listLaunches({ taskId: 'T1' });
    expect(l).toMatchObject({ status: 'ended', endReason: 'reported', worker: { id: 'ev-1' } });
    expect(h.orch.entry('T1').attempts).toBe(0);
  }, 120_000);
});
