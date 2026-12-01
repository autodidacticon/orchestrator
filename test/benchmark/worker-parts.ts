import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import type { SqliteStore } from '../../src/state/sqlite.js';
import type { Tokens, UsagePart } from './compare.js';

/**
 * A launch row's tokens in the comparison's convention (the `codex exec` stream's): `input` includes cached input, and
 * `output` includes reasoning. Every stored row counts cached input inside `input` (`priceUsage` subtracts it). The
 * spawned Codex runner (`usageSource: codex`) stores Codex's `output_tokens`, which already include reasoning. The
 * other readers (the native Codex adapter, posted worker usage) store reasoning apart from `output`, so it is added
 * back here.
 */
export function normalizeStoredTokens(t: { input: number; cachedInput?: number; output: number; reasoningOutput?: number }, source: string | undefined): Tokens {
  const reasoning = t.reasoningOutput ?? 0;
  const output = source === 'codex' ? t.output : t.output + reasoning;
  return { input: t.input, output, ...(t.cachedInput !== undefined ? { cachedInput: t.cachedInput } : {}), ...(t.reasoningOutput !== undefined ? { reasoningOutput: t.reasoningOutput } : {}) };
}

/** The run's launches as usage parts: every launch, retries and failures included; one without usage is unknown. */
export function workerParts(orchHome: string, Store: typeof SqliteStore): { parts: UsagePart[]; questions: number; events: Record<string, number>; launches: Array<Record<string, unknown>> } {
  const parts: UsagePart[] = [];
  const events: Record<string, number> = {};
  const launches: Array<Record<string, unknown>> = [];
  let questions = 0;
  const runs = path.join(orchHome, 'runs');
  if (!existsSync(runs)) return { parts, questions, events, launches };
  for (const d of readdirSync(runs).sort()) {
    const file = path.join(runs, d, 'store.sqlite');
    if (!existsSync(file)) continue;
    const store = new Store(file);
    try {
      const jobs = store.listJobs();
      for (const l of store.listLaunches()) {
        const id = `${l.taskId}/${l.launchId}`;
        const verification = jobs.filter((j) => j.launchId === l.launchId).map((j) => ({
          status: j.status, publishedSha: j.publishedSha, changedFiles: j.changedFiles, conflictFiles: j.conflictFiles,
        }));
        launches.push({
          id, verification, reportKind: store.getReport(l.launchId)?.kind, taskId: l.taskId, launchNo: l.launchNo,
          setupMs: l.spawnedAt !== undefined ? l.spawnedAt - l.createdAt : null,
          agentMs: l.endedAt !== undefined && l.spawnedAt !== undefined ? l.endedAt - l.spawnedAt : null,
          status: l.status, runner: l.runner, model: l.model, effort: l.effort, endReason: l.endReason,
          tokens: l.tokens, costUsd: l.costUsd, usageSource: l.usageSource,
        });
        const who = { role: 'worker' as const, id, ...(l.model ? { model: l.model } : {}), ...(l.effort ? { effort: l.effort } : {}) };
        if (l.tokens) {
          parts.push({ ...who, known: true, tokens: normalizeStoredTokens(l.tokens, l.usageSource), ...(l.costUsd !== undefined ? { costUsd: l.costUsd } : {}) });
        } else if (l.status === 'live' || l.status === 'claimable' || l.status === 'preparing' || l.status === 'launching') {
          parts.push({ ...who, known: false, reason: `launch is ${l.status}; its usage is recorded only when it ends` });
        } else {
          parts.push({ ...who, known: false, reason: `launch ${l.status}${l.endReason ? ` (${l.endReason})` : ''} recorded no usage` });
        }
      }
      for (const e of store.listEvents()) {
        events[e.kind] = (events[e.kind] ?? 0) + 1;
        if (e.kind === 'agent.block') questions++;
      }
    } finally {
      store.close();
    }
  }
  return { parts, questions, events, launches };
}
