// Results from before this system. The grade is kept as it was given; nothing is worked out again under today's rules.
import db from '../config/db.js';
import { assertCan } from '../services/access.service.js';
import { registerApproval, requestApproval } from '../services/approval.service.js';
import { audit } from '../services/audit.service.js';
import { registerPersonalData } from '../services/privacy.service.js';
import HttpError from '../utils/httpError.js';
import { paginate } from '../utils/rows.js';
import { byKey, readAmount, readYes, registerImport, studentsByNumber, USED } from './engine.js';

const key = (...parts) => parts.join('|').toLowerCase();
const number = (r, c, max, errors) => {
  if (!r[c]) return null;
  const v = readAmount(r[c]);
  if (v === null || v < 0 || v > max) errors.push(`${c} must be a number from 0 to ${max}`);
  return v;
};

registerImport('grades', {
  manage: 'results.enter', approve: 'results.approve', max: 5000,
  columns: {
    studentNumber: { required: true, help: 'The student number in this system' },
    programmeCode: { help: 'Needed only when the student has been on more than one programme' },
    courseCode: { required: true, help: 'The course code in this system' },
    academicYear: { required: true, help: 'The name of the academic year as set up here, for example 2025/2026' },
    term: { required: true, help: 'The name of the term as set up here' },
    grade: { required: true, help: 'The grade as it was given' },
    passed: { required: true, help: 'yes or no, as decided at the time' },
    percent: { help: 'Final percentage, when the old record has one' },
    gradePoint: { help: 'Grade point, when the old record has one' },
    credits: { help: 'Credits, when they differ from the curriculum' },
    attempt: { help: '1 for the first attempt, 2 for a resit. Blank means 1' },
    sourceReference: { help: 'Where the result is in the old records, for example a mark sheet' },
  },
  context: async (conn, rows) => {
    const students = await studentsByNumber(conn, rows);
    const enrolments = await conn('enrolments as e').join('programmes as p', 'p.id', 'e.programme_id').whereIn('e.student_id', [...students.values()].map((s) => s.id))
      .select('e.id', 'e.student_id', 'e.curriculum_version_id', 'p.code');
    const ids = enrolments.map((e) => e.id);
    const held = await conn('prior_results').whereIn('enrolment_id', ids).whereNull('withdrawn_at').select('enrolment_id', 'course_id', 'term_id', 'attempt');
    const here = await conn('results as r').join('subjects as s', 's.id', 'r.subject_id').join('course_offerings as o', 'o.id', 's.offering_id').whereIn('r.enrolment_id', ids).select('r.enrolment_id', 'o.course_id', 'r.term_id', 'r.attempt');
    const planned = await conn('curriculum_courses').whereIn('curriculum_version_id', [...new Set(enrolments.map((e) => e.curriculum_version_id))]).select('curriculum_version_id', 'course_id');
    return {
      students, enrolments, courses: byKey(await conn('courses').select('id', 'code'), (c) => c.code),
      terms: byKey(await conn('academic_terms as t').join('academic_years as y', 'y.id', 't.academic_year_id').select('t.id', 't.name', 'y.name as year', 't.starts_on'), (t) => key(t.year, t.name)),
      held: new Set([...held, ...here].map((h) => key(h.enrolment_id, h.course_id, h.term_id, h.attempt))), planned: new Set(planned.map((p) => key(p.curriculum_version_id, p.course_id))),
    };
  },
  check: (ctx, r, { errors, warnings, once }) => {
    const student = ctx.students.get(r.studentNumber.toLowerCase());
    if (r.studentNumber && !student) errors.push(`student ${r.studentNumber} does not exist`);
    const own = student ? ctx.enrolments.filter((e) => e.student_id === student.id && (!r.programmeCode || e.code.toLowerCase() === r.programmeCode.toLowerCase())) : [];
    if (student && !own.length) errors.push(r.programmeCode ? `the student was never on programme ${r.programmeCode}` : 'the student has no enrolment');
    if (own.length > 1) errors.push(r.programmeCode ? 'the student was on this programme more than once. Enter this result by hand' : 'the student has more than one programme. Give programmeCode');
    const course = ctx.courses.get(r.courseCode.toLowerCase());
    if (r.courseCode && !course) errors.push(`course ${r.courseCode} does not exist`);
    const term = ctx.terms.get(key(r.academicYear, r.term));
    if (r.academicYear && r.term && !term) errors.push(`term ${r.term} of ${r.academicYear} is not set up`);
    if (term && term.starts_on > new Date().toISOString().slice(0, 10)) errors.push('the term has not started');
    const passed = readYes(r.passed);
    if (r.passed && passed === null) errors.push('passed must be yes or no');
    const attempt = r.attempt ? Number(r.attempt) : 1;
    if (!Number.isInteger(attempt) || attempt < 1 || attempt > 20) errors.push('attempt must be a whole number from 1');
    const values = { percent: number(r, 'percent', 100, errors), grade_point: number(r, 'gradePoint', 20, errors), credits: number(r, 'credits', 500, errors) };
    if (values.percent === null && values.grade_point === null) warnings.push('there is no percent or gradePoint, so this result does not count in averages');
    once([r.studentNumber, r.programmeCode, r.courseCode, r.academicYear, r.term, attempt]);
    const e = own.length === 1 ? own[0] : null;
    if (e && course && term && ctx.held.has(key(e.id, course.id, term.id, attempt))) errors.push('this result is already recorded');
    if (e && course && !ctx.planned.has(key(e.curriculum_version_id, course.id))) warnings.push("the course is not in this student's curriculum");
    return { enrolment_id: e?.id, course_id: course?.id, term_id: term?.id, attempt, grade: r.grade, passed, ...values, source_reference: r.sourceReference || null };
  },
  totals: (items) => ({ rows: items.length, students: new Set(items.map((i) => i.resolved.enrolment_id)).size, passed: items.filter((i) => i.resolved.passed).length, failed: items.filter((i) => !i.resolved.passed).length }),
  load: async (trx, actor, batch, items) => (await trx.batchInsert('prior_results', items.map((i) => ({ ...i.resolved, import_batch_id: batch.id })), 500).returning('id')).map((r) => r.id),
  undo: async (trx, actor, batch) => {
    const mine = trx('prior_results').where({ import_batch_id: batch.id }).select('enrolment_id');
    const used = await trx('academic_documents').whereIn('enrolment_id', mine.clone()).where('issued_at', '>=', batch.committed_at).first('id')
      ?? await trx('board_decisions as d').join('exam_boards as b', 'b.id', 'd.board_id').whereIn('d.enrolment_id', mine.clone()).where('b.confirmed_at', '>=', batch.committed_at).first('d.board_id')
      ?? await trx('prior_results').where({ import_batch_id: batch.id }).whereNotNull('withdrawn_at').first('id');
    if (used) throw new HttpError(409, USED);
    await trx('prior_results').where({ import_batch_id: batch.id }).del();
  },
});

