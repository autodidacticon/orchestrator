/**
 * #286: a held job's ref is the only thing keeping its verified commit reachable, so it goes only after the decision that
 * ended the job is durable (state-backend "durability before effects"). See specs/integration-pipeline "Protected paths hold a green job".
 */
import { describe, expect, it } from 'vitest';
import { sweepHeldRefs } from '../../src/loop/schedule.js';
import type { VerifierJob } from '../../src/state/store.js';

type Keep = (jobId: string) => boolean | Promise<boolean>;

function sweepOver(rows: Record<string, Pick<VerifierJob, 'status' | 'applied'>>) {
  let durable!: () => void;
  const waitDurable = new Promise<void>((resolve) => (durable = resolve));
  const decisions: Record<string, Promise<boolean>> = {};
  const run = sweepHeldRefs({
    store: { getJob: (id: string) => rows[id] } as never,
    verifier: {
      sweepHeld: async (keep: Keep) => {
        for (const id of Object.keys(rows)) decisions[id] = Promise.resolve(keep(id));
        await Promise.all(Object.values(decisions));
      },
    } as never,
    log: { warn: () => undefined } as never,
    waitDurable: () => waitDurable,
  });
  return { decisions, durable, run };
}

const settled = async (p: Promise<unknown>) => (await Promise.race([p.then(() => true), new Promise((r) => setTimeout(() => r(false), 100))])) as boolean;

describe('sweepHeldRefs', () => {
  it('keeps the ref of a job that ended until the batch that ended it is durable, then lets it go', async () => {
    const { decisions, durable, run } = sweepOver({ rejected: { status: 'failed', applied: false } });
    expect(await settled(decisions['rejected']!)).toBe(false);
    durable();
    await run;
    expect(await decisions['rejected']).toBe(false);
  });

  it('keeps the ref of a job still held or queued without waiting for durability', async () => {
    const { decisions, run } = sweepOver({ waiting: { status: 'held', applied: false }, accepted: { status: 'queued', applied: false } });
    await run;
    expect(await decisions['waiting']).toBe(true);
    expect(await decisions['accepted']).toBe(true);
  });
});
