// Who teaches what, how much, and how it is going.
import db from '../config/db.js';
import HttpError from '../utils/httpError.js';
import { out, outAll, pick } from '../utils/rows.js';
import { assertCan, can, scopeQuery } from './access.service.js';
import { audit } from './audit.service.js';
import { assertOfferingManager } from './catalogue.service.js';
import { assertLecturer } from './people.service.js';
import { getSetting } from './settings.service.js';
import {
  SUBJECT_SCOPE, enterAsLearner, enterAsReader, enterAsTeacher, enterSubject, loadSubject, localDate, personName, scopeOfSubject, subjectBase, tellLearners, tellUser, when,
} from './subjectAccess.service.js';
import { myTimetable } from './timetable.service.js';

// ---- Course offerings and the subjects that teach them ----

export const listOfferings = async (actor, f) => {
  const q = db('course_offerings as o').join('courses as c', 'c.id', 'o.course_id').join('academic_terms as t', 't.id', 'o.term_id').join('campuses as p', 'p.id', 'o.campus_id').leftJoin('subjects as s', 's.offering_id', 'o.id')
    .orderBy(['c.code', 'o.section']).limit(500).select('o.*', 'c.code', 'c.title', 't.name as term_name', 'p.name as campus_name', 's.id as subject_id', 's.class_id', 's.lecturer_id',
      db.raw("(SELECT count(*) FROM course_registrations r WHERE r.offering_id = o.id AND r.status <> 'dropped') AS registered"));
  for (const k of ['termId', 'campusId', 'cohortId', 'courseId']) if (f[k]) q.where(`o.${k.replace('Id', '_id')}`, f[k]);
  if (f.unassigned === 'true') q.whereNull('s.lecturer_id');
  return outAll(await q);
};
export const updateOffering = (actor, id, b) => db.transaction(async (trx) => {
  const before = await trx('course_offerings').where({ id }).forUpdate().first();
  if (!before) throw new HttpError(404, 'Course offering not found');
  await assertOfferingManager(trx, actor, before);
  const patch = pick(b, ['capacity', 'status', 'deliveryMode', 'studyPattern']);
  if (!Object.keys(patch).length) throw new HttpError(400, 'Nothing to update');
  const { n } = await trx('course_registrations').where({ offering_id: id }).whereNot('status', 'dropped').count({ n: '*' }).first();
  if (patch.status === 'cancelled' && n) throw new HttpError(409, `${n} students are registered. Move them first`);
  const [row] = await trx('course_offerings').where({ id }).update(patch).returning('*');
  await audit(trx, actor, 'course_offering.updated', 'course_offering', id, { before, after: row });
  return out(row);
});
// After this the subject's learners are the students registered for the offering, not the members of the class.
export const linkOffering = (actor, subjectId, offeringId) => db.transaction(async (trx) => {
  await trx('subjects').where({ id: subjectId }).forUpdate().first('id');
  const s = await loadSubject(trx, subjectId);
  assertCan(actor, 'classes.manage', scopeOfSubject(s));
  if (s.offering_id === offeringId) return;
  if (await trx('attendance_registers').where({ subject_id: subjectId }).first('id') || await trx('submissions as x').join('assignments as a', 'a.id', 'x.assignment_id').where('a.subject_id', subjectId).first('x.id')) {
    throw new HttpError(409, 'This subject already has attendance or submitted work, so its class list cannot change. Create a new subject');
  }
  if (offeringId) {
    const o = await trx('course_offerings').where({ id: offeringId }).first();
    if (!o || o.status === 'cancelled') throw new HttpError(404, 'Course offering not found');
    await assertOfferingManager(trx, actor, o);
    if (await trx('subjects').where({ offering_id: offeringId }).first('id')) throw new HttpError(409, 'That course offering is already taught by another subject');
  }
  await trx('subjects').where({ id: subjectId }).update({ offering_id: offeringId });
  await audit(trx, actor, 'subject.offering_linked', 'subject', subjectId, { before: { offeringId: s.offering_id }, after: { offeringId } });
});

// ---- Allocation ----

