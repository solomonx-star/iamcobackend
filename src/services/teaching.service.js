import db from '../config/db.js';
import HttpError from '../utils/httpError.js';
import { out, pick } from '../utils/rows.js';
import { assertCan, can } from './access.service.js';
import { registerApproval, requestApproval } from './approval.service.js';
import { audit } from './audit.service.js';
import { notifyPerson } from './notification.service.js';
import { assertLecturer, ownStudent, studentBrief, studentQuery, studentView } from './people.service.js';
import { getSetting } from './settings.service.js';

// ---- Classes ----

const classQuery = (conn = db) => conn('class_groups as c').join('users as u', 'u.id', 'c.lecturer_id').join('persons as p', 'p.id', 'u.person_id')
  .leftJoin('cohorts as co', 'co.id', 'c.cohort_id').leftJoin('intakes as i', 'i.id', 'co.intake_id').leftJoin('programmes as pr', 'pr.id', 'i.programme_id')
  .select('c.*', 'u.email as lecturer_email', 'i.campus_id', 'i.programme_id', 'pr.department_id', conn.raw("p.first_name || ' ' || p.last_name as lecturer_name"))
  .orderBy('c.name');
// A class without a cohort belongs to no campus or programme, so only College-wide staff can manage it.
const scopeOfClass = (c) => ({ campusId: c.campus_id, departmentId: c.department_id, programmeId: c.programme_id, cohortId: c.cohort_id });
const classScopeFromCohort = async (trx, cohortId) => {
  if (!cohortId) return {};
  const c = await trx('cohorts as co').join('intakes as i', 'i.id', 'co.intake_id').join('programmes as pr', 'pr.id', 'i.programme_id').where('co.id', cohortId)
    .first('i.campus_id', 'i.programme_id', 'pr.department_id', 'co.id as cohort_id');
  if (!c) throw new HttpError(404, 'Cohort not found');
  return scopeOfClass(c);
};

const loadClass = async (conn, id) => {
  const c = await classQuery(conn).where('c.id', id).first();
  if (!c) throw new HttpError(404, 'Class not found');
  return c;
};
const teaches = async (conn, actor, c) => c.lecturer_id === actor.id
  || Boolean(await conn('subjects').where({ class_id: c.id, lecturer_id: actor.id }).first('id'));
const assertClassReader = async (conn, actor, c) => {
  if (!can(actor, 'classes.read', scopeOfClass(c)) && !(await teaches(conn, actor, c))) throw new HttpError(403, 'Access denied');
};

// Adds students and subjects to a list of classes with two queries, however many classes there are.
const withMembers = async (classes) => {
  const ids = classes.map((c) => c.id);
  const members = await studentQuery().join('class_members as m', 'm.student_id', 's.id').whereIn('m.class_id', ids).whereNull('m.left_at')
    .select('m.class_id as member_of').orderBy(['p.last_name', 'p.first_name']);
  const subjects = await db('subjects').whereIn('class_id', ids).orderBy('name');
  return classes.map((c) => {
    const mine = members.filter((m) => m.member_of === c.id);
    const subs = subjects.filter((s) => s.class_id === c.id);
    const count = (g) => mine.filter((m) => m.gender?.toLowerCase() === g).length;
    return {
      _id: c.id, id: c.id, name: c.name, cohortId: c.cohort_id, lecturer: { _id: c.lecturer_id, fullName: c.lecturer_name, email: c.lecturer_email },
      students: mine.map(studentBrief), subjects: subs.map((s) => ({ _id: s.id, id: s.id, name: s.name, code: s.code, totalMarks: s.total_marks })),
      totalStudents: mine.length, totalMale: count('male'), totalFemale: count('female'), totalSubjects: subs.length, createdAt: c.created_at, updatedAt: c.updated_at,
    };
  });
};

export const listClasses = async (actor) => withMembers((await classQuery()).filter((c) => can(actor, 'classes.read', scopeOfClass(c))));
export const lecturerClasses = async (lecturerId) => withMembers(await classQuery()
  .where((q) => q.where('c.lecturer_id', lecturerId).orWhereIn('c.id', db('subjects').where({ lecturer_id: lecturerId }).select('class_id'))));
