/** POST /v1/tasks/:id/answer: an answer with an `author` was relayed from a tracker comment. See specs/tracker-sync "Answers relayed from comments name an allowed author". */
import type { ApiResponse, Orchestrator } from '../loop/orchestrator.js';
import { answerAuthorsOf, mayAnswerByComment } from '../tracker/index.js';

export function relayedAnswer(orch: Orchestrator, taskId: string, body: Record<string, unknown>): ApiResponse {
  const author = typeof body['author'] === 'string' ? body['author'] : '';
  if (author !== '' && !mayAnswerByComment(orch.config, orch.store, author)) {
    return { status: 403, body: { ok: false, reason: `comment author ${author} is not in tracker.answerAuthors`, answerAuthors: answerAuthorsOf(orch.config, orch.store) } };
  }
  const r = orch.answer(taskId, String(body['text'] ?? ''));
  return r.ok ? { status: 200, body: { ok: true } } : { status: 409, body: { ok: false, reason: r.reason } };
}
