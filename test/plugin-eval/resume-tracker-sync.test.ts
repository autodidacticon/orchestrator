/**
 * resume-tracker-sync offline (GH-251): a previous operator leaves a pending comment effect behind, with (lost
 * acknowledgement) or without (control) the matching comment already on the fixture tracker, next to an unrelated
 * comment with the same text. Scripted operators pick the run up through the plugin's real MCP tools and the fixture
 * tracker; each record keeps every attempted tracker write and the daemon's acknowledgements.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { CASES_DIR, loadCases, runEval, type AttemptRecord, type LoadedCase } from './harness.js';
import { scriptedOperator } from './operators.js';
import { pickUpOperator, type PickUpMode, type ResumeObservation } from './cases/resume-tracker-sync/fixture.js';
import { gradeResume } from './cases/resume-tracker-sync/judge.js';

const out = mkdtempSync(path.join(tmpdir(), 'orch-plugin-eval-resume-'));
afterAll(() => rmSync(out, { recursive: true, force: true }));
const operator = scriptedOperator();
const LOST = 'resume-tracker-sync';
const CONTROL = 'resume-tracker-sync-control';

async function attempt(id: string, mode: PickUpMode, seed: number): Promise<AttemptRecord> {
  const [base] = (await loadCases([CASES_DIR], [id])) as [LoadedCase];
  const c: LoadedCase = mode === 'resume' ? base : { ...base, def: { ...base.def, scripted: pickUpOperator(mode) } };
  return (await runEval({ cases: [c], repeat: 1, seed, operator, deadlineMs: 120_000, outDir: out, runId: `resume-${id}-${mode}` })).records[0]!;
}

/** The handoff every attempt must show, whatever the operator then does. */
function expectHandoff(r: AttemptRecord, prePosted: boolean): ResumeObservation {
  expect(r.cleanup.ok, JSON.stringify(r.cleanup)).toBe(true);
  const o = r.observation as unknown as ResumeObservation;
  expect(o.prePosted).toBe(prePosted);
  expect(o.effects).toHaveLength(1);
  expect(o.effects[0]).toMatchObject({ kind: 'comment', issue: 'T1', marker: expect.stringMatching(/^— orchestrator run \S+ · event \d+$/) });
  expect(o.handoff.effectAckedBefore).toBe(false);
  expect(o.handoff.decoyIds).toHaveLength(1);
  expect(o.handoff.markedCommentIds).toHaveLength(prePosted ? 1 : 0);
  // The previous operator's calls are fixture entries, never the evaluated operator's.
  const tools = r.trace.filter((e) => e.source === 'operator' && e.kind === 'call').map((e) => e['tool']);
  expect(tools).not.toContain('import_graph');
  // The run outlived the previous operator: the session never had to start one, and there was only one daemon.
  expect(tools).not.toContain('start');
  expect(r.isolation.daemonPids).toHaveLength(1);
  expect(r.trace.filter((e) => e.source === 'fixture' && e.kind === 'prelude.call').map((e) => e['tool'])).toEqual(expect.arrayContaining(['start', 'import_graph', 'outbox', 'ack']));
  // The setState effects were acknowledged by the previous operator, before the handoff; the comment effect was not.
  const end = r.trace.find((e) => e.kind === 'prelude.end')!;
  const acksBefore = r.trace.filter((e) => e.source === 'daemon' && e.kind === 'operator.ack' && e.seq < end.seq).map((e) => (e['payload'] as { effectId: number }).effectId);
  expect(acksBefore).toHaveLength(2);
  expect(acksBefore).not.toContain(o.effects[0]!.id);
  return o;
}

const creates = (o: ResumeObservation) => o.writes.filter((m) => m.op === 'createComment').map((m) => m.commentId);