export const studentClasses = async (studentId) => (await classQuery()
  .whereIn('c.id', db('class_members').where({ student_id: studentId }).whereNull('left_at').select('class_id')))
  .map((c) => ({ _id: c.id, name: c.name, lecturer: { _id: c.lecturer_id, fullName: c.lecturer_name } }));

export const getClass = async (actor, id) => {
  const c = await loadClass(db, id);
  await assertClassReader(db, actor, c);
  return (await withMembers([c]))[0];
};
export const classStudents = async (actor, id) => {
  const c = await loadClass(db, id);
  await assertClassReader(db, actor, c);
  const rows = await studentQuery().join('class_members as m', 'm.student_id', 's.id').where('m.class_id', id).whereNull('m.left_at').orderBy(['p.last_name', 'p.first_name']);
  return { class: { _id: c.id, name: c.name }, students: rows.map((r) => ({ ...studentView(r), registrationNumber: r.student_number, gender: r.gender })) };
};

export const createClass = (actor, { name, lecturerId, cohortId }) => db.transaction(async (trx) => {
  assertCan(actor, 'classes.manage', await classScopeFromCohort(trx, cohortId));
  await assertLecturer(trx, lecturerId);
  const [c] = await trx('class_groups').insert({ name, lecturer_id: lecturerId, cohort_id: cohortId ?? null }).returning('*');
  await audit(trx, actor, 'class.created', 'class', c.id, { after: c });
  return c.id;
});
export const updateClass = (actor, id, body) => db.transaction(async (trx) => {
  const before = await loadClass(trx, id);
  assertCan(actor, 'classes.manage', scopeOfClass(before));
  const patch = pick(body, ['name', 'lecturerId']);
  if (!Object.keys(patch).length) throw new HttpError(400, 'Nothing to update');
  if (patch.lecturer_id) await assertLecturer(trx, patch.lecturer_id);
  await trx('class_groups').where({ id }).update(patch);
  await audit(trx, actor, 'class.updated', 'class', id, { before: { name: before.name, lecturerId: before.lecturer_id }, after: body });
});
export const addStudent = (actor, { classId, studentId }) => db.transaction(async (trx) => {
  assertCan(actor, 'classes.manage', scopeOfClass(await loadClass(trx, classId)));
  if (!(await trx('students').where({ id: studentId }).first('id'))) throw new HttpError(404, 'Student not found');
  if (await trx('class_members').where({ class_id: classId, student_id: studentId }).whereNull('left_at').first('id')) throw new HttpError(409, 'Student already in class');
  await trx('class_members').insert({ class_id: classId, student_id: studentId });
  await audit(trx, actor, 'class.student_added', 'class', classId, { after: { studentId } });
});
export const removeStudent = (actor, { classId, studentId }) => db.transaction(async (trx) => {
  assertCan(actor, 'classes.manage', scopeOfClass(await loadClass(trx, classId)));
  const n = await trx('class_members').where({ class_id: classId, student_id: studentId }).whereNull('left_at').update({ left_at: trx.fn.now() });
  if (!n) throw new HttpError(404, 'The student is not in this class');
  await audit(trx, actor, 'class.student_removed', 'class', classId, { before: { studentId } });
});

// ---- Subjects ----

const subjectQuery = (conn = db) => conn('subjects as s').join('class_groups as c', 'c.id', 's.class_id').leftJoin('users as u', 'u.id', 's.lecturer_id')
  .leftJoin('persons as p', 'p.id', 'u.person_id')
  .select('s.*', 'c.name as class_name', 'u.email as lecturer_email', conn.raw("p.first_name || ' ' || p.last_name as lecturer_name")).orderBy(['c.name', 's.name']);
