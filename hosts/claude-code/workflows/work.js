export const meta = {
  name: 'orchestrator-work',
  description: 'Fan out N worker loops that claim prepared launches from the orchestrator daemon (a cheap claimer polls; the worker runs with the launch\'s model and effort), do the work in the prepared worktree, and report; stop when nothing is claimable.',
  whenToUse: 'When the work skill runs a pull-mode or mixed-mode orchestrator run inside this session. Args: workers, runTag, capacity (clamps workers), claimModel and claimEffort (the claimer; default claude-haiku-5-5 at low).',
  phases: [{ title: 'Claim' }, { title: 'Work' }],
}

// The claimer makes no decision (claim, wait, copy the digest fields): a loop stops on the daemon's work verdict for claude-code (STOP_VERDICTS), so the claimer runs on a fixed cheap model unless the user asks otherwise. See specs/host-integration "Work skill and workflow".
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max']
const claimModel = String((args && args.claimModel) || 'claude-haiku-5-5')
const claimEffort = EFFORTS.includes(args && args.claimEffort) ? args.claimEffort : 'low'
const CLAIM_POLLS = 3
const CLAIM_WAIT_MS = 90000
const requested = Math.max(1, Math.min(16, Number((args && args.workers) || 2)))
const capacity = Number(args && args.capacity)
// A loop beyond the daemon's capacity would only poll for a slot that is never filled.
const workers = Number.isInteger(capacity) && capacity > 0 && capacity < requested ? capacity : requested
if (workers !== requested) log(`workers clamped from ${requested} to the run's capacity ${workers}`)
const runTag = String((args && args.runTag) || 'work')
// The daemon decides when there is nothing left for claude-code workers: a loop ends on these verdicts and runs another claimer on any other. See specs/host-integration "Work workflow: loop end".
const STOP_VERDICTS = ['finished', 'stalled', 'human']
const outcomes = []
let lastDigest = {}

// Profile negotiation (provider-profile-equivalence task 4.2), opt-in: args.executionProfile is the execution profile of
// the Claude Code subagents this workflow runs as workers (protocol 1, runner claude-code, the models they can run), set
// by the operator. It is never derived from claimModel or from the model of the chat that started the workflow.
// args.claimKey (16 to 240 characters) is the secret the negotiated claims carry; each loop appends its index. The
// script cannot make randomness itself, and a resumed run must repeat its claims with the same key. Without a profile the
// workflow is the legacy, exact client. See docs/remote-profile-negotiation.md.
const PENDING_REPEATS = 10
const UNCLAIMED_ROUNDS = 3
const profile = args && args.executionProfile && typeof args.executionProfile === 'object' ? args.executionProfile : undefined
const baseKey = typeof (args && args.claimKey) === 'string' ? args.claimKey : ''
let profileProblem = ''
if (profile) {
  if (profile.runner !== 'claude-code') profileProblem = `executionProfile.runner is ${JSON.stringify(profile.runner)}; this workflow's workers are Claude Code subagents, so it must be "claude-code"`
  else if (!Array.isArray(profile.inventory) || profile.inventory.length === 0) profileProblem = 'executionProfile.inventory must list the models the worker subagents can run'
  else if (baseKey.length < 16 || baseKey.length > 240 || baseKey.trim() !== baseKey) profileProblem = 'args.claimKey (16 to 240 characters, no surrounding spaces) is required with executionProfile'
}
const inventoryModels = profile && Array.isArray(profile.inventory) ? profile.inventory.map((e) => e && e.model) : []
const warned = new Set()
let legacyDaemon = false

const CLAIM_SCHEMA = {
  type: 'object',
  properties: {
    claimed: { type: 'boolean' },
    launchId: { type: 'string' },
    taskId: { type: 'string' },
    token: { type: 'string' },
    worktree: { type: 'string' },
    briefPath: { type: 'string' },
    pendingSeq: { type: 'number' },
    pendingAnswer: { type: 'string' },
    model: { type: 'string' },
    effort: { type: 'string', enum: ['low', 'medium', 'high', 'xhigh', 'max'] },
    leaseTtlMs: { type: 'number' },
    renewEveryMs: { type: 'number' },
    verdict: { type: 'string' },
    claimable: { type: 'number' },
    preparing: { type: 'number' },
    working: { type: 'number' },
    openQuestions: { type: 'array', items: { type: 'string' } },
    awaitingReview: { type: 'array', items: { type: 'string' } },
    error: { type: 'string' },
  },
  required: ['claimed'],
}

