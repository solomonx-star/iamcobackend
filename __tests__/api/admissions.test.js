import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { api, at, db, expectOk, makeIntake, makeUser, on, resetDb, reviewed, submitted, upload } from './helpers.js';

let officer; let manager; let finance; let cashier; let registrar; let principal;
const applicant = () => makeUser({ portalRole: 'applicant' });

beforeAll(async () => {
  await resetDb();
  [officer, manager, finance, cashier, registrar, principal] = await Promise.all(
    ['admissions_officer', 'admissions_manager', 'finance_manager', 'cashier', 'registrar', 'principal'].map((role) => makeUser({ role })));
});
afterAll(() => db.destroy());

describe('setting up an intake', () => {
  it('goes from programme to open intake only through an approved curriculum', async () => {
    const campus = (await db('campuses').where({ code: 'GOD' }))[0];
    const programme = expectOk(await api(registrar).post('/programmes', { code: 'DCS', name: 'Diploma in Computing', awardLevel: 'diploma' }));
    const course = expectOk(await api(registrar).post('/courses', { code: 'CS101', title: 'Programming', credits: 3 }));
    const cur = expectOk(await api(registrar).post(`/programmes/${programme.id}/curricula`, { courses: [{ courseId: course.id }] }));
    const intake = expectOk(await api(registrar).post('/intakes', {
      code: 'DCS-27', name: 'January', programmeId: programme.id, campusId: campus.id, curriculumVersionId: cur.id, deliveryModes: ['in_person'],
      applicationsOpenAt: at(-1), applicationsCloseAt: at(10), startsOn: on(20), applicationFee: 50,
    }));
    const open = () => api(registrar).patch(`/intakes/${intake.id}`, { status: 'open' });
    expect((await open()).body.message).toMatch(/programme must be active/);
    expect((await api(registrar).patch(`/programmes/${programme.id}`, { status: 'active' })).status).toBe(409);
    const opening = expectOk(await api(registrar).post(`/programmes/${programme.id}/activation-requests`, { reason: 'Ready to run' }));
    expect((await api(registrar).post(`/approvals/${opening.id}/decision`, { approve: true })).status).toBe(403);
    expectOk(await api(principal).post(`/approvals/${opening.id}/decision`, { approve: true }));
    expect((await open()).body.message).toMatch(/curriculum must be approved/);
    const req = expectOk(await api(registrar).post(`/curricula/${cur.id}/submit`, { reason: 'First version' }));
    expect((await api(registrar).patch(`/curricula/${cur.id}`, { courses: [] })).status).toBe(409);
    expectOk(await api(principal).post(`/approvals/${req.id}/decision`, { approve: true }));
    await expect(db('curriculum_courses').where({ curriculum_version_id: cur.id }).del()).rejects.toThrow(/draft/);
    expect((await open()).body.message).toMatch(/campus must be confirmed/);
    await db('campuses').where({ id: campus.id }).update({ status: 'active' });
    expect((await open()).body.message).toMatch(/form/);
    expectOk(await api(manager).post('/application-forms', {
      name: 'Default', fields: [{ key: 'motivation', label: 'Motivation', type: 'text', required: true }],
      documents: [{ key: 'id', label: 'Identity document', required: true }], requirements: [{ key: 'wassce', label: 'WASSCE passes' }],
    }));
    expectOk(await open());
    expect((await api(registrar).patch(`/intakes/${intake.id}`, { applicationFee: 10 })).status).toBe(409);
    expect((await api().get('/open-intakes')).body.data.map((i) => i.code)).toContain('DCS-27');
  });
});

