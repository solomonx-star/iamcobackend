import { afterAll, beforeAll, describe, expect, test } from '@jest/globals';
import { sendQualityReminders } from '../../src/quality/common.js';
import { api, db, expectOk, makeIntake, makeUser, on, PDF, resetDb } from './helpers.js';

const Q = '/quality';
let quality; let principal; let registrar; let hod; let otherHod; let lecturer; let student; let intake;
const decide = async (user, kind, approve = true) => {
  const r = await db('approval_requests').where({ kind, status: 'pending' }).orderBy('requested_at', 'desc').first('id');
  return api(user).post(`/approvals/${r.id}/decision`, { approve, note: 'Checked' });
};
const fileOf = (q) => q.buffer(true).parse((res, cb) => { const list = []; res.on('data', (x) => list.push(x)); res.on('end', () => cb(null, Buffer.concat(list))); });

beforeAll(async () => {
  await resetDb();
  intake = await makeIntake();
  [quality, principal, registrar] = [await makeUser({ role: 'quality_officer' }), await makeUser({ role: 'principal' }), await makeUser({ role: 'registrar' })];
  hod = await makeUser({ role: 'hod', scope: { programme_id: intake.programme.id } });
  otherHod = await makeUser({ role: 'hod', scope: { programme_id: (await makeIntake()).programme.id } });
  lecturer = await makeUser({ portalRole: 'lecturer' });
  student = await makeUser({ portalRole: 'student', lastName: 'Kamara' });
  const [s] = await db('students').insert({ person_id: student.personId, student_number: 'S-1' }).returning('id');
  await db('enrolments').insert({ student_id: s.id, programme_id: intake.programme.id, intake_id: intake.intake.id, campus_id: intake.campus.id, curriculum_version_id: intake.curriculum.id, delivery_mode: 'online', started_on: on(-5) });
});
afterAll(() => db.destroy());

describe('policies', () => {
  test('a second person approves each version, and people accept the version they read', async () => {
    expect((await api(hod).post(`${Q}/policies`, { code: 'X', title: 'X', category: 'X', ownerId: hod.id })).status).toBe(403);
    expect((await api(quality).post(`${Q}/policies`, { code: 'SG', title: 'Safeguarding', category: 'Welfare', ownerId: student.id })).status).toBe(400);
    const { id } = expectOk(await api(quality).post(`${Q}/policies`, { code: 'SG', title: 'Safeguarding', category: 'Welfare', ownerId: quality.id, needsAcknowledgement: true, reviewMonths: 12 }));
    const draft = (body) => api(quality).put(`${Q}/policies/${id}/draft`, { changeSummary: 'First', effectiveFrom: on(-3), ...body });
    expect((await draft()).status).toBe(400);
    expectOk(await draft({ body: 'Version one' }));
    expect(expectOk(await draft({ body: 'Version one, fixed' })).version).toBe(1);
    expectOk(await api(quality).post(`${Q}/policies/${id}/submit`, { reason: 'New' }));
    expect((await draft({ body: 'Changed' })).status).toBe(409);
    expect(expectOk(await api(lecturer).get(`${Q}/library`))).toEqual([]);
    expect((await decide(quality, 'policy.version')).status).toBe(403);
    expectOk(await decide(principal, 'policy.version'));

    const mine = expectOk(await api(lecturer).get(`${Q}/library`));
    expect(mine).toMatchObject([{ title: 'Safeguarding', version: 1, effectiveFrom: on(0), acknowledgedAt: null }]); // not in force before its approval
    expect(expectOk(await api(student).get(`${Q}/library`))).toEqual([]);
    expect((await api(student).get(`${Q}/library/${id}`)).status).toBe(404);
    expect((await api(lecturer).post(`${Q}/library/${id}/acknowledge`, { versionId: quality.id })).status).toBe(409);
    expectOk(await api(lecturer).post(`${Q}/library/${id}/acknowledge`, { versionId: mine[0].versionId }));
    const given = expectOk(await api(quality).get(`${Q}/policies/${id}/acknowledgements?waiting=true`));
    expect(given.given).toBe(1);
    expect(given.people.some((p) => p._id === lecturer.id)).toBe(false);
    const d = expectOk(await api(quality).get('/reporting/kpis/quality.acknowledgement'));
    expect([d.numerator, d.denominator]).toEqual([given.given, given.needed]);
    await expect(db('policy_versions').update({ body: 'Rewritten' })).rejects.toThrow(/cannot be changed/);
  });
  test('a restricted policy is only for the roles named', async () => {
    const body = { code: 'FIN', title: 'Cash handling', category: 'Finance', ownerId: quality.id, access: 'restricted' };
    expect((await api(quality).post(`${Q}/policies`, body)).status).toBe(400);
    const { id } = expectOk(await api(quality).post(`${Q}/policies`, { ...body, roleCodes: ['registrar'] }));
    expectOk(await api(quality).put(`${Q}/policies/${id}/draft`).field('changeSummary', 'First').field('effectiveFrom', on(0)).attach('file', PDF, 'p.pdf'));
    expectOk(await api(quality).post(`${Q}/policies/${id}/submit`, { reason: 'New' }));
    expectOk(await decide(principal, 'policy.version'));
    const { versionId } = expectOk(await api(registrar).get(`${Q}/library/${id}`));
    expect((await api(registrar).get(`${Q}/policy-versions/${versionId}/file`)).status).toBe(200);
    expect((await api(lecturer).get(`${Q}/policy-versions/${versionId}/file`)).status).toBe(404);
  });
});

