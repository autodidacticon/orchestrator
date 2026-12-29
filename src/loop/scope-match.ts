/**
 * Matching a changed file against a task's declared scope. See specs/scheduling-policy "Scope glob matching".
 * Matching runs before a job's published row is written, so its work is bounded and never recursive: a glob compiles
 * to an automaton of at most one state per glob character, and a path is matched by advancing a set of states one
 * character at a time. Brace alternatives are states of that automaton, not expanded strings.
 */

interface Edge {
  test: (c: string) => boolean;
  to: number;
}

interface Automaton {
  eps: number[][];
  edges: Edge[][];
  start: number;
  accept: number;
}

const notSlash = (c: string): boolean => c !== '/';
const anyChar = (): boolean => true;
const slash = (c: string): boolean => c === '/';

/** The test for a `[...]` class starting at `at`, with the index after it; undefined when the class is not closed within its segment. */
function parseClass(glob: string, at: number): { test: (c: string) => boolean; end: number } | undefined {
  let j = at + 1;
  const negate = glob[j] === '!' || glob[j] === '^';
  if (negate) j++;
  const first = j;
  while (j < glob.length && glob[j] !== '/' && (glob[j] !== ']' || j === first)) j++;
  if (glob[j] !== ']') return undefined;
  const members: string[] = [];
  const ranges: Array<[string, string]> = [];
  for (let k = first; k < j; k++) {
    if (glob[k + 1] === '-' && k + 2 < j) {
      ranges.push([glob[k] as string, glob[k + 2] as string]);
      k += 2;
    } else members.push(glob[k] as string);
  }
  const test = (c: string): boolean => c !== '/' && (members.includes(c) || ranges.some(([lo, hi]) => c >= lo && c <= hi)) !== negate;
  return { test, end: j + 1 };
}

/** The indices of the `{` and `}` that pair up; an unpaired brace is an ordinary character. */
function pairedBraces(glob: string): Set<number> {
  const open: number[] = [];
  const paired = new Set<number>();
  for (let i = 0; i < glob.length; i++) {
    if (glob[i] === '{') open.push(i);
    else if (glob[i] === '}' && open.length) {
      paired.add(open.pop() as number);
      paired.add(i);
    }
  }
  return paired;
}

/** A glob without leading `./`, `.` segments, doubled or trailing slashes; undefined when nothing is left, which names the repository root. */
function normalize(glob: string): string | undefined {
  const kept = glob.split('/').filter((s) => s !== '' && s !== '.');
  return kept.length ? kept.join('/') : undefined;
}

function compile(glob: string): Automaton {
  const eps: number[][] = [];
  const edges: Edge[][] = [];
  const add = (): number => {
    eps.push([]);
    edges.push([]);
    return eps.length - 1;
  };
  const braces = pairedBraces(glob);
  const frames: Array<{ entry: number; join: number }> = [];
  const start = add();
  let cur = start;
  const step = (test: (c: string) => boolean): void => {
    const next = add();
    (edges[cur] as Edge[]).push({ test, to: next });
    cur = next;
  };
  const loop = (test: (c: string) => boolean): void => {
    const next = add();
    (eps[cur] as number[]).push(next);
    (edges[next] as Edge[]).push({ test, to: next });
    cur = next;
  };
  const brace = (i: number, ch: string): boolean => glob[i] === ch && braces.has(i);
  const segmentStart = (i: number): boolean => i === 0 || glob[i - 1] === '/' || brace(i - 1, '{') || (glob[i - 1] === ',' && frames.length > 0);
  const segmentEnd = (i: number): boolean => i >= glob.length || glob[i] === '/' || brace(i, '}') || (glob[i] === ',' && frames.length > 0);

  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i] as string;
    const top = frames[frames.length - 1];
    if (ch === '*' && glob[i + 1] === '*' && segmentStart(i) && segmentEnd(i + 2)) {
      if (glob[i + 2] === '/') {
        const gate = add();
        const inside = add();
        (eps[cur] as number[]).push(gate);
        (eps[gate] as number[]).push(inside);
        (edges[inside] as Edge[]).push({ test: notSlash, to: inside }, { test: slash, to: gate });
        cur = gate;
        i += 2;
      } else {
        loop(anyChar);
        i += 1;
      }
    } else if (ch === '*') loop(notSlash);
    else if (ch === '?') step(notSlash);
    else if (ch === '[') {
      const cls = parseClass(glob, i);
      if (cls) {
        step(cls.test);
        i = cls.end - 1;
      } else step((c) => c === '[');
    } else if (brace(i, '{')) {
      const join = add();
      frames.push({ entry: cur, join });
      const alt = add();
      (eps[cur] as number[]).push(alt);
      cur = alt;
    } else if (top && brace(i, '}')) {
      (eps[cur] as number[]).push(top.join);
      cur = top.join;
      frames.pop();
    } else if (top && ch === ',') {
      (eps[cur] as number[]).push(top.join);
      const alt = add();
      (eps[top.entry] as number[]).push(alt);
      cur = alt;
    } else step((c) => c === ch);
  }
  return { eps, edges, start, accept: cur };
}

function closure(a: Automaton, seeds: Iterable<number>): Set<number> {
  const seen = new Set<number>();
  const pending = [...seeds];
  for (let s = pending.pop(); s !== undefined; s = pending.pop()) {
    if (seen.has(s)) continue;
    seen.add(s);
    pending.push(...(a.eps[s] as number[]));
  }
  return seen;
}

function matchesPath(a: Automaton, file: string): boolean {
  let states = closure(a, [a.start]);
  for (let i = 0; ; i++) {
    // INVARIANT: a glob that is used up at a directory boundary matches the rest of the path, so a directory covers the files beneath it.
    if ((i === file.length || file[i] === '/') && states.has(a.accept)) return true;
    if (i === file.length) return false;
    const next = new Set<number>();
    for (const s of states) for (const e of a.edges[s] as Edge[]) if (e.test(file[i] as string)) next.add(e.to);
    if (next.size === 0) return false;
    states = closure(a, next);
  }
}

/** A matcher for one scope glob, compiled once, over paths relative to the repository root. */
export function scopeGlob(glob: string): (file: string) => boolean {
  const normal = normalize(glob);
  if (normal === undefined) return () => true;
  const automaton = compile(normal);
  return (file) => matchesPath(automaton, file);
}

/** Whether `file`, a path relative to the repository root, lies in `glob`. */
export function inScopeGlob(file: string, glob: string): boolean {
  return scopeGlob(glob)(file);
}

/** The files that match no glob of `scope`, in the given order. An absent scope constrains nothing. */
export function outOfScope(files: readonly string[], scope: readonly string[] | undefined): string[] {
  if (!scope) return [];
  const matchers = scope.map(scopeGlob);
  return files.filter((f) => !matchers.some((m) => m(f)));
}
