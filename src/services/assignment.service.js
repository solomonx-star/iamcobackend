import db from '../config/db.js';
import HttpError from '../utils/httpError.js';
import { out, outAll, pick } from '../utils/rows.js';
import { scopeQuery } from './access.service.js';
import { audit } from './audit.service.js';
import { assertModule } from './coursePage.service.js';
import { assertOwnFile } from './learningFile.service.js';
import { getSetting } from './settings.service.js';
import {
  SUBJECT_SCOPE, assertLearner, enterAsReader, enterAsTeacher, enterSubject, learnerId, learnersOf, subjectBase, teachesSubject, tellLearners, tellStudent, when,
} from './subjectAccess.service.js';

const DAY = 86_400_000;
const KEYS = ['title', 'description', 'dueDate', 'totalMarks', 'attachmentUrl', 'attachmentName', 'moduleId', 'fileId', 'opensAt', 'acceptsUntil', 'latePenaltyPerDay',
  'latePenaltyMax', 'maxSubmissions', 'isGroupWork', 'needsOriginality', 'holdMarks'];

// ---- Assignments ----

const assignmentQuery = (conn = db) => conn('assignments as a').join('subjects as s', 's.id', 'a.subject_id').join('class_groups as c', 'c.id', 's.class_id')
  .whereNull('a.cancelled_at').select('a.*', 's.name as subject_name', 's.class_id', 'c.name as class_name').orderBy('a.due_date');
const assignmentView = ({ subject_name, class_id, class_name, subject_id, reminded_at, cancelled_at, ...a }) => ({
  ...out(a), subject: { _id: subject_id, name: subject_name }, class: { _id: class_id, name: class_name }, lecturer: a.lecturer_id, createdBy: a.lecturer_id,
});
const loadAssignment = async (conn, id) => {
  const a = await assignmentQuery(conn).where('a.id', id).first();
  if (!a) throw new HttpError(404, 'Assignment not found');
  return a;
};
const isOpen = (a) => !a.opens_at || a.opens_at <= new Date();
const assertRubric = (rubric, total) => {
  if (!rubric) return;
  const sum = rubric.reduce((t, r) => t + r.marks, 0);
  if (new Set(rubric.map((r) => r.key)).size !== rubric.length) throw new HttpError(400, 'Each rubric line needs its own key');
  if (Math.abs(sum - total) > 0.001) throw new HttpError(400, `The rubric adds up to ${sum}, but the assignment is out of ${total}`);
};
const assertDates = (a) => {
  if (a.opens_at && new Date(a.opens_at) >= new Date(a.due_date)) throw new HttpError(400, 'The opening date must be before the due date');
  if (a.accepts_until && new Date(a.accepts_until) < new Date(a.due_date)) throw new HttpError(400, 'Late work cannot close before the due date');
};
const assignmentRow = async (trx, actor, subjectId, b, before) => {
  const row = pick(b, KEYS);
  if (b.rubric !== undefined) row.rubric = b.rubric ? JSON.stringify(b.rubric) : null;
  const after = { total_marks: 100, ...before, ...row };
  if (after.total_marks === null) { after.total_marks = 100; row.total_marks = 100; }
  assertDates(after);
  assertRubric(b.rubric !== undefined ? b.rubric : before?.rubric, after.total_marks);
  await assertModule(trx, subjectId, row.module_id);
  if (row.file_id && row.file_id !== before?.file_id) await assertOwnFile(trx, actor, row.file_id);
  return row;
};