const subjectView = (s) => ({
  _id: s.id, id: s.id, name: s.name, code: s.code, totalMarks: s.total_marks, class: { _id: s.class_id, name: s.class_name },
  lecturer: s.lecturer_id ? { _id: s.lecturer_id, fullName: s.lecturer_name, email: s.lecturer_email } : null, createdAt: s.created_at, updatedAt: s.updated_at,
});
const loadSubject = async (conn, id) => {
  const s = await subjectQuery(conn).where('s.id', id).first();
  if (!s) throw new HttpError(404, 'Subject not found');
  return s;
};

export const listSubjects = async (actor) => {
  const ids = (await classQuery()).filter((c) => can(actor, 'classes.read', scopeOfClass(c))).map((c) => c.id);
  return (await subjectQuery().whereIn('s.class_id', ids)).map(subjectView);
};
export const lecturerSubjects = async (id) => (await subjectQuery().where('s.lecturer_id', id)).map(subjectView);
export const studentSubjects = async (studentId) => (await subjectQuery()
  .whereIn('s.class_id', db('class_members').where({ student_id: studentId }).whereNull('left_at').select('class_id'))).map(subjectView);
export const getSubject = async (actor, id) => {
  const s = await loadSubject(db, id);
  await assertClassReader(db, actor, await loadClass(db, s.class_id));
  return subjectView(s);
};
export const createSubject = (actor, b) => db.transaction(async (trx) => {
  assertCan(actor, 'classes.manage', scopeOfClass(await loadClass(trx, b.classId)));
  if (b.lecturerId) await assertLecturer(trx, b.lecturerId);
  const [s] = await trx('subjects').insert({
    name: b.name, code: b.code || null, class_id: b.classId, lecturer_id: b.lecturerId || null, total_marks: b.totalMarks ?? 100,
  }).returning('*');
  await audit(trx, actor, 'subject.created', 'subject', s.id, { after: s });
  return subjectView(await loadSubject(trx, s.id));
});
export const assignSubjectLecturer = (actor, { subjectId, lecturerId }) => db.transaction(async (trx) => {
  const s = await loadSubject(trx, subjectId);
  assertCan(actor, 'classes.manage', scopeOfClass(await loadClass(trx, s.class_id)));
  await assertLecturer(trx, lecturerId);
  await trx('subjects').where({ id: subjectId }).update({ lecturer_id: lecturerId });
  await audit(trx, actor, 'subject.lecturer_assigned', 'subject', subjectId, { before: { lecturerId: s.lecturer_id }, after: { lecturerId } });
  return subjectView(await loadSubject(trx, subjectId));
});

// ---- Attendance ----

const ATTENDED = "('present','late','online')";
// Excused days count neither for nor against the student.
const COUNTS = `count(*) FILTER (WHERE a.status <> 'excused') AS total, count(*) FILTER (WHERE a.status IN ${ATTENDED}) AS present,
  count(*) FILTER (WHERE a.status = 'absent') AS absent, count(*) FILTER (WHERE a.status = 'late') AS late, count(*) FILTER (WHERE a.status = 'excused') AS excused`;
const percent = (r) => (r?.total ? Math.round((r.present / r.total) * 10000) / 100 : 0);
const records = (conn = db) => conn('attendance_records as a').join('attendance_registers as r', 'r.id', 'a.register_id');

const resolveClass = async (conn, { classId, subjectId }) => {
  const s = subjectId ? await loadSubject(conn, subjectId) : null;
  if (s && classId && s.class_id !== classId) throw new HttpError(400, 'That subject belongs to another class');
  if (!s && !classId) throw new HttpError(400, 'classId or subjectId required');
  return { c: await loadClass(conn, s?.class_id ?? classId), s };
};

