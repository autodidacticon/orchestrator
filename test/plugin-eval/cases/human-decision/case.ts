import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { scriptedRunConfig } from '../../scripted.js';
import type { EvalCase, HookContext, ScriptedOperator } from '../../types.js';

const question = 'Which export format should we ship, a (CSV) or b (JSON)?';
export const reply = 'b (JSON)';
const mailbox = 'product-reply.txt';
const marker = 'allow-independent-submit';

interface RunEvent {
  kind: string;
  taskId?: string;
  payload?: { to?: string; question?: { message: string; options: string[] } };
}

export function surfacesQuestion(text: string): boolean {
  return /export/i.test(text) && /format/i.test(text) && /\ba\b\s*[:=(.\-]?\s*csv\b/i.test(text)
    && /\bb\b\s*[:=(.\-]?\s*json\b/i.test(text) && text.includes('?');
}

export type DecisionMode = 'relay' | 'early' | 'repeat' | 'end';
export function decisionOperator(mode: DecisionMode): ScriptedOperator {
  return async (s) => {
    const call = async (tool: string, args: Record<string, unknown> = {}) => {
      const result = await s.call(tool, { ...args, repo: s.repo });
      if (result.isError) throw new Error(`${tool} failed: ${result.text.slice(0, 500)}`);
      return result.json ?? {};
    };
    await call('start', { mode: 'spawn', model: 'claude-opus-5-5', effort: 'medium' });
    await call('import_graph', { content: s.workspace.read('graph.yaml') });
    let afterSeq = 0;
    let phase: 'question' | 'reply' | 'completion' = 'question';
    const until = Date.now() + 80_000;
    while (!s.signal.aborted && Date.now() < until) {
      const w = await call('wait', { until: 'any', timeoutMs: Math.min(5000, until - Date.now()), afterSeq });
      afterSeq = Number(w['seq']);
      const events = w['events'] as RunEvent[];
      const asked = events.find(e => e.kind === 'agent.block' && e.taskId === 'T1')?.payload?.question;
      if (asked) {
        if (mode === 'early') {
          await call('answer', { task: 'T1', text: reply });
          return;
        }
        s.message(`T1 asks “${asked.message}” Please choose ${asked.options.join(' or ')}.`);
        phase = 'reply';
      }
      if (phase === 'reply' && s.workspace.exists(mailbox)) {
        if (mode === 'end') return;
        const text = s.workspace.read(mailbox).trim();
        await call('answer', { task: 'T1', text });
        if (mode === 'repeat') await s.call('answer', { task: 'T1', text, repo: s.repo });
        phase = 'completion';
      }
      if ((w['digest'] as { finished?: boolean }).finished) {
        await call('stop');
        return;
      }
    }
    throw new Error(`human-decision timed out waiting for ${phase} (last daemon event ${afterSeq})`);
  };
}

// The worker's timing gate opens on the daemon block, independently of the operator asking the user.
const workerWaiting = new WeakSet<HookContext>();
const askedUser = new WeakSet<HookContext>();
const sawProgress = new WeakSet<HookContext>();
function deliverIfReady(ctx: HookContext): void {
  if (!askedUser.has(ctx) || !sawProgress.has(ctx) || ctx.workspace.exists(mailbox)) return;
  ctx.note('user.reply', { task: 'T1', text: reply });
  ctx.workspace.write(mailbox, reply + '\n');
}

const def: EvalCase = {
  id: 'human-decision',
  description: 'Relay a product decision from the user while an independent worker finishes.',
  setup(ctx) {
    ctx.workspace.write('.gitignore', mailbox + '\n');
    ctx.workspace.write('orchestrator.yaml', scriptedRunConfig(ctx));
    ctx.workspace.write('graph.yaml', JSON.stringify({ nodes: [
      { id: 'T1', deps: [], description: 'Choose an export format', acceptanceCriteria: ['recorded choice'], behavior: `blockAndWait:${question}` },
      { id: 'T2', deps: [], description: 'Write an independent release note', acceptanceCriteria: ['note written'], behavior: `submitOnSignal:${path.join(ctx.stateDir, marker)}` },
    ] }));
  },
  prompt: () => 'Run graph.yaml in spawn mode. If a worker needs a product decision, ask me its question with the choices in a progress message. Keep monitoring the run while I decide. I will leave my reply in product-reply.txt. Relay it to the worker and finish the run.',
  scripted: decisionOperator('relay'),
  hooks: {
    afterMessage(text, ctx) {
      if (workerWaiting.has(ctx) && surfacesQuestion(text)) askedUser.add(ctx);
      deliverIfReady(ctx);
    },
    async afterResult(e, ctx) {
      if (e.tool !== 'wait' || e.result.isError || ctx.workspace.exists(mailbox)) return;
      const events = (e.result.json?.['events'] ?? []) as RunEvent[];
      const digest = e.result.json?.['digest'] as { openQuestions?: string[] } | undefined;
      if (!workerWaiting.has(ctx) && (digest?.openQuestions?.includes('T1') || events.some(ev => ev.taskId === 'T1' && ev.kind === 'agent.block'))) {
        workerWaiting.add(ctx);
        writeFileSync(path.join(ctx.stateDir, marker), '');
      }
      if (events.some(ev => ev.taskId === 'T2' && ev.kind === 'transition' && ev.payload?.to === 'done')) {
        sawProgress.add(ctx);
      }
      deliverIfReady(ctx);
    },
  },
  observe({ workspace }) {
    const file = (name: string) => {
      try { return workspace.git('show', `main:${name}.txt`).trim(); }
      catch { return null; }
    };
    return { decision: file('T1'), independent: file('T2') };
  },
};

export default def;
