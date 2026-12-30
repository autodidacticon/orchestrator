/**
 * Worker-found dependencies: accepting one into the graph, and carrying accepted ones through tracker imports.
 * See specs/operator-control "Dependency proposals".
 */
import { parse as parseYaml, stringify as toYaml } from 'yaml';
import { classifyReload } from '../graph/diff.js';
import { parseGraph } from '../graph/load.js';
import type { ApiResponse, Orchestrator } from '../loop/orchestrator.js';
import type { DependencyEdge, Proposal } from '../state/store.js';

export type FileNode = Record<string, unknown> & { id: string; deps?: unknown };

/** The graph readers and writers of the routes module, passed in so this file does not import it. */
export interface GraphIo {
  read(orch: Orchestrator): Promise<{ nodes: FileNode[] }>;
  validate(content: string): ApiResponse | undefined;
  write(orch: Orchestrator, content: string): Promise<ApiResponse>;
  /** The graph document exactly as stored, or undefined when none is. */
  snapshot(orch: Orchestrator): Promise<string | undefined>;
  /** The revision of the graph input a writer would read next, or undefined when there is none or it cannot be read. */
  inputRev(orch: Orchestrator): Promise<string | undefined>;
  /** Put a snapshot back byte for byte and reload, but only while the input still has revision `ifRev`: it is checked again immediately before the input is replaced. */
  restore(orch: Orchestrator, text: string | undefined, ifRev: string): Promise<void>;
}

const writing = new WeakSet<Orchestrator>();

export function graphWriting(orch: Orchestrator): boolean {
  return writing.has(orch);
}

/** Runs one graph write at a time: a second one is refused with 409 and writes nothing. */
export async function exclusiveGraphWrite(orch: Orchestrator, run: () => Promise<ApiResponse>): Promise<ApiResponse> {
  if (writing.has(orch)) return { status: 409, body: { error: 'another graph import is in progress' } };
  writing.add(orch);
  try {
    return await run();
  } finally {
    writing.delete(orch);
  }
}

const intentKey = (proposalId: string): string => `dependency.approving.${proposalId}`;

/** What an operator's accept of a proposal committed to before writing the graph: the node it adds, the revision of the candidate document, and the input to put back if the accept is abandoned. */
interface ApprovalIntent {
  target: string;
  rev: string;
  prior: string | null;
}

function approvalIntent(orch: Orchestrator, proposalId: string): ApprovalIntent | undefined {
  const raw = orch.store.getKv(intentKey(proposalId));
  return raw ? (JSON.parse(raw) as ApprovalIntent) : undefined;
}

const clearIntent = (orch: Orchestrator, proposalId: string): void => orch.store.setKv(intentKey(proposalId), '');

const withDep = (node: FileNode, dep: string): void => {
  const deps = Array.isArray(node.deps) ? (node.deps as string[]) : [];
  if (!deps.includes(dep)) node.deps = [...deps, dep];
};

/** An outside issue is an external node that names it: `issue` records the reference, or, without one, the id is the reference. A node whose `issue` names another issue never matches, whatever its id. */
const namesIssue = (node: FileNode, ref: string): boolean => node.kind === 'external' && (node.issue !== undefined ? node.issue === ref : node.id === ref);

const newExternal = (id: string, ref: string, p: Proposal): FileNode => ({ id, kind: 'external', done: false, deps: [], title: ref, issue: ref, proposal: p.id, proposedBy: p.taskId });

function blockedOnProposal(orch: Orchestrator, p: Proposal, edge: DependencyEdge): boolean {
  const status = orch.entry(edge.task).status;
  return status.kind === 'blocked' && status.reason.kind === 'needsPrerequisite' && status.reason.proposal === p.id;
}

function staleReason(orch: Orchestrator, p: Proposal, edge: DependencyEdge): string | undefined {
  const current = orch.store.getProposal(p.id);
  if (current?.status !== 'pending') return `proposal ${p.id} is ${current?.status ?? 'gone'}`;
  return blockedOnProposal(orch, p, edge) ? undefined : `task ${edge.task} is not blocked on proposal ${p.id}`;
}

/** Records the decision and releases the task: the one transaction every approval commits in. */
function commitApproval(orch: Orchestrator, p: Proposal, edge: DependencyEdge, intent: ApprovalIntent): boolean {
  let unblocked = false;
  orch.store.appendEvent({ kind: 'graph.imported', payload: { rev: intent.rev, proposal: p.id } }, orch.now());
  orch.store.updateProposal(p.id, { status: 'accepted', nodeId: intent.target, decidedAt: orch.now() });
  clearIntent(orch, p.id);
  unblocked = orch.unblock(edge.task, { fenced: true }).ok;
  return unblocked;
}

const approvalHooked = new WeakSet<Orchestrator>();

/**
 * Makes the approval part of adopting the graph: when a reload adopts the candidate an operator's accept wrote, the
 * proposal's approval, the import event and the task's release commit in the same transaction as the snapshot, so no
 * reader, scheduler or restarted daemon sees the dependency without its approval. Call it before the first load.
 */