describe('reviews and actions', () => {
  test('a finding gets an owner, evidence and an independent closure', async () => {
    const review = expectOk(await api(quality).post(`${Q}/reviews`, { kind: 'programme_review', title: 'Annual review', scope: 'Year 1', programmeId: intake.programme.id, leadId: quality.id, startsOn: on(-5), endsOn: on(0) }));
    const plan = { reviewId: review.id, finding: 'No lab manual', action: 'Write it', risk: 'high', ownerId: principal.id, dueOn: on(-1) };
    const a = expectOk(await api(quality).post(`${Q}/actions`, plan));
    expect(a).toMatchObject({ programmeId: intake.programme.id, status: 'open' });
    expect(expectOk(await api(hod).get(`${Q}/actions`))).toHaveLength(1);
    expect(expectOk(await api(otherHod).get(`${Q}/actions`))).toHaveLength(0);
    expect((await api(otherHod).get(`${Q}/actions/${a.id}`)).status).toBe(404);
    expect((await api(hod).post(`${Q}/actions/${a.id}/updates`, { note: 'Mine now' })).status).toBe(403);

    expect(await sendQualityReminders()).toBe(1);
    expect(await sendQualityReminders()).toBe(0);
    expect(await db('notifications').where({ template: 'quality_action_overdue' })).not.toHaveLength(0);

    expect((await api(principal).post(`${Q}/actions/${a.id}/close`, { reason: 'Done' })).status).toBe(409);
    expectOk(await api(principal).post(`${Q}/actions/${a.id}/updates`).field('note', 'Written').attach('file', PDF, 'manual.pdf'));
    expectOk(await api(quality).post(`${Q}/actions/${a.id}/close`, { reason: 'Seen the manual' }));
    expect((await decide(principal, 'quality_action.close')).status).toBe(403); // the owner
    const second = await makeUser({ role: 'quality_officer' });
    expectOk(await decide(second, 'quality_action.close'));
    expect(expectOk(await api(principal).get(`${Q}/my/actions`))).toMatchObject([{ status: 'closed' }]);

    const finished = expectOk(await api(quality).post(`${Q}/reviews/${review.id}/complete`, { summary: 'Good' }));
    expect(finished.indicators.kpis.find((k) => k.code === 'academic.active_students').value).toBe(1);
    expect((await api(quality).patch(`${Q}/reviews/${review.id}`, { title: 'Other' })).status).toBe(409);
  });
  test('the outcome map shows what is never assessed', async () => {
    const path = `${Q}/outcomes/${intake.curriculum.id}`;
    const [x, y] = intake.courses;
    const outcomes = [{ code: 'LO1', description: 'Keep books', courses: [{ courseId: x.id, level: 'assessed', howAssessed: 'Exam' }] }, { code: 'LO2', description: 'Explain tax', courses: [{ courseId: x.id, level: 'introduced' }] }];
    expect((await api(hod).put(path, { outcomes })).status).toBe(403);
    expect((await api(quality).put(path, { outcomes: [{ ...outcomes[0], courses: [{ courseId: quality.id, level: 'assessed' }] }] })).status).toBe(400);
    expect(expectOk(await api(quality).put(path, { outcomes })).gaps).toEqual({ outcomesNotAssessed: ['LO2'], coursesWithoutOutcome: [y.code] });
    expect((await api(otherHod).get(path)).status).toBe(404);
  });
});

