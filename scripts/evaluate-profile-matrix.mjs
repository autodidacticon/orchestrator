#!/usr/bin/env node
/**
 * An opt-in, reproducible evaluation recipe for a model-equivalence matrix (provider-profile-equivalence task 6.4).
 *
 *   node scripts/evaluate-profile-matrix.mjs plan [options]        # the default: a dry-run plan, no provider calls
 *   node scripts/evaluate-profile-matrix.mjs summarize --plan <plan.json> --results <results.jsonl>
 *
 * `plan` crosses representative repository tasks with every cell of the bundled matrix (coding-v1: the Claude Code,
 * Codex, and OpenCode-Anthropic reference cells of each role plus the twelve open-weight candidates). Each pair is
 * either a planned run, with its exact model IDs and the effort mapping the registry's own `mapEffort` gives, or an
 * excluded pair with the registry's reason. The plan carries the matrix revision and content digest, the task set's
 * digest, and its own digest. It holds no timestamp, path, host, or random value, so the same inputs give the same
 * bytes.
 *
 * `summarize` validates operator-recorded results (one JSON object per line) against a plan and aggregates success,
 * cost, and latency per cell. Unknown cost stays unknown, never zero. A reported model that is not one of the run's
 * accepted IDs is a discrepancy and is kept out of the aggregates.
 *
 * THIS SCRIPT NEVER CALLS A PROVIDER. It imports only node:crypto, node:fs, node:path, node:url and the registry
 * module; it spawns nothing and opens no socket. Live evaluation is optional and manual (docs/provider-profile-
 * evaluation.md); when no results are recorded the plan and summary say so. The script reads and writes no run
 * policy: profile equivalence stays off until the owner elects to enable it.
 *
 * The registry is the built module dist/src/runner/coding-v1.js (run `npm run build` first). ORCH_EVAL_REGISTRY may
 * name another module path exporting the same functions (the tests point it at the TypeScript source under tsx).
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const PLAN_SCHEMA = 'orchestrator.profile-evaluation.plan/v1';
export const RESULT_SCHEMA = 'orchestrator.profile-evaluation.result/v1';
export const SUMMARY_SCHEMA = 'orchestrator.profile-evaluation.summary/v1';

export const NO_LIVE_STATEMENT =
  'No live evaluation was performed. This plan comes from a dry run that made no provider, model, or network calls; success, cost, and latency are unmeasured until an operator records results.';
export const POLICY_STATEMENT =
  'This recipe reads and writes no run policy. Profile equivalence stays off (mode: off) until the owner elects to enable it; an evaluation result does not enable it.';

export const ROLES = ['complex', 'general', 'economical'];
/** The orchestrator's effort ladder (src/runner/selection.ts EFFORT_LEVELS_ALL; a test pins the two together). */
export const EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
export const COST_SOURCES = ['reported', 'route-price', 'unknown'];

/**
 * The bundled representative tasks: replays of real repository changes, two per role. An evaluated run starts a
 * scratch worktree at `replay.base`, gives the agent `prompt`, then restores the hidden tests from `replay.commit` and
 * runs `check.command`. Success is that command's exit code 0. Each prompt restates its commit message and names the
 * new exports its hidden tests import (checked against the base). No hidden test imports a test helper added by its
 * commit. The worker-runner-filter task replays only GH-193's runner filter; its revoked-launch slice is not replayed.
 * No reference solution is replayed through check.command here: the tests verify bases, commits, and hidden files.
 */