export const createAssignment = (actor, b) => db.transaction(async (trx) => {
  const s = await enterAsTeacher(trx, actor, b.subjectId);
  const row = await assignmentRow(trx, actor, s.id, b);
  const [a] = await trx('assignments').insert({ ...row, subject_id: s.id, lecturer_id: actor.id }).returning('id');
  await audit(trx, actor, 'assignment.created', 'assignment', a.id, { after: b });
  const full = await loadAssignment(trx, a.id);
  if (isOpen(full)) await tellLearners(trx, s.id, 'assignment_set', `${s.name}: new assignment`, `${full.title} is due on ${when(full.due_date)}.`);
  return assignmentView(full);
});
export const updateAssignment = (actor, id, b) => db.transaction(async (trx) => {
  await trx('assignments').where({ id }).forUpdate().first('id');
  const before = await loadAssignment(trx, id);
  await enterAsTeacher(trx, actor, before.subject_id);
  const row = await assignmentRow(trx, actor, before.subject_id, b, before);
  if (!Object.keys(row).length) throw new HttpError(400, 'Nothing to update');
  const started = await trx('submissions').where({ assignment_id: id }).first('id');
  if (started && row.is_group_work !== undefined && row.is_group_work !== before.is_group_work) throw new HttpError(409, 'Work has been handed in, so group work cannot be switched');
  const graded = await trx('submissions').where({ assignment_id: id }).whereNotNull('graded_at').first('id');
  const marking = ['total_marks', 'rubric', 'late_penalty_per_day', 'late_penalty_max'].filter((k) => row[k] !== undefined && JSON.stringify(before[k]) !== (k === 'rubric' ? row[k] : JSON.stringify(row[k])));
  if (graded && marking.length) throw new HttpError(409, 'Work has been marked, so the marks, rubric and late rules cannot change');
  await trx('assignments').where({ id }).update({ ...row, ...(row.due_date ? { reminded_at: null } : {}) });
  await audit(trx, actor, 'assignment.updated', 'assignment', id, { before: Object.fromEntries(Object.keys(row).map((k) => [k, before[k]])), after: b });
  const after = await loadAssignment(trx, id);
  if (+after.due_date !== +before.due_date && isOpen(after)) {
    await tellLearners(trx, before.subject_id, 'assignment_changed', `${before.subject_name}: due date changed`, `${after.title} is now due on ${when(after.due_date)}.`);
  }
  return assignmentView(after);
});
export const cancelAssignment = (actor, id, reason) => db.transaction(async (trx) => {
  const a = await loadAssignment(trx, id);
  await enterAsTeacher(trx, actor, a.subject_id);
  await trx('assignments').where({ id }).update({ cancelled_at: trx.fn.now() });
  await audit(trx, actor, 'assignment.cancelled', 'assignment', id, { after: { reason } });
  await tellLearners(trx, a.subject_id, 'assignment_cancelled', `${a.subject_name}: assignment cancelled`, `${a.title} is cancelled. Reason: ${reason}`);
});

const seen = (list, reader) => list.filter((a) => reader || isOpen(a)).map(assignmentView);
export const assignmentsOfSubject = async (actor, subjectId) => {
  const { reader } = await enterSubject(db, actor, subjectId);
  return seen(await assignmentQuery().where('a.subject_id', subjectId), reader);
};
export const assignmentsOfClass = async (actor, classId) => {
  const subjects = await db('subjects').where({ class_id: classId }).pluck('id');
  const open = [];
  let refused;
  for (const id of subjects) {
    try { open.push([id, (await enterSubject(db, actor, id)).reader]); } catch (err) { if (err.status !== 403) throw err; refused = err; }
  }
  if (refused && !open.length) throw refused;
  const list = await assignmentQuery().whereIn('a.subject_id', open.map(([id]) => id));
  return list.filter((a) => isOpen(a) || open.find(([id]) => id === a.subject_id)[1]).map(assignmentView);
};
export const getAssignment = async (actor, id) => {
  const a = await loadAssignment(db, id);
  const { reader, studentId } = await enterSubject(db, actor, a.subject_id);
  if (!reader && !isOpen(a)) throw new HttpError(404, 'Assignment not found');
  const view = assignmentView(a);
  if (a.needs_originality) view.originalityStatement = await getSetting('learning.originality_statement');
  if (studentId) view.myDueDate = (await extensionFor(db, a.id, studentId))?.due_at ?? a.due_date;
  return view;
};
export const allAssignments = async (actor) => (await assignmentQuery()
  .whereIn('a.subject_id', scopeQuery(subjectBase().clearSelect().select('s.id'), actor, 'classes.read', SUBJECT_SCOPE))).map(assignmentView);
