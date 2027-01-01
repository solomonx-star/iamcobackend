import { randomUUID } from 'crypto';
import db from '../config/db.js';
import HttpError from '../utils/httpError.js';
import { out, outAll, pick } from '../utils/rows.js';
import { assertCan, can, scopeQuery } from './access.service.js';
import { audit } from './audit.service.js';
import { assertLecturer } from './people.service.js';
import { getSetting } from './settings.service.js';
import { createMeeting } from './videoClass.service.js';
import {
  SUBJECT_SCOPE, TIME_ZONE, enterAsLearner, loadSubject, localDate, personName, scopeOfSubject, teachesSubject, tellLearners, tellTeachers, tellUser, when,
} from './subjectAccess.service.js';

// ---- Rooms, equipment and closed days ----

const PLACES = {
  room: { table: 'rooms', keys: ['campusId', 'code', 'name', 'kind', 'capacity', 'features', 'status'] },
  equipment: { table: 'equipment', keys: ['campusId', 'name', 'quantity', 'status'] },
  closure: { table: 'closure_days', keys: ['campusId', 'name', 'startsOn', 'endsOn'] },
};
export const listPlaces = async (type, { campusId }) => {
  const q = db(PLACES[type].table).orderBy(type === 'closure' ? 'starts_on' : 'name');
  if (campusId) q.where((w) => { w.where({ campus_id: campusId }); if (type === 'closure') w.orWhereNull('campus_id'); });
  return outAll(await q);
};
export const savePlace = (actor, type, id, body) => db.transaction(async (trx) => {
  const { table, keys } = PLACES[type];
  const patch = pick(body, keys);
  const before = id && await trx(table).where({ id }).forUpdate().first();
  if (id && !before) throw new HttpError(404, 'Not found');
  if (before) {
    assertCan(actor, 'rooms.manage', { campusId: before.campus_id });
    if (patch.campus_id && patch.campus_id !== before.campus_id && type !== 'closure') throw new HttpError(400, 'The campus cannot change');
    if (!Object.keys(patch).length) throw new HttpError(400, 'Nothing to update');
  }
  assertCan(actor, 'rooms.manage', { campusId: patch.campus_id ?? before?.campus_id });
  const [row] = before ? await trx(table).where({ id }).update(patch).returning('*') : await trx(table).insert(patch).returning('*');
  await audit(trx, actor, `${type}.${before ? 'updated' : 'created'}`, type, row.id, { before, after: row });
  return out(row);
});
export const removeClosure = (actor, id) => db.transaction(async (trx) => {
  const before = await trx('closure_days').where({ id }).first();
  if (!before) throw new HttpError(404, 'Not found');
  assertCan(actor, 'rooms.manage', { campusId: before.campus_id });
  await trx('closure_days').where({ id }).del();
  await audit(trx, actor, 'closure.removed', 'closure', id, { before });
});

const overlaps = (q, start, end, prefix = '') => q.where(`${prefix}starts_at`, '<', end).where(`${prefix}ends_at`, '>', start);
const range = ({ from, to }, days = 31) => {
  const start = new Date(from ?? localDate());
  const end = to ? new Date(`${to}T23:59:59.999Z`) : new Date(start.getTime() + 7 * 86_400_000);
  if (end < start || end - start > (days + 1) * 86_400_000) throw new HttpError(400, `Choose a period of at most ${days} days`);
  return [start, end];
};

