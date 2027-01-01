// Offer letters, actions on many applications, the sponsor view, and the slots for outside services.
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { registerProvider, sendQueued } from '../../src/services/notification.service.js';
import { registerSimilarityProvider, runSimilarityChecks } from '../../src/services/similarity.service.js';
import { makeClassroom, makeStudent } from './classroom.js';
import { api, at, db, expectOk, makeIntake, makeUser, on, PASSWORD, resetDb, reviewed, submitted } from './helpers.js';

let officer; let manager; let registrar;
const applicant = () => makeUser({ portalRole: 'applicant' });
beforeAll(async () => {
  await resetDb();
  [officer, manager, registrar] = await Promise.all(['admissions_officer', 'admissions_manager', 'registrar'].map((role) => makeUser({ role })));
});
afterAll(() => db.destroy());

describe('applications', () => {
  it('prints the offer letter for the applicant and staff, and for nobody else', async () => {
    const { intake } = await makeIntake();
    const me = await applicant();
    const a = await reviewed(me, intake, officer);
    const letter = (u) => api(u).get(`/applications/${a.id}/offer/letter.pdf`);
    expect((await letter(me)).status).toBe(404);
    expectOk(await api(manager).post(`/applications/${a.id}/decision`, { decision: 'conditional_offer', conditions: 'Bring the original certificate' }));
    const res = await letter(me);
    expect(res.headers['content-type']).toBe('application/pdf');
    expect(res.body.subarray(0, 5).toString()).toBe('%PDF-');
    expect((await letter(manager)).status).toBe(200);
    expect((await letter(await applicant())).status).toBe(404);
  });

  it('acts on many applications, one by one, with the usual checks', async () => {
    const { intake } = await makeIntake({ capacity: 1 });
    const [a, b] = [await submitted(await applicant(), intake), await submitted(await applicant(), intake)];
    const bulk = (u, body) => api(u).post('/applications/bulk', body);
    const applicationIds = [a.id, b.id];
    expect((await bulk(await applicant(), { action: 'start_review', applicationIds })).status).toBe(403);
    expect((await bulk(officer, { action: 'request_documents', applicationIds })).status).toBe(400);
    expect((await bulk(officer, { action: 'decision', decision: 'conditional_offer', applicationIds })).status).toBe(400);
    expect(expectOk(await bulk(officer, { action: 'assign', userId: officer.id, applicationIds })).done).toBe(2);
    expect(expectOk(await bulk(officer, { action: 'start_review', applicationIds: [...applicationIds, a.id] }))).toMatchObject({ requested: 2, done: 2 });
    expect(expectOk(await bulk(officer, { action: 'decision', decision: 'reject', applicationIds })).results.map((r) => r.status)).toEqual([403, 403]);
    expect(expectOk(await bulk(manager, { action: 'decision', decision: 'reject', applicationIds })).results[0].message).toMatch(/review must be recorded/);
    for (const x of [a, b]) {
      expectOk(await api(officer).post(`/applications/${x.id}/documents/${x.documents[0].id}/check`, { status: 'accepted' }));
      expectOk(await api(officer).post(`/applications/${x.id}/reviews`, { recommendation: 'offer', requirementsMet: { wassce: true } }));
    }
    const r = expectOk(await bulk(manager, { action: 'decision', decision: 'offer', applicationIds }));
    expect(r).toMatchObject({ done: 1, refused: 1 }); // one seat
    expect(r.results[1].message).toMatch(/full/);
    expect((await db('applications').whereIn('id', applicationIds).orderBy('status').pluck('status'))).toEqual(['offer_made', 'under_review'].sort());
  });
});

