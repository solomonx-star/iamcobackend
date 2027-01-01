import { afterAll, beforeAll, describe, expect, test } from '@jest/globals';
import { api, at, db, expectOk, makeIntake, makeUser, on, PDF, resetDb } from './helpers.js';

let careers; let hod; let otherHod; let registrar; let finance; let student; let graduate; let stranger; let lecturer;
let intake; let enrolmentId; let finishedId; let requirementId; let employerId;

const enrol = async (user, number, status, extra = {}) => {
  const [s] = await db('students').insert({ person_id: user.personId, student_number: number }).returning('id');
  const [e] = await db('enrolments').insert({
    student_id: s.id, programme_id: intake.programme.id, intake_id: intake.intake.id, campus_id: intake.campus.id, curriculum_version_id: intake.curriculum.id, delivery_mode: 'in_person', status, started_on: on(-400), ...extra,
  }).returning('id');
  return e.id;
};

beforeAll(async () => {
  await resetDb();
  intake = await makeIntake();
  careers = await makeUser({ role: 'careers_officer' });
  hod = await makeUser({ role: 'hod', scope: { programme_id: intake.programme.id } });
  otherHod = await makeUser({ role: 'hod', scope: { programme_id: (await makeIntake()).programme.id } });
  registrar = await makeUser({ role: 'registrar' });
  finance = await makeUser({ role: 'finance_manager' });
  lecturer = await makeUser({ portalRole: 'lecturer' });
  [student, graduate, stranger] = [await makeUser({ portalRole: 'student' }), await makeUser({ portalRole: 'student', firstName: 'Mariama', lastName: 'Sesay' }), await makeUser({ portalRole: 'student' })];
  enrolmentId = await enrol(student, 'S-1', 'active');
  finishedId = await enrol(graduate, 'S-2', 'graduated', { ended_on: on(-30) });
  await db.raw('ALTER TABLE curriculum_requirements DISABLE TRIGGER USER');
  [{ id: requirementId }] = await db('curriculum_requirements').insert({ curriculum_version_id: intake.curriculum.id, kind: 'internship', title: 'Internship', hours_required: 12, position: 1 }).returning('id');
  await db.raw('ALTER TABLE curriculum_requirements ENABLE TRIGGER USER');
});
afterAll(() => db.destroy());

describe('employers and opportunities', () => {
  test('only approved employers reach the job board, and only the people it is for see it', async () => {
    expect((await api(hod).post('/careers/employers', { name: 'Acme' })).status).toBe(403);
    employerId = expectOk(await api(careers).post('/careers/employers', { name: 'Acme', contactEmail: 'HR@acme.test' })).id;
    const job = { employerId, kind: 'internship', title: 'Accounts intern', description: 'Help with the books', closesOn: on(10), audience: 'students', programmeIds: [intake.programme.id] };
    const jobId = expectOk(await api(careers).post('/careers/opportunities', job)).id;
    const publish = () => api(careers).post(`/careers/opportunities/${jobId}/status`, { status: 'published' });
    expect((await publish()).status).toBe(409);
    expectOk(await api(careers).patch(`/careers/employers/${employerId}`, { status: 'approved' }));
    expectOk(await publish());
    expect(expectOk(await api(student).get('/careers/job-board'))).toMatchObject([{ title: 'Accounts intern', employerName: 'Acme' }]);
    expect(expectOk(await api(graduate).get('/careers/job-board'))).toEqual([]);
    expect((await api(stranger).get('/careers/job-board')).status).toBe(403);
    expect((await api(graduate).post(`/careers/job-board/${jobId}/apply`, { statement: 'Please' })).status).toBe(404);

    const mine = expectOk(await api(student).post(`/careers/job-board/${jobId}/apply`).field('statement', 'I am keen').attach('file', PDF, 'cv.pdf'));
    expect((await api(student).post(`/careers/job-board/${jobId}/apply`, { statement: 'Again' })).status).toBe(409);
    expect((await api(graduate).get(`/careers/applications/${mine.id}/cv`)).status).toBe(404);
    expect((await api(careers).get(`/careers/applications/${mine.id}/cv`)).status).toBe(200);
    const move = (user, status, extra) => api(user).post(`/careers/applications/${mine.id}/status`, { status, ...extra });
    expect((await move(student, 'offered')).status).toBe(409);
    expect((await move(careers, 'interview')).status).toBe(400);
    expectOk(await move(careers, 'interview', { interviewAt: at(2), note: 'Private remark' }));
    expectOk(await move(careers, 'offered'));
    expect((await move(careers, 'accepted')).status).toBe(409);
    expectOk(await move(student, 'accepted'));
    expect(JSON.stringify(expectOk(await api(student).get(`/careers/applications/${mine.id}`)))).not.toContain('Private remark');
  });
});

