// Evidence, quality reviews, improvement actions and the mapping of learning outcomes to courses.
import db from '../config/db.js';
import { addDays, find, lock, scopeOf, thisYear } from '../finance/common.js';
import { assertCan, can } from '../services/access.service.js';
import { registerApproval, requestApproval } from '../services/approval.service.js';
import { audit } from '../services/audit.service.js';
import { saveFile } from '../services/file.service.js';
import { notify } from '../services/notification.service.js';
import { nextNumber } from '../services/settings.service.js';
import HttpError from '../utils/httpError.js';
import { paginate, pick } from '../utils/rows.js';
import { measure } from '../reporting/engine.js';
import { assertStaff, limit, userName, withProgramme } from './common.js';

// ---- Evidence ----

const evidence = (actor) => limit(withProgramme(db('evidence_items as v'), 'v'), actor, 'v').modify((q) => { if (!can(actor, 'quality.manage')) q.where('v.is_confidential', false); });
export const listEvidence = (actor, f) => {
  const q = evidence(actor).select('v.*', 'pr.name as programme', 'cm.name as campus', db.raw('coalesce(v.expires_on < current_date, false) AS expired'), { added_by: userName('v.created_by') });
  for (const [k, col] of Object.entries({ category: 'v.category', programmeId: 'v.programme_id', campusId: 'v.campus_id' })) if (f[k]) q.where(col, f[k]);
  if (f.status === 'archived') q.whereNotNull('v.archived_at'); else q.whereNull('v.archived_at');
  if (f.status === 'expired') q.whereRaw('v.expires_on < current_date');
  return paginate(q, f, [{ column: 'v.created_at', order: 'desc' }, 'v.id']);
};
export const addEvidence = (actor, body, file) => db.transaction(async (trx) => {
  const row = pick(body, ['category', 'title', 'description', 'programmeId', 'campusId', 'issuedBy', 'referenceNumber', 'issuedOn', 'expiresOn', 'isConfidential', 'replacesId']);
  if (row.issued_on && row.expires_on && row.expires_on < row.issued_on) throw new HttpError(400, 'The expiry date is before the issue date');
  if (row.replaces_id) {
    const old = await lock(trx, 'evidence_items', row.replaces_id, 'Evidence');
    if (old.archived_at) throw new HttpError(409, 'That item is already replaced or archived');
    await trx('evidence_items').where({ id: old.id }).update({ archived_at: trx.fn.now() });
  }
  const [saved] = await trx('evidence_items').insert({ ...row, file_id: (await saveFile(trx, file, actor.id, { office: true })).id, created_by: actor.id }).returning('*');
  await audit(trx, actor, 'evidence.added', 'evidence', saved.id, { after: saved });
  return saved;
});
export const archiveEvidence = (actor, id, reason) => db.transaction(async (trx) => {
  const v = await lock(trx, 'evidence_items', id, 'Evidence');
  if (v.archived_at) throw new HttpError(409, 'This item is already archived');
  await trx('evidence_items').where({ id }).update({ archived_at: trx.fn.now() });
  await audit(trx, actor, 'evidence.archived', 'evidence', id, { after: { reason } });
});
export const evidenceFile = async (actor, id) => {
  const v = await evidence(actor).where('v.id', id).first('v.file_id', 'v.is_confidential');
  if (!v) throw new HttpError(404, 'Evidence not found');
  if (v.is_confidential) await audit(db, actor, 'evidence.opened', 'evidence', id);
  return v.file_id;
};

// ---- Reviews ----

