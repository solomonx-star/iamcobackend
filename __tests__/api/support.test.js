import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { PASSWORD, PDF, api, db, expectOk, makeIntake, makeUser, resetDb, submitted } from './helpers.js';
import { applyRetention } from '../../src/services/privacy.service.js';
import { remindOverdue } from '../../src/services/support.service.js';

let student; let finance; let principal; let welfare; let registrar;
const open = async (category, by = student) => expectOk(await api(by).post('/tickets', { category, subject: `About ${category}`, message: 'Please help' }));

beforeAll(async () => {
  await resetDb();
  student = await makeUser({ portalRole: 'applicant' });
  [finance, principal, welfare, registrar] = await Promise.all(['finance_manager', 'principal', 'welfare_officer', 'registrar'].map((role) => makeUser({ role })));
});
afterAll(() => db.destroy());

describe('helpdesk', () => {
  it('goes to the right team, hides internal notes and reopens on a reply', async () => {
    const t = await open('finance');
    expect(t.reference).toMatch(/^TCK-\d{4}-000001$/);
    expect((await api(registrar).get(`/tickets/${t.id}`)).status).toBe(404);
    expect((await api(finance).get('/tickets')).body.total).toBe(1);
    expect((await api(principal).get('/tickets')).body.total).toBe(1); // oversight
    await api(finance).post(`/tickets/${t.id}/messages`, { message: 'Check the ledger', internal: true });
    const res = await api(finance).post(`/tickets/${t.id}/messages`).field('message', 'See attached').attach('file', PDF, 'a.pdf');
    expectOk(res);
    const seen = expectOk(await api(student).get(`/tickets/${t.id}`));
    expect(seen.messages.map((m) => m.body)).toEqual(['Please help', 'See attached']);
    expect(seen.status).toBe('waiting');
    expect((await api(student).get(`/tickets/${t.id}/messages/${seen.messages[1].id}/file`)).status).toBe(200);
    expect((await api(student).post(`/tickets/${t.id}/resolve`, { resolution: 'x' })).status).toBe(403);
    expectOk(await api(finance).post(`/tickets/${t.id}/resolve`, { resolution: 'Corrected' }));
    expect(expectOk(await api(student).post(`/tickets/${t.id}/messages`, { message: 'Still wrong' })).status).toBe('in_progress');
  });

  it('keeps confidential cases closed to everyone not let in, and out of emails', async () => {
    const t = await open('welfare');
    for (const u of [finance, registrar]) expect((await api(u).get(`/tickets/${t.id}`)).status).toBe(404);
    expect((await api(welfare).put(`/tickets/${t.id}/assignee`, { userId: registrar.id })).status).toBe(409);
    expectOk(await api(welfare).put(`/tickets/${t.id}/access`, { userIds: [registrar.id] }));
    expect((await api(registrar).get(`/tickets/${t.id}`)).status).toBe(200);
    expect((await api(registrar).put(`/tickets/${t.id}/access`, { userIds: [finance.id] })).status).toBe(403);
    await api(welfare).post(`/tickets/${t.id}/messages`, { message: 'Private advice' });
    const mail = await db('notifications').where({ template: 'ticket_update' }).whereILike('subject', `${t.reference}%`);
    expect(JSON.stringify(mail)).not.toMatch(/Private advice|About welfare/);
    expect(await db('audit_events').where({ action: 'case.opened', entity_id: t.id, actor_id: registrar.id }).first()).toBeTruthy();
  });

  it('never lets someone handle their own request', async () => {
    const t = await open('finance', finance);
    expect((await api(finance).post(`/tickets/${t.id}/resolve`, { resolution: 'x' })).status).toBe(403);
    expect((await api(principal).put(`/tickets/${t.id}/assignee`, { userId: finance.id })).status).toBe(409);
  });

  it('takes anonymous complaints, escalates and reminds once', async () => {
    const { reference } = expectOk(await api().post('/public/complaints', { subject: 'Noise', message: 'Too loud' }));
    const t = await db('support_tickets').where({ reference }).first();
    expectOk(await api(principal).post(`/tickets/${t.id}/escalate`, { reason: 'Serious' }));
    await db('support_tickets').where({ id: t.id }).update({ due_at: new Date(0) });
    expect([await remindOverdue(), await remindOverdue()]).toEqual([1, 0]);
  });
});

describe('personal data', () => {
  it('gives people a copy of their own data, without secrets or internal notes', async () => {
    const res = await api(student).get('/privacy/my-data');
    expect(res.body.data.supportRequests.length).toBeGreaterThan(0);
    expect(res.text).not.toMatch(/Check the ledger|passwordHash|\$2/);
  });

  it('erases an applicant who never applied, after a second person agrees', async () => {
    const u = await makeUser({ portalRole: 'applicant', firstName: 'Secret' });
    await api().post('/public/enquiries', { firstName: 'Secret', lastName: 'Person', email: u.email, message: 'private words', privacyAccepted: true });
    const r = expectOk(await api(u).post('/privacy/requests', { kind: 'erasure' }));
    expect((await api(u).get('/privacy/requests')).status).toBe(403);
    const a = expectOk(await api(registrar).post(`/privacy/requests/${r.id}/erase`, { reason: 'Asked' }));
    expectOk(await api(principal).post(`/approvals/${a.id}/decision`, { approve: true }));
    expect((await api().post('/auth/login', { email: u.email, password: PASSWORD })).status).toBe(401);
    for (const table of ['persons', 'users', 'leads', 'lead_activities', 'notifications', 'consent_records', 'audit_events']) {
      const { rows } = await db.raw('SELECT count(*) AS n FROM ?? t WHERE t::text ILIKE ? OR t::text ILIKE ?', [table, `%${u.email}%`, '%private words%']);
      expect([table, rows[0].n]).toEqual([table, 0]);
    }
  });

  it('refuses to erase someone with a submitted application', async () => {
    const u = await makeUser({ portalRole: 'applicant' });
    await submitted(u, (await makeIntake()).intake);
    const r = expectOk(await api(u).post('/privacy/requests', { kind: 'erasure' }));
    expect((await api(registrar).post(`/privacy/requests/${r.id}/erase`, { reason: 'Asked' })).status).toBe(409);
    expectOk(await api(registrar).post(`/privacy/requests/${r.id}/close`, { status: 'refused', note: 'Records must be kept' }));
  });

  it('removes nothing until management sets a period', async () => {
    await db('leads').insert({ first_name: 'Old', last_name: 'Lead', email: 'old@example.test', source: 'phone', stage: 'not_proceeding', stage_changed_at: '2020-01-01' });
    expect(await applyRetention()).toEqual({ leads: 0, visits: 0 });
    await db('settings').where({ key: 'retention.leads_months' }).update({ value: '24' });
    expect(await applyRetention()).toEqual({ leads: 1, visits: 0 });
    expect(await db('leads').where({ email: 'old@example.test' }).first()).toBeUndefined();
  });
});
