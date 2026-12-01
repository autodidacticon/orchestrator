// One Linux filesystem and PID namespace for the entire arm, including detached plugin daemons
// and coding workers. The evaluator and the Docker socket are never mounted in this namespace.
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { cpSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { workerParts } from './worker-parts.js';
import type { ArmContext } from './runner.js';

export const BENCHMARK_GRAPH = '.git/info/benchmark-graph.json';
export const BENCHMARK_IMAGE = 'orchestrator-benchmark:local';

export function armContainer(ctx: ArmContext, image: string, codexHome: string, orchHome?: string) {
  const name = `orch-benchmark-${randomUUID()}`;
  const home = path.join(ctx.scratch, 'home');
  mkdirSync(home);
  const candidate = path.join(ctx.scratch, 'candidate');
  cpSync(ctx.workspace, candidate, { recursive: true });
  const args = ['create', '--pull=never', '--init', '--name', name, '--interactive',
    '--cap-drop=ALL', '--security-opt=no-new-privileges', '--read-only',
    '--security-opt', `seccomp=${fileURLToPath(new URL('./container/seccomp.json', import.meta.url))}`,
    '--tmpfs', '/tmp:rw,exec,nosuid,nodev,mode=1777', '--pids-limit', '512',
    '--user', `${process.getuid!()}:${process.getgid!()}`,
    '--env', `HOME=${home}`, '--env', `CODEX_HOME=${codexHome}`, '--workdir', ctx.workspace];
  const bind = (file: string, readOnly = false, target = file) => {
    if (file.includes(',')) throw new Error('benchmark mount paths cannot contain commas');
    args.push('--mount', `type=bind,source=${realpathSync(file)},target=${target}${readOnly ? ',readonly' : ''}`);
  };
  bind(candidate, false, ctx.workspace);
  bind(home);
  bind(codexHome);
  if (orchHome) {
    bind(orchHome);
    bind(path.join(ctx.scratch, 'graph.json'), true, path.join(ctx.workspace, BENCHMARK_GRAPH));
    bind(path.join(ctx.scratch, 'market'), true);
    args.push('--env', `ORCH_HOME=${orchHome}`);
  }
  // Keep the trusted local Docker client in the harness. No host environment is forwarded.
  // Create first so the name exists even if an abort arrives before the interactive start.
  const start = 'codex sandbox -- cat REQUIREMENTS.md >/dev/null || { echo "Codex sandbox preflight failed" >&2; exit 125; }; exec codex "$@"';
  const command = ['/bin/sh', '-c', start, 'benchmark', ...codexArgs(ctx)];
  // The benchmark owns the orchestrated container's lifetime. A coordinator exiting must
  // leave the daemon and its workers in their original namespaces for accounting.
  const [entrypoint, ...sessionArgs] = command;
  const entry = orchHome ? ['sleep', image, 'infinity'] : [entrypoint!, image, ...sessionArgs];
  execFileSync('docker', [...args, '--entrypoint', ...entry], {
    timeout: Math.max(1, Math.min(30_000, ctx.deadlineAt - Date.now())), stdio: ['ignore', 'pipe', 'pipe'],
  });
  let removed = false;
  const remove = () => {
    if (removed) return;
    execFileSync('docker', ['rm', '--force', name], { timeout: 15_000, stdio: ['ignore', 'pipe', 'pipe'] });
    removed = true;
  };
  // Read the arm's Git config and run any filters only inside its own filesystem. Transfer Git
  // objects, never the candidate's .git/config, hooks, alternates or worktree links, to the evaluator.
  function collect(): boolean {
    const git = (...command: string[]) => execFileSync('docker', ['run', '--rm', '--pull=never', '--network=none',
      '--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges', '--user', `${process.getuid!()}:${process.getgid!()}`,
      '--tmpfs', '/tmp', '--mount', `type=bind,source=${candidate},target=/candidate`,
      '--workdir', '/candidate', '--entrypoint', 'git', image, ...command], { timeout: 15_000, maxBuffer: 32 * 1024 * 1024 });
    const commit = ctx.arm === 'single' && Boolean(git('status', '--porcelain').length);
    if (commit) {
      git('add', '-A');
      git('-c', 'user.name=benchmark', '-c', 'user.email=benchmark@invalid', '-c', 'core.hooksPath=/dev/null',
        '-c', 'commit.gpgsign=false', 'commit', '--no-verify', '-qm', 'benchmark: work left uncommitted by the single agent');
    }
    const bundle = path.join(ctx.scratch, 'result.bundle');
    writeFileSync(bundle, git('bundle', 'create', '-', 'refs/heads/main'), { flag: 'wx' });
    const hostGit = (...command: string[]) => execFileSync('git', command, { cwd: ctx.workspace, timeout: 15_000 });
    hostGit('-c', 'fetch.fsckObjects=true', 'fetch', '--quiet', '--no-tags', '--no-recurse-submodules', bundle, 'refs/heads/main');
    hostGit('merge-base', '--is-ancestor', 'main', 'FETCH_HEAD');
    hostGit('update-ref', 'refs/heads/main', 'FETCH_HEAD');
    return commit;
  }
  if (orchHome) {
    try {
      execFileSync('docker', ['start', name], { timeout: Math.max(1, Math.min(30_000, ctx.deadlineAt - Date.now())) });
    } catch (err) {
      remove();
      throw err;
    }
  }
  return { args: orchHome ? ['exec', '--interactive', name, ...command] : ['start', '--attach', '--interactive', name], remove, collect };
}

function codexArgs(ctx: ArmContext): string[] {
  return ['exec', '--json', '--skip-git-repo-check', '-C', ctx.workspace, '-m', ctx.model,
    '-c', `model_reasoning_effort=${JSON.stringify(ctx.effort)}`, '-s', ctx.arm === 'single' ? 'workspace-write' : 'read-only', '-'];
}

// Read arm-controlled SQLite paths in a helper with only run state and the trusted staged
// package. Even a link left in a run directory can resolve only inside this namespace.
export function isolatedWorkerParts(scratch: string, orchHome: string, image: string, timeout = 10_000): ReturnType<typeof workerParts> {
  const staged = path.join(scratch, 'market/plugins/orchestrator-codex');
  const reader = fileURLToPath(new URL('./worker-parts.ts', import.meta.url));
  const script = `
    import { workerParts } from '/reader.ts';
    import { SqliteStore } from '/plugin/node_modules/@autodidacticon/orchestrator/dist/src/state/sqlite.js';
    process.stdout.write(JSON.stringify(workerParts('/state', SqliteStore)));
  `;
  const output = execFileSync('docker', ['run', '--rm', '--pull=never', '--network=none', '--read-only',
    '--cap-drop=ALL', '--security-opt=no-new-privileges', '--user', `${process.getuid!()}:${process.getgid!()}`,
    '--mount', `type=bind,source=${reader},target=/reader.ts,readonly`,
    '--mount', `type=bind,source=${staged},target=/plugin,readonly`,
    '--mount', `type=bind,source=${orchHome},target=/state`,
    '--entrypoint', 'node', image, '--experimental-strip-types', '--input-type=module', '-e', script],
    { timeout, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  return JSON.parse(output);
}
