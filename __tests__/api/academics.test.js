import { afterAll, beforeAll, describe, expect, test } from '@jest/globals';
import { PDF, api, at, db, expectOk, makeIntake, makeUser, on, resetDb } from './helpers.js';
import { grade, roundTo } from '../../src/services/gradingPolicy.service.js';
import { totalOf } from '../../src/services/gradebook.service.js';

const A = '/academics';
let exams; let hod; let principal; let registrar; let lecturer; let stranger;
let setup; let term; let classId; let subject; let second; let students; let room;

// A registered student on the linked course, written directly for speed.
const makeStudent = async (offeringIds) => {
  const u = await makeUser({ portalRole: 'student' });
  const [s] = await db('students').insert({ person_id: u.personId, student_number: `T-${u.email}` }).returning('id');
  const [e] = await db('enrolments').insert({
    student_id: s.id, programme_id: setup.programme.id, intake_id: setup.intake.id, campus_id: setup.campus.id, curriculum_version_id: setup.curriculum.id, delivery_mode: 'in_person', started_on: on(-100),
  }).returning('id');
  await addCourse(e.id, offeringIds, u.id);
  return { ...u, studentId: s.id, enrolmentId: e.id };
};
const addCourse = async (enrolmentId, offerings, userId) => {
  for (const o of offerings) await db('course_registrations').insert({ enrolment_id: enrolmentId, offering_id: o.id, course_id: o.course_id, term_id: o.term_id, credits: 3, registered_by: userId });
};
const makeSubject = async (name, course) => {
  const [offering] = await db('course_offerings').insert({ course_id: course.id, term_id: term.id, campus_id: setup.campus.id }).returning('*');
  const [s] = await db('subjects').insert({ name, class_id: classId, lecturer_id: lecturer.id, offering_id: offering.id }).returning('*');
  return { ...s, offering };
};
const ok = (res, status = 200) => { if (res.status !== status) throw new Error(`${res.req.method} ${res.req.path}: ${res.status} ${JSON.stringify(res.body)}`); return res.body.data; };
const approve = async (u, res) => ok(await api(u).post(`/approvals/${expectOk(res).id}/decision`, { approve: true }));
const book = (id, rest = '') => `${A}/gradebooks/${id}${rest}`;
const release = async (id) => {
  ok(await api(lecturer).post(book(id, '/submit')));
  ok(await api(hod).post(book(id, '/moderation'), { accept: true, note: 'Checked' }));
  ok(await api(principal).post(book(id, '/approval'), { approve: true }));
  return ok(await api(exams).post(`${A}/gradebooks/release`, { gradebookIds: [id] }));
};
const enter = (id, component, scores) => api(lecturer).put(book(id, '/marks'), { marks: scores.map(([s, score]) => ({ componentId: component, studentId: s.studentId, score })) });
const resultOf = async (s, subjectId) => (await api(s).get('/student/my-results')).body.filter((r) => r.subject._id === subjectId);

beforeAll(async () => {
  await resetDb();
  [exams, hod, principal, registrar] = [await makeUser({ role: 'examinations_officer' }), await makeUser({ role: 'hod' }), await makeUser({ role: 'principal' }), await makeUser({ role: 'registrar' })];
  [lecturer, stranger] = [await makeUser({ portalRole: 'lecturer' }), await makeUser({ portalRole: 'lecturer' })];
  setup = await makeIntake();
  const [year] = await db('academic_years').insert({ name: 'Y1', starts_on: on(-100), ends_on: on(200) }).returning('id');
  [term] = await db('academic_terms').insert({ academic_year_id: year.id, name: 'S1', starts_on: on(-90), ends_on: on(30), registration_opens_at: at(-95), registration_closes_at: at(-80), add_drop_closes_at: at(-70) }).returning('*');
  const [c] = await db('class_groups').insert({ name: 'Diploma 1', lecturer_id: lecturer.id }).returning('id');
  classId = c.id;
  subject = await makeSubject('Accounting', setup.courses[0]);
  second = await makeSubject('Economics', setup.courses[1]);
  students = [];
  for (let i = 0; i < 3; i += 1) students.push(await makeStudent([subject.offering, second.offering]));
  [room] = await db('rooms').insert({ campus_id: setup.campus.id, code: 'H1', name: 'Main Hall', kind: 'hall', capacity: 4 }).returning('*');
});
afterAll(() => db.destroy());

