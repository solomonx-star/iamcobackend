import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import request from 'supertest';
import app from '../../src/app.js';
import { api, at, db, expectOk, makeIntake, makeUser, registered, resetDb } from './helpers.js';
import { notify, recordMarketingConsent, registerProvider, sendQueued, unsubscribeUrl } from '../../src/services/notification.service.js';
import { releaseBroadcasts } from '../../src/services/messaging.service.js';

let officer; let approver; let outbox;
const settle = async () => { await releaseBroadcasts(); await sendQueued(100); };
const sentTo = (email) => outbox.filter((m) => m.recipient === email);

beforeAll(async () => {
  await resetDb();
  officer = await makeUser({ role: 'communications_officer' });
  approver = await makeUser({ role: 'principal' });
  outbox = [];
  registerProvider('email', { isReady: () => true, send: async (n) => { if (n.subject === 'explode') throw new Error('mailbox full'); outbox.push(n); return 'ref-1'; } });
});
afterAll(() => db.destroy());

describe('delivery', () => {
  it('sends, keeps the record, and shows it in the inbox', async () => {
    const u = await makeUser({ portalRole: 'applicant' });
    await notify(db, u.id, 'test', 'Hello', 'Your class has moved', { category: 'academic' });
    await notify(db, u.id, 'verify_email', 'Code', '123456');
    await settle();
    expect(sentTo(u.email)).toHaveLength(2);
    expect((await db('notifications').where({ recipient: u.email, category: 'security' }).first()).body).toBe('[sent]');
    const { body } = await api(u).get('/notifications/mine');
    expect(body.data).toHaveLength(1);
    expect(body).toMatchObject({ unread: 1, data: [{ body: 'Your class has moved' }] });
    await api(u).post(`/notifications/mine/${body.data[0].id}/read`);
    expect((await api(u).get('/notifications/mine')).body.unread).toBe(0);
    const log = (await api(officer).get(`/notifications?recipient=${u.email}`)).body.data;
    expect(log[0]).toMatchObject({ status: 'sent', providerReference: 'ref-1' });
    expect(log[0]).not.toHaveProperty('body');
    expect((await api(u).get('/notifications')).status).toBe(403);
  });

  it('waits before trying again, gives up after five tries, and can be retried', async () => {
    const u = await makeUser({ portalRole: 'applicant' });
    await notify(db, u.id, 'test', 'explode', 'x');
    for (let i = 0; i < 6; i += 1) { await sendQueued(5); await db('notifications').where({ recipient: u.email }).update({ next_attempt_at: new Date(0) }); }
    const row = await db('notifications').where({ recipient: u.email }).first();
    expect(row).toMatchObject({ status: 'failed', attempts: 5, last_error: 'mailbox full' });
    expectOk(await api(officer).post(`/notifications/${row.id}/retry`));
    await db('notifications').where({ id: row.id }).update({ status: 'sent' });
  });

  it('honours opt-outs for announcements only', async () => {
    const u = await makeUser({ portalRole: 'applicant' });
    expectOk(await api(u).put('/notifications/preferences', { category: 'announcement', email: false }));
    expect((await api(u).put('/notifications/preferences', { category: 'finance', email: false })).status).toBe(409);
    await notify(db, u.id, 'news', 'News', 'x', { category: 'announcement' });
    await notify(db, u.id, 'fee', 'Fee', 'x', { category: 'finance' });
    await settle();
    expect(sentTo(u.email).map((m) => m.subject)).toEqual(['Fee']);
    expect((await api(u).get('/notifications/mine')).body.total).toBe(2); // still in the inbox
  });
});