export const myAssignments = async (actor) => {
  const taught = await db('teaching_allocations').where({ lecturer_id: actor.id }).whereNull('ended_at').pluck('subject_id');
  const learning = await db('subject_learners as l').join('students as st', 'st.id', 'l.student_id').where('st.person_id', actor.personId).pluck('l.subject_id');
  return (await assignmentQuery().where((q) => q.whereIn('a.subject_id', [...taught, ...learning]).orWhere('a.lecturer_id', actor.id)))
    .filter((a) => isOpen(a) || taught.includes(a.subject_id)).map(assignmentView);
};

// ---- Extensions, for assignments and quizzes ----

const extensionFor = (conn, assignmentId, studentId) => conn('work_extensions').where({ assignment_id: assignmentId, student_id: studentId }).first();
export const grantExtension = (actor, { assignmentId, quizId }, b) => db.transaction(async (trx) => {
  const item = assignmentId ? await loadAssignment(trx, assignmentId) : await trx('quizzes').where({ id: quizId, purpose: 'class' }).whereNull('cancelled_at').first();
  if (!item) throw new HttpError(404, 'Quiz not found');
  await enterAsTeacher(trx, actor, item.subject_id);
  await assertLearner(trx, item.subject_id, b.studentId);
  const due = new Date(b.dueAt);
  if (due < (item.due_date ?? item.closes_at)) throw new HttpError(400, 'An extension cannot be earlier than the original date');
  const key = assignmentId ? { assignment_id: assignmentId } : { quiz_id: quizId };
  const [row] = await trx('work_extensions').insert({ ...key, student_id: b.studentId, due_at: due, extra_minutes: b.extraMinutes ?? 0, reason: b.reason, granted_by: actor.id })
    .onConflict([Object.keys(key)[0], 'student_id']).merge(['due_at', 'extra_minutes', 'reason', 'granted_by']).returning('*');
  await audit(trx, actor, 'work.extended', assignmentId ? 'assignment' : 'quiz', assignmentId ?? quizId, { after: b });
  await tellStudent(trx, b.studentId, 'work_extended', 'You have more time', `${item.title} is now due for you on ${when(due)}.${b.extraMinutes ? ` You also have ${b.extraMinutes} extra minutes.` : ''}`);
  return out(row);
});

// ---- Submissions ----

const submissionQuery = (conn = db) => conn('submissions as x').join('assignments as a', 'a.id', 'x.assignment_id').join('students as s', 's.id', 'x.student_id')
  .join('persons as p', 'p.id', 's.person_id').leftJoin('work_extensions as e', (j) => j.on('e.assignment_id', 'a.id').andOn('e.student_id', 'x.student_id')).leftJoin('work_groups as g', 'g.id', 'x.group_id')
  .select('x.*', 'a.title', 'a.subject_id', 'a.due_date', 'a.total_marks', 'a.rubric', 'a.lecturer_id', 'a.hold_marks', 'a.marks_released_at', 'a.late_penalty_per_day', 'a.late_penalty_max',
    'e.due_at as extended_to', 'p.email', 's.person_id', 'g.name as group_name', conn.raw("p.first_name || ' ' || p.last_name as student_name"))
  .orderBy('x.submitted_at');
const dueOf = (r) => r.resubmit_by ?? r.extended_to ?? r.due_date;
const submissionView = (r, { student = false } = {}) => {
  const held = student && r.hold_marks && !r.marks_released_at && !r.returned_at;
  const status = r.graded_at && !held ? 'graded' : r.returned_at ? 'returned' : 'submitted';
  return {
    _id: r.id, assignment: { _id: r.assignment_id, title: r.title, dueDate: r.due_date, totalMarks: r.total_marks }, student: { _id: r.student_id, fullName: r.student_name, email: r.email },
    fileUrl: r.file_url, fileId: r.file_id, content: r.content, version: r.version, group: r.group_id ? { _id: r.group_id, name: r.group_name } : null,
    score: held ? null : r.score, rawScore: held ? null : r.raw_score, penaltyPercent: held ? null : r.penalty_percent, rubricScores: held ? null : r.rubric_scores, feedback: held ? null : r.feedback,
    status, isLate: r.submitted_at > dueOf(r), dueAt: dueOf(r), resubmitBy: r.resubmit_by, submittedAt: r.submitted_at, gradedAt: held ? null : r.graded_at, createdAt: r.created_at, updatedAt: r.updated_at,
  };
};
const loadSubmission = async (conn, id) => {
  const x = await submissionQuery(conn).where('x.id', id).first();
  if (!x) throw new HttpError(404, 'Submission not found');
  return x;
};

