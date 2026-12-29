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

  it('honors bracket classes and the repository root', () => {
    expect(inScopeGlob('src/a1.ts', 'src/[ab]*.ts')).toBe(true);
    expect(inScopeGlob('src/c1.ts', 'src/[ab]*.ts')).toBe(false);
    expect(inScopeGlob('src/b1.ts', 'src/[a-c]1.ts')).toBe(true);
    expect(inScopeGlob('src/d1.ts', 'src/[!ab]1.ts')).toBe(true);
    expect(inScopeGlob('src/a1.ts', 'src/[!ab]1.ts')).toBe(false);
    expect(inScopeGlob('src/[x.ts', 'src/[x.ts')).toBe(true);
    expect(inScopeGlob('README.md', '.')).toBe(true);
    expect(inScopeGlob('src/a.ts', './')).toBe(true);
  });

  it('matches nested braces and slashes inside braces exactly', () => {
    expect(inScopeGlob('src/a/x.ts', 'src/{a,b/{c,d}}/x.ts')).toBe(true);
    expect(inScopeGlob('src/b/d/x.ts', 'src/{a,b/{c,d}}/x.ts')).toBe(true);
    expect(inScopeGlob('src/b/e/x.ts', 'src/{a,b/{c,d}}/x.ts')).toBe(false);
    expect(inScopeGlob('src/x.ts', 'src/{a,}/x.ts')).toBe(false);
    expect(inScopeGlob('src/{x.ts', 'src/{x.ts')).toBe(true);
  });

  it('keeps whole-segment ** and bracket literals inside brace alternatives', () => {
    expect(inScopeGlob('src/b.ts', 'src/{**,api}/b.ts')).toBe(true);
    expect(inScopeGlob('src/x/y/b.ts', 'src/{**,api}/b.ts')).toBe(true);
    expect(inScopeGlob('src/api/b.ts', 'src/{**,api}/b.ts')).toBe(true);
    expect(inScopeGlob('src/web/c.ts', 'src/{**,api}/b.ts')).toBe(false);
    expect(inScopeGlob('src/a/bsuffix', 'src/{**,api}suffix')).toBe(false);
    expect(inScopeGlob('src/xsuffix', 'src/{**,api}suffix')).toBe(true);
    expect(inScopeGlob('src/ab.ts', 'src/{**,api}/b.ts')).toBe(false);
    expect(inScopeGlob('src/api/leaf', 'src/{api/,ui/}**/leaf')).toBe(true);
    expect(inScopeGlob('src/ui/a/b/leaf', 'src/{api/,ui/}**/leaf')).toBe(true);
    expect(inScopeGlob('src/apix/leaf', 'src/{api/,ui/}**/leaf')).toBe(false);
    expect(inScopeGlob('ui/a/b/leaf', '{api/,ui/}**/leaf')).toBe(true);
    expect(inScopeGlob('api/xleaf', '{api/,ui/}**/leaf')).toBe(false);
    expect(inScopeGlob('apix/leaf', '{api/,ui/}**/leaf')).toBe(false);
    const both = 'src/{**,api}{/b.ts,/c.ts}';
    expect(inScopeGlob('src/x/y/b.ts', both)).toBe(true);
    expect(inScopeGlob('src/c.ts', both)).toBe(true);
    expect(inScopeGlob('src/api/b.ts', both)).toBe(true);
    expect(inScopeGlob('src/x/d.ts', both)).toBe(false);
    expect(inScopeGlob('src/xb.ts', both)).toBe(false);
    const mixed = 'src/**{/leaf,.ts}';
    expect(inScopeGlob('src/leaf', mixed)).toBe(true);
    expect(inScopeGlob('src/a/b/leaf', mixed)).toBe(true);
    expect(inScopeGlob('src/x.ts', mixed)).toBe(true);
    expect(inScopeGlob('src/a/x.ts', mixed)).toBe(false);
    expect(inScopeGlob('src/xleaf', mixed)).toBe(false);
    const nested = 'src/**{{/leaf,/twig},.ts}';
    expect(inScopeGlob('src/leaf', nested)).toBe(true);
    expect(inScopeGlob('src/a/b/twig', nested)).toBe(true);
    expect(inScopeGlob('src/x.ts', nested)).toBe(true);
    expect(inScopeGlob('src/a/x.ts', nested)).toBe(false);
    expect(inScopeGlob('src/xleaf', nested)).toBe(false);
    const empty = 'src/**{,suffix}/leaf';
    expect(inScopeGlob('src/leaf', empty)).toBe(true);
    expect(inScopeGlob('src/a/b/leaf', empty)).toBe(true);
    expect(inScopeGlob('src/asuffix/leaf', empty)).toBe(true);
    expect(inScopeGlob('src/a/leaf2', empty)).toBe(false);
    const chain = `src/**${'{,}'.repeat(20_000)}/leaf`;
    expect(inScopeGlob('src/a/b/leaf', chain)).toBe(true);
    expect(inScopeGlob('src/leaf', chain)).toBe(true);
    expect(inScopeGlob('src/a/leaf2', chain)).toBe(false);
    const stars = `${'{**,/a,}'.repeat(3000)}/leaf`;
    expect(inScopeGlob('leaf', stars)).toBe(true);
    expect(inScopeGlob('x/y/leaf', stars)).toBe(true);
    expect(inScopeGlob('x/leaf2', stars)).toBe(false);
    const mixedStart = '{api/,ui}**/leaf';
    expect(inScopeGlob('api/a/b/leaf', mixedStart)).toBe(true);
    expect(inScopeGlob('api/leaf', mixedStart)).toBe(true);
    expect(inScopeGlob('uix/leaf', mixedStart)).toBe(true);
    expect(inScopeGlob('ui/a/leaf', mixedStart)).toBe(false);
    expect(inScopeGlob('src/a/x.ts', 'src/{a,[}]}/x.ts')).toBe(true);
    expect(inScopeGlob('src/}/x.ts', 'src/{a,[}]}/x.ts')).toBe(true);
    expect(inScopeGlob('src/b/x.ts', 'src/{a,[}]}/x.ts')).toBe(false);
  });

  it('answers exactly and at once for globs built to make a matcher stall or overflow its stack', () => {
    expect(inScopeGlob(`${'a'.repeat(200)}.ts`, `${'a*'.repeat(40)}b`)).toBe(false);
    expect(inScopeGlob('a/'.repeat(60) + 'x.ts', '**/**/**/**/**/**/**/**/y.ts')).toBe(false);
    const manyBraces = '{a,b}'.repeat(30);
    expect(inScopeGlob('anything/at/all.ts', manyBraces)).toBe(false);
    expect(inScopeGlob('ab'.repeat(15), manyBraces)).toBe(true);
    const deep = `${'{a,'.repeat(5000)}z${'}'.repeat(5000)}`;
    expect(inScopeGlob('z', deep)).toBe(true);
    expect(inScopeGlob('q', deep)).toBe(false);
    expect(inScopeGlob('src/y.ts', `${'**/'.repeat(5000)}x.ts`)).toBe(false);
    expect(inScopeGlob('src/x.ts', `${'**/'.repeat(5000)}x.ts`)).toBe(true);
    expect(inScopeGlob('x.ts', `${'**/'.repeat(5000)}x.ts`)).toBe(true);
    const wide = `{${Array.from({ length: 150_000 }, (_, i) => `d${i}`).join(',')}}/x.ts`;
    expect(inScopeGlob('d149999/x.ts', wide)).toBe(true);
    expect(inScopeGlob('d150000/x.ts', wide)).toBe(false);
    const globstars = `src/{${'**,'.repeat(50_000)}api}/x.ts`;
    expect(inScopeGlob('src/p/q/x.ts', globstars)).toBe(true);
    expect(inScopeGlob('src/x.ts', globstars)).toBe(true);
    expect(inScopeGlob('src/px.ts', globstars)).toBe(false);
    const inside = Array.from({ length: 200 }, (_, i) => `src/p${i}/q/x.ts`);
    const outside = Array.from({ length: 200 }, (_, i) => `lib/p${i}/q/x.ts`);
    const classifyStarted = Date.now();
    expect(outOfScope([...inside, ...outside], [globstars])).toEqual(outside);
    expect(Date.now() - classifyStarted).toBeLessThan(20_000);
    const wideTails = `{${'**,'.repeat(20_000)}api}{${Array.from({ length: 20_000 }, (_, i) => `/d${i}`).join(',')}}`;
    expect(inScopeGlob('p/q/d19999', wideTails)).toBe(true);
    expect(inScopeGlob('p/q/e', wideTails)).toBe(false);
  }, 30_000);

  it('compiles a long run of unclosed brackets in linear time', () => {
    const started = Date.now();
    expect(inScopeGlob('x', '['.repeat(100_000))).toBe(false);
    expect(inScopeGlob('['.repeat(100_000), '['.repeat(100_000))).toBe(true);
    expect(Date.now() - started).toBeLessThan(3000);
  });
});
