// OpenCode 1.18.30 server plugin API. Only an explicit operator action starts a dispatcher.
import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

export function checkVersion(version) {
  if (version !== '1.18.30') throw new Error(
    'OpenCode ' + (version || 'unknown') + ' cannot guarantee quiet child completion in an assigned worktree. ' +
    'This-session dispatch supports 1.18.30. On 2.4.3 direct children can wake the parent and quiet automation inherits its directory.');
}

function rulesFor(claim) {
  const config = claim.opencode?.permissionRules;
  if (!config || !['allow', 'deny'].includes(config['*'])) throw new Error('Missing approved OpenCode permissions');
  const rules = [];
  for (const [permission, patterns] of Object.entries(config)) {
    for (const [pattern, action] of Object.entries(typeof patterns === 'string' ? { '*': patterns } : patterns)) {
      if (!['allow', 'deny'].includes(action)) throw new Error('Unsupported OpenCode permission action');
      rules.push({ permission, pattern, action });
    }
  }
  // Worker reports travel through their bound child response, never through operator credentials.
  for (const permission of ['orchestrator_*', 'task']) rules.push({ permission, pattern: '*', action: 'deny' });
  return rules;
}

function workerPrompt(claim) {
  const { task, acceptanceCriteria, checkCommand, dependencies, branch, baseSha } = claim.brief;
  return 'Implement the assigned task in your current directory. Commit policy: ' + claim.commitPolicy +
    '. Return one JSON object as your final text with kind ("submit" or "fail"), summary, tests, ' +
    'and acceptance (criterion and evidence for each acceptance criterion). Include why on failure. ' +
    'If the task cannot proceed until another task or an outside issue is done, commit your work and return kind "prerequisite" with prerequisite ({"kind":"task","id":...} or {"kind":"issue","ref":...}) and message. ' +
    'For a justified no-change submission include noChanges.justification. The host submits the report.\n' +
    JSON.stringify({ task, acceptanceCriteria, checkCommand, dependencies, branch, baseSha });
}

function finalReport(message) {
  const text = message.parts.filter(p => p.type === 'text').map(p => p.text).join('').trim();
  const result = JSON.parse(text.replace(/^```(?:json)?\s*|\s*```$/g, ''));
  if (result?.kind === 'submit' && !result.summary) throw new Error('Child returned no submission summary');
  if (!['submit', 'fail', 'prerequisite'].includes(result?.kind) || (result.kind === 'fail' && !result.why)) throw new Error('Child returned no terminal report');
  if (result.kind === 'prerequisite' && (!result.prerequisite || !result.message)) throw new Error('Child returned a prerequisite report without prerequisite and message');
  const fields = ['prerequisite', 'message', 'kind', 'summary', 'tests', 'acceptance', 'decisions', 'deviations', 'followUps', 'interfaces', 'proposals', 'noChanges', 'why', 'tried', 'whatWouldUnblock'];
  return Object.fromEntries(fields.filter(k => k in result).map(k => [k, result[k]]));
}

function childUsage(messages) {
  let total;
  for (const { parts } of messages) for (const part of parts) {
    if (part.type !== 'step-finish') continue;
    const t = part.tokens;
    if (!Number.isSafeInteger(t?.input) || !Number.isSafeInteger(t.output)) continue;
    total ??= { input: 0, output: 0, cachedInput: 0, cacheWriteInput: 0, reasoningOutput: 0 };
    total.input += t.input + (t.cache?.read ?? 0);
    total.output += t.output;
    total.cachedInput += t.cache?.read ?? 0;
    total.cacheWriteInput += t.cache?.write ?? 0;
    total.reasoningOutput += t.reasoning ?? 0;
  }
  return total;
}

const LIMIT_MESSAGE = /\brate[ _-]?limit(?:ed|s)?\b|\busage limit\b|\bquota (?:exceeded|exhausted|reached)\b|\binsufficient_quota\b|\btoo many requests\b|\bresource_exhausted\b/i;

