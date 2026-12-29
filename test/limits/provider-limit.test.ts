import { describe, expect, it } from 'vitest';
import { classifyClaudeFailure } from '../../src/runner/claude-code.js';
import { classifyOpenCodeFailure } from '../../src/runner/opencode.js';
import { detectProviderLimit, parseLimitReset, withProviderLimit } from '../../src/limits/provider-limit.js';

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

describe('detectProviderLimit', () => {
  it('names the last limit error line of an OpenCode log that ended on a turn failure', () => {
    const log = [
      '{"type":"step_start","part":{}}',
      '{"type":"error","error":{"name":"APIError","data":{"message":"Rate limit reached for gpt-6.2-sol. Please try again in 20s"}}}',
    ].join('\n');
    expect(classifyOpenCodeFailure(log)).toMatchObject({ reason: 'turnFailed' });
    expect(withProviderLimit(log, classifyOpenCodeFailure(log))).toMatchObject({ reason: 'providerLimit', resetAfterMs: 20_000 });
  });
  it('ignores a limit phrase that is not worded as an error', () => {
    expect(detectProviderLimit('I will add a rate limiter to the client')).toBeUndefined();
  });
  it('keeps a more specific diagnosis such as a rejected login', () => {
    const log = 'Error: 401 unauthorized\nrate limit error while retrying';
    expect(withProviderLimit(log, classifyClaudeFailure(log))).toMatchObject({ reason: 'authFailed' });
  });
  it('names a limit where the classifier found nothing', () => {
    const log = 'API Error: 429 {"type":"rate_limit_error","message":"Rate limit exceeded"}';
    expect(classifyClaudeFailure(log)).toBeUndefined();
    expect(withProviderLimit(log, classifyClaudeFailure(log))).toMatchObject({ reason: 'providerLimit' });
  });
});
