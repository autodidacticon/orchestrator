import { describe, expect, it } from 'vitest';
import { classifyClaudeFailure } from '../../src/runner/claude-code.js';
import { classifyOpenCodeFailure } from '../../src/runner/opencode.js';
import { parseLimitReset } from '../../src/limits/index.js';
import { classifyAgyFailure } from '../../src/runner/agy.js';
import { classifyCodexFailure } from '../../src/runner/codex.js';

// See specs/task-lifecycle "Uncharged providerLimit deaths".

describe('parseLimitReset', () => {
  it('reads the epoch Claude prints after the usage-limit message', () => {
    expect(parseLimitReset('Claude AI usage limit reached|1767225600')).toEqual({ resetAt: 1_767_225_600_000 });
  });
  it('reads an ISO reset time', () => {
    expect(parseLimitReset('rate limit exceeded, resets at 2026-12-28T20:00:00Z')).toEqual({ resetAt: Date.UTC(2026, 11, 28, 20) });
  });
  it('reads a retry-after header in seconds and a spoken duration', () => {
    expect(parseLimitReset('429 Too Many Requests retry-after: 30')).toEqual({ resetAfterMs: 30_000 });
    expect(parseLimitReset('Rate limit reached. Please try again in 1h 30m 5s')).toEqual({ resetAfterMs: 5_405_000 });
    expect(parseLimitReset('Rate limit reached. Please try again in 2.5 seconds')).toEqual({ resetAfterMs: 2500 });
  });
  it('names no reset when the line has none', () => {
    expect(parseLimitReset('Error: rate limit exceeded')).toEqual({});
  });
});

describe('runner classifiers name a provider limit from their error channels only', () => {
  it('OpenCode: an error event naming a rate limit, with its reset', () => {
    const log = [
      '{"type":"step_start","part":{}}',
      '{"type":"error","error":{"name":"APIError","data":{"message":"Rate limit reached for gpt-6.2-sol. Please try again in 20s"}}}',
    ].join('\n');
    expect(classifyOpenCodeFailure(log)).toMatchObject({ reason: 'providerLimit', resetAfterMs: 20_000 });
  });
  it('Claude: the usage-limit result line with its epoch reset', () => {
    const log = '{"type":"result","is_error":true,"result":"Claude AI usage limit reached|1767225600"}';
    expect(classifyClaudeFailure(log)).toEqual({ reason: 'providerLimit', detail: 'Claude AI usage limit reached|1767225600', resetAt: 1_767_225_600_000 });
  });
  it('Claude: a successful result that mentions a rate limit is not a failure', () => {
    const log = '{"type":"result","is_error":false,"result":"I added a rate limiter; HTTP 429 now retries"}';
    expect(classifyClaudeFailure(log)).toBeUndefined();
  });
  it('Codex: an error event, and not an agent message that quotes a 429', () => {
    const limit = '{"type":"error","message":"Rate limit exceeded: try again in 2 minutes"}';
    expect(classifyCodexFailure(limit)).toMatchObject({ reason: 'providerLimit', resetAfterMs: 120_000 });
    const quoted = [
      '{"type":"turn.started"}',
      '{"type":"item.completed","item":{"type":"agent_message","text":"the client gets HTTP 429 and backs off"}}',
      '{"type":"turn.completed"}',
    ].join('\n');
    expect(classifyCodexFailure(quoted)).toBeUndefined();
  });
  it('OpenCode: a tool output that quotes a 429 inside a completed turn is not a failure', () => {
    const log = [
      '{"type":"tool_use","part":{"tool":"bash","state":{"status":"completed","output":"HTTP 429 Too Many Requests"}}}',
      '{"type":"step_finish","part":{"reason":"stop"}}',
    ].join('\n');
    expect(classifyOpenCodeFailure(log)).toBeUndefined();
  });
  it('agy: an error event naming a quota', () => {
    const log = '{"event":"error","message":"RESOURCE_EXHAUSTED: quota exceeded, retry after 30 seconds"}';
    expect(classifyAgyFailure(log)).toMatchObject({ reason: 'providerLimit', resetAfterMs: 30_000 });
  });
  it('a more specific diagnosis stands over a limit line', () => {
    expect(classifyClaudeFailure('Error: 401 unauthorized\nrate limit error while retrying')).toMatchObject({ reason: 'authFailed' });
  });
});