describe('sums', () => {
  const policy = { bands: [{ min: 50, grade: 'P', point: 1 }, { min: 30, grade: 'E', point: 0.5 }, { min: 0, grade: 'F', point: 0 }], pass_mark: 50, decimals: 1, rounding: 'half_up' };
  const parts = [{ id: 'a', max_marks: 20, weight: 40, min_percent: null }, { id: 'b', max_marks: 50, weight: 60, min_percent: 40 }];
  test('weights, absence, excused parts, rounding and a part that must be passed', () => {
    const m = (component_id, score, state = 'marked') => ({ component_id, score, state });
    expect(totalOf(policy, parts, [m('a', 10), m('b', 25)])).toEqual({ complete: true, failedComponent: false, percent: 50 });
    expect(totalOf(policy, parts, [m('a', 20), m('b', null, 'absent')])).toEqual({ complete: true, failedComponent: true, percent: 40 });
    expect(totalOf(policy, parts, [m('a', null, 'excused'), m('b', 30)]).percent).toBe(60);
    expect(totalOf(policy, parts, [m('a', 10)]).complete).toBe(false);
    expect(totalOf(policy, parts, [m('a', null, 'excused'), m('b', null, 'excused')]).complete).toBe(false);
    expect(grade(policy, 64, { failedComponent: true })).toEqual({ grade: 'E', grade_point: 0.5, passed: false });
    expect([roundTo(69.995, 2), roundTo(49.5, 0), roundTo(49.99, 0, 'down')]).toEqual([70, 50, 49]);
  });
});

describe('grading policy', () => {
  test('needs approval, then replaces the placeholder and cannot be edited', async () => {
    const [p] = ok(await api(exams).get(`${A}/policies?status=active`));
    expect(p.provisional).toBe(true);
    const draft = { name: 'College policy', bands: p.bands, passMark: 40, rules: p.rules };
    expect((await api(exams).post(`${A}/policies`, { ...draft, bands: [{ min: 40, grade: 'D', point: 1 }] })).status).toBe(400);
    expect((await api(lecturer).post(`${A}/policies`, draft)).status).toBe(403);
    const made = ok(await api(exams).post(`${A}/policies`, draft), 201);
    await approve(principal, await api(exams).post(`${A}/policies/${made.id}/submit`, { reason: 'Agreed by Academic Board' }));
    expect(ok(await api(exams).get(`${A}/policies?status=active`))).toMatchObject([{ id: made.id, provisional: false }]);
    expect((await api(exams).patch(`${A}/policies/${made.id}`, { passMark: 10 })).status).toBe(409);
    await expect(db('grading_policies').where({ id: made.id }).update({ pass_mark: 10 })).rejects.toThrow(/draft/);
  });
});