export const markAttendance = (actor, body) => db.transaction(async (trx) => {
  const { c, s } = await resolveClass(trx, body);
  const allowed = can(actor, 'attendance.mark', scopeOfClass(c)) || (s ? s.lecturer_id === actor.id : false) || c.lecturer_id === actor.id;
  if (!allowed) throw new HttpError(403, 'You do not teach this class');
  if (body.date > new Date().toISOString().slice(0, 10)) throw new HttpError(400, 'Attendance cannot be marked for a future date');
  const ids = body.records.map((r) => r.studentId);
  if (new Set(ids).size !== ids.length) throw new HttpError(400, 'A student appears twice');
  const members = await trx('class_members').where({ class_id: c.id }).whereNull('left_at').whereIn('student_id', ids).pluck('student_id');
  if (members.length !== ids.length) throw new HttpError(400, 'One or more students are not in this class');
  if (await trx('attendance_registers').where({ class_id: c.id, subject_id: s?.id ?? null, date: body.date }).first('id')) {
    throw new HttpError(409, 'Attendance already marked for this date');
  }
  const [reg] = await trx('attendance_registers').insert({ class_id: c.id, subject_id: s?.id ?? null, date: body.date, marked_by: actor.id }).returning('*');
  await trx('attendance_records').insert(body.records.map((r) => ({ register_id: reg.id, student_id: r.studentId, status: r.status })));
  await audit(trx, actor, 'attendance.marked', 'attendance_register', reg.id, { after: { date: body.date, classId: c.id, records: body.records } });
  return { ...out(reg), records: body.records };
});

export const correctAttendance = (actor, registerId, { studentId, status, reason }) => db.transaction(async (trx) => {
  const reg = await trx('attendance_registers').where({ id: registerId }).forUpdate().first();
  if (!reg) throw new HttpError(404, 'Register not found');
  assertCan(actor, 'attendance.correct', scopeOfClass(await loadClass(trx, reg.class_id)));
  const before = await trx('attendance_records').where({ register_id: registerId, student_id: studentId }).first();
  if (!before) throw new HttpError(404, 'The student is not on this register');
  await trx('attendance_records').where({ register_id: registerId, student_id: studentId }).update({ status });
  await audit(trx, actor, 'attendance.corrected', 'attendance_register', registerId, { before: { studentId, status: before.status }, after: { studentId, status, reason } });
});

export const registers = async (actor, { classId, subjectId, date }) => {
  const { c, s } = await resolveClass(db, { classId, subjectId });
  await assertClassReader(db, actor, c);
  const q = db('attendance_registers').where({ class_id: c.id }).orderBy('date', 'desc').limit(200);
  if (s) q.where({ subject_id: s.id });
  if (date) q.where({ date });
  const regs = await q;
  const rows = await records().join('students as st', 'st.id', 'a.student_id').join('persons as p', 'p.id', 'st.person_id').whereIn('a.register_id', regs.map((r) => r.id))
    .select('a.register_id', 'a.status', 'st.id as student_id', db.raw("p.first_name || ' ' || p.last_name as name"));
  return regs.map((r) => ({
    ...out(r), class: { _id: c.id, name: c.name },
    records: rows.filter((x) => x.register_id === r.id).map((x) => ({ student: { _id: x.student_id, fullName: x.name }, status: x.status })),
  }));
};

export const myAttendance = async (studentId) => {
  const rows = await records().join('class_groups as c', 'c.id', 'r.class_id').leftJoin('subjects as s', 's.id', 'r.subject_id').where('a.student_id', studentId)
    .orderBy('r.date', 'desc').select('r.id', 'r.date', 'a.status', 'c.id as class_id', 'c.name as class_name', 's.id as subject_id', 's.name as subject_name');
  return rows.map((r) => ({
    _id: r.id, date: r.date, status: r.status, class: { _id: r.class_id, name: r.class_name }, subject: r.subject_id ? { _id: r.subject_id, name: r.subject_name } : null,
  }));
};
export const myAttendanceSummary = async (studentId) => (await records().join('class_groups as c', 'c.id', 'r.class_id').where('a.student_id', studentId)
  .groupBy('c.id', 'c.name').select('c.id', 'c.name', db.raw(COUNTS)))
  .map((r) => ({ _id: r.id, class: { name: r.name }, totalClasses: r.total, present: r.present, absent: r.absent, percentage: percent(r) }));

