// Who may do what in a subject. Every teaching and learning service goes through here.
import db from '../config/db.js';
import HttpError from '../utils/httpError.js';
import { can } from './access.service.js';
import { notify, notifyPerson } from './notification.service.js';

export const TIME_ZONE = 'Africa/Freetown';
export const personName = (alias = 'p') => `${alias}.first_name || ' ' || ${alias}.last_name`;

// A linked course offering decides the campus. Otherwise it comes from the class's cohort.
export const subjectBase = (conn = db) => conn('subjects as s').join('class_groups as c', 'c.id', 's.class_id')
  .leftJoin('course_offerings as o', 'o.id', 's.offering_id').leftJoin('cohorts as co', (j) => j.on('co.id', conn.raw('coalesce(o.cohort_id, c.cohort_id)')))
  .leftJoin('intakes as i', 'i.id', 'co.intake_id').leftJoin('programmes as pr', 'pr.id', 'i.programme_id')
  .select('s.*', 'c.name as class_name', 'c.lecturer_id as class_lecturer_id', 'o.term_id', 'o.course_id', 'co.id as cohort_id', 'i.programme_id', 'pr.department_id',
    conn.raw('coalesce(o.campus_id, i.campus_id) as campus_id'));
// Column names for scopeQuery, matching subjectBase.
export const SUBJECT_SCOPE = { campusId: db.raw('coalesce(o.campus_id, i.campus_id)'), departmentId: 'pr.department_id', programmeId: 'i.programme_id', cohortId: 'co.id' };
export const scopeOfSubject = (s) => ({ campusId: s.campus_id, departmentId: s.department_id, programmeId: s.programme_id, cohortId: s.cohort_id });

export const loadSubject = async (conn, id) => {
  const s = await subjectBase(conn).where('s.id', id).first();
  if (!s) throw new HttpError(404, 'Subject not found');
  return s;
};

export const teachesSubject = async (conn, actor, subjectId) => Boolean(await conn('teaching_allocations')
  .where({ subject_id: subjectId, lecturer_id: actor.id }).whereNull('ended_at').first('id'));
export const learnerId = async (conn, actor, subjectId) => (await conn('subject_learners as l').join('students as st', 'st.id', 'l.student_id')
  .where({ 'l.subject_id': subjectId, 'st.person_id': actor.personId }).first('st.id'))?.id;

// What the signed-in person is in this subject: a teacher, a learner, or staff who may look.
export const enterSubject = async (conn, actor, subjectId) => {
  const subject = await loadSubject(conn, subjectId);
  const teacher = await teachesSubject(conn, actor, subjectId);
  const studentId = teacher ? undefined : await learnerId(conn, actor, subjectId);
  const reader = teacher || subject.class_lecturer_id === actor.id || can(actor, 'classes.read', scopeOfSubject(subject));
  if (!reader && !studentId) throw new HttpError(403, 'Access denied');
  return { subject, teacher, studentId, reader };
};
export const enterAsTeacher = async (conn, actor, subjectId) => {
  const s = await loadSubject(conn, subjectId);
  if (!(await teachesSubject(conn, actor, subjectId))) throw new HttpError(403, 'Only a lecturer of this subject can do this');
  return s;
};
export const enterAsReader = async (conn, actor, subjectId) => {
  const r = await enterSubject(conn, actor, subjectId);
  if (!r.reader) throw new HttpError(403, 'Access denied');
  return r.subject;
};
export const enterAsLearner = async (conn, actor, subjectId) => {
  const id = await learnerId(conn, actor, subjectId);
  if (!id) throw new HttpError(403, 'Only students of this subject can do this');
  return id;
};

export const learnersOf = (conn, subjectId) => conn('subject_learners as l').join('students as st', 'st.id', 'l.student_id').join('persons as p', 'p.id', 'st.person_id')
  .where('l.subject_id', subjectId).orderBy(['p.last_name', 'p.first_name'])
  .select('st.id', 'st.student_number', 'st.person_id', conn.raw(`${personName()} as name`));
export const assertLearner = async (conn, subjectId, studentId) => {
  if (!(await conn('subject_learners').where({ subject_id: subjectId, student_id: studentId }).first('student_id'))) throw new HttpError(404, 'That student is not in this subject');
};

const ACADEMIC = { category: 'academic' };
export const tellLearners = async (trx, subjectId, ...message) => {
  for (const l of await learnersOf(trx, subjectId)) await notifyPerson(trx, l.person_id, ...message, ACADEMIC);
};
export const tellStudent = async (trx, studentId, ...message) => {
  const s = await trx('students').where({ id: studentId }).first('person_id');
  await notifyPerson(trx, s.person_id, ...message, ACADEMIC);
};
export const tellUser = (trx, userId, ...message) => notify(trx, userId, ...message, ACADEMIC);
export const tellTeachers = async (trx, subjectId, ...message) => {
  for (const id of await trx('teaching_allocations').where({ subject_id: subjectId }).whereNull('ended_at').pluck('lecturer_id')) await tellUser(trx, id, ...message);
};

// "Mon 5 Jan, 09:00" in Freetown time, for messages.
export const when = (d) => new Intl.DateTimeFormat('en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: TIME_ZONE }).format(new Date(d));
export const localDate = (d = new Date()) => new Intl.DateTimeFormat('en-CA', { timeZone: TIME_ZONE }).format(new Date(d));
