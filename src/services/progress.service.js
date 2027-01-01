// How learners are getting on: progress, overdue work, at-risk reports, home screens and reminders.
import db from '../config/db.js';
import HttpError from '../utils/httpError.js';
import { outAll } from '../utils/rows.js';
import { outline } from './coursePage.service.js';
import { getSetting } from './settings.service.js';
import { enterAsReader, enterSubject, learnersOf, loadSubject, tellStudent, when } from './subjectAccess.service.js';
import { myTimetable } from './timetable.service.js';

const mean = (list) => (list.length ? Math.round((list.reduce((a, b) => a + b, 0) / list.length) * 10) / 10 : null);

// One query per measure, whatever the size of the class.
const measure = async (subjectId, studentId) => {
  const only = (q, col) => { if (studentId) q.where(col, studentId); };
  const marks = await db('coursework_marks as m').where('m.subject_id', subjectId).modify((q) => only(q, 'm.student_id'));
  const [{ n: required }] = await db('materials as m').join('course_modules as c', 'c.id', 'm.module_id').where({ 'c.subject_id': subjectId, 'c.published': true, 'm.published': true, 'm.is_required': true })
    .whereNull('m.removed_at').whereNull('c.removed_at').count({ n: '*' });
  const done = await db('material_progress as g').join('materials as m', 'm.id', 'g.material_id').join('course_modules as c', 'c.id', 'm.module_id').where('c.subject_id', subjectId)
    .whereNull('m.removed_at').whereNull('c.removed_at').modify((q) => only(q, 'g.student_id')).groupBy('g.student_id')
    .select('g.student_id', db.raw('count(*) FILTER (WHERE g.completed_at IS NOT NULL AND m.is_required AND m.published AND c.published) AS completed'), db.raw('max(greatest(g.opened_at, g.completed_at)) AS last'));
  const worked = await db('submissions as x').join('assignments as a', 'a.id', 'x.assignment_id').where('a.subject_id', subjectId).modify((q) => only(q, 'x.student_id')).groupBy('x.student_id').select('x.student_id').max({ last: 'x.submitted_at' });
  const tried = await db('quiz_attempts as t').join('quizzes as q', 'q.id', 't.quiz_id').where('q.subject_id', subjectId).modify((q) => only(q, 't.student_id')).groupBy('t.student_id').select('t.student_id').max({ last: 't.started_at' });
  return (id) => {
    const mine = marks.filter((m) => m.student_id === id);
    const work = mine.filter((m) => m.kind !== 'attendance');
    const late = work.filter((m) => m.state === 'not_submitted' && m.due_at < new Date());
    const g = done.find((d) => d.student_id === id);
    const last = [g, worked.find((w) => w.student_id === id), tried.find((t) => t.student_id === id)].map((r) => r?.last).filter(Boolean);
    return {
      attendancePercentage: mine.find((m) => m.kind === 'attendance')?.score ?? null,
      averagePercentage: mean(work.filter((m) => m.state === 'graded').map((m) => (m.score / m.max_score) * 100)),
      materialsCompleted: g?.completed ?? 0, materialsRequired: required,
      workSet: work.length, workHandedIn: work.filter((m) => m.state !== 'not_submitted').length,
      overdue: late.map((m) => ({ kind: m.kind, _id: m.item_id, title: m.title, dueAt: m.due_at })),
      lastActiveAt: last.length ? new Date(Math.max(...last)) : null,
    };
  };
};
const reasonsFor = (m, limits) => {
  const on = (v) => v !== null && v !== undefined;
  const r = [];
  if (on(limits.attendancePercentage) && m.attendancePercentage !== null && m.attendancePercentage < limits.attendancePercentage) r.push({ reason: 'attendance', value: m.attendancePercentage, limit: limits.attendancePercentage });
  if (on(limits.averagePercentage) && m.averagePercentage !== null && m.averagePercentage < limits.averagePercentage) r.push({ reason: 'average', value: m.averagePercentage, limit: limits.averagePercentage });
  if (on(limits.overdueItems) && m.overdue.length >= limits.overdueItems) r.push({ reason: 'overdue_work', value: m.overdue.length, limit: limits.overdueItems });
  // Only counts once there is something on the page to do.
  if (on(limits.inactiveDays) && (m.materialsRequired || m.workSet) && m.lastActiveAt && Date.now() - m.lastActiveAt > limits.inactiveDays * 86_400_000) {
    r.push({ reason: 'inactive', value: Math.floor((Date.now() - m.lastActiveAt) / 86_400_000), limit: limits.inactiveDays });
  }
  return r;
};