export const roomBookings = async (roomId, q) => {
  const [start, end] = range(q, 120);
  return outAll(await overlaps(db('room_bookings').where({ room_id: roomId }).whereNull('cancelled_at').orderBy('starts_at'), start, end));
};
export const freeRooms = async ({ campusId, startsAt, endsAt, capacity, kind }) => {
  const q = db('rooms as r').where({ 'r.campus_id': campusId, 'r.status': 'active' }).orderBy('r.capacity')
    .whereNotExists(overlaps(db('room_bookings as b').whereRaw('b.room_id = r.id').whereNull('b.cancelled_at'), startsAt, endsAt, 'b.')).select('r.*');
  if (capacity) q.where('r.capacity', '>=', capacity);
  if (kind) q.where('r.kind', kind);
  return outAll(await q);
};
// Classes and exams book through their own modules, so this covers everything else.
export const bookRoom = (actor, roomId, b) => db.transaction(async (trx) => {
  const room = await trx('rooms').where({ id: roomId, status: 'active' }).first();
  if (!room) throw new HttpError(404, 'Room not found');
  assertCan(actor, 'rooms.book', { campusId: room.campus_id });
  if (await overlaps(trx('room_bookings').where({ room_id: roomId }).whereNull('cancelled_at'), b.startsAt, b.endsAt).first('id')) throw new HttpError(409, 'The room is already booked then');
  const [row] = await trx('room_bookings').insert({ room_id: roomId, starts_at: b.startsAt, ends_at: b.endsAt, purpose: b.purpose, title: b.title, booked_by: actor.id }).returning('*');
  await audit(trx, actor, 'room.booked', 'room', roomId, { after: row });
  return out(row);
});
export const cancelBooking = (actor, id) => db.transaction(async (trx) => {
  const b = await trx('room_bookings as b').join('rooms as r', 'r.id', 'b.room_id').where('b.id', id).whereNull('b.cancelled_at').first('b.*', 'r.campus_id');
  if (!b) throw new HttpError(404, 'Booking not found');
  assertCan(actor, 'rooms.book', { campusId: b.campus_id });
  if (['class', 'exam'].includes(b.purpose)) throw new HttpError(409, `Cancel the ${b.purpose} itself to free the room`);
  await trx('room_bookings').where({ id }).update({ cancelled_at: trx.fn.now() });
  await audit(trx, actor, 'room.booking_cancelled', 'room', b.room_id, { before: { title: b.title, startsAt: b.starts_at } });
});

// ---- Conflicts ----

