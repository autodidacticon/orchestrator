// Isolated Desktop acceptance transport. Shell clients use only the private spool printed by serve.
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { makeSlice } from '../../slice/harness.ts';
import { codexBatch, bootstrapCodex } from '../../../src/launch/codex-batch.ts';
import { selectDestination } from '../../../src/runs/destination.ts';
import { setRunId } from '../../../src/state/store.ts';

const [command, spool, launchId, bootstrap] = process.argv.slice(2);
async function request(body) {
  const base = path.join(spool, randomUUID());
  await writeFile(base + '.tmp', JSON.stringify({ ...body, thread: process.env.CODEX_THREAD_ID }), { mode: 0o600 });
  await rename(base + '.tmp', base + '.req');
  for (let i = 0; i < 1800; i++) {
    const result = await readFile(base + '.res', 'utf8').catch(() => undefined);
    if (result !== undefined) { await rm(base + '.res'); return JSON.parse(result); }
    await sleep(100);
  }
  throw Error('fixture request timed out');
}
if (command === 'serve') {
  const folder = await mkdtemp(path.join(tmpdir(), 'codex-batch-'));
  const graph = { nodes: ['A','B','C'].map(id => ({ id, deps: id === 'C' ? ['A','B'] : [], acceptanceCriteria: ['fixture only'] })) };
  const h = await makeSlice({ listen: false, kind: 'codex', graph: JSON.stringify(graph), config: { capacity: 2,
    runner: { mode: 'pull', codex: { model: 'gpt-6.2-sol', effort: 'low', commit: 'daemon' } } } });
  setRunId(h.store, 'fixture');
  let owner;
  const waiting = new Map();
  console.log(JSON.stringify({ spool: folder }));
  let completed = false;
  try {
    for (let i = 0; i < 6000; i++) {
      for (const name of await readdir(folder)) if (name.endsWith('.req')) {
        const file = path.join(folder, name);
        waiting.set(file, JSON.parse(await readFile(file, 'utf8')));
        await rm(file);
      }
      for (const [file, req] of waiting) {
        let result;
        if (req.op === 'receive') {
          if (!owner) {
            owner = { id: randomUUID(), pids: [process.pid], since: Date.now(), session: { host: 'codex', id: req.thread } };
            h.store.putAttachment(owner);
            selectDestination(h.store, h.config, { runId: 'fixture', repo: h.repo, destination: 'this-session' }, owner);
          }
          if (req.thread !== owner.session.id) throw Error('foreign fixture coordinator');
          result = await codexBatch(h.orch, owner.id, 2);
          if (result.status === 200 && !result.body.batch.length) continue;
        } else if (req.op === 'bootstrap') {
          result = await bootstrapCodex(h.orch, req.launchId, req.bootstrap, req.thread);
          if (result.status === 202) continue;
        } else if (req.op === 'submit') {
          result = await h.orch.agentCall(req.launchId, req.token, 'report', { seq: 1, kind: 'submit', summary: 'Native fixture',
            acceptance: [{ criterion: 1 + '', evidence: 'Bound the native thread and read the worktree brief' }],
            noChanges: { justification: 'Isolated host acceptance' } });
        } else throw Error('unexpected request');
        await writeFile(file + '.tmp', JSON.stringify(result), { mode: 0o600 });
        await rename(file + '.tmp', file.slice(0,-4) + '.res');
        waiting.delete(file);
      }
      if (owner) await h.orch.tick();
      const launches = h.store.listLaunches();
      if (launches.length === 3 && launches.every(l => l.tokens && h.orch.entry(l.taskId).status.kind === 'done')) {
        console.log(JSON.stringify(launches.map(l => ({ task: l.taskId, child: l.worker.native.child, parent: l.worker.native.coordinator, launch: l.launchId, metered: !!l.tokens }))));
        completed = true;
        break;
      }
      await sleep(100);
    }
    if (!completed) throw Error('fixture timed out before all three workers completed and accounted');
  } finally { await h.cleanup(); await rm(folder, { recursive: true, force: true }); }
} else if (command === 'receive') {
  const result = await request({ op: 'receive' });
  console.log(JSON.stringify(result.body));
} else if (command === 'work') {
  const result = await request({ op: 'bootstrap', launchId, bootstrap });
  if (result.status !== 200) throw Error(JSON.stringify(result.body));
  const brief = JSON.parse(await readFile(path.join(result.body.worktree, '.orchestrator/brief.json'), 'utf8'));
  const report = await request({ op: 'submit', launchId, token: brief.token });
  if (report.status !== 200) throw Error(JSON.stringify(report.body));
  console.log('Submitted fixture ' + result.body.taskId);
} else throw Error('expected serve, receive or work');