export function approveAtAdoption(orch: Orchestrator): void {
  if (approvalHooked.has(orch)) return;
  approvalHooked.add(orch);
  orch.onGraphAdopted((rev) => {
    for (const p of orch.store.listProposals({ status: 'pending' })) {
      const intent = p.kind === 'dependency' && p.edge ? approvalIntent(orch, p.id) : undefined;
      if (!intent || intent.rev !== rev || !p.edge || !blockedOnProposal(orch, p, p.edge)) continue;
      commitApproval(orch, p, p.edge, intent);
    }
  });
  orch.guardGraphAdoption((rev) => {
    if (retiredRevs.get(orch)?.has(rev)) return ['an interrupted accept for this graph was retired; its dependency is not adopted'];
    return orch.store
      .listProposals({ status: 'pending' })
      .filter((p) => p.kind === 'dependency' && p.edge && approvalIntent(orch, p.id)?.rev === rev && !blockedOnProposal(orch, p, p.edge))
      .map((p) => `the accept of proposal ${p.id} was abandoned; its dependency is not adopted`);
  });

}

const retiredRevs = new WeakMap<Orchestrator, Set<string>>();

const retire = (orch: Orchestrator, rev: string): void => {
  const set = retiredRevs.get(orch) ?? new Set<string>();
  set.add(rev);
  retiredRevs.set(orch, set);
};

/** Lets a revision be adopted again: every write of a graph input calls it, so only a read that predates the retirement is refused. */
export function allowGraphRev(orch: Orchestrator, rev: string): void {
  retiredRevs.get(orch)?.delete(rev);
}

/**
 * Settles every accept that was recorded and has neither finished nor been refused, before another writer reads the
 * graph input. While its task is still blocked on the proposal and the input is still its candidate, the load adopts it
 * with its approval; a refused load puts the previous input back. Once the task moved on, or the input was replaced,
 * nothing is left to approve: the candidate's revision is retired (a scheduler read already in flight cannot adopt it),
 * the candidate is taken back out of the input when it is still there, and the record is cleared. Every restore is
 * decided from state read after the last wait, and only while the input is still the candidate. Run it inside the graph write lock.
 */
export async function resolveApprovals(orch: Orchestrator, io: GraphIo): Promise<void> {
  for (const listed of orch.store.listProposals({ status: 'pending' })) {
    if (listed.kind !== 'dependency' || !listed.edge || !approvalIntent(orch, listed.id)) continue;
    const pending = (): { p: Proposal; edge: DependencyEdge; intent: ApprovalIntent } | undefined => {
      const p = orch.store.getProposal(listed.id);
      const intent = approvalIntent(orch, listed.id);
      return p?.status === 'pending' && p.edge && intent ? { p, edge: p.edge, intent } : undefined;
    };
    const first = pending()!;
    const unchanged = async (rev: string): Promise<boolean> => (await io.inputRev(orch)) === rev;
    if ((await unchanged(first.intent.rev)) && pending() && blockedOnProposal(orch, first.p, first.edge)) {
      const priorRejection = orch.graphRejected();
      await orch.loadGraph();
      const left = pending();
      if (left && (await unchanged(left.intent.rev)) && pending()) {
        retire(orch, left.intent.rev);
        await io.restore(orch, left.intent.prior ?? undefined, left.intent.rev);
        orch.restoreGraphRejection(priorRejection);
      }
    } else {
      const left = pending();
      if (!left) continue;
      retire(orch, left.intent.rev);
      if (!blockedOnProposal(orch, left.p, left.edge) && (await unchanged(left.intent.rev))) {
        await io.restore(orch, left.intent.prior ?? undefined, left.intent.rev);
        orch.restoreGraphRejection(undefined);
      }
      clearIntent(orch, left.p.id);
      continue;
    }
    if (pending()) clearIntent(orch, listed.id);
  }
}

/**
 * Accept a worker's dependency: the task's deps gain the prerequisite (an outside issue becomes an open external node),
 * the graph reloads, and the task blocked on this very proposal returns to unstarted with its kept work. One graph write
 * runs at a time, rejecting a proposal included. The document is checked for reload and ingest refusal before it is
 * written; the accept records its target and the candidate's revision first, and the reload that adopts that revision
 * commits the approval with the snapshot (`approveAtAdoption`). A refusal, or a block that changed during the write,
 * puts the previous document back byte for byte and leaves the proposal pending. A crash after the write leaves the
 * candidate unadopted: the next load adopts it with its approval, and a repeated accept reuses the recorded node.
 */