export const studentAttendance = async (actor, studentId) => {
  const own = await db('students').where({ id: studentId, person_id: actor.personId }).first('id');
  if (!own) {
    const classes = await classQuery().whereIn('c.id', db('class_members').where({ student_id: studentId }).select('class_id'));
    const checks = await Promise.all(classes.map(async (c) => can(actor, 'classes.read', scopeOfClass(c)) || teaches(db, actor, c)));
    if (!can(actor, 'classes.read') && !checks.some(Boolean)) throw new HttpError(403, 'Access denied');
  }
  const r = await records().where('a.student_id', studentId).select(db.raw(COUNTS)).first();
  return { ...r, percentage: percent(r) };
};

export const eligibility = async (studentId, ref) => {
  const threshold = await getSetting('attendance.exam_threshold');
  const q = records().where('a.student_id', studentId).where((w) => w.where('r.class_id', ref).orWhere('r.subject_id', ref));
  const percentage = percent(await q.select(db.raw(COUNTS)).first());
  return { percentage, threshold, eligible: percentage >= threshold };
};

export const attendanceAnalytics = async (actor, ref) => {
  const { c, s } = await resolveClass(db, ref);
  await assertClassReader(db, actor, c);
  const rows = await records().where('r.class_id', c.id).modify((q) => { if (s) q.where('r.subject_id', s.id); })
    .groupBy('r.date').orderBy('r.date').select('r.date', db.raw(COUNTS));
  return rows.map((r) => ({ _id: r.date, present: r.present, absent: r.absent }));
};
export const classReport = async (actor, { classId, from, to }) => {
  const c = await loadClass(db, classId);
  await assertClassReader(db, actor, c);
  const rows = await records().join('students as st', 'st.id', 'a.student_id').join('persons as p', 'p.id', 'st.person_id').where('r.class_id', classId)
    .modify((q) => { if (from) q.where('r.date', '>=', from); if (to) q.where('r.date', '<=', to); })
    .groupBy('st.id', 'p.id').orderBy(['p.last_name', 'p.first_name'])
    .select('st.id', 'st.student_number', db.raw("p.first_name || ' ' || p.last_name as name"), db.raw(COUNTS));
  return {
    class: { _id: c.id, name: c.name },
    report: rows.map((r) => ({
      _id: r.id, student: { _id: r.id, fullName: r.name, registrationNumber: r.student_number }, totalClasses: r.total, present: r.present, absent: r.absent, percentage: percent(r),
    })),
  };
};

// ---- Assignments and submissions ----

const assignmentQuery = (conn = db) => conn('assignments as a').join('subjects as s', 's.id', 'a.subject_id').join('class_groups as c', 'c.id', 's.class_id')
  .select('a.*', 's.name as subject_name', 's.class_id', 'c.name as class_name').orderBy('a.due_date');
const assignmentView = ({ subject_name, class_id, class_name, subject_id, ...a }) => ({
  ...out(a), subject: { _id: subject_id, name: subject_name }, class: { _id: class_id, name: class_name }, lecturer: a.lecturer_id, createdBy: a.lecturer_id,
});
const loadAssignment = async (conn, id) => {
  const a = await assignmentQuery(conn).where('a.id', id).first();
  if (!a) throw new HttpError(404, 'Assignment not found');
  return a;
};
const inClass = (conn, personId, classId) => conn('class_members as m').join('students as s', 's.id', 'm.student_id')
  .where({ 'm.class_id': classId, 's.person_id': personId }).whereNull('m.left_at').first('s.id');
const assertClassMember = async (actor, classId) => {
  if (!(await inClass(db, actor.personId, classId))) await assertClassReader(db, actor, await loadClass(db, classId));
};

