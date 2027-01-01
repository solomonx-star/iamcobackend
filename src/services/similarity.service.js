// The slot an outside similarity service plugs into. The College has none yet. To add one, register it here:
//   registerSimilarityProvider({
//     name: 'name',
//     isReady: () => Boolean(process.env.SIMILARITY_KEY),
//     submit: async ({ reference, text, file }) => 'provider reference'    must be safe to repeat for one reference
//     fetch: async (providerReference) => null while it is working, or { percentage, reportUrl } })
// `file` is { name, mimeType, content }. The student's name and number are never sent.
import db from '../config/db.js';
import { audit } from './audit.service.js';
import { enterAsReader, enterAsTeacher } from './subjectAccess.service.js';
import HttpError from '../utils/httpError.js';
import logger from '../utils/logger.js';

const MAX_ATTEMPTS = 5;
let provider = null;
export const registerSimilarityProvider = (p) => { provider = p; };
export const similarityStatus = () => ({ service: 'similarity', connected: Boolean(provider), ready: Boolean(provider?.isReady()), provider: provider?.name ?? null });

const loadWork = async (conn, id) => {
  const x = await conn('submissions as x').join('assignments as a', 'a.id', 'x.assignment_id').where('x.id', id).first('x.id', 'x.version', 'x.content', 'x.file_id', 'x.file_url', 'a.subject_id');
  if (!x) throw new HttpError(404, 'Submission not found');
  return x;
};

export const requestCheck = (actor, submissionId) => db.transaction(async (trx) => {
  const x = await loadWork(trx, submissionId);
  await enterAsTeacher(trx, actor, x.subject_id);
  if (!similarityStatus().ready) throw new HttpError(409, 'No similarity service is connected');
  if (!x.content && !x.file_id) throw new HttpError(409, 'This work is only a link, so it cannot be checked');
  const [row] = await trx('similarity_checks').insert({ submission_id: x.id, version: x.version, provider: provider.name, requested_by: actor.id })
    .onConflict(trx.raw("(submission_id, version) WHERE status <> 'failed'")).ignore().returning('*');
  if (!row) throw new HttpError(409, 'This version has already been sent');
  await audit(trx, actor, 'similarity.requested', 'submission', x.id, { after: { version: x.version, provider: provider.name } });
  return row;
});
export const listChecks = async (actor, submissionId) => {
  const x = await loadWork(db, submissionId);
  await enterAsReader(db, actor, x.subject_id);
  return db('similarity_checks').where({ submission_id: submissionId }).orderBy('requested_at', 'desc').select('id', 'version', 'provider', 'status', 'percentage', 'report_url', 'requested_at', 'finished_at');
};

const step = () => db.transaction(async (trx) => {
  const c = await trx('similarity_checks').whereIn('status', ['waiting', 'running']).where({ provider: provider.name }).where('next_attempt_at', '<=', trx.fn.now()).orderBy('next_attempt_at').forUpdate().skipLocked().first();
  if (!c) return false;
  const save = (patch) => trx('similarity_checks').where({ id: c.id }).update(patch);
  const later = (minutes) => new Date(Date.now() + minutes * 60_000);
  try {
    if (c.status === 'waiting') {
      const v = await trx('submission_versions').where({ submission_id: c.submission_id, version: c.version }).first() ?? await loadWork(trx, c.submission_id);
      const f = v.file_id && await trx('files').where({ id: v.file_id }).first('file_name', 'mime_type', 'content');
      const reference = await provider.submit({ reference: c.id, text: v.content ?? null, file: f ? { name: `work-${c.id}`, mimeType: f.mime_type, content: f.content } : null });
      await save({ status: 'running', provider_reference: reference, attempts: 0, next_attempt_at: later(1) });
    } else {
      const r = await provider.fetch(c.provider_reference);
      if (r) await save({ status: 'done', percentage: r.percentage, report_url: r.reportUrl ?? null, finished_at: trx.fn.now(), last_error: null });
      else await save({ next_attempt_at: later(5) });
    }
  } catch (err) {
    logger.error(`Similarity check ${c.id} failed: ${err.message}`);
    const attempts = c.attempts + 1;
    await save({ attempts, last_error: err.message.slice(0, 500), next_attempt_at: later(2 ** attempts), ...(attempts >= MAX_ATTEMPTS ? { status: 'failed', finished_at: trx.fn.now() } : {}) });
  }
  return true;
});
export const runSimilarityChecks = async (limit = 100) => {
  let n = 0;
  while (similarityStatus().ready && n < limit && await step()) n += 1;
  return n;
};
