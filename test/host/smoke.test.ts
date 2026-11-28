import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { DEFAULT_STORE_SCHEMA } from '../../src/state/pg/schema.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const script = path.join(root, 'deploy/smoke.sh');
const bash = ['/bin/bash', '/usr/bin/bash'].find((p) => existsSync(p)) ?? 'bash';

// Stubs that shadow every external tool and record any call, so the dry run provably contacts nothing.
const stubs = mkdtempSync(path.join(tmpdir(), 'orch-smoke-stubs-'));
const calls = path.join(stubs, 'calls');
for (const tool of ['docker', 'kind', 'kubectl', 'curl', 'jq']) {
  const p = path.join(stubs, tool);
  writeFileSync(p, `#!/bin/sh\necho ${tool} >> '${calls}'\nexit 1\n`);
  chmodSync(p, 0o755);
}
afterAll(() => rmSync(stubs, { recursive: true, force: true }));

function dryRun(env: Record<string, string> = {}, args: string[] = []) {
  return spawnSync(bash, [script, '--dry-run', ...args], { encoding: 'utf8', env: { PATH: `${stubs}:/usr/bin:/bin`, ...env } });
}

const stepsOf = (out: string) => out.split('\n').filter((l) => l.startsWith('+ '));

// Each expected step must appear after the one before it (a step may repeat, so search on from the last match).
function expectInOrder(steps: string[], expected: string[]) {
  let from = 0;
  for (const e of expected) {
    const i = steps.findIndex((s, j) => j >= from && s.includes(e));
    expect(i, `"${e}" missing after step ${from} in:\n${steps.join('\n')}`).toBeGreaterThanOrEqual(0);
    from = i + 1;
  }
}