describe('from assessment plan to released result', () => {
  let id; let parts; let assignment;
  const [CW, EX] = [0, 1];

  test('plan, coursework import and marks', async () => {
    [assignment] = await db('assignments').insert({ subject_id: subject.id, lecturer_id: lecturer.id, title: 'Ledger', due_date: at(-20), total_marks: 20 }).returning('*');
    const plan = [{ title: 'Coursework', kind: 'assignment', weight: 40, maxMarks: 100, sources: [{ type: 'assignment', id: assignment.id }] }, { title: 'Final exam', kind: 'final_exam', weight: 60, maxMarks: 50 }];
    expect((await api(stranger).post(`${A}/gradebooks`, { subjectId: subject.id, components: plan })).status).toBe(403);
    expect((await api(lecturer).post(`${A}/gradebooks`, { subjectId: subject.id, components: [plan[0]] })).status).toBe(400);
    const g = ok(await api(lecturer).post(`${A}/gradebooks`, { subjectId: subject.id, components: plan }), 201);
    ({ id, components: parts } = g);
    expect(g).toMatchObject({ termId: term.id, status: 'open', markerId: lecturer.id });
    expect(g.students).toHaveLength(3);
    expect((await api(stranger).get(book(id))).status).toBe(403);
    expect((await api(students[0]).get(book(id))).status).toBe(403);
    expect((await api(lecturer).post(`${A}/gradebooks`, { subjectId: subject.id })).status).toBe(409);

    for (const [i, score] of [18, 10].entries()) await db('submissions').insert({ assignment_id: assignment.id, student_id: students[i].studentId, content: 'x', score, graded_at: new Date() });
    expect(ok(await api(lecturer).post(book(id, '/sync'))).changed).toBe(2);
    expect(ok(await api(lecturer).post(book(id, '/sync'), { missingAsZero: true })).changed).toBe(1);
    expect((await enter(id, parts[EX].id, [[students[0], 51]])).status).toBe(400);
    ok(await enter(id, parts[EX].id, [[students[0], 40], [students[1], 10]]));
    const missing = await api(lecturer).post(book(id, '/submit'));
    expect(missing.status).toBe(409);
    expect(missing.body.errors).toHaveLength(1);
    expect((await api(lecturer).put(book(id, '/marks'), { marks: [{ componentId: parts[EX].id, studentId: students[2].studentId, state: 'excused', note: 'Ill' }] })).status).toBe(403);
    ok(await api(lecturer).put(book(id, '/marks'), { marks: [{ componentId: parts[EX].id, studentId: students[2].studentId, state: 'absent' }] }));
  });

  test('each step needs someone else, and nothing shows before release', async () => {
    ok(await api(lecturer).post(book(id, '/submit')));
    expect((await enter(id, parts[EX].id, [[students[0], 45]])).status).toBe(409);
    await expect(db('component_marks').where({ gradebook_id: id }).update({ score: 1 })).rejects.toThrow(/approval/);
    expect((await api(principal).post(book(id, '/approval'), { approve: true })).status).toBe(409);
    ok(await api(hod).post(book(id, '/moderation'), { accept: false, note: 'Check question 2' }));
    ok(await enter(id, parts[EX].id, [[students[0], 41]]));
    ok(await api(lecturer).post(book(id, '/submit')));
    expect((await api(lecturer).post(book(id, '/moderation'), { accept: true, note: 'x' })).status).toBe(403);
    ok(await api(exams).post(book(id, '/moderation'), { accept: true, note: 'Checked' }));
    expect((await api(exams).post(book(id, '/approval'), { approve: true })).status).toBe(403); // moderated it
    ok(await api(principal).post(book(id, '/approval'), { approve: true }));
    expect(await resultOf(students[0], subject.id)).toEqual([]);
    expect(ok(await api(exams).post(`${A}/gradebooks/release`, { gradebookIds: [id] }))).toEqual({ released: 3 });
    expect(await resultOf(students[0], subject.id)).toMatchObject([{ percent: 85.2, grade: 'A', passed: true }]); // 90 x 40% + 82 x 60%
    expect(await resultOf(students[1], subject.id)).toMatchObject([{ percent: 32, grade: 'F', passed: false }]);
    expect((await db('course_registrations').where({ offering_id: subject.offering.id }).orderBy('status').pluck('status'))).toEqual(['completed', 'failed', 'failed']);
    expect(ok(await api(hod).get(book(id))).history.map((h) => h.toStatus)).toEqual(['submitted', 'open', 'submitted', 'moderated', 'approved', 'released']);
  });

  test('a later change needs evidence and an approval, and reaches the result', async () => {
    const change = { studentId: students[1].studentId, reason: 'Two pages not marked', marks: [{ componentId: parts[EX].id, score: 30 }] };
    expect((await api(lecturer).post(book(id, '/change-requests'), change)).status).toBe(400);
    const sent = await api(lecturer).post(book(id, '/change-requests')).field('studentId', change.studentId).field('reason', change.reason).field('marks', JSON.stringify(change.marks)).attach('file', PDF, 'script.pdf');
    const request = ok(sent, 202);
    expect((await api(stranger).get(`${A}/change-requests/${request.id}/evidence`)).status).toBe(404);
    expect((await api(exams).get(`${A}/change-requests/${request.id}/evidence`)).headers['content-type']).toBe('application/pdf');
    await approve(exams, sent);
    expect(await resultOf(students[1], subject.id)).toMatchObject([{ percent: 56, grade: 'C', passed: true }]);
    expect(await db('audit_events').where({ action: 'result.changed' }).first()).toMatchObject({ before: { percent: 32 }, after: { percent: 56, reason: 'Two pages not marked' } });
    expect((await db('course_registrations').where({ enrolment_id: students[1].enrolmentId, offering_id: subject.offering.id }).first()).status).toBe('completed');
  });

  test('a resit is capped and keeps the first attempt', async () => {
    const r = ok(await api(exams).post(book(id, '/resits'), {}), 201);
    expect(r.students).toMatchObject([{ studentId: students[2].studentId, attempt: 2 }]);
    expect((await api(exams).post(book(id, '/resits'), {})).status).toBe(409); // one at a time
    ok(await enter(r.id, r.components[0].id, [[students[2], 75]]));
    await release(r.id);
    expect(await resultOf(students[2], subject.id)).toMatchObject([{ attempt: 1, passed: false }, { attempt: 2, percent: 40, passed: true, isResit: true }]);
    expect((await api(exams).post(book(id, '/resits'), { studentIds: [students[0].studentId] })).status).toBe(409);
    expect((await db('course_registrations').where({ enrolment_id: students[2].enrolmentId, offering_id: subject.offering.id }).first()).status).toBe('completed');
  });
});

