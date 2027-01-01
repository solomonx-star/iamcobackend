import { afterAll, beforeAll, describe, expect, test } from '@jest/globals';
import { makeClassroom, makeOffering, makeStudent } from './classroom.js';
import { api, at, db, expectOk, makeUser, on, resetDb } from './helpers.js';

let room; let small; let c; let registrar; let lecturer; let other; let learners;
const slot = (day, from, to) => ({ startsAt: `${on(day)}T${from}:00Z`, endsAt: `${on(day)}T${to}:00Z` });
const schedule = (user, body) => api(user).post('/timetable/sessions', { subjectId: c.subjectId, ...body });
// Moves a session into the past, which the API does not allow once people rely on it.
const makePast = (id, hours = 3) => db('class_sessions').where({ id }).update({ starts_at: new Date(Date.now() - hours * 3_600_000), ends_at: new Date(Date.now() - (hours - 1) * 3_600_000) });

beforeAll(async () => {
  await resetDb();
  c = await makeClassroom();
  ({ registrar, lecturer, other, learners } = c);
  room = expectOk(await api(registrar).post('/timetable/rooms', { campusId: c.campus.id, code: 'R1', name: 'Room 1', capacity: 30, features: ['projector'] }));
  small = expectOk(await api(registrar).post('/timetable/rooms', { campusId: c.campus.id, code: 'R2', name: 'Small room', capacity: 2 }));
});
afterAll(() => db.destroy());