// Only clashes a person can sensibly accept carry canOverride. Two places at once never does.
const findConflicts = async (trx, s, subject, equipment, exceptId) => {
  const found = [];
  const add = (type, message, canOverride = false) => found.push({ type, message, canOverride });
  const others = () => overlaps(trx('class_sessions as x').join('subjects as z', 'z.id', 'x.subject_id').whereNot('x.status', 'cancelled'), s.starts_at, s.ends_at, 'x.')
    .modify((q) => { if (exceptId) q.whereNot('x.id', exceptId); });

  const busy = await others().where('x.lecturer_id', s.lecturer_id).first('z.name', 'x.starts_at');
  if (busy) add('lecturer', `The lecturer is teaching ${busy.name} at ${when(busy.starts_at)}`);

  let campusId = subject.campus_id;
  if (s.room_id) {
    const room = await trx('rooms').where({ id: s.room_id }).first();
    if (!room) throw new HttpError(404, 'Room not found');
    if (subject.campus_id && room.campus_id !== subject.campus_id) add('room', `${room.name} is at another campus`, true);
    campusId = room.campus_id;
    if (room.status !== 'active') add('room', `${room.name} is out of use`);
    const taken = await overlaps(trx('room_bookings').where({ room_id: room.id }).whereNull('cancelled_at'), s.starts_at, s.ends_at)
      .modify((q) => { if (exceptId) q.whereRaw('reference_id IS DISTINCT FROM ?', [exceptId]); }).first();
    if (taken) add('room', `${room.name} is booked for ${taken.title || taken.purpose} at ${when(taken.starts_at)}`);
    const { n } = await trx('subject_learners').where({ subject_id: subject.id }).count({ n: '*' }).first();
    if (n > room.capacity) add('capacity', `${room.name} holds ${room.capacity} and the class has ${n}`, true);
  }
  if (s.meeting_link && await others().where('x.meeting_link', s.meeting_link).first('x.id')) add('online', 'Another class uses this meeting link at that time');

  for (const e of equipment) {
    const item = await trx('equipment').where({ id: e.equipmentId, status: 'active' }).first();
    if (!item) throw new HttpError(404, 'Equipment not found');
    const { used } = await others().join('session_equipment as q', 'q.session_id', 'x.id').where('q.equipment_id', item.id).sum({ used: 'q.quantity' }).first();
    if (Number(used ?? 0) + e.quantity > item.quantity) add('equipment', `Only ${Math.max(0, item.quantity - Number(used ?? 0))} of ${item.name} free then`);
  }

  // Shared learners are a clash. Before learners are known, two subjects of one class are treated as one too.
  const groups = await others().whereNot('x.subject_id', subject.id).select('z.name', 'x.starts_at', 'z.class_id',
    trx.raw('(SELECT count(*) FROM subject_learners a JOIN subject_learners b ON b.student_id = a.student_id WHERE a.subject_id = z.id AND b.subject_id = ?) AS shared', [subject.id]),
    trx.raw('EXISTS (SELECT 1 FROM subject_learners a WHERE a.subject_id = z.id) AND EXISTS (SELECT 1 FROM subject_learners b WHERE b.subject_id = ?) AS known', [subject.id]));
  for (const g of groups) {
    if (g.shared) add('students', `${g.shared} of these students have ${g.name} at ${when(g.starts_at)}`, true);
    else if (!g.known && g.class_id === subject.class_id) add('class', `The class has ${g.name} at ${when(g.starts_at)}`, true);
  }
  if (await others().where('x.subject_id', subject.id).first('x.id')) add('class', 'This subject already has a session then', true);

  const day = localDate(s.starts_at);
  const closed = await trx('closure_days').where('starts_on', '<=', localDate(s.ends_at)).where('ends_on', '>=', day)
    .where((q) => { q.whereNull('campus_id'); if (campusId) q.orWhere('campus_id', campusId); }).first();
  if (closed) add('closed', `The College is closed for ${closed.name}`, true);

  if (await overlaps(trx('lecturer_absences').where({ lecturer_id: s.lecturer_id }), s.starts_at, s.ends_at).first('id')) add('availability', 'The lecturer is away then', true);
  const hours = await trx('lecturer_availability').where({ lecturer_id: s.lecturer_id });
  if (hours.length) {
    const local = (d) => new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', second: '2-digit', timeZone: TIME_ZONE }).format(new Date(d));
    const weekday = new Date(`${day}T12:00:00Z`).getUTCDay() || 7;
    const fits = hours.some((h) => h.weekday === weekday && h.starts_at <= local(s.starts_at) && h.ends_at >= local(s.ends_at) && localDate(s.ends_at) === day
      && (!h.campus_id || !campusId || h.campus_id === campusId));
    if (!fits) add('availability', "This is outside the lecturer's available hours", true);
  }
  const own = await trx('lecturer_limits').where({ lecturer_id: s.lecturer_id }).first();
  const limit = own?.max_weekly_hours ?? await getSetting('teaching.max_weekly_hours', trx);
  if (limit) {
    const { rows: [w] } = await trx.raw(`SELECT coalesce(sum(extract(epoch FROM ends_at - starts_at)) / 3600, 0)::float AS hours FROM class_sessions
      WHERE lecturer_id = ? AND status <> 'cancelled' AND id IS DISTINCT FROM ? AND date_trunc('week', starts_at AT TIME ZONE ?) = date_trunc('week', ?::timestamptz AT TIME ZONE ?)`,
    [s.lecturer_id, exceptId ?? null, TIME_ZONE, s.starts_at, TIME_ZONE]);
    const total = w.hours + (new Date(s.ends_at) - new Date(s.starts_at)) / 3_600_000;
    if (total > limit) add('workload', `The lecturer would teach ${Math.round(total * 10) / 10} hours that week, above the limit of ${limit}`, true);
  }
  return found;
};
const blocking = (conflicts, overrideReason) => conflicts.filter((c) => !c.canOverride || !overrideReason);
const refuse = (conflicts) => { throw new HttpError(409, conflicts[0].message, conflicts); };

const checkLink = async (trx, link) => {
  if (!link) return;
  const hosts = await getSetting('learning.live_class_hosts', trx);
  let url;
  try { url = new URL(link); } catch { throw new HttpError(400, 'The class link is not a web address'); }
  if (url.protocol !== 'https:' || !hosts.some((h) => url.hostname === h || url.hostname.endsWith(`.${h}`))) {
    throw new HttpError(400, `Class links must be on ${hosts.join(', ')}`);
  }
};
// Conflict checks read other sessions, so only one timetable change runs at a time.
const lockTimetable = (trx) => trx.raw("SELECT pg_advisory_xact_lock(hashtext('timetable'))");

