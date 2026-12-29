import { describe, expect, it } from 'vitest';
import { classifyClaudeFailure } from '../../src/runner/claude-code.js';
import { classifyOpenCodeFailure } from '../../src/runner/opencode.js';
import { limitFailureOf, limitResetAt, parseLimitReset } from '../../src/limits/index.js';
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

describe('only the terminal diagnostic is a provider limit', () => {
  it('Codex: a 429 the run recovered from, then a completed turn and an unrelated error, is no limit', () => {
    const log = [
      '{"type":"turn.started"}',
      '{"type":"error","message":"Rate limit exceeded: try again in 2 minutes"}',
      '{"type":"turn.started"}',
      '{"type":"turn.completed"}',
      '{"type":"error","message":"tool crashed: segmentation fault"}',
    ].join('\n');
    expect(classifyCodexFailure(log)).not.toMatchObject({ reason: 'providerLimit' });
  });
  it('Codex: a 429 followed by a completed turn and a plain exit is no limit', () => {
    const log = ['{"type":"turn.started"}', '{"type":"error","message":"Rate limit exceeded: try again in 2 minutes"}', '{"type":"turn.started"}', '{"type":"turn.completed"}'].join('\n');
    expect(classifyCodexFailure(log)).not.toMatchObject({ reason: 'providerLimit' });
  });
  it('Codex: a 429 that ends the run is a limit', () => {
    const log = ['{"type":"turn.started"}', '{"type":"error","message":"Rate limit exceeded: try again in 2 minutes"}'].join('\n');
    expect(classifyCodexFailure(log)).toMatchObject({ reason: 'providerLimit', resetAfterMs: 120_000 });
  });
  it('OpenCode: a 429 followed by a finished step and a different error is no limit', () => {
    const log = [
      '{"type":"error","error":{"name":"APIError","data":{"message":"Rate limit reached. Please try again in 20s"}}}',
      '{"type":"step_finish","part":{"reason":"stop"}}',
      '{"type":"error","error":{"name":"UnknownError","data":{"message":"disk full"}}}',
    ].join('\n');
    expect(classifyOpenCodeFailure(log)).toMatchObject({ reason: 'turnFailed', detail: 'disk full' });
  });
  it('Claude: a plain trailing line naming a 429 after a successful result is no limit, and neither is a bare plain diagnostic', () => {
    const ok = '{"type":"result","is_error":false,"result":"done"}';
    expect(classifyClaudeFailure([ok, 'curl: (22) HTTP 429 from the metrics host'].join('\n'))).toBeUndefined();
    expect(classifyClaudeFailure('Claude AI usage limit reached|1767225600')).toBeUndefined();
  });
  it('Claude: a limit line earlier in the output, ended by a different error result, is no limit', () => {
    const log = ['rate limit exceeded, retrying', '{"type":"result","is_error":true,"result":"Error: tool crashed"}'].join('\n');
    expect(classifyClaudeFailure(log)).not.toMatchObject({ reason: 'providerLimit' });
  });
  it('agy: a quota error that a later step recovered from, then an unrelated error, is no limit', () => {
    const log = [
      '{"event":"error","message":"RESOURCE_EXHAUSTED: quota exceeded, retry after 30 seconds"}',
      '{"event":"step_update"}',
      '{"event":"error","message":"workspace unreadable"}',
    ].join('\n');
    expect(classifyAgyFailure(log)).not.toMatchObject({ reason: 'providerLimit' });
  });
});

describe('a limit the run continued past is not terminal', () => {
  it('OpenCode: a 429 followed by a new step and an exit with no error', () => {
    const log = ['{"type":"error","error":{"name":"APIError","data":{"message":"Rate limit reached. Please try again in 20s"}}}', '{"type":"step_start","part":{}}'].join('\n');
    expect(classifyOpenCodeFailure(log)).not.toMatchObject({ reason: 'providerLimit' });
  });
  it('agy: a quota error followed by a successful result', () => {
    const log = ['{"event":"error","message":"RESOURCE_EXHAUSTED: quota exceeded, retry after 30 seconds"}', '{"event":"result","result":{"status":"OK","num_turns":2}}'].join('\n');
    expect(classifyAgyFailure(log)).not.toMatchObject({ reason: 'providerLimit' });
  });
  it('agy: a plain trailing line naming a 429 after a successful result', () => {
    const log = ['{"event":"result","result":{"status":"OK","num_turns":2}}', 'proxy: upstream returned HTTP 429 for a metrics call'].join('\n');
    expect(classifyAgyFailure(log)).not.toMatchObject({ reason: 'providerLimit' });
  });
  it('agy: a plain line alone is no terminal provider diagnostic', () => {
    expect(classifyAgyFailure('HTTP 429 Too Many Requests')).not.toMatchObject({ reason: 'providerLimit' });
  });
  it('Codex: a pre-turn plain 429 followed by a different fatal line', () => {
    const log = ['Rate limit exceeded, retrying in 2s', 'fatal: could not read the config'].join('\n');
    expect(classifyCodexFailure(log)).not.toMatchObject({ reason: 'providerLimit' });
  });
});