const INDICATORS = ['academic.active_students', 'academic.attendance_rate', 'academic.pass_rate', 'academic.average_mark', 'academic.completion_rate', 'academic.withdrawals', 'academic.at_risk', 'operations.delivery_rate', 'quality.teaching_rating'];
const reviews = (actor) => limit(withProgramme(db('quality_reviews as w'), 'w'), actor, 'w');
export const listReviews = (actor, f) => {
  const q = reviews(actor).select('w.*', 'pr.name as programme', 'cm.name as campus', { lead: userName('w.lead_id') }, db.raw("(SELECT count(*) FROM quality_actions a WHERE a.review_id = w.id AND a.status <> 'closed') AS open_actions"));
  for (const [k, col] of Object.entries({ kind: 'w.kind', status: 'w.status', programmeId: 'w.programme_id', campusId: 'w.campus_id' })) if (f[k]) q.where(col, f[k]);
  return paginate(q, f, [{ column: 'w.starts_on', order: 'desc' }, 'w.id']);
};
export const getReview = async (actor, id) => {
  const w = await reviews(actor).where('w.id', id).first('w.*', 'pr.name as programme', { lead: userName('w.lead_id') });
  if (!w) throw new HttpError(404, 'Review not found');
  return { ...w, actions: await db('quality_actions as a').where('a.review_id', id).orderBy('a.due_on').select('a.*', { owner: userName('a.owner_id') }) };
};
export const saveReview = (actor, id, body) => db.transaction(async (trx) => {
  const before = id ? await lock(trx, 'quality_reviews', id, 'Review') : null;
  if (['completed', 'cancelled'].includes(before?.status)) throw new HttpError(409, `This review is ${before.status}`);
  const row = pick(body, ['kind', 'title', 'scope', 'programmeId', 'courseId', 'campusId', 'leadId', 'startsOn', 'endsOn', 'status']);
  if (row.lead_id) await assertStaff(trx, row.lead_id, 'The lead');
  const next = { ...before, ...row };
  if (next.ends_on < next.starts_on) throw new HttpError(400, 'The end date is before the start date');
  const [saved] = id ? await trx('quality_reviews').where({ id }).update(row).returning('*') : await trx('quality_reviews').insert({ ...row, created_by: actor.id }).returning('*');
  await audit(trx, actor, id ? 'quality_review.updated' : 'quality_review.created', 'quality_review', saved.id, { before, after: saved });
  return saved;
});
// The figures at the time are kept with the review, because live figures move on.
export const completeReview = async (actor, id, { summary, from, to }) => {
  const w = await find(db, 'quality_reviews', id, 'Review');
  const until = to ?? w.ends_on;
  const range = { from: from ?? addDays(until, -364), to: until };
  if (range.from > range.to) throw new HttpError(400, 'from must be before to');
  const kpis = (await measure(INDICATORS, { ...range, ...(w.programme_id ? { programmeId: w.programme_id } : {}), ...(w.campus_id ? { campusId: w.campus_id } : {}) }))
    .map(({ code, name, unit, formula, value, numerator, denominator, message }) => ({ code, name, unit, formula, value, numerator, denominator, message }));
  return db.transaction(async (trx) => {
    const now = await lock(trx, 'quality_reviews', id, 'Review');
    if (['completed', 'cancelled'].includes(now.status)) throw new HttpError(409, `This review is ${now.status}`);
    const [saved] = await trx('quality_reviews').where({ id }).update({ status: 'completed', summary, completed_at: trx.fn.now(), indicators: JSON.stringify({ ...range, kpis }) }).returning('*');
    await audit(trx, actor, 'quality_review.completed', 'quality_review', id, { after: { summary } });
    return saved;
  });
};

// ---- Improvement actions ----