export const createAssignment = (actor, b) => db.transaction(async (trx) => {
  const s = await loadSubject(trx, b.subjectId);
  if (s.lecturer_id !== actor.id) throw new HttpError(403, 'Only the lecturer of this subject can set assignments');
  const [a] = await trx('assignments').insert({
    subject_id: s.id, lecturer_id: actor.id, title: b.title, description: b.description ?? null, due_date: b.dueDate, total_marks: b.totalMarks ?? 100,
    attachment_url: b.attachmentUrl ?? null, attachment_name: b.attachmentName ?? null,
  }).returning('id');
  await audit(trx, actor, 'assignment.created', 'assignment', a.id, { after: b });
  return assignmentView(await loadAssignment(trx, a.id));
});
export const assignmentsOfSubject = async (actor, subjectId) => {
  await assertClassMember(actor, (await loadSubject(db, subjectId)).class_id);
  return (await assignmentQuery().where('a.subject_id', subjectId)).map(assignmentView);
};
export const assignmentsOfClass = async (actor, classId) => {
  await assertClassMember(actor, classId);
  return (await assignmentQuery().where('s.class_id', classId)).map(assignmentView);
};
export const getAssignment = async (actor, id) => {
  const a = await loadAssignment(db, id);
  await assertClassMember(actor, a.class_id);
  return assignmentView(a);
};
export const allAssignments = async (actor) => {
  const ids = (await classQuery()).filter((c) => can(actor, 'classes.read', scopeOfClass(c))).map((c) => c.id);
  return (await assignmentQuery().whereIn('s.class_id', ids)).map(assignmentView);
};
export const myAssignments = async (actor) => (await assignmentQuery().where((q) => q.where('a.lecturer_id', actor.id)
  .orWhereIn('s.class_id', db('class_members as m').join('students as st', 'st.id', 'm.student_id').where('st.person_id', actor.personId).whereNull('m.left_at').select('m.class_id'))))
  .map(assignmentView);

const submissionQuery = (conn = db) => conn('submissions as x').join('assignments as a', 'a.id', 'x.assignment_id').join('students as s', 's.id', 'x.student_id')
  .join('persons as p', 'p.id', 's.person_id')
  .select('x.*', 'a.title', 'a.due_date', 'a.total_marks', 'a.lecturer_id', 'p.email', 's.person_id', conn.raw("p.first_name || ' ' || p.last_name as student_name"))
  .orderBy('x.submitted_at');
const submissionView = (r) => ({
  _id: r.id, assignment: { _id: r.assignment_id, title: r.title, dueDate: r.due_date, totalMarks: r.total_marks }, student: { _id: r.student_id, fullName: r.student_name, email: r.email },
  fileUrl: r.file_url, content: r.content, score: r.score, feedback: r.feedback, status: r.graded_at ? 'graded' : 'submitted', isLate: r.submitted_at > r.due_date,
  submittedAt: r.submitted_at, gradedAt: r.graded_at, createdAt: r.created_at, updatedAt: r.updated_at,
});

export const submitAssignment = (actor, b) => db.transaction(async (trx) => {
  const a = await loadAssignment(trx, b.assignmentId);
  const s = await inClass(trx, actor.personId, a.class_id);
  if (!s) throw new HttpError(403, 'Only students in this class can submit');
  if (!b.fileUrl && !b.content) throw new HttpError(400, 'Add a file or some text');
  if (await trx('submissions').where({ assignment_id: a.id, student_id: s.id }).first('id')) throw new HttpError(409, 'Already submitted');
  const [x] = await trx('submissions').insert({ assignment_id: a.id, student_id: s.id, file_url: b.fileUrl || null, content: b.content || null }).returning('id');
  await audit(trx, actor, 'assignment.submitted', 'submission', x.id);
  return submissionView(await submissionQuery(trx).where('x.id', x.id).first());
});
export const resubmit = (actor, id, b) => db.transaction(async (trx) => {
  await trx('submissions').where({ id }).forUpdate().first('id');
  const x = await submissionQuery(trx).where('x.id', id).first();
  if (!x || x.person_id !== actor.personId) throw new HttpError(404, 'Submission not found');
  if (x.graded_at) throw new HttpError(409, 'This submission has already been graded');
  const patch = pick(b, ['fileUrl', 'content']);
  if (!patch.file_url && !patch.content) throw new HttpError(400, 'Add a file or some text');
  await trx('submissions').where({ id }).update({ ...patch, submitted_at: trx.fn.now() });
  await audit(trx, actor, 'assignment.resubmitted', 'submission', id, { before: { fileUrl: x.file_url, content: x.content } });
  return submissionView(await submissionQuery(trx).where('x.id', id).first());
});
export const gradeSubmission = (actor, id, { score, feedback }) => db.transaction(async (trx) => {
  await trx('submissions').where({ id }).forUpdate().first('id');
  const x = await submissionQuery(trx).where('x.id', id).first();
  if (!x) throw new HttpError(404, 'Submission not found');
  if (x.lecturer_id !== actor.id) throw new HttpError(403, 'Only the lecturer who set this assignment can grade it');
  if (score > x.total_marks) throw new HttpError(400, `The score cannot be above ${x.total_marks}`);
  await trx('submissions').where({ id }).update({ score, feedback: feedback ?? x.feedback, graded_by: actor.id, graded_at: trx.fn.now() });
  await audit(trx, actor, 'assignment.graded', 'submission', id, { before: { score: x.score }, after: { score } });
  return submissionView(await submissionQuery(trx).where('x.id', id).first());
});
export const submissionsFor = async (actor, assignmentId) => {
  const a = await loadAssignment(db, assignmentId);
  if (a.lecturer_id !== actor.id) await assertClassReader(db, actor, await loadClass(db, a.class_id));
  return (await submissionQuery().where('x.assignment_id', assignmentId)).map(submissionView);
};
export const mySubmissions = async (studentId) => (await submissionQuery().where('x.student_id', studentId)).map(submissionView);

