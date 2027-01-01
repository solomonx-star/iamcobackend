// Internships and industrial attachments: the record, the daily logbook, evaluations and the introduction letter.
import db from '../config/db.js';
import { addDays, find, fullNameSql, today } from '../finance/common.js';
import { render } from '../finance/pdf.js';
import { assertCan, can, scopeQuery } from '../services/access.service.js';
import { audit } from '../services/audit.service.js';
import { saveFile } from '../services/file.service.js';
import { notify, notifyAddress, notifyPerson } from '../services/notification.service.js';
import { getSetting, nextNumber } from '../services/settings.service.js';
import HttpError from '../utils/httpError.js';
import { like, paginate, pick } from '../utils/rows.js';
import { hash, newToken } from './common.js';

const TELL = { category: 'academic' };
const HOUR_KINDS = ['practical_hours', 'internship', 'industrial_attachment'];
const SCOPE = { campusId: 'e.campus_id', departmentId: 'pr.department_id', programmeId: 'e.programme_id', cohortId: 'e.cohort_id' };
const scopeOf = (p) => ({ campusId: p.campus_id, departmentId: p.department_id, programmeId: p.programme_id, cohortId: p.cohort_id });
const placements = (conn = db) => conn('placements as x').join('enrolments as e', 'e.id', 'x.enrolment_id').join('programmes as pr', 'pr.id', 'e.programme_id').join('students as s', 's.id', 'e.student_id').join('persons as p', 'p.id', 's.person_id')
  .join('employers as m', 'm.id', 'x.employer_id').leftJoin('curriculum_requirements as q', 'q.id', 'x.requirement_id').leftJoin('users as cu', 'cu.id', 'x.college_supervisor_id').leftJoin('persons as cp', 'cp.id', 'cu.person_id')
  .select('x.*', 'm.name as employer_name', 'm.address as employer_address', 's.student_number', 's.person_id', 'pr.name as programme_name', 'pr.department_id', 'e.campus_id', 'e.programme_id', 'e.cohort_id', 'q.title as requirement_title', 'q.hours_required')
  .select(conn.raw(`${fullNameSql()} as student_name, ${fullNameSql('cp')} as college_supervisor_name`))
  .select(conn.raw(`(SELECT coalesce(sum(l.hours), 0) FROM placement_logs l WHERE l.placement_id = x.id AND l.status = 'approved') AS hours_approved,
    (SELECT count(*) FROM placement_logs l WHERE l.placement_id = x.id AND l.status = 'submitted') AS logs_waiting`));

// The student, the College supervisor, or staff whose role covers the student.
const enter = async (conn, actor, id, permission) => {
  const p = await placements(conn).where('x.id', id).first();
  const own = p?.person_id === actor.personId;
  const staff = p && !own && (p.college_supervisor_id === actor.id || can(actor, permission, scopeOf(p)));
  if (!p || (!own && !staff)) throw new HttpError(404, 'Placement not found');
  return { p, own, staff };
};
const lockFor = async (trx, actor, id, permission = 'placements.manage') => {
  await trx('placements').where({ id }).forUpdate().first('id');
  return enter(trx, actor, id, permission);
};
const asStaff = ({ staff, p }) => { if (!staff) throw new HttpError(403, 'Access denied'); return p; };

export const listPlacements = (actor, f) => {
  const q = placements().where((w) => w.where('x.college_supervisor_id', actor.id).orWhere((a) => scopeQuery(a, actor, 'placements.read', SCOPE)));
  for (const [k, col] of Object.entries({ status: 'x.status', employerId: 'x.employer_id', programmeId: 'e.programme_id', campusId: 'e.campus_id', cohortId: 'e.cohort_id', enrolmentId: 'x.enrolment_id' })) if (f[k]) q.where(col, f[k]);
  if (f.search) q.where((w) => w.whereILike('s.student_number', like(f.search)).orWhereILike('m.name', like(f.search)).orWhereRaw(`${fullNameSql()} ILIKE ?`, [like(f.search)]));
  return paginate(q, f, [{ column: 'x.starts_on', order: 'desc' }, 'x.id']);
};
export const myPlacements = (actor) => placements().where('s.person_id', actor.personId).whereNot('x.status', 'cancelled').orderBy('x.starts_on', 'desc');
export const getPlacement = async (actor, id) => {
  const { p, own } = await enter(db, actor, id, 'placements.read');
  const [logs, evaluations] = await Promise.all([
    db('placement_logs').where({ placement_id: id }).orderBy('log_date'),
    db('placement_evaluations').where({ placement_id: id }).orderBy('created_at').select('source', 'ratings', 'average', 'comments', 'would_host_again', 'given_by', 'created_at'),
  ]);
  const present = logs.filter((l) => l.attendance === 'present').length;
  const expected = logs.filter((l) => l.attendance !== 'excused').length;
  return { ...p, logs, evaluations: own ? evaluations.map(({ would_host_again, ...v }) => v) : evaluations, attendance_percentage: expected ? Math.round((present / expected) * 1000) / 10 : null };
};