describe('placements', () => {
  test('logbook hours count once approved, and the placement closes only when its conditions are met', async () => {
    const plan = { enrolmentId, employerId, role: 'Intern', learningObjectives: 'Ledgers', supervisorName: 'Ms K', supervisorEmail: 'k@acme.test', startsOn: on(-5), endsOn: on(20), hoursExpected: 12, requirementId, collegeSupervisorId: lecturer.id };
    expect((await api(otherHod).post('/careers/placements', plan)).status).toBe(403);
    expect((await api(hod).post('/careers/placements', { ...plan, endsOn: on(-9) })).status).toBe(400);
    const { id } = expectOk(await api(hod).post('/careers/placements', plan));
    expect((await api(hod).post('/careers/placements', plan)).status).toBe(409);
    expect((await api(otherHod).get(`/careers/placements/${id}`)).status).toBe(404);
    expect(expectOk(await api(otherHod).get('/careers/placements'))).toHaveLength(0);
    expect(expectOk(await api(lecturer).get('/careers/placements'))).toHaveLength(1);

    const log = (day, body = {}) => api(student).put(`/careers/placements/${id}/log`, { logDate: on(day), attendance: 'present', hours: 6, activities: 'Posting', ...body });
    const status = (s, note) => api(hod).post(`/careers/placements/${id}/status`, { status: s, note });
    expect((await log(-1)).status).toBe(409);
    expectOk(await status('active'));
    expect((await log(1)).status).toBe(400);
    expect((await log(-1, { hours: 13 })).status).toBe(400);
    expect((await api(lecturer).put(`/careers/placements/${id}/log`, { logDate: on(-1), attendance: 'absent' })).status).toBe(403);
    const days = [expectOk(await log(-3)), expectOk(await log(-2)), expectOk(await log(-1, { attendance: 'absent', hours: undefined }))].map((l) => l.id);
    const review = (user, body) => api(user).post(`/careers/placements/${id}/log/review`, body);
    expect((await review(student, { logIds: days, approve: true })).status).toBe(403);
    expectOk(await review(lecturer, { logIds: [days[0]], approve: false, note: 'Say more' }));
    expectOk(await log(-3, { activities: 'Posting and filing' }));
    expect((await status('completed')).status).toBe(409);
    expectOk(await review(lecturer, { logIds: days, approve: true }));
    expect((await review(lecturer, { logIds: days, approve: true })).status).toBe(409);
    expect((await log(-3)).status).toBe(409);
    expect((await db('requirement_records').where({ requirement_id: requirementId }).sum({ h: 'hours' }).first()).h).toBe(12);
    expect(expectOk(await api(student).get(`/careers/placements/${id}`))).toMatchObject({ hoursApproved: 12, attendancePercentage: 66.7 });
    expect((await status('completed')).status).toBe(409); // no employer evaluation yet

    expectOk(await api(lecturer).post(`/careers/placements/${id}/evaluation-link`));
    const { body } = await db('notifications').where({ recipient: 'k@acme.test' }).first();
    const [, token] = body.match(/placement-evaluation\/([\w-]+)/);
    expect(JSON.stringify(await db('placement_evaluation_links'))).not.toContain(token);
    const form = expectOk(await api().get(`/public/careers/placement-evaluations/${token}`));
    const answer = (ratings) => api().post(`/public/careers/placement-evaluations/${token}`, { givenBy: 'Ms K', ratings, wouldHostAgain: false });
    expect((await answer({ attendance: 5 })).status).toBe(400);
    const all = Object.fromEntries(form.criteria.map((c) => [c.key, 4]));
    expectOk(await answer(all));
    expect((await answer(all)).status).toBe(404);
    expect(JSON.stringify(expectOk(await api(student).get(`/careers/placements/${id}`)).evaluations)).not.toContain('wouldHostAgain');
    expectOk(await status('completed'));

    expectOk(await api(hod).post(`/careers/placements/${id}/letter`));
    const pdf = await api(student).get(`/careers/placements/${id}/letter.pdf`);
    expect(pdf.headers['content-type']).toBe('application/pdf');
  });
});