export async function acceptDependency(orch: Orchestrator, p: Proposal, edge: DependencyEdge, opts: { nodeId?: string }, io: GraphIo): Promise<ApiResponse> {
  return exclusiveGraphWrite(orch, async () => {
    const refuse = (reason: string, extra: Record<string, unknown> = {}): ApiResponse => ({ status: 409, body: { ok: false, reason, ...extra } });
    await resolveApprovals(orch, io);
    const decided = orch.store.getProposal(p.id);
    if (decided?.status === 'accepted') return { status: 200, body: { ok: true, id: p.id, nodeId: decided.nodeId, duplicate: true, unblocked: true, written: false } };
    const stale = staleReason(orch, p, edge);
    if (stale) return refuse(stale);
    const issue = edge.prerequisite.kind === 'issue' ? edge.prerequisite.ref : undefined;
    const earlier = approvalIntent(orch, p.id);
    const target = edge.prerequisite.kind === 'task' ? edge.prerequisite.id : earlier?.target || opts.nodeId?.trim() || edge.prerequisite.ref;
    const prior = earlier ? earlier.prior ?? undefined : await io.snapshot(orch);
    const priorRejection = orch.graphRejected();
    const doc = await io.read(orch);
    const task = doc.nodes.find((n) => n.id === edge.task);
    if (!task) return refuse(`task ${edge.task} is not in the graph file`);
    const existing = doc.nodes.find((n) => n.id === target);
    if (issue === undefined && !existing) return refuse(`prerequisite ${target} is no longer in the graph`);
    if (issue !== undefined && existing && !namesIssue(existing, issue)) return refuse(`node ${target} is not the outside issue ${issue}`);
    if (issue !== undefined && !existing) doc.nodes.unshift(newExternal(target, issue, p));
    withDep(task, target);
    const content = toYaml({ nodes: doc.nodes });
    const invalid = io.validate(content);
    if (invalid) return { status: 400, body: { ...invalid.body, ok: false, id: p.id, nodeId: target } };
    const candidate = parseGraph(content);
    const reasons = orch.reloadRefusals(candidate);
    if (reasons.length) return refuse('the graph reload would be refused; nothing was written', { reasons });
    const raced = staleReason(orch, p, edge);
    if (raced) return refuse(raced);
    return orch.stageDecision(edge.task, async () => {
      const intent: ApprovalIntent = { target, rev: candidate.rev, prior: prior ?? null };
      orch.store.setKv(intentKey(p.id), JSON.stringify(intent));
      const written = await io.write(orch, content);
      if (written.body['accepted'] !== true) {
        await io.restore(orch, prior, candidate.rev);
        orch.restoreGraphRejection(priorRejection);
        clearIntent(orch, p.id);
        return refuse('the graph reload was refused; the graph was restored', { ...written.body });
      }
      let unblocked = orch.store.getProposal(p.id)?.status === 'accepted';
      if (!unblocked && staleReason(orch, p, edge) === undefined) {
        orch.store.transaction(() => {
          unblocked = commitApproval(orch, p, edge, intent);
        });
      }
      return { status: 200, body: { ok: true, id: p.id, nodeId: target, dependency: { task: edge.task, dependsOn: target }, unblocked, written: true, ...written.body } } as ApiResponse;
    });
  });
}

/**
 * A tracker import replaces the graph from the tracker's own links, which know nothing of a dependency a worker found
 * and an operator accepted. The accepted ones are added back to the incoming document, so the task keeps waiting on what
 * was approved. An outside issue the document lacks comes back as an external node that keeps the state the active graph
 * recorded for it, so a closed issue stays closed. A document whose node of that id is something else is refused, not
 * silently left without the edge.
 */
export function carryAcceptedEdges(orch: Orchestrator, content: string): { content: string } | { conflict: string } {
  const accepted = orch.store.listProposals({ status: 'accepted' }).filter((p) => p.kind === 'dependency' && p.edge && p.nodeId);
  if (!accepted.length) return { content };
  let doc: { nodes?: unknown };
  try {
    doc = parseYaml(content) as { nodes?: unknown };
  } catch {
    return { content };
  }
  if (!doc || !Array.isArray(doc.nodes)) return { content };
  if (!doc.nodes.every((n) => n !== null && typeof n === 'object' && typeof (n as FileNode).id === 'string')) return { content };
  const nodes = doc.nodes as FileNode[];
  let changed = false;
  for (const p of accepted) {
    const edge = p.edge!;
    const target = p.nodeId!;
    const task = nodes.find((n) => n.id === edge.task);
    if (!task) continue;
    if (task.deps !== undefined && !Array.isArray(task.deps)) return { content };
    const existing = nodes.find((n) => n.id === target);
    const ref = edge.prerequisite.kind === 'issue' ? edge.prerequisite.ref : undefined;
    if (!existing && ref === undefined) return { conflict: `the import has ${edge.task} but not ${target}, which was accepted as its prerequisite` };
    if (existing && ref !== undefined && !namesIssue(existing, ref)) return { conflict: `the import has a node ${target} that is not the outside issue ${ref} accepted for ${edge.task}` };
    if (!existing && ref !== undefined) {
      const known = orch.hasGraph() ? orch.graph().nodes.get(target) : undefined;
      nodes.unshift({ ...newExternal(target, ref, p), done: known?.kind === 'external' ? known.done : false });
    }
    withDep(task, target);
    changed = true;
  }
  return { content: changed ? toYaml({ nodes }) : content };
}
