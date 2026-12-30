/**
 * A command-mode agent for the worker loop's fallback tests: it commits work and pushes it to the launch branch, leaves
 * the record the MCP shim keeps for an accepted prerequisite (for the launch named by $AGENT_MARKER: `this` or `other`;
 * none otherwise), commits newer work, and leaves a fallback submit for the loop to relay.
 * argv: <brief.json path> <taskId> <launchId>.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const [briefPath, taskId, launchId] = process.argv.slice(2) as [string, string, string];
const brief = JSON.parse(readFileSync(briefPath, 'utf8')) as { acceptanceCriteria?: string[]; branch?: string };
const cwd = process.cwd();
const env = { ...process.env, GIT_AUTHOR_NAME: 'agent', GIT_AUTHOR_EMAIL: 'a@x', GIT_COMMITTER_NAME: 'agent', GIT_COMMITTER_EMAIL: 'a@x' };
const git = (...args: string[]) => execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim();

writeFileSync(path.join(cwd, 'work.txt'), 'kept\n');
git('add', 'work.txt');
git('commit', '-q', '-m', 'kept work');
const kept = git('rev-parse', 'HEAD');
const branch = git('rev-parse', '--abbrev-ref', 'HEAD');
git('push', '-q', '--force', 'origin', `HEAD:refs/heads/${branch}`);
const mode = process.env['AGENT_MARKER'];
if (mode === 'this' || mode === 'other') writeFileSync(path.join(cwd, '.git', 'orchestrator-prerequisite-accepted'), `${mode === 'this' ? launchId : 'another-launch'} ${kept}\n`);
writeFileSync(path.join(cwd, 'later.txt'), 'newer\n');
git('add', 'later.txt');
git('commit', '-q', '-m', 'newer work');
const acceptance = (brief.acceptanceCriteria ?? []).map((_c, i) => ({ criterion: String(i + 1), evidence: 'checkpoint agent' }));
writeFileSync(path.join(cwd, '.orchestrator', 'report.json'), JSON.stringify({ launchId, seq: 1, kind: 'submit', body: { summary: `${taskId} fallback`, acceptance } }));
console.log(JSON.stringify({ kept }));
