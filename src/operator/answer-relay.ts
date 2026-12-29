/** POST /v1/tasks/:id/answer: an answer with an `author` was relayed from a tracker comment. See specs/tracker-sync "Answers relayed from comments name an allowed author". */
import type { ApiResponse, Orchestrator } from '../loop/orchestrator.js';
import { answerAuthorsOf, mayAnswerByComment } from '../tracker/index.js';

const present = (v: unknown): boolean => v !== undefined && v !== null;
const named = (v: unknown): v is string => typeof v === 'string' && v.trim() !== '';

/** A relay names its comment's author and id together; an answer typed in the session names neither. */
export function relayedAnswer(orch: Orchestrator, taskId: string, body: Record<string, unknown>): ApiResponse {
  const author = body['author'];
  if (present(author) || present(body['commentId'])) {
    if (!named(author) || !named(body['commentId'])) {
      return { status: 400, body: { ok: false, reason: 'a relayed answer needs both author and commentId, each a non-empty string; leave both out for an answer typed in the session' } };
    }
    if (!mayAnswerByComment(orch.config, orch.store, author)) {
      return { status: 403, body: { ok: false, reason: `comment author ${author} is not in tracker.answerAuthors`, answerAuthors: answerAuthorsOf(orch.config, orch.store) } };
    }
  }
  const r = orch.answer(taskId, String(body['text'] ?? ''));
  return r.ok ? { status: 200, body: { ok: true } } : { status: 409, body: { ok: false, reason: r.reason } };
}
