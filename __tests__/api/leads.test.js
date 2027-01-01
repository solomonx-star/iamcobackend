import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { api, at, db, expectOk, makeIntake, makeUser, reviewed, resetDb } from './helpers.js';
import { normalPhone, remindFollowUps } from '../../src/services/lead.service.js';

let officer; let manager; let set;
const form = { firstName: 'Mariama', lastName: 'Sesay', email: 'Mariama@Example.test', phone: '079 111222', privacyAccepted: true };
const enquire = (body) => api().post('/public/enquiries', { ...form, ...body });
const leads = async (q = '') => (await api(manager).get(`/leads${q}`)).body.data;

beforeAll(async () => {
  await resetDb();
  officer = await makeUser({ role: 'admissions_officer' });
  manager = await makeUser({ role: 'admissions_manager' });
  set = await makeIntake();
});
afterAll(() => db.destroy());

describe('enquiries', () => {
  it('reads the usual ways of writing a local number', () => {
    for (const p of ['079 424282', '+232 79 424282', '0023279424282', '23279424282', '79424282']) expect(normalPhone(p)).toBe('+23279424282');
    expect(() => normalPhone('12')).toThrow();
  });

  it('keeps one record per person and does not reveal or overwrite it', async () => {
    await api(manager).post('/leads/campaigns', { code: 'open-day', name: 'Open day', channel: 'facebook' });
    const first = await enquire({ intakeId: set.intake.id, message: 'Hello', marketingConsent: true, utm: { source: 'facebook', campaign: 'open-day' } });
    const again = await enquire({ phone: '077 999999', message: 'Me again' });
    expect([first.status, first.body]).toEqual([again.status, again.body]);
    const [lead, ...others] = await leads();
    expect(others).toHaveLength(0);
    expect(lead).toMatchObject({ phone: '+23279111222', email: 'mariama@example.test', campaignName: 'Open day', programmeId: set.programme.id, stage: 'new' });
    const full = expectOk(await api(manager).get(`/leads/${lead.id}`));
    expect(full.activities).toHaveLength(2);
    expect(full).toMatchObject({ marketingConsent: true, whatsappLink: 'https://wa.me/23279111222' });
    expect(await db('notifications').where({ recipient: 'mariama@example.test', template: 'enquiry_received' })).toHaveLength(1);
  });

  it('flags a relative on the same phone, ignores robots and needs the privacy notice', async () => {
    await enquire({ firstName: 'Ibrahim', email: 'ibrahim@example.test' });
    await enquire({ firstName: 'Bot', email: 'bot@example.test', website: 'http://spam' });
    expect((await enquire({ privacyAccepted: false })).status).toBe(400);
    expect((await enquire({ email: '', phone: '' })).status).toBe(400);
    const rows = await leads();
    expect(rows.map((l) => l.firstName).sort()).toEqual(['Ibrahim', 'Mariama']);
    expect(rows.find((l) => l.firstName === 'Ibrahim').possibleDuplicateOf).toBeTruthy();
  });

  it('tracks contact, stages, follow-ups and templates', async () => {
    const l = (await leads('?search=Ibrahim'))[0];
    expectOk(await api(manager).put(`/leads/${l.id}/assignee`, { userId: officer.id }));
    expect((await api(manager).put(`/leads/${l.id}/assignee`, { userId: (await makeUser({ role: 'registrar' })).id })).status).toBe(400);
    const called = expectOk(await api(officer).post(`/leads/${l.id}/activities`, { type: 'call', direction: 'out', outcome: 'Answered', followUpAt: at(-1), followUpNote: 'Send fees' }));
    expect(called).toMatchObject({ stage: 'contacted', followUpNote: 'Send fees' });
    expect(called.firstContactedAt).toBeTruthy();
    expect([await remindFollowUps(), await remindFollowUps()]).toEqual([1, 0]);
    const { link } = expectOk(await api(officer).post(`/leads/${l.id}/messages`, { template: 'lead_first_contact', channel: 'whatsapp' }));
    expect(decodeURIComponent(link)).toContain('Hello Ibrahim');
    expect((await api(officer).put(`/leads/${l.id}/stage`, { stage: 'not_proceeding' })).status).toBe(400);
    expect((await api(officer).put(`/leads/${l.id}/stage`, { stage: 'registered' })).status).toBe(400);
  });

  it('follows the application from start to offer', async () => {
    const applicant = await makeUser({ portalRole: 'applicant', firstName: 'Mariama', lastName: 'Sesay' });
    await db('users').where({ id: applicant.id }).update({ email: 'mariama@example.test' });
    const a = await reviewed(applicant, set.intake, officer);
    const lead = (await leads('?search=Mariama'))[0];
    expect(lead).toMatchObject({ applicationId: a.id, stage: 'submitted' });
    expect((await api(officer).put(`/leads/${lead.id}/stage`, { stage: 'contacted' })).status).toBe(409);
    expectOk(await api(manager).post(`/applications/${a.id}/decision`, { decision: 'offer' }));
    expect((await leads('?search=Mariama'))[0].stage).toBe('offer_made');
    const s = expectOk(await api(manager).get('/leads/stats'));
    expect(s.sources[0]).toMatchObject({ name: 'website', total: 2, applied: 1, appliedPercent: 50 });
  });

  it('limits staff to their campus, apart from enquiries assigned to them', async () => {
    const god = await db('campuses').where({ code: 'GOD' }).first();
    const local = await makeUser({ role: 'admissions_officer', scope: { campus_id: god.id } });
    expect((await api(local).get('/leads')).body.total).toBe(0);
    const l = (await leads('?search=Ibrahim'))[0];
    expect((await api(local).get(`/leads/${l.id}`)).status).toBe(404);
    expect((await api(local).post('/leads', { firstName: 'A', lastName: 'B', phone: '076123456', source: 'walk_in', campusId: set.campus.id })).status).toBe(403);
    await db('leads').where({ id: l.id }).update({ assigned_to: local.id });
    expect((await api(local).get('/leads')).body.total).toBe(1);
  });

  it('merges duplicates and refuses a second record', async () => {
    const mk = (b) => api(manager).post('/leads', { lastName: 'Koroma', source: 'walk_in', ...b });
    const a = expectOk(await mk({ firstName: 'Abu', phone: '076123456' }));
    const b = expectOk(await mk({ firstName: 'Abubakar', email: 'abu@example.test' }));
    const dup = await mk({ firstName: 'abu', phone: '+23276123456' });
    expect([dup.status, dup.body.errors]).toEqual([409, { leadId: a.id }]);
    const merged = expectOk(await api(manager).post(`/leads/${b.id}/merge`, { intoId: a.id }));
    expect(merged).toMatchObject({ id: a.id, email: 'abu@example.test', phone: '+23276123456' });
    expect((await api(manager).get(`/leads/${b.id}`)).status).toBe(404);
    expect((await api(officer).get('/leads/export')).status).toBe(403);
    expect((await api(manager).get('/leads/export')).text).toContain('abu@example.test');
  });
});
