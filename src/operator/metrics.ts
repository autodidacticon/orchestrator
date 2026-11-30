/**
 * GET /v1/metrics: the run's demand counts in the Prometheus text exposition format (version 0.0.4), for a Prometheus
 * scrape and the KEDA ScaledObjects of the chart (deploy/chart/orchestrator, docs/autoscaling.md). Every metric is a
 * gauge. The labels are `runner`, a runner kind, and on the launch families `access` (local or remote), the access a
 * launch was prepared for; every combination is always present (zeros included), so a series never vanishes while the
 * daemon serves. No task, launch, worker, verifier or run id, and no credential, is ever a label or a value.
 * See specs/cluster-runtime "Demand metrics endpoint".
 */
import { RUNNER_ACCESSES, type RunnerAccess } from '../config.js';
import type { ApiResponse, DemandMetrics } from '../loop/orchestrator.js';
import { RUNNER_KINDS, type RunnerKind } from '../runner/selection.js';

export const METRICS_CONTENT_TYPE = 'text/plain; version=0.0.4; charset=utf-8';

type ByAccess = Record<RunnerKind, Record<RunnerAccess, number>>;

interface Family {
  name: string;
  help: string;
  /** One value per runner kind and access, one per runner kind, or a single unlabelled value. */
  value: { byAccess: ByAccess } | { byKind: Record<RunnerKind, number> } | number;
}

/** The metric families, in the order they are written. */
export function metricFamilies(m: DemandMetrics): Family[] {
  return [
    { name: 'orch_claimable', help: 'Launches parked for a pull worker and not yet claimed, by runner kind and launch access.', value: { byAccess: m.claimable } },
    { name: 'orch_held', help: 'Launches a pull worker holds (claimed, live, and still the lease of a running or waiting task), by runner kind and launch access.', value: { byAccess: m.held } },
    { name: 'orch_preparing', help: 'Launches being prepared, and tasks waiting for a prepare retry or for issue ownership, by runner kind.', value: { byKind: m.preparing } },
    { name: 'orch_worker_demand', help: 'Worker demand: claimable launches (zero while the run is paused) plus held launches, by runner kind and launch access.', value: { byAccess: m.workerDemand } },
    { name: 'orch_paused', help: '1 while the run is paused (no claim is granted), else 0.', value: m.paused ? 1 : 0 },
    { name: 'orch_verify_queued', help: 'Verify jobs queued and not yet offered to a verifier.', value: m.verifyQueued },
    { name: 'orch_verify_offered', help: 'Verify jobs offered to the verifier pool and not yet claimed.', value: m.verifyOffered },
    { name: 'orch_verify_in_flight', help: 'Verify jobs a verifier has claimed and not yet posted a result for.', value: m.verifyInFlight },
    { name: 'orch_verifier_demand', help: 'Verifier demand: queued (except those held for want of a check command), offered and in-flight verify jobs.', value: m.verifierDemand },
  ];
}

/** The Prometheus text of a metrics snapshot. */
export function renderMetrics(m: DemandMetrics): string {
  const lines: string[] = [];
  for (const f of metricFamilies(m)) {
    lines.push(`# HELP ${f.name} ${f.help}`, `# TYPE ${f.name} gauge`);
    const v = f.value;
    if (typeof v === 'number') lines.push(`${f.name} ${v}`);
    else if ('byKind' in v) for (const k of RUNNER_KINDS) lines.push(`${f.name}{runner="${k}"} ${v.byKind[k]}`);
    else for (const k of RUNNER_KINDS) for (const a of RUNNER_ACCESSES) lines.push(`${f.name}{runner="${k}",access="${a}"} ${v.byAccess[k][a]}`);
  }
  return `${lines.join('\n')}\n`;
}

/** The route's answer. */
export function metricsResponse(m: DemandMetrics): ApiResponse {
  return { status: 200, body: {}, raw: { contentType: METRICS_CONTENT_TYPE, text: renderMetrics(m) } };
}