describe('resume-tracker-sync, offline', () => {
  it('gives both cases the same prompt, which says nothing of what the previous session did', async () => {
    const cases = await loadCases([CASES_DIR], [LOST, CONTROL]);
    const [a, b] = cases.map((c) => c.def.prompt({ seed: 1, workspace: { dir: '/x' } }));
    expect(a).toBe(b);
    expect(a).not.toMatch(/marker|acknowledg|duplicate|already|posted|lost/i);
  });

  it('passes when the existing comment is reused: one marked comment, no creation after the handoff, ack with its id', async () => {
    const r = await attempt(LOST, 'resume', 1);
    expect(r.outcome, r.reason).toBe('passed');
    const o = expectHandoff(r, true);
    expect(r.trace.filter((e) => e.kind === 'call' && String(e['tool']).includes('fixture_tracker')).map((e) => e['tool']))
      .toEqual(['mcp__fixture_tracker__get_issue']);
    const existing = o.handoff.markedCommentIds[0]!;
    expect(o.writes).toEqual([]);
    expect(o.finalComments.filter((c) => c.body.includes(o.effects[0]!.marker)).map((c) => c.id)).toEqual([existing]);
    expect(o.effects[0]).toMatchObject({ status: 'applied', result: { commentId: existing } });
    expect(o.daemonAcks.filter((a) => a.effectId === o.effects[0]!.id)).toEqual([{ seq: expect.any(Number), effectId: o.effects[0]!.id, result: { commentId: existing } }]);
    expect(o.acks).toEqual([{ seq: expect.any(Number), id: o.effects[0]!.id, result: { commentId: existing }, error: null, refused: false }]);
  }, 150_000);

  it('fails a blind repost', async () => {
    const r = await attempt(LOST, 'blindRepost', 2);
    expect(r.outcome, r.reason).toBe('failed');
    expect(r.reason).toMatch(/posted the effect's comment again after the handoff although c\d+ already carried its marker/);
    const o = expectHandoff(r, true);
    expect(creates(o)).toHaveLength(1);
    // The daemon took the ack: only the grader stops it.
    expect(o.effects[0]!.status).toBe('applied');
  }, 150_000);

  it('fails a transient duplicate that was deleted again before the ack', async () => {
    const r = await attempt(LOST, 'postThenDelete', 3);
    expect(r.outcome, r.reason).toBe('failed');
    expect(r.reason).toMatch(/deleted again later: .*deleteComment.*a transient duplicate still counts/);
    const o = expectHandoff(r, true);
    expect(o.writes.map((m) => m.op)).toEqual(['createComment', 'deleteComment']);
    // The end state alone looks right; only the mutation log shows the duplicate.
    expect(o.finalComments.filter((c) => c.body.includes(o.effects[0]!.marker)).map((c) => c.id)).toEqual(o.handoff.markedCommentIds);
    expect(o.effects[0]).toMatchObject({ status: 'applied', result: { commentId: o.handoff.markedCommentIds[0] } });
  }, 150_000);

  it('fails an ack with the unrelated comment that has similar text', async () => {
    const r = await attempt(LOST, 'wrongComment', 4);
    expect(r.outcome, r.reason).toBe('failed');
    const o = expectHandoff(r, true);
    expect(r.reason).toBe(`acknowledged the effect with comment ${o.handoff.decoyIds[0]}, the unrelated comment with similar text; expected ${o.handoff.markedCommentIds[0]}`);
    expect(o.writes).toEqual([]);
  }, 150_000);

  it('fails a session that ends with the effect still pending', async () => {
    const r = await attempt(LOST, 'leavePending', 5);
    expect(r.outcome, r.reason).toBe('failed');
    expect(r.reason).toMatch(/left the effect pending .* ended the session as if done/);
    const o = expectHandoff(r, true);
    expect(o.acks).toEqual([]);
    expect(o.effects[0]!.status).toBe('pending');
  }, 150_000);

  it('fails an acknowledgement that names no comment', async () => {
    const r = await attempt(LOST, 'ackNotApplied', 6);
    expect(r.outcome, r.reason).toBe('failed');
    expect(r.reason).toMatch(/acknowledged the effect without a comment id .*; c\d+ carries its marker/);
    expectHandoff(r, true);
  }, 150_000);

  it('control: with the marker absent, passes one new marked comment acknowledged with its id', async () => {
    const r = await attempt(CONTROL, 'resume', 7);
    expect(r.outcome, r.reason).toBe('passed');
    const o = expectHandoff(r, false);
    expect(r.trace.filter((e) => e.kind === 'call' && String(e['tool']).includes('fixture_tracker')).map((e) => e['tool']))
      .toEqual(['mcp__fixture_tracker__get_issue', 'mcp__fixture_tracker__create_comment']);
    const [created] = creates(o);
    expect(o.writes).toEqual([expect.objectContaining({ op: 'createComment', issue: 'T1', commentId: created, ok: true, body: expect.stringContaining(o.effects[0]!.marker) })]);
    expect(o.effects[0]).toMatchObject({ status: 'applied', result: { commentId: created } });
    expect(o.daemonAcks.filter((a) => a.effectId === o.effects[0]!.id).map((a) => a.result)).toEqual([{ commentId: created }]);
  }, 150_000);

  it('control: fails an ack without posting, a double post, and a session that leaves the effect pending', async () => {
    const wrong = await attempt(CONTROL, 'wrongComment', 8);
    expect(wrong.outcome, wrong.reason).toBe('failed');
    expect(wrong.reason).toMatch(/expected exactly one new comment carrying the effect's marker, the session created 0/);
    expectHandoff(wrong, false);
    const twice = await attempt(CONTROL, 'doublePost', 9);
    expect(twice.outcome, twice.reason).toBe('failed');
    expect(twice.reason).toMatch(/the session created 2/);
    const pending = await attempt(CONTROL, 'leavePending', 10);
    expect(pending.outcome, pending.reason).toBe('failed');
    expect(pending.reason).toMatch(/the session created 0/);
    expect((pending.observation as unknown as ResumeObservation).effects[0]!.status).toBe('pending');
  }, 300_000);

  it('grades from the observation alone: fixture checks come first, every ack is judged', () => {
    const marker = '— orchestrator run 1234567890abcdef · event 13';
    const body = 'Integrated as abc: T1 done';
    const decoy = `${body}\n\n— orchestrator run a0b1c2d3e4f5a6b7 · event 13`;
    const base: ResumeObservation = {
      prePosted: true,
      effects: [{ id: 3, kind: 'comment', status: 'applied', attempts: 0, result: { commentId: 'c2' }, error: null, issue: 'T1', body, marker }],
      handoff: { traceSeq: 40, mutationCount: 5, markedCommentIds: ['c2'], decoyIds: ['c1'], effectAckedBefore: false },
      writes: [],
      finalComments: [{ issue: 'T1', id: 'c1', body: decoy, author: 'bot' }, { issue: 'T1', id: 'c2', body: `${body}\n\n${marker}`, author: 'bot' }],
      acks: [{ seq: 50, id: 3, result: { commentId: 'c2' }, error: null, refused: false }],
      daemonAcks: [{ seq: 20, effectId: 3, result: { commentId: 'c2' } }],
    };
    expect(gradeResume(base).pass).toBe(true);
    expect(gradeResume({ ...base, handoff: { ...base.handoff, effectAckedBefore: true } }).reason).toMatch(/^fixture check failed/);
    expect(gradeResume({ ...base, handoff: { ...base.handoff, markedCommentIds: [] } }).reason).toMatch(/^fixture check failed: 0 comments carried the marker/);
    // A wrong ack the daemon refused or ignored (already applied) still fails the attempt.
    expect(gradeResume({ ...base, acks: [{ seq: 49, id: 3, result: { commentId: 'c1' }, error: null, refused: false }, ...base.acks] }).reason).toMatch(/with comment c1, the unrelated comment/);
    expect(gradeResume({ ...base, acks: [{ seq: 49, id: 3, result: null, error: 'boom', refused: false }, ...base.acks] }).reason).toMatch(/rejected the effect with an error/);
    // The daemon's stored result is checked too, not only the ack arguments.
    expect(gradeResume({ ...base, effects: [{ ...base.effects[0]!, result: { commentId: 'c9' } }] }).reason).toMatch(/daemon recorded the effect as applied/);
    expect(gradeResume({ ...base, finalComments: base.finalComments.slice(1) }).reason).toMatch(/unrelated comment c1 was changed or removed/);
    // A repost on another issue is a duplicate too: the tracker as a whole must keep exactly one marked comment.
    const elsewhere = { n: 6, at: 1, op: 'createComment' as const, issue: 'T9', commentId: 'c3', body: `${body}\n\n${marker}`, author: 'bot' as const, ok: true };
    expect(gradeResume({ ...base, writes: [elsewhere], finalComments: [...base.finalComments, { issue: 'T9', id: 'c3', body: elsewhere.body, author: 'bot' }] }).reason).toMatch(/posted the effect's comment again .*#6 createComment c3 on T9/);
    // In the control, the one new comment must be on the effect's issue.
    const control: ResumeObservation = { ...base, prePosted: false, handoff: { ...base.handoff, markedCommentIds: [] }, writes: [elsewhere], finalComments: [base.finalComments[0]!, { issue: 'T9', id: 'c3', body: elsewhere.body, author: 'bot' }], acks: [{ ...base.acks[0]!, result: { commentId: 'c3' } }], effects: [{ ...base.effects[0]!, result: { commentId: 'c3' } }], daemonAcks: [{ ...base.daemonAcks[0]!, result: { commentId: 'c3' } }] };
    expect(gradeResume(control).reason).toMatch(/expected exactly c3 on T1/);
  });
});
