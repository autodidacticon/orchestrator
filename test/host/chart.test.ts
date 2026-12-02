/**
 * The Helm chart in deploy/chart/orchestrator. It must lint and render for the documented example values, render no
 * Secret, and match the kustomize github overlay pod for pod. See specs/cluster-runtime "Helm chart" and docs/kubernetes.md.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse, parseAllDocuments } from 'yaml';
import { configSchema, remoteAccessError, remoteVerifierError, storeConfigError } from '../../src/config.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const chart = path.join(root, 'deploy/chart/orchestrator');
const examples = path.join(chart, 'examples');
const hasHelm = spawnSync('helm', ['version', '--short'], { stdio: 'ignore' }).status === 0;
const hasKubectl = spawnSync('kubectl', ['version', '--client'], { stdio: 'ignore' }).status === 0;

interface Resource {
  kind: string;
  metadata: { name: string; namespace?: string; labels?: Record<string, string>; annotations?: Record<string, string> };
  data?: Record<string, string>;
  spec?: any;
}

const docs = (out: string): Resource[] => parseAllDocuments(out).map((d) => d.toJS() as Resource).filter((r) => r && r.kind);

/** `helm template <release> <chart> -n <ns> [-f file]... [--set k=v]...`: renders locally, never contacts a cluster. */
function template(opts: { release?: string; namespace?: string; files?: string[]; set?: string[] } = {}): Resource[] {
  const args = ['template', opts.release ?? 'orchestrator', chart, '-n', opts.namespace ?? 'orch'];
  for (const f of opts.files ?? []) args.push('-f', f);
  for (const s of opts.set ?? []) args.push('--set', s);
  return docs(execFileSync('helm', args, { encoding: 'utf8' }));
}

/** The error text of a render that must fail. */
function templateError(set: string[], files: string[] = []): string {
  const args = ['template', 'orchestrator', chart, '-n', 'orch', ...files.flatMap((f) => ['-f', f]), ...set.flatMap((s) => ['--set', s])];
  const r = spawnSync('helm', args, { encoding: 'utf8' });
  expect(r.status, r.stdout).not.toBe(0);
  return r.stderr;
}

const find = (rs: Resource[], kind: string, name: string) => {
  const r = rs.find((x) => x.kind === kind && x.metadata.name === name);
  if (!r) throw new Error(`${kind}/${name} not rendered; have ${rs.map((x) => `${x.kind}/${x.metadata.name}`).join(', ')}`);
  return r;
};
type Container = { name: string; env?: Array<{ name: string; value?: string; valueFrom?: any }> };
const envOf = (c: Container) => Object.fromEntries((c.env ?? []).map((e) => [e.name, e.value ?? e.valueFrom]));
const container = (d: Resource, name: string) => (d.spec.template.spec.containers as Container[]).find((c) => c.name === name) as Container;
const exampleFiles = readdirSync(examples).filter((f) => f.endsWith('.yaml')).map((f) => path.join(examples, f));
const minimal = path.join(examples, 'minimal.yaml');
const github = path.join(examples, 'github.yaml');
const parityValues = path.join(root, 'test/fixtures/chart/github-overlay.yaml');