const FIELDS = ['role', 'learningObjectives', 'supervisorName', 'supervisorTitle', 'supervisorEmail', 'supervisorPhone', 'collegeSupervisorId', 'startsOn', 'endsOn', 'hoursExpected', 'requirementId'];
const check = async (trx, actor, e, b) => {
  if (b.requirementId) {
    const r = await trx('curriculum_requirements').where({ id: b.requirementId, curriculum_version_id: e.curriculum_version_id }).first();
    if (!r || !HOUR_KINDS.includes(r.kind)) throw new HttpError(400, "Choose an hours or placement requirement from this student's curriculum");
  }
  if (b.collegeSupervisorId) {
    const u = await trx('users').where({ id: b.collegeSupervisorId, status: 'active' }).whereIn('portal_role', ['admin', 'lecturer', 'super_admin']).first('person_id');
    if (!u) throw new HttpError(400, 'The College supervisor must be an active member of staff');
  }
};
const overlap = async (trx, enrolmentId, from, to, except) => {
  if (await trx('placements').where({ enrolment_id: enrolmentId }).whereIn('status', ['planned', 'active']).where('starts_on', '<=', to).where('ends_on', '>=', from).modify((q) => { if (except) q.whereNot({ id: except }); }).first('id')) {
    throw new HttpError(409, 'This student already has a placement in those dates');
  }
};
export const createPlacement = (actor, b) => db.transaction(async (trx) => {
  const e = await trx('enrolments as e').join('programmes as pr', 'pr.id', 'e.programme_id').join('students as s', 's.id', 'e.student_id').where('e.id', b.enrolmentId).forUpdate('e').first('e.*', 'pr.department_id', 's.person_id');
  if (!e) throw new HttpError(404, 'Enrolment not found');
  assertCan(actor, 'placements.manage', scopeOf(e));
  if (e.status !== 'active') throw new HttpError(409, 'Only an active student can be placed');
  const m = await find(trx, 'employers', b.employerId, 'Employer');
  if (m.status !== 'approved') throw new HttpError(409, 'Approve the employer before placing students there');
  if (b.opportunityId) {
    const a = await trx('opportunity_applications as a').join('opportunities as o', 'o.id', 'a.opportunity_id').where({ 'a.opportunity_id': b.opportunityId, 'a.person_id': e.person_id, 'a.status': 'accepted', 'o.employer_id': b.employerId }).first('a.id');
    if (!a) throw new HttpError(409, 'The student has not accepted an offer for that opportunity');
  }
  await check(trx, actor, e, b);
  await overlap(trx, e.id, b.startsOn, b.endsOn);
  const [p] = await trx('placements').insert({ ...pick(b, ['enrolmentId', 'employerId', 'opportunityId', ...FIELDS]), created_by: actor.id }).returning('*');
  await audit(trx, actor, 'placement.created', 'placement', p.id, { after: p });
  await notifyPerson(trx, e.person_id, 'placement_arranged', `Your placement at ${m.name}`, `You are placed at ${m.name} from ${p.starts_on} to ${p.ends_on}. Sign in to see the details and keep your logbook.`, TELL);
  if (p.college_supervisor_id) await notify(trx, p.college_supervisor_id, 'placement_supervisor', `You supervise a placement at ${m.name}`, 'Sign in to see the student, the dates and the logbook.', { category: 'service' });
  return p;
});
export const updatePlacement = (actor, id, b) => db.transaction(async (trx) => {
  const p = asStaff(await lockFor(trx, actor, id));
  assertCan(actor, 'placements.manage', scopeOf(p));
  if (!['planned', 'active'].includes(p.status)) throw new HttpError(409, `This placement is ${p.status.replace('_', ' ')}`);
  const row = pick(b, FIELDS);
  if (!Object.keys(row).length) throw new HttpError(400, 'Nothing to update');
  const logs = await trx('placement_logs').where({ placement_id: id }).min({ first: 'log_date' }).max({ last: 'log_date' }).count({ done: 'requirement_record_id' }).first();
  if (b.requirementId !== undefined && b.requirementId !== p.requirement_id && logs.done) throw new HttpError(409, 'Approved hours already count towards the current requirement');
  const [from, to] = [b.startsOn ?? p.starts_on, b.endsOn ?? p.ends_on];
  if ((logs.first && logs.first < from) || (logs.last && logs.last > to)) throw new HttpError(409, 'The logbook has days outside those dates');
  await check(trx, actor, await trx('enrolments').where({ id: p.enrolment_id }).first(), b);
  await overlap(trx, p.enrolment_id, from, to, id);
  const [after] = await trx('placements').where({ id }).update(row).returning('*');
  await audit(trx, actor, 'placement.updated', 'placement', id, { before: Object.fromEntries(Object.keys(row).map((k) => [k, p[k]])), after: row });
  return after;
});
const MOVES = { planned: ['active', 'cancelled'], active: ['completed', 'ended_early'] };
export const moveStatus = (actor, id, { status, note }) => db.transaction(async (trx) => {
  const p = asStaff(await lockFor(trx, actor, id));
  assertCan(actor, 'placements.manage', scopeOf(p));
  if (!(MOVES[p.status] ?? []).includes(status)) throw new HttpError(409, `A placement that is ${p.status.replace('_', ' ')} cannot become ${status.replace('_', ' ')}`);
  if (['cancelled', 'ended_early'].includes(status) && !note) throw new HttpError(400, 'Give a reason');
  if (status === 'active' && p.starts_on > today()) throw new HttpError(409, 'This placement has not started yet');
  if (status === 'completed') {
    if (p.logs_waiting) throw new HttpError(409, `${p.logs_waiting} logbook days still need checking`);
    if (p.hours_expected && p.hours_approved < p.hours_expected) throw new HttpError(409, `Only ${p.hours_approved} of ${p.hours_expected} hours are approved. End it early, or change the expected hours`);
    if (!(await trx('placement_evaluations').where({ placement_id: id, source: 'employer' }).first('id'))) throw new HttpError(409, "Record the employer's evaluation first");
  }
  await trx('placements').where({ id }).update({ status, closing_note: note ?? null, ...(status === 'active' ? {} : { closed_by: actor.id, closed_at: trx.fn.now() }) });
  await audit(trx, actor, `placement.${status}`, 'placement', id, { before: { status: p.status }, after: { status, note } });
  await notifyPerson(trx, p.person_id, 'placement_status', `Your placement at ${p.employer_name}`, `Your placement is now: ${status.replace('_', ' ')}.${note ? ` ${note}` : ''}`, TELL);
});