const KEYS = ['kind', 'title', 'startsAt', 'endsAt', 'deliveryMode', 'roomId', 'place', 'meetingLink', 'lecturerId'];
const insertSession = async (trx, actor, subject, row, equipment, overrideReason) => {
  const conflicts = await findConflicts(trx, row, subject, equipment);
  const stop = blocking(conflicts, overrideReason);
  if (stop.length) return { conflicts: stop };
  const [s] = await trx('class_sessions').insert({ ...row, subject_id: subject.id, created_by: actor.id, override_reason: conflicts.length ? overrideReason : null }).returning('*');
  if (equipment.length) await trx('session_equipment').insert(equipment.map((e) => ({ session_id: s.id, equipment_id: e.equipmentId, quantity: e.quantity })));
  return { session: s, overrode: conflicts };
};
const wanted = (b) => (b.equipment ?? []).map((e) => ({ equipmentId: e.equipmentId, quantity: e.quantity ?? 1 }));
const assertOrder = (row) => { if (new Date(row.ends_at) <= new Date(row.starts_at)) throw new HttpError(400, 'The end must be after the start'); };

// ---- Scheduling ----

// Lecturers may book the make-up for a class of their own that was cancelled. Everything else needs timetable.manage.
export const createSession = (actor, b) => db.transaction(async (trx) => {
  await lockTimetable(trx);
  const subject = await loadSubject(trx, b.subjectId);
  const manager = can(actor, 'timetable.manage', scopeOfSubject(subject));
  let original;
  if (b.makesUpFor) {
    original = await trx('class_sessions').where({ id: b.makesUpFor, subject_id: subject.id, status: 'cancelled' }).first();
    if (!original) throw new HttpError(409, 'A make-up class must replace a cancelled session of the same subject');
    if (await trx('class_sessions').where({ makes_up_for: original.id }).whereNot('status', 'cancelled').first('id')) throw new HttpError(409, 'That session already has a make-up class');
  }
  if (!manager && !(original && original.lecturer_id === actor.id && !b.overrideReason && (b.lecturerId ?? actor.id) === actor.id)) throw new HttpError(403, 'Access denied');
  const row = { ...pick(b, KEYS), makes_up_for: original?.id ?? null };
  row.lecturer_id ??= original?.lecturer_id ?? subject.lecturer_id;
  if (!row.lecturer_id) throw new HttpError(409, 'Allocate a lecturer to this subject first');
  await assertLecturer(trx, row.lecturer_id);
  assertOrder(row);
  await checkLink(trx, row.meeting_link);
  const r = await insertSession(trx, actor, subject, row, wanted(b), b.overrideReason);
  if (r.conflicts) refuse(r.conflicts);
  await audit(trx, actor, 'session.created', 'class_session', r.session.id, { after: { ...b, overrode: r.overrode } });
  if (original && r.session.starts_at > new Date()) {
    await tellLearners(trx, subject.id, 'make_up_class', `${subject.name}: make-up class`, `The ${subject.name} class of ${when(original.starts_at)} will now be held on ${when(r.session.starts_at)}.`);
  }
  return sessionView(await sessionQuery(trx).where('x.id', r.session.id).first());
});