describe('scheduling', () => {
  test('refuses every kind of double booking', async () => {
    expect((await schedule(lecturer, slot(3, '09:00', '11:00'))).status).toBe(403);
    expect((await schedule(registrar, { startsAt: `${on(3)}T11:00:00Z`, endsAt: `${on(3)}T09:00:00Z` })).status).toBe(400);
    const s = expectOk(await schedule(registrar, { ...slot(3, '09:00', '11:00'), roomId: room.id }));
    expect(s).toMatchObject({ status: 'scheduled', room: { name: 'Room 1' }, lecturer: { _id: lecturer.id } });

    const types = async (body) => { const r = await schedule(registrar, body); expect(r.status).toBe(409); return r.body.errors.map((e) => e.type); };
    expect(await types({ ...slot(3, '10:00', '12:00') })).toContain('lecturer');
    expect(await types({ ...slot(3, '10:00', '12:00'), lecturerId: other.id, subjectId: c.secondId, roomId: room.id })).toEqual(expect.arrayContaining(['room', 'students']));
    expect(await types({ ...slot(4, '10:00', '12:00'), roomId: small.id })).toEqual(['capacity']);
    // A reason gets past a full room, but never past a room or lecturer that is taken.
    expectOk(await schedule(registrar, { ...slot(4, '10:00', '12:00'), roomId: small.id, overrideReason: 'One student is away' }));
    expect(await types({ ...slot(3, '10:00', '12:00'), overrideReason: 'Please' })).toEqual(['lecturer']);
    expectOk(await schedule(registrar, { ...slot(3, '11:00', '12:00'), roomId: room.id })); // back to back is fine
    await expect(db('room_bookings').insert({ room_id: room.id, starts_at: slot(3, '10:30', '10:45').startsAt, ends_at: slot(3, '10:30', '10:45').endsAt, purpose: 'exam' })).rejects.toThrow(/room_is_free/);
  });

  test('two people taking the last room at the same moment: one wins', async () => {
    const b = { ...slot(20, '09:00', '10:00'), roomId: room.id };
    const r = await Promise.all([schedule(registrar, b), schedule(registrar, { ...b, subjectId: c.secondId, lecturerId: other.id, overrideReason: 'x' })]);
    expect(r.map((x) => x.status).sort()).toEqual([201, 409]);
  });

  test('equipment, links, availability, closures and weekly limits count', async () => {
    const kit = expectOk(await api(registrar).post('/timetable/equipment', { campusId: c.campus.id, name: 'Projector', quantity: 1 }));
    const first = async (body) => (await schedule(registrar, body)).body.errors?.map((e) => e.type);
    expect(await first({ ...slot(5, '09:00', '10:00'), equipment: [{ equipmentId: kit.id, quantity: 2 }] })).toEqual(['equipment']);
    expect((await schedule(registrar, { ...slot(5, '09:00', '10:00'), meetingLink: 'https://evil.example/x' })).status).toBe(400);
    expectOk(await schedule(registrar, { ...slot(5, '09:00', '10:00'), deliveryMode: 'online', meetingLink: 'https://meet.google.com/abc', equipment: [{ equipmentId: kit.id }] }));
    expect(await first({ ...slot(5, '09:30', '10:00'), lecturerId: other.id, subjectId: c.secondId, meetingLink: 'https://meet.google.com/abc', equipment: [{ equipmentId: kit.id }] }))
      .toEqual(expect.arrayContaining(['online', 'equipment', 'students']));

    expectOk(await api(registrar).post('/timetable/closures', { name: 'Founders Day', startsOn: on(6), endsOn: on(6) }));
    expect(await first(slot(6, '09:00', '10:00'))).toEqual(['closed']);

    const weekday = new Date(`${on(7)}T12:00:00Z`).getUTCDay() || 7;
    expectOk(await api(other).put(`/teaching/lecturers/${other.id}/availability`, { weekly: [{ weekday, startsAt: '09:00', endsAt: '12:00' }] }));
    expect((await api(other).put(`/teaching/lecturers/${other.id}/availability`, { maxWeeklyHours: 50 })).status).toBe(403);
    expect((await api(other).put(`/teaching/lecturers/${lecturer.id}/availability`, { weekly: [] })).status).toBe(403);
    expect(await first({ ...slot(7, '11:00', '13:00'), lecturerId: other.id })).toEqual(['availability']);
    expectOk(await api(registrar).put(`/teaching/lecturers/${other.id}/availability`, { maxWeeklyHours: 1 }));
    expect(await first({ ...slot(7, '09:00', '11:00'), lecturerId: other.id })).toEqual(['workload']);
    expectOk(await api(registrar).put(`/teaching/lecturers/${other.id}/availability`, { maxWeeklyHours: null, weekly: [] }));
    const away = expectOk(await api(other).post(`/teaching/lecturers/${other.id}/absences`, { startsAt: at(8), endsAt: at(9) }));
    expectOk(await api(other).delete(`/teaching/lecturers/${other.id}/absences/${away.id}`));
  });

  test('tells students about changes, and only some people may make them', async () => {
    const s = expectOk(await schedule(registrar, { ...slot(10, '09:00', '10:00'), roomId: room.id }));
    await db('notifications').del();
    expect((await api(lecturer).patch(`/timetable/sessions/${s.id}`, slot(10, '12:00', '13:00'))).status).toBe(403);
    expectOk(await api(lecturer).patch(`/timetable/sessions/${s.id}`, { title: 'Ledgers' }));
    expect(await db('notifications')).toHaveLength(0);
    expectOk(await api(registrar).patch(`/timetable/sessions/${s.id}`, { ...slot(10, '12:00', '13:00'), lecturerId: other.id }));
    expect(await db('notifications').where({ template: 'session_changed' })).toHaveLength(5); // three students, both lecturers
    expect((await db('room_bookings').where({ reference_id: s.id }).whereNull('cancelled_at'))).toHaveLength(1);
    expect(expectOk(await api(registrar).get(`/timetable/sessions/${s.id}`))).toMatchObject({ coversFor: lecturer.id, lecturer: { _id: other.id }, title: 'Ledgers' });

    expectOk(await api(other).post(`/timetable/sessions/${s.id}/cancel`, { reason: 'Ill' }));
    expect(await db('room_bookings').where({ reference_id: s.id }).whereNull('cancelled_at')).toHaveLength(0);
    expect((await schedule(lecturer, { ...slot(11, '09:00', '10:00'), makesUpFor: s.id })).status).toBe(403);
    const makeUp = expectOk(await schedule(other, { ...slot(11, '09:00', '10:00'), makesUpFor: s.id }));
    expect(makeUp).toMatchObject({ makesUpFor: s.id });
    expect((await schedule(other, { ...slot(12, '09:00', '10:00'), makesUpFor: s.id })).status).toBe(409);
  });

  test('builds a term from the offering pattern, after a dry run', async () => {
    const room2 = await makeClassroom({ students: 2, subjects: ['Coding'] });
    const weekday = new Date(`${on(2)}T12:00:00Z`).getUTCDay() || 7;
    const { offering } = await makeOffering(room2, [room2.learners[0]], [{ weekday, starts_at: '14:00', ends_at: '16:00' }]);
    expectOk(await api(room2.registrar).put(`/teaching/subjects/${room2.subjectId}/offering`, { offeringId: offering.id }));
    const plan = { subjectId: room2.subjectId, roomId: room.id };
    expect(expectOk(await api(registrar).post('/timetable/sessions/series', { ...plan, dryRun: true }))).toMatchObject({ planned: 4, created: 4, conflicts: [] });
    expect(await db('class_sessions').where({ subject_id: room2.subjectId })).toHaveLength(0);
    expectOk(await api(registrar).post(`/timetable/rooms/${room.id}/bookings`, { ...slot(2, '15:00', '17:00'), purpose: 'event', title: 'Open day' }));
    expect((await api(registrar).post('/timetable/sessions/series', plan)).body.errors).toMatchObject([{ type: 'room' }]);
    const made = expectOk(await api(registrar).post('/timetable/sessions/series', { ...plan, skipConflicts: true }));
    expect(made).toMatchObject({ planned: 4, created: 3 });
    // Only the registered student has it on their timetable, not the other member of the class.
    const mine = (u) => api(u).get(`/timetable/me?from=${on(0)}&to=${on(30)}`);
    expect(expectOk(await mine(room2.learners[0]))).toHaveLength(3);
    expect(expectOk(await mine(room2.learners[1]))).toHaveLength(0);
    expect((await api(room2.learners[0]).get('/timetable/sessions')).status).toBe(403);
    expect(expectOk(await api(registrar).post(`/timetable/sessions/series/${made.seriesId}/cancel`, { reason: 'Course postponed' }))).toEqual({ cancelled: 3 });
  });
});

