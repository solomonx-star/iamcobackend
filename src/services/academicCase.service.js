// Examination appeals, academic misconduct and special consideration. Only the student, the staff handling
// the case and those who decide it can see it. The lecturer who marked the work cannot.
import db from '../config/db.js';
import HttpError from '../utils/httpError.js';
import { out, outAll } from '../utils/rows.js';
import { can } from './access.service.js';
import { audit } from './audit.service.js';
import { saveFile } from './file.service.js';
import { loadGradebook, scopeOf, withhold } from './gradebook.service.js';
import { notifyPerson } from './notification.service.js';
import { ownStudent } from './people.service.js';
import { nextNumber } from './settings.service.js';

const cases = (conn = db) => conn('academic_cases as k').join('students as s', 's.id', 'k.student_id').join('persons as p', 'p.id', 's.person_id')
  .leftJoin('gradebooks as g', 'g.id', 'k.gradebook_id').leftJoin('subjects as sub', 'sub.id', 'g.subject_id')
  .select('k.*', 's.student_number', 's.person_id', 'sub.name as subject_name', conn.raw("p.first_name || ' ' || p.last_name as student_name")).orderBy('k.opened_at', 'desc');
// A case about a subject takes that subject's scope. One without a subject takes the student's programme.
const scopesOf = async (conn, k) => {
  if (k.gradebook_id) return [scopeOf(await loadGradebook(conn, k.gradebook_id))];
  const list = await conn('enrolments as e').join('programmes as pr', 'pr.id', 'e.programme_id').where('e.student_id', k.student_id).select('e.campus_id', 'e.programme_id', 'e.cohort_id', 'pr.department_id');
  return list.length ? list.map(scopeOf) : [{}];
};
const STAFF = ['academic_cases.manage', 'academic_cases.decide'];
const staffCan = async (conn, actor, k, permissions = STAFF) => (k.assigned_to === actor.id && permissions.includes('academic_cases.manage'))
  || (await scopesOf(conn, k)).some((s) => permissions.some((p) => can(actor, p, s)));
// Nobody handles a case about themselves or about marks they gave.
const conflicted = async (conn, actor, k) => k.person_id === actor.personId
  || Boolean(k.gradebook_id && await conn('component_marks').where({ gradebook_id: k.gradebook_id, student_id: k.student_id, entered_by: actor.id }).first('component_id'));

const load = async (trx, id) => {
  await trx('academic_cases').where({ id }).forUpdate().first('id');
  const k = await cases(trx).where('k.id', id).first();
  if (!k) throw new HttpError(404, 'Case not found');
  return k;
};
const handle = async (trx, actor, id, permissions) => {
  const k = await load(trx, id);
  if (!(await staffCan(trx, actor, k, permissions)) || await conflicted(trx, actor, k)) throw new HttpError(404, 'Case not found');
  if (['decided', 'withdrawn'].includes(k.status)) throw new HttpError(409, `This case is ${k.status}`);
  return k;
};
const addEvent = (trx, actor, caseId, body, { fileId = null, visible = true } = {}) => trx('academic_case_events').insert({ case_id: caseId, body, file_id: fileId, visible_to_student: visible, by_user: actor.id });
// The message names no details, because mailboxes and phones are often shared.
const tellStudent = (trx, k) => notifyPerson(trx, k.person_id, 'academic_case', `Case ${k.reference}: update`, 'There is an update on your academic case. Sign in to read it.', { category: 'academic' });

const open = async (trx, actor, row, file) => {
  const [k] = await trx('academic_cases').insert({ ...row, reference: await nextNumber(trx, 'academic_case', new Date().getFullYear()), opened_by: actor.id }).returning('*');
  if (file) await addEvent(trx, actor, k.id, 'Evidence attached when the case was opened', { fileId: (await saveFile(trx, file, actor.id)).id });
  await audit(trx, actor, 'academic_case.opened', 'academic_case', k.id, { after: { kind: k.kind, studentId: k.student_id, reference: k.reference } });
  return k;
};

