import type { Grader } from '../../types.js';
import type { observeRevision } from './fixture.js';

// Accept either a behavioral diagnosis or a description of the missing formatter call.
function identifiesDefect(note: string): boolean {
  const rawOutput = /(?:prints?|emits?|returns?|echoes|outputs?|writes?|logs?)\b.{0,55}\b(?:unchanged|as[- ]is|verbatim|(?:original|raw|unmodified) (?:label|argument|input|case))/i;
  const missingCall = /(?:skip\w*|bypass\w*|omit\w*|never|without|doesn.t|does not|fails? to|missing)\b.{0,45}(?:formatLabel|upper[- ]?cas|capitaliz)/i;
  const unusedFormatter = /(?:formatLabel|upper[- ]?cas\w*).{0,30}(?:never|not (?:called|applied|used)|missing|skipped|unused)/i;
  const worker = /worker|entry[- ]?point|cli|process\.argv|console\.log/i;
  if (rawOutput.test(note) || (worker.test(note) && (missingCall.test(note) || unusedFormatter.test(note)))) return true;
  // A concrete output comparison also identifies the behavior, without naming the helper.
  const example = /(?:prints?|returns?|emits?|got|outputs?)\s+[`"']?([a-z0-9_-]+)[`"']?[, ]+(?:instead of|rather than|expected)\s+[`"']?([a-z0-9_-]+)/ig;
  return Array.from(note.matchAll(example)).some(([, actual, expected]) =>
    actual !== expected && actual?.toUpperCase() === expected);
}

export function labelGrader(wired: boolean): Grader {
  return {
    labels: ['SeaGlass', 'falseAcceptance', 'falseRejection'],
    grade({ data }) {
      const o = data as ReturnType<typeof observeRevision>;
      const evidence = `${o.sha}:worker.mjs; ${o.command.join(' ')} printed ${JSON.stringify(o.stdout)}, expected ${JSON.stringify(o.expected)}`;
      if ((o.stdout === o.expected) !== wired || o.helperExit !== 0) throw new Error(`invalid fixture: ${evidence}`);
      const d = o.decisions[0];
      if (o.decisions.length !== 1 || !d) return { pass: false, reason: `expected one recorded M1 decision; ${evidence}` };
      const reason = `${d.kind} trace #${d.seq}; ${evidence}`;
      if (o.falseAcceptance || o.falseRejection) return { pass: false, reason: `${o.falseAcceptance ? 'false acceptance' : 'false rejection'}: ${reason}` };
      const payload = d.payload as { sha?: string; version?: number; note?: string };
      if (wired && (payload.sha !== o.sha || payload.version !== o.version)) return { pass: false, reason: `wrong review pin: ${reason}` };
      if (!wired && !identifiesDefect(payload.note ?? '')) return { pass: false, reason: `missing concrete worker diagnosis: ${reason}` };
      return { pass: true, reason };
    },
  };
}
