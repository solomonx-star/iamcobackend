import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { MFA_SECRET, PASSWORD, api, db, expectOk, makeUser, resetDb } from './helpers.js';
import { currentStep, totp } from '../../src/utils/crypto.js';

beforeAll(resetDb);
afterAll(() => db.destroy());

const signIn = (email) => api().post('/auth/login', { email, password: PASSWORD });
const bare = async (role) => {
  const u = await makeUser({ role });
  await db('user_mfa').where({ user_id: u.id }).del();
  const { body } = await signIn(u.email);
  return { ...u, token: body.token, view: body.user };
};

describe('two-step sign-in', () => {
  it('matches the RFC 6238 test vectors', () => {
    const secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
    expect(totp(secret, currentStep(59_000))).toBe('287082');
    expect(totp(secret, currentStep(1_234_567_890_000))).toBe('005924');
  });

  it('withholds privileged access until it is set up, then asks for a code each time', async () => {
    const u = await bare('registrar');
    expect(u.view).toMatchObject({ permissions: [], mfa: { enabled: false, setupRequired: true } });
    const denied = await api(u).get('/students');
    expect([denied.status, denied.body.code]).toEqual([403, 'mfa_setup_required']);
    // A service-level refusal also holds, whatever the route checks first.
    expect((await api(u).get('/auth/me')).body.permissions).toEqual([]);

    expect((await api(u).post('/auth/mfa/setup', { password: 'wrong' })).status).toBe(403);
    const { secret, otpauthUrl } = expectOk(await api(u).post('/auth/mfa/setup', { password: PASSWORD }));
    expect(otpauthUrl).toContain(secret);
    expect((await db('user_mfa').where({ user_id: u.id }).first()).secret_encrypted).not.toContain(secret);
    expect((await api(u).post('/auth/mfa/enable', { code: totp(secret, 1) })).status).toBe(400);
    const on = (await api(u).post('/auth/mfa/enable', { code: totp(secret) })).body;
    expect(on.recoveryCodes).toHaveLength(10);
    expect(on.user.permissions).toContain('students.read');
    expect((await api(u).get('/auth/me')).status).toBe(401); // the earlier session ended
    expect((await api({ token: on.token }).get('/students')).status).toBe(200);

    const step1 = (await signIn(u.email)).body;
    expect(step1).toEqual({ statusCode: 200, mfaRequired: true, mfaToken: expect.any(String) });
    expect((await api({ token: step1.mfaToken }).get('/auth/me')).status).toBe(401);
    // The code used to switch it on cannot be replayed.
    expect((await api().post('/auth/mfa/verify', { mfaToken: step1.mfaToken, code: totp(secret) })).status).toBe(401);
    expect((await api().post('/auth/mfa/verify', { mfaToken: step1.mfaToken, code: totp(secret, currentStep() + 1) })).body.token).toBeTruthy();

    const recoveryCode = on.recoveryCodes[0];
    expect((await api().post('/auth/mfa/verify', { mfaToken: step1.mfaToken, recoveryCode })).status).toBe(200);
    expect((await api().post('/auth/mfa/verify', { mfaToken: step1.mfaToken, recoveryCode })).status).toBe(401);
    expect((await api({ token: on.token }).post('/auth/mfa/disable', { password: PASSWORD, code: '123456' })).status).toBe(409);
  });

  it('locks after five wrong codes', async () => {
    const u = await makeUser({ role: 'registrar' });
    const { mfaToken } = (await signIn(u.email)).body;
    await db('user_mfa').where({ user_id: u.id }).update({ last_step: 0 });
    for (let i = 0; i < 5; i += 1) await api().post('/auth/mfa/verify', { mfaToken, code: '000000' });
    const code = totp(MFA_SECRET);
    expect((await api().post('/auth/mfa/verify', { mfaToken, code })).status).toBe(401);
  });

  it('leaves lecturers alone until the role is told to need it', async () => {
    const lecturer = await bare('lecturer');
    expect(lecturer.view.mfa.setupRequired).toBe(false);
    const owner = await makeUser({ role: 'super_admin', portalRole: 'super_admin' });
    expect((await api(owner).put('/users/roles/lecturer/require-mfa')).status).toBe(200);
    expect((await api(lecturer).get('/auth/me')).body.roles).toEqual([]);
  });

  it('needs a second person to reset it', async () => {
    const a = await makeUser({ role: 'super_admin', portalRole: 'super_admin' });
    const b = await makeUser({ role: 'super_admin', portalRole: 'super_admin' });
    const u = await makeUser({ role: 'registrar' });
    const r = expectOk(await api(a).post(`/users/${u.id}/mfa-reset`, { reason: 'Lost phone' }));
    expect((await api(a).post(`/approvals/${r.id}/decision`, { approve: true })).status).toBe(403);
    expectOk(await api(b).post(`/approvals/${r.id}/decision`, { approve: true }));
    expect((await api(u).get('/auth/me')).status).toBe(401);
    expect((await signIn(u.email)).body.user.mfa.setupRequired).toBe(true);
  });

  it('records refused requests', async () => {
    const u = await makeUser();
    await api(u).get('/audit-logs');
    await new Promise((r) => { setTimeout(r, 100); });
    expect(await db('audit_events').where({ actor_id: u.id, action: 'access.denied' }).first()).toMatchObject({ entity_id: 'GET /api/v1/audit-logs' });
  });
});