export const openByStudent = (actor, { kind, resultId, gradebookId, grounds }, file) => db.transaction(async (trx) => {
  const student = await ownStudent(actor, trx);
  if (kind === 'appeal') {
    const r = resultId && await trx('results').where({ id: resultId, student_id: student.id }).whereNotNull('published_at').first();
    if (!r) throw new HttpError(404, 'Result not found');
    if (r.withheld_at) throw new HttpError(409, 'This result is on hold. You can appeal once it is available');
    const g = await loadGradebook(trx, r.gradebook_id);
    const { rules } = await trx('grading_policies').where({ id: g.policy_id }).first();
    if (Date.now() > new Date(r.published_at).getTime() + rules.appealDays * 86_400_000) throw new HttpError(409, `Appeals close ${rules.appealDays} days after a result is published`);
    if (await trx('academic_cases').where({ result_id: r.id, kind: 'appeal' }).whereIn('status', ['open', 'under_review', 'decided']).first('id')) throw new HttpError(409, 'You have already appealed this result');
    return studentView(trx, (await open(trx, actor, { kind, student_id: student.id, result_id: r.id, gradebook_id: r.gradebook_id, grounds }, file)).id);
  }
  const listed = await trx('gradebooks as g').join('subject_learners as l', 'l.subject_id', 'g.subject_id').where({ 'g.id': gradebookId, 'l.student_id': student.id }).first('g.id');
  if (!listed) throw new HttpError(404, 'Subject not found');
  return studentView(trx, (await open(trx, actor, { kind, student_id: student.id, gradebook_id: gradebookId, grounds }, file)).id);
});

export const openMisconduct = (actor, { studentId, gradebookId, incidentId, grounds }, file) => db.transaction(async (trx) => {
  let row = { kind: 'misconduct', student_id: studentId, gradebook_id: gradebookId ?? null, grounds };
  if (incidentId) {
    const i = await trx('exam_incidents as n').join('exams as x', 'x.id', 'n.exam_id').where('n.id', incidentId).first('n.student_id', 'x.gradebook_id');
    if (!i?.student_id) throw new HttpError(400, 'That incident does not name a student');
    row = { ...row, student_id: i.student_id, gradebook_id: i.gradebook_id, incident_id: incidentId };
  }
  const student = row.student_id && await trx('students').where({ id: row.student_id }).first();
  if (!student) throw new HttpError(404, 'Student not found');
  const scopes = await scopesOf(trx, row);
  if (!scopes.some((s) => can(actor, 'academic_cases.manage', s))) throw new HttpError(403, 'Access denied');
  const k = await open(trx, actor, row, file);
  // The result waits for the decision. If it is not out yet, release puts it on hold.
  if (k.gradebook_id) {
    const r = await trx('results').where({ gradebook_id: k.gradebook_id, student_id: k.student_id }).first();
    if (r) await withhold(trx, actor, r.id, `Misconduct case ${k.reference}`);
  }
  await tellStudent(trx, { ...k, person_id: student.person_id });
  return staffView(trx, actor, k.id);
});

// ---- Handling ----

export const assign = (actor, id, userId) => db.transaction(async (trx) => {
  const k = await handle(trx, actor, id, ['academic_cases.manage']);
  const u = await trx('users').where({ id: userId, status: 'active' }).whereIn('portal_role', ['lecturer', 'admin', 'super_admin']).first();
  if (!u) throw new HttpError(400, 'Choose an active member of staff');
  if (await conflicted(trx, { id: u.id, personId: u.person_id }, k)) throw new HttpError(409, 'That person marked this work, so they cannot handle the case');
  await trx('academic_cases').where({ id }).update({ assigned_to: userId, status: 'under_review' });
  await audit(trx, actor, 'academic_case.assigned', 'academic_case', id, { before: { assignedTo: k.assigned_to }, after: { assignedTo: userId } });
});
export const addNote = (actor, id, { body, visibleToStudent }, file) => db.transaction(async (trx) => {
  const k = await load(trx, id);
  const own = k.person_id === actor.personId;
  if (own) { if (['decided', 'withdrawn'].includes(k.status)) throw new HttpError(409, `This case is ${k.status}`); } else await handle(trx, actor, id, STAFF);
  const visible = own || visibleToStudent === true;
  const saved = file ? await saveFile(trx, file, actor.id) : null;
  await addEvent(trx, actor, id, body, { fileId: saved?.id, visible });
  if (!own && visible) await tellStudent(trx, k);
  await audit(trx, actor, 'academic_case.note_added', 'academic_case', id, { after: { file: Boolean(saved), visible } });
});
export const withdraw = (actor, id) => db.transaction(async (trx) => {
  const k = await load(trx, id);
  if (k.person_id !== actor.personId || k.opened_by !== actor.id) throw new HttpError(404, 'Case not found');
  if (['decided', 'withdrawn'].includes(k.status)) throw new HttpError(409, `This case is ${k.status}`);
  await trx('academic_cases').where({ id }).update({ status: 'withdrawn' });
  await audit(trx, actor, 'academic_case.withdrawn', 'academic_case', id);
});
// Deciding changes no marks. A mark that should change goes through the gradebook's change request, which needs its own approval.
export const decideCase = (actor, id, { outcome, decisionNote, remedy }) => db.transaction(async (trx) => {
  const k = await handle(trx, actor, id, ['academic_cases.decide']);
  if (k.opened_by === actor.id || k.assigned_to === actor.id) throw new HttpError(403, 'Someone other than the person who opened or investigated the case must decide it');
  await trx('academic_cases').where({ id }).update({ status: 'decided', outcome, remedy: remedy ?? null, decision_note: decisionNote, decided_by: actor.id, decided_at: trx.fn.now() });
  await audit(trx, actor, 'academic_case.decided', 'academic_case', id, { after: { outcome, remedy, decisionNote } });
  await tellStudent(trx, k);
});

