// Claude Code function-hook module. Only the worker's own turns call a model.
// Register the worker type per offer so that an early report can wait for its native identity.
const server = 'plugin:orchestrator:operator'
const runner = 'claude-code'
// Default inventory for the active model. An explicit inventory can describe another deployment.
// https://platform.claude.com/docs/en/build-with-claude/effort
function defaultProfile(model) {
  let levels
  if (/^claude-(?:(?:opus|sonnet)-5(?:-5)?|haiku-5-5|opus-4-[78]|(?:fable|mythos)-5(?:-[12])?)(?:-\d{8})?$/.test(model)) {
    levels = ['low', 'medium', 'high', 'xhigh', 'max']
  } else if (/^claude-(opus|sonnet)-4-6(?:-\d{8})?$/.test(model)) {
    levels = ['low', 'medium', 'high', 'max']
  } else if (/^claude-opus-4-5(?:-\d{8})?$/.test(model)) {
    levels = ['low', 'medium', 'high']
  }
  const effortControl = levels ? { kind: 'levels', levels } : { kind: 'unadjustable' }
  return { protocol: 1, runner, inventory: [{ runner, author: 'anthropic', model, tools: true, effortControl }] }
}

export async function operator($, repo, tool, args) {
  const result = await $.mcp.call(server, tool, { ...args, repo })
  const body = JSON.parse(result.content.find(block => block.type === 'text').text)
  if (result.isError || body.status >= 400) {
    throw Object.assign(new Error(body.error || body.reason || body.destination?.unavailableReason || tool + ' refused'), { status: body.status })
  }
  return body
}

let run
let generation = 0
let busy = false
let tickAgain = false
let timer
const starting = new Map()
const owned = new Map()
const pending = new Map()

function stop() {
  generation++
  timer?.cancel()
  timer = undefined
  run = undefined
}

async function finish($, child) {
  const args = { workerId: child.workerId, launchId: child.launchId }
  const state = await operator($, child.repo, 'native_child_status', args)
  if (state.native.child !== child.id) throw new Error('Native child binding changed')
  const row = (await $.agent.list()).find(agent => agent.id === child.id)
  const readings = row?.usage
  if (readings?.length && readings.every(r => r.model === state.model)) {
    const totals = { input: 0, output: 0, cachedInput: 0, cacheWriteInput: 0 }
    for (const reading of readings) {
      totals.input += reading.input_tokens + reading.cache_read_input_tokens
      totals.output += reading.output_tokens
      totals.cachedInput += reading.cache_read_input_tokens
      totals.cacheWriteInput += reading.cache_creation_input_tokens
    }
    await operator($, child.repo, 'native_child_usage', { ...args, childId: child.id, usage: { model: state.model, tokens: totals } })
  }
  // A host report never submits a task. Only the worker can submit its evidence.
  if (state.state === 'live') {
    await operator($, child.repo, 'release', { launchId: child.launchId, keep: true, reason: 'Claude worker ended before daemon submission' })
  }
  child.finished = true
}