const groupOf = async (conn, a, studentId) => {
  if (!a.is_group_work) return { groupId: null, members: [studentId] };
  const g = await conn('work_group_members').where({ subject_id: a.subject_id, student_id: studentId }).first();
  if (!g) throw new HttpError(409, 'This is group work and you are not in a group yet. Ask your lecturer');
  return { groupId: g.group_id, members: await conn('work_group_members').where({ group_id: g.group_id }).pluck('student_id') };
};

// Saves one hand-in for a learner, or for everyone in their group. clientRef makes a retry harmless.
const handIn = async (trx, actor, a, studentId, b, { again }) => {
  const { groupId, members } = await groupOf(trx, a, studentId);
  const rows = await submissionQuery(trx).where('x.assignment_id', a.id).whereIn('x.student_id', members);
  const mine = rows.find((r) => r.student_id === studentId);
  if (b.clientRef && mine?.client_ref === b.clientRef) return { id: mine.id, repeated: true };
  if (mine && !again) throw new HttpError(409, 'Already submitted');
  if (mine?.graded_at) throw new HttpError(409, 'This submission has already been graded');
  if (!isOpen(a)) throw new HttpError(409, 'This assignment is not open yet');
  const version = Math.max(0, ...rows.map((r) => r.version)) + 1;
  if (a.max_submissions && version > a.max_submissions && !mine?.returned_at) throw new HttpError(409, `You can hand this in at most ${a.max_submissions} times`);

  const extended = (await extensionFor(trx, a.id, studentId))?.due_at;
  const last = mine?.resubmit_by ?? (a.accepts_until || extended ? new Date(Math.max(a.accepts_until ?? 0, extended ?? 0)) : null);
  if (last && new Date() > last) throw new HttpError(409, `This closed on ${when(last)}. Ask your lecturer for more time`);
  const work = { file_url: b.fileUrl || null, content: b.content || null, file_id: b.fileId || null };
  if (!work.file_url && !work.content && !work.file_id) throw new HttpError(400, 'Add a file or some text');
  await assertOwnFile(trx, actor, work.file_id);
  if (a.needs_originality && b.originalityAccepted !== true) throw new HttpError(400, 'Accept the originality statement first');

  const now = new Date();
  const values = { ...work, version, group_id: groupId, client_ref: b.clientRef ?? null, submitted_at: now, originality_accepted_at: a.needs_originality ? now : null, returned_at: null };
  let id;
  for (const member of members) {
    const old = rows.find((r) => r.student_id === member);
    if (old?.graded_at) continue; // marked on its own while the group was sent back
    const [x] = old ? await trx('submissions').where({ id: old.id }).update(values).returning('id')
      : await trx('submissions').insert({ ...values, assignment_id: a.id, student_id: member }).returning('id');
    await trx('submission_versions').insert({ submission_id: x.id, version, submitted_by: actor.id, submitted_at: now, ...work });
    if (member === studentId) id = x.id;
  }
  await audit(trx, actor, mine ? 'assignment.resubmitted' : 'assignment.submitted', 'submission', id, { after: { version, groupId } });
  return { id };
};
const receipt = async (trx, { id, repeated }) => ({ ...submissionView(await loadSubmission(trx, id), { student: true }), ...(repeated ? { alreadySaved: true } : {}) });

