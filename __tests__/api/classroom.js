// A class with two subjects, a lecturer and some students, for the teaching and learning tests.
import { db, makeIntake, makeUser, on, api, at, expectOk } from './helpers.js';

export const makeStudent = async (lastName) => {
  const u = await makeUser({ portalRole: 'student', lastName });
  const [s] = await db('students').insert({ person_id: u.personId, student_number: `S-${u.email}` }).returning('id');
  return { ...u, studentId: s.id };
};
export const makeClassroom = async ({ students = 3, subjects = ['Accounting', 'Economics'] } = {}) => {
  const base = await makeIntake();
  const registrar = await makeUser({ role: 'registrar' });
  const lecturer = await makeUser({ portalRole: 'lecturer', lastName: 'Lead' });
  const other = await makeUser({ portalRole: 'lecturer', lastName: 'Other' });
  const [cohort] = await db('cohorts').insert({ intake_id: base.intake.id, code: `CO-${base.intake.code}`, name: 'Cohort' }).returning('*');
  const classId = expectOk(await api(registrar).post('/class/create-class', { name: `Class ${base.intake.code}`, lecturerId: lecturer.id, cohortId: cohort.id }))._id;
  const ids = [];
  for (const name of subjects) ids.push(expectOk(await api(registrar).post('/subject/create-subject', { name, classId, lecturerId: lecturer.id }))._id);
  const learners = [];
  for (let i = 0; i < students; i += 1) learners.push(await makeStudent(`Learner${i}`));
  await db('class_members').insert(learners.map((l) => ({ class_id: classId, student_id: l.studentId })));
  return { ...base, registrar, lecturer, other, cohort, classId, subjectId: ids[0], secondId: ids[1], learners };
};
// Registers a student for an offering of the first course in the intake's curriculum.
export const makeOffering = async ({ campus, courses, cohort, intake, curriculum, programme }, learners = [], pattern = []) => {
  const [year] = await db('academic_years').insert({ name: `Y${Math.random()}`, starts_on: on(-30), ends_on: on(300) }).returning('id');
  const [term] = await db('academic_terms').insert({ academic_year_id: year.id, name: 'One', starts_on: on(1), ends_on: on(28), registration_opens_at: at(-30), registration_closes_at: at(10), add_drop_closes_at: at(20) }).returning('*');
  const [offering] = await db('course_offerings').insert({ course_id: courses[0].id, term_id: term.id, campus_id: campus.id, cohort_id: cohort.id }).returning('*');
  if (pattern.length) await db('offering_meetings').insert(pattern.map((m) => ({ offering_id: offering.id, ...m })));
  const enrolments = [];
  for (const l of learners) {
    const [e] = await db('enrolments').insert({ student_id: l.studentId, programme_id: programme.id, intake_id: intake.id, cohort_id: cohort.id, campus_id: campus.id, curriculum_version_id: curriculum.id, delivery_mode: 'in_person', started_on: on(-10) }).returning('id');
    await db('course_registrations').insert({ enrolment_id: e.id, offering_id: offering.id, course_id: courses[0].id, term_id: term.id, credits: 3, registered_by: l.id });
    enrolments.push(e.id);
  }
  return { term, offering, enrolments };
};