// Builds a whole term from a weekly pattern. With dryRun it only reports. Dates the College is closed are left out.
export const createSeries = async (actor, b) => {
  const done = Symbol('dry run');
  let result;
  try {
    await db.transaction(async (trx) => {
      await lockTimetable(trx);
      const subject = await loadSubject(trx, b.subjectId);
      assertCan(actor, 'timetable.manage', scopeOfSubject(subject));
      const lecturerId = b.lecturerId ?? subject.lecturer_id;
      if (!lecturerId) throw new HttpError(409, 'Allocate a lecturer to this subject first');
      await assertLecturer(trx, lecturerId);
      const term = subject.term_id && await trx('academic_terms').where({ id: subject.term_id }).first();
      const [from, to] = [b.from ?? term?.starts_on, b.to ?? term?.ends_on];
      if (!from || !to || to < from) throw new HttpError(400, 'Give the first and last date');
      let { meetings } = b;
      if (!meetings?.length && subject.offering_id) {
        meetings = (await trx('offering_meetings').where({ offering_id: subject.offering_id })).map((m) => ({ weekday: m.weekday, startsAt: m.starts_at.slice(0, 5), endsAt: m.ends_at.slice(0, 5) }));
      }
      if (!meetings?.length) throw new HttpError(400, 'Give the weekly meeting times');
      for (const m of meetings) { if (m.endsAt <= m.startsAt) throw new HttpError(400, 'The end must be after the start'); await checkLink(trx, m.meetingLink); }
      const closed = await trx('closure_days').where('starts_on', '<=', to).where('ends_on', '>=', from)
        .where((q) => { q.whereNull('campus_id'); if (subject.campus_id) q.orWhere('campus_id', subject.campus_id); });
      const skip = new Set(b.skipDates ?? []);
      const dates = [];
      for (let d = new Date(`${from}T12:00:00Z`); localDate(d) <= to; d = new Date(d.getTime() + 86_400_000)) {
        const day = localDate(d);
        if (!skip.has(day) && !closed.some((c) => c.starts_on <= day && c.ends_on >= day)) dates.push([day, d.getUTCDay() || 7]);
      }
      const plan = dates.flatMap(([day, weekday]) => meetings.filter((m) => m.weekday === weekday).map((m) => ({ day, m })));
      if (!plan.length) throw new HttpError(400, 'No class dates fall in that period');
      if (plan.length > 300) throw new HttpError(400, 'That is more than 300 sessions. Use a shorter period');

      const seriesId = randomUUID();
      const created = [];
      const conflicts = [];
      for (const { day, m } of plan) {
        const row = {
          ...pick({ ...b, ...m }, ['kind', 'title', 'deliveryMode', 'roomId', 'place', 'meetingLink']),
          starts_at: new Date(`${day}T${m.startsAt}:00Z`), ends_at: new Date(`${day}T${m.endsAt}:00Z`), lecturer_id: lecturerId, series_id: seriesId, // Freetown keeps UTC all year
        };
        const r = await insertSession(trx, actor, subject, row, wanted({ ...b, ...m }), b.overrideReason);
        if (r.conflicts) conflicts.push(...r.conflicts.map((c) => ({ ...c, startsAt: row.starts_at })));
        else created.push(r.session);
      }
      result = { seriesId, planned: plan.length, created: created.length, conflicts, sessions: created.map((s) => ({ id: s.id, startsAt: s.starts_at, endsAt: s.ends_at })) };
      if (b.dryRun) { Object.assign(result, { seriesId: null, sessions: [], dryRun: true }); throw done; }
      if (conflicts.length && !b.skipConflicts) refuse(conflicts);
      if (!created.length) refuse(conflicts);
      await audit(trx, actor, 'session.series_created', 'subject', subject.id, { after: { ...b, seriesId, created: created.length, skipped: conflicts.length } });
      const note = [`timetable_published`, `${subject.name}: timetable published`, `${created.length} classes of ${subject.name} are on your timetable, starting ${when(created[0].starts_at)}.`];
      await tellLearners(trx, subject.id, ...note);
      await tellUser(trx, lecturerId, ...note);
    });
  } catch (err) { if (err !== done) throw err; }
  return result;
};

const lockSession = async (trx, id) => {
  const s = await trx('class_sessions').where({ id }).forUpdate().first();
  if (!s) throw new HttpError(404, 'Session not found');
  return { s, subject: await loadSubject(trx, s.subject_id) };
};

