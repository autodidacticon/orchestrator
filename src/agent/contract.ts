import { z } from 'zod';

/** One request shape for the shim, the operator MCP server and the daemon, so a blank message or reference is refused before a remote shim pushes. */
export const prerequisiteRefSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('task'), id: z.string().trim().min(1) }),
  z.object({ kind: z.literal('issue'), ref: z.string().trim().min(1) }),
]);

export const prerequisiteShape = {
  seq: z.number().int().nonnegative(),
  prerequisite: prerequisiteRefSchema.describe('A task id from the graph, or a reference to an outside issue.'),
  message: z.string().trim().min(1).describe('Why the task cannot proceed without it.'),
  summary: z.string().optional(),
};

export const prerequisiteBodySchema = z.object(prerequisiteShape);

/** Written under the clone's git directory by a remote shim once a prerequisite was sent, and kept unless the daemon definitely refuses it, holding the launch id and the kept commit. The worker loop pushes nothing to that branch after it: the checkpoint is final. */
export const PREREQUISITE_ACCEPTED_FILE = 'orchestrator-prerequisite-accepted';
