// Exam timetable, rooms, invigilators, candidate lists, seating, attendance and incidents.
import db from '../config/db.js';
import HttpError from '../utils/httpError.js';
import { out, outAll, pick } from '../utils/rows.js';
import { assertCan, can } from './access.service.js';
import { audit } from './audit.service.js';
import { loadGradebook, scopeOf } from './gradebook.service.js';
import { markSource } from './markSource.service.js';
import { notifyPerson } from './notification.service.js';
import { ownStudent } from './people.service.js';
import { assertNotStarted, moveDeadlines, myOnlineExams } from './examPaper.service.js';
import { getSetting } from './settings.service.js';

const nameSql = "p.first_name || ' ' || p.last_name";

// ---- Periods ----

const loadPeriod = async (conn, id, { lock = false } = {}) => {
  const p = await conn('exam_periods').where({ id }).modify((q) => { if (lock) q.forUpdate(); }).first();
  if (!p) throw new HttpError(404, 'Exam period not found');
  return p;
};
export const createPeriod = (actor, b) => db.transaction(async (trx) => {
  assertCan(actor, 'exams.manage', { campusId: b.campusId });
  const [p] = await trx('exam_periods').insert({ ...pick(b, ['name', 'termId', 'campusId']), created_by: actor.id }).returning('*');
  await audit(trx, actor, 'exam_period.created', 'exam_period', p.id, { after: p });
  return out(p);
});
export const listPeriods = async () => outAll(await db('exam_periods').orderBy('created_at', 'desc'));

const examQuery = (conn = db) => conn('exams as x').join('exam_periods as ep', 'ep.id', 'x.period_id').join('gradebooks as g', 'g.id', 'x.gradebook_id')
  .join('subjects as s', 's.id', 'g.subject_id').join('class_groups as c', 'c.id', 'g.class_id').leftJoin('exam_papers as pp', 'pp.exam_id', 'x.id')
  .select('x.*', 'ep.status as period_status', 'ep.name as period_name', 'g.subject_id', 's.name as subject_name', 's.code as subject_code', 'c.name as class_name', 'g.kind as gradebook_kind', 'pp.id as paper_id', 'pp.status as paper_status').orderBy('x.starts_at');
const loadExam = async (trx, id) => {
  await trx('exams').where({ id }).forUpdate().first('id');
  const x = await examQuery(trx).where('x.id', id).first();
  if (!x) throw new HttpError(404, 'Exam not found');
  return { x, scope: scopeOf(await loadGradebook(trx, x.gradebook_id)) };
};
const manage = async (trx, actor, id) => {
  const { x, scope } = await loadExam(trx, id);
  assertCan(actor, 'exams.manage', scope);
  if (x.status === 'cancelled') throw new HttpError(409, 'This exam is cancelled');
  return x;
};
const invigilates = (conn, actor, examId) => conn('exam_invigilators as i').join('exam_sittings as s', 's.id', 'i.sitting_id').where({ 's.exam_id': examId, 'i.user_id': actor.id }).first('i.sitting_id');

// ---- Exams ----

export const createExam = (actor, periodId, b) => db.transaction(async (trx) => {
  await loadPeriod(trx, periodId, { lock: true });
  const g = await loadGradebook(trx, b.gradebookId);
  assertCan(actor, 'exams.manage', scopeOf(g));
  const [x] = await trx('exams').insert({
    period_id: periodId, gradebook_id: g.id, component_id: b.componentId ?? null, title: b.title ?? g.subject_name, starts_at: b.startsAt, ends_at: b.endsAt, instructions: b.instructions ?? null, created_by: actor.id,
  }).returning('*');
  await audit(trx, actor, 'exam.created', 'exam', x.id, { after: x });
  await fillCandidates(trx, actor, x.id);
  return detail(trx, actor, x.id);
});

const tellCandidates = async (trx, examId, subject, body) => {
  for (const personId of await trx('exam_candidates as k').join('students as s', 's.id', 'k.student_id').where('k.exam_id', examId).pluck('s.person_id')) {
    await notifyPerson(trx, personId, 'exam_changed', subject, body, { category: 'academic' });
  }
};
const when = (d) => `${new Date(d).toISOString().slice(0, 16).replace('T', ' ')} GMT`; // Sierra Leone is on GMT all year