describe('attendance by session', () => {
  let session;
  const mark = (user, sessionId, statuses) => api(user).post('/attendance/mark-attendance', { sessionId, records: learners.slice(0, statuses.length).map((l, i) => ({ studentId: l.studentId, status: statuses[i] })) });
  const pastSession = async (hours) => {
    const s = expectOk(await schedule(registrar, { ...slot(30 + hours, '07:00', '08:00') }));
    await makePast(s.id, hours);
    return s.id;
  };

  test('a retry is harmless, and a different second register is refused', async () => {
    const future = expectOk(await schedule(registrar, slot(15, '09:00', '10:00')));
    expect((await mark(lecturer, future.id, ['present'])).status).toBe(400);
    session = await pastSession(20);
    expect((await mark(other, session, ['present'])).status).toBe(403);
    const first = expectOk(await mark(lecturer, session, ['absent', 'present']));
    expect(first.notMarked).toEqual([learners[2].studentId]);
    expect(expectOk(await mark(lecturer, session, ['absent', 'present']))).toMatchObject({ id: first.id, alreadySaved: true });
    expect((await mark(lecturer, session, ['present', 'present'])).status).toBe(409);
    expectOk(await api(registrar).patch(`/attendance/registers/${first.id}`, { studentId: learners[2].studentId, status: 'late', reason: 'Came after the call' }));
    expect(expectOk(await api(lecturer).get(`/timetable/sessions/${session}/register`)).students.map((s) => s.status).sort()).toEqual(['absent', 'late', 'present']);
    expect((await api(learners[0]).get(`/timetable/sessions/${session}/register`)).status).toBe(403);
  });

  test('two sessions on one day each have a register, and repeated absence raises one alert that later clears', async () => {
    for (const h of [18, 16]) expectOk(await mark(lecturer, await pastSession(h), ['absent', 'present', 'present']));
    const alerts = () => api(lecturer).get(`/teaching/subjects/${c.subjectId}/attendance-alerts`);
    expect(expectOk(await alerts())).toMatchObject([{ kind: 'repeated_absence', detail: { absences: 3 }, studentId: learners[0].studentId }]);
    expect(await db('notifications').where({ template: 'attendance_alert', user_id: learners[0].id })).toHaveLength(1);
    expectOk(await mark(lecturer, await pastSession(14), ['present', 'present', 'present']));
    expect(expectOk(await alerts())).toMatchObject([{ kind: 'low_attendance', detail: { percentage: 25, limit: 75 } }]);
    expect((await api(learners[0]).get(`/teaching/subjects/${c.subjectId}/attendance-alerts`)).status).toBe(403);
    expectOk(await api(lecturer).post(`/teaching/attendance-alerts/${expectOk(await alerts())[0].id}/close`, { note: 'Spoke to the family' }));
    expect(expectOk(await alerts())).toHaveLength(0);
  });

  test('an online class shows who opened it, and only to its own students', async () => {
    const s = expectOk(await schedule(registrar, { ...slot(50, '09:00', '10:00'), deliveryMode: 'online', meetingLink: 'https://meet.google.com/xyz' }));
    expect(expectOk(await api(learners[1]).get(`/timetable/sessions/${s.id}`))).toMatchObject({ isOnline: true });
    expect(expectOk(await api(learners[1]).get(`/timetable/sessions/${s.id}`)).meetingLink).toBeUndefined();
    expect((await api(learners[1]).post(`/timetable/sessions/${s.id}/join`)).status).toBe(409);
    await db('class_sessions').where({ id: s.id }).update({ starts_at: new Date(Date.now() - 60_000), ends_at: new Date(Date.now() + 3_600_000) });
    expect(expectOk(await api(learners[1]).post(`/timetable/sessions/${s.id}/join`)).meetingLink).toBe('https://meet.google.com/xyz');
    expect((await api(await makeStudent('Stranger')).post(`/timetable/sessions/${s.id}/join`)).status).toBe(403);
    await db('class_sessions').where({ id: s.id }).update({ status: 'cancelled', cancel_reason: 'done' });
  });

  test('coverage, workload and the lecturer home screen add up', async () => {
    const [l1, l2] = [expectOk(await api(lecturer).post(`/teaching/subjects/${c.subjectId}/lessons`, { title: 'Ledgers', week: 1 })), expectOk(await api(lecturer).post(`/teaching/subjects/${c.subjectId}/lessons`, { title: 'Accruals' }))];
    expect(l2.position).toBe(2);
    expect((await api(other).put(`/timetable/sessions/${session}/delivery`, {})).status).toBe(403);
    expect((await api(lecturer).put(`/timetable/sessions/${session}/delivery`, { lessons: [{ lessonId: c.subjectId }] })).status).toBe(400);
    expectOk(await api(lecturer).put(`/timetable/sessions/${session}/delivery`, { taughtMinutes: 90, lessons: [{ lessonId: l1.id }], activities: 'Field trip' }));
    const [cov] = expectOk(await api(lecturer).get(`/teaching/coverage?subjectId=${c.subjectId}`));
    expect(cov).toMatchObject({ lessonsPlanned: 2, lessonsCompleted: 1, coveragePercentage: 50, sessionsHeld: 1, taughtHours: 1.5 });
    expect((await api(lecturer).get('/teaching/workload')).status).toBe(403);
    const hod = await makeUser({ role: 'hod', scope: { department_id: c.department.id } });
    const load = expectOk(await api(hod).get('/teaching/workload')).lecturers.find((x) => x.lecturer._id === lecturer.id);
    expect(load).toMatchObject({ held: 1, taughtHours: 1.5, notRecorded: 3, registersMissing: 0 });
    expect(load.subjects).toHaveLength(2);
    const elsewhere = await makeUser({ role: 'hod', scope: { department_id: (await makeClassroom({ students: 1 })).department.id } });
    expect(expectOk(await api(elsewhere).get('/teaching/workload')).lecturers.map((x) => x.lecturer._id)).not.toContain(lecturer.id);
    expect(expectOk(await api(lecturer).get('/teaching/home')).sessionsToRecord).toHaveLength(3);
  });
});