export const submitAssignment = (actor, b) => db.transaction(async (trx) => {
  await trx('assignments').where({ id: b.assignmentId }).forUpdate().first('id'); // one hand-in at a time keeps versions in order
  const a = await loadAssignment(trx, b.assignmentId);
  const studentId = await learnerId(trx, actor, a.subject_id);
  if (!studentId) throw new HttpError(403, 'Only students in this class can submit');
  return receipt(trx, await handIn(trx, actor, a, studentId, b, { again: false }));
});
export const resubmit = (actor, id, b) => db.transaction(async (trx) => {
  const x = await submissionQuery(trx).where('x.id', id).first();
  if (!x || x.person_id !== actor.personId) throw new HttpError(404, 'Submission not found');
  await trx('assignments').where({ id: x.assignment_id }).forUpdate().first('id');
  const a = await loadAssignment(trx, x.assignment_id);
  if (!(await learnerId(trx, actor, a.subject_id))) throw new HttpError(403, 'Only students in this class can submit');
  return receipt(trx, await handIn(trx, actor, a, x.student_id, b, { again: true }));
});

const lockForMarking = async (trx, actor, id) => {
  await trx('submissions').where({ id }).forUpdate().first('id');
  const x = await loadSubmission(trx, id);
  if (!(await teachesSubject(trx, actor, x.subject_id))) throw new HttpError(403, 'Only a lecturer of this subject can grade this work');
  return x;
};
// The same mark goes to the whole group unless onlyThisStudent is set.
const sameWork = async (trx, x, onlyThis) => (x.group_id && !onlyThis
  ? submissionQuery(trx).where({ 'x.assignment_id': x.assignment_id, 'x.group_id': x.group_id, 'x.version': x.version }) : [x]);
const penaltyFor = (x) => {
  const daysLate = Math.ceil((x.submitted_at - dueOf(x)) / DAY);
  return daysLate > 0 ? Math.min(x.late_penalty_max, daysLate * x.late_penalty_per_day) : 0;
};

export const gradeSubmission = (actor, id, b) => db.transaction(async (trx) => {
  const x = await lockForMarking(trx, actor, id);
  if (x.returned_at) throw new HttpError(409, 'This work was sent back. Wait for the new version');
  let { score } = b;
  if (b.rubricScores) {
    if (!x.rubric) throw new HttpError(400, 'This assignment has no rubric');
    for (const r of x.rubric) {
      const given = b.rubricScores.filter((g) => g.key === r.key);
      if (given.length !== 1 || given[0].marks > r.marks) throw new HttpError(400, `Give "${r.title}" a mark from 0 to ${r.marks}`);
    }
    if (b.rubricScores.length !== x.rubric.length) throw new HttpError(400, 'A mark is for a line that is not in the rubric');
    score = b.rubricScores.reduce((t, r) => t + r.marks, 0);
  }
  if (score === undefined || score === null) throw new HttpError(400, 'Give a score or mark the rubric');
  if (score > x.total_marks) throw new HttpError(400, `The score cannot be above ${x.total_marks}`);
  for (const r of await sameWork(trx, x, b.onlyThisStudent)) {
    const penalty = b.waivePenalty ? 0 : penaltyFor(r);
    const final = Math.round(score * (100 - penalty)) / 100;
    const feedback = b.feedback ?? r.feedback;
    await trx('submissions').where({ id: r.id }).update({
      raw_score: score, penalty_percent: penalty, score: final, feedback, rubric_scores: b.rubricScores ? JSON.stringify(b.rubricScores) : null, graded_by: actor.id, graded_at: trx.fn.now(),
    });
    await trx('submission_versions').where({ submission_id: r.id, version: r.version }).update({ score: final, feedback });
    await audit(trx, actor, 'assignment.graded', 'submission', r.id, { before: { score: r.score }, after: { score: final, rawScore: score, penaltyPercent: penalty, penaltyWaived: b.waivePenalty } });
    if (!r.hold_marks || r.marks_released_at) await tellStudent(trx, r.student_id, 'work_graded', `${r.title}: marked`, 'Your work has been marked. Sign in to see the mark and feedback.');
  }
  return submissionView(await loadSubmission(trx, id));
});