export const updateExam = (actor, id, b) => db.transaction(async (trx) => {
  const x = await manage(trx, actor, id);
  const patch = pick(b, ['title', 'startsAt', 'endsAt', 'instructions', 'componentId']);
  if (!Object.keys(patch).length) throw new HttpError(400, 'Nothing to update');
  await assertNotStarted(trx, x, patch);
  await trx('exams').where({ id }).update(patch);
  if (patch.starts_at || patch.ends_at) {
    const sittings = await trx('exam_sittings as s').join('room_bookings as rb', 'rb.id', 's.booking_id').where('s.exam_id', id).select('s.id', 's.capacity', 'rb.room_id');
    const invigilators = await trx('exam_invigilators').whereIn('sitting_id', sittings.map((s) => s.id));
    await writeSittings(trx, actor, id, sittings.map((s) => ({
      roomId: s.room_id, capacity: s.capacity, invigilators: invigilators.filter((i) => i.sitting_id === s.id).map((i) => ({ userId: i.user_id, lead: i.is_lead })),
    })));
  }
  await audit(trx, actor, 'exam.updated', 'exam', id, { before: x, after: b });
  if (x.period_status === 'published') {
    await assertNoProblems(trx, x.period_id, id);
    const now = await trx('exams').where({ id }).first();
    await tellCandidates(trx, id, `Exam changed: ${now.title}`, `${now.title} is now from ${when(now.starts_at)} to ${when(now.ends_at)}. Sign in to check your room and seat.`);
  }
  return detail(trx, actor, id);
});
export const cancelExam = (actor, id, reason) => db.transaction(async (trx) => {
  const x = await manage(trx, actor, id);
  await trx('exams').where({ id }).update({ status: 'cancelled' });
  await releaseBookings(trx, id, { keepSittings: true });
  await audit(trx, actor, 'exam.cancelled', 'exam', id, { after: { reason } });
  if (x.period_status === 'published') await tellCandidates(trx, id, `Exam cancelled: ${x.title}`, `${x.title} on ${when(x.starts_at)} is cancelled.\n\n${reason}`);
});

// ---- Rooms and invigilators ----