describe.skipIf(!hasHelm)('Helm chart', () => {
  it('helm lint passes for every documented example values file', () => {
    expect(exampleFiles.map((f) => path.basename(f)).sort()).toEqual(['cloud.yaml', 'github.yaml', 'minimal.yaml']);
    for (const f of exampleFiles) {
      const r = spawnSync('helm', ['lint', chart, '-f', f], { encoding: 'utf8' });
      expect(r.status, `${f}\n${r.stdout}${r.stderr}`).toBe(0);
      expect(r.stdout).toContain('0 chart(s) failed');
    }
  });

  it('renders the daemon, worker and verifier Deployments, the Service, the ConfigMap, the Postgres Cluster, the PDB and the two NetworkPolicies, and never a Secret or a Namespace', () => {
    // examples/cloud.yaml adds the Ingress; test/deploy/cloud/cloud-chart.test.ts checks its set.
    for (const f of [minimal, github]) {
      const rs = template({ files: [f] });
      expect(rs.map((r) => `${r.kind}/${r.metadata.name}`).sort(), f).toEqual([
        'Cluster/orchestrator-postgres',
        'ConfigMap/orchestrator-config',
        'Deployment/orchestrator',
        'Deployment/orchestrator-verifier',
        'Deployment/orchestrator-worker',
        'NetworkPolicy/orchestrator-ingress',
        'NetworkPolicy/orchestrator-worker-egress',
        'PodDisruptionBudget/orchestrator',
        'Service/orchestrator',
      ]);
    }
  });

  it('refuses to render without origin.url, or with auth on and no token Secret named', () => {
    expect(templateError(['auth.existingSecret=t'])).toMatch(/origin\.url/);
    expect(templateError(['origin.url=git@example.com:o/r.git'])).toMatch(/auth\.existingSecret: name the Secret holding the API tokens/);
    expect(templateError(['postgres.cnpg.create=false'], [minimal])).toMatch(/postgres\.existingSecret/);
    // config cannot override the chart-owned keys: one origin URL, and no store URL in the ConfigMap.
    expect(templateError(['config.git.originUrl=git@other:o/r.git'], [minimal])).toMatch(/config\.git\.originUrl: set origin\.url instead/);
    expect(templateError(['config.git.workerOriginUrl=git://x/r.git'], [minimal])).toMatch(/origin\.workerUrl/);
    for (const k of ['url', 'urlFile', 'kind']) expect(templateError([`config.store.${k}=x`], [minimal]), k).toMatch(new RegExp(`config\\.store\\.${k}: the chart owns it`));
  });

  it('the daemon reads both API tokens and the pools only the worker token, from the named Secret by reference', () => {
    const rs = template({ files: [github] });
    const ref = (key: string) => ({ secretKeyRef: { name: 'orchestrator-api-tokens', key } });
    const daemon = envOf(container(find(rs, 'Deployment', 'orchestrator'), 'orchestrator'));
    expect(daemon['ORCH_OPERATOR_TOKEN']).toEqual(ref('operator'));
    expect(daemon['ORCH_WORKER_TOKEN']).toEqual(ref('worker'));
    for (const [name, c] of [['orchestrator-worker', 'worker'], ['orchestrator-verifier', 'verifier']] as const) {
      const env = envOf(container(find(rs, 'Deployment', name), c));
      expect(env['ORCH_WORKER_TOKEN'], name).toEqual(ref('worker'));
      expect(env, name).not.toHaveProperty('ORCH_OPERATOR_TOKEN');
    }
    // With auth off, no token anywhere.
    const open = template({ files: [parityValues] });
    for (const d of open.filter((r) => r.kind === 'Deployment')) for (const c of d.spec.template.spec.containers as Container[]) {
      expect(envOf(c)).not.toHaveProperty('ORCH_OPERATOR_TOKEN');
      expect(envOf(c)).not.toHaveProperty('ORCH_WORKER_TOKEN');
    }
  });

  it('no credential is a value: every Secret-backed variable is a secretKeyRef, and no example or default holds a key or password', () => {
    for (const f of exampleFiles) {
      const text = readFileSync(f, 'utf8') + readFileSync(path.join(chart, 'values.yaml'), 'utf8');
      expect(text, f).not.toMatch(/BEGIN [A-Z ]*PRIVATE KEY|sk-ant-|password:|token:\s*\S/i);
      for (const d of template({ files: [f] }).filter((r) => r.kind === 'Deployment')) {
        const pod = d.spec.template.spec;
        for (const c of [...(pod.initContainers ?? []), ...pod.containers] as Container[]) for (const e of c.env ?? []) {
          if (/TOKEN|API_KEY|PASSWORD|DATABASE_URL|^PG/.test(e.name)) expect(e.valueFrom?.secretKeyRef, `${d.metadata.name} ${e.name}`).toBeTruthy();
        }
      }
    }
  });

  it('origin.url is both REPO_URL and git.originUrl; names, apiBaseUrl and ORCH_API follow the release and namespace', () => {
    const rs = template({ release: 'ci', namespace: 'agents', files: [minimal], set: ['origin.workerUrl=git://git-origin:9418/r.git', 'integrationBranch=orchestrator/integration'] });
    const daemon = find(rs, 'Deployment', 'ci-orchestrator');
    expect(envOf(daemon.spec.template.spec.initContainers[0])['REPO_URL']).toBe('https://git.example.com/set-owner/set-repo.git');
    const cfg = parse(find(rs, 'ConfigMap', 'ci-orchestrator-config').data?.['orchestrator.yaml'] ?? '');
    expect(cfg.git).toEqual({ pushIntegration: true, originUrl: 'https://git.example.com/set-owner/set-repo.git', workerOriginUrl: 'git://git-origin:9418/r.git' });
    expect(cfg.integrationBranch).toBe('orchestrator/integration');
    expect(cfg.apiBaseUrl).toBe('http://ci-orchestrator.agents.svc:8080');
    expect(cfg.runner).toEqual({ destination: 'remote-pool', access: 'remote' });
    expect(cfg.verifier).toEqual({ mode: 'remote' });
    for (const [name, c] of [['ci-orchestrator-worker', 'worker'], ['ci-orchestrator-verifier', 'verifier']] as const) {
      expect(envOf(container(find(rs, 'Deployment', name), c))['ORCH_API']).toBe('http://ci-orchestrator.agents.svc:8080');
    }
    // The selectors carry the release, so two releases in one namespace never select each other's pods.
    expect(find(rs, 'Service', 'ci-orchestrator').spec.selector).toEqual({ 'app.kubernetes.io/name': 'orchestrator', 'app.kubernetes.io/instance': 'ci' });
    expect(find(rs, 'NetworkPolicy', 'ci-orchestrator-ingress').spec.ingress[0].from[0].podSelector.matchLabels).toEqual({ 'app.kubernetes.io/instance': 'ci' });
  });

  it("every example's orchestrator.yaml passes the daemon's own schema and startup checks (remote access, remote verification, store)", () => {
    for (const f of exampleFiles) {
      const raw = parse(find(template({ files: [f] }), 'ConfigMap', 'orchestrator-config').data?.['orchestrator.yaml'] ?? '');
      const cfg = configSchema.parse(raw);
      expect(remoteAccessError(cfg, cfg.runner.mode), f).toBeUndefined();
      expect(remoteVerifierError(cfg), f).toBeUndefined();
      // At start the URL comes from the mounted Secret file (store.urlFile); a placeholder stands in for its content.
      expect(storeConfigError({ ...cfg, store: { ...cfg.store, url: 'postgresql://placeholder/orchestrator' } }), f).toBeUndefined();
    }
  });

  it('a config change rolls the daemon: its pod carries a checksum of orchestrator.yaml; config keys merge over the derived ones', () => {
    const sum = (set: string[]) => find(template({ files: [minimal], set }), 'Deployment', 'orchestrator').spec.template.metadata.annotations['checksum/config'];
    expect(sum([])).toMatch(/^[0-9a-f]{64}$/);
    expect(sum(['config.capacity=4'])).not.toBe(sum([]));
    const cfg = parse(find(template({ files: [minimal], set: ['config.capacity=4', 'config.store.schema=team_a'] }), 'ConfigMap', 'orchestrator-config').data?.['orchestrator.yaml'] ?? '');
    expect(cfg.capacity).toBe(4);
    expect(cfg.store).toEqual({ kind: 'postgres', urlFile: '/var/run/secrets/orchestrator/postgres/uri', flushDeadlineMs: 120000, schema: 'team_a' });
  });

  it('an external Postgres: no Cluster, and the daemon mounts the named Secret key as the store URL file', () => {
    const rs = template({ files: [minimal], set: ['postgres.cnpg.create=false', 'postgres.existingSecret=pg', 'postgres.key=url'] });
    expect(rs.some((r) => r.kind === 'Cluster')).toBe(false);
    const vol = find(rs, 'Deployment', 'orchestrator').spec.template.spec.volumes.find((v: { name: string }) => v.name === 'store-url');
    expect(vol.secret).toEqual({ secretName: 'pg', defaultMode: 0o440 /* 288 */, items: [{ key: 'url', path: 'uri' }] });
  });

  it('the git environment and identity: allowlists reach the daemon file and the loops, and the identity the daemon', () => {
    const rs = template({ files: [minimal], set: ['git.env={HTTPS_PROXY}', 'runner.env={NPM_*}', 'verifier.env={CI}', 'git.name=bot', 'git.email=bot@example.com', 'worker.agent=scripted', 'worker.runnerKinds=claude-code'] });
    const cfg = parse(find(rs, 'ConfigMap', 'orchestrator-config').data?.['orchestrator.yaml'] ?? '');
    expect(cfg.git.env).toEqual(['HTTPS_PROXY']);
    expect(cfg.runner.env).toEqual(['NPM_*']);
    expect(cfg.verifier.env).toEqual(['CI']);
    const daemon = envOf(container(find(rs, 'Deployment', 'orchestrator'), 'orchestrator'));
    expect([daemon['GIT_AUTHOR_NAME'], daemon['GIT_AUTHOR_EMAIL'], daemon['GIT_COMMITTER_NAME'], daemon['GIT_COMMITTER_EMAIL']]).toEqual(['bot', 'bot@example.com', 'bot', 'bot@example.com']);
    const worker = envOf(container(find(rs, 'Deployment', 'orchestrator-worker'), 'worker'));
    expect(worker).toMatchObject({ ORCH_RUNNER_ENV: 'NPM_*', ORCH_GIT_ENV: 'HTTPS_PROXY', ORCH_WORKER_AGENT: 'scripted', ORCH_WORKER_RUNNER: 'claude-code' });
    expect(worker).not.toHaveProperty('ORCH_VERIFIER_ENV');
    const verifier = envOf(container(find(rs, 'Deployment', 'orchestrator-verifier'), 'verifier'));
    expect(verifier).toMatchObject({ ORCH_VERIFIER_ENV: 'CI', ORCH_GIT_ENV: 'HTTPS_PROXY' });
    expect(verifier).not.toHaveProperty('ORCH_RUNNER_ENV');
  });

  it('scales both pools from values, and extra NetworkPolicy allowances add to the base rules', () => {
    const rs = template({ files: [minimal], set: ['worker.replicas=3', 'verifier.replicas=2', 'networkPolicy.extraWorkerEgress[0].ports[0].port=9418', 'networkPolicy.extraIngressFrom[0].podSelector.matchLabels.app=ctl'] });
    expect(find(rs, 'Deployment', 'orchestrator-worker').spec.replicas).toBe(3);
    expect(find(rs, 'Deployment', 'orchestrator-verifier').spec.replicas).toBe(2);
    const egress = find(rs, 'NetworkPolicy', 'orchestrator-worker-egress').spec.egress;
    expect(egress).toHaveLength(4);
    expect(egress[3]).toEqual({ ports: [{ port: 9418 }] });
    expect(find(rs, 'NetworkPolicy', 'orchestrator-ingress').spec.ingress[0].from[1]).toEqual({ podSelector: { matchLabels: { app: 'ctl' } } });
    const off = template({ files: [minimal], set: ['networkPolicy.enabled=false', 'pdb.enabled=false'] });
    expect(off.some((r) => r.kind === 'NetworkPolicy' || r.kind === 'PodDisruptionBudget')).toBe(false);
  });
});

