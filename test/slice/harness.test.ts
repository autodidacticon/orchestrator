import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { tsxCommand, tsxLoader } from './harness.js';

let root: string | undefined;
afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true });
  root = undefined;
});

describe('bug: agent commands built from a checkout path with spaces were split by /bin/sh', () => {
  it('tsxCommand runs a loader and a file under a path with a space and a single quote, each path one argument', () => {
    root = realpathSync(mkdtempSync(path.join(tmpdir(), 'orch-quote-')));
    const dir = path.join(root, 'Application Support', "owner's checkout");
    mkdirSync(dir, { recursive: true });
    const loader = path.join(dir, 'loader.mjs');
    writeFileSync(loader, `import ${JSON.stringify(pathToFileURL(tsxLoader).href)};\n`);
    const file = path.join(dir, 'agent.ts');
    writeFileSync(file, 'const seen: { execArgv: string[]; argv: string[] } = { execArgv: process.execArgv, argv: process.argv.slice(1) };\nconsole.log(JSON.stringify(seen));\n');
    const out = execFileSync('/bin/sh', ['-c', `${tsxCommand(file, loader)} brief.json`], { encoding: 'utf8' });
    expect(JSON.parse(out)).toEqual({ execArgv: ['--import', loader], argv: [file, 'brief.json'] });
  });
});
