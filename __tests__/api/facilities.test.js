import { afterAll, beforeAll, describe, expect, test } from '@jest/globals';
import { planScheduledWork } from '../../src/resources/maintenance.js';
import { sendExpiryAlerts } from '../../src/services/reminder.service.js';
import { PDF, api, at, db, expectOk, makeUser, on, resetDb } from './helpers.js';

let officer; let second; let principal; let lecturer; let registrar; let student; let godrich; let main; let other; let pool; let assets;
const decide = async (user, kind, approve = true) => api(user).post(`/approvals/${(await db('approval_requests').where({ kind, status: 'pending' }).first()).id}/decision`, { approve, note: 'Checked' });

beforeAll(async () => {
  await resetDb();
  [main, other] = await db('campuses').whereIn('code', ['MAIN', 'GOD']).orderBy('code', 'desc');
  [officer, second, principal, registrar] = await Promise.all(['facilities_officer', 'facilities_officer', 'principal', 'registrar'].map((role) => makeUser({ role })));
  godrich = await makeUser({ role: 'facilities_officer', scope: { campus_id: other.id } });
  lecturer = await makeUser({ role: 'lecturer', portalRole: 'lecturer' });
  student = await makeUser({ portalRole: 'student' });
  [pool] = await db('equipment').insert({ name: 'Projector', campus_id: main.id, quantity: 9 }).returning('*');
});
afterAll(() => db.destroy());

describe('assets', () => {
  test('get a tag, size their booking pool, and stay within the campus', async () => {
    assets = [];
    for (const serialNumber of ['SN1', 'SN2']) assets.push(expectOk(await api(officer).post('/assets', { name: 'Epson', category: 'projector', campusId: main.id, serialNumber, equipmentId: pool.id, warrantyUntil: on(5), cost: 4000 })));
    expect(assets[0].assetTag).toMatch(/^IAM-\d{4}-00001$/);
    expect((await db('equipment').first()).quantity).toBe(2);
    expect((await api(officer).post('/assets', { name: 'x', category: 'projector', campusId: main.id, serialNumber: 'sn1' })).status).toBe(409);
    expect((await api(registrar).get('/assets')).status).toBe(403);
    expect((await api(godrich).get(`/assets/${assets[0].id}`)).status).toBe(404);
    expect((await api(godrich).post('/assets', { name: 'x', category: 'other', campusId: main.id })).status).toBe(403);
    expect(await sendExpiryAlerts()).toBe(2);
    expect((await api(officer).get('/assets/export.csv')).text).toMatch(/SN1/);
  });
  test('licence keys are encrypted and every reading is recorded', async () => {
    const a = expectOk(await api(officer).post('/assets', { name: 'Office', category: 'software_licence', campusId: main.id, licenceKey: 'AAA-BBB', licenceSeats: 20 }));
    expect(a).toMatchObject({ hasLicenceKey: true });
    expect(JSON.stringify(await db('assets').where({ id: a.id }))).not.toMatch(/AAA-BBB/);
    expect((await api(principal).get(`/assets/${a.id}/licence-key`)).status).toBe(403);
    expect(expectOk(await api(officer).get(`/assets/${a.id}/licence-key`)).licenceKey).toBe('AAA-BBB');
    expect(await db('audit_events').where({ action: 'asset.licence_key_read' })).toHaveLength(1);
  });
  test('custody is handed over, confirmed and taken back by someone else', async () => {
    const a = expectOk(await api(officer).post('/assets', { name: 'Laptop', category: 'computer', campusId: main.id }));
    expectOk(await api(officer).post(`/assets/${a.id}/give`, { userId: lecturer.id }));
    expect((await api(officer).post(`/assets/${a.id}/give`, { userId: second.id })).status).toBe(409);
    expectOk(await api(lecturer).post(`/assets/${a.id}/acknowledge`));
    expect(expectOk(await api(lecturer).get('/assets/me'))).toHaveLength(1);
    expect((await api(officer).post(`/assets/${a.id}/disposal`, { method: 'sold', reason: 'Old' })).status).toBe(409);
    expectOk(await api(officer).post(`/assets/${a.id}/take-back`, { condition: 'poor' }));
    expectOk(await api(officer).post(`/assets/${a.id}/disposal`, { method: 'sold', proceeds: 50, reason: 'Old' }));
    expect((await decide(officer, 'asset.disposal')).status).toBe(403);
    expectOk(await decide(principal, 'asset.disposal'));
    expect((await api(officer).patch(`/assets/${a.id}`, { name: 'x' })).status).toBe(409);
    expect(expectOk(await api(officer).get(`/assets/${a.id}`)).history.map((h) => h.kind)).toEqual(['disposed', 'taken_back', 'acknowledged', 'given', 'registered']);
  });
});

