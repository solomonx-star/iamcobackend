// Registers by class and day, as the template kept them, and by timetabled session.
import db from '../config/db.js';
import HttpError from '../utils/httpError.js';
import { out, outAll } from '../utils/rows.js';
import { assertCan, can } from './access.service.js';
import { audit } from './audit.service.js';
import { getSetting } from './settings.service.js';
import { assertLearner, enterAsReader, learnersOf, loadSubject, localDate, personName, scopeOfSubject, teachesSubject, tellStudent, tellTeachers } from './subjectAccess.service.js';
import { assertClassReader, classQuery, loadClass, resolveClass, scopeOfClass, teaches } from './teaching.service.js';

const ATTENDED = "('present','late','online')";
// Excused days count neither for nor against the student.
const COUNTS = `count(*) FILTER (WHERE a.status <> 'excused') AS total, count(*) FILTER (WHERE a.status IN ${ATTENDED}) AS present,
  count(*) FILTER (WHERE a.status = 'absent') AS absent, count(*) FILTER (WHERE a.status = 'late') AS late, count(*) FILTER (WHERE a.status = 'excused') AS excused`;
const percent = (r) => (r?.total ? Math.round((r.present / r.total) * 10000) / 100 : 0);
const records = (conn = db) => conn('attendance_records as a').join('attendance_registers as r', 'r.id', 'a.register_id');

const sameRecords = (a, b) => a.length === b.length && a.every((x) => b.some((y) => y.student_id === x.studentId && y.status === x.status));

// Marking a timetabled session twice with the same content is a retry, and answers with the saved register.
export const markAttendance = (actor, body) => db.transaction(async (trx) => {
  const ids = body.records.map((r) => r.studentId);
  if (new Set(ids).size !== ids.length) throw new HttpError(400, 'A student appears twice');
  let session;
  let target = body;
  if (body.sessionId) {
    session = await trx('class_sessions').where({ id: body.sessionId }).forUpdate().first();
    if (!session) throw new HttpError(404, 'Session not found');
    target = { subjectId: session.subject_id };
  }
  const { c, s } = await resolveClass(trx, target);
  const scope = s ? scopeOfSubject(await loadSubject(trx, s.id)) : scopeOfClass(c);
  const manager = can(actor, 'attendance.mark', scope);
  if (!manager && session?.lecturer_id !== actor.id && !(s && await teachesSubject(trx, actor, s.id)) && c.lecturer_id !== actor.id) throw new HttpError(403, 'You do not teach this class');

  const date = session ? localDate(session.starts_at) : body.date;
  if (session) {
    if (session.status === 'cancelled') throw new HttpError(409, 'This session was cancelled');
    if (session.starts_at > new Date()) throw new HttpError(400, 'Attendance cannot be marked before the session starts');
    const days = await getSetting('attendance.mark_within_days', trx);
    const existing = await trx('attendance_registers').where({ session_id: session.id }).first();
    if (existing) {
      if (existing.marked_by === actor.id && sameRecords(body.records, await trx('attendance_records').where({ register_id: existing.id }))) return { ...out(existing), records: body.records, alreadySaved: true };
      throw new HttpError(409, 'Attendance is already marked for this session. Ask for a correction');
    }
    if (!manager && days !== null && Date.now() - session.ends_at > days * 86_400_000) throw new HttpError(409, `Registers close ${days} days after the session. Ask the registry to mark it`);
  } else if (date > localDate()) throw new HttpError(400, 'Attendance cannot be marked for a future date');

  const roster = s ? await trx('subject_learners').where({ subject_id: s.id }).pluck('student_id')
    : await trx('class_members').where({ class_id: c.id }).whereNull('left_at').pluck('student_id');
  if (ids.some((id) => !roster.includes(id))) throw new HttpError(400, 'One or more students are not in this class');
  if (!session && await trx('attendance_registers').where({ class_id: c.id, subject_id: s?.id ?? null, date }).whereNull('session_id').first('id')) {
    throw new HttpError(409, 'Attendance already marked for this date');
  }
  const [reg] = await trx('attendance_registers').insert({ class_id: c.id, subject_id: s?.id ?? null, session_id: session?.id ?? null, date, marked_by: actor.id }).returning('*');
  await trx('attendance_records').insert(body.records.map((r) => ({ register_id: reg.id, student_id: r.studentId, status: r.status })));
  await audit(trx, actor, 'attendance.marked', 'attendance_register', reg.id, { after: { date, classId: c.id, sessionId: session?.id, records: body.records } });
  if (s) await refreshAlerts(trx, s, ids);
  return { ...out(reg), records: body.records, notMarked: roster.filter((id) => !ids.includes(id)) };
});

// Also adds a student who joined after the register was saved.
export const correctAttendance = (actor, registerId, { studentId, status, reason }) => db.transaction(async (trx) => {
  const reg = await trx('attendance_registers').where({ id: registerId }).forUpdate().first();
  if (!reg) throw new HttpError(404, 'Register not found');
  const subject = reg.subject_id && await loadSubject(trx, reg.subject_id);
  assertCan(actor, 'attendance.correct', subject ? scopeOfSubject(subject) : scopeOfClass(await loadClass(trx, reg.class_id)));
  const before = await trx('attendance_records').where({ register_id: registerId, student_id: studentId }).first();
  if (before) await trx('attendance_records').where({ register_id: registerId, student_id: studentId }).update({ status });
  else {
    if (!subject) throw new HttpError(404, 'The student is not on this register');
    await assertLearner(trx, subject.id, studentId);
    await trx('attendance_records').insert({ register_id: registerId, student_id: studentId, status });
  }
  await audit(trx, actor, 'attendance.corrected', 'attendance_register', registerId, { before: { studentId, status: before?.status ?? null }, after: { studentId, status, reason } });
  if (subject) await refreshAlerts(trx, subject, [studentId]);
});