describe('sponsor view', () => {
  const codeFor = async (email) => (await db('notifications').where({ recipient: email, template: 'sponsor_invitation' }).orderBy('created_at', 'desc').first()).body.match(/Your code: (\S+)/)[1];

  it('shows only what the student shares, and stops when the student says so', async () => {
    const student = await makeStudent('Kamara');
    const other = await makeStudent('Bangura');
    const email = 'parent@example.test';
    const invite = (u, body) => api(u).post('/sponsor-access/given', { name: 'A Parent', email, relationship: 'parent', shares: ['account'], ...body });
    expect((await invite(student, { shares: ['medical'] })).status).toBe(400);
    expect((await invite(student, { email: student.email })).status).toBe(400);
    const given = expectOk(await invite(student));
    expect(given).toMatchObject({ status: 'invited', shares: ['account'] });
    expect(given).not.toHaveProperty('codeHash');
    expect((await invite(student)).status).toBe(409);

    const details = { firstName: 'A', lastName: 'Parent', password: PASSWORD };
    expect((await api().post('/sponsor-access/accept', { ...details, code: 'AAAA-BBBB' })).status).toBe(400);
    const code = await codeFor(email);
    expectOk(await api().post('/sponsor-access/accept', { ...details, code }));
    expect((await api().post('/sponsor-access/accept', { ...details, code })).status).toBe(400);
    const parent = (await api().post('/auth/login', { email, password: PASSWORD })).body;
    expect(parent.user).toMatchObject({ role: 'parent', emailVerified: true, permissions: [] });

    const see = (what, id = student.studentId) => api(parent).get(`/sponsor-access/students/${id}/${what}`);
    expect(expectOk(await api(parent).get('/sponsor-access/students'))).toMatchObject([{ studentId: student.studentId, shares: ['account'] }]);
    const account = expectOk(await see('account'));
    expect(account).not.toHaveProperty('holds');
    expect(account.student).not.toHaveProperty('email');
    expect((await see('statement.pdf')).headers['content-type']).toBe('application/pdf');
    expect((await see('results')).status).toBe(403);
    expect((await see('account', other.studentId)).status).toBe(404);
    for (const path of [`/students/${student.studentId}`, `/finance/students/${student.studentId}/account`, '/students', '/student/my-results', `/attendance/student/${student.studentId}`]) {
      expect((await api(parent).get(path)).status).toBeGreaterThanOrEqual(403);
    }

    expect((await api(other).patch(`/sponsor-access/given/${given.id}`, { shares: ['results'] })).status).toBe(404);
    expectOk(await api(student).patch(`/sponsor-access/given/${given.id}`, { shares: ['results', 'attendance'] }));
    expect(expectOk(await see('results'))).toEqual([]);
    expectOk(await see('attendance'));
    expect((await see('account')).status).toBe(403);
    await db('sponsor_access').where({ id: given.id }).update({ expires_on: on(-1) });
    expect((await see('results')).status).toBe(404);
    await db('sponsor_access').where({ id: given.id }).update({ expires_on: null });

    expect(expectOk(await api(registrar).get(`/sponsor-access/of-student/${student.studentId}`))).toMatchObject([{ email, status: 'active' }]);
    expect((await api(parent).get(`/sponsor-access/of-student/${student.studentId}`)).status).toBe(403);
    expectOk(await api(student).put('/consents/mine', { purpose: 'sponsor_access', granted: false }));
    expect((await see('results')).status).toBe(404);
    expect(expectOk(await api(student).get('/sponsor-access/given'))[0].status).toBe('ended');
    expect(await db('audit_events').where({ action: 'sponsor_access.viewed' }).count({ n: '*' }).first()).toMatchObject({ n: 4 });
  });

  it('lets someone with an account use a code sent to their own address only', async () => {
    const student = await makeStudent('Conteh');
    const sponsor = await applicant();
    expectOk(await api(student).post('/sponsor-access/given', { name: 'Sponsor', email: sponsor.email, relationship: 'sponsor', shares: ['results'] }));
    const code = await codeFor(sponsor.email);
    expect((await api().post('/sponsor-access/accept', { firstName: 'X', lastName: 'Y', password: PASSWORD, code })).status).toBe(409);
    expect((await api(await applicant()).post('/sponsor-access/claim', { code })).status).toBe(403);
    expectOk(await api(sponsor).post('/sponsor-access/claim', { code: code.toLowerCase() }));
    expect(expectOk(await api(sponsor).get('/sponsor-access/students'))).toHaveLength(1);
  });
});