describe('a worker-reported limit is validated before it is stored', () => {
  it('rejects an empty or mistyped release object', () => {
    for (const raw of [{}, [], 'rate limit', 7, null, { detail: '   ' }, { resetAt: 'soon' }, { resetAfterMs: -5 }, { resetAt: Number.NaN }]) {
      expect(limitFailureOf(raw)).toBeUndefined();
    }
  });
  it('accepts a detail alone or a finite reset alone', () => {
    expect(limitFailureOf({ detail: 'quota exceeded' })).toMatchObject({ reason: 'providerLimit', detail: 'quota exceeded' });
    expect(limitFailureOf({ resetAfterMs: 5000 })).toMatchObject({ reason: 'providerLimit', resetAfterMs: 5000 });
  });
  it('keeps a far provider reset, and falls back to a representable default for a past, overflowing or non-finite one', () => {
    const now = 1_800_000_000_000;
    const day = 86_400_000;
    expect(limitResetAt({ resetAt: now + 60_000 }, now, 900_000)).toBe(now + 60_000);
    expect(limitResetAt({ resetAfterMs: 90 * day }, now, 900_000)).toBe(now + 90 * day);
    expect(limitResetAt({ resetAt: now - 1 }, now, 900_000)).toBe(now + 900_000);
    expect(limitResetAt({ resetAt: 8.64e15 + 1 }, now, 900_000)).toBe(now + 900_000);
    expect(limitResetAt({ resetAfterMs: Number.MAX_VALUE }, now, 900_000)).toBe(now + 900_000);
    expect(new Date(limitResetAt({}, now, 9e15)).toISOString()).toBe(new Date(8.64e15).toISOString());
  });
});

describe('verified terminal records only', () => {
  it('Claude: a trailing JSON object that is not a result is no limit', () => {
    expect(classifyClaudeFailure('{"type":"result","is_error":false,"result":"done"}\n{"error":"HTTP 429 from the metrics host"}')).toBeUndefined();
  });
  it('a release that names no reset still gets the reset its detail states', () => {
    expect(limitFailureOf({ detail: 'Rate limit reached. Please try again in 20s' })).toMatchObject({ resetAfterMs: 20_000 });
    expect(limitFailureOf({ detail: 'Rate limit reached. Please try again in 20s', resetAfterMs: 5000 })).toMatchObject({ resetAfterMs: 5000 });
  });
});

describe('typed and long diagnostics', () => {
  it('OpenCode: a terminal APIError with status 429 and a generic message is a limit, a recovered one is not', () => {
    const typed = '{"type":"error","error":{"name":"APIError","data":{"statusCode":429,"message":"Request failed"}}}';
    expect(classifyOpenCodeFailure(typed)).toMatchObject({ reason: 'providerLimit' });
    expect(classifyOpenCodeFailure([typed, '{"type":"step_start","part":{}}'].join('\n'))).not.toMatchObject({ reason: 'providerLimit' });
    expect(classifyOpenCodeFailure('{"type":"error","error":{"name":"APIError","data":{"statusCode":500,"message":"Request failed"}}}')).not.toMatchObject({ reason: 'providerLimit' });
  });
  it('OpenCode: a terminal error that is not an APIError never counts on its status field alone', () => {
    expect(classifyOpenCodeFailure('{"type":"error","error":{"name":"UnknownError","data":{"statusCode":429,"message":"Request failed"}}}')).not.toMatchObject({ reason: 'providerLimit' });
  });
  it('OpenCode: a terminal error from the tool layer that names a rate limit is no provider limit', () => {
    expect(classifyOpenCodeFailure('{"type":"error","error":{"name":"UnknownError","data":{"message":"tool output said rate limit","ref":"r1"}}}\nERROR r1 tool output said rate limit')).not.toMatchObject({ reason: 'providerLimit' });
  });
  it('OpenCode: a startup line that merely says quota exceeded, with no provider error, is no limit', () => {
    expect(classifyOpenCodeFailure('ERROR plugin startup: metrics API quota exceeded')).not.toMatchObject({ reason: 'providerLimit' });
  });
  it('agy: a reset past the displayed clip is still the hold', () => {
    const log = JSON.stringify({ event: 'error', message: `RESOURCE_EXHAUSTED: quota exceeded ${'x'.repeat(400)} retry after 30 seconds` });
    expect(classifyAgyFailure(log)).toMatchObject({ reason: 'providerLimit', resetAfterMs: 30_000 });
  });
  it('Codex: a reset on a line after the matching one is still the hold', () => {
    const log = JSON.stringify({ type: 'error', message: 'rate limit exceeded\nPlease try again in 2 minutes' });
    expect(classifyCodexFailure(log)).toMatchObject({ reason: 'providerLimit', resetAfterMs: 120_000 });
  });
  it('a release whose detail names its reset after the displayed text would be clipped keeps that reset', () => {
    const detail = `Rate limit reached ${'x'.repeat(400)} Please try again in 20s`;
    expect(limitFailureOf({ detail })).toMatchObject({ resetAfterMs: 20_000 });
  });
});