describe('applying', () => {
  it('saves partial work, lists what is missing and accepts a complete form', async () => {
    const { intake } = await makeIntake();
    const me = await applicant();
    const a = expectOk(await api(me).post('/applications', { intakeId: intake.id, deliveryMode: 'in_person' }));
    expect(a.reference).toMatch(/^APP-\d{4}-\d{6}$/);
    expect((await api(me).post('/applications', { intakeId: intake.id, deliveryMode: 'in_person' })).status).toBe(409);
    expect((await api(me).patch(`/applications/${a.id}`, { answers: { nope: 'x' } })).status).toBe(400);
    const res = await api(me).post(`/applications/${a.id}/submit`);
    expect(res.body.errors.map((e) => e.field)).toEqual(['motivation', 'id']);
    expect((await upload(me, a.id, 'id', Buffer.from('<script>'))).status).toBe(400);
    expectOk(await upload(me, a.id, 'id'));
    expectOk(await api(me).patch(`/applications/${a.id}`, { answers: { motivation: 'To learn' } }));
    expect(expectOk(await api(me).post(`/applications/${a.id}/submit`)).status).toBe('submitted');
    expect((await api(me).patch(`/applications/${a.id}`, { answers: { motivation: 'Later' } })).status).toBe(409);
    expect((await api(me).patch('/students/me', { lastName: 'Changed' })).status).toBe(403);
  });

  it('hides one applicant from another, and staff notes from the applicant', async () => {
    const { intake } = await makeIntake();
    const me = await applicant();
    const a = await reviewed(me, intake, officer);
    const other = await applicant();
    for (const path of ['', `/documents/${a.documents[0].id}`]) expect((await api(other).get(`/applications/${a.id}${path}`)).status).toBe(404);
    expect((await api(other).post(`/applications/${a.id}/withdraw`, { reason: 'x' })).status).toBe(404);
    const mine = expectOk(await api(me).get(`/applications/${a.id}`));
    expect(mine).not.toHaveProperty('reviews');
    expect(mine).not.toHaveProperty('duplicateFlags');
    expect((await api(me).get(`/applications/${a.id}/documents/${a.documents[0].id}`)).status).toBe(200);
  });

  it('flags a likely duplicate person', async () => {
    const { intake } = await makeIntake();
    await db('persons').insert({ first_name: 'Fatu', last_name: 'Sesay' });
    const a = await submitted(await makeUser({ portalRole: 'applicant', firstName: 'fatu', lastName: 'SESAY' }), intake);
    expect(expectOk(await api(officer).get(`/applications/${a.id}`)).duplicateFlags[0].matchedOn).toEqual(['name']);
  });
});

describe('fees', () => {
  it('holds review until a second person verifies the payment', async () => {
    const { intake } = await makeIntake({ fee: 50 });
    const a = await submitted(await applicant(), intake);
    expect((await api(officer).post(`/applications/${a.id}/start-review`)).status).toBe(409);
    expect((await api(cashier).post(`/applications/${a.id}/payments`, { amount: 40, method: 'cash', reference: 'R1' })).status).toBe(400);
    const pay = expectOk(await api(finance).post(`/applications/${a.id}/payments`, { amount: 50, method: 'cash', reference: 'R1' }));
    expect((await api(finance).post(`/applications/${a.id}/payments/${pay.id}/verification`, { approve: true })).status).toBe(403);
    expect((await api(cashier).post(`/applications/${a.id}/payments/${pay.id}/verification`, { approve: true })).status).toBe(403);
    const finance2 = await makeUser({ role: 'finance_manager' });
    expect(expectOk(await api(finance2).post(`/applications/${a.id}/payments/${pay.id}/verification`, { approve: true })).feeStatus).toBe('paid');
    await expect(db('application_fee_payments').where({ id: pay.id }).del()).rejects.toThrow(/cannot be deleted/);
    await expect(db('application_fee_payments').where({ id: pay.id }).update({ amount: 1 })).rejects.toThrow(/cannot be edited/);
    expectOk(await api(officer).post(`/applications/${a.id}/start-review`));

    const b = await submitted(await applicant(), intake);
    expect((await api(cashier).post(`/applications/${b.id}/payments`, { amount: 50, method: 'cash', reference: 'r1' })).status).toBe(409);
  });

  it('waives a fee on approval', async () => {
    const { intake } = await makeIntake({ fee: 50 });
    const me = await applicant();
    const a = await submitted(me, intake);
    const req = expectOk(await api(me).post(`/applications/${a.id}/fee-waiver`, { reason: 'Hardship' }));
    expect((await api(officer).post(`/approvals/${req.id}/decision`, { approve: true })).status).toBe(403);
    expectOk(await api(finance).post(`/approvals/${req.id}/decision`, { approve: true }));
    expect(expectOk(await api(me).get(`/applications/${a.id}`)).feeStatus).toBe('waived');
  });
});

