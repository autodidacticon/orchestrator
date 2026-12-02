import { writeFileSync } from 'node:fs';
import path from 'node:path';
import type { Store } from '../../../src/state/store.js';

/** Optional, redacted evidence from the same fixture assertions exercised in CI. */
export function recordDestination(destination: string, store: Store, workspace: (task: string, worker: string) => string) {
  const directory = process.env['ORCH_TEST_EVIDENCE_DIR'];
  if (!directory) return;
  const publications = store.listJobs({ status: 'published' });
  const runs = store.listLaunches().map(l => ({
    task: l.taskId, launch: l.launchId, graph: l.graphRev, base: l.baseSha,
    worker: l.worker?.id ?? l.pid, workspace: l.worktree || workspace(l.taskId, l.worker?.id ?? ''),
    status: l.endReason, startedAt: l.worker?.claimedAt ?? l.spawnedAt,
    publication: publications.filter(j => j.launchId === l.launchId).map(j => ({ sha: j.publishedSha, at: j.updatedAt })),
    tokens: l.tokens, usageSource: l.usageSource, unmeteredReason: l.usageUnavailableReason,
  }));
  writeFileSync(path.join(directory, destination + '.json'), JSON.stringify({ destination, runs }, null, 2) + '\n');
}
