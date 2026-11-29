/**
 * The capture cases of task 4.4, shared by the opt-in live capture (live-capture.test.ts) and the deterministic checks
 * over its recordings (adapter.test.ts). Each case is a bound OpenCode route built through `openCodeRoute` from a
 * worker-held endpoint policy, plus the scripted endpoint answers. The live run puts the capture server on an ephemeral
 * port; recordings rewrite it to CAPTURE_PORT, so the deterministic checks rebuild the same routes with that port.
 */
import { endpointPolicyDigestOf } from '../../../src/runner/endpoint-policy.js';
import { endpointPolicySchema, type EndpointPolicy } from '../../../src/runner/equivalence.js';
import { openCodeRoute, type OpenCodeRoute, type OpenCodeRouteInput } from '../../../src/runner/opencode-policy.js';

export const CAPTURE_PORT = 4999;

export interface CaptureCase {
  name: string;
  what: string;
  input: (port: number) => OpenCodeRouteInput;
  /** The scripted endpoint turns (capture-server.mjs). */
  script: Array<Record<string, unknown>>;
  /** Where the route's base URL points: the capture server, or a closed port (nothing may be reached). */
  target: 'capture' | 'dead';
}

export const policy = (p: Record<string, unknown>): EndpointPolicy => endpointPolicySchema.parse(p);

export const teamOpenRouter = policy({ id: 'team-openrouter', route: 'gateway', servingProvider: 'openrouter', endpoints: ['deepinfra', 'novita'], requiredControls: ['tools'], constraints: ['team-review:recorded'] });
export const localVllm = (port: number): EndpointPolicy =>
  policy({ id: 'lab-vllm', route: 'local', servingProvider: 'vllm', baseUrl: `http://127.0.0.1:${port}/v1`, localOnly: true, requiredControls: ['tools'] });

const continuation = [
  { reasoning: 'CONTINUATION-MARKER thinking', reasoningDetails: [{ type: 'reasoning.text', text: 'CONTINUATION-MARKER thinking', signature: 'sig-continuation-1', format: 'unknown', index: 0 }], toolCall: { name: 'glob', arguments: { pattern: '*.md' } } },
  { text: 'OK' },
];

export const CASES: CaptureCase[] = [
  {
    name: 'gateway-controlled-high',
    what: 'DeepSeek V4.1 Flash (class A) through OpenRouter at high: routing on every request, the variant options on task turns, tools, and reasoning continuation across a tool call',
    input: (port) => ({
      model: 'openrouter/deepseek/deepseek-v4.1-flash-1017',
      effort: 'high',
      effortAction: 'preserve',
      endpointPolicy: teamOpenRouter,
      endpointPolicyDigest: endpointPolicyDigestOf(teamOpenRouter),
      capabilities: { tools: true, context: 128000, output: 8000 },
      requirements: { tools: true, minContext: 64000 },
      gatewayBaseUrl: `http://127.0.0.1:${port}/api/v1`,
    }),
    script: continuation,
    target: 'capture',
  },
  {
    name: 'gateway-omit',
    what: 'Qwen3 Coder Next (class E) through OpenRouter under an omission binding: routing on every request and no reasoning or effort field anywhere',
    input: (port) => ({
      model: 'openrouter/qwen/qwen3-coder-next',
      effort: null,
      effortAction: 'omit',
      endpointPolicy: teamOpenRouter,
      endpointPolicyDigest: endpointPolicyDigestOf(teamOpenRouter),
      capabilities: { tools: true, context: 262144, output: 8000 },
      requirements: { tools: true },
      gatewayBaseUrl: `http://127.0.0.1:${port}/api/v1`,
    }),
    script: [{ text: 'OK' }],
    target: 'capture',
  },
  {
    name: 'local-controlled-medium',
    what: 'A self-hosted GPT-OSS 20B on a pinned local base URL at medium with explicitly declared request options: no gateway routing object, the declared option on task turns',
    input: (port) => ({
      model: 'vllm/openai/gpt-oss-20b',
      effort: 'medium',
      effortAction: 'preserve',
      endpointPolicy: localVllm(port),
      endpointPolicyDigest: endpointPolicyDigestOf(localVllm(port)),
      deployment: { checkpointRevision: 'openai/gpt-oss-20b@6cee5e8', quantization: 'mxfp4', runtime: 'vllm-0.11' },
      capabilities: { tools: true, context: 131072, output: 8000 },
      variantOptions: { medium: { reasoningEffort: 'medium' } },
      npm: '@ai-sdk/openai-compatible',
    }),
    script: [{ text: 'OK' }],
    target: 'capture',
  },
  {
    name: 'local-unreachable',
    what: 'A local-only route whose pinned server is down: the run fails and no other endpoint receives the task',
    input: (port) => ({
      model: 'vllm/openai/gpt-oss-20b',
      effort: 'medium',
      effortAction: 'preserve',
      endpointPolicy: localVllm(port),
      endpointPolicyDigest: endpointPolicyDigestOf(localVllm(port)),
      deployment: { checkpointRevision: 'openai/gpt-oss-20b@6cee5e8', quantization: 'mxfp4', runtime: 'vllm-0.11' },
      capabilities: { tools: true, context: 131072, output: 8000 },
      variantOptions: { medium: { reasoningEffort: 'medium' } },
      npm: '@ai-sdk/openai-compatible',
    }),
    script: [{ text: 'OK' }],
    target: 'dead',
  },
];