describe('allocation and feedback', () => {
  test('co-lecturers get access, and a new lead takes over coming sessions', async () => {
    const path = `/teaching/subjects/${c.secondId}/allocations`;
    expect((await api(other).get(`/class/${c.classId}`)).status).toBe(403);
    expect((await api(lecturer).post(path, { lecturerId: other.id })).status).toBe(403);
    const a = expectOk(await api(registrar).post(path, { lecturerId: other.id, role: 'co_lecturer', plannedHours: 20 }));
    expect(a).toMatchObject({ role: 'co_lecturer', plannedHours: 20 });
    expect((await api(other).get(`/class/${c.classId}`)).status).toBe(200);
    const s = expectOk(await api(registrar).post('/timetable/sessions', { subjectId: c.secondId, ...slot(60, '09:00', '10:00') }));
    expect(expectOk(await api(registrar).post(path, { lecturerId: other.id }))).toMatchObject({ role: 'lead', sessionsMoved: 1 });
    expect((await db('class_sessions').where({ id: s.id }).first()).lecturer_id).toBe(other.id);
    expect(expectOk(await api(registrar).get(`${path}?history=true`))).toHaveLength(3);
    const [lead] = expectOk(await api(registrar).get(path));
    expectOk(await api(registrar).delete(`/teaching/allocations/${lead.id}`));
    expect((await db('subjects').where({ id: c.secondId }).first()).lecturer_id).toBeNull();
    expect((await api(other).get(`/class/${c.classId}`)).status).toBe(403);
  });

  test('evaluations stay anonymous and need enough answers', async () => {
    const hod = await makeUser({ role: 'hod' });
    const e = expectOk(await api(hod).post(`/teaching/subjects/${c.subjectId}/evaluations`, { title: 'Mid-term', opensAt: at(-1), closesAt: at(1),
      questions: [{ key: 'clear', label: 'Explains clearly', type: 'rating' }, { key: 'more', label: 'Anything else?', type: 'text' }] }));
    const say = (u, answers) => api(u).post(`/teaching/evaluations/${e.id}/answers`, { answers });
    expect((await say(learners[0], { clear: 9 })).status).toBe(400);
    expectOk(await say(learners[0], { clear: 5, more: 'Good' }));
    expect((await say(learners[0], { clear: 1 })).status).toBe(409);
    expect((await say(lecturer, { clear: 5 })).status).toBe(403);
    expect(Object.keys((await db('evaluation_answers').first()))).toEqual(['id', 'evaluation_id', 'answers']);
    const results = () => api(lecturer).get(`/teaching/evaluations/${e.id}/results`);
    expect((await results()).status).toBe(409);
    await db('teaching_evaluations').update({ opens_at: at(-3), closes_at: at(-1) });
    expect(expectOk(await results())).toMatchObject({ responses: 1, questions: null });
    await db('settings').where({ key: 'teaching.evaluation_minimum_responses' }).update({ value: '1' });
    expect(expectOk(await results()).questions[0]).toMatchObject({ average: 5, counts: [0, 0, 0, 0, 1] });

    const o = expectOk(await api(hod).post(`/teaching/subjects/${c.subjectId}/observations`, { observedOn: on(0), strengths: 'Good pace', rating: 4 }));
    expectOk(await api(lecturer).put(`/teaching/observations/${o.id}/response`, { response: 'Thank you' }));
    expect(expectOk(await api(other).get('/teaching/observations'))).toHaveLength(0);
  });
});

