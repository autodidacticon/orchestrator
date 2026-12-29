import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { StartRefused } from '../../src/runner/runner.js';
import { SubprocessRunner } from '../../src/runner/subprocess.js';
import type { Launch } from '../../src/state/store.js';

// See specs/scheduling-policy "Exhausted pool holds new launches": the start decision is made at the process boundary.

let tmp: string | undefined;
afterEach(() => {
  if (tmp) rmSync(tmp, { recursive: true, force: true });
  tmp = undefined;
});

const launchAt = (worktree: string): Launch => ({ launchId: 'L1', taskId: 'T1', attempt: 1, launchNo: 1, status: 'launching', token: 'tok', branch: 'task/T1/l1', worktree, baseSha: 's', graphRev: 'r', createdAt: 1 });

describe('SubprocessRunner admit check', () => {
  it('creates no process when the check refuses after its setup, and one when it allows', async () => {
    tmp = mkdtempSync(path.join(tmpdir(), 'admit-'));
    const marker = path.join(tmp, 'ran');
    const runner = new SubprocessRunner({ command: `touch '${marker}'`, logDir: path.join(tmp, 'logs') });
    await expect(runner.spawn(launchAt(tmp), {}, () => false)).rejects.toBeInstanceOf(StartRefused);
    await new Promise((r) => setTimeout(r, 300));
    expect(existsSync(marker)).toBe(false);
    const { pid } = await runner.spawn(launchAt(tmp), {}, () => true);
    expect(pid).toBeGreaterThan(0);
    for (let i = 0; i < 50 && !existsSync(marker); i++) await new Promise((r) => setTimeout(r, 100));
    expect(existsSync(marker)).toBe(true);
  });
});