// A booking is freed once no live exam uses it.
const releaseBookings = async (trx, examId, { keepSittings = false } = {}) => {
  const ids = await trx('exam_sittings').where({ exam_id: examId }).pluck('booking_id');
  if (!keepSittings) {
    await trx('exam_candidates').where({ exam_id: examId }).update({ sitting_id: null, seat: null });
    await trx('exam_sittings').where({ exam_id: examId }).del();
  }
  await trx('room_bookings as b').whereIn('b.id', ids).whereNotExists(trx('exam_sittings as s').join('exams as x', 'x.id', 's.exam_id').whereRaw('s.booking_id = b.id').where('x.status', 'scheduled').select(trx.raw('1')))
    .update({ cancelled_at: trx.fn.now() });
};
const writeSittings = async (trx, actor, examId, sittings) => {
  const x = await trx('exams').where({ id: examId }).first();
  const seated = await trx('exam_candidates').where({ exam_id: examId }).whereNotNull('sitting_id').first('student_id');
  await releaseBookings(trx, examId);
  if (new Set(sittings.map((s) => s.roomId)).size !== sittings.length) throw new HttpError(400, 'A room appears twice');
  for (const s of sittings) {
    const room = await trx('rooms').where({ id: s.roomId, status: 'active' }).forUpdate().first();
    if (!room) throw new HttpError(404, 'Room not found or out of use');
    const shared = await trx('room_bookings').where({ room_id: room.id, purpose: 'exam', starts_at: x.starts_at, ends_at: x.ends_at }).whereNull('cancelled_at').first();
    const used = shared ? (await trx('exam_sittings').where({ booking_id: shared.id }).sum({ n: 'capacity' }).first()).n ?? 0 : 0;
    const capacity = s.capacity ?? room.capacity - used;
    if (capacity < 1 || capacity + Number(used) > room.capacity) throw new HttpError(409, `${room.name} has ${room.capacity - used} of ${room.capacity} seats left at that time`);
    let booking = shared;
    if (!booking) {
      const busy = await trx('room_bookings').where({ room_id: room.id }).whereNull('cancelled_at').where('starts_at', '<', x.ends_at).where('ends_at', '>', x.starts_at).first();
      if (busy) throw new HttpError(409, `${room.name} is already booked from ${when(busy.starts_at)} to ${when(busy.ends_at)}`);
      [booking] = await trx('room_bookings').insert({ room_id: room.id, starts_at: x.starts_at, ends_at: x.ends_at, purpose: 'exam', title: x.title, reference_id: examId, booked_by: actor.id }).returning('*');
    }
    const [sitting] = await trx('exam_sittings').insert({ exam_id: examId, booking_id: booking.id, capacity }).returning('id');
    for (const i of s.invigilators ?? []) {
      const u = await trx('users').where({ id: i.userId, status: 'active' }).whereIn('portal_role', ['lecturer', 'admin', 'super_admin']).first('id');
      if (!u) throw new HttpError(400, 'Invigilators must be active staff');
      await trx('exam_invigilators').insert({ sitting_id: sitting.id, user_id: i.userId, is_lead: i.lead ?? false });
    }
  }
  if (seated) await seat(trx, examId);
};
export const setSittings = (actor, id, sittings) => db.transaction(async (trx) => {
  const x = await manage(trx, actor, id);
  await writeSittings(trx, actor, id, sittings);
  await audit(trx, actor, 'exam.rooms_set', 'exam', id, { after: { sittings } });
  if (x.period_status === 'published') {
    await seat(trx, id);
    await assertNoProblems(trx, x.period_id, id);
    await tellCandidates(trx, id, `Exam room changed: ${x.title}`, 'Your room or seat may have changed. Sign in to check.');
  }
  return detail(trx, actor, id);
});

// ---- Candidates and seating ----

// Adds anyone new on the class list and drops anyone who left. Decisions already made about a candidate are kept.
const fillCandidates = async (trx, actor, examId) => {
  const x = await trx('exams').where({ id: examId }).first();
  const g = await loadGradebook(trx, x.gradebook_id);
  const roster = g.kind === 'resit' ? await trx('gradebook_candidates').where({ gradebook_id: g.id }).pluck('student_id') : await trx('subject_learners').where({ subject_id: g.subject_id }).pluck('student_id');
  const existing = await trx('exam_candidates').where({ exam_id: examId });
  const gone = existing.filter((k) => !roster.includes(k.student_id) && !k.attendance).map((k) => k.student_id);
  await trx('exam_candidates').where({ exam_id: examId }).whereIn('student_id', gone).del();
  const added = roster.filter((id) => !existing.some((k) => k.student_id === id));
  const threshold = await getSetting('attendance.exam_threshold', trx);
  const attendance = g.kind === 'resit' ? new Map() : new Map((await markSource('attendance').marks(trx, g.subject_id)).map((m) => [m.studentId, m.score]));
  for (const studentId of added) {
    const pct = attendance.get(studentId); // no register taken means nothing to hold against the student
    const low = pct !== undefined && pct !== null && pct < threshold;
    await trx('exam_candidates').insert({ exam_id: examId, student_id: studentId, eligible: !low, eligibility_note: low ? `Attendance ${pct}% is below ${threshold}%` : null });
  }
  if (added.length || gone.length) await audit(trx, actor, 'exam.candidates_refreshed', 'exam', examId, { after: { added, removed: gone } });
};
export const refreshCandidates = (actor, id) => db.transaction(async (trx) => {
  await manage(trx, actor, id);
  await fillCandidates(trx, actor, id);
  return detail(trx, actor, id);
});

