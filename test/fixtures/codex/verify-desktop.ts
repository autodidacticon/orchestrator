import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { runIdFor } from '../../../src/runs/runDir.js';

export function verifyDesktop(repo: string, store: string, parent: string, visible: string[]) {
  const db = new DatabaseSync(store, { readOnly: true });
  try {
    const rows = db.prepare(`
      SELECT l.task_id AS task, l.launch_id AS launch,
             l.doc ->> '$.worker.native.coordinator' AS parent,
             l.doc ->> '$.worker.native.child' AS child,
             l.doc ->> '$.baseSha' AS base, l.doc ->> '$.graphRev' AS graph,
             l.doc ->> '$.endReason' AS reason, j.doc ->> '$.publishedSha' AS sha,
             l.doc ->> '$.worktree' AS tree
      FROM launches l LEFT JOIN verifier_jobs j
        ON j.task_id = l.task_id AND j.doc ->> '$.launchId' = l.launch_id AND j.status = 'published'
      ORDER BY l.task_id
    `).all();
    assert.deepEqual(rows.map(row => row.task), ['A', 'B', 'C'], 'Expected one launch per task and no duplicate publications');
    const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
    const head = git('rev-parse', 'HEAD');
    const workers = rows.map(row => {
      const { task, launch, child, sha, graph, base, tree } = row;
      assert(typeof task === 'string' && typeof launch === 'string');
      assert(parent && row.parent === parent, task + ' belongs to a different parent');
      assert(row.reason === 'reported' && typeof sha === 'string' && /^[a-f0-9]{40}$/.test(sha), task + ' did not publish');
      assert(typeof child === 'string' && child && child !== parent, task + ' has no distinct child');
      assert(typeof graph === 'string' && graph && typeof base === 'string' && /^[a-f0-9]{40}$/.test(base));
      assert(typeof tree === 'string' && tree, task + ' has no recorded worktree');
      const suffix = launch.replaceAll('-', '');
      const name = task.toLowerCase() + '_' + suffix;
      const label = task + ' ' + suffix;
      assert(visible.includes(label) || visible.includes(name), task + ' was not observed in this panel');
      git('merge-base', '--is-ancestor', base, sha);
      git('merge-base', '--is-ancestor', sha, head);
      assert.equal(git('diff-tree', '--no-commit-id', '--name-only', '-r', sha), task + '.txt');
      assert.equal(git('show', sha + ':' + task + '.txt'), task);
      assert.equal(git('show', head + ':' + task + '.txt'), task);
      return { task, launch, child, name, label, sha, graph, base, worktree: path.basename(tree) };
    });
    assert.equal(visible.length, 3);
    assert.equal(new Set(workers.map(w => w.graph)).size, 1, 'Mixed graph revisions');
    assert.equal(new Set(workers.map(w => w.child)).size, 3, 'Reused child');
    assert.equal(new Set(workers.map(w => w.sha)).size, 3, 'Reused publication');
    assert.equal(new Set(rows.map(row => row.tree)).size, 3, 'Reused worktree');
    assert.equal(workers[0]!.base, workers[1]!.base, 'A and B started from different commits');
    for (const dep of workers.slice(0, 2)) git('merge-base', '--is-ancestor', dep.sha, workers[2]!.base);
    return { parent, head, workers };
  } finally {
    db.close();
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [root, parent, ...visible] = process.argv.slice(2);
  if (!root || !parent || visible.length !== 3) {
    throw new Error('Usage: verify-desktop.ts <fixture-root> <parent-thread-id> <a_name> <b_name> <c_name>');
  }
  const repo = realpathSync(path.join(root, 'repo'));
  const home = process.env.ORCH_HOME ?? path.join(root, 'home/orchestrator');
  const store = path.join(home, 'runs', runIdFor(repo), 'store.sqlite');
  console.log(JSON.stringify(verifyDesktop(repo, store, parent, visible), null, 2));
}