const actions = (conn = db) => withProgramme(conn('quality_actions as a'), 'a');
const SHOW = ['a.*', 'pr.name as programme', 'cm.name as campus', { owner: userName('a.owner_id') }, db.raw("(a.status <> 'closed' AND a.due_on < current_date) AS overdue")];
const findAction = async (actor, id, conn = db) => {
  const a = await actions(conn).where('a.id', id).first('a.*', 'pr.department_id');
  if (!a || (a.owner_id !== actor.id && !can(actor, 'quality.read', scopeOf(a)))) throw new HttpError(404, 'Action not found');
  return a;
};
export const listActions = (actor, f) => {
  const q = limit(actions(), actor, 'a').select(...SHOW);
  for (const [k, col] of Object.entries({ status: 'a.status', risk: 'a.risk', ownerId: 'a.owner_id', programmeId: 'a.programme_id', campusId: 'a.campus_id', reviewId: 'a.review_id' })) if (f[k]) q.where(col, f[k]);
  if (f.overdue === 'true') q.whereRaw("a.status <> 'closed' AND a.due_on < current_date");
  return paginate(q, f, ['a.due_on', 'a.id']);
};
export const myActions = (actor) => actions().where('a.owner_id', actor.id).select(...SHOW).orderByRaw("a.status = 'closed', a.due_on").limit(200);
export const getAction = async (actor, id) => {
  await findAction(actor, id);
  const a = await actions().where('a.id', id).first(...SHOW);
  return { ...a, updates: await db('quality_action_updates as u').where('u.action_id', id).orderBy('u.at').select('u.*', { by: userName('u.by_user') }) };
};
export const addAction = (actor, body) => db.transaction(async (trx) => {
  const row = pick(body, ['reviewId', 'finding', 'action', 'risk', 'ownerId', 'programmeId', 'campusId', 'dueOn']);
  await assertStaff(trx, row.owner_id, 'The owner');
  if (row.review_id) {
    const w = await find(trx, 'quality_reviews', row.review_id, 'Review');
    row.programme_id ??= w.programme_id; row.campus_id ??= w.campus_id;
  }
  const [a] = await trx('quality_actions').insert({ ...row, reference: await nextNumber(trx, 'quality_action', thisYear()), created_by: actor.id }).returning('*');
  await audit(trx, actor, 'quality_action.created', 'quality_action', a.id, { after: a });
  await notify(trx, a.owner_id, 'quality_action_assigned', `Quality action ${a.reference} is yours`, `${a.action}\n\nDeadline: ${a.due_on}.`);
  return a;
});
// A new deadline or owner needs a reason, which stays in the audit trail.
export const changeAction = (actor, id, body) => db.transaction(async (trx) => {
  const before = await lock(trx, 'quality_actions', id, 'Action');
  if (before.status !== 'open') throw new HttpError(409, 'Only an open action can be changed');
  const row = pick(body, ['action', 'risk', 'ownerId', 'dueOn']);
  if (row.owner_id) await assertStaff(trx, row.owner_id, 'The owner');
  if (row.due_on && row.due_on !== before.due_on) Object.assign(row, { reminded_at: null, overdue_notified_at: null });
  const [after] = await trx('quality_actions').where({ id }).update(row).returning('*');
  await audit(trx, actor, 'quality_action.updated', 'quality_action', id, { before, after: { ...after, reason: body.reason } });
  if (after.owner_id !== before.owner_id) await notify(trx, after.owner_id, 'quality_action_assigned', `Quality action ${after.reference} is yours`, `${after.action}\n\nDeadline: ${after.due_on}.`);
  return after;
});
const assertWorksOn = (actor, a) => { if (a.owner_id !== actor.id) assertCan(actor, 'quality.manage', scopeOf(a)); };
export const addUpdate = (actor, id, note, file) => db.transaction(async (trx) => {
  await trx('quality_actions').where({ id }).forUpdate().first('id');
  const a = await findAction(actor, id, trx);
  assertWorksOn(actor, a);
  if (a.status === 'closed') throw new HttpError(409, 'This action is closed');
  const [u] = await trx('quality_action_updates').insert({ action_id: id, note, file_id: file ? (await saveFile(trx, file, actor.id, { office: true })).id : null, by_user: actor.id }).returning('*');
  await audit(trx, actor, 'quality_action.progress', 'quality_action', id, { after: { note } });
  return u;
});
export const updateFile = async (actor, id, updateId) => {
  await findAction(actor, id);
  const u = await db('quality_action_updates').where({ id: updateId, action_id: id }).first('file_id');
  if (!u?.file_id) throw new HttpError(404, 'File not found');
  return u.file_id;
};
export const askToClose = (actor, id, reason) => db.transaction(async (trx) => {
  await trx('quality_actions').where({ id }).forUpdate().first('id');
  const a = await findAction(actor, id, trx);
  assertWorksOn(actor, a);
  if (a.status !== 'open') throw new HttpError(409, a.status === 'closed' ? 'This action is closed' : 'Closing this action is already waiting for approval');
  if (!(await trx('quality_action_updates').where({ action_id: id }).first('id'))) throw new HttpError(409, 'Record what was done before asking to close the action');
  const r = await requestApproval(trx, actor, { kind: 'quality_action.close', entityType: 'quality_action', entityId: id, payload: { reference: a.reference, action: a.action }, reason, scope: scopeOf(a) });
  await trx('quality_actions').where({ id }).update({ status: 'awaiting_closure', approval_id: r.id });
  return { approvalId: r.id };
});
registerApproval('quality_action.close', {
  permission: 'approve.quality_closure',
  apply: async (trx, r, actor) => {
    const a = await lock(trx, 'quality_actions', r.entity_id, 'Action');
    if (a.owner_id === actor.id) throw new HttpError(403, 'Someone other than the owner must confirm that the action is done');
    await trx('quality_actions').where({ id: a.id }).update({ status: 'closed', closed_at: trx.fn.now() });
  },
  reject: (trx, r) => trx('quality_actions').where({ id: r.entity_id }).update({ status: 'open', approval_id: null }),
});