export function routeOf(c: CaptureCase, port = CAPTURE_PORT): OpenCodeRoute {
  const r = openCodeRoute(c.input(port));
  if (!r.ok) throw new Error(`${c.name}: ${r.detail}`);
  return r.route;
}

/** A recorded capture (captures/<case>.json). */
export interface Recording {
  case: string;
  what: string;
  opencode: string;
  capturedAt: string;
  /** The composed `opencode run` command, paths replaced. */
  command: string;
  exitCode: number | null;
  /** The provider block and small model OpenCode was given (OPENCODE_CONFIG_CONTENT). */
  provider: Record<string, unknown>;
  small_model: string;
  agent: Record<string, unknown>;
  /** Request bodies, with system prompts, tool schemas and paths reduced (see `sanitizeBody`). */
  requests: Array<Record<string, unknown>>;
  /** Requests that reached the capture server in the dead-route case (must be zero). */
  strayRequests?: number;
  /** `opencode debug config --pure` in the launch's environment and worktree, reduced by `sanitizeResolved`. */
  resolvedConfig: Record<string, unknown>;
}

/** A resolved configuration with the machine-specific parts (user name, shim command, scratch paths) reduced. */
export function sanitizeResolved(o: Record<string, unknown>, dir: string): Record<string, unknown> {
  const out = JSON.parse(JSON.stringify(o).replaceAll(dir, '<worktree>')) as Record<string, unknown>;
  delete out['username'];
  const mcp = out['mcp'] as Record<string, Record<string, unknown>> | undefined;
  if (mcp) for (const v of Object.values(mcp)) if (v && typeof v === 'object' && 'command' in v) v['command'] = ['<shim>'];
  return out;
}

/** Rewrite the ephemeral port to CAPTURE_PORT everywhere in a JSON value. */
export function fixPort<T>(v: T, port: number): T {
  return JSON.parse(JSON.stringify(v).replaceAll(`127.0.0.1:${port}`, `127.0.0.1:${CAPTURE_PORT}`)) as T;
}

/**
 * A request body reduced for the repository: system prompt text and tool output (they hold paths and OpenCode's
 * prompt) become placeholders, tools become their names; every other field, including reasoning, reasoning_details,
 * tool_calls, provider routing and variant options, is kept verbatim.
 */
export function sanitizeBody(b: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...b };
  if (Array.isArray(b['tools'])) out['tools'] = (b['tools'] as Array<{ function?: { name?: string } }>).map((t) => t.function?.name ?? '?');
  if (Array.isArray(b['messages'])) {
    out['messages'] = (b['messages'] as Array<Record<string, unknown>>).map((m) => {
      if (m['role'] === 'system') return { role: 'system', content: JSON.stringify(m['content']).includes('title generator') ? '<title generator prompt>' : '<system prompt>' };
      if (m['role'] === 'tool') return { ...m, content: '<tool output>' };
      return m;
    });
  }
  return out;
}