const takenSeats = (trx, bookingId) => trx('exam_candidates as k').join('exam_sittings as s', 's.id', 'k.sitting_id').where('s.booking_id', bookingId).pluck('k.seat');
// Fills rooms in order of student number. Seats already given stay as they are.
const seat = async (trx, examId) => {
  const waiting = await trx('exam_candidates as k').join('students as s', 's.id', 'k.student_id').where({ 'k.exam_id': examId, 'k.eligible': true }).whereNull('k.sitting_id').orderBy('s.student_number').pluck('k.student_id');
  for (const s of await trx('exam_sittings').where({ exam_id: examId }).orderBy('capacity', 'desc')) {
    const taken = new Set(await takenSeats(trx, s.booking_id));
    let free = s.capacity - (await trx('exam_candidates').where({ sitting_id: s.id }).count({ n: '*' }).first()).n;
    for (let n = 1; free > 0 && waiting.length; n += 1) {
      if (taken.has(n)) continue;
      await trx('exam_candidates').where({ exam_id: examId, student_id: waiting.shift() }).update({ sitting_id: s.id, seat: n });
      free -= 1;
    }
  }
  if (waiting.length) throw new HttpError(409, `${waiting.length} candidates have no seat. Add a room`);
};
export const assignSeats = (actor, id) => db.transaction(async (trx) => {
  await manage(trx, actor, id);
  if (!(await trx('exam_sittings').where({ exam_id: id }).first('id'))) throw new HttpError(409, 'Add a room first');
  await seat(trx, id);
  await audit(trx, actor, 'exam.seated', 'exam', id);
  return detail(trx, actor, id);
});
export const updateCandidate = (actor, id, studentId, b) => db.transaction(async (trx) => {
  const x = await manage(trx, actor, id);
  const before = await trx('exam_candidates').where({ exam_id: id, student_id: studentId }).forUpdate().first();
  if (!before) throw new HttpError(404, 'The student is not a candidate for this exam');
  const patch = pick(b, ['arrangements', 'extraMinutes', 'eligible', 'eligibilityNote', 'sittingId', 'seat']);
  if (!Object.keys(patch).length) throw new HttpError(400, 'Nothing to update');
  if (patch.eligible !== undefined && !patch.eligibility_note) throw new HttpError(400, 'Give the reason in eligibilityNote');
  if (patch.eligible === false) Object.assign(patch, { sitting_id: null, seat: null });
  if (patch.sitting_id) {
    const s = await trx('exam_sittings').where({ id: patch.sitting_id, exam_id: id }).forUpdate().first();
    if (!s) throw new HttpError(404, 'Room not found for this exam');
    if (!patch.seat) throw new HttpError(400, 'Give a seat number');
    const { n } = await trx('exam_candidates').where({ sitting_id: s.id }).whereNot({ student_id: studentId }).count({ n: '*' }).first();
    if (n >= s.capacity) throw new HttpError(409, 'That room is full for this exam');
    const own = before.sitting_id ? (await trx('exam_sittings').where({ id: before.sitting_id }).first()).booking_id === s.booking_id && before.seat === patch.seat : false;
    if (!own && (await takenSeats(trx, s.booking_id)).includes(patch.seat)) throw new HttpError(409, 'That seat is taken');
  }
  await trx('exam_candidates').where({ exam_id: id, student_id: studentId }).update(patch);
  if (patch.extra_minutes !== undefined) await moveDeadlines(trx, actor, x, [studentId], patch.extra_minutes - before.extra_minutes);
  await audit(trx, actor, 'exam.candidate_updated', 'exam', id, { before: { studentId, ...out(before) }, after: { studentId, ...b } });
  if (x.period_status === 'published') {
    const { person_id: personId } = await trx('students').where({ id: studentId }).first('person_id');
    await notifyPerson(trx, personId, 'exam_changed', `Exam details changed: ${x.title}`, 'Your exam details have changed. Sign in to check your room, seat and arrangements.', { category: 'academic' });
  }
  return detail(trx, actor, id);
});

// ---- Checks and publication ----