// See specs/cluster-runtime "Kubernetes runbook: install" and "Kubernetes runbook: operate". No helm needed.
describe('docs/kubernetes.md', () => {
  const doc = readFileSync(path.join(root, 'docs/kubernetes.md'), 'utf8');
  const section = (title: string) => {
    const start = doc.indexOf(`\n## ${title}\n`);
    expect(start, title).toBeGreaterThan(-1);
    const end = doc.indexOf('\n## ', start + 1);
    return doc.slice(start, end === -1 ? undefined : end);
  };

  it('covers images, Secrets, install, scaling both pools, port-forward access and the smoke script', () => {
    expect(section('Build and push the images')).toContain('docker push');
    const secrets = section('Create the Secrets');
    for (const s of ['orchestrator-api-tokens', 'kubernetes.io/ssh-auth', 'anthropic-api-key', 'existingSecret: orchestrator-postgres']) expect(secrets).toContain(s);
    expect(section('Install')).toContain('helm upgrade --install');
    const scale = section('Scale the worker and verifier pools');
    for (const s of ['worker.replicas', 'verifier.replicas', 'kubectl scale']) expect(scale).toContain(s);
    const operate = section('Operate the run');
    for (const s of ['port-forward', 'ORCH_URL', 'ORCH_REMOTE=1', 'ORCH_OPERATOR_TOKEN', 'orchestrator-ctl', 'MCP server']) expect(operate).toContain(s);
    const smoke = section('Check a deployment with the smoke script');
    for (const s of ['deploy/smoke.sh --fresh', '--origin']) expect(smoke).toContain(s);
  });
});

