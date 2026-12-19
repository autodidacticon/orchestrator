/**
 * Target artifacts, omission contracts, binding provenance, and handover gate checks for negotiated pull claims.
 * Re-exported by `src/launch/negotiation.ts`. See specs/pull-runner and specs/model-selection.
 */
import { timingSafeEqual } from 'node:crypto';
import { secretHash } from '../agent/auth.js';
import { templateEffortConflict } from '../runner/command.js';
import { RUNNER_DESCRIPTORS } from '../runner/registry.js';
import type { CommitPolicy, Effort, RunnerKind } from '../runner/selection.js';
import {
  type BindingTarget,
  canonicalJson,
  contentDigest,
  type NegotiationRefusal,
  type NegotiationRequest,
  type PendingBinding,
  refusal,
  type SourceProfile,
} from './negotiation.js';

export interface BindingArtifacts {
  revision: string;
  digest: string;
  stagedAt: number;
  access: 'local' | 'remote';
  staged?: string[];
  removed?: string[];
}

export interface BoundBinding extends Omit<PendingBinding, 'state' | 'expiresAt' | 'promotion'> {
  state: 'bound';
  boundAt: number;
  deliveredAt?: number;
}

export function activeBinding(launch: { pendingBinding?: PendingBinding }, now: number): PendingBinding | undefined {
  const b = launch.pendingBinding;
  return b && b.state === 'pending' && (b.expiresAt > now || b.promotion !== undefined) ? b : undefined;
}

export function unexpiredBinding(launch: { pendingBinding?: PendingBinding }, now: number): PendingBinding | undefined {
  const b = launch.pendingBinding;
  return b && b.state === 'pending' && b.expiresAt > now ? b : undefined;
}

export function publicBinding<B extends PendingBinding | BoundBinding>(b: B): Omit<B, 'keyHash' | 'credentialHash'> {
  const { keyHash: _keyHash, credentialHash: _credentialHash, ...rest } = b;
  return rest;
}

const sameHash = (x: string, y: string): boolean => {
  const a = Buffer.from(x, 'hex');
  const c = Buffer.from(y, 'hex');
  return a.length === 32 && c.length === 32 && timingSafeEqual(a, c);
};

export function sameKey(b: Pick<PendingBinding, 'keyHash'>, req: Pick<NegotiationRequest, 'keyHash'>): boolean {
  return sameHash(b.keyHash, req.keyHash);
}

export function completeBinding(p: PendingBinding, now: number): BoundBinding {
  const { state: _state, expiresAt: _expiresAt, promotion: _promotion, ...rest } = p;
  return { ...rest, state: 'bound', boundAt: now };
}

export function undelivered(launch: { binding?: BoundBinding; lastSignal?: string }): boolean {
  return launch.binding !== undefined && launch.binding.deliveredAt === undefined && (launch.lastSignal === undefined || launch.lastSignal === 'claimed');
}

export function credentialHashOf(bearer: string | undefined): string | undefined {
  return typeof bearer === 'string' && bearer !== '' ? secretHash(bearer) : undefined;
}

export function sameCredential(b: Pick<PendingBinding, 'credentialHash'>, credentialHash: string | undefined): boolean {
  if (b.credentialHash === undefined && credentialHash === undefined) return true;
  if (b.credentialHash === undefined || credentialHash === undefined) return false;
  return sameHash(b.credentialHash, credentialHash);
}

export function negotiatedRecord(launch: { binding?: BoundBinding; pendingBinding?: PendingBinding }): BoundBinding | PendingBinding | undefined {
  return launch.binding ?? launch.pendingBinding;
}

export function ownershipRefusal(
  b: PendingBinding | BoundBinding,
  req: NegotiationRequest,
  credentialHash: string | undefined,
  launch: { launchId: string; taskId: string },
  caller?: { attachment?: string; nativeCoordinator?: string },
): NegotiationRefusal | undefined {
  const credentialOk = sameCredential(b, credentialHash);
  const keyOk = sameKey(b, req);
  const sameCoordinator = b.nativeCoordinator === caller?.nativeCoordinator && (!b.nativeCoordinator || b.attachment === caller?.attachment);
  if (!credentialOk || !keyOk || !sameCoordinator) {
    return refusal(409, 'claimNotOwned', `worker ${b.workerId} has a negotiated binding for ${launch.taskId}; a repeated claim must present the credential and claimKey of the first`, {
      launchId: launch.launchId,
    });
  }
  if (b.executionProfileDigest !== req.executionProfile.digest) {
    return refusal(409, 'profileChanged', `the negotiated binding for ${launch.taskId} was made for execution profile ${b.executionProfileDigest}; it is not replaced`, {
      launchId: launch.launchId,
      executionProfileDigest: b.executionProfileDigest,
    });
  }
  return undefined;
}

