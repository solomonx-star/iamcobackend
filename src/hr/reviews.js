// Performance reviews: self-assessment, reviewer's ratings, sharing, acknowledgement.
import db from '../config/db.js';
import { find, fullNameSql, lock } from '../finance/common.js';
import { can, scopeQuery } from '../services/access.service.js';
import { audit } from '../services/audit.service.js';
import { notify } from '../services/notification.service.js';
import { getSetting } from '../services/settings.service.js';
import HttpError from '../utils/httpError.js';
import { pick } from '../utils/rows.js';
import { STAFF_SCOPE, enterToChange, loadStaff, scopeOfStaff, staffQuery } from './staff.js';

export const createReview = (actor, userId, b) => db.transaction(async (trx) => {
  await enterToChange(trx, actor, userId);
  if (b.reviewerId === userId) throw new HttpError(400, 'Someone else must review this person');
  const reviewer = await loadStaff(trx, b.reviewerId);
  if (reviewer.account_status !== 'active') throw new HttpError(409, 'The reviewer has no active account');
  if (b.periodTo <= b.periodFrom) throw new HttpError(400, 'The end must be after the start');
  const [r] = await trx('performance_reviews').insert({
    ...pick(b, ['reviewerId', 'title', 'periodFrom', 'periodTo']), user_id: userId, criteria: JSON.stringify(await getSetting('hr.review_criteria', trx)), created_by: actor.id,
  }).returning('*');
  await audit(trx, actor, 'review.created', 'performance_review', r.id);
  await notify(trx, userId, 'review_opened', r.title, `Your review for ${r.period_from} to ${r.period_to} is open. Sign in to write your own assessment first.`);
  return r;
});

const DRAFT = ['ratings', 'strengths', 'improvements', 'goals'];
const seenByStaff = (r) => (['shared', 'acknowledged'].includes(r.status) ? r : Object.fromEntries(Object.entries(r).filter(([k]) => !DRAFT.includes(k))));
const open = async (conn, actor, id) => {
  const r = await find(conn, 'performance_reviews', id, 'Review');
  const s = await loadStaff(conn, r.user_id);
  if (r.user_id === actor.id) return { r, s, as: 'staff' };
  if (r.reviewer_id === actor.id) return { r, s, as: 'reviewer' };
  if (can(actor, 'hr.read', scopeOfStaff(s))) return { r, s, as: 'hr' };
  throw new HttpError(404, 'Review not found');
};
const mustBe = (x, as, status) => {
  if (x.as !== as) throw new HttpError(403, as === 'staff' ? 'Only the person reviewed can do this' : 'Only the reviewer can do this');
  if (x.r.status !== status) throw new HttpError(409, `This review is ${x.r.status.replace('_', ' ')}`);
};

export const getReview = async (actor, id) => {
  const { r, s, as } = await open(db, actor, id);
  const name = (await loadStaff(db, r.reviewer_id)).full_name;
  return { ...(as === 'staff' ? seenByStaff(r) : r), staff_name: s.full_name, reviewer_name: name, evidence: s.portal_role === 'lecturer' ? await teachingEvidence(r) : null };
};
export const listReviews = async (actor, f) => scopeQuery(staffQuery().join('performance_reviews as r', 'r.user_id', 'u.id'), actor, 'hr.read', STAFF_SCOPE).whereNot('r.user_id', actor.id)
  .modify((q) => { if (f.status) q.where('r.status', f.status); if (f.userId) q.where('r.user_id', f.userId); }).orderBy('r.created_at', 'desc').limit(500)
  .select('r.id', 'r.user_id', 'r.reviewer_id', 'r.title', 'r.period_from', 'r.period_to', 'r.status', db.raw(`${fullNameSql()} as staff_name`));
export const myReviews = async (actor) => {
  const rows = await db('performance_reviews').where({ user_id: actor.id }).orWhere({ reviewer_id: actor.id }).orderBy('created_at', 'desc');
  return rows.map((r) => ({ ...pick2(r), role: r.user_id === actor.id ? 'staff' : 'reviewer' }));
};
const pick2 = ({ id, user_id, reviewer_id, title, period_from, period_to, status }) => ({ id, user_id, reviewer_id, title, period_from, period_to, status });