// The list a lecturer opens to call the register: everyone in the class, with what is saved so far.
export const sessionRegister = async (actor, sessionId) => {
  const s = await db('class_sessions').where({ id: sessionId }).first();
  if (!s) throw new HttpError(404, 'Session not found');
  if (s.lecturer_id !== actor.id) await enterAsReader(db, actor, s.subject_id);
  const reg = await db('attendance_registers').where({ session_id: sessionId }).first();
  const marks = reg ? await db('attendance_records').where({ register_id: reg.id }) : [];
  const joined = await db('session_joins').where({ session_id: sessionId });
  return {
    register: out(reg) ?? null,
    students: (await learnersOf(db, s.subject_id)).map((l) => ({
      _id: l.id, fullName: l.name, registrationNumber: l.student_number, status: marks.find((m) => m.student_id === l.id)?.status ?? null,
      openedOnlineClassAt: joined.find((j) => j.student_id === l.id)?.first_joined_at ?? null,
    })),
  };
};

// ---- Alerts ----

// Opens an alert when a limit is crossed and closes it once later marks put the student back inside the limit.
const refreshAlerts = async (trx, subject, studentIds) => {
  const [inARow, minimum, lowest] = [await getSetting('attendance.alert_absences', trx), await getSetting('attendance.alert_minimum_sessions', trx), await getSetting('attendance.alert_percentage', trx)];
  const rows = await records(trx).leftJoin('class_sessions as x', 'x.id', 'r.session_id').where('r.subject_id', subject.id).whereIn('a.student_id', studentIds).whereNot('a.status', 'excused')
    .orderBy([{ column: 'r.date', order: 'desc' }, { column: 'x.starts_at', order: 'desc' }, { column: 'r.created_at', order: 'desc' }]).select('a.student_id', 'a.status');
  const open = await trx('learner_alerts').where({ subject_id: subject.id }).whereIn('student_id', studentIds).whereNull('closed_at');
  for (const id of studentIds) {
    const mine = rows.filter((r) => r.student_id === id).map((r) => r.status);
    const firstAttended = mine.findIndex((x) => x !== 'absent');
    const absences = firstAttended === -1 ? mine.length : firstAttended;
    const percentage = mine.length ? Math.round((mine.filter((x) => x !== 'absent').length / mine.length) * 1000) / 10 : 100;
    const due = {
      repeated_absence: inARow !== null && absences >= inARow && [{ absences }, `You have missed ${absences} ${subject.name} classes in a row.`],
      low_attendance: lowest !== null && mine.length >= minimum && percentage < lowest && [{ percentage, limit: lowest }, `Your attendance in ${subject.name} is ${percentage}%. The College expects at least ${lowest}%.`],
    };
    for (const [kind, hit] of Object.entries(due)) {
      const current = open.find((o) => o.student_id === id && o.kind === kind);
      if (hit && current) await trx('learner_alerts').where({ id: current.id }).update({ detail: JSON.stringify(hit[0]) });
      else if (hit) {
        await trx('learner_alerts').insert({ student_id: id, subject_id: subject.id, kind, detail: JSON.stringify(hit[0]) });
        await tellStudent(trx, id, 'attendance_alert', `${subject.name}: attendance`, `${hit[1]} Please speak to your lecturer.`);
        await tellTeachers(trx, subject.id, 'attendance_alert', `${subject.name}: attendance alert`, `A student in ${subject.name} has crossed an attendance limit. Open the attendance alerts to see who.`);
      } else if (current) await trx('learner_alerts').where({ id: current.id }).update({ closed_at: trx.fn.now(), note: 'Later attendance put this right' });
    }
  }
};

export const listAlerts = async (actor, subjectId, { closed }) => {
  await enterAsReader(db, actor, subjectId);
  const q = db('learner_alerts as a').join('students as st', 'st.id', 'a.student_id').join('persons as p', 'p.id', 'st.person_id').where('a.subject_id', subjectId)
    .orderBy('a.raised_at', 'desc').select('a.*', 'st.student_number', db.raw(`${personName()} as student_name`));
  if (closed !== 'true') q.whereNull('a.closed_at');
  return outAll(await q);
};
export const closeAlert = (actor, id, note) => db.transaction(async (trx) => {
  const a = await trx('learner_alerts').where({ id }).whereNull('closed_at').first();
  if (!a) throw new HttpError(404, 'Open alert not found');
  if (!(await teachesSubject(trx, actor, a.subject_id))) assertCan(actor, 'attendance.correct', scopeOfSubject(await loadSubject(trx, a.subject_id)));
  await trx('learner_alerts').where({ id }).update({ closed_at: trx.fn.now(), closed_by: actor.id, note });
  await audit(trx, actor, 'attendance.alert_closed', 'learner_alert', id, { after: { note } });
});

// ---- Reading ----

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
    const classes = await classQuery().whereIn('c.id', db('class_members').where({ student_id: studentId }).select('class_id').union(db('subject_learners').where({ student_id: studentId }).select('class_id')));
    const checks = await Promise.all(classes.map(async (c) => can(actor, 'classes.read', scopeOfClass(c)) || teaches(db, actor, c)));
    if (!can(actor, 'classes.read') && !checks.some(Boolean)) throw new HttpError(403, 'Access denied');
  }
  return studentAttendanceOf(studentId);
};
// No access check: for callers that made their own.
export const studentAttendanceOf = async (studentId) => {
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
