/**
 * #286: the protected-path hold reads the diff with `changesBetween`; a diff that cannot be read must never read as clean.
 * Real git. See specs/integration-pipeline "Protected paths hold a green job".
 */
import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { changesBetween } from '../../src/workspace/git.js';
import { gitIn, makeRepo } from './harness.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('changesBetween', () => {
  it('lists each path with how it changed and the blob on each side, renames as a deletion plus an addition', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'orch-changes-'));
    dirs.push(dir);
    const repo = makeRepo(dir);
    writeFileSync(path.join(repo, 'keep.txt'), 'keep\n');
    writeFileSync(path.join(repo, 'gone.txt'), 'gone\n');
    writeFileSync(path.join(repo, 'moved.txt'), 'a line long enough that a rename is detected\nsecond line\nthird line\n');
    gitIn(repo, 'add', '-A');
    gitIn(repo, 'commit', '-q', '-m', 'base');
    const from = gitIn(repo, 'rev-parse', 'HEAD');
    const keepBefore = gitIn(repo, 'rev-parse', 'HEAD:keep.txt');
    writeFileSync(path.join(repo, 'keep.txt'), 'changed\n');
    unlinkSync(path.join(repo, 'gone.txt'));
    gitIn(repo, 'mv', 'moved.txt', 'renamed.txt');
    writeFileSync(path.join(repo, 'new.txt'), 'new\n');
    gitIn(repo, 'add', '-A');
    gitIn(repo, 'commit', '-q', '-m', 'edit');
    const to = gitIn(repo, 'rev-parse', 'HEAD');

    const changes = await changesBetween(repo, from, to);

    expect(changes.map((c) => [c.path, c.kind])).toEqual([
      ['gone.txt', 'deleted'],
      ['keep.txt', 'modified'],
      ['moved.txt', 'deleted'],
      ['new.txt', 'added'],
      ['renamed.txt', 'added'],
    ]);
    expect(changes.find((c) => c.path === 'keep.txt')).toMatchObject({ before: keepBefore, after: gitIn(repo, 'rev-parse', 'HEAD:keep.txt') });
  });

  it('reports the file mode on each side, so a change of mode alone is a different change', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'orch-changes-'));
    dirs.push(dir);
    const repo = makeRepo(dir);
    writeFileSync(path.join(repo, 'run.sh'), 'echo hi\n');
    gitIn(repo, 'add', '-A');
    gitIn(repo, 'commit', '-q', '-m', 'base');
    const from = gitIn(repo, 'rev-parse', 'HEAD');
    gitIn(repo, 'update-index', '--chmod=+x', 'run.sh');
    gitIn(repo, 'commit', '-q', '-m', 'make executable');
    const changes = await changesBetween(repo, from, gitIn(repo, 'rev-parse', 'HEAD'));
    expect(changes).toMatchObject([{ path: 'run.sh', kind: 'modified', modes: '100644>100755' }]);
  });

  it('throws when the diff cannot be read instead of answering with no changes', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'orch-changes-'));
    dirs.push(dir);
    const repo = makeRepo(dir);
    const head = gitIn(repo, 'rev-parse', 'HEAD');
    await expect(changesBetween(repo, head, '0123456789012345678901234567890123456789')).rejects.toThrow();
  });
});