describe('events, alumni and gifts', () => {
  test('the last place goes to one person, and the link is shown only to those who booked', async () => {
    const { id } = expectOk(await api(careers).post('/careers/events', { kind: 'cv_workshop', title: 'CVs', description: 'Bring yours', startsAt: at(3), endsAt: at(3.1), meetingLink: 'https://meet.example.test/x', capacity: 1 }));
    expectOk(await api(careers).post(`/careers/events/${id}/publish`));
    const results = await Promise.all([student, graduate].map((u) => api(u).post(`/careers/events/${id}/booking`)));
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    const links = [];
    for (const u of [student, graduate]) links.push(expectOk(await api(u).get('/careers/events/open'))[0].meetingLink);
    expect(links.filter(Boolean)).toHaveLength(1);
  });

  test('alumni appear only if they choose to, and contact details only during a mentorship', async () => {
    expect((await api(student).put('/careers/my/alumni-profile', { inDirectory: true })).status).toBe(403);
    expect(expectOk(await api(student).get('/careers/directory'))).toHaveLength(0);
    expectOk(await api(graduate).put('/careers/my/alumni-profile', { inDirectory: true, isMentor: true, mentorTopics: 'Audit', agreesToContact: true }));
    const [found] = expectOk(await api(student).get('/careers/directory?mentors=true'));
    expect(found.name).toBe('Mariama Sesay');
    expect(JSON.stringify(found)).not.toContain('@');
    const m = expectOk(await api(student).post(`/careers/directory/${found.personId}/mentorship`, { goal: 'Learn audit' }));
    expect((await api(student).post(`/careers/directory/${found.personId}/mentorship`, { goal: 'Again' })).status).toBe(409);
    expect((await api(student).post(`/careers/mentorships/${m.id}/answer`, { accept: true })).status).toBe(404);
    expectOk(await api(graduate).post(`/careers/mentorships/${m.id}/answer`, { accept: true }));
    expect(expectOk(await api(student).get('/careers/my/mentorships'))[0].contactEmail).toBe(graduate.email);
    const audience = { channel: 'email', audience: { type: 'alumni' } };
    expect((await api(careers).post('/broadcasts/preview', audience)).body.data).toMatchObject({ recipients: 1 });
    expectOk(await api(graduate).put('/careers/my/alumni-profile', { agreesToContact: false }));
    expect((await api(careers).post('/broadcasts/preview', audience)).body.data).toMatchObject({ recipients: 0 });
  });

  test('graduate outcomes are kept once per survey', async () => {
    const v = expectOk(await api(careers).post('/careers/surveys', { title: 'Class of now', finishedFrom: on(-60), finishedTo: on(0), opensOn: on(-1), closesOn: on(30), questions: [{ key: 'advice', label: 'Advice?' }] }));
    expect(expectOk(await api(careers).post(`/careers/surveys/${v.id}/invite`))).toEqual({ sent: 0, withoutConsent: 1 });
    expect(expectOk(await api(graduate).get('/careers/my/surveys'))[0].enrolments[0]).toMatchObject({ enrolmentId: finishedId, answered: false });
    const say = (user, body) => api(user).post(`/careers/my/surveys/${v.id}/answer`, { enrolmentId: finishedId, outcome: 'employed', ...body });
    expect((await say(student)).status).toBe(404);
    expectOk(await say(graduate, { answers: { advice: 'Practise', other: 'dropped' } }));
    expectOk(await say(graduate, { outcome: 'self_employed' }));
    expect(await db('graduate_outcomes')).toMatchObject([{ outcome: 'self_employed' }]);
  });

  test('a gift reaches the ledger once, after someone else verifies it', async () => {
    const g = expectOk(await api(careers).post('/careers/gifts', { personId: graduate.personId, purpose: 'Library', amount: 250.5, method: 'bank_transfer', reference: 'B1', receivedOn: on(0) }));
    expect((await api(careers).post(`/careers/gifts/${g.id}/verification`, { approve: true })).status).toBe(403);
    expectOk(await api(finance).post(`/careers/gifts/${g.id}/verification`, { approve: true }));
    expect((await api(finance).post(`/careers/gifts/${g.id}/verification`, { approve: true })).status).toBe(409);
    expect(await db('journal_entries').where({ source_type: 'alumni_gift' })).toMatchObject([{ total: 250.5, status: 'posted' }]);
  });
});

describe('qualification checks', () => {
  const ask = (graduateName) => api().post('/public/careers/verifications', { organisation: 'Bank X', contactName: 'Mr B', contactEmail: 'b@bank.test', purpose: 'Job offer', graduateName });
  test('nothing is released without the graduate agreeing, and the form does not reveal who studied here', async () => {
    const [known, unknown] = [expectOk(await ask('Mariama Sesay')), expectOk(await ask('Nobody Known'))];
    expect(Object.keys(known)).toEqual(Object.keys(unknown));
    const result = (q) => api().post('/public/careers/verifications/result', q);
    expect((await result({ reference: known.reference, accessCode: unknown.accessCode })).status).toBe(404);
    const [v] = await db('verification_requests').where({ reference: known.reference });
    expect(JSON.stringify(expectOk(await api(registrar).get('/careers/verifications')))).not.toContain(v.access_hash);
    const [match] = expectOk(await api(registrar).get(`/careers/verifications/${v.id}/candidates`));
    expect(match.enrolmentId).toBe(finishedId);
    const decide = (body) => api(registrar).post(`/careers/verifications/${v.id}/decision`, body);
    expect((await decide({ confirm: true })).status).toBe(409);
    expectOk(await api(registrar).post(`/careers/verifications/${v.id}/match`, { enrolmentId: finishedId }));
    expect((await decide({ confirm: true })).status).toBe(409);
    expect((await decide({ confirm: false, note: 'No answer' })).status).toBe(409); // still has time to answer
    expect((await api(student).post(`/careers/my/verifications/${v.id}/consent`, { agree: true })).status).toBe(404);
    expectOk(await api(graduate).post(`/careers/my/verifications/${v.id}/consent`, { agree: true }));
    expect(expectOk(await result(known)).result).toBeNull();
    expectOk(await decide({ confirm: true }));
    const answer = expectOk(await result(known));
    expect(answer).toMatchObject({ status: 'confirmed', result: { name: 'Mariama Sesay', programme: intake.programme.name } });
    expect(Object.keys(answer.result).sort()).toEqual(['awardLevel', 'certificateSerial', 'completedOn', 'institution', 'name', 'programme']);
  });
});
