import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { PASSWORD, api, at, db, expectOk, login, makeUser, resetDb } from './helpers.js';

const codeFor = async (email) => (await db('notifications').where({ recipient: email }).orderBy('created_at', 'desc').first()).body.match(/\d{6}/)[0];

beforeAll(resetDb);
afterAll(() => db.destroy());

describe('accounts', () => {
  it('registers, verifies and signs in an applicant without exposing the password', async () => {
    const body = { firstName: 'Aminata', lastName: 'Kamara', email: 'Aminata@Example.test', password: PASSWORD };
    expect((await api().post('/auth/register', body)).status).toBe(201);
    expect((await api().post('/auth/register', body)).status).toBe(409);
    const res = await api().post('/auth/login', { email: 'aminata@example.test', password: PASSWORD });
    expect(res.body.user).toMatchObject({ role: 'applicant', fullName: 'Aminata Kamara', emailVerified: false, permissions: [] });
    expect(JSON.stringify(res.body)).not.toMatch(/\$2[aby]\$/);
    const me = { token: res.body.token };
    expect((await api(me).post('/auth/verify-email', { code: '000000' })).status).toBe(400);
    expect((await api(me).post('/auth/verify-email', { code: await codeFor('aminata@example.test') })).status).toBe(200);
    expect((await api(me).get('/auth/me')).body.emailVerified).toBe(true);
  });

  it('stops accepting a code after five wrong tries', async () => {
    const u = await makeUser({ portalRole: 'applicant' });
    await api().post('/auth/forgot-password', { email: u.email });
    const code = await codeFor(u.email);
    const wrong = code === '111111' ? '222222' : '111111';
    for (let i = 0; i < 5; i += 1) await api().post('/auth/reset-password', { email: u.email, code: wrong, password: 'another password' });
    expect((await api().post('/auth/reset-password', { email: u.email, code, password: 'another password' })).status).toBe(400);
  });

  it('locks an account after five wrong passwords, and a reset unlocks it and ends old sessions', async () => {
    const u = await makeUser({ portalRole: 'applicant' });
    for (let i = 0; i < 5; i += 1) expect((await api().post('/auth/login', { email: u.email, password: 'nope' })).status).toBe(401);
    expect((await api().post('/auth/login', { email: u.email, password: PASSWORD })).status).toBe(401);
    await api().post('/auth/forgot-password', { email: u.email });
    expect((await api().post('/auth/reset-password', { email: u.email, code: await codeFor(u.email), password: 'a brand new one' })).status).toBe(200);
    expect((await api(u).get('/auth/me')).status).toBe(401);
    await login(u.email, 'a brand new one');
  });

  it('suspends at once', async () => {
    const owner = await makeUser({ role: 'super_admin', portalRole: 'super_admin' });
    const u = await makeUser();
    expectOk(await api(owner).patch(`/users/${u.id}/suspend`));
    expect((await api(u).get('/auth/me')).status).toBe(401);
    const res = await api().post('/auth/login', { email: u.email, password: PASSWORD });
    expect([res.status, res.body.message]).toEqual([403, 'Account has been suspended']);
  });

  it('keeps the front end super admin login and access request routes working', async () => {
    const owner = await makeUser({ role: 'super_admin', portalRole: 'super_admin' });
    expect((await api().post('/super-admin/super-admin/login', { email: owner.email, password: PASSWORD })).body.mfaRequired).toBe(true);
    const staff = await makeUser();
    expect((await api().post('/super-admin/super-admin/login', { email: staff.email, password: PASSWORD })).status).toBe(401);
    expect((await api().post('/admin/admin-request', { fullName: 'New Admin', email: 'new@example.test', password: PASSWORD })).status).toBe(201);
    expect((await api().post('/auth/login', { email: 'new@example.test', password: PASSWORD })).status).toBe(403);
    const { data } = (await api(owner).get('/super-admin/pending-admins')).body;
    await api(owner).patch(`/super-admin/approve-admin/${data[0]._id}`);
    const fresh = await login('new@example.test');
    expect((await api(fresh).get('/applications')).status).toBe(403);
  });
});

describe('roles and approvals', () => {
  it('needs a second person, and never the person receiving the role', async () => {
    const a = await makeUser({ role: 'super_admin', portalRole: 'super_admin' });
    const b = await makeUser({ role: 'super_admin', portalRole: 'super_admin' });
    const staff = await makeUser();
    const req = expectOk(await api(a).post(`/users/${staff.id}/roles`, { role: 'registrar', reason: 'New registrar' }));
    expect((await api(a).post(`/approvals/${req.id}/decision`, { approve: true })).status).toBe(403);
    expect((await api(staff).get('/students')).status).toBe(403);
    expectOk(await api(b).post(`/approvals/${req.id}/decision`, { approve: true }));
    expect((await api(staff).get('/students')).status).toBe(200);
    expect((await api(b).post(`/approvals/${req.id}/decision`, { approve: true })).status).toBe(409);

    const self = expectOk(await api(a).post(`/users/${b.id}/roles`, { role: 'principal', reason: 'x' }));
    expect((await api(b).post(`/approvals/${self.id}/decision`, { approve: true })).status).toBe(403);

    const grant = (await api(a).get(`/users/${staff.id}`)).body.data.grants[0];
    expect((await api(a).delete(`/users/${staff.id}/roles/${grant.id}`)).status).toBe(200);
    expect((await api(staff).get('/students')).status).toBe(401);
  });

  it('ignores expired grants', async () => {
    const auditor = await makeUser({ role: 'auditor', scope: { expires_at: at(-1) } });
    expect((await api(auditor).get('/audit-logs')).status).toBe(403);
  });

  it('keeps the audit trail append-only, even in the database', async () => {
    const auditor = await makeUser({ role: 'auditor', scope: { expires_at: at(1) } });
    const res = await api(auditor).get('/audit-logs?limit=5');
    expect(res.body.data[0]).toHaveProperty('userFullName');
    await expect(db('audit_events').del()).rejects.toThrow(/append-only/);
    await expect(db('audit_events').update({ action: 'x' })).rejects.toThrow(/append-only/);
  });

  it('refuses College-wide settings to staff limited to one campus', async () => {
    const campus = await db('campuses').first();
    const u = await makeUser({ role: 'super_admin', scope: { campus_id: campus.id } });
    expect((await api(u).post('/campuses', { code: 'X', name: 'X' })).status).toBe(403);
    expect((await api(u).put('/settings/offer.accept_days', { value: 3 })).status).toBe(403);
  });
});
