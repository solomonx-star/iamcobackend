import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { api, at, db, expectOk, makeIntake, makeUser, on, registered, resetDb, reviewed } from './helpers.js';

let officer; let manager; let registrar; let registrar2; let owner;
const applicant = () => makeUser({ portalRole: 'applicant' });
const enrol = async (intake, opts = {}) => {
  const me = opts.me ?? await applicant();
  return { me, ...(await registered({ applicant: me, intake, officer, manager, registrar, ...opts })) };
};
const decide = async (u, res, approve = true) => api(u).post(`/approvals/${expectOk(res).id}/decision`, { approve, note: 'ok' });

beforeAll(async () => {
  await resetDb();
  [officer, manager, registrar, registrar2, owner] = await Promise.all(
    ['admissions_officer', 'admissions_manager', 'registrar', 'registrar', 'super_admin'].map((role) => makeUser({ role })));
});
afterAll(() => db.destroy());

describe('registration', () => {
  it('turns an accepted applicant into a student with one number for life', async () => {
    const first = await makeIntake();
    const s = await enrol(first.intake);
    expect(s.studentNumber).toMatch(/^IAM\/\d{4}\/\d{5}$/);
    const me = expectOk(await api(s.me).get('/students/me'));
    expect(me).toMatchObject({ studentNumber: s.studentNumber, enrolments: [{ status: 'active' }] });
    expect((await api(s.me).get('/auth/me')).body.role).toBe('student');
    const second = await enrol((await makeIntake()).intake, { me: s.me });
    expect(second).toMatchObject({ studentNumber: s.studentNumber, newStudent: false });
    await expect(db('students').where({ id: s.studentId }).del()).rejects.toThrow(/cannot be deleted/);
  });

  it('gives different numbers to students registered at the same moment', async () => {
    const { intake } = await makeIntake();
    const ready = [];
    for (let i = 0; i < 4; i += 1) {
      const me = await applicant();
      const a = await reviewed(me, intake, officer);
      expectOk(await api(manager).post(`/applications/${a.id}/decision`, { decision: 'offer' }));
      expectOk(await api(me).post(`/applications/${a.id}/offer/response`, { accept: true }));
      ready.push(a.id);
    }
    const done = await Promise.all(ready.map((id) => api(registrar).post(`/applications/${id}/register`, {})));
    expect(new Set(done.map((r) => expectOk(r).studentNumber)).size).toBe(4);
  });

  it('waits for offer conditions to be met', async () => {
    const { intake } = await makeIntake();
    const me = await applicant();
    const a = await reviewed(me, intake, officer);
    expect((await api(manager).post(`/applications/${a.id}/decision`, { decision: 'conditional_offer' })).status).toBe(400);
    expectOk(await api(manager).post(`/applications/${a.id}/decision`, { decision: 'conditional_offer', conditions: 'Bring the original' }));
    expectOk(await api(me).post(`/applications/${a.id}/offer/response`, { accept: true }));
    expect((await api(registrar).post(`/applications/${a.id}/register`, {})).status).toBe(409);
    expectOk(await api(manager).post(`/applications/${a.id}/offer/conditions-met`, { note: 'Seen' }));
    expectOk(await api(registrar).post(`/applications/${a.id}/register`, {}));
  });

  it('joins a returning student who signed up again', async () => {
    const { intake } = await makeIntake();
    const [old] = await db('persons').insert({ first_name: 'Old', last_name: 'Student' }).returning('id');
    await db('students').insert({ person_id: old.id, student_number: 'OLD-1' });
    const me = await applicant();
    const a = await reviewed(me, intake, officer);
    expectOk(await api(registrar).post(`/applications/${a.id}/link-person`, { personId: old.id }));
    expectOk(await api(manager).post(`/applications/${a.id}/decision`, { decision: 'offer' }));
    expectOk(await api(me).post(`/applications/${a.id}/offer/response`, { accept: true }));
    expect(expectOk(await api(registrar).post(`/applications/${a.id}/register`, {}))).toMatchObject({ studentNumber: 'OLD-1', newStudent: false });
  });
});

