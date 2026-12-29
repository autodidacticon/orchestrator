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

interface Class {
  test: (c: string) => boolean;
  end: number;
}

/** The classes of `glob` that close within their segment, by the index of their `[`; an unclosed `[` is an ordinary character. One backward pass finds every closing bracket. */
function classesOf(glob: string): Map<number, Class> {
  const nextClose = new Array<number>(glob.length + 1).fill(-1);
  for (let i = glob.length - 1; i >= 0; i--) nextClose[i] = glob[i] === ']' ? i : glob[i] === '/' ? -1 : (nextClose[i + 1] as number);
  const found = new Map<number, Class>();
  for (let at = 0; at < glob.length; at++) {
    if (glob[at] !== '[') continue;
    const negate = glob[at + 1] === '!' || glob[at + 1] === '^';
    const first = at + 1 + (negate ? 1 : 0);
    const close = nextClose[glob[first] === ']' ? first + 1 : first] as number;
    if (close < 0) continue;
    const members: string[] = [];
    const ranges: Array<[string, string]> = [];
    for (let k = first; k < close; k++) {
      if (glob[k + 1] === '-' && k + 2 < close) {
        ranges.push([glob[k] as string, glob[k + 2] as string]);
        k += 2;
      } else members.push(glob[k] as string);
    }
    found.set(at, { test: (c) => c !== '/' && (members.includes(c) || ranges.some(([lo, hi]) => c >= lo && c <= hi)) !== negate, end: close + 1 });
    at = close;
  }
  return found;
}

interface Braces {
  /** The closing index of each `{` that pairs with a `}` outside any class; an unpaired brace is an ordinary character. */
  pairs: Map<number, number>;
  /** The `{` that each top-level `,` and each paired `}` belongs to. */
  groupOf: Map<number, number>;
  /** Where each alternative of a group begins, by the group's `{`. */
  alts: Map<number, number[]>;
}