async function dispatch($, job, offer) {
  const workerId = 'claude-' + offer.launchId
  const claimArgs = { native: true, runner, access: 'local', brief: false, offerId: offer.offerId, workerId }
  if (offer.claim === 'negotiated') Object.assign(claimArgs, {
    executionProfile: job.profile, claimKey: offer.receiptKey, graphRev: offer.graphRev, policyDigest: offer.policyDigest,
  })
  else claimArgs.receiptKey = offer.receiptKey
  pending.set(offer.offerId, offer)
  await savePending($, job)
  let claim
  try {
    claim = await operator($, job.repo, 'claim', claimArgs)
  } catch (error) {
    if (error.status !== 404 && error.status !== 409) throw error
    pending.delete(offer.offerId)
    await savePending($, job)
    return
  }
  if (claim.status === 202) return
  const release = async reason => {
    await operator($, job.repo, 'release', { launchId: claim.launchId, keep: true, reason })
    pending.delete(offer.offerId)
    await savePending($, job)
  }
  if (job !== run) return release('Stopped before native spawn')
  const target = claim.binding?.target ?? claim
  const entry = job.profile.inventory.find(row => row.model === target.model && row.runner === target.runner)
  if (!entry || target.effort && !entry.effortControl.levels?.includes(target.effort)) {
    await release('Unsupported bound Claude profile')
    throw new Error('Unsupported bound Claude model or effort')
  }
  let type
  try {
    type = await $.agent.register({
      name: 'worker-' + offer.launchId,
      description: 'Worker for orchestrator task ' + claim.taskId,
      prompt: 'Work only in the assigned prepared worktree. Follow the private orchestrator brief and its reporting instructions.',
      background: true, model: target.model, ...(target.effort ? { effort: target.effort } : {}),
      // Omission inherits the parent permission mode and its rules, including restrictions.
    })
  } catch (error) {
    await release('Claude refused worker type registration')
    throw error
  }
  let resolve
  const identity = new Promise(done => { resolve = done })
  starting.set(type.agent, identity)
  try {
    if (job !== run) return await release('Stopped before native spawn')
    const receipt = await operator($, job.repo, 'dispatch_receipt', { launchId: claim.launchId, token: claim.token, operation: 'begin' })
    if (receipt.action === 'hold') {
      pending.delete(offer.offerId)
      await savePending($, job)
      return
    }
    if (receipt.action !== 'spawn') {
      // A lost spawn response is never permission to create another child. The host task
      // roster exposes the worker type and the spawning plugin even during its first turn.
      const rows = await $.agent.list()
      const matches = rows.filter(row => row.type === type.agent && row.spawnedBy === 'orchestrator')
      const id = receipt.workerRef ?? (matches.length === 1 ? matches[0].id : undefined)
      if (!id) throw new Error('Uncertain native spawn; reconcile the session task list before retrying')
      await remember($, job, workerId, claim, id, offer.offerId)
      return
    }
    if (job !== run) return await release('Stopped before native spawn')
    const spawned = await $.agent.spawn({
      subagentType: type.agent, cwd: claim.worktree, description: claim.taskId,
      prompt: 'Verify your working directory is ' + JSON.stringify(claim.worktree) + ' before editing. Read ' +
        JSON.stringify(claim.briefPath) + ' and complete the task. Use operator launch tools with repo ' + JSON.stringify(job.repo) + '. Load the launch tools with ToolSearch if needed. Never call the API using a shell.',
    })
    if (spawned.deny) {
      await release('Claude refused native spawn: ' + spawned.deny)
      throw new Error(spawned.deny)
    }
    if (!spawned.agentId) throw new Error('Claude returned no native agent identity')
    await remember($, job, workerId, claim, spawned.agentId, offer.offerId)
  } finally {
    resolve()
    starting.delete(type.agent)
    await type.dispose()
  }
}

async function savePending($, job) {
  await $.store.set('pending-' + job.session, { repo: job.repo, offers: [...pending.values()] })
}

async function remember($, job, workerId, claim, id, offerId) {
  const child = { repo: job.repo, workerId, launchId: claim.launchId, id, token: claim.token, reported: false, bound: false }
  owned.set(id, child)
  await bind($, child)
  await $.store.set('worker-' + job.session + '-' + id, { repo: child.repo, workerId, launchId: child.launchId, id })
  pending.delete(offerId)
  await savePending($, job)
}

async function bind($, child) {
  if (child.token) {
    await operator($, child.repo, 'dispatch_receipt', { launchId: child.launchId, token: child.token, operation: 'confirm', workerRef: child.id })
    delete child.token
  } else {
    const state = await operator($, child.repo, 'native_child_status', { launchId: child.launchId, workerId: child.workerId })
    if (state.native?.child !== child.id) throw new Error('Native child ownership could not be reconciled')
  }
  child.bound = true
}