export const allocations = async (actor, subjectId, { history }) => {
  await enterAsReader(db, actor, subjectId);
  const q = db('teaching_allocations as a').join('users as u', 'u.id', 'a.lecturer_id').join('persons as p', 'p.id', 'u.person_id').where('a.subject_id', subjectId).orderBy('a.allocated_at')
    .select('a.*', db.raw(`${personName()} as lecturer_name`));
  if (history !== 'true') q.whereNull('a.ended_at');
  return outAll(await q);
};
// A new lead takes over the sessions still to come, because those are theirs to teach.
export const allocate = (actor, subjectId, { lecturerId, role = 'lead', plannedHours }) => db.transaction(async (trx) => {
  await trx('subjects').where({ id: subjectId }).forUpdate().first('id');
  const s = await loadSubject(trx, subjectId);
  assertCan(actor, 'teaching.allocate', scopeOfSubject(s));
  await assertLecturer(trx, lecturerId);
  const current = () => trx('teaching_allocations').where({ subject_id: subjectId, lecturer_id: lecturerId }).whereNull('ended_at');
  let moved = 0;
  if (role === 'lead') {
    if (s.lecturer_id !== lecturerId) await trx('subjects').where({ id: subjectId }).update({ lecturer_id: lecturerId });
    if (s.lecturer_id && s.lecturer_id !== lecturerId) {
      const upcoming = await trx('class_sessions').where({ subject_id: subjectId, lecturer_id: s.lecturer_id, status: 'scheduled' }).where('starts_at', '>', trx.fn.now());
      for (const x of upcoming) {
        if (await trx('class_sessions').where({ lecturer_id: lecturerId }).whereNot('status', 'cancelled').where('starts_at', '<', x.ends_at).where('ends_at', '>', x.starts_at).first('id')) {
          throw new HttpError(409, `The new lecturer already teaches at ${when(x.starts_at)}. Move that session first`);
        }
      }
      moved = await trx('class_sessions').whereIn('id', upcoming.map((x) => x.id)).update({ lecturer_id: lecturerId });
    }
  } else {
    if (s.lecturer_id === lecturerId) throw new HttpError(409, 'This lecturer already leads the subject. Choose a new lead first');
    await current().update({ ended_at: trx.fn.now() });
    await trx('teaching_allocations').insert({ subject_id: subjectId, lecturer_id: lecturerId, role });
  }
  if (plannedHours !== undefined) await current().update({ planned_hours: plannedHours });
  await audit(trx, actor, 'teaching.allocated', 'subject', subjectId, { before: { lecturerId: s.lecturer_id }, after: { lecturerId, role, plannedHours, sessionsMoved: moved } });
  await tellUser(trx, lecturerId, 'teaching_allocated', `You are teaching ${s.name}`, `You have been allocated to ${s.name}, ${s.class_name}.`);
  return { ...out(await current().first()), sessionsMoved: moved };
});
export const endAllocation = (actor, id) => db.transaction(async (trx) => {
  const a = await trx('teaching_allocations').where({ id }).whereNull('ended_at').forUpdate().first();
  if (!a) throw new HttpError(404, 'Allocation not found');
  assertCan(actor, 'teaching.allocate', scopeOfSubject(await loadSubject(trx, a.subject_id)));
  if (a.role === 'lead') await trx('subjects').where({ id: a.subject_id }).update({ lecturer_id: null });
  await trx('teaching_allocations').where({ id }).whereNull('ended_at').update({ ended_at: trx.fn.now() });
  await audit(trx, actor, 'teaching.allocation_ended', 'subject', a.subject_id, { before: { lecturerId: a.lecturer_id, role: a.role } });
});

// ---- Limits and availability ----