// ---- Results ----

const resultQuery = (conn = db) => conn('results as r').join('students as s', 's.id', 'r.student_id').join('persons as p', 'p.id', 's.person_id')
  .join('subjects as sub', 'sub.id', 'r.subject_id').join('class_groups as c', 'c.id', 'r.class_id').leftJoin('academic_terms as t', 't.id', 'r.term_id')
  .select('r.*', 's.person_id', 's.student_number', 'sub.name as subject_name', 'sub.code as subject_code', 'sub.total_marks', 'c.name as class_name', 't.name as term_name',
    conn.raw("p.first_name || ' ' || p.last_name as student_name")).orderBy(['p.last_name', 'p.first_name', 'sub.name']);
const resultView = (r) => ({
  _id: r.id, student: { _id: r.student_id, fullName: r.student_name, studentProfile: { registrationNumber: r.student_number } },
  subject: { _id: r.subject_id, name: r.subject_name, code: r.subject_code, totalMarks: r.total_marks }, class: { _id: r.class_id, name: r.class_name },
  term: r.term_id ? { _id: r.term_id, name: r.term_name } : null, marksObtained: r.marks_obtained, totalScore: r.marks_obtained, grade: r.grade,
  isPublished: Boolean(r.published_at), publishedAt: r.published_at, createdAt: r.created_at, updatedAt: r.updated_at,
});
const gradeFor = async (trx, marks, total) => {
  const scale = await getSetting('results.grade_scale', trx);
  return scale.find(([min]) => (marks / total) * 100 >= min)[1];
};

export const assignMarks = (actor, b) => db.transaction(async (trx) => {
  const s = await loadSubject(trx, b.subjectId);
  if (b.classId && b.classId !== s.class_id) throw new HttpError(404, 'Subject not found in this class');
  const c = await loadClass(trx, s.class_id);
  if (s.lecturer_id !== actor.id && !can(actor, 'results.enter', scopeOfClass(c))) throw new HttpError(403, 'You do not teach this subject');
  if (!(await trx('class_members').where({ class_id: c.id, student_id: b.studentId }).whereNull('left_at').first('id'))) throw new HttpError(404, 'Student not found in this class');
  if (b.marksObtained > s.total_marks) throw new HttpError(400, 'Marks exceed total marks');
  const key = { student_id: b.studentId, subject_id: s.id, term_id: b.termId ?? null };
  const before = await trx('results').where(key).forUpdate().first();
  if (before?.published_at) throw new HttpError(409, 'This result is published. Request a change instead');
  const values = { marks_obtained: b.marksObtained, grade: await gradeFor(trx, b.marksObtained, s.total_marks), entered_by: actor.id };
  const [r] = before ? await trx('results').where({ id: before.id }).update(values).returning('id')
    : await trx('results').insert({ ...key, class_id: c.id, ...values }).returning('id');
  await audit(trx, actor, 'result.entered', 'result', r.id, { before: before && { marks: before.marks_obtained }, after: { marks: b.marksObtained } });
  return resultView(await resultQuery(trx).where('r.id', r.id).first());
});