// ---- One wrong result ----

const priorResults = (conn = db) => conn('prior_results as r').join('enrolments as e', 'e.id', 'r.enrolment_id').join('students as s', 's.id', 'e.student_id').join('persons as p', 'p.id', 's.person_id')
  .join('courses as c', 'c.id', 'r.course_id').join('academic_terms as t', 't.id', 'r.term_id').join('academic_years as y', 'y.id', 't.academic_year_id')
  .select('r.*', 's.id as student_id', 's.student_number', 'c.code as course_code', 'c.title as course_title', 't.name as term_name', 'y.name as academic_year_name', conn.raw("p.first_name || ' ' || p.last_name as student_name"));
export const listPriorResults = (actor, f) => {
  assertCan(actor, 'results.enter', {});
  const q = priorResults();
  if (f.studentId) q.where('s.id', f.studentId);
  if (f.batchId) q.where('r.import_batch_id', f.batchId);
  return paginate(q, f, ['s.student_number', 't.starts_on', 'c.code', 'r.id']);
};
// A wrong result is withdrawn with approval. The right one is then imported.
export const requestWithdrawal = (actor, id, reason) => db.transaction(async (trx) => {
  assertCan(actor, 'results.enter', {});
  const r = await priorResults(trx).where('r.id', id).first();
  if (!r) throw new HttpError(404, 'Result not found');
  if (r.withdrawn_at) throw new HttpError(409, 'This result is already withdrawn');
  return requestApproval(trx, actor, { kind: 'prior_result.withdraw', entityType: 'prior_result', entityId: id, reason, payload: { studentNumber: r.student_number, course: r.course_code, term: r.term_name, academicYear: r.academic_year_name, grade: r.grade } });
});
registerApproval('prior_result.withdraw', {
  permission: 'results.approve',
  apply: async (trx, r, actor) => {
    const [row] = await trx('prior_results').where({ id: r.entity_id }).whereNull('withdrawn_at').update({ withdrawn_at: trx.fn.now(), withdrawal_approval_id: r.id }).returning('id');
    if (!row) throw new HttpError(409, 'This result is no longer there to withdraw');
    await audit(trx, actor, 'prior_result.withdrawn', 'prior_result', r.entity_id, { after: { ...r.payload, reason: r.reason } });
  },
});
registerPersonalData('resultsBeforeThisSystem', (c, s) => s.studentId && priorResults(c).where('s.id', s.studentId).whereNull('r.withdrawn_at').clearSelect().select('c.code as course', 'y.name as academic_year', 't.name as term', 'r.percent', 'r.grade', 'r.passed', 'r.attempt'));