/**
 * The runner-specific files a launch's `.orchestrator/` directory can hold besides the brief,
 * derived from `RUNNER_DESCRIPTORS`.
 */
export const RUNNER_ARTIFACT_FILES: Readonly<Record<RunnerKind, readonly string[]>> = Object.freeze(
  Object.fromEntries(RUNNER_DESCRIPTORS.map((d) => [d.kind, d.artifactFiles])) as Record<RunnerKind, readonly string[]>,
);

/** The staged name of a brief file for one artifact revision: renamed into place only at completion. */
export const stagedName = (file: 'brief.json' | 'brief.md', revision: string): string => `${file}.${revision}.staged`;

/** The launch fields a binding fixes: the target's runner, model, controlled effort (absent for an omission) and commit policy. */
export function boundFields(target: BindingTarget): { runner: RunnerKind; model: string; effort: Effort | undefined; commitPolicy: CommitPolicy } {
  return { runner: target.runner, model: target.model, effort: target.effort ?? undefined, commitPolicy: target.commitPolicy };
}

/** A launch as its binding executes it: the source row with the target's runner, model, effort and commit policy. */
export function boundView<L extends { runner?: RunnerKind; model?: string; effort?: Effort; commitPolicy?: CommitPolicy }>(launch: L, target: BindingTarget): L {
  const f = boundFields(target);
  const out: L = { ...launch, runner: f.runner, model: f.model, commitPolicy: f.commitPolicy };
  if (f.effort === undefined) delete out.effort;
  else out.effort = f.effort;
  return out;
}

/** Whether a binding record is an omission binding, keyed on the recorded action. */
export function isOmissionBinding(b: { target: Pick<BindingTarget, 'effortAction'> } | undefined): boolean {
  return b?.target.effortAction === 'omit';
}

/** Every way a binding record breaks the omission contract; empty when consistent. */
export function omissionRecordProblems(b: Pick<PendingBinding, 'target' | 'source' | 'ruleId' | 'effortRuleId' | 'warning'>): string[] {
  const t = b.target;
  const omit = t.effortAction === 'omit';
  const out: string[] = [];
  if ((t.effort === null) !== omit) out.push(`effective effort ${String(t.effort)} with effort action ${t.effortAction}`);
  if (omit !== (t.effortControl === 'unadjustable')) out.push(`effort control ${t.effortControl} with effort action ${t.effortAction}`);
  if (!omit) return out;
  if (t.runner !== 'opencode') out.push(`an omission binding targets ${t.runner}; only an OpenCode target may omit effort`);
  if (b.source?.effort === undefined) out.push('an omission binding does not keep the requested source effort');
  if ((b.effortRuleId ?? b.ruleId) === undefined) out.push('an omission binding names no exact rule');
  if (b.warning && (b.warning.effortLoss?.direction !== 'omitted' || b.warning.effortLoss.effective !== null)) out.push('the warning does not record the effort as omitted');
  return out;
}

/** The runner settings block a claim response of an omission binding carries, dropping any default `effort`. */
export function omissionSafeSettings<S extends { effort?: unknown }>(settings: S, b: { target: Pick<BindingTarget, 'effortAction'> } | undefined): S {
  if (!isOmissionBinding(b) || !('effort' in settings)) return settings;
  const out = { ...settings };
  delete out.effort;
  return out;
}

/** What a rebuilt brief states about its binding: source and effective profiles, rule, policy and warning. */
export interface BriefBinding {
  bindingId: string;
  outcome: 'exact' | 'translated';
  source?: SourceProfile;
  effective: BindingTarget;
  ruleId?: string;
  effortRuleId?: string;
  matrix: string;
  matrixDigest: string;
  policyDigest: string;
  effort?: EffortProvenance;
  worker?: { id: string; executionProfileDigest: string };
  warning?: { id: string; message: string; effort?: EffortOutcome };
}