const mayPlan = (actor, lecturerId) => { if (actor.id !== lecturerId && !can(actor, 'teaching.allocate') && !can(actor, 'timetable.manage')) throw new HttpError(403, 'Access denied'); };
export const getAvailability = async (actor, lecturerId) => {
  if (actor.id !== lecturerId && !actor.grants.some((g) => ['teaching.allocate', 'timetable.manage', 'teaching.read'].some((p) => g.permissions.includes(p)))) throw new HttpError(403, 'Access denied');
  return {
    weekly: outAll(await db('lecturer_availability').where({ lecturer_id: lecturerId }).orderBy(['weekday', 'starts_at'])),
    absences: outAll(await db('lecturer_absences').where({ lecturer_id: lecturerId }).where('ends_at', '>', db.fn.now()).orderBy('starts_at')),
    maxWeeklyHours: (await db('lecturer_limits').where({ lecturer_id: lecturerId }).first())?.max_weekly_hours ?? await getSetting('teaching.max_weekly_hours'),
  };
};
// Lecturers set their own hours. Only managers set the weekly limit.
export const saveAvailability = async (actor, lecturerId, b) => {
  await db.transaction(async (trx) => {
    mayPlan(actor, lecturerId);
    await assertLecturer(trx, lecturerId);
    if (b.weekly) {
      if (b.weekly.some((w) => w.endsAt <= w.startsAt)) throw new HttpError(400, 'The end must be after the start');
      await trx('lecturer_availability').where({ lecturer_id: lecturerId }).del();
      if (b.weekly.length) await trx('lecturer_availability').insert(b.weekly.map((w) => ({ lecturer_id: lecturerId, campus_id: w.campusId ?? null, weekday: w.weekday, starts_at: w.startsAt, ends_at: w.endsAt })));
    }
    if (b.maxWeeklyHours !== undefined) {
      if (!can(actor, 'teaching.allocate')) throw new HttpError(403, 'Only staff who allocate teaching can set the weekly limit');
      await trx('lecturer_limits').insert({ lecturer_id: lecturerId, max_weekly_hours: b.maxWeeklyHours }).onConflict('lecturer_id').merge();
    }
    await audit(trx, actor, 'lecturer.availability_saved', 'user', lecturerId, { after: b });
  });
  return getAvailability(actor, lecturerId);
};
// Dates only. Why someone is away belongs in their HR record.
export const addAbsence = (actor, lecturerId, { startsAt, endsAt }) => db.transaction(async (trx) => {
  mayPlan(actor, lecturerId);
  await assertLecturer(trx, lecturerId);
  if (new Date(endsAt) <= new Date(startsAt)) throw new HttpError(400, 'The end must be after the start');
  const [row] = await trx('lecturer_absences').insert({ lecturer_id: lecturerId, starts_at: startsAt, ends_at: endsAt, created_by: actor.id }).returning('*');
  await audit(trx, actor, 'lecturer.absence_added', 'user', lecturerId, { after: { startsAt, endsAt } });
  const affected = await trx('class_sessions').where({ lecturer_id: lecturerId, status: 'scheduled' }).where('starts_at', '<', endsAt).where('ends_at', '>', startsAt).pluck('id');
  return { ...out(row), sessionsAffected: affected };
});
export const removeAbsence = (actor, lecturerId, id) => db.transaction(async (trx) => {
  mayPlan(actor, lecturerId);
  if (!(await trx('lecturer_absences').where({ id, lecturer_id: lecturerId }).del())) throw new HttpError(404, 'Absence not found');
  await audit(trx, actor, 'lecturer.absence_removed', 'user', lecturerId, { before: { id } });
});

// ---- Workload ----