// ---- Learning outcomes ----

const curriculum = async (actor, id) => {
  const v = await db('curriculum_versions as v').join('programmes as pr', 'pr.id', 'v.programme_id').where('v.id', id).first('v.id', 'v.version', 'v.status', 'v.programme_id', 'pr.department_id', 'pr.name as programme');
  // A programme has no campus, so a role limited to a campus does not reach it.
  if (!v || !can(actor, 'quality.read', { programmeId: v.programme_id, departmentId: v.department_id })) throw new HttpError(404, 'Curriculum not found');
  return v;
};
export const outcomeMap = async (actor, id) => {
  const v = await curriculum(actor, id);
  const list = await db('programme_outcomes').where({ curriculum_version_id: id }).orderBy('code');
  const links = await db('outcome_courses as l').join('courses as c', 'c.id', 'l.course_id').whereIn('l.outcome_id', list.map((o) => o.id)).orderBy('c.code').select('l.*', 'c.code', 'c.title');
  const courses = await db('curriculum_courses as k').join('courses as c', 'c.id', 'k.course_id').where('k.curriculum_version_id', id).orderBy('c.code').select('c.id', 'c.code', 'c.title', 'k.is_core');
  const outcomes = list.map((o) => ({ ...o, courses: links.filter((l) => l.outcome_id === o.id).map(({ outcome_id: _, ...l }) => l) }));
  return {
    curriculum: v, outcomes, courses,
    gaps: { outcomesNotAssessed: outcomes.filter((o) => !o.courses.some((c) => c.level === 'assessed')).map((o) => o.code), coursesWithoutOutcome: courses.filter((c) => !links.some((l) => l.course_id === c.id)).map((c) => c.code) },
  };
};
export const saveOutcomeMap = async (actor, id, outcomes) => {
  await curriculum(actor, id);
  await db.transaction(async (trx) => {
    await lock(trx, 'curriculum_versions', id, 'Curriculum');
    if (new Set(outcomes.map((o) => o.code)).size !== outcomes.length) throw new HttpError(400, 'Each outcome needs its own code');
    const own = new Set(await trx('curriculum_courses').where({ curriculum_version_id: id }).pluck('course_id'));
    const before = await trx('programme_outcomes').where({ curriculum_version_id: id }).select('code', 'description');
    await trx('programme_outcomes').where({ curriculum_version_id: id }).del();
    for (const o of outcomes) {
      const courses = o.courses ?? [];
      if (courses.some((c) => !own.has(c.courseId))) throw new HttpError(400, `Outcome ${o.code} names a course that is not in this curriculum`);
      if (new Set(courses.map((c) => c.courseId)).size !== courses.length) throw new HttpError(400, `Outcome ${o.code} names a course twice`);
      const [row] = await trx('programme_outcomes').insert({ curriculum_version_id: id, code: o.code, description: o.description }).returning('id');
      if (courses.length) await trx('outcome_courses').insert(courses.map((c) => ({ outcome_id: row.id, course_id: c.courseId, level: c.level, how_assessed: c.howAssessed ?? null })));
    }
    await audit(trx, actor, 'learning_outcomes.saved', 'curriculum_version', id, { before, after: outcomes });
  });
  return outcomeMap(actor, id);
};