// Sends work back to be improved. The earlier version and its feedback are kept.
export const returnSubmission = (actor, id, { feedback, resubmitBy, onlyThisStudent }) => db.transaction(async (trx) => {
  const x = await lockForMarking(trx, actor, id);
  if (new Date(resubmitBy) <= new Date()) throw new HttpError(400, 'The new due date must be in the future');
  for (const r of await sameWork(trx, x, onlyThisStudent)) {
    await trx('submissions').where({ id: r.id }).update({
      returned_at: trx.fn.now(), resubmit_by: resubmitBy, feedback, score: null, raw_score: null, penalty_percent: 0, rubric_scores: null, graded_by: null, graded_at: null,
    });
    await trx('submission_versions').where({ submission_id: r.id, version: r.version }).update({ feedback });
    await audit(trx, actor, 'assignment.returned', 'submission', r.id, { before: { score: r.score }, after: { feedback, resubmitBy } });
    await tellStudent(trx, r.student_id, 'work_returned', `${r.title}: please improve and resubmit`, `Your lecturer sent this back. Hand in a new version by ${when(resubmitBy)}.\n\n${feedback}`);
  }
  return submissionView(await loadSubmission(trx, id));
});
export const releaseMarks = (actor, id) => db.transaction(async (trx) => {
  const a = await loadAssignment(trx, id);
  await enterAsTeacher(trx, actor, a.subject_id);
  if (!a.hold_marks) throw new HttpError(409, 'Marks for this assignment are not held back');
  if (!a.marks_released_at) {
    await trx('assignments').where({ id }).update({ marks_released_at: trx.fn.now() });
    await audit(trx, actor, 'assignment.marks_released', 'assignment', id);
    for (const s of await trx('submissions').where({ assignment_id: id }).whereNotNull('graded_at').pluck('student_id')) {
      await tellStudent(trx, s, 'work_graded', `${a.title}: marked`, 'Your work has been marked. Sign in to see the mark and feedback.');
    }
  }
  return assignmentView(await loadAssignment(trx, id));
});

export const submissionsFor = async (actor, assignmentId) => {
  const a = await loadAssignment(db, assignmentId);
  await enterAsReader(db, actor, a.subject_id);
  return (await submissionQuery().where('x.assignment_id', assignmentId)).map((r) => submissionView(r));
};
// Everyone in the class, whether or not they handed anything in.
export const submissionStatus = async (actor, assignmentId) => {
  const a = await loadAssignment(db, assignmentId);
  await enterAsReader(db, actor, a.subject_id);
  const done = await submissionQuery().where('x.assignment_id', assignmentId);
  const extended = await db('work_extensions').where({ assignment_id: assignmentId });
  return (await learnersOf(db, a.subject_id)).map((l) => {
    const x = done.find((r) => r.student_id === l.id);
    const due = x ? dueOf(x) : extended.find((e) => e.student_id === l.id)?.due_at ?? a.due_date;
    return { student: { _id: l.id, fullName: l.name, registrationNumber: l.student_number }, dueAt: due, submissionId: x?.id ?? null, score: x?.score ?? null,
      status: x ? submissionView(x).status : due < new Date() ? 'overdue' : 'not_submitted' };
  });
};
export const mySubmissions = async (studentId) => (await submissionQuery().where('x.student_id', studentId)).map((r) => submissionView(r, { student: true }));
export const submissionHistory = async (actor, id) => {
  const x = await loadSubmission(db, id);
  const own = x.person_id === actor.personId;
  if (!own) await enterAsReader(db, actor, x.subject_id);
  const held = own && x.hold_marks && !x.marks_released_at;
  return outAll(await db('submission_versions').where({ submission_id: id }).orderBy('version')).map((v) => (held ? { ...v, score: null, feedback: null } : v));
};

// ---- Groups ----