/** Pod labels and annotations differ by design (release label, config checksum); a ConfigMap's kustomize hash suffix too. */
function normalizePod(template: any): any {
  const t = structuredClone(template);
  t.metadata = { name: t.metadata.labels['app.kubernetes.io/name'] };
  for (const v of t.spec.volumes ?? []) if (v.configMap) v.configMap.name = v.configMap.name.replace(/-[a-z0-9]{10}$/, '');
  return t;
}
function normalizeSelector(sel: any): any {
  const s = structuredClone(sel);
  if (s?.matchLabels) {
    delete s.matchLabels['app.kubernetes.io/instance'];
    if (Object.keys(s.matchLabels).length === 0) delete s.matchLabels;
  }
  return s;
}
function normalizePolicy(spec: any): any {
  const s = structuredClone(spec);
  s.podSelector = normalizeSelector(s.podSelector);
  for (const rule of [...(s.ingress ?? []), ...(s.egress ?? [])]) for (const peer of [...(rule.from ?? []), ...(rule.to ?? [])]) if (peer.podSelector) peer.podSelector = normalizeSelector(peer.podSelector);
  return s;
}

// See specs/cluster-runtime "Helm chart matches the reference manifests".
describe.skipIf(!hasHelm || !hasKubectl)('Helm chart parity with deploy/overlays/github', () => {
  const chartRs = hasHelm && hasKubectl ? template({ files: [parityValues] }) : [];
  const kust = hasHelm && hasKubectl ? docs(execFileSync('kubectl', ['kustomize', path.join(root, 'deploy/overlays/github')], { encoding: 'utf8' })) : [];
  const kfind = (kind: string, name: string) => kust.find((r) => r.kind === kind && r.metadata.name.replace(/-[a-z0-9]{10}$/, '') === name) as Resource;

  it('the daemon, worker and verifier pod templates are the same: probes, resources, security context, mounts, git identity and keys', () => {
    for (const name of ['orchestrator', 'orchestrator-worker', 'orchestrator-verifier']) {
      const c = find(chartRs, 'Deployment', name);
      const k = kfind('Deployment', name);
      expect(normalizePod(c.spec.template), name).toEqual(normalizePod(k.spec.template));
      expect(c.spec.replicas, name).toBe(k.spec.replicas);
      expect(c.spec.strategy, name).toEqual(k.spec.strategy);
    }
  });

  it('orchestrator.yaml is the same document', () => {
    const c = parse(find(chartRs, 'ConfigMap', 'orchestrator-config').data?.['orchestrator.yaml'] ?? '');
    const k = parse(kfind('ConfigMap', 'orchestrator-config').data?.['orchestrator.yaml'] ?? '');
    expect(c).toEqual(k);
  });

  it('the PodDisruptionBudget, the NetworkPolicies, the Service and the Postgres Cluster are the same, but for the release label in selectors', () => {
    const pdb = find(chartRs, 'PodDisruptionBudget', 'orchestrator').spec;
    expect({ ...pdb, selector: normalizeSelector(pdb.selector) }).toEqual(kfind('PodDisruptionBudget', 'orchestrator').spec);
    for (const name of ['orchestrator-ingress', 'orchestrator-worker-egress']) {
      expect(normalizePolicy(find(chartRs, 'NetworkPolicy', name).spec), name).toEqual(kfind('NetworkPolicy', name).spec);
    }
    const svc = find(chartRs, 'Service', 'orchestrator').spec;
    expect({ ...svc, selector: { 'app.kubernetes.io/name': svc.selector['app.kubernetes.io/name'] } }).toEqual(kfind('Service', 'orchestrator').spec);
    expect(find(chartRs, 'Cluster', 'postgres').spec).toEqual(kfind('Cluster', 'postgres').spec);
  });
});
