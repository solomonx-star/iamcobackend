// Practical hours, placements, competencies and capstones that a curriculum asks for, and each student's progress through them.
import db from '../config/db.js';
import HttpError from '../utils/httpError.js';
import { out, outAll } from '../utils/rows.js';
import { assertCan, can } from './access.service.js';
import { audit } from './audit.service.js';
import { curriculumScope } from './catalogue.service.js';
import { scopeOfEnrolment } from './student.service.js';
import { localDate } from './subjectAccess.service.js';

export const listRequirements = async (curriculumId) => outAll(await db('curriculum_requirements as r').leftJoin('courses as c', 'c.id', 'r.course_id').where('r.curriculum_version_id', curriculumId)
  .orderBy('r.position').select('r.*', 'c.code as course_code', 'c.title as course_title'));
export const setRequirements = async (actor, curriculumId, list) => {
  await db.transaction(async (trx) => {
    const v = await trx('curriculum_versions').where({ id: curriculumId }).forUpdate().first();
    if (!v) throw new HttpError(404, 'Curriculum not found');
    assertCan(actor, 'catalogue.manage', await curriculumScope(trx, v.programme_id));
    if (v.status !== 'draft') throw new HttpError(409, 'Only a draft curriculum can be changed. Create a new version instead');
    const courses = await trx('curriculum_courses').where({ curriculum_version_id: curriculumId }).pluck('course_id');
    if (list.some((r) => r.courseId && !courses.includes(r.courseId))) throw new HttpError(400, 'A course is not in this curriculum');
    if (list.some((r) => ['practical_hours', 'internship', 'industrial_attachment'].includes(r.kind) && !r.hoursRequired)) throw new HttpError(400, 'Practical hours and placements need hoursRequired');
    await trx('curriculum_requirements').where({ curriculum_version_id: curriculumId }).del();
    if (list.length) await trx('curriculum_requirements').insert(list.map((r, i) => ({
      curriculum_version_id: curriculumId, course_id: r.courseId ?? null, kind: r.kind, title: r.title, description: r.description ?? null, hours_required: r.hoursRequired ?? null, is_required: r.isRequired ?? true, position: i + 1,
    })));
    await audit(trx, actor, 'curriculum.requirements_set', 'curriculum', curriculumId, { after: list });
  });
  return listRequirements(curriculumId);
};

const loadEnrolment = async (conn, id) => {
  const e = await conn('enrolments as e').join('programmes as pr', 'pr.id', 'e.programme_id').join('students as st', 'st.id', 'e.student_id').where('e.id', id).first('e.*', 'pr.department_id', 'st.person_id');
  if (!e) throw new HttpError(404, 'Enrolment not found');
  return e;
};
// A lecturer may record for students they teach. If the requirement names a course, it must be that course.
const teaches = async (conn, actor, e, courseId) => Boolean(await conn('teaching_allocations as a').join('subjects as s', 's.id', 'a.subject_id').join('subject_learners as l', 'l.subject_id', 's.id')
  .leftJoin('course_offerings as o', 'o.id', 's.offering_id').where({ 'a.lecturer_id': actor.id, 'l.student_id': e.student_id }).whereNull('a.ended_at')
  .modify((q) => { if (courseId) q.where('o.course_id', courseId); }).first('a.id'));

export const practicalProgress = async (actor, enrolmentId) => {
  const e = await loadEnrolment(db, enrolmentId);
  if (e.person_id !== actor.personId && !['students.read', 'competencies.record'].some((p) => can(actor, p, scopeOfEnrolment(e))) && !(await teaches(db, actor, e))) throw new HttpError(403, 'Access denied');
  const records = await db('requirement_records').where({ enrolment_id: enrolmentId }).whereNull('voided_at').orderBy(['done_on', 'created_at']);
  const requirements = (await listRequirements(e.curriculum_version_id)).map((r) => {
    const mine = records.filter((x) => x.requirement_id === r.id);
    const hoursDone = Math.round(mine.reduce((t, x) => t + x.hours, 0) * 10) / 10;
    const outcome = mine.filter((x) => x.outcome !== 'hours').at(-1)?.outcome ?? null;
    // Hours alone finish an hours requirement. Skills and capstones also need someone to confirm them.
    const needsSignOff = ['competency', 'capstone'].includes(r.kind) || !r.hoursRequired;
    return { ...r, hoursDone, outcome, complete: (!r.hoursRequired || hoursDone >= r.hoursRequired) && (needsSignOff ? outcome === 'achieved' : outcome !== 'not_yet'), records: outAll(mine) };
  });
  return { enrolmentId, complete: requirements.every((r) => r.complete || !r.isRequired), requirements };
};
export const recordPractical = (actor, enrolmentId, b) => db.transaction(async (trx) => {
  const e = await loadEnrolment(trx, enrolmentId);
  const r = await trx('curriculum_requirements').where({ id: b.requirementId, curriculum_version_id: e.curriculum_version_id }).first();
  if (!r) throw new HttpError(404, "That requirement is not in this student's curriculum");
  if (e.person_id === actor.personId || (!can(actor, 'competencies.record', scopeOfEnrolment(e)) && !(await teaches(trx, actor, e, r.course_id)))) throw new HttpError(403, 'Access denied');
  if (b.doneOn > localDate()) throw new HttpError(400, 'The date cannot be in the future');
  if (b.outcome === 'hours' && !b.hours) throw new HttpError(400, 'Give the hours');
  const [row] = await trx('requirement_records').insert({ enrolment_id: enrolmentId, requirement_id: r.id, done_on: b.doneOn, hours: b.hours ?? 0, outcome: b.outcome, note: b.note ?? null, recorded_by: actor.id }).returning('*');
  await audit(trx, actor, 'practical.recorded', 'enrolment', enrolmentId, { after: b });
  return out(row);
});
export const voidPractical = (actor, id, reason) => db.transaction(async (trx) => {
  const x = await trx('requirement_records').where({ id }).whereNull('voided_at').forUpdate().first();
  if (!x) throw new HttpError(404, 'Record not found');
  if (x.recorded_by !== actor.id) assertCan(actor, 'competencies.record', scopeOfEnrolment(await loadEnrolment(trx, x.enrolment_id)));
  await trx('requirement_records').where({ id }).update({ voided_at: trx.fn.now(), voided_by: actor.id, void_reason: reason });
  await audit(trx, actor, 'practical.voided', 'enrolment', x.enrolment_id, { after: { id, reason } });
});
