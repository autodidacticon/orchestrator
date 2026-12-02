// Interactive installed-Desktop experiment. Run from the repository with
// node --import tsx test/fixtures/codex/desktop-ready-batch.mjs
import assert from 'node:assert/strict';
import { writeFileSync, renameSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { makeSlice } from '../../slice/harness.ts';

const graph = { nodes: ['A', 'B', 'C'].map(id => ({
  id, deps: id === 'C' ? ['A', 'B'] : [], acceptanceCriteria: ['fixture only'],
})) };
const h = await makeSlice({ kind: 'codex', listen: false, graph: JSON.stringify(graph), config: {
  capacity: 2, leaseTtlMs: 1800000, runner: { mode: 'pull', codex: { commit: 'daemon' } },
} });
const preview = () => h.orch.previewClaims({ runner: 'codex' }).body.eligible.map(item => item.taskId).sort();
const cursor = () => h.store.durability().eventSeq;
const held = new Map();
const claim = async (taskId) => {
  const reply = await h.orch.claim({ workerId: 'fixture-' + taskId, taskId, runner: 'codex' });
  assert.equal(reply.status, 200);
  held.set(taskId, reply.body);
};
// This projection is a probe transport. The claim set and cursor come from
// the real orchestrator and its SQLite store. Rename publishes one snapshot.
const snapshot = path.join(h.dir, 'ready.json');
function publish(command) {
  const state = { command, batch: preview(), cursor: cursor(), claims: h.store.listEvents({ kind: 'launch.claimed' }).map(e => e.taskId) };
  writeFileSync(snapshot + '.tmp', JSON.stringify(state));
  renameSync(snapshot + '.tmp', snapshot);
  console.log(JSON.stringify({snapshot, ...state}));
}
try {
  await h.waitFor(() => preview().length === 2);
  publish('first');
  for await (const line of createInterface({ input: process.stdin })) {
    const command = line.trim();
    if (command === 'quit') break;
    if (command === 'claim-first') {
      assert.deepEqual(preview(), ['A', 'B']);
      await claim('A');
      await claim('B');
    } else if (command === 'publish') {
      for (const id of ['A', 'B']) {
        const launch = held.get(id);
        const reply = await h.orch.agentCall(launch.launchId, launch.token, 'report', {
          seq: 1, kind: 'submit', summary: 'Fixture complete',
          acceptance: [{ criterion: 'fixture only', evidence: 'Fixture acknowledged' }],
          noChanges: { justification: 'Isolated handoff experiment' },
        });
        assert.equal(reply.status, 200);
      }
      await h.waitFor(() => preview().includes('C'));
    } else if (command === 'claim-C-twice') {
      await claim('C');
      const original = held.get('C').launchId;
      await claim('C');
      assert.equal(held.get('C').launchId, original);
      assert.equal(h.store.listEvents({kind: 'launch.claimed', taskId: 'C'}).length, 1);
    } else if (command !== 'state') {
      throw new Error('Unknown fixture command');
    }
    if (command !== 'state') publish(command);
    else console.log(JSON.stringify({ batch: preview(), cursor: cursor() }));
  }
} finally {
  await h.cleanup();
}
