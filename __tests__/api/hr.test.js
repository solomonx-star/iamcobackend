import { afterAll, beforeAll, describe, expect, test } from '@jest/globals';
import { endDueAccess } from '../../src/hr/lifecycle.js';
import { sendExpiryAlerts } from '../../src/services/reminder.service.js';
import { PDF, api, db, expectOk, login, makeUser, on, resetDb } from './helpers.js';

let hr; let principal; let owner; let hod; let finance; let auditor; let registrar; let lecturer; let clerk; let main; let other; let dept;
const ids = {};
const decide = async (user, kind, approve = true) => {
  const r = await db('approval_requests').where({ kind, status: 'pending' }).first();
  return api(user).post(`/approvals/${r.id}/decision`, { approve, note: 'Checked' });
};
// The next Monday at least `days` ahead, so that weekends never change the count.
const monday = (days = 7, extra = 0) => { const d = new Date(Date.now() + days * 86_400_000); d.setUTCDate(d.getUTCDate() + ((8 - (d.getUTCDay() || 7)) % 7) + extra); return d.toISOString().slice(0, 10); };
const contract = (extra = {}) => ({ kind: 'contract', position: 'Lecturer', employmentType: 'full_time', startsOn: on(-100), endsOn: on(25), payBasis: 'monthly', payAmount: 5000, reason: 'New hire', ...extra });

beforeAll(async () => {
  await resetDb();
  [main, other] = await db('campuses').whereIn('code', ['MAIN', 'GOD']).orderBy('code', 'desc');
  [dept] = await db('departments').insert({ code: 'BUS', name: 'Business' }).returning('*');
  [hr, principal, owner, finance, auditor, registrar] = await Promise.all(['hr_officer', 'principal', 'super_admin', 'finance_manager', 'auditor', 'registrar'].map((role) => makeUser({ role })));
  hod = await makeUser({ role: 'hod', scope: { department_id: dept.id } });
  lecturer = await makeUser({ role: 'lecturer', portalRole: 'lecturer' });
  clerk = await makeUser({ role: 'registrar' });
  expectOk(await api(hr).patch(`/hr/staff/${lecturer.id}`, { position: 'Lecturer', departmentId: dept.id, campusId: main.id, person: { nationalId: 'SL-123', dateOfBirth: '1990-01-01' } }));
  for (const t of expectOk(await api(hr).get('/hr/leave-types'))) ids[t.name] = t.id;
});
afterAll(() => db.destroy());