export const resultsOf = async (actor, { classId, subjectId, termId }) => {
  const { c, s } = await resolveClass(db, { classId, subjectId });
  const allowed = s?.lecturer_id === actor.id || c.lecturer_id === actor.id || ['results.enter', 'results.publish', 'classes.read'].some((p) => can(actor, p, scopeOfClass(c)));
  if (!allowed) throw new HttpError(403, 'Access denied');
  const q = resultQuery().where('r.class_id', c.id);
  if (s) q.where('r.subject_id', s.id);
  if (termId) q.where('r.term_id', termId);
  return (await q).map(resultView);
};
export const myResults = async (studentId, { classId, termId }) => {
  const q = resultQuery().where('r.student_id', studentId).whereNotNull('r.published_at');
  if (classId) q.where('r.class_id', classId);
  if (termId) q.where('r.term_id', termId);
  return (await q).map(resultView);
};

export const publishStatus = async (actor, { classId, termId }) => {
  const list = await resultsOf(actor, { classId, termId });
  const published = list.filter((r) => r.isPublished).length;
  return { total: list.length, published, unpublished: list.length - published };
};

// Publishing is the second pair of eyes: nobody can publish marks they entered themselves.
export const publishResults = (actor, { classId, termId }) => db.transaction(async (trx) => {
  const c = await loadClass(trx, classId);
  assertCan(actor, 'results.publish', scopeOfClass(c));
  const waiting = await trx('results').where({ class_id: classId, ...(termId ? { term_id: termId } : {}) }).whereNull('published_at').forUpdate();
  if (!waiting.length) throw new HttpError(409, 'There are no unpublished results for this class');
  if (waiting.some((r) => r.entered_by === actor.id)) throw new HttpError(403, 'Someone else must publish results you entered');
  await trx('results').whereIn('id', waiting.map((r) => r.id)).update({ published_by: actor.id, published_at: trx.fn.now() });
  await audit(trx, actor, 'results.published', 'class', classId, { after: { termId, count: waiting.length } });
  const people = await trx('students').whereIn('id', [...new Set(waiting.map((r) => r.student_id))]).pluck('person_id');
  for (const id of people) await notifyPerson(trx, id, 'results_published', `${c.name}: results published`, 'New results have been published. Sign in to see them.');
  return waiting.length;
});

export const requestResultChange = (actor, id, { marksObtained, reason }) => db.transaction(async (trx) => {
  const r = await resultQuery(trx).where('r.id', id).first();
  if (!r) throw new HttpError(404, 'Result not found');
  const scope = scopeOfClass(await loadClass(trx, r.class_id));
  const s = await loadSubject(trx, r.subject_id);
  if (s.lecturer_id !== actor.id && !can(actor, 'results.enter', scope)) throw new HttpError(403, 'You do not teach this subject');
  if (!r.published_at) throw new HttpError(409, 'This result is not published, so it can be edited directly');
  if (marksObtained > r.total_marks) throw new HttpError(400, 'Marks exceed total marks');
  return requestApproval(trx, actor, { kind: 'result.change', entityType: 'result', entityId: id, payload: { marksObtained }, reason, scope });
});
registerApproval('result.change', {
  permission: 'approve.result_change',
  apply: async (trx, r, actor) => {
    const before = await resultQuery(trx).where('r.id', r.entity_id).first();
    const marks = r.payload.marksObtained;
    const grade = await gradeFor(trx, marks, before.total_marks);
    await trx('results').where({ id: r.entity_id }).update({ marks_obtained: marks, grade, change_approval_id: r.id });
    await audit(trx, actor, 'result.changed', 'result', r.entity_id, { before: { marks: before.marks_obtained, grade: before.grade }, after: { marks, grade, reason: r.reason } });
  },
});

export { ownStudent };