export const saveSelfAssessment = (actor, id, { selfAssessment, submit }) => db.transaction(async (trx) => {
  await lock(trx, 'performance_reviews', id, 'Review');
  const x = await open(trx, actor, id);
  mustBe(x, 'staff', 'self_assessment');
  await trx('performance_reviews').where({ id }).update({ self_assessment: selfAssessment, ...(submit ? { status: 'with_reviewer' } : {}) });
  if (submit) {
    await audit(trx, actor, 'review.self_assessed', 'performance_review', id);
    await notify(trx, x.r.reviewer_id, 'review_ready', `${x.r.title}: ${x.s.full_name}`, `${x.s.full_name} has sent their own assessment. Sign in to complete the review.`);
  }
});
// The reviewer may start without a self-assessment, so that nobody can hold a review up.
export const saveReview = (actor, id, b) => db.transaction(async (trx) => {
  await lock(trx, 'performance_reviews', id, 'Review');
  const x = await open(trx, actor, id);
  mustBe(x, 'reviewer', x.r.status === 'self_assessment' ? 'self_assessment' : 'with_reviewer');
  const keys = x.r.criteria.map((c) => c.key);
  const row = pick(b, ['strengths', 'improvements']);
  if (b.goals) row.goals = JSON.stringify(b.goals.map((g) => ({ title: g.title, dueOn: g.dueOn ?? null })));
  if (b.ratings) {
    if (b.ratings.some((r) => !keys.includes(r.key)) || new Set(b.ratings.map((r) => r.key)).size !== b.ratings.length) throw new HttpError(400, `Rate each of these once: ${keys.join(', ')}`);
    row.ratings = JSON.stringify(b.ratings.map(({ key, rating, comment }) => ({ key, rating, comment: comment ?? null })));
  }
  if (Object.keys(row).length) await trx('performance_reviews').where({ id }).update(row);
  if (!b.share) return;
  const after = await trx('performance_reviews').where({ id }).first();
  if ((after.ratings ?? []).length !== keys.length) throw new HttpError(409, 'Rate every criterion before sharing');
  await trx('performance_reviews').where({ id }).update({ status: 'shared', shared_at: trx.fn.now() });
  await audit(trx, actor, 'review.shared', 'performance_review', id);
  await notify(trx, x.r.user_id, 'review_shared', `${x.r.title} is ready`, 'Your reviewer has shared your review. Sign in to read it and respond.');
});
export const acknowledgeReview = (actor, id, { response }) => db.transaction(async (trx) => {
  await lock(trx, 'performance_reviews', id, 'Review');
  mustBe(await open(trx, actor, id), 'staff', 'shared');
  await trx('performance_reviews').where({ id }).update({ status: 'acknowledged', staff_response: response ?? null, acknowledged_at: trx.fn.now() });
  await audit(trx, actor, 'review.acknowledged', 'performance_review', id);
});
export const cancelReview = (actor, id) => db.transaction(async (trx) => {
  const r = await lock(trx, 'performance_reviews', id, 'Review');
  await enterToChange(trx, actor, r.user_id);
  if (!['self_assessment', 'with_reviewer'].includes(r.status)) throw new HttpError(409, 'A shared review stays on record');
  await trx('performance_reviews').where({ id }).update({ status: 'cancelled' });
  await audit(trx, actor, 'review.cancelled', 'performance_review', id);
});

// What the teaching records say about the period. Student feedback needs the same number of answers here as anywhere else.
const teachingEvidence = async (r) => {
  const [from, to] = [`${r.period_from}T00:00:00Z`, `${r.period_to}T23:59:59Z`];
  const sessions = await db('class_sessions').where({ lecturer_id: r.user_id }).whereBetween('starts_at', [from, to])
    .select(db.raw(`count(*) FILTER (WHERE status <> 'cancelled') AS planned, count(*) FILTER (WHERE status = 'held') AS held, count(*) FILTER (WHERE status = 'cancelled') AS cancelled, coalesce(sum(taught_minutes), 0) / 60.0 AS hours`)).first();
  const observations = await db('teaching_observations').where({ lecturer_id: r.user_id }).whereBetween('observed_on', [r.period_from, r.period_to]).orderBy('observed_on').select('id', 'observed_on', 'rating', 'strengths', 'improvements');
  const minimum = await getSetting('teaching.evaluation_minimum_responses');
  const { rows: feedback } = await db.raw(`SELECT e.id, e.title, s.name AS subject, n.answers,
      (SELECT round(avg((a.answers ->> (q ->> 'key'))::numeric), 2) FROM evaluation_answers a CROSS JOIN jsonb_array_elements(e.questions) q WHERE a.evaluation_id = e.id AND q ->> 'type' = 'rating' AND a.answers ? (q ->> 'key')) AS average_rating
    FROM teaching_evaluations e JOIN subjects s ON s.id = e.subject_id CROSS JOIN LATERAL (SELECT count(*) AS answers FROM evaluation_answers a WHERE a.evaluation_id = e.id) n
    WHERE e.lecturer_id = :id AND e.closes_at BETWEEN :from AND least(:to::timestamptz, now()) AND n.answers >= :minimum`.replace('a.answers ? (', 'a.answers \\? ('), { id: r.user_id, from, to, minimum });
  return { sessions_planned: sessions.planned, sessions_held: sessions.held, sessions_cancelled: sessions.cancelled, taught_hours: Math.round(Number(sessions.hours) * 10) / 10, observations, student_feedback: feedback.map((f) => ({ ...f, average_rating: f.average_rating === null ? null : Number(f.average_rating) })) };
};