describe('staff files', () => {
  test('are closed to registry, finance, auditors and heads of department, and values stay out of the audit trail', async () => {
    for (const u of [registrar, finance, auditor, hod, lecturer, owner]) {
      expect((await api(u).get('/hr/staff')).status).toBe(403);
      expect((await api(u).get(`/hr/staff/${lecturer.id}`)).status).toBe(403);
    }
    expect(expectOk(await api(hr).get(`/hr/staff/${lecturer.id}`)).person.nationalId).toBe('SL-123');
    const trail = await db('audit_events').where({ action: 'staff_file.updated', entity_id: lecturer.id });
    expect(trail).toHaveLength(1);
    expect(JSON.stringify(trail)).not.toMatch(/SL-123/);
    expect(JSON.stringify(trail)).toMatch(/national_id/);
  });
  test('nobody in HR changes their own file, and a limited grant stops at its campus', async () => {
    expect((await api(hr).patch(`/hr/staff/${hr.id}`, { position: 'Director' })).status).toBe(403);
    const godrich = await makeUser({ role: 'hr_officer', scope: { campus_id: other.id } });
    expect((await api(godrich).get(`/hr/staff/${lecturer.id}`)).status).toBe(404);
    expect(expectOk(await api(godrich).get('/hr/staff'))).toHaveLength(0);
    expect((await api(godrich).post('/hr/staff', { firstName: 'A', lastName: 'B', email: 'x@example.test', portalRole: 'lecturer', campusId: main.id })).status).toBe(403);
  });
  test('new staff get an account without rights', async () => {
    const s = expectOk(await api(hr).post('/hr/staff', { firstName: 'Aminata', lastName: 'Kamara', email: 'aminata@example.test', portalRole: 'admin', campusId: main.id, position: 'Clerk' }));
    expect(s.fullName).toBe('Aminata Kamara');
    expect(await db('user_roles').where({ user_id: s.id })).toHaveLength(0);
  });
  test('documents open only for their owner and HR, and each opening is recorded', async () => {
    const d = expectOk(await api(lecturer).post('/hr/me/documents').field('kind', 'credential').field('title', 'MBA').field('expiresOn', on(5)).attach('file', PDF, 'mba.pdf'));
    expect(d.fileId).toBeUndefined();
    expect((await api(principal).get(`/hr/documents/${d.id}/file`)).status).toBe(404);
    expect((await api(lecturer).get(`/hr/documents/${d.id}/file`)).status).toBe(200);
    expect((await api(hr).get(`/hr/documents/${d.id}/file`)).status).toBe(200);
    expect(await db('audit_events').where({ action: 'staff_document.opened' })).toHaveLength(2);
    expect((await api(lecturer).post('/hr/me/documents').field('kind', 'disciplinary').field('title', 'x').attach('file', PDF, 'x.pdf')).status).toBe(403);
    const q = expectOk(await api(lecturer).post('/hr/me/background', { kind: 'qualification', title: 'MBA', organisation: 'Fourah Bay College', documentId: d.id }));
    expect((await api(lecturer).post(`/hr/background/${q.id}/verify`)).status).toBe(403);
    expectOk(await api(hr).post(`/hr/background/${q.id}/verify`));
    expect((await api(lecturer).delete(`/hr/background/${q.id}`)).status).toBe(409);
  });
  test('a biography is public only once someone else approves it', async () => {
    expectOk(await api(lecturer).post('/hr/me/biography', { biography: 'Teaches marketing.' }));
    expect((await api().get('/public/staff')).body.data).toHaveLength(0);
    expectOk(await decide(hod, 'staff.biography'));
    const [b] = (await api().get('/public/staff')).body.data;
    expect(Object.keys(b).sort()).toEqual(['biography', 'departmentName', 'fullName', 'photo', 'position']);
  });
});

describe('contracts', () => {
  test('need a second person, cannot overlap, and keep pay out of approvals and audit', async () => {
    const c = expectOk(await api(hr).post(`/hr/staff/${lecturer.id}/contracts`, contract()));
    expect((await api(hr).post(`/hr/staff/${lecturer.id}/contracts`, contract())).status).toBe(409);
    expect((await decide(hr, 'staff.contract')).status).toBe(403);
    expect(expectOk(await api(principal).get(`/hr/contracts/${c.id}`)).payAmount).toBe(5000);
    expectOk(await decide(principal, 'staff.contract'));
    expect(JSON.stringify(await db('audit_events').where({ entity_id: c.id }))).not.toMatch(/5000/);
    expect((await api(hod).get(`/hr/contracts/${c.id}`)).status).toBe(404);
    expectOk(await api(lecturer).post(`/hr/contracts/${c.id}/accept`));
    await expect(db('staff_contracts').where({ id: c.id }).update({ pay_amount: 9000 })).rejects.toThrow(/cannot be edited/);
    const month = on(0).slice(0, 7);
    const row = expectOk(await api(finance).get(`/hr/reports/payroll-inputs?month=${month}`)).staff.find((s) => s.userId === lecturer.id);
    expect(row).toMatchObject({ payBasis: 'monthly', payAmount: 5000, contractAccepted: true, salaryStatus: 'not_prepared' });
    expect((await api(finance).get(`/hr/reports/payroll-inputs.csv?month=${month}`)).text).toMatch(/CON-/);
    expect((await api(principal).get(`/hr/reports/payroll-inputs?month=${month}`)).status).toBe(403);
  });
  test('expiry alerts go out once for each mark', async () => {
    expect(await sendExpiryAlerts()).toBe(2); // the document and the contract
    expect(await sendExpiryAlerts()).toBe(0);
    expect((await db('notifications').where({ user_id: lecturer.id, template: 'expiry_alert' })).length).toBe(2);
    expect(expectOk(await api(hr).get('/hr/reports/expiring?days=60')).map((r) => r.kind)).toEqual(['staff_document', 'staff_contract']);
  });
});

