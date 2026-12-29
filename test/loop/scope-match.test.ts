/**
 * #287: specs/scheduling-policy "Scope glob matching". The expected values are typed from the spec's scenarios.
 */
import { describe, expect, it } from 'vitest';
import { inScopeGlob, outOfScope } from '../../src/loop/schedule.js';

describe('scope glob matching', () => {
  it('double star matches any depth below its directory and nothing beside it', () => {
    expect(inScopeGlob('src/api/a.ts', 'src/api/**')).toBe(true);
    expect(inScopeGlob('src/api/v1/b.ts', 'src/api/**')).toBe(true);
    expect(inScopeGlob('src/ui/b.ts', 'src/api/**')).toBe(false);
    expect(inScopeGlob('src/apis/a.ts', 'src/api/**')).toBe(false);
  });

  it('a middle double star matches zero or more directories', () => {
    expect(inScopeGlob('src/b.ts', 'src/**/b.ts')).toBe(true);
    expect(inScopeGlob('src/x/y/b.ts', 'src/**/b.ts')).toBe(true);
    expect(inScopeGlob('src/x/c.ts', 'src/**/b.ts')).toBe(false);
  });

  it('a literal path matches only itself', () => {
    expect(inScopeGlob('docs/README.md', 'docs/README.md')).toBe(true);
    expect(inScopeGlob('docs/README.md.bak', 'docs/README.md')).toBe(false);
    expect(inScopeGlob('docs/other.md', 'docs/README.md')).toBe(false);
  });

  it('a brace pattern matches each alternative and a single star stays within a segment', () => {
    const glob = 'src/{api,ui}/*.ts';
    expect(inScopeGlob('src/api/a.ts', glob)).toBe(true);
    expect(inScopeGlob('src/ui/b.ts', glob)).toBe(true);
    expect(inScopeGlob('src/db/c.ts', glob)).toBe(false);
    expect(inScopeGlob('src/api/v1/d.ts', glob)).toBe(false);
  });

  it('a directory glob covers the files beneath it; a leading ./ is ignored; ? is one character', () => {
    expect(inScopeGlob('src/api/a.ts', 'src/api')).toBe(true);
    expect(inScopeGlob('src/api/a.ts', './src/api/**')).toBe(true);
    expect(inScopeGlob('a1.ts', 'a?.ts')).toBe(true);
    expect(inScopeGlob('a12.ts', 'a?.ts')).toBe(false);
    expect(inScopeGlob('src/a.b', 'src/a.b')).toBe(true);
    expect(inScopeGlob('src/aXb', 'src/a.b')).toBe(false);
  });

  it('lists the files that match no glob, in order, and nothing without a scope', () => {
    const files = ['src/api/a.ts', 'src/ui/b.ts', 'README.md'];
    expect(outOfScope(files, ['src/api/**'])).toEqual(['src/ui/b.ts', 'README.md']);
    expect(outOfScope(files, ['src/api/**', 'src/{ui,x}/**', 'README.md'])).toEqual([]);
    expect(outOfScope(files, undefined)).toEqual([]);
  });
});