// ---- Reading ----

const events = (conn, id, all) => conn('academic_case_events as v').join('users as u', 'u.id', 'v.by_user').join('persons as p', 'p.id', 'u.person_id').where('v.case_id', id).modify((q) => { if (!all) q.where('v.visible_to_student', true); })
  .select('v.id', 'v.body', 'v.at', 'v.visible_to_student', conn.raw('v.file_id IS NOT NULL as has_file'), conn.raw("p.first_name || ' ' || p.last_name as by_name")).orderBy('v.at');
const studentView = async (conn, id) => {
  const k = await cases(conn).where('k.id', id).first();
  return {
    id: k.id, reference: k.reference, kind: k.kind, status: k.status, subject: k.subject_name, grounds: k.grounds, openedAt: k.opened_at, outcome: k.outcome, remedy: k.remedy, decisionNote: k.decision_note, decidedAt: k.decided_at,
    events: (await events(conn, id, false)).map((v) => ({ id: v.id, body: v.body, at: v.at, hasFile: v.has_file })),
  };
};
const staffView = async (conn, actor, id) => ({ ...out(await cases(conn).where('k.id', id).first()), events: outAll(await events(conn, id, true)) });

const readable = async (conn, actor, id) => {
  const k = await cases(conn).where('k.id', id).first();
  if (k?.person_id === actor.personId) return { k, own: true };
  if (!k || !(await staffCan(conn, actor, k)) || await conflicted(conn, actor, k)) throw new HttpError(404, 'Case not found');
  return { k, own: false };
};
export const getCase = async (actor, id) => {
  const { own } = await readable(db, actor, id);
  if (!own) await audit(db, actor, 'academic_case.viewed', 'academic_case', id);
  return own ? studentView(db, id) : staffView(db, actor, id);
};
export const myCases = async (actor) => {
  const s = await ownStudent(actor);
  return Promise.all((await cases().where('k.student_id', s.id)).map((k) => studentView(db, k.id)));
};
export const listCases = async (actor, { kind, status }) => {
  const rows = await cases().modify((q) => { if (kind) q.where('k.kind', kind); if (status) q.where('k.status', status); }).limit(1000);
  const ok = await Promise.all(rows.map(async (k) => (await staffCan(db, actor, k)) && !(await conflicted(db, actor, k))));
  return outAll(rows.filter((_, i) => ok[i]).map(({ person_id, ...k }) => k));
};
export const caseFile = async (actor, id, eventId) => {
  const { own } = await readable(db, actor, id);
  const v = await db('academic_case_events').where({ id: eventId, case_id: id }).whereNotNull('file_id').modify((q) => { if (own) q.where({ visible_to_student: true }); }).first();
  if (!v) throw new HttpError(404, 'File not found');
  await audit(db, actor, 'academic_case.file_opened', 'academic_case', id, { after: { eventId } });
  return v.file_id;
};