describe('leave', () => {
  test('counts working days, keeps to the balance, and blocks the timetable', async () => {
    const annual = ids['Annual leave'];
    const from = monday();
    const to = monday(7, 8); // the Tuesday of the week after
    await db('closure_days').insert({ name: 'Holiday', starts_on: monday(7, 2), ends_on: monday(7, 2) });
    expectOk(await api(hr).put(`/hr/staff/${lecturer.id}/leave-entitlements`, { leaveTypeId: annual, year: Number(from.slice(0, 4)), days: 7 }));
    const l = expectOk(await api(lecturer).post('/hr/me/leave', { leaveTypeId: annual, startsOn: from, endsOn: to, reason: 'Private matter' }));
    expect(l.days).toBe(6);
    expect((await api(lecturer).post('/hr/me/leave', { leaveTypeId: annual, startsOn: from, endsOn: from })).status).toBe(409);
    expect((await api(lecturer).post('/hr/me/leave', { leaveTypeId: annual, startsOn: monday(28), endsOn: monday(28, 1) })).status).toBe(409); // one day left
    expect(JSON.stringify([await db('approval_requests'), await db('audit_events')])).not.toMatch(/Private matter/);
    expect(expectOk(await api(hod).get(`/hr/leave/${l.id}`)).reason).toBe('Private matter');
    expectOk(await decide(hod, 'staff.leave'));
    const away = await db('lecturer_absences').where({ lecturer_id: lecturer.id });
    expect(away).toHaveLength(1);
    const [seen] = expectOk(await api(hod).get(`/hr/leave/calendar?from=${from}&to=${to}`));
    expect(seen.reason).toBeUndefined();
    expect(seen.leaveType).toBeUndefined();
    expectOk(await api(lecturer).post(`/hr/leave/${l.id}/cancel`));
    expect(await db('lecturer_absences').where({ lecturer_id: lecturer.id })).toHaveLength(0);
    expect(expectOk(await api(lecturer).get(`/hr/me/leave/balances?year=${from.slice(0, 4)}`)).find((b) => b.leaveTypeId === annual).left).toBe(7);
  });
  test('nobody approves their own leave, even when HR enters it for them', async () => {
    expectOk(await api(hr).post(`/hr/staff/${principal.id}/leave`, { leaveTypeId: ids['Sick leave'], startsOn: monday(), endsOn: monday() }));
    expect((await decide(principal, 'staff.leave')).status).toBe(403);
    expect((await api(registrar).get('/hr/leave')).status).toBe(403);
  });
  test('half days and a pending cancellation', async () => {
    const l = expectOk(await api(lecturer).post('/hr/me/leave', { leaveTypeId: ids['Study leave'], startsOn: monday(60), endsOn: monday(60), halfDay: 'morning' }));
    expect(l.days).toBe(0.5);
    const a = await db('approval_requests').where({ kind: 'staff.leave', entity_id: l.id }).first();
    expectOk(await api(lecturer).post(`/approvals/${a.id}/cancel`).then((r) => ({ ...r, body: { data: r.status } })));
    expect((await db('leave_requests').where({ id: l.id }).first()).status).toBe('cancelled');
  });
});