async function tick($) {
  if (busy) { tickAgain = true; return }
  busy = true
  const job = run
  try {
    for (const child of owned.values()) {
      if (!child.bound) await bind($, child)
      if (child.reported && !child.finished) await finish($, child)
    }
    if (!job || job !== run) return
    const ready = await operator($, job.repo, 'dispatch_ready', { runner, capacity: job.capacity, executionProfile: job.profile })
    if (ready.verdict === 'finished') { stop(); return }
    const offers = new Map(pending)
    for (const offer of ready.offers) offers.set(offer.offerId, offer)
    for (const offer of offers.values()) {
      if (job !== run) break
      await dispatch($, job, offer)
    }
  } catch (error) {
    // Refusals require an explicit restart. Continue reconciling owned children.
    run = undefined
    $.ui.status('Orchestrator dispatch paused: ' + error.message + '. Restart explicitly after resolving this reason.')
  } finally {
    busy = false
    if (tickAgain) {
      tickAgain = false
      $.clock.after(0, () => { void tick($) })
    }
  }
}

export function register(on) {
  on('command.run', async ($, e, next) => {
    if (e.command !== 'orchestrator:run' || !/(?:^|\s)--destination(?:=|\s+)this-session(?:\s|$)/.test(e.args)) return next(e)
    try {
      const rest = e.args.replace(/(?:^|\s)--destination(?:=|\s+)this-session(?:\s|$)/, ' ').trim()
      const options = rest.startsWith('{') ? JSON.parse(rest) : rest ? { path: rest } : {}
      const { version } = await $.session.version()
      const parts = version.match(/^(\d+)\.(\d+)\.(\d+)/)
      if (!parts || +parts[1] < 2 || +parts[1] === 2 && (+parts[2] < 1 || +parts[2] === 1 && +parts[3] < 333)) throw new Error('Claude Code 2.1.333 or newer with native spawn cwd support is required')
      const limits = await $.agent.limits()
      if (!limits.isBackgroundEnabled || limits.concurrent < 1) throw new Error('This host disables background agents')
      const repo = await $.session.root()
      if (run && run.repo !== repo) throw new Error('This session is already dispatching for another repository')
      const threadId = await $.session.id()
      const profile = options.executionProfile ?? defaultProfile(await $.session.model())
      const ticket = generation
      const setup = await operator($, repo, 'run', { path: options.path, nodes: options.nodes, content: options.content, destination: 'this-session', threadId })
      if (setup.observing || ticket !== generation) return { text: 'Orchestrator run belongs to another session or was stopped.' }
      if (setup.destination?.session?.host !== runner || setup.destination.session.id !== threadId) throw new Error('Operator lacks verified Claude native attachment support')
      const saved = await $.store.get('pending-' + threadId)
      if (saved?.repo === repo) for (const offer of saved.offers) pending.set(offer.offerId, offer)
      run = { repo, session: threadId, profile, capacity: limits.concurrent }
      timer ??= $.clock.every(1000, () => { void tick($) })
      await tick($)
      return { text: run ? 'Orchestrator workers run in this session. Open /tasks to see them.' : 'Orchestrator dispatch finished or paused. See session status.' }
    } catch (error) { return { text: 'Orchestrator this-session unavailable: ' + error.message + '. Choose an alternative explicitly.' } }
  })
  on('agent.report', async ($, e, next) => {
    if (starting.has(e.subagentType)) await starting.get(e.subagentType)
    let child = owned.get(e.agentId)
    if (!child) {
      const saved = await $.store.get('worker-' + await $.session.id() + '-' + e.agentId)
      if (!saved || saved.id !== e.agentId) return next(e)
      child = { ...saved, bound: false }
      owned.set(child.id, child)
    }
    child.reported = true
    await tick($)
    return { consumed: 'Orchestrator worker completion received' }
  })
  on('session.stop', ($, e, next) => { stop(); pending.clear(); return next(e) })
  on('session.end', ($, e, next) => { stop(); pending.clear(); return next(e) })
}