// Hours follow whoever stood in front of the class, so a substitute gets the credit.
export const workload = async (actor, { from, to, lecturerId }) => {
  const end = to ?? localDate();
  const start = from ?? localDate(new Date(new Date(`${end}T00:00:00Z`).getTime() - 27 * 86_400_000));
  if (end < start) throw new HttpError(400, 'The end must be after the start');
  const own = lecturerId === actor.id;
  const visible = scopeQuery(subjectBase().clearSelect().select('s.id'), actor, 'teaching.read', SUBJECT_SCOPE);
  const until = new Date(`${end}T23:59:59.999Z`);
  const days = await getSetting('teaching.marking_days');
  const sessions = await db('class_sessions as x').leftJoin('attendance_registers as g', 'g.session_id', 'x.id').whereBetween('x.starts_at', [new Date(`${start}T00:00:00Z`), until])
    .modify((q) => { if (!own) q.whereIn('x.subject_id', visible); if (lecturerId) q.where('x.lecturer_id', lecturerId); }).groupBy('x.lecturer_id')
    .select('x.lecturer_id', db.raw(`
      coalesce(sum(extract(epoch FROM x.ends_at - x.starts_at)) FILTER (WHERE x.status <> 'cancelled') / 3600, 0)::float AS timetabled_hours,
      coalesce(sum(x.taught_minutes) / 60.0, 0)::float AS taught_hours,
      count(*) FILTER (WHERE x.status <> 'cancelled') AS sessions, count(*) FILTER (WHERE x.status = 'held') AS held, count(*) FILTER (WHERE x.status = 'cancelled') AS cancelled,
      count(*) FILTER (WHERE x.status = 'cancelled' AND NOT EXISTS (SELECT 1 FROM class_sessions y WHERE y.makes_up_for = x.id AND y.status <> 'cancelled')) AS not_made_up,
      count(*) FILTER (WHERE x.covers_for IS NOT NULL AND x.status <> 'cancelled') AS covered_for_others, count(*) FILTER (WHERE x.makes_up_for IS NOT NULL AND x.status <> 'cancelled') AS make_ups,
      count(*) FILTER (WHERE x.status = 'scheduled' AND x.ends_at < now()) AS not_recorded, count(*) FILTER (WHERE x.status <> 'cancelled' AND x.ends_at < now() AND g.id IS NULL) AS registers_missing`));
  const taught = await db('teaching_allocations as a').join('subjects as s', 's.id', 'a.subject_id').join('class_groups as c', 'c.id', 's.class_id').whereNull('a.ended_at')
    .modify((q) => { if (!own) q.whereIn('s.id', visible.clone()); if (lecturerId) q.where('a.lecturer_id', lecturerId); })
    .select('a.lecturer_id', 'a.role', 'a.planned_hours', 's.id', 's.name', 'c.name as class_name', db.raw('(SELECT count(*) FROM subject_learners l WHERE l.subject_id = s.id) AS students'));
  const marking = await db('coursework_marks as m').join('subjects as s', 's.id', 'm.subject_id').where('m.state', 'to_grade').whereNotNull('s.lecturer_id')
    .modify((q) => { if (!own) q.whereIn('s.id', visible.clone()); if (lecturerId) q.where('s.lecturer_id', lecturerId); }).groupBy('s.lecturer_id')
    .select('s.lecturer_id', db.raw('count(*) AS waiting, count(*) FILTER (WHERE m.due_at < ?) AS late', [new Date(Date.now() - days * 86_400_000)]));
  const ids = [...new Set([...sessions, ...taught].map((r) => r.lecturer_id))];
  const people = await db('users as u').join('persons as p', 'p.id', 'u.person_id').leftJoin('lecturer_limits as l', 'l.lecturer_id', 'u.id').whereIn('u.id', ids).orderBy(['p.last_name', 'p.first_name'])
    .select('u.id', 'l.max_weekly_hours', db.raw(`${personName()} as name`));
  const weeks = (until - new Date(`${start}T00:00:00Z`)) / (7 * 86_400_000);
  const nothing = { timetabledHours: 0, taughtHours: 0, sessions: 0, held: 0, cancelled: 0, notMadeUp: 0, coveredForOthers: 0, makeUps: 0, notRecorded: 0, registersMissing: 0 };
  return {
    from: start, to: end, markingDays: days, lecturers: people.map((p) => {
      const { lecturerId: _, ...s } = out(sessions.find((x) => x.lecturer_id === p.id)) ?? nothing;
      const m = marking.find((x) => x.lecturer_id === p.id);
      return {
        lecturer: { _id: p.id, fullName: p.name }, ...s, taughtHours: Math.round(s.taughtHours * 10) / 10, averageWeeklyHours: Math.round((s.timetabledHours / weeks) * 10) / 10, maxWeeklyHours: p.max_weekly_hours,
        workToMark: m?.waiting ?? 0, markingOverdue: m?.late ?? 0, subjects: taught.filter((t) => t.lecturer_id === p.id).map(({ lecturer_id, ...t }) => out(t)),
      };
    }),
  };
};

// ---- Lesson plans and coverage ----