describe('deciding', () => {
  it('needs a review first and a different person to decide', async () => {
    const { intake } = await makeIntake();
    const a = await submitted(await applicant(), intake);
    expectOk(await api(manager).post(`/applications/${a.id}/start-review`));
    const offer = (u) => api(u).post(`/applications/${a.id}/decision`, { decision: 'offer' });
    expect((await offer(manager)).body.message).toMatch(/review must be recorded/);
    expectOk(await api(manager).post(`/applications/${a.id}/reviews`, { recommendation: 'offer', requirementsMet: { wassce: true } }));
    expect((await offer(manager)).status).toBe(403);
    expect((await offer(officer)).status).toBe(403);
    expect((await offer(principal)).body.message).toMatch(/documents have not been accepted/);
    expectOk(await api(officer).post(`/applications/${a.id}/documents/${a.documents[0].id}/check`, { status: 'accepted' }));
    expect(expectOk(await offer(principal)).status).toBe('offer_made');
    expect(expectOk(await api(officer).get(`/applications/${a.id}/offer/letter`)).letterNumber).toMatch(/^OFR-/);
  });

  it('asks for a better document and takes the application back', async () => {
    const { intake } = await makeIntake();
    const me = await applicant();
    const a = await submitted(me, intake);
    expectOk(await api(officer).post(`/applications/${a.id}/start-review`));
    expect((await api(officer).post(`/applications/${a.id}/documents/${a.documents[0].id}/check`, { status: 'rejected' })).status).toBe(400);
    expectOk(await api(officer).post(`/applications/${a.id}/documents/${a.documents[0].id}/check`, { status: 'rejected', note: 'Blurred' }));
    expectOk(await api(officer).post(`/applications/${a.id}/request-documents`, { message: 'Please upload a clear copy' }));
    expect((await api(me).post(`/applications/${a.id}/submit`)).status).toBe(400);
    expectOk(await upload(me, a.id, 'id'));
    expect(expectOk(await api(me).post(`/applications/${a.id}/submit`)).status).toBe('under_review');
  });

  it('never offers more places than the intake has, even at the same moment', async () => {
    const { intake } = await makeIntake({ capacity: 1 });
    const [a, b] = [await reviewed(await applicant(), intake, officer), await reviewed(await applicant(), intake, officer)];
    const results = await Promise.all([a, b].map((x) => api(manager).post(`/applications/${x.id}/decision`, { decision: 'offer' })));
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
  });

  it('expires a late offer and frees the place', async () => {
    const { intake } = await makeIntake({ capacity: 1 });
    const me = await applicant();
    const a = await reviewed(me, intake, officer);
    const b = await reviewed(await applicant(), intake, officer);
    expectOk(await api(manager).post(`/applications/${a.id}/decision`, { decision: 'offer' }));
    await db('offers').where({ application_id: a.id }).update({ accept_by: at(-1) });
    expect((await api(me).post(`/applications/${a.id}/offer/response`, { accept: true })).status).toBe(409);
    expect(expectOk(await api(me).get(`/applications/${a.id}`)).status).toBe('offer_expired');
    expectOk(await api(manager).post(`/applications/${b.id}/decision`, { decision: 'offer' }));
  });
});

describe('scope and reporting', () => {
  it('limits staff to their campus or department', async () => {
    const main = await makeIntake();
    const god = await makeIntake({ campus: 'GOD' });
    const a = await submitted(await applicant(), main.intake);
    const b = await submitted(await applicant(), god.intake);
    const atGod = await makeUser({ role: 'admissions_officer', scope: { campus_id: god.campus.id } });
    const list = (await api(atGod).get('/applications?limit=100')).body.data;
    expect(list.every((x) => x.campusId === god.campus.id)).toBe(true);
    expect(list.map((x) => x.id)).toContain(b.id);
    expect((await api(atGod).get(`/applications/${a.id}`)).status).toBe(404);
    expect((await api(atGod).post(`/applications/${a.id}/start-review`)).status).toBe(403);
    const hod = await makeUser({ role: 'hod', scope: { department_id: main.department.id } });
    expect((await api(hod).get('/applications')).body.data.map((x) => x.id)).toEqual([a.id]);
  });

  it('exports with permission, escapes formulas and records it', async () => {
    const { intake } = await makeIntake();
    await submitted(await makeUser({ portalRole: 'applicant', firstName: '=HYPERLINK("x")' }), intake);
    expect((await api(registrar).get('/applications/export')).status).toBe(403);
    const res = await api(officer).get(`/applications/export?intakeId=${intake.id}`);
    expect(res.text).toContain(`"'=HYPERLINK(""x"")"`);
    expect(await db('audit_events').where({ action: 'application.exported' }).first()).toBeTruthy();
    expect(expectOk(await api(officer).get(`/applications/stats?intakeId=${intake.id}`))).toMatchObject({ submitted: 1, offers: 0, acceptanceRate: null });
  });

  it('moves an application to another intake on approval', async () => {
    const from = await makeIntake();
    const to = await makeIntake();
    const a = await submitted(await applicant(), from.intake);
    const req = expectOk(await api(officer).post(`/applications/${a.id}/change-intake`, { intakeId: to.intake.id, reason: 'Asked to switch' }));
    expectOk(await api(registrar).post(`/approvals/${req.id}/decision`, { approve: true }));
    expect(expectOk(await api(officer).get(`/applications/${a.id}`)).intakeId).toBe(to.intake.id);
  });
});