describe('changes', () => {
  it('suspends only on a second approval, and keeps the history', async () => {
    const s = await enrol((await makeIntake()).intake);
    const path = `/students/enrolments/${s.enrolmentId}/change-requests`;
    expect((await api(s.me).post(path, { change: 'status', status: 'completed', reason: 'x' })).status).toBe(403);
    const req = await api(registrar).post(path, { change: 'status', status: 'suspended', reason: 'Conduct' });
    expect((await decide(registrar, req)).status).toBe(403);
    expectOk(await decide(registrar2, req));
    const rec = expectOk(await api(registrar).get(`/students/${s.studentId}`));
    expect(rec.enrolments[0].status).toBe('suspended');
    expect(rec.history.at(-1)).toMatchObject({ before: { status: 'active' }, reason: 'Conduct' });
    expect((await api(registrar).post(path, { change: 'status', status: 'graduated', reason: 'x' })).status).toBe(409);
  });

  it('keeps the original curriculum when moving campus on the same programme', async () => {
    const from = await makeIntake();
    const to = await makeIntake({ campus: 'GOD', programmeId: from.programme.id });
    const s = await enrol(from.intake);
    const req = await api(registrar).post(`/students/enrolments/${s.enrolmentId}/change-requests`, { change: 'transfer', intakeId: to.intake.id, reason: 'Moved house' });
    const mainOnly = await makeUser({ role: 'registrar', scope: { campus_id: from.campus.id } });
    expect((await decide(mainOnly, req)).status).toBe(403);
    expectOk(await decide(registrar2, req));
    const e = expectOk(await api(registrar).get(`/students/${s.studentId}`)).enrolments[0];
    expect(e).toMatchObject({ campusId: to.campus.id, curriculumVersionId: from.curriculum.id });
  });

  it('lets students change contact details but not identity', async () => {
    const s = await enrol((await makeIntake()).intake);
    expect((await api(s.me).patch('/students/me', { firstName: 'Other' })).status).toBe(403);
    expectOk(await api(s.me).patch('/students/me', { phone: '+23277000000', emergencyContacts: [{ name: 'Mum', phone: '+23277111111' }] }));
    expect(expectOk(await api(s.me).get('/students/me'))).toMatchObject({ phone: '+23277000000', emergencyContacts: [{ name: 'Mum' }] });
  });

  it('hides students from staff at another campus', async () => {
    const main = await makeIntake();
    const s = await enrol(main.intake);
    const campus = await db('campuses').where({ code: 'WAT' }).first();
    const elsewhere = await makeUser({ role: 'registrar', scope: { campus_id: campus.id } });
    expect((await api(elsewhere).get(`/students/${s.studentId}`)).status).toBe(404);
    expect((await api(elsewhere).patch(`/students/${s.studentId}`, { phone: '1' })).status).toBe(404);
    expect((await api(elsewhere).get('/students')).body.total).toBe(0);
  });
});

