/**
 * A command-mode agent for the worker loop's fallback tests. It commits work, then by $AGENT_MODE:
 *  - `refused` / `lost`: asks for a prerequisite through the real MCP shim code (a task id the daemon does not know, or an
 *    outside issue whose reply a proxy drops after the daemon accepted it, at $AGENT_SHIM_API);
 *  - `other`: leaves a checkpoint record that names another launch; `none`: leaves nothing.
 * It then commits newer work and leaves a fallback submit for the loop to relay. argv: <brief.json path> <taskId> <launchId>.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const [briefPath, taskId, launchId] = process.argv.slice(2) as [string, string, string];
const brief = JSON.parse(readFileSync(briefPath, 'utf8')) as { acceptanceCriteria?: string[] };
const cwd = process.cwd();
const env = { ...process.env, GIT_AUTHOR_NAME: 'agent', GIT_AUTHOR_EMAIL: 'a@x', GIT_COMMITTER_NAME: 'agent', GIT_COMMITTER_EMAIL: 'a@x' };
const git = (...args: string[]) => execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim();

interface ShimModule {
  prerequisite(env: { api: string; launchId: string; token: string; retryWindowMs: number; remote: { worktree: string; branch: string } }, args: Record<string, unknown>): Promise<{ status: number; body: unknown }>;
}

writeFileSync(path.join(cwd, 'work.txt'), 'kept\n');
git('add', 'work.txt');
git('commit', '-q', '-m', 'kept work');
const kept = git('rev-parse', 'HEAD');
const branch = git('rev-parse', '--abbrev-ref', 'HEAD');
const mode = process.env['AGENT_MODE'];
let shimAnswer: { status: number; body: unknown } | string | undefined;
if (mode === 'refused' || mode === 'lost') {
  const shim = (await import(pathToFileURL(process.env['AGENT_SHIM_SOURCE']!).href)) as ShimModule;
  const prerequisite = mode === 'refused' ? { kind: 'task', id: 'NOPE' } : { kind: 'issue', ref: 'GH-7' };
  shimAnswer = await shim
    .prerequisite({ api: process.env['AGENT_SHIM_API'] ?? process.env['ORCH_API']!, launchId, token: process.env['ORCH_TOKEN']!, retryWindowMs: 1500, remote: { worktree: cwd, branch } }, { seq: 1, prerequisite, message: 'needs it first' })
    .catch((e: unknown) => `lost: ${e instanceof Error ? e.message : String(e)}`);
} else {
  git('push', '-q', '--force', 'origin', `HEAD:refs/heads/${branch}`);
  if (mode === 'other') writeFileSync(path.join(cwd, '.git', 'orchestrator-prerequisite-accepted'), `another-launch ${kept}\n`);
}
writeFileSync(path.join(cwd, 'later.txt'), 'newer\n');
git('add', 'later.txt');
git('commit', '-q', '-m', 'newer work');
const acceptance = (brief.acceptanceCriteria ?? []).map((_c, i) => ({ criterion: String(i + 1), evidence: 'checkpoint agent' }));
writeFileSync(path.join(cwd, '.orchestrator', 'report.json'), JSON.stringify({ launchId, seq: 2, kind: 'submit', body: { summary: `${taskId} fallback`, acceptance } }));
console.log(JSON.stringify({ kept, shimAnswer }));