const problems = async (conn, periodId, examId) => {
  const exams = await conn('exams').where({ period_id: periodId, status: 'scheduled' }).modify((q) => { if (examId) q.where({ id: examId }); });
  const found = [];
  const add = (x, message) => found.push({ examId: x.id, message: `${x.title}: ${message}` });
  for (const x of exams) {
    const k = await conn('exam_candidates').where({ exam_id: x.id }).first(conn.raw('count(*) AS total, count(*) FILTER (WHERE eligible AND sitting_id IS NULL) AS unseated'));
    if (!k.total) add(x, 'there are no candidates');
    if (k.unseated) add(x, `${k.unseated} candidates have no seat`);
    const bare = await conn('exam_sittings as s').leftJoin('exam_invigilators as i', 'i.sitting_id', 's.id').where('s.exam_id', x.id).whereNull('i.user_id').count({ n: '*' }).first();
    if (bare.n) add(x, `${bare.n} rooms have no invigilator`);
    // Clashes are checked against every other live exam in this period or already published, with extra time counted.
    const { rows: students } = await conn.raw(`SELECT DISTINCT s.student_number, y.title FROM exam_candidates k JOIN students s ON s.id = k.student_id
        JOIN exam_candidates j ON j.student_id = k.student_id AND j.exam_id <> k.exam_id AND j.eligible JOIN exams y ON y.id = j.exam_id AND y.status = 'scheduled'
        JOIN exam_periods ep ON ep.id = y.period_id AND (ep.id = ? OR ep.status = 'published')
      WHERE k.exam_id = ? AND k.eligible AND y.starts_at < ?::timestamptz + make_interval(mins => k.extra_minutes) AND y.ends_at + make_interval(mins => j.extra_minutes) > ?::timestamptz`, [periodId, x.id, x.ends_at, x.starts_at]);
    students.forEach((s) => add(x, `student ${s.student_number} also sits ${s.title} at that time`));
    const { rows: staff } = await conn.raw(`SELECT DISTINCT ${nameSql} AS name, y.title FROM exam_invigilators i JOIN exam_sittings s ON s.id = i.sitting_id
        JOIN exam_invigilators j ON j.user_id = i.user_id JOIN exam_sittings t ON t.id = j.sitting_id AND t.exam_id <> s.exam_id AND t.booking_id <> s.booking_id
        JOIN exams y ON y.id = t.exam_id AND y.status = 'scheduled' JOIN exam_periods ep ON ep.id = y.period_id AND (ep.id = ? OR ep.status = 'published')
        JOIN users u ON u.id = i.user_id JOIN persons p ON p.id = u.person_id
      WHERE s.exam_id = ? AND y.starts_at < ? AND y.ends_at > ?`, [periodId, x.id, x.ends_at, x.starts_at]);
    staff.forEach((s) => add(x, `${s.name} also invigilates ${s.title} at that time`));
  }
  return found;
};
const assertNoProblems = async (trx, periodId, examId) => {
  const found = await problems(trx, periodId, examId);
  if (found.length) throw new HttpError(409, found.length === 1 ? found[0].message : `${found.length} problems need fixing first`, found);
};
const examsInReach = async (actor, periodId, permissions) => {
  const rows = await examQuery().where('x.period_id', periodId);
  const ok = await Promise.all(rows.map(async (x) => { const scope = scopeOf(await loadGradebook(db, x.gradebook_id)); return permissions.some((p) => can(actor, p, scope)); }));
  return rows.filter((_, i) => ok[i]);
};
export const getPeriod = async (actor, id) => {
  const p = await loadPeriod(db, id);
  const exams = await examsInReach(actor, id, ['exams.manage', 'exams.read']);
  const mine = new Set(exams.map((x) => x.id));
  return { ...out(p), exams: outAll(exams), problems: (await problems(db, id)).filter((x) => mine.has(x.examId)) };
};
export const publishPeriod = (actor, id) => db.transaction(async (trx) => {
  const p = await loadPeriod(trx, id, { lock: true });
  assertCan(actor, 'exams.manage', { campusId: p.campus_id });
  if (p.status === 'published') throw new HttpError(409, 'This timetable is already published');
  if (!(await trx('exams').where({ period_id: id, status: 'scheduled' }).first('id'))) throw new HttpError(409, 'Add exams first');
  await assertNoProblems(trx, id);
  await trx('exam_periods').where({ id }).update({ status: 'published', published_by: actor.id, published_at: trx.fn.now() });
  await audit(trx, actor, 'exam_period.published', 'exam_period', id);
  const people = await trx('exam_candidates as k').join('exams as x', 'x.id', 'k.exam_id').join('students as s', 's.id', 'k.student_id').where({ 'x.period_id': id, 'x.status': 'scheduled' }).distinct('s.person_id').pluck('s.person_id');
  for (const personId of people) await notifyPerson(trx, personId, 'exam_timetable', `${p.name}: timetable published`, 'Your exam timetable is ready. Sign in to see dates, rooms and seats.', { category: 'academic' });
});