// ---- Logbook ----

export const saveLog = (actor, id, b, file) => db.transaction(async (trx) => {
  const { p, own } = await lockFor(trx, actor, id);
  if (!own) throw new HttpError(403, 'Only the student keeps the logbook');
  if (p.status !== 'active') throw new HttpError(409, 'The logbook opens when the placement starts');
  if (b.logDate < p.starts_on || b.logDate > p.ends_on || b.logDate > today()) throw new HttpError(400, 'Choose a day of the placement that is not in the future');
  const most = await getSetting('placements.max_daily_hours', trx);
  if (b.attendance === 'present' && !(b.hours > 0 && b.hours <= most)) throw new HttpError(400, `Give the hours worked, up to ${most}`);
  const old = await trx('placement_logs').where({ placement_id: id, log_date: b.logDate }).first();
  if (old?.status === 'approved') throw new HttpError(409, 'This day is already approved');
  const days = await getSetting('placements.log_within_days', trx);
  if (!old && days !== null && addDays(b.logDate, days) < today()) throw new HttpError(409, `A day must be logged within ${days} days`);
  const row = {
    attendance: b.attendance, hours: b.attendance === 'present' ? b.hours : 0, activities: b.activities ?? null, learning: b.learning ?? null, status: 'submitted', reviewed_by: null, reviewed_at: null,
    ...(file ? { file_id: (await saveFile(trx, file, actor.id)).id } : {}),
  };
  const [l] = old ? await trx('placement_logs').where({ id: old.id }).update(row).returning('*') : await trx('placement_logs').insert({ ...row, placement_id: id, log_date: b.logDate }).returning('*');
  await audit(trx, actor, 'placement_log.saved', 'placement_log', l.id);
  return l;
});
export const reviewLogs = (actor, id, { logIds, approve, note }) => db.transaction(async (trx) => {
  const p = asStaff(await lockFor(trx, actor, id));
  if (!approve && !note) throw new HttpError(400, 'Say what the student must correct');
  const logs = await trx('placement_logs').where({ placement_id: id, status: 'submitted' }).whereIn('id', logIds);
  if (logs.length !== new Set(logIds).size) throw new HttpError(409, 'Some of these days are not waiting to be checked');
  for (const l of logs) {
    let record = null;
    // Approved hours go to the same record that practical hours use, so the curriculum check has one source.
    if (approve && p.requirement_id && l.hours > 0) {
      [record] = await trx('requirement_records').insert({
        enrolment_id: p.enrolment_id, requirement_id: p.requirement_id, done_on: l.log_date, hours: l.hours, outcome: 'hours', note: `Placement at ${p.employer_name}`, recorded_by: actor.id,
      }).returning('id');
    }
    await trx('placement_logs').where({ id: l.id }).update({ status: approve ? 'approved' : 'returned', review_note: note ?? null, reviewed_by: actor.id, reviewed_at: trx.fn.now(), requirement_record_id: record?.id ?? null });
  }
  await audit(trx, actor, `placement_logs.${approve ? 'approved' : 'returned'}`, 'placement', id, { after: { logIds, note } });
  if (!approve) await notifyPerson(trx, p.person_id, 'placement_log_returned', 'Please correct your placement logbook', `${logs.length} ${logs.length === 1 ? 'day needs' : 'days need'} correcting. ${note}`, TELL);
});
export const logFile = async (actor, id, logId) => {
  await enter(db, actor, id, 'placements.read');
  const l = await db('placement_logs').where({ id: logId, placement_id: id }).first('file_id');
  if (!l?.file_id) throw new HttpError(404, 'File not found');
  return l.file_id;
};

