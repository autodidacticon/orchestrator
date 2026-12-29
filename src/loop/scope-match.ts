/**
 * Matching a changed file against a task's declared scope. See specs/scheduling-policy "Scope glob matching".
 * Matching runs before a job's published row is written, so its work is bounded: brace expansion stops at
 * MAX_ALTERNATIVES results, and segments are matched without backtracking into regular expressions.
 */

const MAX_ALTERNATIVES = 128;

class TooManyAlternatives extends Error {}

function expandBraces(glob: string, budget: { left: number }): string[] {
  const open = glob.indexOf('{');
  if (open < 0) {
    if (--budget.left < 0) throw new TooManyAlternatives();
    return [glob];
  }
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
      return bounds.slice(0, -1).flatMap((from, k) => expandBraces(`${head}${glob.slice(from + 1, bounds[k + 1])}${tail}`, budget));
    }
  }
  if (--budget.left < 0) throw new TooManyAlternatives();
  return [glob];
}

type Token = { kind: 'star' } | { kind: 'any' } | { kind: 'char'; c: string } | { kind: 'class'; negate: boolean; members: string[]; ranges: Array<[string, string]> };

function tokenize(segment: string): Token[] {
  const tokens: Token[] = [];
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i] as string;
    if (ch === '*') tokens.push({ kind: 'star' });
    else if (ch === '?') tokens.push({ kind: 'any' });
    else if (ch === '[') {
      let j = i + 1;
      const negate = segment[j] === '!' || segment[j] === '^';
      if (negate) j++;
      const first = j;
      while (j < segment.length && (segment[j] !== ']' || j === first)) j++;
      if (j >= segment.length) {
        tokens.push({ kind: 'char', c: ch });
        continue;
      }
      const members: string[] = [];
      const ranges: Array<[string, string]> = [];
      for (let k = first; k < j; k++) {
        if (segment[k + 1] === '-' && k + 2 < j) {
          ranges.push([segment[k] as string, segment[k + 2] as string]);
          k += 2;
        } else members.push(segment[k] as string);
      }
      tokens.push({ kind: 'class', negate, members, ranges });
      i = j;
    } else tokens.push({ kind: 'char', c: ch });
  }
  return tokens;
}

function matchesOne(token: Token, c: string): boolean {
  if (token.kind === 'any') return true;
  if (token.kind === 'char') return token.c === c;
  if (token.kind !== 'class') return false;
  const inClass = token.members.includes(c) || token.ranges.some(([lo, hi]) => c >= lo && c <= hi);
  return inClass !== token.negate;
}

function segmentMatches(tokens: readonly Token[], text: string): boolean {
  let t = 0;
  let s = 0;
  let starAt = -1;
  let resume = 0;
  while (s < text.length) {
    const token = tokens[t];
    if (token?.kind === 'star') {
      starAt = t++;
      resume = s;
    } else if (token && matchesOne(token, text[s] as string)) {
      t++;
      s++;
    } else if (starAt >= 0) {
      t = starAt + 1;
      s = ++resume;
    } else return false;
  }
  while (tokens[t]?.kind === 'star') t++;
  return t === tokens.length;
}

function globSegments(glob: string): string[] {
  return (glob.startsWith('./') ? glob.slice(2) : glob).split('/').filter((s) => s !== '' && s !== '.');
}

function pathMatches(glob: string[], path: string[]): boolean {
  const tokens = glob.map((g) => (g === '**' ? undefined : tokenize(g)));
  const memo = new Map<number, boolean>();
  const walk = (gi: number, pi: number): boolean => {
    // INVARIANT: a glob that is used up matches the rest of the path, so a directory covers the files beneath it.
    if (gi === glob.length) return true;
    const key = gi * (path.length + 1) + pi;
    const known = memo.get(key);
    if (known !== undefined) return known;
    const tok = tokens[gi];
    let result = false;
    if (!tok) {
      for (let k = pi; k <= path.length && !result; k++) result = walk(gi + 1, k);
    } else if (pi < path.length) {
      result = segmentMatches(tok, path[pi] as string) && walk(gi + 1, pi + 1);
    }
    memo.set(key, result);
    return result;
  };
  return walk(0, 0);
}

/**
 * Whether `file`, a path relative to the repository root, lies in `glob`. A glob with more than MAX_ALTERNATIVES
 * brace alternatives is too costly to judge and matches every file, so it never produces a report.
 */
export function inScopeGlob(file: string, glob: string): boolean {
  let alternatives: string[];
  try {
    alternatives = expandBraces(glob, { left: MAX_ALTERNATIVES });
  } catch (err) {
    if (err instanceof TooManyAlternatives) return true;
    throw err;
  }
  const segments = file.split('/');
  return alternatives.some((g) => pathMatches(globSegments(g), segments));
}

/** The files that match no glob of `scope`, in the given order. An absent scope constrains nothing. */
export function outOfScope(files: readonly string[], scope: readonly string[] | undefined): string[] {
  if (!scope) return [];
  return files.filter((f) => !scope.some((g) => inScopeGlob(f, g)));
}