function bracesOf(glob: string, classes: Map<number, Class>): Braces {
  const open: number[] = [];
  const pairs = new Map<number, number>();
  for (let i = 0; i < glob.length; i++) {
    const cls = classes.get(i);
    if (cls) i = cls.end - 1;
    else if (glob[i] === '{') open.push(i);
    else if (glob[i] === '}' && open.length) pairs.set(open.pop() as number, i);
  }
  const groupOf = new Map<number, number>();
  const alts = new Map<number, number[]>();
  const stack: number[] = [];
  for (let i = 0; i < glob.length; i++) {
    const cls = classes.get(i);
    const top = stack[stack.length - 1];
    if (cls) i = cls.end - 1;
    else if (pairs.has(i)) {
      stack.push(i);
      alts.set(i, [i + 1]);
    } else if (top !== undefined && glob[i] === ',') {
      groupOf.set(i, top);
      (alts.get(top) as number[]).push(i + 1);
    } else if (top !== undefined && glob[i] === '}' && pairs.get(top) === i) {
      groupOf.set(i, top);
      stack.pop();
    }
  }
  return { pairs, groupOf, alts };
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
  const classes = classesOf(glob);
  const { pairs, groupOf, alts } = bracesOf(glob, classes);
  const frames: Array<{ entry: number; join: number }> = [];
  const start = add();
  let cur = start;
  const step = (test: (c: string) => boolean): number => {
    const next = add();
    (edges[cur] as Edge[]).push({ test, to: next });
    cur = next;
    return next;
  };
  /** An alternative that ends in a shared directory state leads to its group's join once, however many alternatives share it. */
  const leadTo = (from: number, to: number): void => {
    const out = eps[from] as number[];
    if (out[out.length - 1] !== to) out.push(to);
  };
  const loop = (test: (c: string) => boolean): void => {
    const next = add();
    (eps[cur] as number[]).push(next);
    (edges[next] as Edge[]).push({ test, to: next });
    cur = next;
  };

  const endsWithSlash = (open: number): boolean => {
    const starts = alts.get(open) as number[];
    return starts.every((a, k) => {
      const end = k + 1 < starts.length ? (starts[k + 1] as number) - 1 : (pairs.get(open) as number);
      return end > a && glob[end - 1] === '/';
    });
  };
  const sharedDirectories = new Map<string, { first: number; end: number }>();
  const startMemo = new Map<number, boolean>();
  /** Whether a segment begins at `at`, looking out through the brace groups that begin there. Each answer is kept, so every position is resolved once. */
  const segmentStart = (at: number): boolean => {
    const chain: number[] = [];
    let pos = at;
    let answer = false;
    for (;;) {
      const known = startMemo.get(pos);
      if (known !== undefined) {
        answer = known;
        break;
      }
      chain.push(pos);
      if (pos === 0 || glob[pos - 1] === '/') {
        answer = true;
        break;
      }
      if (glob[pos - 1] === '}' && groupOf.has(pos - 1)) {
        answer = endsWithSlash(groupOf.get(pos - 1) as number);
        break;
      }
      if (glob[pos - 1] === '{' && pairs.has(pos - 1)) pos -= 1;
      else if (glob[pos - 1] === ',' && groupOf.has(pos - 1)) pos = groupOf.get(pos - 1) as number;
      else break;
    }
    for (const c of chain) startMemo.set(c, answer);
    return answer;
  };

  /** The `/` that follows a `**` ending its alternative is optional, since `**` may match no directory: that `/` is skipped through a hub state that every such `**` leads to. */
  const hubsAt = new Map<number, number[]>();
  const slashHubs = new Map<number, number>();
  const groupHubs = new Map<number, number | null>();
  const hubAt = (slashIndex: number): number => {
    const hub = add();
    hubsAt.set(slashIndex, [...(hubsAt.get(slashIndex) ?? []), hub]);
    return hub;
  };
  const hubForSlash = (k: number): number => {
    let hub = slashHubs.get(k);
    if (hub === undefined) slashHubs.set(k, (hub = hubAt(k)));
    return hub;
  };
  const hubForGroup = (open: number): number | null => {
    if (groupHubs.has(open)) return groupHubs.get(open) as number | null;
    const starts = alts.get(open) as number[];
    const hub = starts.every((a) => glob[a] === '/') ? add() : null;
    if (hub !== null) for (const a of starts) hubsAt.set(a, [...(hubsAt.get(a) ?? []), hub]);
    groupHubs.set(open, hub);
    return hub;
  };
  type Boundary = 'end' | 'none' | number;
  const boundaryMemo = new Map<number, Boundary>();
  /** What follows a segment that ends at `from`, looking out through the brace groups that close there: the glob's end, a `/` (by its hub), or more of the segment. */
  const boundaryAt = (from: number): Boundary => {
    const chain: number[] = [];
    let j = from;
    let result: Boundary = 'none';
    for (;;) {
      const known = boundaryMemo.get(j);
      if (known !== undefined) {
        result = known;
        break;
      }
      chain.push(j);
      if (j >= glob.length) {
        result = 'end';
        break;
      }
      if (glob[j] === '/') {
        result = hubForSlash(j);
        break;
      }
      const group = groupOf.get(j);
      if (group !== undefined) j = (pairs.get(group) as number) + 1;
      else {
        result = pairs.has(j) ? (hubForGroup(j) ?? 'none') : 'none';
        break;
      }
    }
    for (const c of chain) boundaryMemo.set(c, result);
    return result;
  };

  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i] as string;
    const top = frames[frames.length - 1];
    const cls = classes.get(i);
    const boundary = ch === '*' && glob[i + 1] === '*' && segmentStart(i) ? boundaryAt(i + 2) : 'none';
    if (cls) {
      step(cls.test);
      i = cls.end - 1;
    } else if (boundary !== 'none') {
      if (glob[i + 2] === '/') {
        const gate = add();
        const inside = add();
        (eps[cur] as number[]).push(gate);
        (eps[gate] as number[]).push(inside);
        (edges[inside] as Edge[]).push({ test: notSlash, to: inside }, { test: slash, to: gate });
        cur = gate;
        i += 2;
      } else if (boundary === 'end') {
        loop(anyChar);
        i += 1;
      } else {
        const key = `${boundary}:${top?.join}`;
        let directories = sharedDirectories.get(key);
        if (!directories) {
          const first = add();
          const inner = add();
          const separator = add();
          const end = add();
          (edges[first] as Edge[]).push({ test: notSlash, to: inner });
          (edges[inner] as Edge[]).push({ test: notSlash, to: inner }, { test: slash, to: separator });
          (edges[separator] as Edge[]).push({ test: notSlash, to: inner });
          (eps[inner] as number[]).push(end);
          sharedDirectories.set(key, (directories = { first, end }));
        }
        (eps[cur] as number[]).push(directories.first, boundary);
        cur = directories.end;
        i += 1;
      }
    } else if (ch === '*') loop(notSlash);
    else if (ch === '?') step(notSlash);
    else if (pairs.has(i)) {
      const join = add();
      frames.push({ entry: cur, join });
      const alt = add();
      (eps[cur] as number[]).push(alt);
      cur = alt;
    } else if (top && ch === '}' && groupOf.has(i)) {
      leadTo(cur, top.join);
      cur = top.join;
      frames.pop();
    } else if (top && ch === ',' && groupOf.has(i)) {
      const alt = add();
      (eps[top.entry] as number[]).push(alt);
      leadTo(cur, top.join);
      cur = alt;
    } else {
      const next = step((c) => c === ch);
      for (const hub of hubsAt.get(i) ?? []) (eps[hub] as number[]).push(next);
    }
  }
  return { eps, edges, start, accept: cur };
}

function closure(a: Automaton, seeds: Iterable<number>): Set<number> {
  const seen = new Set<number>();
  const pending = [...seeds];
  for (let s = pending.pop(); s !== undefined; s = pending.pop()) {
    if (seen.has(s)) continue;
    seen.add(s);
    for (const next of a.eps[s] as number[]) pending.push(next);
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