// The session's own lecturer may set its title and link. Time, room and lecturer need timetable.manage.
export const updateSession = (actor, id, b) => db.transaction(async (trx) => {
  await lockTimetable(trx);
  const { s, subject } = await lockSession(trx, id);
  const patch = pick(b, KEYS);
  if (!Object.keys(patch).length && !b.equipment) throw new HttpError(400, 'Nothing to update');
  const light = !b.equipment && Object.keys(patch).every((k) => ['title', 'meeting_link'].includes(k));
  if (!can(actor, 'timetable.manage', scopeOfSubject(subject)) && !(light && s.lecturer_id === actor.id)) throw new HttpError(403, 'Access denied');
  if (s.status !== 'scheduled') throw new HttpError(409, `This session is already ${s.status}`);
  const after = { ...s, ...patch };
  assertOrder(after);
  if (patch.meeting_link) await checkLink(trx, patch.meeting_link);
  if (patch.lecturer_id && patch.lecturer_id !== s.lecturer_id) {
    await assertLecturer(trx, patch.lecturer_id);
    const planned = s.covers_for ?? s.lecturer_id;
    patch.covers_for = planned === patch.lecturer_id ? null : planned;
  }
  const equipment = b.equipment ? wanted(b)
    : (await trx('session_equipment').where({ session_id: id })).map((e) => ({ equipmentId: e.equipment_id, quantity: e.quantity }));
  const conflicts = await findConflicts(trx, after, subject, equipment, id);
  // A title change should not be refused over a clash someone already accepted.
  const stop = light && !patch.meeting_link ? [] : blocking(conflicts, b.overrideReason ?? (light ? s.override_reason : null));
  if (stop.length) refuse(stop);
  if (conflicts.length && b.overrideReason) patch.override_reason = b.overrideReason;
  if ('meeting_link' in patch) Object.assign(patch, { meeting_provider: null, meeting_reference: null }); // set again by makeMeeting
  if (Object.keys(patch).length) await trx('class_sessions').where({ id }).update(patch);
  if (b.equipment) {
    await trx('session_equipment').where({ session_id: id }).del();
    if (equipment.length) await trx('session_equipment').insert(equipment.map((e) => ({ session_id: id, equipment_id: e.equipmentId, quantity: e.quantity })));
  }
  await audit(trx, actor, 'session.changed', 'class_session', id, { before: Object.fromEntries(Object.keys(patch).map((k) => [k, s[k]])), after: b });

  const now = await sessionQuery(trx).where('x.id', id).first();
  const moved = +new Date(after.starts_at) !== +s.starts_at || +new Date(after.ends_at) !== +s.ends_at;
  const roomChanged = after.room_id !== s.room_id || after.place !== s.place;
  const newLecturer = after.lecturer_id !== s.lecturer_id;
  if (now.starts_at > new Date() && (moved || roomChanged || newLecturer || after.meeting_link !== s.meeting_link)) {
    const body = [`The ${subject.name} class of ${when(s.starts_at)} has changed.`, moved && `New time: ${when(now.starts_at)}.`, roomChanged && `Place: ${now.room_name ?? now.place ?? 'to be announced'}.`,
      newLecturer && `Lecturer: ${now.lecturer_name}.`, after.meeting_link !== s.meeting_link && 'The online class link was updated.'].filter(Boolean).join(' ');
    const note = ['session_changed', `${subject.name}: class changed`, body];
    await tellLearners(trx, subject.id, ...note);
    for (const u of new Set([s.lecturer_id, now.lecturer_id])) if (u !== actor.id) await tellUser(trx, u, ...note);
  }
  return sessionView(now);
});

const cancelOne = async (trx, actor, s, reason) => {
  await trx('class_sessions').where({ id: s.id }).update({ status: 'cancelled', cancel_reason: reason });
  await audit(trx, actor, 'session.cancelled', 'class_session', s.id, { after: { reason } });
};
export const cancelSession = (actor, id, reason) => db.transaction(async (trx) => {
  const { s, subject } = await lockSession(trx, id);
  if (!can(actor, 'timetable.manage', scopeOfSubject(subject)) && s.lecturer_id !== actor.id) throw new HttpError(403, 'Access denied');
  if (s.status !== 'scheduled') throw new HttpError(409, `This session is already ${s.status}`);
  await cancelOne(trx, actor, s, reason);
  if (s.ends_at > new Date()) {
    const note = ['session_cancelled', `${subject.name}: class cancelled`, `The ${subject.name} class of ${when(s.starts_at)} is cancelled. Reason: ${reason}`];
    await tellLearners(trx, subject.id, ...note);
    if (s.lecturer_id !== actor.id) await tellUser(trx, s.lecturer_id, ...note);
  }
});
export const cancelSeries = (actor, seriesId, { from, reason }) => db.transaction(async (trx) => {
  const list = await trx('class_sessions').where({ series_id: seriesId, status: 'scheduled' }).where('starts_at', '>=', from ?? new Date()).orderBy('starts_at').forUpdate();
  if (!list.length) throw new HttpError(404, 'No scheduled sessions are left in this series');
  const subject = await loadSubject(trx, list[0].subject_id);
  assertCan(actor, 'timetable.manage', scopeOfSubject(subject));
  for (const s of list) await cancelOne(trx, actor, s, reason);
  const note = ['session_cancelled', `${subject.name}: classes cancelled`, `${list.length} ${subject.name} classes from ${when(list[0].starts_at)} are cancelled. Reason: ${reason}`];
  await tellLearners(trx, subject.id, ...note);
  await tellTeachers(trx, subject.id, ...note);
  return { cancelled: list.length };
});