// ---- Evaluations ----

const evaluate = async (trx, placementId, source, b, givenBy, actor = null) => {
  const criteria = await getSetting('placements.evaluation_criteria', trx);
  const ratings = Object.fromEntries(criteria.map(({ key, label }) => {
    const v = b.ratings?.[key];
    if (!Number.isInteger(v) || v < 1 || v > 5) throw new HttpError(400, `${label} needs a rating from 1 to 5`);
    return [key, v];
  }));
  const values = Object.values(ratings);
  const added = await trx('placement_evaluations').insert({
    placement_id: placementId, source, ratings: JSON.stringify(ratings), average: Math.round((values.reduce((a, v) => a + v, 0) / values.length) * 100) / 100, comments: b.comments ?? null,
    would_host_again: source === 'employer' ? b.wouldHostAgain ?? null : null, given_by: givenBy, recorded_by: actor?.id ?? null,
  }).onConflict(['placement_id', 'source']).ignore().returning('id');
  if (!added.length) throw new HttpError(409, 'This evaluation was already given');
  await audit(trx, actor, 'placement.evaluated', 'placement', placementId, { after: { source } });
};
const started = (p) => { if (!['active', 'completed', 'ended_early'].includes(p.status)) throw new HttpError(409, 'This placement has not started'); };
// Staff record the College's own view, or an employer's paper form. The student rates the host.
export const addEvaluation = (actor, id, b) => db.transaction(async (trx) => {
  const who = await lockFor(trx, actor, id);
  started(who.p);
  if (who.own) return evaluate(trx, id, 'student', b, who.p.student_name, actor);
  const p = asStaff(who);
  if (b.source === 'employer' && !b.givenBy) throw new HttpError(400, 'Say who at the employer gave this evaluation');
  return evaluate(trx, id, b.source === 'employer' ? 'employer' : 'college', b, b.source === 'employer' ? b.givenBy : p.college_supervisor_name ?? 'College staff', actor);
});
// A private link lets the employer's supervisor answer without an account.
export const sendEvaluationLink = (actor, id) => db.transaction(async (trx) => {
  const p = asStaff(await lockFor(trx, actor, id));
  started(p);
  if (!p.supervisor_email) throw new HttpError(409, "Add the employer supervisor's email first");
  if (await trx('placement_evaluations').where({ placement_id: id, source: 'employer' }).first('id')) throw new HttpError(409, 'The employer has already answered');
  const token = newToken();
  const days = await getSetting('placements.evaluation_link_days', trx);
  await trx('placement_evaluation_links').where({ placement_id: id }).whereNull('used_at').update({ expires_at: trx.fn.now() });
  const [l] = await trx('placement_evaluation_links').insert({ placement_id: id, token_hash: hash(token), sent_to: p.supervisor_email, expires_at: new Date(Date.now() + days * 86_400_000), created_by: actor.id }).returning(['expires_at']);
  const url = `${(process.env.WEBSITE_URL || '').replace(/\/$/, '')}/placement-evaluation/${token}`;
  await notifyAddress(trx, p.supervisor_email, 'placement_evaluation_request', `Please evaluate ${p.student_name}`, `Thank you for hosting ${p.student_name}. Please rate the placement here: ${url}\n\nThe link works until ${l.expires_at.toISOString().slice(0, 10)}.`);
  await audit(trx, actor, 'placement.evaluation_link_sent', 'placement', id);
  return { sentTo: p.supervisor_email, expiresAt: l.expires_at };
});
const byToken = async (conn, token, locked) => {
  const l = await conn('placement_evaluation_links').where({ token_hash: hash(token) }).whereNull('used_at').where('expires_at', '>', conn.fn.now()).modify((q) => { if (locked) q.forUpdate(); }).first();
  if (!l) throw new HttpError(404, 'This link has expired or was already used');
  return { l, p: await placements(conn).where('x.id', l.placement_id).first() };
};
export const evaluationForm = async (token) => {
  const { p } = await byToken(db, token);
  return { studentName: p.student_name, employer: p.employer_name, role: p.role, startsOn: p.starts_on, endsOn: p.ends_on, criteria: await getSetting('placements.evaluation_criteria') };
};
export const answerByToken = (token, b) => db.transaction(async (trx) => {
  const { l, p } = await byToken(trx, token, true);
  await evaluate(trx, p.id, 'employer', b, b.givenBy);
  await trx('placement_evaluation_links').where({ id: l.id }).update({ used_at: trx.fn.now() });
});

