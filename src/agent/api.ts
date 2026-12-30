/**
 * Agent API schemas. The contract is the operations and their semantics; the
 * transport is loopback HTTP (server.ts) with an MCP façade (mcp-shim.ts).
 */
import { z } from 'zod';

export { failBodySchema, questionSchema, submitBodySchema } from '../loop/orchestrator.js';
export { prerequisiteBodySchema, prerequisiteShape } from './contract.js';

export const AGENT_OPS = ['heartbeat', 'report', 'block', 'prerequisite', 'inbox', 'log'] as const;

export const fallbackFileSchema = z.object({
  launchId: z.string(),
  seq: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  kind: z.enum(['submit', 'fail', 'block']),
  body: z.record(z.unknown()),
});

export type FallbackFile = z.infer<typeof fallbackFileSchema>;