// Makes the online class at the connected video service and saves its link on the session.
export const makeMeeting = async (actor, id) => {
  const s = await sessionQuery().where('x.id', id).first();
  if (!s) throw new HttpError(404, 'Session not found');
  if (s.lecturer_id !== actor.id && !can(actor, 'timetable.manage', scopeOfSubject(await loadSubject(db, s.subject_id)))) throw new HttpError(403, 'Access denied');
  if (s.status !== 'scheduled') throw new HttpError(409, `This session is already ${s.status}`);
  if (s.meeting_link) throw new HttpError(409, 'This session already has a class link. Clear it first');
  const m = await createMeeting({ sessionId: id, title: s.title ?? s.subject_name, startsAt: s.starts_at, endsAt: s.ends_at });
  const after = await updateSession(actor, id, { meetingLink: m.link });
  await db('class_sessions').where({ id, meeting_link: m.link }).update({ meeting_provider: m.provider, meeting_reference: m.reference });
  return after;
};

// ---- Reading ----

const sessionQuery = (conn = db) => conn('class_sessions as x').join('subjects as s', 's.id', 'x.subject_id').join('class_groups as c', 'c.id', 's.class_id')
  .leftJoin('course_offerings as o', 'o.id', 's.offering_id').leftJoin('cohorts as co', (j) => j.on('co.id', conn.raw('coalesce(o.cohort_id, c.cohort_id)')))
  .leftJoin('intakes as i', 'i.id', 'co.intake_id').leftJoin('programmes as pr', 'pr.id', 'i.programme_id')
  .leftJoin('rooms as r', 'r.id', 'x.room_id').join('users as u', 'u.id', 'x.lecturer_id').join('persons as p', 'p.id', 'u.person_id').leftJoin('attendance_registers as g', 'g.session_id', 'x.id')
  .select('x.*', 's.name as subject_name', 's.code as subject_code', 's.class_id', 'c.name as class_name', 'r.name as room_name', 'r.code as room_code', 'g.id as register_id',
    conn.raw(`${personName()} as lecturer_name`)).orderBy('x.starts_at');
export const sessionView = (r, { staff = true } = {}) => ({
  ...out({ id: r.id, series_id: r.series_id, kind: r.kind, title: r.title, starts_at: r.starts_at, ends_at: r.ends_at, delivery_mode: r.delivery_mode, place: r.place,
    status: r.status, cancel_reason: r.cancel_reason, makes_up_for: r.makes_up_for }),
  subject: { _id: r.subject_id, name: r.subject_name, code: r.subject_code }, class: { _id: r.class_id, name: r.class_name },
  room: r.room_id ? { _id: r.room_id, name: r.room_name, code: r.room_code } : null, lecturer: { _id: r.lecturer_id, fullName: r.lecturer_name }, isOnline: Boolean(r.meeting_link),
  ...(staff ? { meetingLink: r.meeting_link, coversFor: r.covers_for, overrideReason: r.override_reason, registerId: r.register_id, taughtMinutes: r.taught_minutes, deliveryNote: r.delivery_note, activities: r.activities } : {}),
});

