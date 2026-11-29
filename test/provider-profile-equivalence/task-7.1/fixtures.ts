/**
 * PPE repair 7.1: the shared fixtures of the route-enforcement tests through the real worker launch paths. The three
 * bound routes are task 4.4's capture cases (`gateway-controlled-high`, `gateway-omit`, `local-controlled-medium`); the
 * worker's execution-profile inventory and its route material are derived from the same inputs, so a valid claim builds
 * exactly the route `routeOf` builds. The OpenCode stand-in (opencode-standin.mjs beside this file) records
 * every invocation; with ORCH_E2E_OPENCODE_DEBUG_CONFIG=1 and a real opencode 1.18.30 on PATH its `debug config` is
 * the real binary's.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { endpointPolicyDigestOf } from '../../../src/runner/endpoint-policy.js';
import type { EndpointPolicy } from '../../../src/runner/equivalence.js';
import { CAPTURE_PORT, CASES, routeOf, teamOpenRouter, localVllm } from '../task-4.4/cases.js';

const here = path.dirname(fileURLToPath(import.meta.url));
export const STANDIN = path.resolve(here, 'opencode-standin.mjs');

export const ROUTE_CASES = ['gateway-controlled-high', 'gateway-omit', 'local-controlled-medium'] as const;
export type RouteCaseName = (typeof ROUTE_CASES)[number];

const caseOf = (name: RouteCaseName) => CASES.find((c) => c.name === name)!;
export const inputOf = (name: RouteCaseName) => caseOf(name).input(CAPTURE_PORT);
export const routeFor = (name: RouteCaseName) => routeOf(caseOf(name), CAPTURE_PORT);

const AUTHOR: Record<RouteCaseName, string> = { 'gateway-controlled-high': 'deepseek', 'gateway-omit': 'qwen', 'local-controlled-medium': 'openai' };
const CONTROL: Record<RouteCaseName, Record<string, unknown>> = {
  'gateway-controlled-high': { kind: 'levels', levels: ['low', 'high', 'max'] },
  'gateway-omit': { kind: 'unadjustable' },
  'local-controlled-medium': { kind: 'levels', levels: ['low', 'medium', 'high'] },
};

/** The worker's execution-profile inventory entry for a case: the route by ID and digest, and any deployment. */
export function inventoryEntry(name: RouteCaseName): Record<string, unknown> {
  const i = inputOf(name);
  return {
    runner: 'opencode',
    author: AUTHOR[name],
    model: i.model,
    servingProvider: i.endpointPolicy.servingProvider,
    endpointPolicy: i.endpointPolicy.id,
    endpointPolicyDigest: i.endpointPolicyDigest,
    ...(i.deployment ? { deployment: i.deployment } : {}),
    effortControl: CONTROL[name],
    tools: true,
  };
}

export function executionProfile(names: readonly RouteCaseName[] = ROUTE_CASES): Record<string, unknown> {
  return { protocol: 1, runner: 'opencode', inventory: names.map(inventoryEntry), features: { effortOmission: true } };
}

/** The route material's model entry for a case: the adapter inputs the digests cover. */
export function materialModel(name: RouteCaseName): Record<string, unknown> {
  const i = inputOf(name);
  return {
    model: i.model,
    endpointPolicy: i.endpointPolicy.id,
    capabilities: i.capabilities,
    ...(i.variantOptions ? { variantOptions: i.variantOptions } : {}),
    ...(i.npm ? { npm: i.npm } : {}),
    ...(i.gatewayBaseUrl ? { gatewayBaseUrl: i.gatewayBaseUrl } : {}),
    ...(i.deployment ? { deployment: i.deployment } : {}),
  };
}

export function routeMaterial(over: { policies?: EndpointPolicy[]; names?: readonly RouteCaseName[] } = {}): Record<string, unknown> {
  return { protocol: 1, endpointPolicies: over.policies ?? [teamOpenRouter, localVllm(CAPTURE_PORT)], models: (over.names ?? ROUTE_CASES).map(materialModel) };
}

/** The bound `opencode.profile` a daemon puts in the claim for a case (src/loop/orchestrator.ts runnerBlocks). */
export function claimedProfile(name: RouteCaseName): Record<string, unknown> {
  const i = inputOf(name);
  return {
    model: i.model,
    effort: i.effort,
    effortAction: i.effortAction,
    effortControl: i.effortAction === 'omit' ? 'unadjustable' : 'controlled',
    servingProvider: i.endpointPolicy.servingProvider,
    endpointPolicy: i.endpointPolicy.id,
    endpointPolicyDigest: endpointPolicyDigestOf(i.endpointPolicy),
    credentialRef: { runner: 'opencode', provider: i.endpointPolicy.servingProvider, source: 'worker' },
  };
}

/** The public binding record of a translated claim to the case's target. */
export function bindingOf(name: RouteCaseName): Record<string, unknown> {
  const i = inputOf(name);
  return {
    state: 'bound',
    bindingId: `pb-${name}`,
    outcome: 'translated',
    source: { runner: 'claude-code', author: 'anthropic', model: 'claude-sonnet-5-5', effort: 'medium', requested: {} },
    target: { runner: 'opencode', author: AUTHOR[name], model: i.model, effort: i.effort, effortControl: i.effortAction === 'omit' ? 'unadjustable' : 'controlled', effortAction: i.effortAction },
  };
}

/** The settings of the claim's `opencode` block: the run's runner.opencode with a route-safe default. */
export function openCodeSettings(over: Record<string, unknown> = {}): Record<string, unknown> {
  return { permission: 'derived', dataDir: 'launch', ignoreUserConfig: true, pure: true, snapshots: false, ...over };
}

/**
 * Opt-in (ORCH_E2E_OPENCODE_DEBUG_CONFIG=1, like the repository's other live-binary gates): a real opencode on PATH that
 * reports 1.18.30 (the adapter revision), whose `debug config --pure` the stand-in then runs. Undefined otherwise, and the
 * stand-in emulates the layering. Either way no session starts and no model is called.
 */
export function realOpenCode(): string | undefined {
  if (process.env['ORCH_E2E_OPENCODE_DEBUG_CONFIG'] !== '1') return undefined;
  for (const dir of (process.env['PATH'] ?? '').split(path.delimiter)) {
    const p = path.join(dir, 'opencode');
    if (!dir || !existsSync(p)) continue;
    const r = spawnSync(p, ['--version'], { encoding: 'utf8', timeout: 20_000 });
    return r.status === 0 && r.stdout.trim() === '1.18.30' ? p : undefined;
  }
  return undefined;
}

/** Write the stand-in's launcher into `dir` as `opencode` (executable) and answer its absolute path. */
export function standinBin(dir: string): string {
  const bin = path.join(dir, 'opencode');
  writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${STANDIN}" "$@"\n`, { mode: 0o755 });
  return bin;
}

export interface Invocation {
  kind: 'debug-config' | 'run' | 'other';
  argv: string[];
  cwd: string;
  config?: string;
  env: Record<string, string>;
  stdinBytes?: number;
}

export function invocations(log: string): Invocation[] {
  if (!existsSync(log)) return [];
  return readFileSync(log, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Invocation);
}

/** A template that runs the stand-in by absolute path, otherwise the default OpenCode command. */
export const templateFor = (bin: string): string => `${bin} run --format json {pure} --print-logs --log-level WARN -m {model} {variant} < {brief}`;
