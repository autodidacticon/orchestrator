/**
 * The chart's metrics and KEDA pieces (GH-37): the opt-in ScaledObjects for the worker and verifier pools, their
 * replica bounds and refusals, the query isolated to one installation, the optional ServiceMonitor and the metrics
 * token, and the NetworkPolicy peer for the scrape. Offline only: `helm lint` and `helm template`, never a cluster.
 * See openspec/changes/archive/2026-12-13-keda-autoscaling and docs/autoscaling.md.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parseAllDocuments } from 'yaml';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const chart = path.join(root, 'deploy/chart/orchestrator');
const minimal = path.join(chart, 'examples/minimal.yaml');
const github = path.join(chart, 'examples/github.yaml');
const cloud = path.join(chart, 'examples/cloud.yaml');
const hasHelm = spawnSync('helm', ['version', '--short'], { stdio: 'ignore' }).status === 0;

interface Resource {
  kind: string;
  apiVersion: string;
  metadata: { name: string; labels?: Record<string, string> };
  spec?: any;
}
interface Opts { release?: string; namespace?: string; files?: string[]; set?: string[] }
const args = (o: Opts) => [
  o.release ?? 'orchestrator', chart, '-n', o.namespace ?? 'orch',
  ...(o.files ?? [minimal]).flatMap((f) => ['-f', f]), ...(o.set ?? []).flatMap((s) => ['--set', s]),
];
const docs = (out: string): Resource[] => parseAllDocuments(out).map((d) => d.toJS() as Resource).filter((r) => r && r.kind);
const template = (o: Opts = {}) => docs(execFileSync('helm', ['template', ...args(o)], { encoding: 'utf8' }));
function templateError(o: Opts): string {
  const r = spawnSync('helm', ['template', ...args(o)], { encoding: 'utf8' });
  expect(r.status, r.stdout).not.toBe(0);
  return r.stderr;
}
const find = (rs: Resource[], kind: string, name: string) => {
  const r = rs.find((x) => x.kind === kind && x.metadata.name === name);
  if (!r) throw new Error(`${kind}/${name} not rendered; have ${rs.map((x) => `${x.kind}/${x.metadata.name}`).join(', ')}`);
  return r;
};
const of = (rs: Resource[], kind: string) => rs.filter((r) => r.kind === kind);

const PROM = 'autoscaling.prometheus.serverAddress=http://prometheus-operated.monitoring.svc:9090';
const WORKER_ON = ['autoscaling.worker.enabled=true', PROM];
const VERIFIER_ON = ['autoscaling.verifier.enabled=true', PROM];
const BOTH = ['autoscaling.worker.enabled=true', 'autoscaling.verifier.enabled=true', PROM];

describe.skipIf(!hasHelm)('Helm chart: KEDA autoscaling (GH-37)', () => {
  it('disabled by default: no ScaledObject or ServiceMonitor; the pools keep their fixed replicas (minimal, github, cloud, bare)', () => {
    const renders = [
      template(),
      template({ files: [github] }),
      template({ files: [cloud] }),
      template({ files: [], set: ['origin.url=git@example.com:o/r.git', 'auth.existingSecret=t'] }),
    ];
    for (const rs of renders) {
      expect(of(rs, 'ScaledObject')).toEqual([]);
      expect(of(rs, 'ServiceMonitor')).toEqual([]);
      const worker = rs.find((r) => r.kind === 'Deployment' && r.metadata.name.endsWith('-worker'))!;
      const verifier = rs.find((r) => r.kind === 'Deployment' && r.metadata.name.endsWith('-verifier'))!;
      expect(worker.spec).toHaveProperty('replicas');
      expect(verifier.spec).toHaveProperty('replicas');
      // No metrics token unless auth.metricsKey names one.
      const daemon = rs.find((r) => r.kind === 'Deployment' && r.metadata.labels?.['app.kubernetes.io/name'] === 'orchestrator')!;
      expect(JSON.stringify(daemon)).not.toContain('ORCH_METRICS_TOKEN');
    }
    const rs = template({ set: ['worker.replicas=3', 'verifier.replicas=2'] });
    expect(find(rs, 'Deployment', 'orchestrator-worker').spec.replicas).toBe(3);
    expect(find(rs, 'Deployment', 'orchestrator-verifier').spec.replicas).toBe(2);
  });

  it('enabled: one ScaledObject per pool targeting the release-scoped Deployment, which then has no replicas field', () => {
    const rs = template({ release: 'ci', namespace: 'agents', set: BOTH });
    const sos = of(rs, 'ScaledObject');
    expect(sos.map((s) => s.metadata.name).sort()).toEqual(['ci-orchestrator-verifier', 'ci-orchestrator-worker']);
    for (const pool of ['worker', 'verifier']) {
      const name = `ci-orchestrator-${pool}`;
      const so = find(rs, 'ScaledObject', name);
      expect(so.apiVersion).toBe('keda.sh/v1alpha1');
      expect(so.spec.scaleTargetRef).toEqual({ apiVersion: 'apps/v1', kind: 'Deployment', name });
      expect(find(rs, 'Deployment', name).spec).not.toHaveProperty('replicas');
      const [trigger] = so.spec.triggers;
      expect(trigger).toMatchObject({ type: 'prometheus', metricType: 'AverageValue' });
      expect(trigger.metadata).toMatchObject({ serverAddress: 'http://prometheus-operated.monitoring.svc:9090', threshold: '1', activationThreshold: '0', ignoreNullValues: 'false', unsafeSsl: 'false' });
      expect(trigger).not.toHaveProperty('authenticationRef');
      expect(so.spec.advanced.horizontalPodAutoscalerConfig.behavior.scaleDown.stabilizationWindowSeconds).toBe(pool === 'worker' ? 300 : 60);
      expect(so.spec).not.toHaveProperty('fallback');
    }
    const worker = find(rs, 'ScaledObject', 'ci-orchestrator-worker');
    expect(worker.spec).toMatchObject({ minReplicaCount: 0, maxReplicaCount: 4, pollingInterval: 15, cooldownPeriod: 300 });
    // Workers: claimable plus held demand, per runner, isolated to this namespace and this release's Service.
    // Only remote launches, which worker pods claim.
    expect(worker.spec.triggers[0].metadata.query).toBe('sum(max by (runner, access) (orch_worker_demand{namespace="agents",service="ci-orchestrator",access="remote"}))');
    const verifier = find(rs, 'ScaledObject', 'ci-orchestrator-verifier');
    expect(verifier.spec).toMatchObject({ minReplicaCount: 0, maxReplicaCount: 1 });
    // Verifiers: offered plus in-flight jobs.
    expect(verifier.spec.triggers[0].metadata.query).toBe('max(orch_verifier_demand{namespace="agents",service="ci-orchestrator"})');
  });

  it('each pool is opt-in on its own: the other keeps its replicas and gets no ScaledObject', () => {
    const w = template({ set: WORKER_ON });
    expect(of(w, 'ScaledObject').map((s) => s.metadata.name)).toEqual(['orchestrator-worker']);
    expect(find(w, 'Deployment', 'orchestrator-verifier').spec.replicas).toBe(1);
    const v = template({ set: VERIFIER_ON });
    expect(of(v, 'ScaledObject').map((s) => s.metadata.name)).toEqual(['orchestrator-verifier']);
    expect(find(v, 'Deployment', 'orchestrator-worker').spec.replicas).toBe(0);
  });

  it('bounds, tuning, runner filter, selector override, fallback and Prometheus auth are passed through', () => {
    const rs = template({
      release: 'ci', namespace: 'agents', files: [minimal],
      set: [
        ...BOTH,
        'autoscaling.worker.minReplicas=1', 'autoscaling.worker.maxReplicas=12', 'autoscaling.worker.threshold=2', 'autoscaling.worker.activationThreshold=0.5',
        'autoscaling.worker.pollingInterval=30', 'autoscaling.worker.cooldownPeriod=600', 'autoscaling.worker.scaleDownStabilizationSeconds=900',
        'autoscaling.worker.runners[0]=codex', 'autoscaling.worker.runners[1]=opencode', 'autoscaling.worker.runners[2]=agy',
        'autoscaling.worker.fallback.failureThreshold=3', 'autoscaling.worker.fallback.replicas=2',
        'autoscaling.verifier.minReplicas=1', 'autoscaling.verifier.maxReplicas=1',
        'autoscaling.prometheus.selector=job="orch-ci"',
        'autoscaling.prometheus.authenticationRef.name=prom-auth', 'autoscaling.prometheus.authModes=bearer',
        'autoscaling.prometheus.namespace=tenant-a', 'autoscaling.prometheus.unsafeSsl=true',
      ],
    });
    const w = find(rs, 'ScaledObject', 'ci-orchestrator-worker');
    expect(w.spec).toMatchObject({ minReplicaCount: 1, maxReplicaCount: 12, pollingInterval: 30, cooldownPeriod: 600, fallback: { failureThreshold: 3, replicas: 2 } });
    expect(w.spec.advanced.horizontalPodAutoscalerConfig.behavior.scaleDown.stabilizationWindowSeconds).toBe(900);
    expect(w.spec.triggers[0].metadata).toMatchObject({ threshold: '2', activationThreshold: '0.5', authModes: 'bearer', namespace: 'tenant-a', unsafeSsl: 'true' });
    expect(w.spec.triggers[0].metadata.query).toBe('sum(max by (runner, access) (orch_worker_demand{job="orch-ci",access="remote",runner=~"codex|opencode|agy"}))');
    expect(w.spec.triggers[0].authenticationRef).toEqual({ name: 'prom-auth', kind: 'TriggerAuthentication' });
    const v = find(rs, 'ScaledObject', 'ci-orchestrator-verifier');
    expect(v.spec).toMatchObject({ minReplicaCount: 1, maxReplicaCount: 1 });
    expect(v.spec.triggers[0].metadata.query).toBe('max(orch_verifier_demand{job="orch-ci"})');
  });

  it('bounds from a values file (float64) render as integers; min equal to max is accepted', () => {
    const rs = template({ files: [minimal, path.join(root, 'test/deploy/autoscaling-values.yaml')] });
    const w = find(rs, 'ScaledObject', 'orchestrator-worker');
    expect(w.spec).toMatchObject({ minReplicaCount: 2, maxReplicaCount: 2 });
    expect(Number.isInteger(w.spec.minReplicaCount)).toBe(true);
  });

  it('fails closed on invalid bounds and settings', () => {
    const cases: Array<[string[], RegExp]> = [
      [['autoscaling.worker.minReplicas=-1'], /autoscaling\.worker\.minReplicas: must be at least 0, got -1/],
      [['autoscaling.worker.maxReplicas=0'], /autoscaling\.worker\.maxReplicas: must be at least 1, got 0/],
      [['autoscaling.worker.minReplicas=5', 'autoscaling.worker.maxReplicas=2'], /autoscaling\.worker: minReplicas \(5\) is greater than maxReplicas \(2\)/],
      [['autoscaling.worker.maxReplicas=2.5'], /autoscaling\.worker\.maxReplicas: must be a whole number/],
      [['autoscaling.worker.maxReplicas=lots'], /autoscaling\.worker\.maxReplicas: must be a whole number/],
      [['autoscaling.worker.maxReplicas=null'], /autoscaling\.worker\.maxReplicas: must be a whole number/],
      [['autoscaling.worker.threshold=0'], /autoscaling\.worker\.threshold: must be greater than 0/],
      [['autoscaling.worker.threshold=many'], /autoscaling\.worker\.threshold: must be a number/],
      [['autoscaling.worker.activationThreshold=-1'], /autoscaling\.worker\.activationThreshold: must be at least 0/],
      [['autoscaling.worker.pollingInterval=0'], /autoscaling\.worker\.pollingInterval: must be at least 1/],
      [['autoscaling.worker.runners[0]=claude'], /autoscaling\.worker\.runners: "claude" is not a runner kind/],
    ];
    for (const [set, message] of cases) expect(templateError({ set: [...WORKER_ON, ...set] }), set.join(' ')).toMatch(message);
    expect(templateError({ set: [...VERIFIER_ON, 'autoscaling.verifier.minReplicas=2', 'autoscaling.verifier.maxReplicas=1'] })).toMatch(/autoscaling\.verifier: minReplicas \(2\) is greater than maxReplicas \(1\)/);
    // No Prometheus to ask.
    expect(templateError({ set: ['autoscaling.worker.enabled=true'] })).toMatch(/autoscaling\.prometheus\.serverAddress: name the Prometheus server/);
    expect(templateError({ set: ['autoscaling.verifier.enabled=true'] })).toMatch(/autoscaling\.prometheus\.serverAddress/);
    // A pool that pods never serve.
    expect(templateError({ set: [...WORKER_ON, 'runner.access=local'] })).toMatch(/autoscaling\.worker\.enabled: runner\.access is "local"/);
    expect(templateError({ set: [...VERIFIER_ON, 'verifierMode=local'] })).toMatch(/autoscaling\.verifier\.enabled: verifierMode is "local"/);
  });

  it('metrics token: auth.metricsKey gives the daemon ORCH_METRICS_TOKEN from the auth Secret, and nothing else gets it', () => {
    const rs = template({ set: ['auth.metricsKey=metrics', 'worker.replicas=1'] });
    const daemon = find(rs, 'Deployment', 'orchestrator');
    const env = daemon.spec.template.spec.containers[0].env as Array<{ name: string; valueFrom?: any }>;
    expect(env.find((e) => e.name === 'ORCH_METRICS_TOKEN')).toEqual({ name: 'ORCH_METRICS_TOKEN', valueFrom: { secretKeyRef: { name: 'orchestrator-api-tokens', key: 'metrics' } } });
    for (const pool of ['orchestrator-worker', 'orchestrator-verifier']) expect(JSON.stringify(find(rs, 'Deployment', pool))).not.toContain('ORCH_METRICS_TOKEN');
    expect(rs.some((r) => r.kind === 'Secret')).toBe(false);
    // Auth off: no token at all.
    expect(JSON.stringify(template({ set: ['auth.enabled=false', 'auth.metricsKey=metrics'] }))).not.toContain('ORCH_METRICS_TOKEN');
  });

  it('ServiceMonitor: scrapes /v1/metrics on port api of this release Service only, with the metrics token; refuses a scrape with no token under auth', () => {
    const rs = template({ release: 'ci', namespace: 'agents', set: ['metrics.serviceMonitor.enabled=true', 'auth.metricsKey=metrics', 'metrics.serviceMonitor.labels.release=kps'] });
    const sm = find(rs, 'ServiceMonitor', 'ci-orchestrator');
    expect(sm.apiVersion).toBe('monitoring.coreos.com/v1');
    expect(sm.metadata.labels).toMatchObject({ release: 'kps' });
    expect(sm.spec.namespaceSelector).toEqual({ matchNames: ['agents'] });
    expect(sm.spec.selector).toEqual({ matchLabels: { 'app.kubernetes.io/name': 'orchestrator', 'app.kubernetes.io/instance': 'ci' } });
    expect(sm.spec.endpoints).toEqual([{ port: 'api', path: '/v1/metrics', scheme: 'http', interval: '15s', scrapeTimeout: '10s', authorization: { type: 'Bearer', credentials: { name: 'orchestrator-api-tokens', key: 'metrics' } } }]);
    // The Service carries the selected labels; the worker and verifier Deployments do not match it (they are not Services).
    expect(find(rs, 'Service', 'ci-orchestrator').metadata.labels).toMatchObject({ 'app.kubernetes.io/name': 'orchestrator', 'app.kubernetes.io/instance': 'ci' });
    // An explicit bearer Secret wins.
    const own = find(template({ set: ['metrics.serviceMonitor.enabled=true', 'metrics.serviceMonitor.bearerSecret.name=scrape', 'metrics.serviceMonitor.bearerSecret.key=token'] }), 'ServiceMonitor', 'orchestrator');
    expect(own.spec.endpoints[0].authorization).toEqual({ type: 'Bearer', credentials: { name: 'scrape', key: 'token' } });
    // Auth off: no authorization.
    expect(find(template({ set: ['metrics.serviceMonitor.enabled=true', 'auth.enabled=false'] }), 'ServiceMonitor', 'orchestrator').spec.endpoints[0]).not.toHaveProperty('authorization');
    expect(templateError({ set: ['metrics.serviceMonitor.enabled=true'] })).toMatch(/metrics\.serviceMonitor\.enabled: with auth\.enabled the scrape needs a token; set auth\.metricsKey/);
    expect(templateError({ set: ['metrics.serviceMonitor.enabled=true', 'metrics.serviceMonitor.bearerSecret.name=scrape'] })).toMatch(/metrics\.serviceMonitor\.bearerSecret\.key/);
  });

  it('NetworkPolicy: metrics.scrapeFrom adds a rule admitting the scrape peers to the API port only; the pool rule is unchanged', () => {
    const base = find(template(), 'NetworkPolicy', 'orchestrator-ingress');
    expect(base.spec.ingress).toHaveLength(1);
    const peer = { namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': 'monitoring' } }, podSelector: { matchLabels: { 'app.kubernetes.io/name': 'prometheus' } } };
    const np = find(template({ set: ['metrics.scrapeFrom[0].namespaceSelector.matchLabels.kubernetes\\.io/metadata\\.name=monitoring', 'metrics.scrapeFrom[0].podSelector.matchLabels.app\\.kubernetes\\.io/name=prometheus'] }), 'NetworkPolicy', 'orchestrator-ingress');
    expect(np.spec.ingress).toHaveLength(2);
    expect(np.spec.ingress[0]).toEqual(base.spec.ingress[0]);
    expect(np.spec.ingress[1]).toEqual({ from: [peer], ports: [{ protocol: 'TCP', port: 8080 }] });
  });

  it('NOTES: names the autoscaled pools and warns when the network policy would drop the scrape', () => {
    // A client-side dry run with an empty kubeconfig, as test/deploy/cloud/cloud-chart.test.ts does: no cluster.
    const dir = mkdtempSync(path.join(tmpdir(), 'orch-autoscaling-chart-'));
    const kubeconfig = path.join(dir, 'kubeconfig');
    writeFileSync(kubeconfig, 'apiVersion: v1\nkind: Config\nclusters: []\ncontexts: []\nusers: []\n');
    try {
      const notes = (set: string[]) => {
        const r = spawnSync('helm', ['install', ...args({ set }), '--dry-run=client', '--kubeconfig', kubeconfig], { encoding: 'utf8', env: { ...process.env, KUBECONFIG: kubeconfig } });
        expect(r.status, r.stderr).toBe(0);
        return r.stdout.slice(r.stdout.indexOf('NOTES:'));
      };
      const fixed = notes([]);
      expect(fixed).toContain('Workers: 0 replica(s); verifiers: 1.');
      expect(fixed).not.toContain('Autoscaling');
      const on = notes(BOTH);
      expect(on).toContain('Workers: KEDA, 0 to 4 replica(s); verifiers: KEDA, 0 to 1.');
      expect(on).toContain('namespace="orch",service="orchestrator"');
      expect(on).toMatch(/WARNING: autoscaling with networkPolicy\.enabled and no metrics\.scrapeFrom/);
      expect(notes([...BOTH, 'metrics.scrapeFrom[0].podSelector.matchLabels.app=prometheus'])).not.toContain('WARNING: autoscaling');
      expect(notes([...BOTH, 'networkPolicy.enabled=false'])).not.toContain('WARNING: autoscaling');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('helm lint passes with everything on', () => {
    const r = spawnSync('helm', ['lint', chart, '-f', minimal, '--set', [...BOTH, 'metrics.serviceMonitor.enabled=true', 'auth.metricsKey=metrics', 'metrics.scrapeFrom[0].podSelector.matchLabels.app=prometheus'].join(',')], { encoding: 'utf8' });
    expect(r.status, r.stdout + r.stderr).toBe(0);
  });
});

describe('docs/autoscaling.md', () => {
  it('covers prerequisites, the metrics, the scrape, auth, network policy, installation, tuning and verification, and is linked from the runbook', () => {
    const doc = readFileSync(path.join(root, 'docs/autoscaling.md'), 'utf8');
    for (const s of ['## Prerequisites', '## The metrics', '## Scrape configuration', '## Install', '## Tuning', '## Verify', 'orch_claimable', 'orch_verify_queued', 'orch_worker_demand', 'orch_verifier_demand', 'ORCH_METRICS_TOKEN', 'metrics.scrapeFrom', 'ignoreNullValues', 'https://keda.sh/docs/2.21/scalers/prometheus/']) {
      expect(doc, s).toContain(s);
    }
    expect(readFileSync(path.join(root, 'docs/kubernetes.md'), 'utf8')).toContain('autoscaling.md');
  });
});
