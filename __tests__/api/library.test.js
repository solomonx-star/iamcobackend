import { afterAll, beforeAll, describe, expect, test } from '@jest/globals';
import { expireHolds, remindBorrowers } from '../../src/resources/library.js';
import { PDF, api, db, expectOk, makeIntake, makeUser, on, resetDb } from './helpers.js';

let librarian; let principal; let finance; let lecturer; let amie; let bai; let registrar; let main; let item; let programme; let students;
const decide = async (user, kind, approve = true) => api(user).post(`/approvals/${(await db('approval_requests').where({ kind, status: 'pending' }).first()).id}/decision`, { approve, note: 'Checked' });
const set = (key, value) => db('settings').where({ key }).update({ value: JSON.stringify(value) });
const issue = (barcode, who, extra = {}) => api(librarian).post('/library/loans', { barcode, personId: who.personId, ...extra });
const notes = (who, template) => db('notifications').where({ user_id: who.id, template });

beforeAll(async () => {
  await resetDb();
  const made = await makeIntake();
  main = made.campus; programme = made.programme;
  [librarian, principal, finance, registrar] = await Promise.all(['librarian', 'principal', 'finance_manager', 'registrar'].map((role) => makeUser({ role })));
  lecturer = await makeUser({ role: 'lecturer', portalRole: 'lecturer' });
  [amie, bai] = [await makeUser({ portalRole: 'student' }), await makeUser({ portalRole: 'student' })];
  students = await db('students').insert([amie, bai].map((s, i) => ({ person_id: s.personId, student_number: `S-${i}` }))).returning('*');
  await db('enrolments').insert({ student_id: students[0].id, programme_id: programme.id, campus_id: main.id, curriculum_version_id: made.curriculum.id, intake_id: made.intake.id, status: 'active', delivery_mode: 'in_person', started_on: on(-30) });
  item = expectOk(await api(librarian).post('/library/items', { title: 'Principles of Marketing', authors: ['Kotler'], isbn: '978', subjects: ['Marketing'] }));
  expectOk(await api(librarian).post(`/library/items/${item.id}/copies`, { copies: [{ campusId: main.id, barcode: 'B1', cost: 300 }] }));
});
afterAll(() => db.destroy());