// ---- Reading ----

const roomsOf = (conn, examIds) => conn('exam_sittings as s').join('room_bookings as b', 'b.id', 's.booking_id').join('rooms as r', 'r.id', 'b.room_id').join('campuses as c', 'c.id', 'r.campus_id')
  .whereIn('s.exam_id', examIds).select('s.id', 's.exam_id', 's.capacity', 'r.id as room_id', 'r.name as room', 'r.code as room_code', 'c.name as campus').orderBy('r.name');
const detail = async (conn, actor, id) => {
  const x = await examQuery(conn).where('x.id', id).first();
  if (!x) throw new HttpError(404, 'Exam not found');
  const scope = scopeOf(await loadGradebook(conn, x.gradebook_id));
  const staff = ['exams.manage', 'exams.read'].some((p) => can(actor, p, scope));
  const sitting = !staff && x.period_status === 'published' && await conn('exam_sittings as s').join('exam_invigilators as i', 'i.sitting_id', 's.id').where({ 's.exam_id': id, 'i.user_id': actor.id }).pluck('s.id');
  if (!staff && !sitting?.length) throw new HttpError(403, 'Access denied');
  const sittings = await roomsOf(conn, [id]);
  const invigilators = await conn('exam_invigilators as i').join('exam_sittings as s', 's.id', 'i.sitting_id').join('users as u', 'u.id', 'i.user_id').join('persons as p', 'p.id', 'u.person_id')
    .where('s.exam_id', id).select('i.sitting_id', 'i.user_id', 'i.is_lead as lead', conn.raw(`${nameSql} as name`));
  // An invigilator sees the candidates in their own room only.
  const candidates = await conn('exam_candidates as k').join('students as s', 's.id', 'k.student_id').join('persons as p', 'p.id', 's.person_id').where('k.exam_id', id)
    .modify((q) => { if (!staff) q.whereIn('k.sitting_id', sitting); }).select('k.*', 's.student_number', conn.raw(`${nameSql} as name`)).orderBy(['k.sitting_id', 'k.seat', 's.student_number']);
  return {
    ...out(x), sittings: sittings.filter((s) => staff || sitting.includes(s.id)).map((s) => ({ ...out(s), invigilators: outAll(invigilators.filter((i) => i.sitting_id === s.id)) })), candidates: outAll(candidates),
  };
};
export const getExam = (actor, id) => detail(db, actor, id);