describe('practical requirements', () => {
  test('are frozen with the curriculum and completed by hours and sign-off', async () => {
    const k = await makeClassroom({ students: 1, subjects: ['Lab work'] });
    const { offering, enrolments: [enrolmentId] } = await makeOffering(k, k.learners);
    const draft = expectOk(await api(registrar).post(`/programmes/${k.programme.id}/curricula`, { courses: [{ courseId: k.courses[0].id }] }));
    const list = [{ kind: 'internship', title: 'Internship', hoursRequired: 40 }, { kind: 'competency', title: 'Build a PC', courseId: k.courses[0].id }];
    expect((await api(registrar).put(`/teaching/curricula/${draft.id}/requirements`, { requirements: [{ kind: 'internship', title: 'No hours' }] })).status).toBe(400);
    const saved = expectOk(await api(registrar).put(`/teaching/curricula/${draft.id}/requirements`, { requirements: list }));
    expect((await api(registrar).put(`/teaching/curricula/${k.curriculum.id}/requirements`, { requirements: list })).status).toBe(409);
    await db('curriculum_versions').where({ id: draft.id }).update({ status: 'approved' });
    await expect(db('curriculum_requirements').del()).rejects.toThrow(/draft/);
    await db('enrolments').where({ id: enrolmentId }).update({ curriculum_version_id: draft.id });

    const record = (u, b) => api(u).post(`/teaching/enrolments/${enrolmentId}/practical`, { doneOn: on(-1), ...b });
    const skill = { requirementId: saved[1].id, outcome: 'achieved' };
    expect((await record(k.learners[0], skill)).status).toBe(403);
    expect((await record(k.lecturer, skill)).status).toBe(403); // not yet the lecturer of that course
    expectOk(await api(registrar).put(`/teaching/subjects/${k.subjectId}/offering`, { offeringId: offering.id }));
    expectOk(await record(k.lecturer, skill));
    const hours = expectOk(await record(registrar, { requirementId: saved[0].id, outcome: 'hours', hours: 40 }));
    const progress = () => api(k.learners[0]).get(`/teaching/enrolments/${enrolmentId}/practical`);
    expect(expectOk(await progress())).toMatchObject({ complete: true });
    expectOk(await api(registrar).post(`/teaching/practical/${hours.id}/void`, { reason: 'Wrong student' }));
    expect(expectOk(await progress())).toMatchObject({ complete: false, requirements: [{ hoursDone: 0, complete: false }, { complete: true }] });
    expect((await api(registrar).post(`/curricula/${draft.id}/retire`, { reason: 'Replaced' })).status).toBe(200);
  });
});