// The negotiating claimer's answer: the legacy fields plus what the binding and the preview say.
const NEGOTIATED_CLAIM_SCHEMA = {
  type: 'object',
  properties: {
    ...CLAIM_SCHEMA.properties,
    runner: { type: 'string' },
    bindingRunner: { type: 'string' },
    bindingModel: { type: 'string' },
    warningId: { type: 'string' },
    warningMessage: { type: 'string' },
    pending: { type: 'boolean' },
    noPreview: { type: 'boolean' },
    incompatible: { type: 'array', items: { type: 'string' } },
  },
  required: ['claimed'],
}

function negotiatedClaimPrompt(workerId, claimKey) {
  const exp = JSON.stringify(profile)
  const exact = `call claim with workerId "${workerId}", access "local", runner "claude-code" and brief: false`
  return [
    `You are the claimer for orchestrator worker "${workerId}". Use the orchestrator operator MCP tools claims_preview, claim and wait (load them with ToolSearch if needed). You make no decisions: follow these steps exactly, and copy values exactly.`,
    `1. Call claims_preview with workerId "${workerId}", access "local", runner "claude-code" and executionProfile ${exp}.`,
    '   If the tool does not exist, or it answers 404 without preview: true (an older daemon), return { claimed: false, noPreview: true } at once.',
    '   On any other error answer return { claimed: false, error: <the error text> }.',
    '2. Choose the claim from that preview answer, by the first rule that matches:',
    `   a. It has recovery, or pendingBinding, or held, or claimWith is "negotiated" and the first entry of eligible has claim "negotiated": the negotiated claim (whatever negotiation.available and claimWith say). ${exact.replace('call claim', 'Call claim')}, plus executionProfile (the same object as in step 1), claimKey "${claimKey}", and graphRev and policyDigest copied from the preview answer. If the preview had held but no recovery and this answers 409 with code workerHoldsLaunch, negotiationUnavailable or disallowedTarget, ${exact} instead (without claimKey or executionProfile).`,
    `   b. eligible is not empty: the exact claim. ${exact.replace('call claim', 'Call claim')}, plus taskId set to the first eligible entry's taskId when negotiation.available is true.`,
    '   c. Otherwise send no claim and go to step 5.',
    `3. If the claim answers 202 with pending: true, call wait with until "any" and timeoutMs set to its retryAfterMs (at least 1000), then send exactly the same claim again. Repeat at most ${PENDING_REPEATS} times; if it is still pending, return { claimed: false, pending: true, verdict: "standby" }.`,
    '4. If the claim returns a launch (answer 200): return { claimed: true, launchId, taskId, token, worktree, briefPath, model, effort, runner, leaseTtlMs: lease.ttlMs, renewEveryMs: lease.renewEveryMs, pendingSeq: pending.seq, pendingAnswer: pending.answer, bindingRunner: binding.target.runner, bindingModel: binding.target.model, warningId: binding.warning.id, warningMessage: binding.warning.message } (each exactly as the answer gives it; leave out a field the answer does not carry). Do not open or read the brief file.',
    `5. Nothing claimed (no claim sent, or it answered 404 or 409): call wait with until "any" and timeoutMs ${CLAIM_WAIT_MS}, then call claims_preview again exactly as in step 1. From that latest preview take verdict, counts.claimable, counts.preparing and counts.working (as claimable, preparing, working), and incompatible as strings "<taskId>: <reason>".`,
    `   If verdict is finished, stalled or human, return { claimed: false, verdict, claimable, preparing, working, incompatible } at once. Otherwise, if you have done fewer than ${CLAIM_POLLS} polls, go back to step 2 with that preview; after poll ${CLAIM_POLLS} return those fields with claimed false.`,
    'Return only the structured output; do not do any task work.',
  ].join('\n')
}

const RECEIPT_SCHEMA = {
  type: 'object',
  properties: { status: { type: 'number' }, action: { type: 'string' } },
  required: ['status'],
}

