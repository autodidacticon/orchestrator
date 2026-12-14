/**
 * The chart's cloud pieces: the opt-in TLS Ingress, its fail-closed refusals, and examples/cloud.yaml with both Postgres
 * modes. Offline only: `helm lint` and `helm template` (and a client-side dry run for the notes, with an empty
 * kubeconfig), never a cluster. See openspec/changes/archive/2026-12-13-m7-cloud-chart and docs/cloud-deployment.md.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { parse, parseAllDocuments } from 'yaml';
import { configSchema, remoteAccessError, remoteVerifierError, storeConfigError } from '../../../src/config.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const chart = path.join(root, 'deploy/chart/orchestrator');
const minimal = path.join(chart, 'examples/minimal.yaml');
const github = path.join(chart, 'examples/github.yaml');
const cloud = path.join(chart, 'examples/cloud.yaml');
const managed = path.join(root, 'test/deploy/cloud/managed-postgres.yaml');
const hasHelm = spawnSync('helm', ['version', '--short'], { stdio: 'ignore' }).status === 0;

interface Resource {
  kind: string;
  metadata: { name: string; labels?: Record<string, string>; annotations?: Record<string, string> };
  data?: Record<string, string>;
  spec?: any;
}
type Env = { name: string; value?: string; valueFrom?: any };
type Container = { name: string; env?: Env[]; image: string; volumeMounts?: Array<{ name: string }> };

interface Opts { release?: string; namespace?: string; files?: string[]; set?: string[] }
const args = (o: Opts) => [
  o.release ?? 'orchestrator', chart, '-n', o.namespace ?? 'orch',
  ...(o.files ?? []).flatMap((f) => ['-f', f]), ...(o.set ?? []).flatMap((s) => ['--set', s]),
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
const kinds = (rs: Resource[]) => rs.map((r) => `${r.kind}/${r.metadata.name}`).sort();
const pod = (d: Resource) => d.spec.template.spec;
const containers = (d: Resource): Container[] => [...(pod(d).initContainers ?? []), ...pod(d).containers];
const envNames = (d: Resource) => containers(d).flatMap((c) => (c.env ?? []).map((e) => e.name));
const config = (rs: Resource[], name = 'orchestrator-config') => parse(find(rs, 'ConfigMap', name).data?.['orchestrator.yaml'] ?? '');

// A minimal Ingress on top of examples/minimal.yaml, for the field and refusal checks.
const host = 'orch.example.com';
const ingressOn = ['ingress.enabled=true', `ingress.hosts[0].host=${host}`, 'ingress.tls[0].secretName=orch-tls', `ingress.tls[0].hosts[0]=${host}`];

describe.skipIf(!hasHelm)('Helm chart: TLS Ingress', () => {
  it('existing defaults render no Ingress (minimal, github, and the chart defaults with only the required values)', () => {
    for (const f of [minimal, github]) expect(template({ files: [f] }).some((r) => r.kind === 'Ingress'), f).toBe(false);
    const bare = template({ set: ['origin.url=git@example.com:o/r.git', 'auth.existingSecret=t'] });
    expect(bare.some((r) => r.kind === 'Ingress')).toBe(false);
    expect(find(bare, 'Service', 'orchestrator').spec.type).toBe('ClusterIP');
  });

  it('renders class, annotations, hosts, paths and TLS, routing every path to the release Service port api; release-scoped name', () => {
    const rs = template({
      release: 'ci', namespace: 'agents', files: [minimal],
      set: [
        'ingress.enabled=true', 'ingress.className=nginx', 'ingress.annotations.cert-manager\\.io/cluster-issuer=letsencrypt',
        `ingress.hosts[0].host=${host}`, 'ingress.hosts[0].paths[0].path=/v1', 'ingress.hosts[0].paths[0].pathType=Prefix',
        'ingress.hosts[0].paths[1].path=/healthz', 'ingress.hosts[0].paths[1].pathType=Exact',
        'ingress.hosts[1].host=alt.example.com',
        'ingress.tls[0].secretName=orch-tls', `ingress.tls[0].hosts[0]=${host}`, 'ingress.tls[0].hosts[1]=alt.example.com',
      ],
    });
    const ing = find(rs, 'Ingress', 'ci-orchestrator');
    expect(ing).toMatchObject({ apiVersion: 'networking.k8s.io/v1' });
    expect(ing.metadata.annotations).toEqual({ 'cert-manager.io/cluster-issuer': 'letsencrypt' });
    expect(ing.metadata.labels?.['app.kubernetes.io/part-of']).toBe('orchestrator');
    expect(ing.spec.ingressClassName).toBe('nginx');
    expect(ing.spec.tls).toEqual([{ secretName: 'orch-tls', hosts: [host, 'alt.example.com'] }]);
    const backend = { service: { name: 'ci-orchestrator', port: { name: 'api' } } };
    expect(ing.spec.rules).toEqual([
      { host, http: { paths: [{ path: '/v1', pathType: 'Prefix', backend }, { path: '/healthz', pathType: 'Exact', backend }] } },
      // No paths given: one path /, Prefix.
      { host: 'alt.example.com', http: { paths: [{ path: '/', pathType: 'Prefix', backend }] } },
    ]);
    // The backend is the chart's own Service, whose port is named api.
    const svc = find(rs, 'Service', 'ci-orchestrator');
    expect(svc.spec.type).toBe('ClusterIP');
    expect(svc.spec.ports).toEqual([{ name: 'api', port: 8080, targetPort: 'api' }]);
    // The chart renders no Secret, not even the TLS one.
    expect(rs.some((r) => r.kind === 'Secret')).toBe(false);
  });

  it('no className: no ingressClassName (the cluster default); fullnameOverride names the Ingress and its backend', () => {
    const ing = find(template({ files: [minimal], set: [...ingressOn, 'fullnameOverride=orch'] }), 'Ingress', 'orch');
    expect(ing.spec).not.toHaveProperty('ingressClassName');
    expect(ing.metadata).not.toHaveProperty('annotations');
    expect(ing.spec.rules[0].http.paths[0].backend.service.name).toBe('orch');
    // A release whose name already contains "orchestrator" keeps it as the fullname.
    expect(find(template({ release: 'team-orchestrator', files: [minimal], set: ingressOn }), 'Ingress', 'team-orchestrator')).toBeTruthy();
  });

  it('fails closed: auth off, no host, an empty host, no TLS, an incomplete TLS entry, or a host without TLS', () => {
    const on = { files: [minimal] };
    expect(templateError({ ...on, set: [...ingressOn, 'auth.enabled=false'] })).toMatch(/ingress\.enabled: .*auth\.enabled must be true/);
    expect(templateError({ ...on, set: ['ingress.enabled=true', 'ingress.tls[0].secretName=s', `ingress.tls[0].hosts[0]=${host}`] })).toMatch(/ingress\.hosts: give at least one host/);
    expect(templateError({ ...on, set: [...ingressOn, 'ingress.hosts[1].paths[0].path=/'] })).toMatch(/ingress\.hosts\[1\]\.host: every Ingress rule needs a host/);
    expect(templateError({ ...on, set: ['ingress.enabled=true', `ingress.hosts[0].host=${host}`] })).toMatch(/ingress\.tls: the Ingress serves the API only over TLS/);
    expect(templateError({ ...on, set: ['ingress.enabled=true', `ingress.hosts[0].host=${host}`, `ingress.tls[0].hosts[0]=${host}`] })).toMatch(/ingress\.tls\[0\]\.secretName: name the existing kubernetes\.io\/tls Secret/);
    expect(templateError({ ...on, set: ['ingress.enabled=true', `ingress.hosts[0].host=${host}`, 'ingress.tls[0].secretName=s'] })).toMatch(/ingress\.tls\[0\]\.hosts: list the hosts/);
    expect(templateError({ ...on, set: [...ingressOn, 'ingress.hosts[1].host=other.example.com'] })).toMatch(/ingress\.tls: the host other\.example\.com has no TLS entry/);
    // The cloud example with auth off, or with its TLS removed, is refused too.
    expect(templateError({ files: [cloud], set: ['auth.enabled=false'] })).toMatch(/auth\.enabled must be true/);
    expect(templateError({ files: [cloud], set: ['ingress.tls=null'] })).toMatch(/ingress\.tls: the Ingress serves the API only over TLS/);
    // The M6 refusal still applies first-hand: auth on needs the token Secret.
    expect(templateError({ set: ['origin.url=git@example.com:o/r.git', ...ingressOn] })).toMatch(/auth\.existingSecret/);
  });

  it('the Ingress leaves the in-cluster URLs, the Service type and the base NetworkPolicy rules as they were', () => {
    const off = template({ files: [minimal] });
    const on = template({ files: [minimal], set: ingressOn });
    expect(config(on)).toEqual(config(off));
    expect(config(on).apiBaseUrl).toBe('http://orchestrator.orch.svc:8080');
    expect(find(on, 'Service', 'orchestrator').spec).toEqual(find(off, 'Service', 'orchestrator').spec);
    for (const name of ['orchestrator-ingress', 'orchestrator-worker-egress']) expect(find(on, 'NetworkPolicy', name).spec, name).toEqual(find(off, 'NetworkPolicy', name).spec);
    expect(kinds(on)).toEqual([...kinds(off), 'Ingress/orchestrator'].sort());
  });
});

describe.skipIf(!hasHelm)('examples/cloud.yaml', () => {
  const rs = hasHelm ? template({ files: [cloud] }) : [];
  const deployments = () => rs.filter((r) => r.kind === 'Deployment');

  it('helm lint passes for the cloud example alone and with the managed-Postgres layer', () => {
    for (const files of [[cloud], [cloud, managed]]) {
      const r = spawnSync('helm', ['lint', chart, ...files.flatMap((f) => ['-f', f])], { encoding: 'utf8' });
      expect(r.status, `${files}\n${r.stdout}${r.stderr}`).toBe(0);
      expect(r.stdout).toContain('0 chart(s) failed');
    }
  });

  it('renders the M6 resources plus the Ingress, and no Secret or Namespace', () => {
    expect(kinds(rs)).toEqual([
      'Cluster/orchestrator-postgres', 'ConfigMap/orchestrator-config',
      'Deployment/orchestrator', 'Deployment/orchestrator-verifier', 'Deployment/orchestrator-worker',
      'Ingress/orchestrator', 'NetworkPolicy/orchestrator-ingress', 'NetworkPolicy/orchestrator-worker-egress',
      'PodDisruptionBudget/orchestrator', 'Service/orchestrator',
    ]);
  });

  it('explicit registry and tag, the pull Secret on every pod, and the TLS Ingress on the placeholder host', () => {
    const { version } = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
    expect(parse(readFileSync(path.join(chart, 'Chart.yaml'), 'utf8')).appVersion).toBe(version);
    for (const d of deployments()) {
      expect(pod(d).imagePullSecrets, d.metadata.name).toEqual([{ name: 'registry-pull' }]);
      const image = d.metadata.name === 'orchestrator-worker' ? 'orchestrator-worker-claude' : 'orchestrator';
      for (const c of containers(d)) expect(c.image, `${d.metadata.name}/${c.name}`).toBe(`registry.example.com/set-owner/${image}:${version}`);
    }
    const ing = find(rs, 'Ingress', 'orchestrator');
    expect(ing.spec.ingressClassName).toBe('set-ingress-class');
    expect(ing.spec.tls).toEqual([{ secretName: 'orchestrator-tls', hosts: ['orchestrator.set-domain.example.com'] }]);
    expect(ing.spec.rules[0].http.paths[0].backend).toEqual({ service: { name: 'orchestrator', port: { name: 'api' } } });
  });

  it('CloudNativePG mode: the Cluster on the example storage class, the daemon mounting its app Secret', () => {
    const cluster = find(rs, 'Cluster', 'orchestrator-postgres');
    expect(cluster.spec.storage).toEqual({ size: '10Gi', storageClass: 'set-storage-class' });
    expect(cluster.spec.instances).toBe(2);
    const vol = pod(find(rs, 'Deployment', 'orchestrator')).volumes.find((v: { name: string }) => v.name === 'store-url');
    expect(vol.secret).toMatchObject({ secretName: 'orchestrator-postgres-app', items: [{ key: 'uri', path: 'uri' }] });
  });

  it('managed-Postgres mode: no Cluster, the daemon mounting the existing Secret key; the store URL is never a value', () => {
    const m = template({ files: [cloud, managed] });
    expect(m.some((r) => r.kind === 'Cluster')).toBe(false);
    expect(kinds(m)).toEqual(kinds(rs).filter((k) => !k.startsWith('Cluster/')));
    const vol = pod(find(m, 'Deployment', 'orchestrator')).volumes.find((v: { name: string }) => v.name === 'store-url');
    expect(vol.secret).toEqual({ secretName: 'orchestrator-postgres', defaultMode: 0o440, items: [{ key: 'uri', path: 'uri' }] });
    expect(config(m).store).toEqual({ kind: 'postgres', urlFile: '/var/run/secrets/orchestrator/postgres/uri', flushDeadlineMs: 120000 });
    for (const d of m.filter((r) => r.kind === 'Deployment')) expect(envNames(d).filter((n) => /DATABASE_URL|^PG/.test(n)), d.metadata.name).toEqual([]);
    // Without a Secret name, managed mode is refused (the M6 required value).
    expect(templateError({ files: [cloud], set: ['postgres.cnpg.create=false'] })).toMatch(/postgres\.existingSecret/);
  });

  it('keeps the M6 credential split: operator token in the daemon only, model key in the workers only, one git key per pool', () => {
    const daemon = find(rs, 'Deployment', 'orchestrator');
    const worker = find(rs, 'Deployment', 'orchestrator-worker');
    const verifier = find(rs, 'Deployment', 'orchestrator-verifier');
    expect(envNames(daemon)).toContain('ORCH_OPERATOR_TOKEN');
    for (const d of [worker, verifier]) {
      expect(envNames(d), d.metadata.name).not.toContain('ORCH_OPERATOR_TOKEN');
      expect(envNames(d), d.metadata.name).toContain('ORCH_WORKER_TOKEN');
    }
    expect(envNames(worker)).toContain('ANTHROPIC_API_KEY');
    for (const d of [daemon, verifier]) expect(envNames(d), d.metadata.name).not.toContain('ANTHROPIC_API_KEY');
    const keySecrets = (d: Resource) => pod(d).volumes.filter((v: any) => v.secret && /git/.test(v.secret.secretName)).map((v: any) => v.secret.secretName);
    expect(keySecrets(daemon)).toEqual(['orchestrator-git-daemon']);
    expect(keySecrets(worker)).toEqual(['orchestrator-git-worker']);
    expect(keySecrets(verifier)).toEqual(['orchestrator-git-verifier']);
    for (const d of deployments()) for (const c of containers(d)) for (const e of c.env ?? []) {
      if (/TOKEN|API_KEY|PASSWORD|DATABASE_URL|^PG/.test(e.name)) expect(e.valueFrom?.secretKeyRef, `${d.metadata.name} ${e.name}`).toBeTruthy();
    }
  });

  it('holds no credential value, and only marked placeholders for deployment-specific values', () => {
    const text = readFileSync(cloud, 'utf8') + readFileSync(managed, 'utf8');
    expect(text).not.toMatch(/BEGIN [A-Z ]*PRIVATE KEY|sk-ant-|password:|token:\s*\S|postgres(ql)?:\/\//i);
    const values = parse(readFileSync(cloud, 'utf8'));
    expect(values.image.repository).toMatch(/set-owner/);
    expect(values.origin.url).toMatch(/set-owner\/set-repo/);
    expect(values.postgres.cnpg.storage.storageClass).toMatch(/^set-/);
    expect(values.ingress.className).toMatch(/^set-/);
    expect(values.ingress.hosts[0].host).toMatch(/set-.*\.example\.com$/);
  });

  it('the Ingress keeps in-cluster URLs; the controller peer follows the base ingress peer', () => {
    const cfg = config(rs);
    expect(cfg.apiBaseUrl).toBe('http://orchestrator.orch.svc:8080');
    for (const [name, c] of [['orchestrator-worker', 'worker'], ['orchestrator-verifier', 'verifier']] as const) {
      const env = (pod(find(rs, 'Deployment', name)).containers as Container[]).find((x) => x.name === c)?.env ?? [];
      expect(env.find((e) => e.name === 'ORCH_API')?.value, name).toBe('http://orchestrator.orch.svc:8080');
    }
    expect(find(rs, 'Service', 'orchestrator').spec.type).toBe('ClusterIP');
    const from = find(rs, 'NetworkPolicy', 'orchestrator-ingress').spec.ingress[0].from;
    expect(from[0].podSelector.matchLabels).toEqual({ 'app.kubernetes.io/instance': 'orchestrator' });
    expect(from[1]).toEqual({
      namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': 'set-ingress-namespace' } },
      podSelector: { matchLabels: { 'app.kubernetes.io/name': 'set-ingress-controller' } },
    });
  });

  it("the cloud orchestrator.yaml passes the daemon's own schema and startup checks, in both Postgres modes", () => {
    for (const files of [[cloud], [cloud, managed]]) {
      const cfg = configSchema.parse(config(template({ files })));
      expect(remoteAccessError(cfg, cfg.runner.mode), `${files}`).toBeUndefined();
      expect(remoteVerifierError(cfg), `${files}`).toBeUndefined();
      expect(storeConfigError({ ...cfg, store: { ...cfg.store, url: 'postgresql://placeholder/orchestrator' } }), `${files}`).toBeUndefined();
    }
  });
});

// The notes come from a client-side dry run with an empty kubeconfig, so no cluster can be contacted.
describe.skipIf(!hasHelm)('NOTES.txt with the Ingress', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'orch-cloud-chart-'));
  const kubeconfig = path.join(dir, 'kubeconfig');
  writeFileSync(kubeconfig, 'apiVersion: v1\nkind: Config\nclusters: []\ncontexts: []\nusers: []\n');
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const notes = (o: Opts) => {
    const r = spawnSync('helm', ['install', ...args(o), '--dry-run=client', '--kubeconfig', kubeconfig], { encoding: 'utf8', env: { ...process.env, KUBECONFIG: kubeconfig } });
    expect(r.status, r.stderr).toBe(0);
    return r.stdout.slice(r.stdout.indexOf('NOTES:'));
  };

  it('names the HTTPS URL, and warns only when the ingress policy has no controller peer', () => {
    const bare = notes({ files: [minimal], set: ingressOn });
    expect(bare).toContain(`export ORCH_URL=https://${host}`);
    expect(bare).toMatch(/WARNING: ingress\.enabled with networkPolicy\.enabled and no networkPolicy\.extraIngressFrom/);
    expect(notes({ files: [cloud] })).not.toContain('networkPolicy.extraIngressFrom: the');
    expect(notes({ files: [cloud] })).not.toMatch(/WARNING: ingress\.enabled/);
    expect(notes({ files: [minimal], set: [...ingressOn, 'networkPolicy.enabled=false'] })).not.toMatch(/WARNING: ingress\.enabled/);
    expect(notes({ files: [minimal] })).not.toContain('Through the Ingress');
  });
});

// specs/cluster-runtime "Cloud deployment guide". No helm needed.
describe('docs/cloud-deployment.md', () => {
  const doc = readFileSync(path.join(root, 'docs/cloud-deployment.md'), 'utf8');
  const section = (title: string) => {
    const start = doc.indexOf(`\n## ${title}\n`);
    expect(start, title).toBeGreaterThan(-1);
    const end = doc.indexOf('\n## ', start + 1);
    return doc.slice(start, end === -1 ? undefined : end);
  };

  it('covers offline validation, operator inputs, Ingress access and the live checklist, and is linked from the runbook', () => {
    const offline = section('Validate offline');
    for (const s of ['helm lint', 'helm template', 'examples/cloud.yaml', 'test/deploy/cloud/managed-postgres.yaml', 'test/deploy/cloud']) expect(offline).toContain(s);
    const inputs = section('Operator-supplied inputs');
    for (const s of ['image.repository', 'imagePullSecrets', 'storageClass', 'postgres.existingSecret', 'ingress.className', 'ingress.tls', 'networkPolicy.extraIngressFrom', 'auth.existingSecret', 'anthropic-api-key']) expect(inputs).toContain(s);
    const access = section('Reach the API through the Ingress');
    for (const s of ['ORCH_URL=https://', 'ORCH_OPERATOR_TOKEN']) expect(access).toContain(s);
    const live = section('Live verification checklist');
    for (const s of ['M3', 'M5', 'M6', '- [ ]']) expect(live).toContain(s);
    expect(doc).toMatch(/no live-cloud acceptance/i);
    expect(doc).toContain('#37');
    expect(readFileSync(path.join(root, 'docs/kubernetes.md'), 'utf8')).toContain('cloud-deployment.md');
  });
});