export const listLessons = async (actor, subjectId) => {
  const { reader } = await enterSubject(db, actor, subjectId);
  const rows = await db('lesson_plans').where({ subject_id: subjectId }).whereNull('removed_at').orderBy(['position', 'created_at']);
  return outAll(reader ? rows : rows.map(({ id, position, week, title, objectives }) => ({ id, position, week, title, objectives })));
};
export const saveLesson = (actor, { subjectId, id }, b) => db.transaction(async (trx) => {
  const before = id && await trx('lesson_plans').where({ id }).whereNull('removed_at').first();
  if (id && !before) throw new HttpError(404, 'Lesson not found');
  await enterAsTeacher(trx, actor, before?.subject_id ?? subjectId);
  const patch = pick(b, ['position', 'week', 'title', 'objectives', 'content', 'activities', 'plannedMinutes']);
  if (before && !Object.keys(patch).length) throw new HttpError(400, 'Nothing to update');
  if (!before && !patch.position) patch.position = ((await trx('lesson_plans').where({ subject_id: subjectId }).whereNull('removed_at').max({ n: 'position' }).first()).n ?? 0) + 1;
  const [row] = before ? await trx('lesson_plans').where({ id }).update(patch).returning('*') : await trx('lesson_plans').insert({ ...patch, subject_id: subjectId, created_by: actor.id }).returning('*');
  await audit(trx, actor, `lesson.${before ? 'updated' : 'created'}`, 'lesson_plan', row.id, { after: b });
  return out(row);
});
export const removeLesson = (actor, id) => db.transaction(async (trx) => {
  const l = await trx('lesson_plans').where({ id }).whereNull('removed_at').first();
  if (!l) throw new HttpError(404, 'Lesson not found');
  await enterAsTeacher(trx, actor, l.subject_id);
  await trx('lesson_plans').where({ id }).update({ removed_at: trx.fn.now() });
  await audit(trx, actor, 'lesson.removed', 'lesson_plan', id);
});

const share = (a, b) => (b ? Math.round((a / b) * 1000) / 10 : null);
export const coverage = async (actor, f) => {
  const q = subjectBase().leftJoin('courses as cr', 'cr.id', 'o.course_id').leftJoin('users as u', 'u.id', 's.lecturer_id').leftJoin('persons as p', 'p.id', 'u.person_id').orderBy(['c.name', 's.name']).limit(500)
    .select('cr.contact_hours', db.raw(`${personName()} as lecturer_name`), db.raw(`
      (SELECT count(*) FROM lesson_plans l WHERE l.subject_id = s.id AND l.removed_at IS NULL) AS lessons,
      (SELECT count(DISTINCT l.id) FROM lesson_plans l JOIN session_lessons x ON x.lesson_id = l.id AND x.completed WHERE l.subject_id = s.id AND l.removed_at IS NULL) AS lessons_done,
      (SELECT count(*) FROM class_sessions x WHERE x.subject_id = s.id AND x.status <> 'cancelled') AS sessions,
      (SELECT count(*) FROM class_sessions x WHERE x.subject_id = s.id AND x.status = 'held') AS held,
      (SELECT count(*) FROM class_sessions x WHERE x.subject_id = s.id AND x.status <> 'cancelled' AND x.ends_at < now()) AS due,
      (SELECT coalesce(sum(x.taught_minutes), 0) / 60.0 FROM class_sessions x WHERE x.subject_id = s.id)::float AS taught_hours`));
  q.where((w) => w.whereIn('s.id', db('teaching_allocations').where({ lecturer_id: actor.id }).whereNull('ended_at').select('subject_id')).orWhere((a) => scopeQuery(a, actor, 'teaching.read', SUBJECT_SCOPE)));
  const eq = { subjectId: 's.id', classId: 's.class_id', lecturerId: 's.lecturer_id', termId: 'o.term_id', campusId: SUBJECT_SCOPE.campusId };
  for (const [k, col] of Object.entries(eq)) if (f[k]) q.where(col, f[k]);
  return (await q).map((r) => {
    const covered = share(r.lessons_done, r.lessons);
    const elapsed = share(r.due, r.sessions);
    return {
      subject: { _id: r.id, name: r.name, code: r.code }, class: { _id: r.class_id, name: r.class_name }, lecturer: r.lecturer_id ? { _id: r.lecturer_id, fullName: r.lecturer_name } : null,
      lessonsPlanned: r.lessons, lessonsCompleted: r.lessons_done, coveragePercentage: covered, sessionsPlanned: r.sessions, sessionsHeld: r.held, sessionsPast: r.due, timeElapsedPercentage: elapsed,
      taughtHours: Math.round(r.taught_hours * 10) / 10, contactHours: r.contact_hours, behind: covered !== null && elapsed !== null && covered + 10 < elapsed,
    };
  });
};

// ---- Lecturer home screen ----