export const classProgress = async (actor, subjectId, { atRisk }) => {
  await enterAsReader(db, actor, subjectId);
  const of = await measure(subjectId);
  const limits = await getSetting('learning.at_risk');
  const list = (await learnersOf(db, subjectId)).map((l) => {
    const m = of(l.id);
    return { student: { _id: l.id, fullName: l.name, registrationNumber: l.student_number }, ...m, riskReasons: reasonsFor(m, limits) };
  });
  return { limits, students: atRisk === 'true' ? list.filter((s) => s.riskReasons.length) : list };
};
export const myProgress = async (actor, subjectId) => {
  const who = await enterSubject(db, actor, subjectId);
  if (!who.studentId) throw new HttpError(403, 'Only students of this subject can do this');
  const modules = await outline(db, who);
  return { ...(await measure(subjectId, who.studentId))(who.studentId), modules: modules.map((m) => ({ _id: m._id, title: m.title, locked: m.locked, complete: m.complete })) };
};
export const courseworkMarks = async (actor, subjectId) => {
  await enterAsReader(db, actor, subjectId);
  return outAll(await db('coursework_marks').where({ subject_id: subjectId }).orderBy(['kind', 'title', 'student_id']));
};

// The first screen of the student app, in one request.
export const learnerHome = async (actor) => {
  const student = await db('students').where({ person_id: actor.personId }).first('id');
  if (!student) throw new HttpError(404, 'You do not have a student record');
  const subjects = await db('subject_learners as l').join('subjects as s', 's.id', 'l.subject_id').join('class_groups as c', 'c.id', 's.class_id').where('l.student_id', student.id)
    .orderBy('s.name').select('s.id', 's.name', 's.code', 'c.name as class_name');
  const ids = subjects.map((s) => s.id);
  const due = await db('coursework_marks as m').leftJoin('assignments as a', 'a.id', 'm.item_id').leftJoin('quizzes as q', 'q.id', 'm.item_id').where('m.student_id', student.id).whereIn('m.subject_id', ids)
    .where('m.state', 'not_submitted').whereNot('m.kind', 'attendance').whereRaw('coalesce(a.opens_at, q.opens_at, now()) <= now()').where('m.due_at', '>', new Date(Date.now() - 60 * 86_400_000)).orderBy('m.due_at').limit(50)
    .select('m.kind', 'm.item_id as id', 'm.title', 'm.due_at', 'm.subject_id', db.raw('m.due_at < now() AS overdue'));
  const announcements = await db('class_topics').whereIn('subject_id', ids).where({ kind: 'announcement' }).whereNull('hidden_at').whereNull('group_id').orderBy('created_at', 'desc').limit(10).select('id', 'subject_id', 'title', 'body', 'created_at');
  return { subjects: outAll(subjects), workDue: outAll(due), announcements: outAll(announcements), timetable: await myTimetable(actor, {}) };
};

// ---- Reminders, sent by the jobs script ----

// Each piece of work gives one reminder before it is due and one notice after.
export const sendWorkReminders = async () => {
  const hours = await getSetting('learning.due_soon_hours');
  let sent = 0;
  const remind = (table, dueCol, extra) => db.transaction(async (trx) => {
    const list = await trx(table).whereNull('cancelled_at').whereNull('reminded_at').where(dueCol, '>', trx.fn.now()).where(dueCol, '<', new Date(Date.now() + hours * 3_600_000)).modify(extra).forUpdate().skipLocked();
    for (const item of list) {
      const s = await loadSubject(trx, item.subject_id);
      const waiting = await trx('coursework_marks').where({ subject_id: s.id, item_id: item.id, state: 'not_submitted' }).pluck('student_id');
      for (const id of waiting) await tellStudent(trx, id, 'work_due_soon', `${s.name}: due soon`, `${item.title} is due on ${when(item[dueCol])}.`);
      await trx(table).where({ id: item.id }).update({ reminded_at: trx.fn.now() });
      sent += waiting.length;
    }
  });
  if (hours) {
    await remind('assignments', 'due_date', (q) => q.where((w) => w.whereNull('opens_at').orWhere('opens_at', '<=', new Date())));
    await remind('quizzes', 'closes_at', (q) => q.where({ purpose: 'class' }).whereNotNull('published_at'));
  }
  await db.transaction(async (trx) => {
    const late = await trx('coursework_marks as m').where('m.state', 'not_submitted').whereNot('m.kind', 'attendance').where('m.due_at', '<', trx.fn.now()).where('m.due_at', '>', new Date(Date.now() - 7 * 86_400_000))
      .whereNotExists(trx('overdue_notices as o').whereRaw('o.student_id = m.student_id AND o.item_id = m.item_id')).limit(1000).select('m.student_id', 'm.item_id', 'm.title');
    for (const m of late) {
      const added = await trx('overdue_notices').insert({ student_id: m.student_id, item_id: m.item_id }).onConflict().ignore().returning('item_id');
      if (!added.length) continue;
      await tellStudent(trx, m.student_id, 'work_overdue', `Overdue: ${m.title}`, `${m.title} is overdue and you have not handed it in. Speak to your lecturer if you need help.`);
      sent += 1;
    }
  });
  return sent;
};