/** Only a positive first-start answer starts the worker; a 404 is a daemon without the route, which leaves the claim as the authorization. */
function startVerdict(res) {
  if (!res) return 'unconfirmed'
  if (res.status === 404) return 'start'
  if (res.status !== 200) return 'unconfirmed'
  return res.action === 'hold' ? 'hold' : res.action === 'spawn' ? 'start' : res.action === 'reconcile' || res.action === 'observe' ? 'bound' : 'unconfirmed'
}

const OUTCOME_SCHEMA = {
  type: 'object',
  properties: {
    taskId: { type: 'string' },
    outcome: { type: 'string', enum: ['submitted', 'failed', 'question', 'fenced', 'released'] },
    summary: { type: 'string' },
  },
  required: ['taskId', 'outcome', 'summary'],
}

function claimPrompt(workerId) {
  return [
    `You are the claimer for orchestrator worker "${workerId}". Use the orchestrator operator MCP tools claim and wait (load them with ToolSearch if needed). You make no decisions: follow these steps exactly.`,
    // This workflow's workers are Claude Code subagents, so they only take launches prepared for claude-code. See specs/pull-runner "Claim".
    // brief: false leaves the parsed brief out of the answer; the worker reads the brief file itself. See specs/operator-mcp "Worker tools".
    `1. Call claim with workerId "${workerId}", access "local", and runner "claude-code", plus brief: false (the answer then leaves the brief out).`,
    '2. If it returns a launch (answer 200): return { claimed: true, launchId, taskId, token, worktree, briefPath, model, effort, leaseTtlMs: lease.ttlMs, renewEveryMs: lease.renewEveryMs, pendingSeq: pending.seq, pendingAnswer: pending.answer } (model, effort and the lease numbers exactly as the answer gives them; the pending fields only when the answer carries pending). Do not open or read the brief file.',
    `3. If it returns 404 (nothing claimable for claude-code, or paused): call wait with until "any" and timeoutMs ${CLAIM_WAIT_MS}. From the digest in its answer take workByKind["claude-code"] (its verdict, claimable, preparing and working), openQuestions and awaitingReview.`,
    '   If the digest has no workByKind, return { claimed: false } with no other field.',
    `   If verdict is finished, stalled or human, return { claimed: false, verdict, claimable, preparing, working, openQuestions, awaitingReview } at once. Otherwise, if you have done fewer than ${CLAIM_POLLS} polls (a poll is one claim followed by one wait), go back to step 1; after poll ${CLAIM_POLLS} return those fields with claimed false.`,
    '4. On any other error return { claimed: false, error: <the error text> }.',
    'Return only the structured output; do not do any task work.',
  ].join('\n')
}

// The interval comes from the claim (lease.ttlMs and lease.renewEveryMs, a third of the TTL); nothing renews the lease between this agent's calls. See specs/host-integration "Work workflow heartbeat interval".
function leaseRule(c) {
  const ttl = Number(c.leaseTtlMs)
  const every = Number(c.renewEveryMs) > 0 ? Number(c.renewEveryMs) : ttl > 0 ? Math.max(1, Math.floor(ttl / 3)) : 0
  if (!(every > 0)) return '- launch_heartbeat with a short progress text after long steps: every call renews your lease, and a silent launch is expired.'
  return [
    `- Your lease lasts ${ttl > 0 ? `${ttl}ms` : '(see the claim)'} and only your own calls renew it. Call launch_heartbeat with a short progress text at least every ${every}ms (a third of the lease), and never let longer than that pass without a launch_* call.`,
    `  You cannot call a tool while a foreground command runs, so run any command expected to take longer than ${every}ms (a full test suite, an install, a build) in the background and call launch_heartbeat while it runs; then read its output.`,
  ].join('\n')
}

// A claim answer without briefPath falls back to the brief's place in the worktree. See specs/host-integration "Work workflow: worker tool instructions: brief path fallback".
function briefPathOf(c) {
  if (typeof c.briefPath === 'string' && c.briefPath) return c.briefPath
  return `${String(c.worktree || '').replace(/\/+$/, '')}/.orchestrator/brief.md`
}