// ---- Introduction letter ----

export const issueLetter = (actor, id) => db.transaction(async (trx) => {
  const p = asStaff(await lockFor(trx, actor, id));
  assertCan(actor, 'placements.manage', scopeOf(p));
  if (p.letter_number) throw new HttpError(409, `Letter ${p.letter_number} was already issued`);
  const number = await nextNumber(trx, 'placement_letter', Number(today().slice(0, 4)));
  await trx('placements').where({ id }).update({ letter_number: number, letter_issued_at: trx.fn.now() });
  await audit(trx, actor, 'placement.letter_issued', 'placement', id, { after: { number } });
  return { letterNumber: number };
});
export const letterPdf = async (actor, id) => {
  const { p } = await enter(db, actor, id, 'placements.read');
  if (!p.letter_number) throw new HttpError(404, 'No letter has been issued for this placement');
  const signatories = await getSetting('documents.signatories');
  return render({
    title: `Placement introduction ${p.letter_number}`,
    details: [['Date', p.letter_issued_at.toISOString().slice(0, 10)], ['To', [p.supervisor_name, p.supervisor_title, p.employer_name, p.employer_address].filter(Boolean).join(', ')]],
    sections: [
      { text: `We introduce ${p.student_name} (${p.student_number}), a student of ${p.programme_name}, for a placement as ${p.role} from ${p.starts_on} to ${p.ends_on}${p.hours_expected ? `, for ${p.hours_expected} hours` : ''}.` },
      { heading: 'Learning objectives', text: p.learning_objectives },
      { heading: 'Contacts', text: [p.college_supervisor_name && `College supervisor: ${p.college_supervisor_name}`, 'The student keeps a daily logbook. We will ask you for a short evaluation.'].filter(Boolean).join('\n') },
      ...(signatories.length ? [{ heading: 'For the College', text: signatories.map((s) => `${s.name}, ${s.title}`).join('\n') }] : []),
    ],
  });
};