export const listGroups = async (actor, subjectId) => {
  const { reader, studentId } = await enterSubject(db, actor, subjectId);
  const groups = await db('work_groups').where({ subject_id: subjectId }).orderBy('name');
  const members = await db('work_group_members as m').join('students as st', 'st.id', 'm.student_id').join('persons as p', 'p.id', 'st.person_id').where('m.subject_id', subjectId)
    .select('m.group_id', 'st.id', db.raw("p.first_name || ' ' || p.last_name as name"));
  const all = groups.map((g) => ({ ...out(g), members: members.filter((m) => m.group_id === g.id).map((m) => ({ _id: m.id, fullName: m.name })) }));
  return reader ? all : all.filter((g) => g.members.some((m) => m._id === studentId));
};
// Replaces the whole list. A learner sits in one group per subject.
export const saveGroups = (actor, subjectId, groups) => db.transaction(async (trx) => {
  await enterAsTeacher(trx, actor, subjectId);
  const all = groups.flatMap((g) => g.studentIds);
  if (new Set(all).size !== all.length) throw new HttpError(400, 'A student is in two groups');
  const roster = (await learnersOf(trx, subjectId)).map((l) => l.id);
  if (all.some((id) => !roster.includes(id))) throw new HttpError(400, 'A student is not in this subject');
  const keep = groups.map((g) => g.id).filter(Boolean);
  const existing = await trx('work_groups').where({ subject_id: subjectId }).pluck('id');
  if (keep.some((id) => !existing.includes(id))) throw new HttpError(404, 'Group not found');
  await trx('work_group_members').where({ subject_id: subjectId }).del();
  await trx('work_groups').where({ subject_id: subjectId }).whereNotIn('id', keep).del();
  for (const g of groups) {
    const [row] = g.id ? await trx('work_groups').where({ id: g.id }).update({ name: g.name }).returning('id') : await trx('work_groups').insert({ subject_id: subjectId, name: g.name }).returning('id');
    if (g.studentIds.length) await trx('work_group_members').insert(g.studentIds.map((s) => ({ group_id: row.id, subject_id: subjectId, student_id: s })));
  }
  await audit(trx, actor, 'groups.saved', 'subject', subjectId, { after: groups });
});

// ---- Peer review. It gives feedback and never changes a mark. ----

export const allocatePeerReviews = (actor, assignmentId, { perStudent, dueAt }) => db.transaction(async (trx) => {
  const a = await loadAssignment(trx, assignmentId);
  await enterAsTeacher(trx, actor, a.subject_id);
  if (a.is_group_work) throw new HttpError(409, 'Peer review is for individual work');
  if (new Date(dueAt) <= new Date()) throw new HttpError(400, 'The review date must be in the future');
  if (await trx('peer_reviews as r').join('submissions as x', 'x.id', 'r.submission_id').where('x.assignment_id', assignmentId).first('r.id')) throw new HttpError(409, 'Reviews are already shared out');
  const list = await trx('submissions').where({ assignment_id: assignmentId }).orderByRaw('random()');
  if (list.length <= perStudent) throw new HttpError(409, `At least ${perStudent + 1} students must have handed in`);
  const rows = list.flatMap((x, i) => Array.from({ length: perStudent }, (_, k) => ({ submission_id: list[(i + k + 1) % list.length].id, reviewer_id: x.student_id, due_at: dueAt })));
  await trx('peer_reviews').insert(rows);
  await audit(trx, actor, 'peer_review.allocated', 'assignment', assignmentId, { after: { perStudent, dueAt } });
  for (const x of list) await tellStudent(trx, x.student_id, 'peer_review', `${a.title}: review others' work`, `Please review ${perStudent} pieces of work by ${when(dueAt)}.`);
  return { reviews: rows.length };
});
export const myPeerReviews = async (actor) => outAll(await db('peer_reviews as r').join('students as st', 'st.id', 'r.reviewer_id').join('submissions as x', 'x.id', 'r.submission_id')
  .join('assignments as a', 'a.id', 'x.assignment_id').where('st.person_id', actor.personId).orderBy('r.due_at')
  .select('r.id', 'r.due_at', 'r.rating', 'r.comments', 'r.submitted_at', 'a.title', 'a.description', 'x.content', 'x.file_id', 'x.file_url'));