function workerPrompt(c) {
  return [
    `You are an orchestrator worker holding launch ${c.launchId} for task ${c.taskId}. Work in the worktree ${c.worktree} with your ordinary tools (read, edit, run commands there). Commit on the launch branch as you go; never touch the integration branch.`,
    'Use the orchestrator operator MCP tools with launchId and token for every report (load them with ToolSearch if needed):',
    `- launch_report with kind "submit", seq 1, a summary, and acceptance evidence for every acceptance criterion in the brief, once your work is committed and the worktree is clean. A 409 with "dirtyWorktree" lists uncommitted files: commit them and call again with the same seq.`,
    '- launch_block with seq 2 to ask a human a question when you cannot proceed; while it returns pending, call it again with the same seq until it returns the answer, then continue.',
    '- launch_prerequisite with seq 2 (or the next sequence), prerequisite {kind: "task", id} or {kind: "issue", ref}, and message, when the task cannot proceed until another task or an outside issue is done: commit your work first (a 409 with "dirtyWorktree" lists what is uncommitted), and stop after it answers.',
    leaseRule(c),
    '- launch_inbox to read notices (stuck, nudge, baseMoved, payloadChanged).',
    '- launch_report with kind "fail" if the task cannot be done, saying what would unblock it.',
    'Never write a fallback report file. If any tool returns 401 your launch has been revoked: stop immediately and return outcome "fenced".',
    c.pendingSeq !== undefined
      ? `A question was asked earlier with seq ${c.pendingSeq}${c.pendingAnswer !== undefined ? ` and the answer is: ${c.pendingAnswer}` : '; call launch_block with that seq to collect the answer before continuing'}.`
      : '',
    `Credentials: launchId ${c.launchId}, token ${c.token}.`,
    '',
    `The brief is the file ${briefPathOf(c)}. Read the whole file before doing anything else; it holds the task, its acceptance criteria and the definition of done.`,
    '',
    'When done, return { taskId, outcome, summary } where outcome is submitted, failed, question (you asked and nobody answered within the pending retries), fenced, or released.',
  ].join('\n')
}

// The workflow result: the last verdict for claude-code with its counts; finished and stalled follow from the verdict.
function digestOf(c) {
  return {
    verdict: c.verdict,
    finished: c.verdict === 'finished',
    stalled: c.verdict === 'stalled',
    claimable: Number(c.claimable) || 0,
    preparing: Number(c.preparing) || 0,
    working: Number(c.working) || 0,
    openQuestions: Array.isArray(c.openQuestions) ? c.openQuestions : [],
    awaitingReview: Array.isArray(c.awaitingReview) ? c.awaitingReview : [],
  }
}