export const REPRESENTATIVE_TASKS = [
  {
    id: 'resolve-profile',
    role: 'complex',
    effort: 'high',
    title: 'Pure execution-profile resolver (provider-profile-equivalence task 1.3)',
    prompt:
      'Implement task 1.3 of openspec/changes/provider-profile-equivalence (read its proposal, design, specs, and tasks.md): a new pure module src/runner/resolve-profile.ts with three parts. exactSelection is the existing selection rule, moved out of Orchestrator.selectionOf, which now calls it with unchanged behavior. captureSource reads the source profile from the task before any runner-kind fallback. resolveProfile applies the mode gates (off, spawn, mixed, exact task, legacy or matching worker) and then exact or per-route translation over src/runner/coding-v1.ts; intersectControl intersects effort controls. Export the types ProfileResolutionInput, RunMode, SourceDefault, and TaskSelectors. In src/runner/equivalence.ts the ResolutionResult exact variant carries the launch selection, and a translation warning carries matrixDigest and effortRuleId. Nothing calls the resolver yet; equivalence stays off.',
    replay: { base: '74937b9c6d181eaa201885403f50e7d5822632f6', commit: '32bd1447c8c4efdb6c937e0f1ad4b1c97b6a2aaf', hiddenTests: ['test/runner/resolve-profile.test.ts'] },
  },
  {
    id: 'nested-opencode-ids',
    role: 'complex',
    effort: 'high',
    title: 'Nested OpenCode model IDs across every input surface (task 1.4)',
    prompt:
      'Implement task 1.4 of openspec/changes/provider-profile-equivalence: OpenCode model IDs accept nested safe segments, e.g. openrouter/deepseek/deepseek-v4.1-flash-1017, consistently across graph/import, file/CLI/MCP/HTTP configuration, worker inventory, and price keys; unsafe segments (such as "..") are still refused, and the Claude Code and Codex shapes are unchanged. In src/runner/selection.ts, OPENCODE_MODEL_PATTERN admits the nested form, and a new export splitOpencodeModel(model) splits a valid selector at its first slash into { provider, model } (the model kept whole) and returns undefined for an invalid one. Equivalence stays off.',
    replay: { base: '32bd1447c8c4efdb6c937e0f1ad4b1c97b6a2aaf', commit: 'bcf4da22d037bb019ef415204267da089fac9ed1', hiddenTests: ['test/runner/nested-opencode-model.test.ts', 'test/runner/selection.test.ts', 'test/runner/equivalence.test.ts'] },
  },
  {
    id: 'exact-profile-policy',
    role: 'general',
    effort: 'medium',
    title: 'The profilePolicy: exact escape hatch in graph and import (task 2.2)',
    prompt:
      'Implement task 2.2 of openspec/changes/provider-profile-equivalence. Graph nodes (src/graph/load.ts nodeSchema) accept an optional profilePolicy that may only be the literal "exact"; any other value is a schema error naming the node. The import mapping (src/import/mapping.ts) maps a profile-policy: label (case-insensitive prefix, trimmed value) to profilePolicy: exact and keeps the label in labels; any other value fails the import with an ImportError naming the issue and the label. Runner, model, and effort selection are unchanged.',
    replay: { base: '258cbd2067a4a8ec7646478a9693d1530483a839', commit: '46de115d2b43088b4349ee00ba4aebcbd7cd11f4', hiddenTests: ['test/graph/load.test.ts', 'test/import/mapping.test.ts'] },
  },
  {
    id: 'worker-runner-filter',
    role: 'general',
    effort: 'medium',
    title: 'Remote worker loop: the ORCH_WORKER_RUNNER runner filter',
    prompt:
      'In src/worker/loop.ts, parse ORCH_WORKER_RUNNER into WorkerSettings.runnerKinds: one runner kind (claude-code, codex, opencode) or a comma-separated list, with surrounding spaces trimmed. The property is absent when the variable is unset or empty. A part outside the kinds, or an empty part such as in "codex,", throws an error naming ORCH_WORKER_RUNNER, so the start exits 2. The claim body sends runner as a string for one kind and as a list for several, beside the existing task filter. A command-agent loop without runnerKinds writes one stderr warning line at start that names ORCH_WORKER_RUNNER and says it claims every runner kind; the scripted agent writes none. USAGE documents ORCH_WORKER_RUNNER.',
    replay: { base: '7c37476f977937c72025dfadc4511b601de49c39', commit: '8fde3a8d63c7f8a943b14c904a20a70f6b1b70e4', hiddenTests: ['test/worker/loop.test.ts'] },
  },
  {
    id: 'api-timer-cap',
    role: 'economical',
    effort: 'low',
    title: 'Cap the API client fetch timer',
    prompt:
      'In src/worker/http.ts, a fetch timer longer than the largest setTimeout delay (2^31-1 ms) overflows and fires at once. Export MAX_TIMER_MS = 2 ** 31 - 1 and arm the fetch timer with setTimeout(..., Math.min(limit, MAX_TIMER_MS)). The retry window and deadlines are unchanged.',
    replay: { base: '87cb75d1cfb5c54b0bc0be7529e0b36cd785989b', commit: '48eab7291fec8b4d9e22cfe16fd4cb05b45fd5d2', hiddenTests: ['test/worker/http.test.ts'] },
  },
  {
    id: 'brief-path-fallback',
    role: 'economical',
    effort: 'low',
    title: 'Worker prompt brief path fallback',
    prompt:
      'In hosts/claude-code/workflows/work.js add briefPathOf(c): the worker prompt names c.briefPath, or `<worktree>/.orchestrator/brief.md` (with trailing slashes trimmed from the worktree) when the claim answer has none, so the prompt reads "The brief is the file <path>." and never contains "undefined". In src/operator/mcp-server.ts, make the claim tool description say that brief: false leaves out only the parsed brief: a local answer still carries briefPath and a remote answer still carries briefMarkdown. Behavior is otherwise unchanged.',
    replay: { base: '10d43125135b54c10280305bcf1d7dfba8d4df89', commit: '7c37476f977937c72025dfadc4511b601de49c39', hiddenTests: ['test/host/work-loop.test.ts'] },
  },
].map((t) => ({ ...t, check: { restore: `git checkout ${t.replay.commit} -- ${t.replay.hiddenTests.join(' ')}`, command: `npm ci --ignore-scripts && npx vitest run ${t.replay.hiddenTests.join(' ')}` } }));