export const lecturerHome = async (actor) => {
  const since = new Date(Date.now() - 30 * 86_400_000);
  const open = () => db('class_sessions as x').join('subjects as s', 's.id', 'x.subject_id').where('x.lecturer_id', actor.id).whereBetween('x.starts_at', [since, new Date()]).where('x.ends_at', '<', new Date())
    .orderBy('x.starts_at').select('x.id', 'x.starts_at', 's.name as subject_name');
  const mine = db('teaching_allocations').where({ lecturer_id: actor.id }).whereNull('ended_at').select('subject_id');
  return {
    timetable: (await myTimetable(actor, {})).filter((s) => s.role === 'lecturer'),
    registersMissing: outAll(await open().whereNot('x.status', 'cancelled').whereNotExists(db('attendance_registers as g').whereRaw('g.session_id = x.id'))),
    sessionsToRecord: outAll(await open().where('x.status', 'scheduled')),
    workToMark: outAll(await db('coursework_marks as m').join('subjects as s', 's.id', 'm.subject_id').whereIn('m.subject_id', mine).where('m.state', 'to_grade').groupBy('m.kind', 'm.item_id', 'm.title', 's.name')
      .orderByRaw('min(m.due_at)').select('m.kind', 'm.item_id as id', 'm.title', 's.name as subject_name', db.raw('count(*) AS waiting, min(m.due_at) AS due_at'))),
    attendanceAlerts: (await db('learner_alerts').whereIn('subject_id', mine.clone()).whereNull('closed_at').count({ n: '*' }).first()).n,
  };
};

// ---- What students say, and observations ----

const loadEvaluation = async (conn, id) => {
  const e = await conn('teaching_evaluations').where({ id }).first();
  if (!e) throw new HttpError(404, 'Evaluation not found');
  return e;
};
export const createEvaluation = (actor, subjectId, b) => db.transaction(async (trx) => {
  const s = await loadSubject(trx, subjectId);
  assertCan(actor, 'teaching.observe', scopeOfSubject(s));
  const lecturerId = b.lecturerId ?? s.lecturer_id;
  if (!lecturerId) throw new HttpError(409, 'This subject has no lecturer');
  if (lecturerId === actor.id) throw new HttpError(403, 'Someone else must evaluate your teaching');
  await assertLecturer(trx, lecturerId);
  if (new Set(b.questions.map((q) => q.key)).size !== b.questions.length) throw new HttpError(400, 'Each question needs its own key');
  if (new Date(b.closesAt) <= new Date(b.opensAt)) throw new HttpError(400, 'The closing time must be after the opening time');
  const [e] = await trx('teaching_evaluations').insert({ ...pick(b, ['title', 'opensAt', 'closesAt']), questions: JSON.stringify(b.questions.map(({ key, label, type }) => ({ key, label, type }))), subject_id: subjectId, lecturer_id: lecturerId, created_by: actor.id }).returning('*');
  await audit(trx, actor, 'evaluation.created', 'teaching_evaluation', e.id, { after: e });
  await tellLearners(trx, subjectId, 'evaluation_open', `${s.name}: tell us about the teaching`, `${b.title} is open until ${when(e.closes_at)}. Your answers are anonymous.`);
  return out(e);
});
export const listEvaluations = async (actor, subjectId) => {
  const { studentId } = await enterSubject(db, actor, subjectId);
  const rows = await db('teaching_evaluations').where({ subject_id: subjectId }).orderBy('opens_at', 'desc').modify((q) => { if (studentId) q.where('opens_at', '<=', db.fn.now()); });
  const answered = studentId ? await db('evaluation_participants').where({ student_id: studentId }).pluck('evaluation_id') : [];
  return rows.map((e) => ({ ...out(e), ...(studentId ? { answered: answered.includes(e.id) } : {}) }));
};
// The audit trail is left out here on purpose: an entry would tie a student to the time of an answer.
export const answerEvaluation = (actor, id, answers) => db.transaction(async (trx) => {
  const e = await loadEvaluation(trx, id);
  const studentId = await enterAsLearner(trx, actor, e.subject_id);
  if (e.opens_at > new Date() || e.closes_at < new Date()) throw new HttpError(409, 'This evaluation is not open');
  const clean = {};
  for (const q of e.questions) {
    const v = answers[q.key];
    if (v === undefined || v === null || v === '') continue;
    if (q.type === 'rating' ? !(Number.isInteger(v) && v >= 1 && v <= 5) : !(typeof v === 'string' && v.length <= 2000)) throw new HttpError(400, `"${q.label}" ${q.type === 'rating' ? 'needs a rating from 1 to 5' : 'needs text of at most 2000 characters'}`);
    clean[q.key] = v;
  }
  if (!Object.keys(clean).length) throw new HttpError(400, 'Answer at least one question');
  const added = await trx('evaluation_participants').insert({ evaluation_id: id, student_id: studentId }).onConflict().ignore().returning('student_id');
  if (!added.length) throw new HttpError(409, 'You have already answered');
  await trx('evaluation_answers').insert({ evaluation_id: id, answers: JSON.stringify(clean) });
});
// The lecturer sees results only after it closes. Small classes get no results, because people could be recognised.
export const evaluationResults = async (actor, id) => {
  const e = await loadEvaluation(db, id);
  if (e.lecturer_id !== actor.id) assertCan(actor, 'teaching.read', scopeOfSubject(await loadSubject(db, e.subject_id)));
  if (e.closes_at > new Date()) throw new HttpError(409, 'Results are shown after the evaluation closes');
  const answers = await db('evaluation_answers').where({ evaluation_id: id }).orderBy('id').pluck('answers');
  const least = await getSetting('teaching.evaluation_minimum_responses');
  const { n: invited } = await db('subject_learners').where({ subject_id: e.subject_id }).count({ n: '*' }).first();
  const base = { _id: e.id, title: e.title, responses: answers.length, invited, minimumResponses: least };
  if (answers.length < least) return { ...base, questions: null };
  return { ...base, questions: e.questions.map((q) => {
    const given = answers.map((a) => a[q.key]).filter((v) => v !== undefined);
    return q.type === 'rating' ? { ...q, answered: given.length, average: given.length ? Math.round((given.reduce((a, b) => a + b, 0) / given.length) * 100) / 100 : null, counts: [1, 2, 3, 4, 5].map((r) => given.filter((v) => v === r).length) }
      : { ...q, answered: given.length, comments: given };
  }) };
};

