// One action on many applications. Each one goes through the same checks as on its own and is saved by itself,
// so a refusal on one does not undo the others. The answer says what happened to each.
import HttpError from '../utils/httpError.js';
import logger from '../utils/logger.js';
import * as s from './application.service.js';

export const BULK_ACTIONS = {
  assign: (u, id, b) => s.assignApplication(u, id, b.userId),
  start_review: (u, id, b) => s.startReview(u, id, b.note),
  request_documents: (u, id, b) => s.requestDocuments(u, id, b.message),
  decision: (u, id, b) => s.decide(u, id, b),
};

export const runBulk = async (actor, { action, applicationIds, ...b }) => {
  const results = [];
  for (const id of new Set(applicationIds)) {
    try {
      await BULK_ACTIONS[action](actor, id, b);
      results.push({ applicationId: id, done: true });
    } catch (err) {
      if (!(err instanceof HttpError)) logger.error(err.stack || err);
      results.push({ applicationId: id, done: false, status: err.status ?? 500, message: err instanceof HttpError ? err.message : 'Could not be processed', ...(err.details ? { errors: err.details } : {}) });
    }
  }
  const done = results.filter((r) => r.done).length;
  return { action, requested: results.length, done, refused: results.length - done, results };
};