export function briefBindingOf(b: PendingBinding | BoundBinding): BriefBinding {
  const effort = effortProvenanceOf(b);
  return {
    bindingId: b.bindingId,
    outcome: b.outcome,
    ...(b.source ? { source: b.source } : {}),
    effective: b.target,
    ...(b.ruleId ? { ruleId: b.ruleId } : {}),
    ...(b.effortRuleId ? { effortRuleId: b.effortRuleId } : {}),
    matrix: b.matrix,
    matrixDigest: b.matrixDigest,
    policyDigest: b.policyDigest,
    effort,
    worker: { id: b.workerId, executionProfileDigest: b.executionProfileDigest },
    ...(b.warning ? { warning: { id: b.warning.id, message: b.warning.message, effort: effort.outcome } } : {}),
  };
}

export type EffortOutcome = 'preserved' | 'remapped' | 'unadjustable';

export interface EffortProvenance {
  outcome: EffortOutcome;
  requested?: Effort;
  effective: Effort | null;
  control: BindingTarget['effortControl'];
  action: BindingTarget['effortAction'];
  lossy: boolean;
  kindFallback?: true;
  direction?: 'up' | 'down' | 'omitted';
  ruleId?: string;
}

export interface ProfileResolution {
  version: 1;
  stage: 'provisional' | 'final';
  bindingId: string;
  outcome: 'exact' | 'translated';
  requested: { runner?: RunnerKind; model?: string; effort?: Effort };
  source?: SourceProfile;
  effective: BindingTarget;
  servingRoute: { runner: RunnerKind; author: string; servingProvider?: string; endpointPolicy?: string; endpointPolicyDigest?: string };
  deployment?: BindingTarget['deployment'];
  adapterDigest?: string;
  effort: EffortProvenance;
  worker: { id: string; attachment?: string; access: 'local' | 'remote'; protocol: number; executionProfileDigest: string };
  matrix: string;
  matrixDigest: string;
  policyDigest: string;
  graphRev: string;
  ruleId?: string;
  effortRuleId?: string;
  warning?: { id: string; message: string; effort: EffortOutcome };
  reservedAt: number;
  boundAt?: number;
}

export function effortOutcomeOf(b: { target: Pick<BindingTarget, 'effortAction'> }): EffortOutcome {
  if (b.target.effortAction === 'omit') return 'unadjustable';
  if (b.target.effortAction === 'remap') return 'remapped';
  return 'preserved';
}

const EFFORT_RANK: Readonly<Record<Effort, number>> = { low: 0, medium: 1, high: 2, xhigh: 3, max: 4, ultra: 5 };

function effortProvenanceOf(b: PendingBinding | BoundBinding): EffortProvenance {
  const t = b.target;
  const outcome = effortOutcomeOf(b);
  const loss = b.warning?.effortLoss ?? undefined;
  const requested = loss?.requested ?? b.source?.effort;
  const changed = requested !== undefined && t.effort !== null && t.effort !== requested;
  const kindFallback = outcome === 'preserved' && changed;
  const direction: EffortProvenance['direction'] =
    outcome === 'preserved' && !kindFallback
      ? undefined
      : (loss?.direction ?? (outcome === 'unadjustable' ? 'omitted' : changed ? (EFFORT_RANK[t.effort!] > EFFORT_RANK[requested!] ? 'up' : 'down') : undefined));
  const rule = outcome === 'preserved' ? undefined : (b.effortRuleId ?? (outcome === 'unadjustable' ? b.ruleId : undefined));
  return {
    outcome,
    ...(requested !== undefined ? { requested } : {}),
    effective: t.effort,
    control: t.effortControl,
    action: t.effortAction,
    lossy: outcome !== 'preserved' || kindFallback,
    ...(kindFallback ? { kindFallback: true as const } : {}),
    ...(direction ? { direction } : {}),
    ...(rule ? { ruleId: rule } : {}),
  };
}