export const myExams = async (actor) => {
  const student = await ownStudent(actor);
  const rows = await examQuery().join('exam_candidates as k', 'k.exam_id', 'x.id').where({ 'k.student_id': student.id, 'ep.status': 'published' })
    .select('k.sitting_id', 'k.seat', 'k.eligible', 'k.eligibility_note', 'k.arrangements', 'k.extra_minutes', 'k.attendance');
  const rooms = await roomsOf(db, rows.map((r) => r.id));
  const online = await myOnlineExams(student.id);
  return rows.map((r) => {
    const room = rooms.find((s) => s.id === r.sitting_id);
    return {
      id: r.id, title: r.title, period: r.period_name, subject: r.subject_name, subjectCode: r.subject_code, startsAt: r.starts_at, endsAt: new Date(r.ends_at.getTime() + r.extra_minutes * 60_000),
      status: r.status, instructions: r.instructions, room: room?.room ?? null, campus: room?.campus ?? null, seat: r.seat, eligible: r.eligible, eligibilityNote: r.eligible ? null : r.eligibility_note,
      arrangements: r.arrangements, attendance: r.attendance, online: online.get(r.id) ?? null,
    };
  });
};
export const myInvigilation = async (actor) => {
  const rows = await examQuery().join('exam_sittings as es', 'es.exam_id', 'x.id').join('exam_invigilators as i', 'i.sitting_id', 'es.id').where({ 'i.user_id': actor.id, 'ep.status': 'published' })
    .select('es.id as sitting_id', 'i.is_lead');
  const rooms = await roomsOf(db, rows.map((r) => r.id));
  return rows.map((r) => ({ id: r.id, title: r.title, startsAt: r.starts_at, endsAt: r.ends_at, status: r.status, lead: r.is_lead, sittingId: r.sitting_id, room: rooms.find((s) => s.id === r.sitting_id)?.room }));
};

// ---- On the day ----

const onDuty = async (trx, actor, id) => {
  const { x, scope } = await loadExam(trx, id);
  const duty = x.period_status === 'published' && await invigilates(trx, actor, id);
  const manager = can(actor, 'exams.manage', scope);
  if (!duty && !manager) throw new HttpError(403, 'You are not invigilating this exam');
  if (x.status === 'cancelled') throw new HttpError(409, 'This exam is cancelled');
  return { x, manager };
};
export const recordAttendance = (actor, id, records) => db.transaction(async (trx) => {
  const { x, manager } = await onDuty(trx, actor, id);
  if (new Date() < new Date(new Date(x.starts_at).getTime() - 60 * 60_000)) throw new HttpError(409, 'Attendance opens one hour before the exam');
  const mine = manager ? null : await trx('exam_sittings as s').join('exam_invigilators as i', 'i.sitting_id', 's.id').where({ 's.exam_id': id, 'i.user_id': actor.id }).pluck('s.id');
  const before = await trx('exam_candidates').where({ exam_id: id }).whereIn('student_id', records.map((r) => r.studentId));
  for (const r of records) {
    const k = before.find((b) => b.student_id === r.studentId);
    if (!k || (mine && !mine.includes(k.sitting_id))) throw new HttpError(404, 'A student is not on your candidate list');
    if (!k.eligible && r.attendance !== 'absent') throw new HttpError(409, 'A student who is not cleared to sit cannot be marked present');
    await trx('exam_candidates').where({ exam_id: id, student_id: r.studentId }).update({ attendance: r.attendance, attendance_by: actor.id, attendance_at: trx.fn.now() });
  }
  await audit(trx, actor, 'exam.attendance', 'exam', id, { before: before.map((b) => ({ studentId: b.student_id, attendance: b.attendance })), after: { records } });
});
export const reportIncident = (actor, id, b) => db.transaction(async (trx) => {
  await onDuty(trx, actor, id);
  if (b.studentId && !(await trx('exam_candidates').where({ exam_id: id, student_id: b.studentId }).first('student_id'))) throw new HttpError(404, 'The student is not a candidate for this exam');
  const [row] = await trx('exam_incidents').insert({
    exam_id: id, student_id: b.studentId ?? null, kind: b.kind, description: b.description, occurred_at: b.occurredAt ?? new Date(), reported_by: actor.id,
  }).returning('*');
  await audit(trx, actor, 'exam.incident', 'exam', id, { after: { incidentId: row.id, kind: b.kind } });
  return out(row);
});
export const listIncidents = async (actor, id) => {
  const { scope } = await db.transaction((trx) => loadExam(trx, id));
  const all = ['exams.manage', 'exams.read'].some((p) => can(actor, p, scope));
  return outAll(await db('exam_incidents as n').leftJoin('academic_cases as c', 'c.incident_id', 'n.id').where('n.exam_id', id).modify((q) => { if (!all) q.where('n.reported_by', actor.id); })
    .select('n.*', 'c.id as case_id').orderBy('n.occurred_at'));
};