/** The result record fields an operator writes per run (schema RESULT_SCHEMA). */
export const RESULT_FIELDS = {
  schema: `"${RESULT_SCHEMA}"`,
  planDigest: 'the planDigest of the plan the run came from',
  matrixRevision: 'the plan matrix revision, e.g. coding-v1',
  matrixDigest: "the plan matrix content digest (the registry's codingV1Digest())",
  runId: 'a runs[].runId of the plan',
  cellId: 'the run cellId',
  taskId: 'the run taskId',
  repeat: 'the run repeat number',
  runner: 'the run runner',
  plannedModel: 'the exact model ID the run invoked (runs[].model)',
  reportedModel: 'the model ID the runner or gateway reported for usage, or null when none was reported',
  effort: '{ requested, effective } as invoked; effective null when the effort was omitted',
  success: 'true when the check command exited 0 after the hidden tests were restored',
  checkExitCode: 'the check command exit code, or null when it did not run',
  latencyMs: 'wall-clock milliseconds from the agent start to its exit (non-negative)',
  cost: '{ usd: number | null, source: reported | route-price | unknown }; usd is null exactly when source is unknown, never 0 for unknown',
  startedAt: 'optional ISO-8601 start time; results may carry time, the plan never does',
  notes: 'optional free text',
};

export const RECIPE_STEPS = [
  'Review this plan: its matrix revision and digest, the cells, the planned runs, and the excluded pairs with their reasons.',
  'Optional and manual: for each run, create a scratch worktree at the task replay.base, start the runner with the run invocation (prompt on stdin), and time it.',
  'Restore the hidden tests with the task check.restore and run check.command; success is exit code 0.',
  'Write one result record per run (resultSchema) to a JSONL file, with the cost the provider or route reported, or usd null and source unknown.',
  'Run `node scripts/evaluate-profile-matrix.mjs summarize --plan <plan> --results <results>` and adopt any matrix change only as a reviewed new revision.',
];

// ---------------------------------------------------------------------------------------------------------------
// Canonical hashing