export function profileResolutionOf(b: PendingBinding | BoundBinding): ProfileResolution {
  const t = b.target;
  const effort = effortProvenanceOf(b);
  return {
    version: 1,
    stage: b.state === 'bound' ? 'final' : 'provisional',
    bindingId: b.bindingId,
    outcome: b.outcome,
    requested: { ...(b.source?.requested ?? {}) },
    ...(b.source ? { source: b.source } : {}),
    effective: t,
    servingRoute: {
      runner: t.runner,
      author: t.author,
      ...(t.servingProvider !== undefined ? { servingProvider: t.servingProvider } : {}),
      ...(t.endpointPolicy !== undefined ? { endpointPolicy: t.endpointPolicy } : {}),
      ...(t.endpointPolicyDigest !== undefined ? { endpointPolicyDigest: t.endpointPolicyDigest } : {}),
    },
    ...(t.deployment !== undefined ? { deployment: t.deployment } : {}),
    ...(t.adapterDigest !== undefined ? { adapterDigest: t.adapterDigest } : {}),
    effort,
    worker: { id: b.workerId, ...(b.attachment ? { attachment: b.attachment } : {}), access: b.access, protocol: b.protocol, executionProfileDigest: b.executionProfileDigest },
    matrix: b.matrix,
    matrixDigest: b.matrixDigest,
    policyDigest: b.policyDigest,
    graphRev: b.graphRev,
    ...(b.ruleId ? { ruleId: b.ruleId } : {}),
    ...(b.effortRuleId ? { effortRuleId: b.effortRuleId } : {}),
    ...(b.warning ? { warning: { id: b.warning.id, message: b.warning.message, effort: effort.outcome } } : {}),
    reservedAt: b.reservedAt,
    ...(b.state === 'bound' ? { boundAt: b.boundAt } : {}),
  };
}

export function launchProfileResolution(l: { profileResolution?: ProfileResolution; binding?: BoundBinding }): ProfileResolution | undefined {
  return l.profileResolution ?? (l.binding ? profileResolutionOf(l.binding) : undefined);
}

export interface SubstitutionWarning {
  taskId: string;
  launchId: string;
  bindingId: string;
  warningId: string;
  effort: EffortOutcome;
  requested: string;
  effective: string;
  message: string;
}

export function substitutionWarningOf(l: { taskId: string; launchId: string; profileResolution?: ProfileResolution; binding?: BoundBinding }): SubstitutionWarning | undefined {
  const r = launchProfileResolution(l);
  if (!r?.warning) return undefined;
  const s = r.source;
  const e = r.effective;
  return {
    taskId: l.taskId,
    launchId: l.launchId,
    bindingId: r.bindingId,
    warningId: r.warning.id,
    effort: r.warning.effort,
    requested: s ? `${s.runner}/${s.model}/${s.effort}` : '',
    effective: `${e.runner}/${e.model}/${e.effort === null ? 'none' : e.effort}`,
    message: r.warning.message,
  };
}

export function bindingRewriteProblem(
  cur: { binding?: BoundBinding; profileResolution?: ProfileResolution },
  patch: { binding?: BoundBinding; profileResolution?: ProfileResolution },
): string | undefined {
  if (cur.binding && 'binding' in patch) {
    const next = patch.binding;
    if (next === undefined) return `binding ${cur.binding.bindingId} cannot be removed from its launch`;
    const { deliveredAt: d1, ...a } = cur.binding;
    const { deliveredAt: d2, ...c } = next;
    if (canonicalJson(a) !== canonicalJson(c)) return `binding ${cur.binding.bindingId} is immutable after its first successful claim`;
    if (d1 !== undefined && d2 !== d1) return `binding ${cur.binding.bindingId} was already handed over`;
  }
  if (cur.profileResolution && 'profileResolution' in patch && canonicalJson(patch.profileResolution) !== canonicalJson(cur.profileResolution)) {
    return `the profile resolution of binding ${cur.profileResolution.bindingId} is immutable`;
  }
  return undefined;
}

export function artifactDigest(set: { briefJson: Record<string, unknown>; briefMarkdown: string; settings: unknown }): string {
  const { token: _token, ...brief } = set.briefJson;
  return contentDigest({ brief, markdown: set.briefMarkdown, settings: set.settings ?? null });
}