async function loop(i) {
  const workerId = `${runTag}-${i + 1}`
  let silent = 0
  const claimKey = `${baseKey}.${i + 1}`
  let unclaimed = 0
  for (let cycle = 0; cycle < 200; cycle++) {
    const negotiating = profile !== undefined && !legacyDaemon
    const c = negotiating
      ? await agent(negotiatedClaimPrompt(workerId, claimKey), { label: `claim ${workerId}`, phase: 'Claim', schema: NEGOTIATED_CLAIM_SCHEMA, model: claimModel, effort: claimEffort })
      : await agent(claimPrompt(workerId), { label: `claim ${workerId}`, phase: 'Claim', schema: CLAIM_SCHEMA, model: claimModel, effort: claimEffort })
    if (c && negotiating && c.noPreview) {
      legacyDaemon = true
      log(`${workerId}: the daemon has no claims preview (an older daemon); claiming exactly without negotiation`)
      continue
    }
    // A claimer that returns nothing is run once more; a held launch comes back to the same worker id with repeated: true. See specs/host-integration "Work workflow: claimer agent: a silent claimer".
    if (!c) {
      if (++silent >= 2) {
        log(`${workerId}: claimer returned nothing twice, loop ends`)
        break
      }
      log(`${workerId}: claimer returned nothing, retrying`)
      continue
    }
    silent = 0
    if (!c.claimed) {
      if (c.error) {
        log(`${workerId}: claimer error, loop ends: ${c.error}`)
        break
      }
      // An answer without a verdict comes from a daemon older than the work verdict, or from a claimer that copied nothing: the loop ends rather than polling to the cycle cap. See specs/host-integration "Work workflow: loop end: digest without a verdict".
      if (typeof c.verdict !== 'string' || !c.verdict) {
        log(`${workerId}: the wait digest holds no work verdict (an older daemon), loop ends`)
        break
      }
      lastDigest = digestOf(c)
      if (STOP_VERDICTS.includes(c.verdict)) break
      // The preview keeps saying this worker has claimable work, yet no claim takes it (for instance an older MCP server whose
      // claim tool does not forward the negotiation fields): the loop ends instead of polling to the cycle cap.
      if (negotiating && c.verdict === 'claim' && !c.pending && ++unclaimed >= UNCLAIMED_ROUNDS) {
        log(`${workerId}: the preview reported claimable work ${UNCLAIMED_ROUNDS} rounds in a row but no claim took it, loop ends`)
        break
      }
      continue
    }
    unclaimed = 0
    if (negotiating && (c.bindingRunner || c.bindingModel)) {
      // The bound target must be one this worker's execution profile runs; otherwise the launch goes back unworked.
      const runner = c.bindingRunner || c.runner
      const model = c.bindingModel || c.model
      const mismatch = runner !== 'claude-code' ? `the binding names runner ${runner}` : !inventoryModels.includes(model) ? `the binding names model ${model}, which is not in executionProfile.inventory` : c.model && c.model !== model ? `the claim names model ${c.model} but its binding ${model}` : ''
      if (mismatch) {
        log(`${workerId}: ${c.taskId} not worked: ${mismatch}; releasing it`)
        await agent(`Call the orchestrator operator MCP tool release (load it with ToolSearch if needed) with launchId "${c.launchId}" and reason "the worker cannot execute the bound profile: ${mismatch}" and unstarted true. Return only the answer's status.`, { label: `release ${workerId} ${c.taskId}`, phase: 'Claim', model: claimModel, effort: claimEffort })
        continue
      }
      // One line per translation warning, before the worker starts; a repeated claim of the same binding logs nothing.
      if (c.warningId && !warned.has(c.warningId)) {
        warned.add(c.warningId)
        log(`${workerId}: profile warning ${c.warningId} for ${c.taskId}: ${c.warningMessage || 'profile translated'} (runs ${runner}/${model}/${c.effort || 'no effort'})`)
      }
    }
    const attempt = `a${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`
    const gate = startVerdict(await agent(`Call the orchestrator operator MCP tool dispatch_receipt (load it with ToolSearch if needed) with launchId "${c.launchId}", token "${c.token}", operation "begin" and attempt "${attempt}". Return { status, action }: the answer's HTTP status and its action field (status 0 when the call failed). Do nothing else.`, { label: `begin ${workerId} ${c.taskId}`, phase: 'Claim', schema: RECEIPT_SCHEMA, model: claimModel, effort: claimEffort }))
    if (gate === 'bound') {
      log(`${workerId}: ${c.taskId} a start was already authorized for this launch; leaving it to its owner`)
      continue
    }
    if (gate === 'hold') {
      log(`${workerId}: ${c.taskId} held: its pool ran out after the claim; the launch went back uncharged`)
      continue
    }
    if (gate === 'unconfirmed') {
      log(`${workerId}: ${c.taskId} the first-start check got no answer that allows a start; releasing it`)
      await agent(`Call the orchestrator operator MCP tool release (load it with ToolSearch if needed) with launchId "${c.launchId}", reason "the daemon did not confirm that the launch may start", unstarted true and attempt "${attempt}". Return only the answer's status.`, { label: `release ${workerId} ${c.taskId}`, phase: 'Claim', model: claimModel, effort: claimEffort })
      continue
    }
    log(`${workerId}: working ${c.taskId}`)
    // The launch's model and effort were fixed when the daemon prepared it; the worker agent runs with them. See specs/model-selection.
    const r = await agent(workerPrompt(c), { label: `work ${workerId} ${c.taskId}`, phase: 'Work', schema: OUTCOME_SCHEMA, ...(c.model ? { model: c.model } : {}), ...(c.effort ? { effort: c.effort } : {}) })
    const outcome = r || { taskId: c.taskId, outcome: 'failed', summary: 'worker agent returned nothing' }
    outcomes.push({ worker: workerId, ...outcome })
    log(`${workerId}: ${c.taskId} ${outcome.outcome}`)
  }
}

if (profileProblem) {
  log(`no loop started: ${profileProblem}`)
  return { runTag, workers: 0, claimModel, claimEffort, outcomes, digest: lastDigest, error: profileProblem }
}
await parallel(Array.from({ length: workers }, (_, i) => () => loop(i)))
return { runTag, workers, claimModel, claimEffort, outcomes, digest: lastDigest, ...(profile ? { negotiated: !legacyDaemon } : {}) }
