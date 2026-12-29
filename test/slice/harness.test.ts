import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { tsxCommand } from './harness.js';

let root: string | undefined;
afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true });
  root = undefined;
});

describe('bug: agent commands built from a checkout path with spaces were split by /bin/sh', () => {
  it('tsxCommand runs a file under a path with a space and a single quote, its path one argument', () => {
    root = realpathSync(mkdtempSync(path.join(tmpdir(), 'orch-quote-')));
    const dir = path.join(root, 'Application Support', "owner's checkout");
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'agent.ts');
    writeFileSync(file, 'const args: string[] = process.argv.slice(1);\nconsole.log(JSON.stringify(args));\n');
    const out = execFileSync('/bin/sh', ['-c', `${tsxCommand(file)} brief.json`], { encoding: 'utf8' });
    expect(JSON.parse(out)).toEqual([file, 'brief.json']);
  });
});