export const SOURCE_CREDENTIAL_ENV: readonly string[] = [
  'ANTHROPIC_*',
  'CLAUDE_CODE_*',
  'OPENAI_*',
  'OPENROUTER_*',
  'CODEX_*',
  'OPENCODE_*',
  'GEMINI_*',
  'GOOGLE_API_KEY',
  'AGY_*',
  'ANTIGRAVITY_*',
  'AWS_*',
  'AZURE_*',
  '*_API_KEY',
  '*_SECRET',
  'ORCH_WORKER_TOKEN',
  'ORCH_OPERATOR_TOKEN',
  'ORCH_METRICS_TOKEN',
];

const escapeRe = (s: string): string => s.replace(/[.+?^$|()[\]\\{}]/g, (c) => `\\${c}`);
const envNameMatches = (name: string, patterns: readonly string[]): boolean =>
  patterns.some((p) => (p.includes('*') ? new RegExp(`^${p.split('*').map(escapeRe).join('.*')}$`).test(name) : p === name));

const KIND_MARKERS: Readonly<Record<RunnerKind, readonly string[]>> = Object.freeze(
  Object.fromEntries(RUNNER_DESCRIPTORS.map((d) => [d.kind, d.brief.markers])) as Record<RunnerKind, readonly string[]>,
);

const GENERATED_SECTIONS = ['Execution profile', 'Definition of done', 'Workspace', 'Reporting'];

function generatedLines(markdown: string): string[] {
  const out: string[] = [];
  let keep = false;
  for (const line of markdown.split('\n')) {
    if (line.startsWith('## ')) keep = GENERATED_SECTIONS.includes(line.slice(3).trim());
    else if (line.startsWith('# ')) keep = false;
    else if (keep) out.push(line);
  }
  return out;
}

export interface HandoverArtifacts {
  briefJson: Record<string, unknown>;
  briefMarkdown: string;
  response: Record<string, unknown>;
  env: Record<string, string>;
  files?: readonly string[];
}

