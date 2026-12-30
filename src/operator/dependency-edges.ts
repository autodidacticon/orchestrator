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

const withDep = (node: FileNode, dep: string): void => {
  const deps = Array.isArray(node.deps) ? (node.deps as string[]) : [];
  if (!deps.includes(dep)) node.deps = [...deps, dep];
};

/** An outside issue is an external node that names it: its id is the reference itself or `issue` records the reference. */
const namesIssue = (node: FileNode, ref: string): boolean => node.kind === 'external' && (node.id === ref || node.issue === ref);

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
 * Accept a worker's dependency: the task's deps gain the prerequisite (an outside issue becomes an open external node),
 * the graph reloads, and the task blocked on this very proposal returns to unstarted with its kept work. One graph write
 * runs at a time; the document is checked for reload compatibility before it is written, and a reload refused anyway
 * writes the previous document back, so a refusal leaves the graph and the proposal as they were. A crash after the
 * write leaves the task blocked with the edge in place, and accepting again finishes the job.
 */
export async function acceptDependency(orch: Orchestrator, p: Proposal, edge: DependencyEdge, opts: { nodeId?: string }, io: GraphIo): Promise<ApiResponse> {
  return exclusiveGraphWrite(orch, async () => {
    const refuse = (reason: string, extra: Record<string, unknown> = {}): ApiResponse => ({ status: 409, body: { ok: false, reason, ...extra } });
    const stale = staleReason(orch, p, edge);
    if (stale) return refuse(stale);
    const issue = edge.prerequisite.kind === 'issue' ? edge.prerequisite.ref : undefined;
    const target = edge.prerequisite.kind === 'task' ? edge.prerequisite.id : opts.nodeId?.trim() || edge.prerequisite.ref;
    const doc = await io.read(orch);
    const original = structuredClone(doc.nodes);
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
    const verdict = classifyReload(orch.graph(), parseGraph(content), orch.overlay());
    if (!verdict.compatible) return refuse('the graph reload would be refused; nothing was written', { reasons: verdict.reasons });
    const raced = staleReason(orch, p, edge);
    if (raced) return refuse(raced);
    const written = await io.write(orch, content);
    if (written.body['accepted'] !== true) {
      await io.write(orch, toYaml({ nodes: original }));
      return refuse('the graph reload was refused; the graph was restored', { ...written.body });
    }
    let unblocked = false;
    orch.store.transaction(() => {
      orch.store.updateProposal(p.id, { status: 'accepted', nodeId: target, decidedAt: orch.now() });
      if (blockedOnProposal(orch, p, edge)) unblocked = orch.unblock(edge.task).ok;
    });
    return { status: 200, body: { ok: true, id: p.id, nodeId: target, dependency: { task: edge.task, dependsOn: target }, unblocked, written: true, ...written.body } };
  });
}

/**
 * A tracker import replaces the graph from the tracker's own links, which know nothing of a dependency a worker found
 * and an operator accepted. The accepted ones are added back to the incoming document, so the task keeps waiting on what
 * was approved; an outside issue the document lacks comes back as an open external node.
 */
export function carryAcceptedEdges(orch: Orchestrator, content: string): string {
  const accepted = orch.store.listProposals({ status: 'accepted' }).filter((p) => p.kind === 'dependency' && p.edge && p.nodeId);
  if (!accepted.length) return content;
  let doc: { nodes?: unknown };
  try {
    doc = parseYaml(content) as { nodes?: unknown };
  } catch {
    return content;
  }
  if (!doc || !Array.isArray(doc.nodes)) return content;
  const nodes = doc.nodes as FileNode[];
  let changed = false;
  for (const p of accepted) {
    const edge = p.edge!;
    const target = p.nodeId!;
    const task = nodes.find((n) => n.id === edge.task);
    if (!task) continue;
    const existing = nodes.find((n) => n.id === target);
    const ref = edge.prerequisite.kind === 'issue' ? edge.prerequisite.ref : undefined;
    if (!existing && ref === undefined) continue;
    if (existing && ref !== undefined && !namesIssue(existing, ref)) continue;
    if (!existing && ref !== undefined) nodes.unshift(newExternal(target, ref, p));
    withDep(task, target);
    changed = true;
  }
  return changed ? toYaml({ nodes }) : content;
}