describe('courses and cards', () => {
  let setup; let term;
  const offer = async (course, meetings, capacity) => expectOk(await api(registrar).post('/course-offerings',
    { courseId: course.id, termId: term.id, campusId: setup.campus.id, capacity, section: Math.random().toString(36).slice(2, 7), meetings }));
  const MON = (a, b) => [{ weekday: 1, startsAt: a, endsAt: b }];

  beforeAll(async () => {
    setup = await makeIntake();
    const year = expectOk(await api(registrar).post('/academic-years', { name: 'Y1', startsOn: on(-10), endsOn: on(300) }));
    term = expectOk(await api(registrar).post('/terms', { academicYearId: year.id, name: 'S1', startsOn: on(-1), endsOn: on(100),
      registrationOpensAt: at(-2), registrationClosesAt: at(5), addDropClosesAt: at(10) }));
  });

  it('checks prerequisites, clashes, duplicates and the add/drop date', async () => {
    const s = await enrol(setup.intake);
    const base = `/students/enrolments/${s.enrolmentId}/courses`;
    const [c1, c2] = setup.courses;
    const o1 = await offer(c1, MON('09:00', '11:00'));
    const clash = await offer(c2, MON('10:00', '12:00'));
    const o2 = await offer(c2, MON('11:00', '12:00'));
    const reg = expectOk(await api(s.me).post(base, { offeringId: o1.id }));
    expect((await api(s.me).post(base, { offeringId: o1.id })).status).toBe(409);
    expect((await api(registrar).post(base, { offeringId: clash.id, overrideReason: 'x' })).body.message).toMatch(/clashes/);
    expect((await api(s.me).post(base, { offeringId: o2.id })).body.message).toMatch(/Prerequisites/);
    expect((await api(s.me).post(base, { offeringId: o2.id, overrideReason: 'please' })).status).toBe(403);
    expect(expectOk(await api(registrar).post(base, { offeringId: o2.id, overrideReason: 'Prior learning' })).overrideReason).toBe('Prior learning');
    expectOk(await api(s.me).post(`${base}/${reg.id}/drop`, {}));
    await db('academic_terms').where({ id: term.id }).update({ add_drop_closes_at: at(-1) });
    const again = expectOk(await api(s.me).post(base, { offeringId: o1.id }));
    expect((await api(s.me).post(`${base}/${again.id}/drop`, {})).status).toBe(409);
    await db('academic_terms').where({ id: term.id }).update({ add_drop_closes_at: at(10) });
    const other = await enrol(setup.intake);
    expect((await api(other.me).post(base, { offeringId: o1.id })).status).toBe(404);
  });

  it('fills the last place once', async () => {
    const [a, b] = [await enrol(setup.intake), await enrol(setup.intake)];
    const o = await offer(setup.courses[0], [], 1);
    const res = await Promise.all([a, b].map((s) => api(s.me).post(`/students/enrolments/${s.enrolmentId}/courses`, { offeringId: o.id })));
    expect(res.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(expectOk(await api(a.me).get(`/students/enrolments/${a.enrolmentId}/offerings/${term.id}`)).find((x) => x.id === o.id).registered).toBe(1);
  });

  it('verifies a card publicly and stops when the student withdraws', async () => {
    const s = await enrol(setup.intake);
    const card = expectOk(await api(registrar).post(`/students/enrolments/${s.enrolmentId}/id-card`, { validUntil: on(300) }));
    const verify = async () => (await api().get(`/students/verify-card/${card.verificationToken}`)).body;
    expect(Object.keys(await verify()).sort()).toEqual(['name', 'programme', 'studentNumber', 'valid', 'validUntil']);
    expectOk(await decide(registrar, await api(s.me).post(`/students/enrolments/${s.enrolmentId}/change-requests`, { change: 'status', status: 'withdrawn', reason: 'Leaving' })));
    expect(await verify()).toEqual({ valid: false });
  });
});

describe('legacy import', () => {
  const row = (x) => ({ firstName: 'Ibrahim', lastName: 'Conteh', dateOfBirth: '2001-02-03', intakeCode: 'LEG', status: 'active', startedOn: '2024-09-01', ...x });
  const preview = async (rows) => expectOk(await api(owner).post('/students/imports', { fileName: 'old.xlsx', rows }));

  it('previews, commits and rolls back without leaving anything behind', async () => {
    await makeIntake({ code: 'LEG' });
    const before = (await db('persons').count({ n: '*' }).first()).n;
    const bad = await preview([row({ studentNumber: 'A1' }), row({ studentNumber: 'A1', lastName: 'Two' }), row({ lastName: '', intakeCode: 'NO', startedOn: '2024-02-31' })]);
    expect(bad).toMatchObject({ totalRows: 3, errorRows: 2 });
    expect((await api(owner).post(`/students/imports/${bad.id}/commit`, {})).status).toBe(409);
    expect((await db('students').where({ student_number: 'A1' })).length).toBe(0);
    expect(expectOk(await api(owner).post(`/students/imports/${bad.id}/commit`, { skipErrors: true })).importedRows).toBe(1);
    expect((await api(registrar).get('/students?search=A1')).body.total).toBe(1);
    expect((await api(owner).post(`/students/imports/${bad.id}/rollback`, { reason: 'Wrong file' })).status).toBe(200);
    expect((await db('persons').count({ n: '*' }).first()).n).toBe(before);
    expect((await api(owner).post(`/students/imports/${bad.id}/rollback`, { reason: 'again' })).status).toBe(409);
  });

  it('refuses to roll back once the records are in use', async () => {
    const batch = await preview([row({ studentNumber: 'B1' })]);
    expectOk(await api(owner).post(`/students/imports/${batch.id}/commit`, {}));
    const e = await db('enrolments').where({ import_batch_id: batch.id }).first();
    expectOk(await api(registrar).post(`/students/enrolments/${e.id}/id-card`, { validUntil: on(100) }));
    expect((await api(owner).post(`/students/imports/${batch.id}/rollback`, { reason: 'x' })).status).toBe(409);
  });
});
