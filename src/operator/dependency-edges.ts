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

/** What the routes module gives this file to read the graph input and check a document, so this file does not import it. */
export interface GraphIo {
  validate(content: string): ApiResponse | undefined;
  /** The graph input as stored (the file, or the proposed slot, or the active graph when there is none). It is only read: an approval never writes it. */
  input(orch: Orchestrator): Promise<string>;
}

const inputNodes = (content: string): FileNode[] => {
  const doc = parseYaml(content) as { nodes?: unknown } | undefined;
  return doc && Array.isArray(doc.nodes) ? (doc.nodes as FileNode[]).filter((n) => n !== null && typeof n === 'object') : [];
};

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

/**
 * Accept a worker's dependency. The approval is the daemon's own record: the proposal becomes accepted with its target
 * node, the task is released, and the graph that adds the edge (an outside issue becomes an open external node) is
 * adopted, all in one transaction. The editable graph input is never written; every later load derives the same edge from
 * the accepted proposal (`carryAcceptedEdges`), so a newer edit to the input cannot be lost and a read of the input cannot
 * install the edge without its approval. A refusal, or a block that changed meanwhile, commits nothing. One graph write
 * runs at a time, rejecting a proposal included.
 */
export async function acceptDependency(orch: Orchestrator, p: Proposal, edge: DependencyEdge, opts: { nodeId?: string }, io: GraphIo): Promise<ApiResponse> {
  return exclusiveGraphWrite(orch, async () => {
    const refuse = (reason: string, extra: Record<string, unknown> = {}): ApiResponse => ({ status: 409, body: { ok: false, reason, ...extra } });
    const stale = staleReason(orch, p, edge);
    if (stale) return refuse(stale);
    const issue = edge.prerequisite.kind === 'issue' ? edge.prerequisite.ref : undefined;
    const target = edge.prerequisite.kind === 'task' ? edge.prerequisite.id : opts.nodeId?.trim() || edge.prerequisite.ref;
    const readAt = orch.hasGraph() ? orch.graph().rev : undefined;
    const input = await io.input(orch);
    const invalid = io.validate(input);
    if (invalid) return { status: 400, body: { ...invalid.body, ok: false, id: p.id, nodeId: target } };
    const nodes = inputNodes(input);
    const existing = nodes.find((n) => n.id === target);
    if (issue === undefined && !existing) return refuse(`prerequisite ${target} is no longer in the graph`);
    if (issue !== undefined && existing && !namesIssue(existing, issue)) return refuse(`node ${target} is not the outside issue ${issue}`);
    const raced = staleReason(orch, p, edge);
    if (raced) return refuse(raced);
    return orch.stageDecision(edge.task, async () => {
      if ((orch.hasGraph() ? orch.graph().rev : undefined) !== readAt) return refuse('the graph changed while the approval was prepared; try again');
      let unblocked = false;
      const adopted = orch.adoptWithDecision(input, {
        before: () => {
          orch.store.appendEvent({ kind: 'operator.acceptProposal', taskId: p.taskId, payload: { id: p.id, nodeId: target, payload: null } }, orch.now());
          orch.store.updateProposal(p.id, { status: 'accepted', nodeId: target, decidedAt: orch.now() });
        },
        verify: (graph) => ([...(graph.nodes.get(edge.task)?.deps ?? [])].includes(target) && graph.nodes.has(target) ? undefined : `the adopted graph would not make ${edge.task} wait on ${target}`),
        after: (rev) => {
          orch.store.appendEvent({ kind: 'graph.imported', payload: { rev, proposal: p.id } }, orch.now());
          unblocked = orch.unblock(edge.task, { fenced: true }).ok;
          if (!unblocked) throw new Error(`task ${edge.task} could not be released`);
        },
      });
      if (!adopted.adopted) return refuse('the graph reload would be refused; nothing was written', { reasons: adopted.reasons });
      return { status: 200, body: { ok: true, id: p.id, nodeId: target, dependency: { task: edge.task, dependsOn: target }, unblocked, written: false, rev: adopted.rev, accepted: true, active: adopted.rev } } as ApiResponse;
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