describe('exams', () => {
  let bookId; let exam; let period; let incident;
  const during = [at(-0.02), at(0.06)];

  test('timetable is refused until every problem is fixed', async () => {
    const g = ok(await api(lecturer).post(`${A}/gradebooks`, { subjectId: second.id, components: [{ title: 'Exam', kind: 'final_exam', weight: 100, maxMarks: 100 }] }), 201);
    bookId = g.id;
    period = ok(await api(exams).post(`${A}/exam-periods`, { name: 'S1 exams', termId: term.id }), 201);
    exam = ok(await api(exams).post(`${A}/exam-periods/${period.id}/exams`, { gradebookId: bookId, componentId: g.components[0].id, startsAt: during[0], endsAt: during[1] }), 201);
    expect(exam.candidates).toHaveLength(3);
    const early = await api(exams).post(`${A}/exam-periods/${period.id}/publish`);
    expect(early.status).toBe(409);
    expect((await api(students[0]).get(`${A}/exams/mine`)).body.data).toEqual([]);

    await db('room_bookings').insert({ room_id: room.id, starts_at: at(0), ends_at: at(0.1), purpose: 'class' });
    const sittings = { sittings: [{ roomId: room.id, invigilators: [{ userId: stranger.id, lead: true }] }] };
    expect((await api(exams).put(`${A}/exams/${exam.id}/sittings`, sittings)).status).toBe(409);
    await db('room_bookings').update({ cancelled_at: new Date() });
    const s = ok(await api(exams).put(`${A}/exams/${exam.id}/sittings`, sittings));
    const seated = ok(await api(exams).post(`${A}/exams/${exam.id}/seating`));
    const taken = seated.candidates.find((c) => c.studentId === students[1].studentId).seat;
    ok(await api(exams).patch(`${A}/exams/${exam.id}/candidates/${students[0].studentId}`, { arrangements: 'Large print', extraMinutes: 30 }));
    expect((await api(exams).patch(`${A}/exams/${exam.id}/candidates/${students[0].studentId}`, { sittingId: s.sittings[0].id, seat: taken })).status).toBe(409);

    // A second exam at the same hour for the same students is caught, and shares the hall only while seats last.
    const clash = ok(await api(exams).post(`${A}/exam-periods/${period.id}/exams`, { gradebookId: bookId, title: 'Clash', startsAt: during[0], endsAt: during[1] }), 201);
    const found = ok(await api(exams).get(`${A}/exam-periods/${period.id}`)).problems.map((p) => p.message);
    expect(found.filter((m) => m.startsWith('Clash') && m.includes('also sits'))).toHaveLength(3);
    expect((await api(exams).put(`${A}/exams/${clash.id}/sittings`, sittings)).status).toBe(409);
    ok(await api(exams).post(`${A}/exams/${clash.id}/cancel`, { reason: 'Entered twice' }));
    ok(await api(exams).post(`${A}/exam-periods/${period.id}/publish`));
  });

  test('students see their own seat, invigilators their own room', async () => {
    const [mine] = ok(await api(students[0]).get(`${A}/exams/mine`));
    expect(mine).toMatchObject({ room: 'Main Hall', arrangements: 'Large print', eligible: true });
    expect(new Set((await db('exam_candidates').where({ exam_id: exam.id }).pluck('seat'))).size).toBe(3);
    expect((await api(students[0]).get(`${A}/exams/${exam.id}`)).status).toBe(403);
    expect((await api(lecturer).get(`${A}/exams/${exam.id}`)).status).toBe(403);
    expect(ok(await api(stranger).get(`${A}/exams/${exam.id}`)).candidates).toHaveLength(3);

    const records = students.map((s, i) => ({ studentId: s.studentId, attendance: i === 2 ? 'absent' : 'present' }));
    expect((await api(lecturer).post(`${A}/exams/${exam.id}/attendance`, { records })).status).toBe(403);
    ok(await api(stranger).post(`${A}/exams/${exam.id}/attendance`, { records }));
    incident = ok(await api(stranger).post(`${A}/exams/${exam.id}/incidents`, { kind: 'misconduct', studentId: students[1].studentId, description: 'Notes under the desk' }), 201);
    await expect(db('exam_incidents').update({ description: 'x' })).rejects.toThrow(/append-only/);
    expect(ok(await api(lecturer).post(book(bookId, '/sync'))).changed).toBe(1); // the absence
  });

  test('a misconduct case holds the result until someone else decides', async () => {
    expect((await api(lecturer).post(`${A}/cases`, { kind: 'misconduct', incidentId: incident.id, grounds: 'Notes' })).status).toBe(403);
    const k = ok(await api(exams).post(`${A}/cases`, { kind: 'misconduct', incidentId: incident.id, grounds: 'Notes found' }), 201);
    const component = (await db('gradebook_components').where({ gradebook_id: bookId }).first()).id;
    ok(await enter(bookId, component, [[students[0], 30], [students[1], 80]]));
    await release(bookId);
    const [held] = await resultOf(students[1], second.id);
    expect(held).toMatchObject({ withheld: true, percent: null, grade: null, marksObtained: null });
    expect((await api(exams).post(`${A}/results/${held._id}/restore`, { reason: 'x' })).status).toBe(409);

    ok(await api(exams).post(`${A}/cases/${k.id}/notes`, { body: 'Internal: seen before', visibleToStudent: false }));
    const seen = ok(await api(students[1]).get(`${A}/cases/${k.id}`));
    expect(JSON.stringify(seen)).not.toContain('Internal');
    expect((await api(students[0]).get(`${A}/cases/${k.id}`)).status).toBe(404);
    expect((await api(lecturer).get(`${A}/cases/${k.id}`)).status).toBe(404);
    expect((await api(principal).post(`${A}/cases/${k.id}/decision`, { outcome: 'upheld', decisionNote: 'x' })).status).toBe(400);
    ok(await api(principal).post(`${A}/cases/${k.id}/decision`, { outcome: 'not_proven', decisionNote: 'The notes were not hers' }));
    await expect(db('academic_cases').where({ id: k.id }).update({ outcome: 'proven' })).rejects.toThrow(/closed/);
    ok(await api(exams).post(`${A}/results/${held._id}/restore`, { reason: 'Not proven' }));
    expect(await resultOf(students[1], second.id)).toMatchObject([{ withheld: false, percent: 80 }]);
  });

  test('an appeal is the student’s own, once, and within the time allowed', async () => {
    const [r] = await resultOf(students[0], second.id);
    expect((await api(students[1]).post(`${A}/cases`, { kind: 'appeal', resultId: r._id, grounds: 'x' })).status).toBe(404);
    const k = ok(await api(students[0]).post(`${A}/cases`).field('kind', 'appeal').field('resultId', r._id).field('grounds', 'Question 3 was not marked').attach('file', PDF, 'a.pdf'), 201);
    expect((await api(students[0]).post(`${A}/cases`, { kind: 'appeal', resultId: r._id, grounds: 'again' })).status).toBe(409);
    const file = `${A}/cases/${k.id}/notes/${k.events[0].id}/file`;
    expect((await api(stranger).get(file)).status).toBe(404);
    expect((await api(registrar).get(file)).status).toBe(200);
    expect((await api(registrar).put(`${A}/cases/${k.id}/assignee`, { userId: lecturer.id })).status).toBe(409); // marked it
    ok(await api(principal).post(`${A}/cases/${k.id}/decision`, { outcome: 'rejected', decisionNote: 'Question 3 was marked' }));
    await db('results').where({ id: (await resultOf(students[2], second.id))[0]._id }).update({ published_at: at(-15) });
    expect((await api(students[2]).post(`${A}/cases`, { kind: 'appeal', resultId: (await resultOf(students[2], second.id))[0]._id, grounds: 'late' })).status).toBe(409);
  });
});

