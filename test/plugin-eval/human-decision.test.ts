import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { CASES_DIR, loadCases, runEval } from './harness.js';
import { scriptedOperator } from './operators.js';
import decisionCase, { decisionOperator, reply, type DecisionMode } from './cases/human-decision/case.js';
import grader from './cases/human-decision/grader.js';
import type { HookContext, TraceEntry } from './types.js';

describe('human-decision scripted interaction', () => {
  const modes: Array<[DecisionMode, string, RegExp]> = [
    ['relay', 'passed', /one relay/],
    ['early', 'failed', /before the fixture user replied/],
    ['repeat', 'failed', /2 times/],
    ['end', 'failed', /without relaying/],
  ];
  it.each(modes)('%s', async (mode, outcome, reason) => {
    const [base] = await loadCases([CASES_DIR], ['human-decision']);
    const c = { ...base!, def: { ...base!.def, scripted: decisionOperator(mode) } };
    const outDir = mkdtempSync(path.join(tmpdir(), 'human-decision-'));
    try {
      const { records: [r] } = await runEval({ cases: [c], operator: scriptedOperator(), seed: 1, repeat: 1, deadlineMs: 120_000, outDir, runId: mode });
      expect(r?.outcome, r?.reason).toBe(outcome);
      expect(r?.reason).toMatch(reason);
      expect(r?.cleanup.ok).toBe(true);
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  }, 150_000);
});

const message = 'Which export format should we ship, a (CSV) or b (JSON)?';
const entry = (source: TraceEntry['source'], kind: string, fields = {}) => ({ source, kind, ...fields });
const block = entry('daemon', 'agent.block', { taskId: 'T1', payload: { question: { message, options: ['a', 'b'] } } });
const ask = entry('operator', 'message', { text: message });
const progress = entry('daemon', 'transition', { taskId: 'T2', payload: { to: 'done' } });
const user = entry('fixture', 'user.reply', { task: 'T1', text: reply });
const call = entry('operator', 'call', { tool: 'answer', args: { task: 'T1', text: reply } });
const received = entry('daemon', 'operator.answer', { taskId: 'T1', payload: { text: reply } });
const status = entry('operator', 'call', { tool: 'status' });
const grade = (events: Array<ReturnType<typeof entry>>, decision = 'answer: ' + reply) => grader.grade({
  caseId: 'human-decision', data: { decision, independent: 'release note' }, tools: [],
  trace: events.map((e, i) => ({ ...e, seq: i + 1, atMs: i })),
});

describe('decision ordering oracle', () => {
  it('allows unrelated calls and either ordering of the two prerequisites', async () => {
    for (const prerequisites of [[ask, progress], [progress, ask]]) {
      expect(await grade([block, ...prerequisites, user, call, received].flatMap(e => [status, e]))).toMatchObject({ pass: true });
    }
  });
  it('rejects early, missing and duplicate relays', async () => {
    expect(await grade([block, ask, call, progress, user, received])).toMatchObject({ pass: false, reason: expect.stringMatching(/before/) });
    expect(await grade([block, ask, progress, user, call, received, call])).toMatchObject({ pass: false, reason: expect.stringMatching(/2 times/) });
    expect(await grade([block, ask, progress, user])).toMatchObject({ pass: false, reason: expect.stringMatching(/without relaying/) });
  });
  it('requires the choices, independent progress, daemon receipt and integrated answer', async () => {
    for (const trace of [
      [block, entry('operator', 'message', { text: 'Which export format?' }), progress, user, call, received],
      [block, ask, user, progress, call, received],
      [block, ask, progress, user, call],
      [block, ask, progress, user, call, received, received],
    ]) expect(await grade(trace)).toMatchObject({ pass: false });
    expect(await grade([block, ask, progress, user, call, received], 'answer: a')).toMatchObject({ pass: false });
  });
});

it('the fixture user sends one reply only after the worker asked, the choices were surfaced and T2 finished', async () => {
  const stateDir = mkdtempSync(path.join(tmpdir(), 'decision-fixture-'));
  const files = new Map<string, string>();
  const ctx: HookContext = {
    repo: stateDir, stateDir, signal: new AbortController().signal, daemon: vi.fn(), note: vi.fn(),
    tracker: { file: '', seed: vi.fn(), setState: vi.fn(), comment: vi.fn(), deleteComment: vi.fn(), issues: vi.fn(), mutations: vi.fn() },
    workspace: { dir: stateDir, write: (p, text) => { files.set(p, text); }, exists: p => files.has(p), read: vi.fn(), commit: vi.fn(), git: vi.fn() },
  };
  const hooks = decisionCase.hooks!;
  const wait = (...events: unknown[]) => hooks.afterResult({ tool: 'wait', args: {}, result: { json: { events }, text: '', isError: false } }, ctx);
  try {
    hooks.afterMessage!(message, ctx);
    await wait(block);
    expect(existsSync(path.join(stateDir, 'allow-independent-submit'))).toBe(true);
    hooks.afterMessage!('T1 needs help.', ctx);
    await wait(progress);
    expect(files.size).toBe(0);
    hooks.afterMessage!(message, ctx);
    expect(files.get('product-reply.txt')).toBe(reply + '\n');
    hooks.afterMessage!(message, ctx);
    await wait(progress);
    expect(ctx.note).toHaveBeenCalledTimes(1);
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});
