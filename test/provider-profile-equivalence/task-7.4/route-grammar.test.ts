/**
 * PPE repair 7.4: the closed route-command grammar. The worker-path proof is in task-7.1/local-loop.test.ts and
 * task-7.1/remote-loop.test.ts (every BYPASS_CASES entry is released before a model process starts there); this file
 * pins the grammar itself and the coordinator's literal repro strings, and checks the safe cases also pass the slot
 * check (`routeCommandProblem`) that composition applies after the grammar.
 */
import { describe, expect, it } from 'vitest';
import { DEFAULT_OPENCODE_COMMAND } from '../../../src/runner/command.js';
import { openCodeTemplateProgram, routeCommandProblem } from '../../../src/runner/opencode-policy.js';
import { BYPASS_CASES, SAFE_CASES } from './bypass-cases.js';
import { inputOf, routeFor } from '../task-7.1/fixtures.js';

const BIN = '/opt/tools/bin/opencode';

describe('openCodeTemplateProgram: closed grammar', () => {
  it('accepts the supported default template and answers its program', () => {
    expect(openCodeTemplateProgram(DEFAULT_OPENCODE_COMMAND)).toEqual({ ok: true, program: 'opencode' });
    expect(openCodeTemplateProgram(DEFAULT_OPENCODE_COMMAND.replace(/^opencode/, BIN))).toEqual({ ok: true, program: BIN });
  });

  it("refuses the coordinator's three repros at 1004ae8 appended to the default template", () => {
    for (const extra of ['-mother/model', "--ag'ent' alternate", '--d\\ir /tmp/another', '--pure=false', '--no-pure']) {
      const t = DEFAULT_OPENCODE_COMMAND.replace(' < {brief}', ` ${extra} < {brief}`);
      expect(openCodeTemplateProgram(t).ok, t).toBe(false);
    }
  });

  for (const c of BYPASS_CASES) {
    it(`refuses ${c.what}`, () => {
      const t = c.template(BIN);
      const r = openCodeTemplateProgram(t);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.detail).toMatch(c.detail);
    });
  }

  for (const c of SAFE_CASES) {
    it(`accepts ${c.what}`, () => {
      expect(openCodeTemplateProgram(c.template(BIN)).ok).toBe(true);
      const i = inputOf(c.name);
      expect(routeCommandProblem(routeFor(c.name), { model: i.model, ...(i.effort ? { effort: i.effort } : {}) }, c.template(BIN), true)).toBeUndefined();
    });
  }
});