export function staleArtifactProblems(set: HandoverArtifacts, b: PendingBinding | BoundBinding): string[] {
  const out: string[] = [];
  const t = b.target;
  const f = boundFields(t);
  const kinds = Object.keys(RUNNER_ARTIFACT_FILES) as RunnerKind[];
  const runner = set.briefJson['runner'] as Record<string, unknown> | undefined;
  if (runner?.['kind'] !== t.runner) out.push(`brief.json runner.kind is ${String(runner?.['kind'])}, not ${t.runner}`);
  if (runner?.['commitPolicy'] !== t.commitPolicy) out.push(`brief.json runner.commitPolicy is ${String(runner?.['commitPolicy'])}, not ${t.commitPolicy}`);
  if (t.runner !== 'codex' && runner && ('sandbox' in runner || 'networkAccess' in runner)) out.push('brief.json runner carries a Codex sandbox block');
  if (t.runner !== 'opencode' && runner && 'permission' in runner) out.push('brief.json runner carries an OpenCode permission block');
  if (t.runner !== 'claude-code' && set.briefJson['allowedTools'] !== undefined) out.push('brief.json carries Claude Code allowedTools');
  const bb = set.briefJson['binding'] as Record<string, unknown> | undefined;
  if (bb?.['bindingId'] !== b.bindingId) out.push('brief.json binding does not name this binding');
  else if (canonicalJson(bb['effective']) !== canonicalJson(t)) out.push('brief.json binding.effective is not the bound target');
  const lines = generatedLines(set.briefMarkdown);
  for (const k of kinds) {
    if (k === t.runner) continue;
    for (const m of KIND_MARKERS[k]) if (lines.some((l) => l.startsWith(m))) out.push(`brief.md carries the ${k} sentence "${m}"`);
  }
  const daemonText = lines.some((l) => l.startsWith('- Leave your changes in this worktree on branch'));
  const agentText = lines.some((l) => l.startsWith('- Commit all work on branch'));
  if (t.commitPolicy === 'daemon' && (!daemonText || agentText)) out.push('brief.md lacks the daemon commit sentences or carries the agent ones');
  if (t.commitPolicy === 'agent' && daemonText) out.push('brief.md carries the daemon commit sentences under the agent policy');
  if (!lines.some((l) => l.startsWith(`- Run this task with runner \`${t.runner}\`, model \`${t.model}\``))) {
    out.push(`brief.md does not name the bound runner ${t.runner} and model ${t.model}`);
  }
  const r = set.response;
  if (r['runner'] !== f.runner) out.push(`response runner is ${String(r['runner'])}, not ${f.runner}`);
  if (r['model'] !== f.model) out.push(`response model is ${String(r['model'])}, not ${f.model}`);
  if (r['effort'] !== f.effort) out.push(`response effort is ${String(r['effort'])}, not ${String(f.effort)}`);
  if (r['commitPolicy'] !== f.commitPolicy) out.push(`response commitPolicy is ${String(r['commitPolicy'])}, not ${f.commitPolicy}`);
  for (const k of ['codex', 'opencode'] as const) {
    if (k === t.runner && r[k] === undefined) out.push(`response lacks the ${k} block`);
    if (k !== t.runner && r[k] !== undefined) out.push(`response carries a stale ${k} block`);
  }
  if (t.runner !== 'claude-code' && r['claudeCode'] !== undefined) out.push('response carries a stale claudeCode block');
  if (!(['claude-code', 'codex', 'opencode'] as readonly string[]).includes(t.runner) && r['harness'] === undefined) {
    out.push('response lacks the harness block');
  }
  if (r['harness'] !== undefined) {
    const h = r['harness'] as { kind?: unknown; settings?: Record<string, unknown>; profile?: Record<string, unknown> };
    if (h.kind !== t.runner) out.push(`response harness.kind is ${String(h.kind)}, not ${t.runner}`);
    if (isOmissionBinding(b)) {
      if (h.settings && 'effort' in h.settings) out.push('response harness.settings carries a default effort for an omission binding');
      if (h.profile && (h.profile['effort'] !== null || h.profile['effortAction'] !== 'omit')) {
        out.push('response harness.profile does not state the omitted effort');
      }
    }
  }
  out.push(...omissionRecordProblems(b));
  if (isOmissionBinding(b)) {
    const block = r['opencode'] as { settings?: Record<string, unknown>; profile?: Record<string, unknown> } | undefined;
    if (block?.settings && 'effort' in block.settings) out.push('response opencode.settings carries a default effort for an omission binding');
    if (block?.profile && (block.profile['effort'] !== null || block.profile['effortAction'] !== 'omit')) out.push('response opencode.profile does not state the omitted effort');
    const conflict = templateEffortConflict(typeof block?.settings?.['command'] === 'string' ? block.settings['command'] : undefined);
    if (conflict) out.push(`${conflict} for an omission binding`);
  }
  if ((t.commitPolicy === 'daemon') !== (set.env['ORCH_COMMIT_POLICY'] === 'daemon')) out.push(`environment ORCH_COMMIT_POLICY does not match ${t.commitPolicy}`);
  for (const [k, v] of Object.entries(set.env)) if (v !== '' && envNameMatches(k, SOURCE_CREDENTIAL_ENV)) out.push(`environment carries the credential ${k}`);
  for (const k of kinds) {
    if (k === t.runner) continue;
    for (const file of RUNNER_ARTIFACT_FILES[k]) if (set.files?.includes(file)) out.push(`.orchestrator/${file} of ${k} remains`);
  }
  const all = JSON.stringify([set.briefJson, set.briefMarkdown, set.response, set.env]);
  for (const h of [b.keyHash, b.credentialHash]) if (h && all.includes(h)) out.push('a claim-key or credential hash is in the handover');
  return out;
}

export function pendingResponseProblems(body: Record<string, unknown>, secrets: { token: string; keyHash?: string; credentialHash?: string }): string[] {
  const out: string[] = [];
  for (const k of ['token', 'brief', 'briefMarkdown', 'briefPath', 'worktree', 'env', 'harness', 'claudeCode', 'codex', 'opencode', 'lease']) {
    if (body[k] !== undefined) out.push(`pending answer carries ${k}`);
  }
  const text = JSON.stringify(body);
  if (secrets.token && text.includes(secrets.token)) out.push('pending answer carries the launch token');
  for (const h of [secrets.keyHash, secrets.credentialHash]) if (h && text.includes(h)) out.push('pending answer carries a hash');
  if (text.includes('"ORCH_TOKEN"')) out.push('pending answer carries ORCH_TOKEN');
  return out;
}