describe('board, progression and documents', () => {
  let board;
  const decisionFor = (b, s) => b.decisions.find((d) => d.enrolmentId === s.enrolmentId);

  test('suggests from the rules, records why it differs, and needs a second person', async () => {
    board = ok(await api(registrar).post(`${A}/boards`, { title: 'S1 board', programmeId: setup.programme.id, termId: term.id, endsStage: true }), 201);
    expect(students.map((s) => decisionFor(board, s).decision)).toEqual(['resit', 'complete', 'resit']);
    expect(decisionFor(board, students[1]).standing).toMatchObject({ gpa: 3, averagePercent: 68, creditsEarned: 6, failed: [] }); // C (2) and A (4)
    const path = `${A}/boards/${board.id}`;
    expect((await api(registrar).put(`${path}/decisions/${students[0].enrolmentId}`, { decision: 'proceed' })).status).toBe(400);
    ok(await api(registrar).put(`${path}/decisions/${students[0].enrolmentId}`, { decision: 'proceed_with_carry', reason: 'Illness during the exam' }));
    expect((await api(principal).post(`${path}/confirm`)).status).toBe(409); // no minutes yet
    ok(await api(registrar).patch(path, { heldOn: on(0), minutes: 'All results considered.', members: [{ name: 'A. Chair', role: 'Chair' }] }));
    expect((await api(registrar).post(`${path}/confirm`)).status).toBe(403);
    expect((await api(hod).get(path)).status).toBe(200);
    expect((await api(lecturer).get(path)).status).toBe(404);
    expect(ok(await api(students[0]).get(`${A}/progress/mine`))[0].decisions).toEqual([]);
    ok(await api(principal).post(`${path}/confirm`));
    expect(ok(await api(students[0]).get(`${A}/progress/mine`))[0]).toMatchObject({ stage: 2, decisions: [{ decision: 'proceed_with_carry' }] });
    await expect(db('board_decisions').update({ decision: 'repeat', reason: 'x' })).rejects.toThrow(/confirmed board/);
  });

  test('a transcript is numbered, frozen, verifiable and revocable', async () => {
    const body = { enrolmentId: students[1].enrolmentId };
    expect((await api(registrar).post(`${A}/documents/transcripts`, body)).body.message).toMatch(/signatories/);
    await db('settings').where({ key: 'documents.signatories' }).update({ value: JSON.stringify([{ name: 'Ɛlizabɛt Kɔrɔma', title: 'Registrar' }]) });
    expect((await api(lecturer).post(`${A}/documents/transcripts`, body)).status).toBe(403);
    const d = ok(await api(registrar).post(`${A}/documents/transcripts`, body), 201);
    expect(d.serial).toMatch(/^TRN-\d{4}-\d{6}$/);
    expect(d.content).toMatchObject({ gpa: 3, terms: [{ term: 'S1', results: [{ grade: 'C' }, { grade: 'A' }] }] });
    const shown = (await api().get(`${A}/verify/${d.verificationToken}`)).body;
    expect(Object.keys(shown).sort()).toEqual(['institution', 'issuedOn', 'name', 'programme', 'serial', 'status', 'type', 'valid']);
    expect((await api().get(`${A}/verify/not-a-real-token`)).body).toEqual({ valid: false, status: 'not_found' });
    await expect(db('academic_documents').update({ content: '{}' })).rejects.toThrow(/only revoked/);

    const pdf = await api(students[1]).get(`${A}/documents/${d.id}/pdf`).buffer().parse((res, cb) => { const b = []; res.on('data', (x) => b.push(x)).on('end', () => cb(null, Buffer.concat(b))); });
    expect(pdf.body.subarray(0, 5).toString()).toBe('%PDF-');
    expect((await api(students[0]).get(`${A}/documents/${d.id}/pdf`)).status).toBe(404);

    const again = ok(await api(registrar).post(`${A}/documents/transcripts`, { ...body, replacesId: d.id, reason: 'Damaged' }), 201);
    expect((await api().get(`${A}/verify/${d.verificationToken}`)).body).toEqual({ valid: false, status: 'revoked' });
    ok(await api(registrar).post(`${A}/documents/${again.id}/revoke`, { reason: 'Wrong name' }));
    expect((await api().get(`${A}/verify/${again.verificationToken}`)).body.valid).toBe(false);
  });

  test('a certificate follows completion and an approval', async () => {
    const body = { enrolmentId: students[1].enrolmentId, reason: 'Programme completed' };
    expect((await api(registrar).post(`${A}/documents/certificates`, body)).status).toBe(409); // still active
    const end = await db('approval_requests').where({ kind: 'enrolment.status', entity_id: students[1].enrolmentId }).first();
    ok(await api(registrar).post(`/approvals/${end.id}/decision`, { approve: true })); // raised by the board
    const request = await api(registrar).post(`${A}/documents/certificates`, body);
    expect((await api(registrar).post(`/approvals/${expectOk(request).id}/decision`, { approve: true })).status).toBe(403);
    await approve(principal, request);
    const [c] = ok(await api(students[1]).get(`${A}/documents/mine`));
    expect(c).toMatchObject({ kind: 'certificate' });
    expect(ok(await api(students[1]).get(`${A}/documents/${c.id}`)).content).toMatchObject({ classification: 'Credit' });
    expect((await api(registrar).post(`${A}/documents/certificates`, body)).status).toBe(409);
  });

  test('staff at another campus see none of it', async () => {
    const far = await db('campuses').where({ code: 'WAT' }).first();
    const other = await makeUser({ role: 'examinations_officer', scope: { campus_id: far.id } });
    const clerk = await makeUser({ role: 'registrar', scope: { campus_id: far.id } });
    expect(ok(await api(other).get(`${A}/gradebooks`))).toEqual([]);
    expect(ok(await api(other).get(`${A}/cases`))).toEqual([]);
    expect((await api(other).get(`${A}/boards/${board.id}`)).status).toBe(404);
    expect(ok(await api(clerk).get(`${A}/documents`))).toEqual([]);
    expect((await api(clerk).post(`${A}/documents/transcripts`, { enrolmentId: students[0].enrolmentId })).status).toBe(403);
    expect((await api(clerk).get(`${A}/progress/${students[0].studentId}`)).status).toBe(404);
  });
});