export const listSessions = async (actor, f) => {
  const [start, end] = range(f, 120);
  const q = overlaps(sessionQuery(), start, end, 'x.').limit(1000);
  const visible = (w) => w.where('x.lecturer_id', actor.id).orWhereIn('x.subject_id', db('teaching_allocations').where({ lecturer_id: actor.id }).whereNull('ended_at').select('subject_id'))
    .orWhere((a) => scopeQuery(a, actor, 'classes.read', SUBJECT_SCOPE)).orWhere((a) => scopeQuery(a, actor, 'timetable.manage', SUBJECT_SCOPE));
  q.where(visible);
  const eq = { subjectId: 'x.subject_id', lecturerId: 'x.lecturer_id', roomId: 'x.room_id', classId: 's.class_id', cohortId: 'co.id', campusId: SUBJECT_SCOPE.campusId, status: 'x.status' };
  for (const [k, col] of Object.entries(eq)) if (f[k]) q.where(col, f[k]);
  return (await q).map((r) => sessionView(r));
};
export const myTimetable = async (actor, f) => {
  const [start, end] = range(f, 120);
  const teaching = (await overlaps(sessionQuery().where('x.lecturer_id', actor.id), start, end, 'x.')).map((r) => ({ ...sessionView(r), role: 'lecturer' }));
  const learning = (await overlaps(sessionQuery().whereIn('x.subject_id', db('subject_learners as l').join('students as st', 'st.id', 'l.student_id')
    .where('st.person_id', actor.personId).select('l.subject_id')), start, end, 'x.')).map((r) => ({ ...sessionView(r, { staff: false }), role: 'learner' }));
  return [...teaching, ...learning].sort((a, b) => a.startsAt - b.startsAt);
};
export const getSession = async (actor, id) => {
  const r = await sessionQuery().where('x.id', id).first();
  if (!r) throw new HttpError(404, 'Session not found');
  const subject = await loadSubject(db, r.subject_id);
  const staff = r.lecturer_id === actor.id || await teachesSubject(db, actor, subject.id)
    || ['classes.read', 'timetable.manage'].some((p) => can(actor, p, scopeOfSubject(subject)));
  if (!staff) await enterAsLearner(db, actor, subject.id);
  const lessons = await db('session_lessons as l').join('lesson_plans as n', 'n.id', 'l.lesson_id').where('l.session_id', id).orderBy('n.position').select('n.id', 'n.title', 'l.completed');
  const equipment = staff ? await db('session_equipment as q').join('equipment as e', 'e.id', 'q.equipment_id').where('q.session_id', id).select('e.id', 'e.name', 'q.quantity') : undefined;
  return { ...sessionView(r, { staff }), lessons, equipment };
};

// Gives a learner the online link and notes that they opened it.
export const joinSession = (actor, id) => db.transaction(async (trx) => {
  const s = await trx('class_sessions').where({ id }).first();
  if (!s) throw new HttpError(404, 'Session not found');
  const studentId = await enterAsLearner(trx, actor, s.subject_id);
  if (!s.meeting_link || s.status === 'cancelled') throw new HttpError(409, 'This session has no online class');
  if (new Date() < new Date(s.starts_at.getTime() - 30 * 60_000)) throw new HttpError(409, 'The link opens 30 minutes before the class');
  if (new Date() > s.ends_at) throw new HttpError(409, 'This class has ended');
  await trx('session_joins').insert({ session_id: id, student_id: studentId }).onConflict().ignore();
  return { meetingLink: s.meeting_link, notice: 'Your lecturer can see that you opened this class and when.' };
});

// ---- What was taught ----

export const recordDelivery = (actor, id, b) => db.transaction(async (trx) => {
  const { s, subject } = await lockSession(trx, id);
  if (s.lecturer_id !== actor.id && !can(actor, 'timetable.manage', scopeOfSubject(subject))) throw new HttpError(403, 'Only the lecturer of this session can record it');
  if (s.status === 'cancelled') throw new HttpError(409, 'This session was cancelled');
  if (s.starts_at > new Date()) throw new HttpError(409, 'This session has not started');
  const minutes = b.taughtMinutes ?? s.taught_minutes ?? Math.round((s.ends_at - s.starts_at) / 60_000);
  await trx('class_sessions').where({ id }).update({
    status: 'held', taught_minutes: minutes, recorded_by: actor.id, recorded_at: trx.fn.now(), ...pick(b, ['deliveryNote', 'activities']),
  });
  if (b.lessons) {
    const ids = b.lessons.map((l) => l.lessonId);
    const known = await trx('lesson_plans').where({ subject_id: subject.id }).whereIn('id', ids).pluck('id');
    if (known.length !== new Set(ids).size || known.length !== ids.length) throw new HttpError(400, 'A lesson does not belong to this subject or appears twice');
    await trx('session_lessons').where({ session_id: id }).del();
    if (ids.length) await trx('session_lessons').insert(b.lessons.map((l) => ({ session_id: id, lesson_id: l.lessonId, completed: l.completed ?? true })));
  }
  await audit(trx, actor, 'session.delivered', 'class_session', id, { after: { ...b, taughtMinutes: minutes } });
});