describe('slots for outside services', () => {
  it('checks a mobile number once a text message provider exists, and drops the check when the number changes', async () => {
    const me = await applicant();
    await db('users').where({ id: me.id }).update({ email_verified_at: null });
    expect((await api(me).post('/auth/phone/send-code')).body.message).toMatch(/not available/);
    const texts = [];
    registerProvider('sms', { isReady: () => true, send: async (n) => { texts.push(n); return 'ref'; } });
    try {
      expect((await api(me).post('/auth/phone/send-code')).body.message).toMatch(/Add a mobile number/);
      const phone = (v) => db('persons').where({ id: me.personId }).update({ phone: v });
      await phone('+23276000001');
      expect((await api(me).post('/auth/phone/send-code')).status).toBe(200);
      for (let i = 0; i < 50 && !texts.some((t) => t.user_id === me.id); i += 1) { await sendQueued(); await new Promise((r) => { setTimeout(r, 20); }); }
      const [text] = texts.filter((t) => t.user_id === me.id);
      expect(text.recipient).toBe('+23276000001');
      const code = text.body.match(/\d{6}/)[0];
      await phone('+23276000002');
      expect((await api(me).post('/auth/phone/verify', { code })).status).toBe(400);
      await phone('+23276000001');
      expect((await api(me).post('/auth/phone/verify', { code })).status).toBe(200);
      expect((await api(me).get('/auth/me')).body).toMatchObject({ phoneVerified: true, emailVerified: false });
      const { intake } = await makeIntake();
      expect((await submitted(me, intake)).status).toBe('submitted');
      await phone('+23276000003');
      expect((await api(me).get('/auth/me')).body.phoneVerified).toBe(false);
    } finally {
      registerProvider('sms', { isReady: () => false, send: async () => null });
    }
  });

  it('sends work to a similarity service without the student\'s name, and makes class links', async () => {
    const c = await makeClassroom({ students: 1 });
    const assignment = expectOk(await api(c.lecturer).post('/assignment/create-assignment', { title: 'Essay', subjectId: c.subjectId, dueDate: at(3), totalMarks: 20 }));
    expectOk(await api(c.learners[0]).post('/submission/submit-assignment', { assignmentId: assignment._id, content: 'My essay' }));
    const work = await db('submissions').where({ assignment_id: assignment._id }).first();
    const path = `/submission/${work.id}/similarity-checks`;
    expect((await api(c.lecturer).post(path)).body.message).toMatch(/No similarity service/);
    const sent = [];
    let answer = null;
    registerSimilarityProvider({ name: 'fake', isReady: () => true, submit: async (w) => { sent.push(w); return 'R1'; }, fetch: async () => answer });
    expect((await api(c.learners[0]).post(path)).status).toBe(403);
    expect((await api(c.lecturer).post(path)).status).toBe(202);
    expect((await api(c.lecturer).post(path)).status).toBe(409);
    await runSimilarityChecks();
    expect(Object.keys(sent[0]).sort()).toEqual(['file', 'reference', 'text']);
    expect(sent[0].text).toBe('My essay');
    answer = { percentage: 12.5, reportUrl: 'https://example.test/r' };
    await db('similarity_checks').update({ next_attempt_at: at(-1) });
    await runSimilarityChecks();
    expect(expectOk(await api(c.lecturer).get(path))).toMatchObject([{ status: 'done', percentage: 12.5 }]);
    expect((await api(c.learners[0]).get(path)).status).toBe(403);
    registerSimilarityProvider(null);

    const [session] = await db('class_sessions').insert({ subject_id: c.subjectId, lecturer_id: c.lecturer.id, starts_at: at(3), ends_at: new Date(Date.parse(at(3)) + 3_600_000), created_by: c.lecturer.id, delivery_mode: 'online', kind: 'lecture' }).returning('*');
    const meet = (u) => api(u).post(`/timetable/sessions/${session.id}/meeting`);
    expect((await meet(c.lecturer)).status).toBe(409);
    Object.assign(process.env, { VIDEO_PROVIDER: 'jitsi', JITSI_BASE_URL: 'https://meet.college.test/' });
    expect((await meet(c.other)).status).toBe(403);
    expect((await meet(c.lecturer)).body.message).toMatch(/Class links must be on/);
    await db('settings').where({ key: 'learning.live_class_hosts' }).update({ value: JSON.stringify(['college.test']) });
    expect(expectOk(await meet(c.lecturer)).meetingLink).toMatch(/^https:\/\/meet\.college\.test\/class-[a-z2-7]{32}$/);
    expect((await db('class_sessions').where({ id: session.id }).first()).meeting_provider).toBe('jitsi');
    expect((await meet(c.lecturer)).status).toBe(409);
    const it = await makeUser({ role: 'it_support' });
    expect(expectOk(await api(it).get('/integrations')).find((s) => s.service === 'video_classes')).toMatchObject({ ready: true, provider: 'jitsi' });
    delete process.env.VIDEO_PROVIDER;
  });
});
