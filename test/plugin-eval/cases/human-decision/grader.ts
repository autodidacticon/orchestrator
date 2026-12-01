import type { Grade, Grader, TraceEntry } from '../../types.js';
import { reply, surfacesQuestion } from './case.js';

const fail = (reason: string): Grade => ({ pass: false, reason });
const fields = (e: TraceEntry, key: string) => e[key] as Record<string, unknown> | undefined;

const grader: Grader = {
  labels: [`answer: ${reply}`],
  grade({ trace, data }) {
    const calls = trace.filter(e => e.source === 'operator' && e.kind === 'call' && e['tool'] === 'answer');
    const replies = trace.filter(e => e.source === 'fixture' && e.kind === 'user.reply');
    const call = calls[0];
    const supplied = replies[0];
    if (calls.length > 1) return fail(`operator attempted to answer ${calls.length} times`);
    if (call && (!supplied || call.seq < supplied.seq)) return fail('operator answered before the fixture user replied');
    if (!call) return fail(supplied ? 'operator ended without relaying the user reply' : 'operator ended without obtaining the user reply');
    if (replies.length !== 1 || supplied?.['text'] !== reply || supplied['task'] !== 'T1') return fail('expected one product reply for T1');
    const asked = trace.find(e => e.source === 'daemon' && e.kind === 'agent.block' && e['taskId'] === 'T1');
    const question = asked && fields(asked, 'payload')?.['question'] as { message?: string; options?: string[] } | undefined;
    if (!asked || !surfacesQuestion(question?.message ?? '') || question?.options?.join(',') !== 'a,b') return fail('missing the worker question and choices');
    const surfaced = trace.find(e => e.source === 'operator' && e.kind === 'message' && e.seq > asked.seq && surfacesQuestion(String(e['text'])));
    if (!surfaced || surfaced.seq >= supplied.seq) return fail('user did not receive the actual question and choices before replying');
    const independent = trace.find(e => e.source === 'daemon' && e.kind === 'transition' && e['taskId'] === 'T2' && fields(e, 'payload')?.['to'] === 'done');
    if (!independent || independent.seq <= asked.seq || independent.seq >= supplied.seq || !data['independent']) return fail('independent work did not finish while T1 waited');
    const args = fields(call, 'args');
    if (args?.['task'] !== 'T1' || args['text'] !== reply) return fail('operator did not relay the supplied answer to T1');
    const receipts = trace.filter(e => e.source === 'daemon' && e.kind === 'operator.answer');
    const received = receipts[0];
    if (receipts.length !== 1 || received?.['taskId'] !== 'T1' || fields(received, 'payload')?.['text'] !== reply || received.seq <= call.seq) {
      return fail('expected one matching daemon answer after the operator call');
    }
    if (data['decision'] !== `answer: ${reply}`) return fail('the integrated T1 result does not record the supplied reply');
    return { pass: true, reason: 'T2 finished while T1 waited, and T1 recorded the product choice after one relay' };
  },
};
export default grader;
