/**
 * Matching a changed file against a task's declared scope. See specs/scheduling-policy "Scope glob matching".
 */

function expandBraces(glob: string): string[] {
  const open = glob.indexOf('{');
  if (open < 0) return [glob];
  let depth = 0;
  const cuts: number[] = [];
  for (let i = open; i < glob.length; i++) {
    const ch = glob[i];
    if (ch === '{') depth++;
    else if (ch === ',' && depth === 1) cuts.push(i);
    else if (ch === '}' && --depth === 0) {
      const head = glob.slice(0, open);
      const tail = glob.slice(i + 1);
      const bounds = [open, ...cuts, i];
      const alternatives = bounds.slice(0, -1).map((from, k) => glob.slice(from + 1, bounds[k + 1]));
      return alternatives.flatMap((alt) => expandBraces(`${head}${alt}${tail}`));
    }
  }
  return [glob];
}

function segmentPattern(segment: string): string {
  let out = '';
  for (const ch of segment) {
    if (ch === '*') out += '[^/]*';
    else if (ch === '?') out += '[^/]';
    else out += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return out;
}

// INVARIANT: a match on a directory covers the files beneath it.
const BENEATH_DIRECTORY = '(?:/.*)?';

function toRegExp(glob: string): RegExp {
  const segments = (glob.startsWith('./') ? glob.slice(2) : glob).split('/').filter((s) => s !== '' && s !== '.');
  let source = '';
  segments.forEach((segment, i) => {
    const last = i === segments.length - 1;
    if (segment === '**') source += last ? '.*' : '(?:[^/]+/)*';
    else source += segmentPattern(segment) + (last ? '' : '/');
  });
  return new RegExp(`^${source}${BENEATH_DIRECTORY}$`);
}

/** Whether `file`, a path relative to the repository root, lies in `glob`: it matches, or sits beneath a directory the glob matches. */
export function inScopeGlob(file: string, glob: string): boolean {
  return expandBraces(glob).some((g) => toRegExp(g).test(file));
}

/** The files that match no glob of `scope`, in the given order. An absent scope constrains nothing. */
export function outOfScope(files: readonly string[], scope: readonly string[] | undefined): string[] {
  if (!scope) return [];
  return files.filter((f) => !scope.some((g) => inScopeGlob(f, g)));
}