describe('library', () => {
  test('anyone signed in can search; only the library changes the catalogue', async () => {
    const [found] = expectOk(await api(amie).get('/library/items?search=kotler&available=true'));
    expect(found).toMatchObject({ title: 'Principles of Marketing', copies: 1, available: 1 });
    const seen = expectOk(await api(amie).get(`/library/items/${item.id}`)).copies[0];
    expect(seen.available).toBe(true);
    expect(seen.barcode).toBeUndefined();
    expect((await api(amie).post('/library/items', { title: 'x' })).status).toBe(403);
    expect((await api(amie).get('/library/loans')).status).toBe(403);
    expect((await api(librarian).post(`/library/items/${item.id}/copies`, { copies: [{ campusId: main.id, barcode: 'b1' }] })).status).toBe(409);
    expect((await api(registrar).get('/library/borrowers?search=S-0')).status).toBe(403);
    expect(expectOk(await api(librarian).get('/library/borrowers?search=S-0'))[0].personId).toBe(amie.personId);
  });
  test('issue, reserve, renew, return and hold', async () => {
    const loan = expectOk(await issue('B1', amie));
    expect(loan.dueOn).toBe(on(14));
    expect((await issue('B1', bai)).status).toBe(409);
    const r = expectOk(await api(bai).post(`/library/items/${item.id}/reservations`, { campusId: main.id }));
    expect((await api(bai).post(`/library/items/${item.id}/reservations`, { campusId: main.id })).status).toBe(409);
    expect((await api(amie).post(`/library/loans/${loan.id}/renew`)).status).toBe(409); // someone waits
    expect((await api(bai).post(`/library/loans/${loan.id}/renew`)).status).toBe(404);
    expect(expectOk(await api(librarian).post('/library/loans/return', { barcode: 'B1', outcome: 'returned' })).keepFor.id).toBe(r.id);
    expect(await notes(bai, 'library_ready')).toHaveLength(1);
    expect((await issue('B1', amie)).status).toBe(409); // kept for bai
    await db('library_reservations').where({ id: r.id }).update({ keep_until: on(-1) });
    expect(await expireHolds()).toBe(1);
    const second = expectOk(await issue('B1', amie));
    expectOk(await api(amie).post(`/library/loans/${second.id}/renew`));
    expect((await api(amie).post(`/library/loans/${second.id}/renew`)).status).toBe(409);
    expect(expectOk(await api(amie).get('/library/me')).loans).toHaveLength(1);
  });
  test('reminders go out once for each mark, and late returns cost only what the College set', async () => {
    const l = await db('library_loans').whereNull('returned_at').first();
    await db('library_loans').where({ id: l.id }).update({ due_on: on(-3) });
    expect(await remindBorrowers()).toBe(1);
    expect(await remindBorrowers()).toBe(0);
    expect((await api(amie).post(`/library/loans/${l.id}/renew`)).status).toBe(409);
    await set('library.fine_per_day', 0.1);
    expect(expectOk(await api(librarian).post(`/library/loans/${l.id}/close`, { outcome: 'lost' })).charges.map((c) => [c.reason, c.amount]).sort()).toEqual([['late', 0.3], ['lost', 300]]);
    expect((await db('library_copies').first()).status).toBe('lost');
  });
  test('finance bills a charge; cancelling one needs a second person', async () => {
    const list = expectOk(await api(finance).get('/library/charges'));
    const lost = list.find((c) => c.reason === 'lost'); const late = list.find((c) => c.reason === 'late');
    expect((await api(librarian).post(`/library/charges/${lost.id}/bill`)).status).toBe(403);
    const { invoiceId } = expectOk(await api(finance).post(`/library/charges/${lost.id}/bill`));
    expect((await db('student_invoices').where({ id: invoiceId }).first()).student_id).toBe(students[0].id);
    expect((await api(finance).post(`/library/charges/${lost.id}/bill`)).status).toBe(409);
    expectOk(await api(librarian).post(`/library/charges/${late.id}/waiver`, { reason: 'Was ill' }));
    expect((await decide(librarian, 'library.waiver')).status).toBe(403);
    expectOk(await decide(principal, 'library.waiver'));
    expect(expectOk(await api(librarian).get('/library/charges'))).toHaveLength(0);
  });
  test('digital resources follow their licence', async () => {
    const d = expectOk(await api(librarian).post('/library/digital', { title: 'Journals', url: 'https://example.test/j', licence: 'Campus', openTo: ['student'], programmeIds: [programme.id], namedUsers: 1 }));
    expect(expectOk(await api(bai).get('/library/digital'))).toHaveLength(0);
    expect((await api(lecturer).post(`/library/digital/${d.id}/open`)).status).toBe(404);
    expect(expectOk(await api(amie).get('/library/digital'))[0].url).toBeUndefined();
    expect(expectOk(await api(amie).post(`/library/digital/${d.id}/open`)).url).toBe('https://example.test/j');
    await db('enrolments').insert({ ...(await db('enrolments').select('programme_id', 'campus_id', 'curriculum_version_id', 'intake_id', 'status', 'delivery_mode', 'started_on').first()), student_id: students[1].id });
    expect((await api(bai).post(`/library/digital/${d.id}/open`)).status).toBe(409); // one place only
    expectOk(await api(librarian).delete(`/library/digital/${d.id}/users/${amie.id}`));
    expectOk(await api(bai).post(`/library/digital/${d.id}/open`));
    const f = expectOk(await api(librarian).post('/library/digital').field('data', JSON.stringify({ title: 'Guide', licence: 'Own work' })).attach('file', PDF, 'guide.pdf'));
    expect((await api(amie).get(`/library/digital/${f.id}/file`)).status).toBe(200);
    expectOk(await api(librarian).patch(`/library/digital/${f.id}`, { expiresOn: on(-1) }));
    expect((await api(amie).get(`/library/digital/${f.id}/file`)).status).toBe(404);
  });
  test('a stocktake reports what is missing and changes nothing unless told to', async () => {
    expectOk(await api(librarian).post(`/library/items/${item.id}/copies`, { copies: ['C1', 'C2'].map((barcode) => ({ campusId: main.id, barcode })) }));
    const s = expectOk(await api(librarian).post('/library/stocktakes', { campusId: main.id }));
    expect((await api(librarian).post('/library/stocktakes', { campusId: main.id })).status).toBe(409);
    expect(expectOk(await api(librarian).post(`/library/stocktakes/${s.id}/scans`, { scans: [{ code: 'c1', condition: 'fair' }, { code: 'nope' }] }))).toMatchObject({ scanned: 1, unknown: ['nope'] });
    expect(expectOk(await api(librarian).get(`/library/stocktakes/${s.id}`)).summary).toMatchObject({ expected: 2, found: 1 });
    expectOk(await api(librarian).post(`/library/stocktakes/${s.id}/close`, { markMissingLost: true }));
    expect(await db('library_copies').whereIn('barcode', ['C1', 'C2']).orderBy('barcode').select('condition', 'status')).toEqual([{ condition: 'fair', status: 'in_use' }, { condition: 'good', status: 'lost' }]);
    expect(expectOk(await api(librarian).get('/library/report'))[0].campusId).toBe(main.id);
  });
});