export const addObservation = (actor, subjectId, b) => db.transaction(async (trx) => {
  const s = await loadSubject(trx, subjectId);
  assertCan(actor, 'teaching.observe', scopeOfSubject(s));
  let lecturerId = b.lecturerId ?? s.lecturer_id;
  if (b.sessionId) {
    const x = await trx('class_sessions').where({ id: b.sessionId, subject_id: subjectId }).first();
    if (!x) throw new HttpError(404, 'Session not found');
    lecturerId = x.lecturer_id;
  }
  if (!lecturerId) throw new HttpError(409, 'This subject has no lecturer');
  if (lecturerId === actor.id) throw new HttpError(403, 'Someone else must observe your teaching');
  await assertLecturer(trx, lecturerId);
  const [row] = await trx('teaching_observations').insert({ ...pick(b, ['sessionId', 'observedOn', 'strengths', 'improvements', 'rating']), subject_id: subjectId, lecturer_id: lecturerId, observer_id: actor.id }).returning('*');
  await audit(trx, actor, 'observation.recorded', 'teaching_observation', row.id, { after: { subjectId, lecturerId } });
  await tellUser(trx, lecturerId, 'observation_recorded', `${s.name}: teaching observation`, 'An observation of your teaching was recorded. Sign in to read it and respond.');
  return out(row);
});
export const listObservations = async (actor, { lecturerId, subjectId }) => {
  const rows = await db('teaching_observations as v').whereIn('v.subject_id', scopeQuery(subjectBase().clearSelect().select('s.id'), actor, 'teaching.read', SUBJECT_SCOPE)).orWhere('v.lecturer_id', actor.id).orderBy('v.observed_on', 'desc').limit(500);
  return outAll(rows.filter((r) => (!lecturerId || r.lecturer_id === lecturerId) && (!subjectId || r.subject_id === subjectId)));
};
export const respondToObservation = (actor, id, response) => db.transaction(async (trx) => {
  const n = await trx('teaching_observations').where({ id, lecturer_id: actor.id }).update({ lecturer_response: response });
  if (!n) throw new HttpError(404, 'Observation not found');
  await audit(trx, actor, 'observation.answered', 'teaching_observation', id);
});