/** INVARIANT: only OpenCode's own typed APIError, with status 429 or a limit message, is a provider limit; any other terminal error stays an ordinary failure. */
export function providerLimit(error) {
  if (error?.name !== 'APIError') return undefined;
  const message = String(error.data?.message ?? '');
  if (error.data?.statusCode !== 429 && !LIMIT_MESSAGE.test(message)) return undefined;
  return { detail: message || 'HTTP 429', ...(Number.isFinite(error.data?.retryAfterMs) ? { resetAfterMs: error.data.retryAfterMs } : {}) };
}

export function createDispatcher({ client, operator, parentID, directory, capacity, warn }) {
  const active = new Map(); // launch -> immutable worker, child and credential
  const settled = new Set();
  let running;
  let closed = false;
  const session = client.session;
  const scope = row => ({ path: { id: row.childId }, query: { directory: row.worktree }, throwOnError: true });
  const identity = row => ({ workerId: row.workerId, launchId: row.launchId });
  const abort = row => session.abort(scope(row));
  const receipt = (row, operation, workerRef) => operator.call('dispatch_receipt',
    { launchId: row.launchId, token: row.token, operation, workerRef });

  async function start(offer) {
    if (closed || settled.has(offer.launchId) || active.has(offer.launchId) || offer.claim !== 'exact') return;
    const workerId = 'opencode-' + offer.launchId;
    const claim = await operator.call('claim', { runner: 'opencode', native: true, access: 'local', workerId,
      taskId: offer.taskId, offerId: offer.offerId, receiptKey: offer.receiptKey });
    if (claim.status !== 200 || claim.launchId !== offer.launchId) throw new Error('Native offer did not resolve to its launch');
    const row = { ...claim, workerId, childId: claim.native?.child };
    active.set(row.launchId, row);
    try {
      if (row.runner !== 'opencode' || row.native?.coordinator !== parentID || row.opencode?.profile?.endpointPolicyDigest)
        throw new Error('The claim requires a different native coordinator or provider route');
      if (!path.isAbsolute(row.worktree) || await realpath(row.worktree) === await realpath(directory))
        throw new Error('Launch requires its own assigned worktree');
      const permission = rulesFor(row);
      const split = row.model.indexOf('/');
      if (split < 1 || split === row.model.length - 1) throw new Error('Launch requires an explicit provider/model');
      row.modelSpec = { providerID: row.model.slice(0, split), modelID: row.model.slice(split + 1) };
      const providers = (await client.provider.list({ query: { directory: row.worktree }, throwOnError: true })).data;
      const model = providers.all.find(p => p.id === row.modelSpec.providerID)?.models[row.modelSpec.modelID];
      if (!model || !providers.connected.includes(row.modelSpec.providerID) || (row.effort && !model.variants?.[row.effort]))
        throw new Error('Connected OpenCode provider does not offer the requested model and variant');
      const permit = await receipt(row, 'begin');
      if (permit.action === 'hold') { active.delete(row.launchId); return; }
      if (permit.action === 'observe' && permit.workerRef === row.childId && row.childId) return;
      if (permit.action !== 'spawn' || row.childId) throw new Error('Uncertain OpenCode spawn; a fresh child cannot be started');
      if (closed) return;
      const child = (await session.create({ query: { directory: row.worktree }, throwOnError: true,
        body: { parentID, title: row.taskId + ' (@build subagent)', permission } })).data;
      if (!child?.id || child.parentID !== parentID || await realpath(child.directory) !== await realpath(row.worktree) ||
          !isDeepStrictEqual(child.permission, permission)) throw new Error('Child parent, worktree or permission did not match the launch');
      row.childId = child.id;
      const bound = await receipt(row, 'confirm', row.childId);
      if (bound.action !== 'observe' || bound.workerRef !== row.childId) throw new Error('OpenCode child binding was not confirmed');
      if (closed) return;
      await session.promptAsync({ ...scope(row), body: { agent: 'build', model: row.modelSpec, variant: row.effort,
        parts: [{ type: 'text', text: workerPrompt(row) }] } });
    } catch (error) {
      row.failure = String(error.message);
    }
  }

  async function inspect(row) {
    let state;
    try { state = await operator.call('native_child_status', identity(row)); }
    catch (e) {
      if (![401, 403, 404, 409, 410].includes(e.status)) throw e;
    }
    if (state?.state !== 'live' || state.native?.coordinator !== parentID || (row.childId && state.native?.child !== row.childId)) {
      if (row.childId) await abort(row);
      active.delete(row.launchId);
      settled.add(row.launchId);
      return;
    }
    let report;
    if (!row.failure) {
      const messages = (await session.messages(scope(row))).data;
      const users = messages.filter(m => m.info.role === 'user');
      if (!users.length) return;
      const user = users[0].info;
      const workers = messages.filter(m => m.info.role === 'assistant' && m.info.parentID === user.id);
      const last = workers.at(-1);
      if (!last?.info.time.completed || (!last.info.error && (!last.info.finish || last.info.finish === 'tool-calls'))) return;
      // Stale reads and late results from an earlier child cannot settle the current lease.
      if (user.sessionID !== row.childId || workers.some(m => m.info.sessionID !== row.childId)) return;
      if (users.length !== 1 || workers.some(m => m.info.modelID !== row.modelSpec.modelID ||
          m.info.providerID !== row.modelSpec.providerID)) row.failure = 'Child transcript does not match its bound launch';
      else if (last.info.error) {
        const limit = providerLimit(last.info.error);
        if (limit) {
          let settled_ = false;
          try {
            const r = await operator.call('release', { launchId: row.launchId, reason: 'OpenCode child hit a provider limit', keep: true, limit });
            settled_ = Boolean(r?.limit);
          } catch (e) {
            // INVARIANT: the child is dropped only once the daemon recorded the limit or no longer holds the launch; any other answer keeps it for the next tick.
            if (![401, 403, 404, 410].includes(e.status)) throw e;
            settled_ = true;
          }
          if (!settled_) return;
          await abort(row);
          active.delete(row.launchId);
          settled.add(row.launchId);
          return;
        }
        row.failure = 'OpenCode child failed: ' + last.info.error.name;
      }
      else {
        const tokens = childUsage(workers);
        if (tokens) await operator.call('native_child_usage', { ...identity(row), childId: row.childId, usage: { tokens, model: row.model } });
        try { report = finalReport(last); } catch { row.failure = 'OpenCode child did not return the required final JSON report'; }
      }
    }
    report ??= { kind: 'fail', why: row.failure };
    try {
      if (report.kind === 'prerequisite') await operator.call('launch_prerequisite', { prerequisite: report.prerequisite, message: report.message, summary: report.summary, launchId: row.launchId, token: row.token, seq: 1 });
      else await operator.call('launch_report', { ...report, launchId: row.launchId, token: row.token, seq: 1 });
    }
    catch (e) {
      if (report.kind === 'fail' || ![400, 409].includes(e.status)) throw e;
      row.failure = 'OpenCode submission refused: ' + e.message;
      return;
    }
    active.delete(row.launchId);
    settled.add(row.launchId);
  }

  async function poll() {
    for (const row of active.values()) {
      try { await inspect(row); } catch (e) { warn(e.message); }
    }
    if (closed) return;
    const ready = await operator.call('dispatch_ready', { runner: 'opencode', capacity });
    for (const offer of ready.offers) await start(offer);
  }

  return {
    tick() {
      if (closed || running) return running ?? Promise.resolve();
      running = poll().finally(() => { running = undefined; });
      return running;
    },
    async close() {
      closed = true;
      await running?.catch(() => {});
      await Promise.allSettled([...active.values()].filter(r => r.childId).map(abort));
      await operator.close();
    },
  };
}