describe('deploy/smoke.sh', () => {
  it('is executable in git, starts with set -euo pipefail, and parses', () => {
    expect(execFileSync('git', ['ls-files', '-s', 'deploy/smoke.sh'], { cwd: root, encoding: 'utf8' })).toMatch(/^100755 /);
    const lines = readFileSync(script, 'utf8').split('\n');
    expect(lines[0]).toMatch(/^#!.*bash/);
    expect(lines[1]).toBe('set -euo pipefail');
    expect(spawnSync(bash, ['-n', script]).status).toBe(0);
  });

  it('the psql queries name the store schema', () => {
    const text = readFileSync(script, 'utf8');
    const want: Record<string, string> = { pg_launch_counts: 'launches', pg_claimable: 'launches', pg_claimable_tokens: 'launches', pg_states: 'overlay', pg_m5_jobs: 'verifier_jobs', pg_m5_reason: 'overlay' };
    for (const [fn, table] of Object.entries(want)) {
      const line = text.split('\n').find((l) => l.startsWith(`${fn}() {`));
      expect(line, fn).toBeDefined();
      expect(line).toMatch(/psql_q "/);
      // Every table the query reads is qualified with the store's default schema.
      const read = [...line!.matchAll(/\bfrom\s+([\w."]+)/gi)].map((m) => m[1]);
      expect(read, fn).toEqual([`${DEFAULT_STORE_SCHEMA}.${table}`]);
    }
  });

  it('--dry-run prints the steps in order, executes nothing, and exits 0', () => {
    const r = dryRun();
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
    const steps = stepsOf(r.stdout);
    expectInOrder(steps, [
      'docker build -t orchestrator:dev .',
      'kind load docker-image orchestrator:dev --name orch',
      'kubectl --context kind-orch apply --server-side -f https://raw.githubusercontent.com/cloudnative-pg/',
      'kubectl --context kind-orch -n cnpg-system rollout status deployment/cnpg-controller-manager',
      'kubectl --context kind-orch apply -k deploy/overlays/kind',
      'kubectl --context kind-orch -n orch wait --for=condition=Ready cluster/postgres',
      'kubectl --context kind-orch -n orch rollout status deployment/orchestrator --timeout',
      'kubectl --context kind-orch -n orch rollout status deployment/orchestrator-verifier --timeout',
      'kubectl --context kind-orch -n orch port-forward service/orchestrator',
      'curl -fsS -o /dev/null http://127.0.0.1:18080/healthz',
      'retry 30 put_graph',
      'status_is .runner.mode == "pull" and (.claimable | length > 0)',
      'daemon_mounts_no_claim',
      'kubectl --context kind-orch -n orch delete pod -l app.kubernetes.io/name=orchestrator',
      'kubectl --context kind-orch -n orch wait --for=condition=Ready pod -l app.kubernetes.io/name=orchestrator',
      'differs dry-run daemon_uid',
      'status_is .graphRev == "unknown" and (.claimable | length > 0)',
      'recovery_settled',
      'same  api_claimable',
      'same  pg_claimable_tokens',
      'reprepared_once_each',
      'daemon_mounts_no_claim',
      'freeze_postgres',
      'sample_outage',
      'note_write_pending',
      'thaw_postgres',
      'write_was_pending',
      'readyz_503_during_outage',
      'outage_write_completed',
      'delete_postgres_pod',
      'daemon_restarted_since',
      'ready_within_limit',
      'same dry-run daemon_uid',
      'same  api_claimable',
      'same  pg_claimable_tokens',
      'claim_returns_recorded_launch',
    ]);
    expect(steps.some((s) => s.includes('kind delete cluster') || s.includes('save_context'))).toBe(false);
    expect(existsSync(calls)).toBe(false);
  });

  it('--fresh saves the current context, recreates the cluster, and restores the context', () => {
    const r = dryRun({}, ['--fresh']);
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
    expectInOrder(stepsOf(r.stdout), ['save_context', 'kind delete cluster --name orch', 'kind create cluster --name orch', 'restore_context', 'docker build']);
    expect(existsSync(calls)).toBe(false);
  });

  it('--break pvc mounts the claim before the snapshot; --break claimable claims after it', () => {
    const pvc = stepsOf(dryRun({}, ['--break', 'pvc']).stdout);
    expectInOrder(pvc, ['retry 120 status_is .claimable | index("SMOKE-PARKED")', 'mount_break_claim', 'recovery_settled', 'same  pg_claimable', 'delete pod -l app.kubernetes.io/name=orchestrator']);
    const claimable = stepsOf(dryRun({}, ['--break', 'claimable']).stdout);
    expectInOrder(claimable, ['same  pg_claimable', '"taskId":"SMOKE-PARKED"', 'delete pod -l app.kubernetes.io/name=orchestrator']);
    expect(existsSync(calls)).toBe(false);
  });

  // Not a dry run: kind succeeds, kubectl logs its arguments, docker fails, so the script stops at the build.
  function freshWithContext(current: string | undefined) {
    const dir = mkdtempSync(path.join(tmpdir(), 'orch-smoke-ctx-'));
    const log = path.join(dir, 'log');
    const ctx = current === undefined ? 'exit 1' : `echo ${current}`;
    const tools: Record<string, string> = {
      kubectl: `echo "kubectl $*" >> '${log}'\nif [ "$1 $2" = "config current-context" ]; then ${ctx}; fi\nexit 0`,
      kind: `echo "kind $*" >> '${log}'\nexit 0`,
      docker: `echo "docker $*" >> '${log}'\nexit 1`,
    };
    for (const [tool, body] of Object.entries(tools)) {
      writeFileSync(path.join(dir, tool), `#!/bin/sh\n${body}\n`);
      chmodSync(path.join(dir, tool), 0o755);
    }
    try {
      const r = spawnSync(bash, [script, '--fresh'], { encoding: 'utf8', env: { PATH: `${dir}:/usr/bin:/bin`, LOCAL_PORT: '18999' } });
      return { status: r.status, calls: readFileSync(log, 'utf8').trim().split('\n') };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it('--fresh puts back the context that was current before kind create cluster', () => {
    const r = freshWithContext('prod');
    expect(r.status).not.toBe(0);
    expect(r.calls).toEqual([
      'kubectl config current-context',
      'kind delete cluster --name orch',
      'kind create cluster --name orch',
      'kubectl config use-context prod',
      'docker build -t orchestrator:dev .',
    ]);
  });

  it('--fresh unsets the context kind made current when none was current before', () => {
    const r = freshWithContext(undefined);
    expect(r.calls).toEqual([
      'kubectl config current-context',
      'kind delete cluster --name orch',
      'kind create cluster --name orch',
      'kubectl config unset current-context',
      'docker build -t orchestrator:dev .',
    ]);
  });

  it('refuses a KUBE_CONTEXT that does not name the kind cluster', () => {
    const r = dryRun({ KIND_CLUSTER: 'dev', KUBE_CONTEXT: 'kind-orch' });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('KUBE_CONTEXT=kind-orch');
    expect(r.stderr).toContain('KIND_CLUSTER=dev');
    expect(stepsOf(r.stdout)).toEqual([]);
    expect(dryRun({ KIND_CLUSTER: 'dev', KUBE_CONTEXT: 'kind-dev' }).status).toBe(0);
  });

  it('loads into and targets the cluster named by KIND_CLUSTER', () => {
    const out = dryRun({ KIND_CLUSTER: 'other' }).stdout;
    expect(out).toContain('+ kind load docker-image orchestrator:dev --name other');
    const kubectl = out.split('\n').filter((l) => l.startsWith('+ kubectl'));
    expect(kubectl.length).toBeGreaterThan(0);
    for (const l of kubectl) expect(l).toContain('--context kind-other');
  });

  it('rejects unknown arguments and unknown --break values', () => {
    for (const args of [['--nope'], ['--break', 'nothing'], ['--break']]) {
      const r = spawnSync(bash, [script, ...args], { encoding: 'utf8' });
      expect(r.status, args.join(' ')).toBe(2);
      expect(r.stderr).toContain('usage:');
    }
  });

  // --- M4 (ORC-31) ---

  const M4_A = [
    'M4: the Claude worker image runs the claude CLI',
    'M4: deleting the worker pod mid-task releases its launch with kept true',
    'M4: usage printed by the terminated agent is recorded',
  ];
  const M4_B = 'M4: every integration commit carries its Orchestrator-Launch trailer';
  const REAL = ['M4: the real task is done', "M4: the real task's launch cost is above zero", "M4: the real task's commit carries its Orchestrator-Launch trailer"];
  const M3 = ['M3: the run is finished', "M3: every smoke task is on origin's integration branch", 'M3: worker logs show one accepted report per task'];
  const lines = (out: string) => out.split('\n');

  it('--dry-run lists M4 block A between the final claim and the M3 scale-up, then block B and the real-agent skips after M3', () => {
    const r = dryRun();
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
    const out = lines(r.stdout);
    const at = (pred: (l: string) => boolean, label: string) => {
      const i = out.findIndex(pred);
      expect(i, label).toBeGreaterThanOrEqual(0);
      return i;
    };
    const final = at((l) => l === 'smoke: skip: final: a claim of SMOKE-PARKED returns the recorded launch id and token (dry run: nothing is executed)', 'final');
    const build = at((l) => l === '+ docker build -f deploy/worker-claude/Dockerfile --build-arg PROJECT_BASE=orchestrator:dev -t orchestrator-worker-claude:dev deploy/worker-claude', 'worker image build');
    const load = at((l) => l === '+ kind load docker-image orchestrator-worker-claude:dev --name orch', 'worker image load');
    const a = M4_A.map((n) => at((l) => l === `smoke: skip: ${n} (dry run: nothing is executed)`, n));
    const scale = at((l) => l.startsWith('+ kubectl --context kind-orch -n orch scale deployment/orchestrator-worker --replicas=2'), 'M3 scale-up');
    const m3 = M3.map((n) => at((l) => l === `smoke: skip: ${n} (dry run: nothing is executed)`, n));
    const b = at((l) => l === `smoke: skip: ${M4_B} (dry run: nothing is executed)`, M4_B);
    const real = REAL.map((n) => at((l) => l === `smoke: skip: ${n} (needs --real-agent)`, n));
    const order = [final, build, load, ...a, scale, ...m3, b, ...real];
    expect(order).toEqual([...order].sort((x, y) => x - y));
    // The termination step: the stand-in agent's pod is started, awaited, and deleted before its two assertions.
    expectInOrder(stepsOf(r.stdout), ['worker_image_runs_claude', 'term_precondition', 'start_term_pod', 'term_agent_ready', 'delete_term_pod', 'term_released_kept', 'task_cost_above_zero SMOKE-M3-A', 'status_is .claimable | index("SMOKE-M3-A")', 'scale deployment/orchestrator-worker --replicas=2']);
    // Without --real-agent the real-agent step lists no command, and the real-agent names have only their skip line.
    for (const n of REAL) expect(out.filter((l) => l.includes(n))).toEqual([`smoke: skip: ${n} (needs --real-agent)`]);
    expect(r.stdout).not.toContain('create_key_secret');
    expect(r.stdout).not.toContain('kind-claude');
    expect(existsSync(calls)).toBe(false);
  });

  // --- M5 (GH-35) ---

  const M5 = [
    'M5: orchestrator, orchestrator-worker and orchestrator-verifier are deployed',
    'M5: SMOKE-M5-PASS is published',
    'M5: SMOKE-M5-BREAK is blocked after its attempts',
    'M5: the check ran in a verifier pod and never under the daemon',
    "M5: the failed jobs are checkFailed with the check's output",
    'M5: verifier logs show the check',
    'M5: the daemon pod made no verification worktree',
    'M5: the run is finished again',
  ];

  it('--dry-run lists the M5 step after block B and before the real-agent skips: probe, upload, worker restart, then the eight M5 names', () => {
    const r = dryRun();
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
    const out = lines(r.stdout);
    const b = out.indexOf(`smoke: skip: ${M4_B} (dry run: nothing is executed)`);
    expect(b).toBeGreaterThanOrEqual(0);
    const steps = (name: string) => out.findIndex((l, i) => i > b && l.startsWith('+ ') && l.includes(name));
    const probe = steps('start_probe');
    const upload = steps('put_graph_with deploy/overlays/kind/graph-m5.yaml');
    const restart = steps('rollout restart deployment/orchestrator-worker');
    const status = steps('rollout status deployment/orchestrator-worker');
    const stop = steps('stop_probe');
    const names = M5.map((n) => out.indexOf(`smoke: skip: ${n} (dry run: nothing is executed)`));
    for (const [i, n] of names.entries()) {
      expect(i === -1 ? -1 : n, M5[i]).toBeGreaterThan(b);
      // Each name comes right after its command, and only once.
      expect(out[n - 1]?.startsWith('+ '), M5[i]).toBe(true);
      expect(out.filter((l) => l.includes(M5[i]!)), M5[i]).toHaveLength(1);
    }
    const real = REAL.map((n) => out.indexOf(`smoke: skip: ${n} (needs --real-agent)`));
    const order = [b, probe, upload, restart, status, names[0]!, names[1]!, names[2]!, stop, ...names.slice(3), ...real];
    expect(order.every((i) => i >= 0)).toBe(true);
    expect(order).toEqual([...order].sort((x, y) => x - y));
    // The M5 upload sends graph.yaml and the fragment only; the real-agent fragment is never named without --real-agent.
    expect(out[upload]).toBe('+ retry 30 put_graph_with deploy/overlays/kind/graph-m5.yaml');
    expect(existsSync(calls)).toBe(false);
  });

  it('every -X PUT to /v1/graph is inside put_graph or put_graph_with', () => {
    const text = readFileSync(script, 'utf8').split('\n');
    let fn = '';
    for (const l of text) {
      const m = /^([a-z_0-9]+)\(\) \{/.exec(l);
      if (m) fn = m[1]!;
      else if (l === '}') fn = '';
      if (l.includes('-X PUT') && l.includes('/v1/graph')) expect(['put_graph', 'put_graph_with'], l).toContain(fn);
    }
  });

  it('--dry-run --real-agent <file> lists the real-agent step in order, reads no key, and calls no tool', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'orch-smoke-key-'));
    const key = path.join(dir, 'key');
    const secret = 'sk-ant-smoke-test-not-a-key-7f3c';
    writeFileSync(key, `${secret}\n`);
    try {
      const r = dryRun({}, ['--real-agent', key]);
      expect(r.stderr).toBe('');
      expect(r.status).toBe(0);
      expect(r.stdout).not.toContain(secret);
      expect(r.stderr).not.toContain(secret);
      const steps = stepsOf(r.stdout);
      expectInOrder(steps, [
        'trailers_name_reported_launches',
        `create_key_secret ${key}`,
        'kubectl --context kind-orch -n orch scale deployment/orchestrator-worker --replicas=0',
        'no_worker_pods',
        'kubectl --context kind-orch apply -k deploy/overlays/kind-claude',
        'put_graph_with deploy/overlays/kind/graph-m5.yaml deploy/overlays/kind-claude/real-task.yaml',
        'status_is .claimable | index("SMOKE-REAL")',
        'kubectl --context kind-orch -n orch scale deployment/orchestrator-worker --replicas=1',
        'status_is .byStatus.done | index("SMOKE-REAL")',
        'task_cost_above_zero SMOKE-REAL',
        'trailers_name_reported_launches SMOKE-REAL',
      ]);
      const out = lines(r.stdout);
      const idx = REAL.map((n) => out.indexOf(`smoke: skip: ${n} (dry run: nothing is executed)`));
      for (const i of idx) expect(i).toBeGreaterThan(out.findIndex((l) => l.includes('--replicas=1')));
      expect(idx).toEqual([...idx].sort((x, y) => x - y));
      expect(r.stdout).not.toContain('(needs --real-agent)');
      expect(out.at(-2)).toBe('smoke: dry run, nothing executed');
      expect(existsSync(calls)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses --real-agent without a value, with a missing file, with a file in the repository, or a symbolic link, before any tool', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'orch-smoke-key-'));
    const target = path.join(dir, 'key');
    writeFileSync(target, 'not-a-key\n');
    const link = path.join(dir, 'link');
    execFileSync('ln', ['-s', target, link]);
    try {
      // package.json is tracked, so this case leaves nothing behind in the repository.
      for (const args of [['--real-agent'], ['--real-agent', path.join(dir, 'missing')], ['--real-agent', path.join(root, 'package.json')], ['--real-agent', 'package.json'], ['--real-agent', link]]) {
        const r = spawnSync(bash, [script, ...args], { cwd: root, encoding: 'utf8', env: { PATH: `${stubs}:/usr/bin:/bin`, LOCAL_PORT: '18999' } });
        expect(r.status, args.join(' ')).toBe(2);
        expect(r.stderr.trimEnd().split('\n'), args.join(' ')).toHaveLength(1);
        expect(r.stderr).not.toContain('usage:');
        expect(r.stdout).toBe('');
        expect(r.stderr).not.toContain('not-a-key');
      }
      expect(existsSync(calls)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('an unknown argument still exits 2 with a usage line that names --real-agent', () => {
    const r = spawnSync(bash, [script, '--nope'], { encoding: 'utf8', env: { PATH: `${stubs}:/usr/bin:/bin` } });
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/^usage: .*--real-agent <key file>/);
    expect(existsSync(calls)).toBe(false);
  });

  // --- finished-run check (ORC-145) ---

  const STATUS_PATH = '/api/v1/namespaces/orch/services/orchestrator:api/proxy/v1/status';

  it('--dry-run prints + finished_run_check as its first step, before docker build, and calls no tool', () => {
    const r = dryRun();
    expect(r.status).toBe(0);
    const steps = stepsOf(r.stdout);
    expect(steps[0]).toBe('+ finished_run_check');
    expect(steps[1]).toBe('+ docker build -t orchestrator:dev .');
    expect(r.stdout).not.toContain('smoke: skip: finished-run check');
    expect(existsSync(calls)).toBe(false);
  });

  it('--dry-run --fresh prints the finished-run skip line and no step for the check', () => {
    const r = dryRun({}, ['--fresh']);
    expect(r.status).toBe(0);
    const out = r.stdout.split('\n');
    expect(out).toContain('smoke: skip: finished-run check (--fresh starts a new cluster)');
    expect(out.indexOf('smoke: skip: finished-run check (--fresh starts a new cluster)')).toBeLessThan(out.indexOf('+ save_context'));
    expect(stepsOf(r.stdout).some((s) => s.includes('finished_run_check'))).toBe(false);
    expect(existsSync(calls)).toBe(false);
  });

  // Not a dry run: kubectl logs its arguments and answers the status read with `status` (or fails when it is
  // undefined), kind succeeds, docker fails, so a run that passes the check stops at the build. jq is the real one.
  function keptRun(status: string | undefined, args: string[] = []) {
    const dir = mkdtempSync(path.join(tmpdir(), 'orch-smoke-kept-'));
    const log = path.join(dir, 'log');
    const body = path.join(dir, 'body');
    if (status !== undefined) writeFileSync(body, status);
    const answer = status === undefined ? 'exit 1' : `cat '${body}'; exit 0`;
    const tools: Record<string, string> = {
      kubectl: `echo "kubectl $*" >> '${log}'\ncase "$*" in *"get --raw"*) ${answer} ;; esac\nexit 0`,
      kind: `echo "kind $*" >> '${log}'\nexit 0`,
      docker: `echo "docker $*" >> '${log}'\nexit 1`,
    };
    for (const [tool, text] of Object.entries(tools)) {
      writeFileSync(path.join(dir, tool), `#!/bin/sh\n${text}\n`);
      chmodSync(path.join(dir, tool), 0o755);
    }
    try {
      const r = spawnSync(bash, [script, ...args], { encoding: 'utf8', env: { PATH: `${dir}:/usr/bin:/bin`, LOCAL_PORT: '18999' } });
      return { status: r.status, stdout: r.stdout, stderr: r.stderr, calls: readFileSync(log, 'utf8').trim().split('\n') };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it('a finished run on the kept cluster exits 2 after the one status read, with one stderr line that names --fresh', () => {
    const r = keptRun('{"finished":true}');
    expect(r.status).toBe(2);
    const err = r.stderr.trimEnd().split('\n');
    expect(err).toHaveLength(1);
    expect(err[0]).toContain('--fresh');
    expect(r.calls).toHaveLength(1);
    expect(r.calls[0]).toMatch(/^kubectl --context kind-orch .*get --raw /);
    expect(r.calls[0]!.endsWith(STATUS_PATH)).toBe(true);
    expect(r.calls.some((c) => /^(docker|kind) /.test(c) || c.includes(' apply'))).toBe(false);
    expect(r.stdout.split('\n').filter((l) => l.startsWith('+ '))).toEqual(['+ finished_run_check']);
  });

  it('with --real-agent a finished run still exits 2 with one line and scales nothing on exit', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'orch-smoke-key-'));
    const key = path.join(dir, 'key');
    writeFileSync(key, 'not-a-key\n');
    try {
      const r = keptRun('{"finished":true}', ['--real-agent', key]);
      expect(r.status).toBe(2);
      expect(r.stderr.trimEnd().split('\n')).toHaveLength(1);
      expect(r.calls).toHaveLength(1);
      expect(r.calls[0]!.endsWith(STATUS_PATH)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('an unfinished run, or no answer from the status read, goes on to docker build', () => {
    for (const status of ['{"finished":false}', undefined, 'not json']) {
      const r = keptRun(status);
      expect(r.status, String(status)).not.toBe(0);
      expect(r.status, String(status)).not.toBe(2);
      expect(r.calls[0]!.endsWith(STATUS_PATH), String(status)).toBe(true);
      expect(r.calls.at(-1), String(status)).toBe('docker build -t orchestrator:dev .');
      expect(r.stderr, String(status)).not.toContain('finished');
    }
  });
});

// --- M5 probe and log checks, run outside a cluster (GH-186) ---
//
// smoke.sh cannot be sourced, so these cases cut the in-pod probe script and the functions out of its text and run
// them in bash with stubs. The probe script runs against a fake /proc tree.
describe('deploy/smoke.sh M5 checks in isolation', () => {
  const text = readFileSync(script, 'utf8');
  const textLines = text.split('\n');
  // A function's text, from "name() {" to the next line that is "}".
  function fn(name: string): string {
    const start = textLines.findIndex((l) => l.startsWith(`${name}() {`));
    expect(start, name).toBeGreaterThanOrEqual(0);
    const end = textLines.findIndex((l, i) => i > start && l === '}');
    return textLines.slice(start, end + 1).join('\n');
  }
  const assignment = (name: string) => {
    const l = textLines.find((x) => x.startsWith(`${name}=`));
    expect(l, name).toBeDefined();
    return l!;
  };
  const probeScript = () => {
    const m = /PROBE_SCRIPT="\$\(cat <<'EOF'\n([\s\S]*?)\nEOF\n/.exec(text);
    expect(m).not.toBeNull();
    return m![1]!;
  };
  function runBash(body: string, env: Record<string, string> = {}) {
    return spawnSync(bash, ['-c', body], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin', ...env } });
  }

  // A fake /proc: pid 1 runs the daemon, pid 10's comm is node at the first read and becomes `second10` at the second
  // (a fake sleep on PATH rewrites it), pid 11 is node at both reads.
  function probeOn(second10: string) {
    const dir = mkdtempSync(path.join(tmpdir(), 'orch-smoke-proc-'));
    try {
      const proc = path.join(dir, 'proc');
      const bin = path.join(dir, 'bin');
      execFileSync('mkdir', ['-p', `${proc}/1`, `${proc}/10`, `${proc}/11`, `${proc}/12`, bin]);
      writeFileSync(`${proc}/1/cmdline`, 'node\0/usr/local/bin/orchestrator\0--repo\0/data/repo\0');
      writeFileSync(`${proc}/1/status`, 'Name:\tnode\nState:\tS (sleeping)\nPPid:\t0\n');
      writeFileSync(`${proc}/1/comm`, 'node\n');
      for (const pid of ['10', '11']) {
        writeFileSync(`${proc}/${pid}/status`, 'Name:\tnode\nState:\tS (sleeping)\nPPid:\t1\n');
        writeFileSync(`${proc}/${pid}/comm`, 'node\n');
      }
      // A zombie child of pid 1 is never reported.
      writeFileSync(`${proc}/12/status`, 'Name:\tnode\nState:\tZ (zombie)\nPPid:\t1\n');
      writeFileSync(`${proc}/12/comm`, 'node\n');
      writeFileSync(path.join(bin, 'sleep'), `#!/bin/sh\nprintf '%s\\n' '${second10}' > '${proc}/10/comm'\n`);
      chmodSync(path.join(bin, 'sleep'), 0o755);
      const body = probeScript().split('/proc').join(proc);
      const r = spawnSync('sh', ['-c', body], { encoding: 'utf8', env: { PATH: `${bin}:/usr/bin:/bin` } });
      expect(r.status).toBe(0);
      return r.stdout.split('\n');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it('the probe takes comm from the second read: a child node at the first read and git at the second is not reported', () => {
    const out = probeOn('git');
    expect(out[0]).toBe('node /usr/local/bin/orchestrator --repo /data/repo ');
    expect(out.filter((l) => l.startsWith('child '))).toEqual(['child 11 node']);
  });

  it('the probe still reports a node child seen at both reads', () => {
    const out = probeOn('node');
    expect(out.filter((l) => l.startsWith('child ')).sort()).toEqual(['child 10 node', 'child 11 node']);
  });

  it('the in-pod probe script uses only sh, cat, sed, grep, tr and sleep', () => {
    const words = new Set(probeScript().match(/\b(awk|wc|ps|head|tail|cut|sort|pgrep|find|ls)\b/g) ?? []);
    expect([...words]).toEqual([]);
  });

  // A probe directory with five daemon samples and no child, one verifier sample with a child, and the given rounds.
  // The counted daemon samples start at the millisecond times `ms` (by default 2 s apart).
  function probeDir(rounds: string[], ms: number[] = [0, 2000, 4000, 6000, 8000]) {
    const dir = mkdtempSync(path.join(tmpdir(), 'orch-smoke-probe-'));
    writeFileSync(path.join(dir, 'daemon'), 'orchestrator-abc 0 -\n'.repeat(5));
    writeFileSync(path.join(dir, 'daemon-ms'), ms.map((t) => `${1795200000000 + t}\n`).join(''));
    writeFileSync(path.join(dir, 'verifier'), 'orchestrator-verifier-x 1 42 node\n');
    writeFileSync(path.join(dir, 'rounds'), rounds.map((r) => `${r}\n`).join(''));
    writeFileSync(path.join(dir, 'skipped'), '');
    return dir;
  }
  function probeHeld(rounds: string[], ms?: number[]) {
    const dir = probeDir(rounds, ms);
    try {
      const body = [assignment('M5_CHECK_S'), assignment('M5_GAP_MS'), assignment('PROBE_SUMMARIZED'), fn('probe_gap'), fn('probe_summary'), fn('probe_held'), `PROBE_DIR='${dir}'`, 'probe_held'].join('\n');
      return runBash(body);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it('probe_held passes when the slowest round is shorter than the fixture check', () => {
    const r = probeHeld(['1', '3', '2', '4', '2']);
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('5 rounds, the slowest 4s; the longest gap between counted daemon samples 2000ms');
  });

  it('M5_GAP_MS is the fixture check less 1 s for the second read', () => {
    expect(runBash([assignment('M5_CHECK_S'), assignment('M5_GAP_MS'), 'echo "$M5_GAP_MS"'].join('\n')).stdout.trim()).toBe('4000');
  });

  it('probe_held passes when counted daemon samples are less than 4 s apart (GH-191)', () => {
    const r = probeHeld(['3', '3', '3', '3', '3'], [0, 3999, 7998, 11000, 14999]);
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('the longest gap between counted daemon samples 3999ms');
    expect(r.stdout).not.toContain('apart');
  });

  it('probe_held fails with a line naming the gap when two counted daemon samples in a row are 4 s or more apart (GH-191)', () => {
    for (const gap of [4000, 4001, 60000]) {
      // Rounds of 2 s each: the slowest-round rule alone would pass.
      const r = probeHeld(['2', '2', '2', '2', '2'], [0, 2000, 2000 + gap, 4000 + gap, 6000 + gap]);
      expect(r.status, String(gap)).not.toBe(0);
      expect(r.stdout, String(gap)).toContain(`two counted daemon samples in a row were ${gap}ms apart, not less than 4000ms (the fixture check's 5s less 1s for the second read)`);
    }
  });

  // probe_sample with a stub kc that answers each exec from `answers` in turn (`fail` for a failed exec), then the
  // probe's daemon, daemon-ms and skipped files.
  function sampled(answers: string[]) {
    const dir = mkdtempSync(path.join(tmpdir(), 'orch-smoke-sample-'));
    try {
      answers.forEach((a, i) => writeFileSync(path.join(dir, `answer${i}`), a));
      for (const f of ['daemon', 'daemon-ms', 'skipped', 'n']) writeFileSync(path.join(dir, f), '');
      const body = [
        `PROBE_SCRIPT=''`,
        `kc() { local i; i="$(wc -c <'${dir}/n' | tr -d ' ')"; echo x >>'${dir}/n'; i=$(( i / 2 )); if [ "$(cat "${dir}/answer$i")" = fail ]; then echo 'error: no such pod'; return 1; fi; cat "${dir}/answer$i"; }`,
        fn('now_ms'),
        fn('probe_sample'),
        `PROBE_DIR='${dir}'`,
        ...answers.map(() => `probe_sample orchestrator-abc orchestrator /usr/local/bin/orchestrator "$PROBE_DIR/daemon" "$PROBE_DIR/daemon-ms"`),
      ].join('\n');
      const r = runBash(body);
      expect(r.stderr).toBe('');
      expect(r.status).toBe(0);
      const read = (f: string) => readFileSync(path.join(dir, f), 'utf8').split('\n').filter((l) => l !== '');
      return { daemon: read('daemon'), ms: read('daemon-ms').map(Number), skipped: read('skipped') };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it('probe_sample records a millisecond time only for a daemon sample that counts, so skipped samples widen the gap (GH-191)', () => {
    const good = 'node /usr/local/bin/orchestrator --repo /data/repo \n';
    const wrong = 'node /usr/local/bin/orchestrator-verifier \n';
    const before = Date.now();
    const s = sampled([good, 'fail', wrong, good]);
    const after = Date.now();
    expect(s.daemon).toEqual(['orchestrator-abc 0 -', 'orchestrator-abc 0 -']);
    expect(s.skipped).toHaveLength(2);
    expect(s.ms).toHaveLength(2);
    for (const t of s.ms) {
      expect(t).toBeGreaterThanOrEqual(before - 1);
      expect(t).toBeLessThanOrEqual(after + 1);
    }
    expect(s.ms[1]!).toBeGreaterThanOrEqual(s.ms[0]!);
  });

  it('probe_held fails on a gap of 4 s or more that skipped samples fill (GH-191)', () => {
    // Daemon samples every 1.5 s, the ones between 3000 and 7500 skipped (failed exec): the counted ones around
    // them are 6000 ms apart, though no round took 5 s.
    const r = probeHeld(['1', '1', '1', '1', '1'], [0, 1500, 7500, 9000, 10500]);
    expect(r.status).not.toBe(0);
    expect(r.stdout).toContain('two counted daemon samples in a row were 6000ms apart');
  });

  it('M5_CHECK_S x 1000 is the wait of the fixture check in deploy/overlays/kind/fixture/test.js (GH-191)', () => {
    const fixture = readFileSync(path.join(path.dirname(script), 'overlays/kind/fixture/test.js'), 'utf8');
    const waits = [...fixture.matchAll(/setTimeout\([\s\S]*?\}\s*,\s*(\d+)\s*\)/g)].map((m) => Number(m[1]));
    expect(waits).toHaveLength(1);
    const checkS = Number(/^M5_CHECK_S=(\d+)$/m.exec(text)?.[1]);
    expect(checkS).toBeGreaterThan(0);
    expect(waits[0]).toBe(checkS * 1000);
  });

  it('probe_held fails with a line naming the slowest round when it took 5 s or longer', () => {
    for (const slow of ['5', '7']) {
      const r = probeHeld(['1', slow, '2', '3', '2']);
      expect(r.status, slow).not.toBe(0);
      expect(r.stdout, slow).toContain(`the slowest round took ${slow}s, not shorter than the fixture check's 5s`);
    }
  });

  it('probe_held fails when no round finished', () => {
    const r = probeHeld([]);
    expect(r.status).not.toBe(0);
    expect(r.stdout).toContain('no probe round finished');
    expect(r.stderr).toBe('');
  });

  // The script's cleanup block (its variables, cleanup and the trap) on a probe directory, ending with `exit <rc>`.
  function cleanupRun(rc: number, extra = '') {
    const dir = probeDir(['1', '3', '2']);
    const start = textLines.findIndex((l) => l === "PF_PID=''");
    const end = textLines.findIndex((l) => l === 'trap cleanup EXIT');
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    const body = ['set -euo pipefail', "REAL_AGENT_KEY='' DRY_RUN=0", fn('probe_gap'), fn('probe_summary'), ...textLines.slice(start, end + 1), `PROBE_DIR='${dir}'`, extra, `exit ${rc}`].join('\n');
    try {
      const r = runBash(body);
      return { ...r, removed: !existsSync(dir) };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it('a failure before probe_held prints the probe counts and slowest round on exit, then removes the probe files', () => {
    const r = cleanupRun(1);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('smoke: the M5 process probe when the script stopped:');
    expect(r.stderr).toContain('probe: 5 daemon samples, 0 with a child other than git; 1 verifier samples, 1 with a child; 3 rounds, the slowest 3s; the longest gap between counted daemon samples 2000ms');
    expect(r.removed).toBe(true);
  });

  it('a passing exit, or one after probe_held printed the summary, prints nothing from the probe', () => {
    for (const [rc, extra] of [[0, ''], [1, 'PROBE_SUMMARIZED=1']] as const) {
      const r = cleanupRun(rc, extra);
      expect(r.status).toBe(rc);
      expect(r.stderr).toBe('');
      expect(r.removed).toBe(true);
    }
  });

  // m5_verifier_logs with one verifier pod whose log is `log` and with pg_m5_jobs answering `rows`.
  function verifierLogs(log: string, rows: string[]) {
    const dir = mkdtempSync(path.join(tmpdir(), 'orch-smoke-logs-'));
    try {
      writeFileSync(path.join(dir, 'log'), log);
      writeFileSync(path.join(dir, 'rows'), rows.map((r) => `${r}\n`).join(''));
      const body = [
        ...['M5_PASS', 'M5_BREAK', 'M5_BREAK_OUTPUT', 'M5_PASS_OUTPUT'].map(assignment),
        `kc() { case "$1" in get) echo 'orchestrator-verifier-x 0' ;; logs) cat '${dir}/log' ;; esac; }`,
        `pg_m5_jobs() { cat '${dir}/rows'; }`,
        fn('check_output_of'),
        fn('m5_verifier_logs'),
        'm5_verifier_logs',
      ].join('\n');
      return runBash(body);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  const PASS_LOG = [
    'verifier v1 check jp SMOKE-M5-PASS',
    'check jp: npm test',
    'check jp exit: 0',
    'fixture check: ok',
    'verifier v1 verified jp SMOKE-M5-PASS',
  ];
  const breakLog = (j: string) => [
    `verifier v1 check ${j} SMOKE-M5-BREAK`,
    `check ${j}: npm test`,
    `check ${j} exit: 1`,
    'fixture check: README.md names a task that breaks the check',
    `verifier v1 checkFailed ${j} SMOKE-M5-BREAK`,
  ];

  it('m5_verifier_logs fails when there are no BREAK job rows and no BREAK log lines', () => {
    const r = verifierLogs(`${PASS_LOG.join('\n')}\n`, []);
    expect(r.status).not.toBe(0);
    expect(r.stdout).toContain('SMOKE-M5-BREAK has 0 job rows, not 2');
  });

  it('m5_verifier_logs fails with one BREAK row and its log lines, and passes with two', () => {
    const one = verifierLogs(`${[...PASS_LOG, ...breakLog('jb1')].join('\n')}\n`, ['jb1|failed|checkFailed|yes']);
    expect(one.status).not.toBe(0);
    expect(one.stdout).toContain('SMOKE-M5-BREAK has 1 job rows, not 2');
    const two = verifierLogs(`${[...PASS_LOG, ...breakLog('jb1'), ...breakLog('jb2')].join('\n')}\n`, ['jb1|failed|checkFailed|yes', 'jb2|failed|checkFailed|yes']);
    expect(two.stdout).not.toContain('job rows');
    expect(two.status).toBe(0);
  });
});

// --- M6 (GH-38): origin read with git ls-remote, on kind and against a GitHub origin (--origin). ---
describe('deploy/smoke.sh origin checks', () => {
  const BRANCHES = 'M6: git ls-remote finds a launch branch on origin for every task';
  const TRAILERS = "M6: origin's integration branch carries an Orchestrator-Task trailer commit for every task";
  const M4_B = 'M4: every integration commit carries its Orchestrator-Launch trailer';
  const skipLine = (n: string) => `smoke: skip: ${n} (dry run: nothing is executed)`;

  it('the kind dry run lists both origin checks after block B and before the M5 step, read from the daemon container', () => {
    const r = dryRun();
    expect(r.status).toBe(0);
    const out = r.stdout.split('\n');
    const b = out.indexOf(skipLine(M4_B));
    const branches = out.indexOf(skipLine(BRANCHES));
    const trailers = out.indexOf(skipLine(TRAILERS));
    const probe = out.findIndex((l) => l.startsWith('+ start_probe'));
    expect(b).toBeGreaterThanOrEqual(0);
    expect([b, branches, trailers, probe]).toEqual([b, branches, trailers, probe].sort((x, y) => x - y));
    expect(out[branches - 1]).toBe('+ origin_launch_branches');
    expect(out[trailers - 1]).toBe('+ origin_trailer_commits');
    // No --origin: no scratch repository and no reachability check.
    expect(r.stdout).not.toContain('origin_scratch');
    expect(r.stdout).not.toContain('origin_reachable');
    // On kind, origin is read by the daemon container's git in its clone, not from git-origin's bare repository.
    const text = readFileSync(script, 'utf8');
    expect(text).toMatch(/origin_git\(\) \{\n.*\n?.*kc exec "\$\(daemon_pod\)" -c orchestrator -- git -C \/data\/repo "\$@"/);
  });

  it('--dry-run --origin lists only the origin checks, touches no cluster, and calls no tool', () => {
    const r = dryRun({}, ['--origin', 'git@github.com:example/repo.git']);
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
    expect(stepsOf(r.stdout)).toEqual(['+ origin_scratch', '+ origin_reachable', '+ origin_launch_branches', '+ origin_trailer_commits']);
    for (const n of ['origin: git ls-remote reads git@github.com:example/repo.git and its refs/heads/main', BRANCHES, TRAILERS]) expect(r.stdout).toContain(skipLine(n));
    expect(r.stdout).toContain('tasks SMOKE SMOKE-PARKED SMOKE-M3-A SMOKE-M3-B; no cluster step runs');
    expect(r.stdout.trim().split('\n').at(-1)).toBe('smoke: dry run, nothing executed');
    expect(r.stdout).not.toMatch(/docker|kind |kubectl|finished_run_check/);
    expect(existsSync(calls)).toBe(false);
  });

  it('--origin takes ORIGIN_BRANCH and ORIGIN_TASKS, and prints a URL without its user information', () => {
    const r = dryRun({ ORIGIN_BRANCH: 'orchestrator/integration', ORIGIN_TASKS: 'GH-1 GH-2' }, ['--origin', 'https://x-access-token:secret123@github.com/example/repo.git']);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('checking https://github.com/example/repo.git, integration branch orchestrator/integration, tasks GH-1 GH-2');
    expect(r.stdout).not.toContain('secret123');
    // Without --origin those variables change nothing the kind run checks.
    const kind = dryRun({ ORIGIN_TASKS: '' });
    expect(kind.status).toBe(0);
    expect(kind.stdout).toContain(skipLine(BRANCHES));
  });

  it('refuses --origin without a URL and --origin with a cluster argument', () => {
    for (const args of [['--origin'], ['--origin', '--dry-run'], ['--origin', 'u', '--fresh'], ['--origin', 'u', '--break', 'pvc'], ['--fresh', '--origin', 'u']]) {
      const r = spawnSync(bash, [script, ...args], { encoding: 'utf8', env: { PATH: `${stubs}:/usr/bin:/bin` } });
      expect(r.status, args.join(' ')).toBe(2);
      expect(r.stdout, args.join(' ')).toBe('');
    }
    expect(existsSync(calls)).toBe(false);
  });

  // Not a dry run: the real git against a local bare repository, which stands in for a GitHub origin (the same commands
  // run with a git@github.com URL; only the transport differs).
  describe('--origin against a bare repository', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'orch-smoke-origin-'));
    afterAll(() => rmSync(dir, { recursive: true, force: true }));
    const g = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } });
    /** A bare origin whose main carries a squash per task in `published` (with a launch trailer unless listed in `noLaunch`) and a launch branch per task in `branches`. */
    function origin(name: string, published: string[], branches: string[], noLaunch: string[] = []) {
      const work = path.join(dir, `${name}-work`);
      const bare = path.join(dir, `${name}.git`);
      g(dir, 'init', '-q', '-b', 'main', work);
      g(work, 'commit', '-q', '--allow-empty', '-m', 'base');
      for (const t of branches) {
        g(work, 'branch', `task/${t}/l1`);
      }
      for (const t of published) {
        const trailers = noLaunch.includes(t) ? `Orchestrator-Task: ${t}` : `Orchestrator-Task: ${t}\nOrchestrator-Launch: launch-${t}`;
        g(work, 'commit', '-q', '--allow-empty', '-m', `${t}\n\n${trailers}`);
      }
      g(dir, 'clone', '-q', '--bare', work, bare);
      return `file://${bare}`;
    }
    const run = (url: string, env: Record<string, string> = {}) =>
      spawnSync(bash, [script, '--origin', url], { encoding: 'utf8', env: { PATH: `${stubs}:/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin`, ORIGIN_TASKS: 'A B', ...env } });

    it('passes when every task has a launch branch and a trailer commit on main', () => {
      const r = run(origin('good', ['A', 'B'], ['A', 'B']));
      expect(r.stderr).toBe('');
      expect(r.status).toBe(0);
      expect(r.stdout).toContain(`smoke: pass: ${BRANCHES}`);
      expect(r.stdout).toContain(`smoke: pass: ${TRAILERS}`);
      expect(r.stdout).toMatch(/A: refs\/heads\/task\/A\/l1/);
      expect(r.stdout).toMatch(/B: [0-9a-f]{40} Orchestrator-Launch: launch-B/);
      expect(r.stdout.trim().split('\n').at(-1)).toBe('smoke: ok');
      expect(existsSync(calls)).toBe(false);
    });

    it('fails at the launch branches when a task has none', () => {
      const r = run(origin('nobranch', ['A', 'B'], ['A']));
      expect(r.status).toBe(1);
      expect(r.stdout).toContain('B: (no launch branch)');
      expect(r.stderr).toContain(`smoke: FAIL: ${BRANCHES}`);
    });

    it('fails at the trailers when a task was not published, or its commit has no Orchestrator-Launch trailer', () => {
      const missing = run(origin('unpublished', ['A'], ['A', 'B']));
      expect(missing.status).toBe(1);
      expect(missing.stdout).toContain('B: (no Orchestrator-Task commit)');
      expect(missing.stderr).toContain(`smoke: FAIL: ${TRAILERS}`);
      const noLaunch = run(origin('nolaunch', ['A', 'B'], ['A', 'B'], ['B']));
      expect(noLaunch.status).toBe(1);
      expect(noLaunch.stdout).toMatch(/B: [0-9a-f]{40} Orchestrator-Launch: \(none\)/);
    });

    it('names the missing setup when origin cannot be read or has no integration branch', () => {
      const gone = run(`file://${path.join(dir, 'nothing-here.git')}`);
      expect(gone.status).toBe(1);
      expect(gone.stdout).toContain('missing setup: a credential that can read the repository');
      expect(gone.stderr).toContain('smoke: FAIL: origin: git ls-remote reads');
      const branch = run(origin('branchless', ['A', 'B'], ['A', 'B']), { ORIGIN_BRANCH: 'staging' });
      expect(branch.status).toBe(1);
      expect(branch.stdout).toContain('has no refs/heads/staging');
    });

    it('removes its scratch repository', () => {
      const tmp = mkdtempSync(path.join(dir, 'tmp-'));
      const r = run(origin('scratch', ['A', 'B'], ['A', 'B']), { TMPDIR: tmp });
      expect(r.status).toBe(0);
      expect(readdirSync(tmp)).toEqual([]);
    });
  });
});