describe('moving, leaving and coming back', () => {
  test('a move ends every role not kept and signs the person out', async () => {
    const grant = await db('user_roles').where({ user_id: clerk.id }).first();
    expectOk(await api(hr).patch(`/hr/staff/${clerk.id}`, { position: 'Registry clerk' }));
    expect((await api(hr).patch(`/hr/staff/${clerk.id}`, { position: 'Cashier' })).status).toBe(409);
    expectOk(await api(hr).post(`/hr/staff/${clerk.id}/move`, { position: 'Cashier', keepRoleGrantIds: [], reason: 'New post' }));
    expect((await api(clerk).get('/hr/me')).status).toBe(401);
    expect((await db('user_roles').where({ id: grant.id }).first()).revoked_by).toBe(hr.id);
    clerk = await login(clerk.email);
    expect((await api(clerk).get('/hr/me')).status).toBe(200);
  });
  test('access ends by itself after the last day, and completion waits for what is outstanding', async () => {
    const [cls] = await db('class_groups').insert({ name: 'C1', lecturer_id: lecturer.id }).returning('*');
    await db('subjects').insert({ class_id: cls.id, name: 'Marketing', lecturer_id: lecturer.id });
    const c = expectOk(await api(hr).post(`/hr/staff/${lecturer.id}/offboarding`, { lastWorkingDay: on(1), reason: 'Resigned', tasks: [{ title: 'Return keys', assignedTo: clerk.id }] }));
    expect(c.outstanding).toEqual([{ area: 'Classes', item: 'Teaches Marketing' }]);
    expect(await endDueAccess()).toBe(0);
    expect((await api(lecturer).get('/hr/me')).status).toBe(200);
    await db('staff_checklists').where({ id: c.id }).update({ last_working_day: on(-1) });
    expect(await endDueAccess()).toBe(1);
    expect((await api(lecturer).get('/hr/me')).status).toBe(401);
    expect((await api().post('/auth/login', { email: lecturer.email, password: 'correct horse battery' })).status).toBe(403);
    expect((await api(hr).post(`/hr/checklists/${c.id}/complete`, {})).status).toBe(409);
    expectOk(await api(clerk).post(`/hr/tasks/${c.tasks[0].id}/close`, { outcome: 'done' }));
    const refused = await api(hr).post(`/hr/checklists/${c.id}/complete`, {});
    expect(refused.body.errors).toEqual([{ type: 'Classes', message: 'Teaches Marketing' }]);
    expectOk(await api(hr).post(`/hr/checklists/${c.id}/complete`, { overrideReason: 'Class ends this week' }));
    expect((await db('staff_contracts').where({ user_id: lecturer.id }).first()).status).toBe('ended');
    expect((await api().get('/public/staff')).body.data).toHaveLength(0);
    expect((await api(owner).patch(`/users/${lecturer.id}/activate`)).status).toBe(409);
    expectOk(await api(hr).post(`/hr/staff/${lecturer.id}/onboarding`, {}));
    expect((await api(owner).patch(`/users/${lecturer.id}/activate`)).status).toBe(200);
    expect(await db('user_roles').where({ user_id: lecturer.id }).whereNull('revoked_at')).toHaveLength(0);
  });
  test('the last System Owner keeps access', async () => {
    expect((await api(hr).post(`/hr/staff/${owner.id}/revoke-access`, { reason: 'Left' })).status).toBe(409);
    expect((await api(owner).post(`/hr/staff/${owner.id}/revoke-access`, { reason: 'Me' })).status).toBe(403);
    expectOk(await api(owner).post(`/hr/staff/${clerk.id}/revoke-access`, { reason: 'Lost phone' }));
    expect((await api(clerk).get('/hr/me')).status).toBe(401);
  });
});

describe('performance reviews', () => {
  test('the reviewer writes, the person sees nothing until it is shared, and it is then fixed', async () => {
    const reviewed = await makeUser({ role: 'lecturer', portalRole: 'lecturer' });
    expect((await api(hr).post(`/hr/staff/${reviewed.id}/reviews`, { reviewerId: reviewed.id, title: '2027', periodFrom: on(-90), periodTo: on(0) })).status).toBe(400);
    const r = expectOk(await api(hr).post(`/hr/staff/${reviewed.id}/reviews`, { reviewerId: hod.id, title: '2027', periodFrom: on(-90), periodTo: on(0) }));
    expectOk(await api(reviewed).put(`/hr/reviews/${r.id}/self-assessment`, { selfAssessment: 'Went well', submit: true }));
    expectOk(await api(hod).put(`/hr/reviews/${r.id}`, { ratings: [{ key: 'delivery', rating: 4 }], strengths: 'Clear' }));
    expect((await api(hod).put(`/hr/reviews/${r.id}`, { share: true })).status).toBe(409);
    expect(expectOk(await api(reviewed).get(`/hr/reviews/${r.id}`)).strengths).toBeUndefined();
    expect((await api(registrar).get(`/hr/reviews/${r.id}`)).status).toBe(404);
    expectOk(await api(hod).put(`/hr/reviews/${r.id}`, { ratings: r.criteria.map((c) => ({ key: c.key, rating: 4 })), share: true }));
    const seen = expectOk(await api(reviewed).get(`/hr/reviews/${r.id}`));
    expect(seen.ratings).toHaveLength(4);
    expect(seen.evidence).toMatchObject({ sessionsHeld: 0, studentFeedback: [] });
    expect((await api(hod).put(`/hr/reviews/${r.id}`, { strengths: 'Changed' })).status).toBe(409);
    expectOk(await api(reviewed).post(`/hr/reviews/${r.id}/acknowledge`, { response: 'Agreed' }));
    await expect(db('performance_reviews').where({ id: r.id }).update({ strengths: 'x' })).rejects.toThrow();
  });
});