describe('equipment booking', () => {
  const slot = (from, to) => ({ startsAt: at(from), endsAt: at(to) });
  test('never promises more than there is, and a broken return opens a repair', async () => {
    const b = expectOk(await api(lecturer).post('/equipment/bookings', { equipmentId: pool.id, quantity: 2, purpose: 'Open day', ...slot(1, 2) }));
    expect(b.status).toBe('requested');
    expect((await api(student).post('/equipment/bookings', { equipmentId: pool.id, purpose: 'x', ...slot(3, 4) })).status).toBe(403);
    expect((await api(second).post('/equipment/bookings', { equipmentId: pool.id, purpose: 'x', ...slot(1.5, 3) })).status).toBe(409);
    const free = expectOk(await api(lecturer).get(`/equipment/availability?campusId=${main.id}&startsAt=${at(1.5)}&endsAt=${at(3)}`));
    expect(free[0]).toMatchObject({ quantity: 2, free: 0 });
    expectOk(await api(officer).post(`/equipment/bookings/${b.id}/decision`, { approve: true }));
    expect((await api(officer).post(`/equipment/bookings/${b.id}/hand-over`, { assetIds: [assets[0].id] })).status).toBe(400);
    expectOk(await api(officer).post(`/equipment/bookings/${b.id}/hand-over`, { assetIds: assets.map((a) => a.id) }));
    const back = expectOk(await api(officer).post(`/equipment/bookings/${b.id}/return`, { assets: [{ assetId: assets[0].id, condition: 'good' }, { assetId: assets[1].id, condition: 'broken' }], note: 'Dropped' }));
    expect(back.repairRequests).toHaveLength(1);
    expect((await db('equipment').first()).quantity).toBe(1);
  });
  test('the timetable and bookings share one pool', async () => {
    expectOk(await api(second).post('/equipment/bookings', { equipmentId: pool.id, purpose: 'x', ...slot(10, 11) }));
    await expect(db.transaction(async (trx) => { await trx('equipment_bookings').insert({ equipment_id: pool.id, user_id: lecturer.id, purpose: 'y', starts_at: at(10), ends_at: at(11), created_by: lecturer.id }); })).rejects.toThrow(/Not enough Projector/);
  });
});

describe('maintenance', () => {
  test('from a report with a photo to work checked by someone else', async () => {
    const r = expectOk(await api(student).post('/maintenance/requests').field('data', JSON.stringify({ campusId: main.id, place: 'Block A', kind: 'plumbing', title: 'Leak', description: 'Water on the floor' })).attach('file', PDF, 'leak.pdf'));
    expect(r).toMatchObject({ dueOn: on(14), hasFile: true });
    expect((await api(student).post('/maintenance/requests', { campusId: main.id, kind: 'other', title: 'x', description: 'x', priority: 'urgent' })).status).toBe(403);
    expect((await api(lecturer).get(`/maintenance/requests/${r.id}`)).status).toBe(404);
    expectOk(await api(officer).patch(`/maintenance/requests/${r.id}`, { priority: 'high' }));
    const w = expectOk(await api(officer).post('/maintenance/work-orders', { requestId: r.id, assignedTo: lecturer.id }));
    expect(w).toMatchObject({ title: 'Leak', dueOn: on(3) });
    expectOk(await api(lecturer).post(`/maintenance/work-orders/${w.id}/start`));
    expect((await api(lecturer).post(`/maintenance/work-orders/${w.id}/complete`, { completionNote: 'Fixed' })).status).toBe(409);
    const e = expectOk(await api(lecturer).post(`/maintenance/work-orders/${w.id}/evidence`).field('note', 'After').attach('file', PDF, 'after.pdf'));
    expect((await api(lecturer).get(`/maintenance/work-orders/${w.id}/evidence/${e.id}`)).status).toBe(200);
    expectOk(await api(lecturer).post(`/maintenance/work-orders/${w.id}/complete`, { completionNote: 'Fixed' }));
    expect((await api(lecturer).post(`/maintenance/work-orders/${w.id}/verify`, { accept: true })).status).toBe(404);
    expectOk(await api(officer).post(`/maintenance/work-orders/${w.id}/costs`, { kind: 'materials', description: 'Pipe', amount: 120.5 }));
    expectOk(await api(student).post(`/maintenance/work-orders/${w.id}/verify`, { accept: true }));
    const mine = expectOk(await api(student).get(`/maintenance/requests/${r.id}`));
    expect(mine.status).toBe('done');
    expect(mine.workOrders[0].cost).toBeUndefined();
    expect(expectOk(await api(officer).get('/maintenance/costs')).rows[0]).toMatchObject({ amount: 120.5, workOrders: 1 });
  });
  test('planned work opens once for each date and skips dates already missed', async () => {
    const s = expectOk(await api(officer).post('/maintenance/schedules', { campusId: main.id, title: 'Service generator', every: 1, unit: 'week', nextDueOn: on(-20), leadDays: 0, assignedTo: lecturer.id }));
    expect(await planScheduledWork()).toBe(1);
    expect(await planScheduledWork()).toBe(0);
    expect((await db('maintenance_schedules').where({ id: s.id }).first()).next_due_on).toBe(on(1));
  });
  test('incident reports reach only the reporter and those who investigate', async () => {
    const i = expectOk(await api(lecturer).post('/incidents', { campusId: main.id, occurredAt: at(-1), kind: 'injury', severity: 'serious', description: 'A student fell on the stairs' }));
    expect((await api(officer).get(`/incidents/${i.id}`)).status).toBe(404);
    expect((await api(officer).get('/incidents')).status).toBe(403);
    expect(JSON.stringify([await db('audit_events').where({ entity_id: i.id }), await db('notifications').where({ template: 'incident_reported' })])).not.toMatch(/stairs/);
    expectOk(await api(principal).patch(`/incidents/${i.id}`, { investigatorId: officer.id }));
    expect((await api(officer).patch(`/incidents/${i.id}`, { findings: 'Loose rail', close: true })).status).toBe(409);
    expectOk(await api(officer).patch(`/incidents/${i.id}`, { findings: 'Loose rail', correctiveAction: 'Rail fixed', close: true }));
    const seen = expectOk(await api(lecturer).get(`/incidents/${i.id}`));
    expect(seen.status).toBe('closed');
    expect(seen.findings).toBeUndefined();
  });
});
