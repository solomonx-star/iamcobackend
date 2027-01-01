// Results as the template's screens read them. Marks themselves live in the gradebook.
import db from '../config/db.js';
import HttpError from '../utils/httpError.js';
import { can } from './access.service.js';
import { applyEntered, gradebookForSubject, loadGradebook, requestMarkChange, scopeOf } from './gradebook.service.js';

const resultQuery = (conn = db) => conn('results as r').join('gradebooks as g', 'g.id', 'r.gradebook_id').join('students as s', 's.id', 'r.student_id').join('persons as p', 'p.id', 's.person_id')
  .join('subjects as sub', 'sub.id', 'r.subject_id').join('class_groups as c', 'c.id', 'r.class_id').leftJoin('academic_terms as t', 't.id', 'r.term_id')
  .select('r.*', 'g.status as gradebook_status', 'g.kind', 's.student_number', 'sub.name as subject_name', 'sub.code as subject_code', 'sub.total_marks', 'c.name as class_name', 't.name as term_name',
    conn.raw("p.first_name || ' ' || p.last_name as student_name")).orderBy(['p.last_name', 'p.first_name', 'sub.name', 'r.attempt']);
const view = (r) => ({
  _id: r.id, gradebookId: r.gradebook_id, student: { _id: r.student_id, fullName: r.student_name, studentProfile: { registrationNumber: r.student_number } },
  subject: { _id: r.subject_id, name: r.subject_name, code: r.subject_code, totalMarks: r.total_marks }, class: { _id: r.class_id, name: r.class_name },
  term: r.term_id ? { _id: r.term_id, name: r.term_name } : null, marksObtained: r.marks_obtained, totalScore: r.marks_obtained, percent: r.percent, grade: r.grade,
  gradePoint: r.grade_point, passed: r.passed, attempt: r.attempt, isResit: r.kind === 'resit', complete: r.complete, status: r.gradebook_status, withheld: Boolean(r.withheld_at),
  isPublished: Boolean(r.published_at), publishedAt: r.published_at, createdAt: r.created_at, updatedAt: r.updated_at,
});
// A student is told a result is on hold, and nothing about it.
const studentViewOf = (r) => {
  const v = view(r);
  if (v.withheld) for (const k of ['marksObtained', 'totalScore', 'percent', 'grade', 'gradePoint', 'passed']) v[k] = null;
  return v;
};

export const assignMarks = (actor, b) => db.transaction(async (trx) => {
  const id = await gradebookForSubject(trx, actor, b.subjectId, b.termId);
  await trx('gradebooks').where({ id }).forUpdate().first('id');
  const g = await loadGradebook(trx, id);
  if (b.classId && b.classId !== g.class_id) throw new HttpError(404, 'Subject not found in this class');
  if (g.status !== 'open') throw new HttpError(409, 'These marks have been submitted. Request a change instead');
  const components = await trx('gradebook_components').where({ gradebook_id: id });
  if (components.length !== 1) throw new HttpError(409, 'This subject has an assessment plan. Enter its marks in the gradebook');
  await applyEntered(trx, actor, g, [{ componentId: components[0].id, studentId: b.studentId, score: b.marksObtained }]);
  return view(await resultQuery(trx).where({ 'r.gradebook_id': id, 'r.student_id': b.studentId }).first());
});

export const resultsOf = async (actor, { classId, subjectId, termId }) => {
  const s = subjectId && await db('subjects').where({ id: subjectId }).first();
  if (subjectId && !s) throw new HttpError(404, 'Subject not found');
  const id = s?.class_id ?? classId;
  const c = await db('class_groups as c').leftJoin('cohorts as co', 'co.id', 'c.cohort_id').leftJoin('intakes as i', 'i.id', 'co.intake_id').leftJoin('programmes as pr', 'pr.id', 'i.programme_id')
    .where('c.id', id).first('c.*', 'i.campus_id', 'i.programme_id', 'pr.department_id');
  if (!c) throw new HttpError(404, 'Class not found');
  const allowed = s?.lecturer_id === actor.id || c.lecturer_id === actor.id || ['results.enter', 'results.moderate', 'results.approve', 'results.publish', 'classes.read'].some((p) => can(actor, p, scopeOf(c)));
  if (!allowed) throw new HttpError(403, 'Access denied');
  const q = resultQuery().where('r.class_id', c.id);
  if (s) q.where('r.subject_id', s.id);
  if (termId) q.where('r.term_id', termId);
  return (await q).map(view);
};
export const publishStatus = async (actor, { classId, termId }) => {
  const list = await resultsOf(actor, { classId, termId });
  const published = list.filter((r) => r.isPublished).length;
  return { total: list.length, published, unpublished: list.length - published, readyToPublish: list.filter((r) => r.status === 'approved' && !r.isPublished).length };
};
export const myResults = async (studentId, { classId, termId }) => {
  const q = resultQuery().where('r.student_id', studentId).whereNotNull('r.published_at');
  if (classId) q.where('r.class_id', classId);
  if (termId) q.where('r.term_id', termId);
  return (await q).map(studentViewOf);
};

// A shortcut for subjects with one component. Others go through the gradebook, naming the component.
export const requestResultChange = async (actor, id, { marksObtained, ...rest }, file) => {
  const r = await db('results').where({ id }).first();
  if (!r) throw new HttpError(404, 'Result not found');
  const components = await db('gradebook_components').where({ gradebook_id: r.gradebook_id });
  if (components.length !== 1) throw new HttpError(409, 'This subject has several components. Request the change in its gradebook');
  return requestMarkChange(actor, r.gradebook_id, { ...rest, studentId: r.student_id, marks: [{ componentId: components[0].id, score: marksObtained }] }, file);
};