export const savePeerReview = (actor, id, { rating, comments }) => db.transaction(async (trx) => {
  const r = await trx('peer_reviews as r').join('students as st', 'st.id', 'r.reviewer_id').where({ 'r.id': id, 'st.person_id': actor.personId }).first('r.*');
  if (!r) throw new HttpError(404, 'Review not found');
  if (r.due_at < new Date()) throw new HttpError(409, 'The time for this review has passed');
  await trx('peer_reviews').where({ id }).update({ rating: rating ?? null, comments, submitted_at: trx.fn.now() });
});
// The author sees comments without names. Lecturers see who wrote them.
export const reviewsOfSubmission = async (actor, submissionId) => {
  const x = await loadSubmission(db, submissionId);
  const own = x.person_id === actor.personId;
  if (!own) await enterAsReader(db, actor, x.subject_id);
  const rows = await db('peer_reviews as r').join('students as st', 'st.id', 'r.reviewer_id').join('persons as p', 'p.id', 'st.person_id').where('r.submission_id', submissionId)
    .select('r.*', db.raw("p.first_name || ' ' || p.last_name as reviewer_name"));
  return rows.filter((r) => !own || (r.submitted_at && !r.hidden_at)).map((r) => (own ? { _id: r.id, rating: r.rating, comments: r.comments } : out(r)));
};
export const hidePeerReview = (actor, id, hidden) => db.transaction(async (trx) => {
  const r = await trx('peer_reviews as r').join('submissions as x', 'x.id', 'r.submission_id').join('assignments as a', 'a.id', 'x.assignment_id').where('r.id', id).first('r.id', 'a.subject_id');
  if (!r) throw new HttpError(404, 'Review not found');
  await enterAsTeacher(trx, actor, r.subject_id);
  await trx('peer_reviews').where({ id }).update({ hidden_at: hidden ? trx.fn.now() : null });
  await audit(trx, actor, 'peer_review.moderated', 'peer_review', id, { after: { hidden } });
});

// ---- Integrity flags ----

export const raiseFlag = (actor, b) => db.transaction(async (trx) => {
  const item = b.submissionId ? await trx('submissions as x').join('assignments as a', 'a.id', 'x.assignment_id').where('x.id', b.submissionId).first('x.student_id', 'a.subject_id')
    : await trx('quiz_attempts as t').join('quizzes as q', 'q.id', 't.quiz_id').where({ 't.id': b.attemptId, 'q.purpose': 'class' }).first('t.student_id', 'q.subject_id');
  if (!item) throw new HttpError(404, 'Work not found');
  await enterAsTeacher(trx, actor, item.subject_id);
  const [row] = await trx('integrity_flags').insert({ ...pick(b, ['submissionId', 'attemptId', 'concern', 'similarityPercentage', 'reportUrl']), ...item, raised_by: actor.id }).returning('*');
  await audit(trx, actor, 'integrity.flagged', 'integrity_flag', row.id, { after: b });
  return out(row);
});
export const listFlags = async (actor, subjectId) => {
  await enterAsReader(db, actor, subjectId);
  return outAll(await db('integrity_flags as f').join('students as st', 'st.id', 'f.student_id').join('persons as p', 'p.id', 'st.person_id').where('f.subject_id', subjectId).orderBy('f.raised_at', 'desc')
    .select('f.*', db.raw("p.first_name || ' ' || p.last_name as student_name")));
};
export const closeFlag = (actor, id, { status, note }) => db.transaction(async (trx) => {
  const f = await trx('integrity_flags').where({ id, status: 'open' }).first();
  if (!f) throw new HttpError(404, 'Open flag not found');
  await enterAsTeacher(trx, actor, f.subject_id);
  await trx('integrity_flags').where({ id }).update({ status, outcome_note: note, closed_by: actor.id, closed_at: trx.fn.now() });
  await audit(trx, actor, 'integrity.closed', 'integrity_flag', id, { after: { status, note } });
});