describe('group messages', () => {
  const draft = { title: 'Open day', category: 'announcement', subject: 'Open day', body: 'Hello {{firstName}}', audience: { type: 'staff' } };

  it('needs a second person, then reaches each person once', async () => {
    const b = expectOk(await api(officer).post('/broadcasts', draft));
    expectOk(await api(officer).post(`/broadcasts/${b.id}/submit`, { reason: 'Event' }));
    const { data } = (await api(approver).get('/approvals?status=pending')).body;
    expect(data[0].payload).toMatchObject({ subject: 'Open day', recipients: 2 });
    expect((await api(officer).put(`/broadcasts/${b.id}`, draft)).status).toBe(409);
    expect((await api(officer).post(`/approvals/${data[0].id}/decision`, { approve: true })).status).toBe(403);
    await releaseBroadcasts();
    expect(await db('notifications').where({ broadcast_id: b.id })).toHaveLength(0);
    expectOk(await api(approver).post(`/approvals/${data[0].id}/decision`, { approve: true }));
    await settle(); await settle();
    expect((await db('notifications').where({ broadcast_id: b.id })).map((n) => [n.status, n.body])).toEqual([['sent', 'Hello Test'], ['sent', 'Hello Test']]);
  });

  it('holds a scheduled message until its time', async () => {
    const b = expectOk(await api(officer).post('/broadcasts', { ...draft, scheduledAt: at(1) }));
    await db('broadcasts').where({ id: b.id }).update({ status: 'approved' });
    await settle();
    expect((await db('broadcasts').where({ id: b.id }).first()).status).toBe('approved');
    expectOk(await api(officer).post(`/broadcasts/${b.id}/cancel`));
  });

  it('refuses a channel with no provider, unknown placeholders and audiences outside a person’s campus', async () => {
    const b = expectOk(await api(officer).post('/broadcasts', { ...draft, channel: 'sms' }));
    const res = await api(officer).post(`/broadcasts/${b.id}/submit`, { reason: 'x' });
    expect([res.status, res.body.message]).toEqual([409, 'No sms provider is connected']);
    expect((await api(officer).post('/broadcasts', { ...draft, body: '{{password}}' })).status).toBe(400);
    const [main, god] = await Promise.all(['MAIN', 'GOD'].map((code) => db('campuses').where({ code }).first()));
    const hod = await makeUser({ role: 'hod', scope: { campus_id: main.id } });
    const to = (audience) => api(hod).post('/broadcasts/preview', { audience });
    expect((await to({ type: 'students', campusId: main.id })).status).toBe(200);
    expect((await to({ type: 'students', campusId: god.id })).status).toBe(403);
    expect((await to({ type: 'everyone' })).status).toBe(403);
  });

  it('targets active students of one cohort, and emergencies go at once', async () => {
    const { intake, campus } = await makeIntake();
    const [cohort] = await db('cohorts').insert({ intake_id: intake.id, code: 'CO1', name: 'One' }).returning('*');
    const applicant = await makeUser({ portalRole: 'applicant', firstName: 'Fatu' });
    const other = await makeUser({ portalRole: 'applicant' });
    const team = { intake, officer: await makeUser({ role: 'admissions_officer' }), manager: await makeUser({ role: 'admissions_manager' }), registrar: await makeUser({ role: 'registrar' }) };
    await registered({ ...team, applicant, cohortId: cohort.id });
    await registered({ ...team, applicant: other });
    expect(expectOk(await api(officer).post('/broadcasts/preview', { audience: { type: 'students', cohortId: cohort.id } })).recipients).toBe(1);
    expect(expectOk(await api(officer).post('/broadcasts/preview', { audience: { type: 'students', campusId: campus.id } })).recipients).toBe(2);
    const notice = { subject: 'Campus closed', body: 'Stay at home today', audience: { type: 'students', campusId: campus.id } };
    expect((await api(officer).post('/broadcasts/emergency', notice)).status).toBe(403);
    expect(expectOk(await api(approver).post('/broadcasts/emergency', notice)).recipients).toBe(2);
    await sendQueued(100);
    expect(sentTo(applicant.email).at(-1).subject).toBe('Campus closed');
  });
});

describe('templates and consent', () => {
  it('keeps the approved wording until a change is approved', async () => {
    const t = (await api(officer).get('/message-templates')).body.data.find((x) => x.code === 'enquiry_received');
    expect((await api(officer).patch(`/message-templates/${t.id}`, { body: 'Hi {{officerName}}', reason: 'x' })).status).toBe(400);
    const r = expectOk(await api(officer).patch(`/message-templates/${t.id}`, { body: 'Welcome to {{collegeName}}', reason: 'Warmer' }));
    expect((await db('message_templates').where({ id: t.id }).first()).body).toBe(t.body);
    expectOk(await api(approver).post(`/approvals/${r.id}/decision`, { approve: true }));
    expect(await db('message_templates').where({ id: t.id }).first()).toMatchObject({ body: 'Welcome to {{collegeName}}', status: 'approved' });
  });

  it('unsubscribes from the link in a message, but not when a mail scanner opens it', async () => {
    const address = 'lead@example.test';
    await recordMarketingConsent(db, address, true, 'test');
    const path = new URL(unsubscribeUrl(address), 'http://x').pathname;
    const granted = async () => (await db('consent_records').where({ address }).orderBy('id', 'desc').first()).granted;
    expect((await request(app).get(path)).text).toContain('<form method="post">');
    expect(await granted()).toBe(true);
    expect((await request(app).post(`${path}x`)).status).toBe(404);
    expect((await request(app).post(path)).status).toBe(200);
    expect(await granted()).toBe(false);
  });

  it('records personal consents with their history', async () => {
    const u = await makeUser({ portalRole: 'applicant' });
    expectOk(await api(u).put('/consents/mine', { purpose: 'sponsor_access', granted: true, details: { sponsor: 'Uncle' } }));
    const data = expectOk(await api(u).put('/consents/mine', { purpose: 'sponsor_access', granted: false }));
    expect(data.find((c) => c.purpose === 'sponsor_access').granted).toBe(false);
    expect(await db('consent_records').where({ person_id: u.personId })).toHaveLength(2);
  });
});