describe('reports to regulators', () => {
  const sections = [
    { key: 'intro', title: 'Introduction', type: 'text', prompt: 'Describe the College', required: true },
    { key: 'numbers', title: 'Students', type: 'kpis', codes: ['academic.active_students'], groupBy: 'programme' },
    { key: 'list_all', title: 'Enrolment', type: 'register', register: 'enrolment_register' },
    { key: 'proof', title: 'Approvals', type: 'evidence', categories: ['accreditation'], required: true },
  ];
  const template = { code: 'TEC', name: 'Annual return', agency: 'The agency', requirementSource: 'Letter of 1 March' };
  test('approved figures are fixed, and named lists stay with those who may open them', async () => {
    expect((await api(quality).post(`${Q}/report-templates`, { ...template, sections: [{ ...sections[1], codes: ['nope'] }] })).status).toBe(400);
    const t = expectOk(await api(quality).post(`${Q}/report-templates`, { ...template, sections }));
    const start = () => api(quality).post(`${Q}/reports`, { templateId: t.id, title: 'Return 2026', periodFrom: on(-30), periodTo: on(0) });
    expect((await start()).status).toBe(409);
    expectOk(await api(quality).post(`${Q}/report-templates/${t.id}/submit`, { reason: 'Use it' }));
    expectOk(await decide(principal, 'report_template.use'));
    const { id } = expectOk(await start());
    expect(expectOk(await api(quality).get(`${Q}/reports/${id}`)).missing).toHaveLength(2);
    expect((await api(quality).post(`${Q}/reports/${id}/submit`, { reason: 'Ready' })).status).toBe(409);

    const old = expectOk(await api(quality).post(`${Q}/evidence`).field('category', 'accreditation').field('title', 'Old letter').field('expiresOn', on(-1)).attach('file', PDF, 'a.pdf'));
    expectOk(await api(quality).patch(`${Q}/reports/${id}`, { answers: { intro: 'We teach.' }, evidenceIds: [old.id] }));
    expect((await api(quality).post(`${Q}/reports/${id}/submit`, { reason: 'Ready' })).status).toBe(409); // out of date
    const fresh = expectOk(await api(quality).post(`${Q}/evidence`).field('category', 'accreditation').field('title', 'New letter').field('replacesId', old.id).field('isConfidential', 'true').attach('file', PDF, 'b.pdf'));
    expect(expectOk(await api(hod).get(`${Q}/evidence`))).toEqual([]);
    expectOk(await api(quality).patch(`${Q}/reports/${id}`, { evidenceIds: [fresh.id] }));
    expectOk(await api(quality).post(`${Q}/reports/${id}/submit`, { reason: 'Ready' }));
    expect((await api(quality).post(`${Q}/reports/${id}/sent`, { sentOn: on(0), sentHow: 'Email' })).status).toBe(409);
    expectOk(await decide(principal, 'regulatory_report.send'));

    await db('enrolments').update({ status: 'withdrawn', ended_on: on(0) });
    const list = async (user) => expectOk(await api(user).get(`${Q}/reports/${id}`)).content.sections;
    const full = await list(principal);
    expect(full[1].kpis[0].groups).toMatchObject([{ value: 1 }]);
    expect(full[2].rows).toMatchObject([{ name: 'Test Kamara', status: 'active' }]);
    const masked = await list(quality);
    expect(masked[2]).toMatchObject({ hidden: true, rowCount: 1, rows: [] });
    expect(JSON.stringify(masked)).not.toContain('Kamara');
    expect((await api(quality).get(`${Q}/reports/${id}/registers/list_all.xlsx`)).status).toBe(403);
    expect((await fileOf(api(principal).get(`${Q}/reports/${id}/registers/list_all.xlsx`))).body.subarray(0, 2).toString()).toBe('PK');
    expect((await fileOf(api(quality).get(`${Q}/reports/${id}/pdf`))).body.subarray(0, 5).toString()).toBe('%PDF-');
    expect((await api(hod).get(`${Q}/reports/${id}`)).status).toBe(403);
    await expect(db('regulatory_reports').where({ id }).update({ content: '{}' })).rejects.toThrow(/cannot be changed/);
    expectOk(await api(quality).post(`${Q}/reports/${id}/sent`, { sentOn: on(0), sentHow: 'Email' }));
    expectOk(await api(quality).post(`${Q}/reports/${id}/sent`, { agencyReference: 'REF 9' }));
  });
});

describe('retention', () => {
  test('an approved rule sets the clean-up period, and records are not destroyed early', async () => {
    const rule = { recordType: 'Enquiries', keepMonths: 24, countedFrom: 'last contact', basis: 'Management decision', disposalMethod: 'Erase', settingKey: 'retention.leads_months', reason: 'New rule' };
    expect((await api(hod).post(`${Q}/retention-rules`, rule)).status).toBe(403);
    const r = expectOk(await api(quality).post(`${Q}/retention-rules`, rule));
    const setting = async () => (await db('settings').where({ key: 'retention.leads_months' }).first('value')).value;
    expect(await setting()).not.toBe(24);
    expectOk(await decide(principal, 'retention.rule'));
    expect(await setting()).toBe(24);
    const disposal = { ruleId: r.id, description: 'Paper forms', recordsTo: on(-30), quantity: 40, reason: 'Full shelves' };
    expect((await api(quality).post(`${Q}/disposals`, disposal)).status).toBe(409);
    const d = expectOk(await api(quality).post(`${Q}/disposals`, { ...disposal, recordsTo: on(-900) }));
    expect((await api(quality).post(`${Q}/disposals/${d.id}/done`, { doneOn: on(0), method: 'Shredded' })).status).toBe(409);
    expectOk(await decide(principal, 'retention.disposal'));
    expectOk(await api(quality).post(`${Q}/disposals/${d.id}/done`, { doneOn: on(0), method: 'Shredded', witnessedBy: 'A. Bah' }));
  });
});