function stable(value) {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value)
      .filter((k) => value[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stable(value[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

export function digestOf(value) {
  return `sha256:${createHash('sha256').update(stable(value), 'utf8').digest('hex')}`;
}

// ---------------------------------------------------------------------------------------------------------------
// Tasks

const TASK_ID = /^[a-z0-9][a-z0-9-]*$/;
/** Full commit IDs: an abbreviation can become ambiguous, which would make the plan irreproducible. */
const REF = /^[0-9a-f]{40}$/;

/** Validate a task set (the bundled one or a --tasks file); throws an Error listing every problem. */
export function validateTasks(tasks) {
  const errors = [];
  if (!Array.isArray(tasks) || tasks.length === 0) throw new Error('tasks: expected a non-empty array');
  const seen = new Set();
  tasks.forEach((t, i) => {
    const at = `tasks[${i}]`;
    if (!t || typeof t !== 'object') return void errors.push(`${at}: expected an object`);
    if (typeof t.id !== 'string' || !TASK_ID.test(t.id)) errors.push(`${at}.id: expected lowercase letters, digits, and dashes`);
    else if (seen.has(t.id)) errors.push(`${at}.id: duplicate ${t.id}`);
    else seen.add(t.id);
    if (!ROLES.includes(t.role)) errors.push(`${at}.role: expected one of ${ROLES.join(', ')}`);
    if (!EFFORT_LEVELS.includes(t.effort)) errors.push(`${at}.effort: expected one of ${EFFORT_LEVELS.join(', ')}`);
    for (const k of ['title', 'prompt']) if (typeof t[k] !== 'string' || t[k].trim() === '') errors.push(`${at}.${k}: expected a non-empty string`);
    const r = t.replay;
    if (!r || typeof r !== 'object') errors.push(`${at}.replay: expected { base, commit, hiddenTests }`);
    else {
      for (const k of ['base', 'commit']) if (typeof r[k] !== 'string' || !REF.test(r[k])) errors.push(`${at}.replay.${k}: expected a full 40-character commit hash`);
      if (!Array.isArray(r.hiddenTests) || r.hiddenTests.length === 0 || r.hiddenTests.some((f) => typeof f !== 'string' || f === '' || path.isAbsolute(f) || f.split('/').includes('..')))
        errors.push(`${at}.replay.hiddenTests: expected repository-relative paths`);
    }
    const c = t.check;
    if (!c || typeof c.restore !== 'string' || typeof c.command !== 'string' || c.command.trim() === '') errors.push(`${at}.check: expected { restore, command }`);
  });
  if (errors.length) throw new Error(`invalid tasks:\n  ${errors.join('\n  ')}`);
  return tasks;
}

// ---------------------------------------------------------------------------------------------------------------
// Cells

/**
 * Every cell of the bundled matrix, in matrix order: per role the Claude Code and Codex reference cells, the
 * OpenCode-Anthropic cell, then the role's open-weight candidates. OpenCode cells take the endpoint policy as a
 * recorded input; it is null until the operator names one, and those runs are not ready for live use.
 */
export function matrixCells(registry, endpointPolicy) {
  const matrix = registry.codingV1Matrix();
  const ep = endpointPolicy ?? 'unbound';
  const cells = [];
  for (const role of ROLES) {
    const row = matrix.referenceRows.find((r) => r.role === role);
    for (const runner of ['claude-code', 'codex']) {
      const c = registry.referenceTargetCell(role, runner);
      cells.push({ ...describe(c, 'reference', null), acceptedReportedModelIds: [c.model] });
    }
    const oa = registry.opencodeAnthropicTargetCell(role, ep);
    cells.push({ ...describe(oa, 'opencode-anthropic', endpointPolicy), acceptedReportedModelIds: [oa.model, row.anthropic] });
    for (const w of matrix.openWeight.filter((x) => x.role === role)) {
      const c = registry.openWeightTargetCell(w.id, ep);
      cells.push({
        ...describe(c, 'open-weight', endpointPolicy),
        name: w.name,
        apiId: w.apiId,
        weights: w.weights,
        effortClass: w.effortClass,
        acceptedReportedModelIds: [w.selector, w.apiId],
      });
    }
  }
  return cells;
}

function describe(c, kind, endpointPolicy) {
  return {
    id: c.id,
    kind,
    role: c.role,
    runner: c.runner,
    author: c.author,
    servingProvider: c.servingProvider ?? null,
    endpointPolicy: c.runner === 'opencode' ? endpointPolicy : null,
    model: c.model,
    effortControl: c.effortControl,
    evidenceDate: c.evidenceDate,
  };
}

/**
 * The evaluation-scoped effort rule for a cell under --allow-lossy-effort: an open-weight cell's class remap candidate
 * (or omission for an unadjustable class E cell), named and recorded. Reference cells get none; the registry's
 * bundled ultra → max rule applies to them through mapEffort itself. Without the flag no rule is made.
 */
function evaluationRule(cell, requested, matrix) {
  if (cell.kind !== 'open-weight') return undefined;
  if (cell.effortControl.kind === 'unadjustable') return { id: `evaluation.${cell.id}.omit-effort`, effortAction: 'omit' };
  if (cell.effortControl.kind === 'levels' && cell.effortControl.levels.includes(requested)) return undefined;
  const to = matrix.effortClasses[cell.effortClass]?.remapCandidates?.[requested];
  return to ? { id: `evaluation.${cell.id}.${requested}-to-${to}`, effort: to } : undefined;
}

/** How the run is started, for the operator. The script never executes it. */
function invocation(cell, effective, action) {
  const effortArgs =
    effective === null
      ? []
      : cell.runner === 'claude-code'
        ? ['--effort', effective]
        : cell.runner === 'codex'
          ? ['-c', `model_reasoning_effort="${effective}"`]
          : ['--variant', effective];
  const argv =
    cell.runner === 'claude-code'
      ? ['claude', '-p', '--output-format', 'json', '--model', cell.model, ...effortArgs]
      : cell.runner === 'codex'
        ? ['codex', 'exec', '--json', '-m', cell.model, ...effortArgs, '-']
        : ['opencode', 'run', '--format', 'json', '-m', cell.model, ...effortArgs];
  return { argv, stdin: 'task.prompt', effortOmitted: action === 'omit' };
}

// ---------------------------------------------------------------------------------------------------------------
// The plan

function positiveInt(n, name) {
  if (!Number.isSafeInteger(n) || n < 1 || n > 100) throw new Error(`${name}: expected an integer from 1 to 100`);
  return n;
}

/**
 * Build the dry-run plan. Pure: the same registry content and options give the same plan and planDigest.
 * `registry` is the coding-v1 module namespace; `opts.tasks` defaults to REPRESENTATIVE_TASKS.
 */
export function buildPlan(registry, opts = {}) {
  const tasks = validateTasks(opts.tasks ?? REPRESENTATIVE_TASKS);
  const repeats = positiveInt(opts.repeats ?? 1, 'repeats');
  const roles = opts.roles?.length ? [...new Set(opts.roles)] : null;
  for (const r of roles ?? []) if (!ROLES.includes(r)) throw new Error(`role: unknown ${r}; expected one of ${ROLES.join(', ')}`);
  const endpointPolicy = opts.endpointPolicy ?? null;
  if (endpointPolicy !== null && (typeof endpointPolicy !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(endpointPolicy)))
    throw new Error('endpoint-policy: expected an identifier');
  const allowLossyEffort = opts.allowLossyEffort === true;

  const matrix = registry.codingV1Matrix();
  const all = matrixCells(registry, endpointPolicy);
  const cellFilter = opts.cells?.length ? [...new Set(opts.cells)] : null;
  for (const id of cellFilter ?? []) if (!all.some((c) => c.id === id)) throw new Error(`cell: unknown ${id}; known cells: ${all.map((c) => c.id).join(', ')}`);
  const cells = all.filter((c) => (!roles || roles.includes(c.role)) && (!cellFilter || cellFilter.includes(c.id)));
  const planTasks = tasks.filter((t) => !roles || roles.includes(t.role));

  const runs = [];
  const excluded = [];
  for (const task of planTasks) {
    for (const cell of cells.filter((c) => c.role === task.role)) {
      const rule = allowLossyEffort ? evaluationRule(cell, task.effort, matrix) : undefined;
      const m = registry.mapEffort(
        task.effort,
        { runner: cell.runner, author: cell.author, model: cell.model, effortControl: cell.effortControl },
        { allowLossyEffort, ...(rule ? { rule } : {}), omissionSupported: true },
      );
      if (!m.ok) {
        excluded.push({
          cellId: cell.id,
          taskId: task.id,
          requestedEffort: task.effort,
          reason: m.reason,
          detail: m.detail,
          remedy: allowLossyEffort ? 'No class remap candidate covers this effort; add a reviewed rule or choose another task effort.' : 'Re-plan with --allow-lossy-effort to apply the recorded class remap or omission, or choose another task effort.',
        });
        continue;
      }
      const blockers = cell.runner === 'opencode' && endpointPolicy === null ? ['OpenCode cells need --endpoint-policy naming the enforced endpoint policy before a live run.'] : [];
      for (let repeat = 1; repeat <= repeats; repeat++) {
        runs.push({
          runId: `${cell.id}--${task.id}--r${repeat}`,
          cellId: cell.id,
          taskId: task.id,
          repeat,
          role: task.role,
          runner: cell.runner,
          model: cell.model,
          effort: { requested: task.effort, effective: m.effective, action: m.action, loss: m.loss, ruleId: m.ruleId ?? null },
          invocation: invocation(cell, m.effective, m.action),
          readyForLive: blockers.length === 0,
          blockers,
        });
      }
    }
  }

  const plan = {
    schema: PLAN_SCHEMA,
    generatedBy: 'scripts/evaluate-profile-matrix.mjs',
    mode: 'dry-run',
    matrix: { revision: matrix.revision, digest: registry.codingV1Digest(), evidenceDate: matrix.evidenceDate, note: matrix.note },
    policy: { profileEquivalence: 'off', statement: POLICY_STATEMENT },
    liveEvaluation: { performed: false, providerCalls: 0, statement: NO_LIVE_STATEMENT },
    inputs: {
      tasksDigest: digestOf(tasks),
      tasksSource: opts.tasks ? 'file' : 'bundled',
      repeats,
      roles: roles ?? ROLES,
      cells: cellFilter,
      endpointPolicy,
      allowLossyEffort,
    },
    tasks: planTasks,
    cells,
    runs,
    excluded,
    counts: { tasks: planTasks.length, cells: cells.length, runs: runs.length, excluded: excluded.length, readyForLive: runs.filter((r) => r.readyForLive).length },
    resultSchema: { schema: RESULT_SCHEMA, fields: RESULT_FIELDS },
    recipe: RECIPE_STEPS,
  };
  return { ...plan, planDigest: digestOf(plan) };
}

/** The plan as written to disk: two-space JSON and a trailing newline. */
export function renderPlan(plan) {
  return `${JSON.stringify(plan, null, 2)}\n`;
}

/** Check a plan read back from disk against its own digest. */
export function verifyPlan(plan) {
  if (!plan || plan.schema !== PLAN_SCHEMA) throw new Error(`plan: expected schema ${PLAN_SCHEMA}`);
  const { planDigest, ...rest } = plan;
  if (digestOf(rest) !== planDigest) throw new Error('plan: planDigest does not match its content (the plan was edited)');
  return plan;
}

// ---------------------------------------------------------------------------------------------------------------
// Results

const isNonNegative = (n) => typeof n === 'number' && Number.isFinite(n) && n >= 0;

/** The problems with one result record against a plan; empty when it is valid. */
export function validateResult(plan, rec) {
  const errors = [];
  if (!rec || typeof rec !== 'object' || Array.isArray(rec)) return ['expected an object'];
  if (rec.schema !== RESULT_SCHEMA) errors.push(`schema: expected ${RESULT_SCHEMA}`);
  if (rec.planDigest !== plan.planDigest) errors.push('planDigest: does not match the plan');
  if (rec.matrixRevision !== plan.matrix.revision) errors.push(`matrixRevision: expected ${plan.matrix.revision}`);
  if (rec.matrixDigest !== plan.matrix.digest) errors.push('matrixDigest: does not match the plan matrix');
  const run = plan.runs.find((r) => r.runId === rec.runId);
  if (!run) errors.push(`runId: ${JSON.stringify(rec.runId)} is not a planned run`);
  else {
    for (const [k, v] of [['cellId', run.cellId], ['taskId', run.taskId], ['repeat', run.repeat], ['runner', run.runner], ['plannedModel', run.model]])
      if (rec[k] !== v) errors.push(`${k}: expected ${JSON.stringify(v)} for ${run.runId}`);
    if (!rec.effort || rec.effort.requested !== run.effort.requested || rec.effort.effective !== run.effort.effective)
      errors.push(`effort: expected { requested: ${run.effort.requested}, effective: ${run.effort.effective} } for ${run.runId}`);
  }
  if (rec.reportedModel !== null && (typeof rec.reportedModel !== 'string' || rec.reportedModel === '')) errors.push('reportedModel: expected a model ID or null');
  if (typeof rec.success !== 'boolean') errors.push('success: expected a boolean');
  if (rec.checkExitCode !== null && !Number.isSafeInteger(rec.checkExitCode)) errors.push('checkExitCode: expected an integer or null');
  if (typeof rec.success === 'boolean' && Number.isSafeInteger(rec.checkExitCode) && rec.success !== (rec.checkExitCode === 0))
    errors.push('success: must equal checkExitCode === 0');
  if (!isNonNegative(rec.latencyMs)) errors.push('latencyMs: expected a non-negative number');
  const cost = rec.cost;
  if (!cost || typeof cost !== 'object' || !COST_SOURCES.includes(cost.source)) errors.push(`cost.source: expected one of ${COST_SOURCES.join(', ')}`);
  else if (cost.source === 'unknown' ? cost.usd !== null : !isNonNegative(cost.usd))
    errors.push(cost.source === 'unknown' ? 'cost.usd: must be null when the source is unknown (unknown is not zero)' : 'cost.usd: expected a non-negative number for a known cost');
  if (rec.startedAt !== undefined && (typeof rec.startedAt !== 'string' || Number.isNaN(Date.parse(rec.startedAt)))) errors.push('startedAt: expected an ISO-8601 time');
  return errors;
}

/** Parse a JSONL results file body; blank lines are skipped. */
export function parseResults(text) {
  return text
    .split('\n')
    .map((line, i) => ({ line: line.trim(), n: i + 1 }))
    .filter((x) => x.line !== '')
    .map(({ line, n }) => {
      try {
        return JSON.parse(line);
      } catch (e) {
        throw new Error(`results line ${n}: ${e.message}`);
      }
    });
}

function median(xs) {
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/**
 * Validate every record and aggregate per cell. Throws on an invalid or duplicate record. A record whose reported model
 * is not one of the cell's accepted IDs is listed as a discrepancy and left out of the aggregates; its cost is never
 * attributed to the planned model.
 */
export function summarize(plan, records) {
  verifyPlan(plan);
  const errors = [];
  const seen = new Set();
  records.forEach((rec, i) => {
    for (const e of validateResult(plan, rec)) errors.push(`results[${i}] ${e}`);
    if (rec && typeof rec.runId === 'string') {
      if (seen.has(rec.runId)) errors.push(`results[${i}] runId: duplicate ${rec.runId}`);
      seen.add(rec.runId);
    }
  });
  if (errors.length) throw new Error(`invalid results:\n  ${errors.join('\n  ')}`);

  const discrepancies = [];
  const counted = [];
  for (const rec of records) {
    const cell = plan.cells.find((c) => c.id === rec.cellId);
    if (rec.reportedModel !== null && !cell.acceptedReportedModelIds.includes(rec.reportedModel))
      discrepancies.push({ runId: rec.runId, cellId: rec.cellId, plannedModel: rec.plannedModel, reportedModel: rec.reportedModel, acceptedReportedModelIds: cell.acceptedReportedModelIds });
    else counted.push(rec);
  }

  const cells = plan.cells.map((cell) => {
    const planned = plan.runs.filter((r) => r.cellId === cell.id).length;
    const recs = counted.filter((r) => r.cellId === cell.id);
    const recorded = records.filter((r) => r.cellId === cell.id).length;
    const successes = recs.filter((r) => r.success).length;
    const latencies = recs.map((r) => r.latencyMs);
    const known = recs.filter((r) => r.cost.source !== 'unknown').map((r) => r.cost.usd);
    return {
      cellId: cell.id,
      role: cell.role,
      runner: cell.runner,
      model: cell.model,
      planned,
      recorded,
      missing: planned - recorded,
      counted: recs.length,
      discrepancies: recorded - recs.length,
      reportedModelUnknown: recs.filter((r) => r.reportedModel === null).length,
      successes,
      failures: recs.length - successes,
      successRate: recs.length ? successes / recs.length : null,
      latencyMs: latencies.length ? { median: median(latencies), mean: latencies.reduce((a, b) => a + b, 0) / latencies.length, max: Math.max(...latencies) } : null,
      cost: {
        knownRuns: known.length,
        unknownRuns: recs.length - known.length,
        knownUsdTotal: known.length ? known.reduce((a, b) => a + b, 0) : null,
        meanKnownUsd: known.length ? known.reduce((a, b) => a + b, 0) / known.length : null,
        complete: recs.length > 0 && known.length === recs.length,
      },
    };
  });

  const performed = records.length > 0;
  return {
    schema: SUMMARY_SCHEMA,
    planDigest: plan.planDigest,
    matrix: plan.matrix,
    policy: plan.policy,
    liveEvaluation: {
      performed,
      recordedRuns: records.length,
      plannedRuns: plan.runs.length,
      statement: performed
        ? `Results for ${records.length} of ${plan.runs.length} planned runs were recorded by an operator; this script made no provider calls. Missing runs are unmeasured.`
        : NO_LIVE_STATEMENT,
    },
    cells,
    discrepancies,
    excludedFromPlan: plan.excluded.length,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// CLI

export const USAGE = `evaluate-profile-matrix: an opt-in, reproducible model evaluation recipe (no provider calls).

  node scripts/evaluate-profile-matrix.mjs [plan] [options]
      --tasks <file.json>        a task set (default: the bundled representative tasks)
      --repeats <n>              runs per (cell, task) pair (default 1)
      --role <role>              limit to a role; repeatable (complex, general, economical)
      --cell <id>                limit to a cell; repeatable
      --endpoint-policy <id>     the enforced endpoint policy OpenCode cells run under
      --allow-lossy-effort       apply the recorded class remap or omission instead of excluding the pair
      --out <file>               write the plan there instead of stdout

  node scripts/evaluate-profile-matrix.mjs summarize --plan <plan.json> --results <results.jsonl> [--out <file>]

The plan is a dry run: it makes no provider, model, or network calls and contains no
timestamp, so the same inputs give the same bytes. Live evaluation is optional and
manual (docs/provider-profile-evaluation.md). Profile equivalence stays off.
Needs the built registry (npm run build) or ORCH_EVAL_REGISTRY.`;

const FLAGS = { '--tasks': 'value', '--repeats': 'value', '--role': 'list', '--cell': 'list', '--endpoint-policy': 'value', '--allow-lossy-effort': 'flag', '--out': 'value', '--plan': 'value', '--results': 'value' };

export function parseArgs(argv) {
  const args = [...argv];
  const command = args[0] && !args[0].startsWith('-') ? args.shift() : 'plan';
  if (!['plan', 'summarize'].includes(command))
    throw new Error(`unknown command ${command}: this script plans and summarizes only; it never runs a provider (see --help)`);
  const o = { command, role: [], cell: [] };
  while (args.length) {
    const a = args.shift();
    if (a === '--help' || a === '-h') return { command: 'help' };
    if (a === '--live') throw new Error('unknown option --live: there is no live mode; this script never runs a provider (see --help)');
    const kind = FLAGS[a];
    if (!kind) throw new Error(`unknown option ${a}`);
    const key = a.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    if (kind === 'flag') o[key] = true;
    else {
      const v = args.shift();
      if (v === undefined || v.startsWith('--')) throw new Error(`${a} needs a value`);
      if (kind === 'list') o[key].push(v);
      else o[key] = v;
    }
  }
  return o;
}

async function loadRegistry() {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const file = process.env.ORCH_EVAL_REGISTRY ? path.resolve(process.env.ORCH_EVAL_REGISTRY) : path.resolve(here, '../dist/src/runner/coding-v1.js');
  if (!existsSync(file)) throw new Error(`the matrix registry ${path.relative(process.cwd(), file)} is missing; run npm run build first`);
  return import(pathToFileURL(file).href);
}

function emit(text, out) {
  if (out) writeFileSync(out, text);
  else process.stdout.write(text);
}

export async function main(argv) {
  const o = parseArgs(argv);
  if (o.command === 'help') return void process.stdout.write(`${USAGE}\n`);
  if (o.command === 'plan') {
    const tasks = o.tasks ? JSON.parse(readFileSync(o.tasks, 'utf8')) : undefined;
    const repeats = o.repeats === undefined ? 1 : Number(o.repeats);
    const plan = buildPlan(await loadRegistry(), { tasks, repeats, roles: o.role, cells: o.cell, endpointPolicy: o.endpointPolicy ?? null, allowLossyEffort: o.allowLossyEffort === true });
    emit(renderPlan(plan), o.out);
    process.stderr.write(`dry run: ${plan.counts.runs} planned runs, ${plan.counts.excluded} excluded pairs, matrix ${plan.matrix.revision} ${plan.matrix.digest}, plan ${plan.planDigest}. ${NO_LIVE_STATEMENT}\n`);
    return;
  }
  if (o.command === 'summarize') {
    if (!o.plan || !o.results) throw new Error('summarize needs --plan and --results');
    const plan = JSON.parse(readFileSync(o.plan, 'utf8'));
    const summary = summarize(plan, parseResults(readFileSync(o.results, 'utf8')));
    emit(`${JSON.stringify(summary, null, 2)}\n`, o.out);
  }
}

const invoked = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invoked) {
  main(process.argv.slice(2)).catch((e) => {
    process.stderr.write(`evaluate-profile-matrix: ${e.message}\n`);
    process.exitCode = 2;
  });
}
