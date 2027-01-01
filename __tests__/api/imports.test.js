import { afterAll, beforeAll, describe, expect, test } from '@jest/globals';
import { api, db, expectOk, makeIntake, makeUser, on, resetDb } from './helpers.js';

let finance; let principal; let cashier; let exams; let registrar; let hr; let intake; let students; let classId; let lecturer;

const submit = async (user, path, body = {}) => api(user).post(`${path}/submit`, { reason: 'Moving the old records', ...body });
const decide = (user, res, approve = true) => api(user).post(`/approvals/${res.body.data.id}/decision`, { approve, note: 'Checked' });
// Previews, sends and approves one file.
const load = async (kind, maker, checker, rows, extra = {}) => {
  const batch = expectOk(await api(maker).post(`/imports/${kind}`, { fileName: `${kind}.csv`, source: 'Old books', rows, ...extra }));
  const path = `/imports/${kind}/${batch.id}`;
  const sent = await submit(maker, path);
  expectOk(sent);
  expectOk(await decide(checker, sent));
  return { path, batch: expectOk(await api(maker).get(path)) };
};
const undo = async (maker, checker, path) => {
  const sent = await api(maker).post(`${path}/rollback`, { reason: 'Wrong file' });
  expectOk(sent);
  return decide(checker, sent);
};

beforeAll(async () => {
  await resetDb();
  finance = await makeUser({ role: 'finance_manager' });
  principal = await makeUser({ role: 'principal' });
  cashier = await makeUser({ role: 'cashier' });
  exams = await makeUser({ role: 'examinations_officer' });
  registrar = await makeUser({ role: 'registrar' });
  hr = await makeUser({ role: 'hr_officer' });
  lecturer = await makeUser({ portalRole: 'lecturer' });
  intake = await makeIntake();
  const row = (n) => ({ studentNumber: `OLD-${n}`, firstName: 'Old', lastName: `Student${n}`, dateOfBirth: '2000-01-01', intakeCode: intake.intake.code, status: 'active', startedOn: '2025-09-01' });
  const b = expectOk(await api(registrar).post('/students/imports', { fileName: 'students.csv', rows: [1, 2, 3].map(row) }));
  expectOk(await api(registrar).post(`/students/imports/${b.id}/commit`, {}));
  students = await db('students').orderBy('student_number');
  classId = expectOk(await api(registrar).post('/class/create-class', { name: 'Old class', lecturerId: lecturer.id }))._id;
  for (const s of students.slice(0, 2)) expectOk(await api(registrar).post('/class/add-student', { classId, studentId: s.id }));
  const [year] = await db('academic_years').insert({ name: '2025/2026', starts_on: '2025-09-01', ends_on: '2026-07-31' }).returning('*');
  await db('academic_terms').insert({ academic_year_id: year.id, name: 'Semester 1', starts_on: '2025-09-01', ends_on: '2026-01-31', registration_opens_at: '2025-08-01', registration_closes_at: '2025-09-15', add_drop_closes_at: '2025-09-20' });
});
afterAll(() => db.destroy());

describe('old fee balances', () => {
  const row = (n, balance, more = {}) => ({ studentNumber: `OLD-${n}`, balance, asOf: on(-10), sourceReference: `Page ${n}`, ...more });
  const account = async (n) => expectOk(await api(finance).get(`/finance/students/${students[n - 1].id}/account`));

  test('the preview names every problem and saves no balance', async () => {
    const rows = [row(1, '1,250.50', { totalBilled: '2000', totalPaid: '749.50' }), row(1, '5'), row(9, '10'), row(2, '12.345'), row(3, '100', { totalBilled: '300', totalPaid: '100' }), { studentNumber: 'OLD-8', balance: '10', asOf: '2026-02-30' }];
    expect((await api(cashier).post('/imports/fees', { fileName: 'f', source: 's', rows })).status).toBe(403);
    const batch = expectOk(await api(finance).post('/imports/fees', { fileName: 'f.csv', source: 'Ledger', rows }));
    expect(batch).toMatchObject({ status: 'previewed', totalRows: 6, errorRows: 5, totals: { rows: 1, amountOwed: 1250.5 } });
    const problems = expectOk(await api(finance).get(`/imports/fees/${batch.id}/rows?only=errors`)).map((r) => r.errors[0]);
    expect(problems).toEqual(['repeats row 1', 'student OLD-9 does not exist', expect.stringContaining('amount'), expect.stringContaining('not the balance'), 'student OLD-8 does not exist']);
    expect(expectOk(await api(finance).get(`/imports/fees/${batch.id}/rows?only=errors`)).at(-1).errors[1]).toContain('real date');
    const report = (await api(finance).get(`/imports/fees/${batch.id}/errors.csv`)).text;
    expect(report.split('\r\n')).toHaveLength(6);
    expect(report).toContain('repeats row 1');
    expect((await submit(finance, `/imports/fees/${batch.id}`)).status).toBe(409);
    expect(await db('student_invoices').first()).toBeUndefined();
    // The older student endpoints never show other kinds of file, and the reverse.
    expect((await api(registrar).get(`/students/imports/${batch.id}`)).status).toBe(404);
    expect((await api(registrar).get(`/imports/fees/${batch.id}`)).status).toBe(403);
    expectOk(await api(finance).post(`/imports/fees/${batch.id}/discard`));
    expect(await db('import_rows').where({ batch_id: batch.id }).first()).toBeUndefined();
  });

  test('control totals must agree, a second person approves, and the ledger matches', async () => {
    const batch = expectOk(await api(finance).post('/imports/fees', {
      fileName: 'f.csv', source: 'Ledger', controlTotals: { amountOwed: 900 }, mapping: { columns: { 'Reg No': 'studentNumber' }, values: { studentNumber: { A1: 'OLD-1' } } },
      rows: [{ 'Reg No': 'A1', balance: '800', asOf: on(-10) }, row(2, '-50')],
    }));
    expect(batch.differences).toEqual([expect.objectContaining({ total: 'amountOwed', expected: 900, found: 800 })]);
    const path = `/imports/fees/${batch.id}`;
    expect((await submit(finance, path)).status).toBe(409);
    expect(expectOk(await api(finance).get(path)).status).toBe('previewed');
    const sent = await submit(finance, path, { differenceReason: 'One student was entered twice in the ledger' });
    expect(sent.status).toBe(202);
    expect((await decide(finance, sent)).status).toBe(403);
    expectOk(await decide(principal, sent));
    expect(expectOk(await api(finance).get(path))).toMatchObject({ status: 'committed', importedRows: 2 });
    expect(await account(1)).toMatchObject({ outstanding: 800 });
    expect(await account(2)).toMatchObject({ outstanding: 0, creditAvailable: 50 });
    expect(expectOk(await api(finance).get('/finance/reports/exceptions')).studentAccountsAgainstLedger.difference).toBe(0);
    const figures = expectOk(await api(finance).get('/finance/reports/dashboard'));
    expect(figures).toMatchObject({ billed: 0, broughtForward: { amount: 800, outstanding: 800 } });
    expect(await db('notifications').where({ template: 'invoice_issued' }).first()).toBeUndefined();

    const again = expectOk(await api(finance).post('/imports/fees', { fileName: 'f.csv', source: 'Ledger', rows: [row(1, '800')] }));
    expect(again.errorRows).toBe(1);

    expectOk(await undo(finance, principal, path));
    expect(await account(1)).toMatchObject({ outstanding: 0, creditAvailable: 0 });
    expect(await account(2)).toMatchObject({ outstanding: 0, creditAvailable: 0 });
    expect(expectOk(await api(finance).get('/finance/reports/exceptions')).studentAccountsAgainstLedger.difference).toBe(0);
  });

  test('once a student has paid, the import stays', async () => {
    const { path } = await load('fees', finance, principal, [row(1, '100')]);
    expectOk(await api(cashier).post(`/admin/fees/student/${students[0].id}/payment`, { amount: 40, method: 'cash' }));
    expect((await undo(finance, principal, path)).status).toBe(409);
    expect(await account(1)).toMatchObject({ outstanding: 60 });
  });

  test('nothing is loaded when records changed after the file was sent', async () => {
    const batch = expectOk(await api(finance).post('/imports/fees', { fileName: 'f.csv', source: 'Ledger', rows: [row(3, '70')] }));
    const sent = await submit(finance, `/imports/fees/${batch.id}`);
    await db('financial_periods').insert({ name: 'Old', starts_on: on(-20), ends_on: on(-5), status: 'closed', closed_by: finance.id, closed_at: new Date() });
    expect((await decide(principal, sent)).status).toBe(409);
    expectOk(await decide(principal, sent, false));
    expect(expectOk(await api(finance).get(`/imports/fees/${batch.id}`)).status).toBe('previewed');
  });
});

describe('old grades', () => {
  const row = (n, course, more = {}) => ({ studentNumber: `OLD-${n}`, courseCode: intake.courses[course].code, academicYear: '2025/2026', term: 'Semester 1', grade: 'B', passed: 'yes', percent: '64', gradePoint: '3', sourceReference: 'Sheet 4', ...more });

  test('they count in progress as they were given, and one wrong result is withdrawn with approval', async () => {
    const bad = expectOk(await api(exams).post('/imports/grades', { fileName: 'g', source: 'Sheets', rows: [row(1, 0, { percent: '140' }), row(1, 0, { term: 'Semester 9', passed: 'maybe' })] }));
    expect(bad.errorRows).toBe(2);
    const { path } = await load('grades', exams, principal, [row(1, 0), row(1, 1, { grade: 'E', passed: 'no', percent: '', gradePoint: '' }), row(2, 0)]);
    const progress = async () => expectOk(await api(registrar).get(`/academics/progress/${students[0].id}`))[0];
    expect(await progress()).toMatchObject({ standing: { averagePercent: 64, creditsEarned: 3, coreCoursesLeft: 1 }, terms: [{ term: 'Semester 1', results: [{ grade: 'B', imported: true }, { grade: 'E', passed: false }] }] });
    expect(expectOk(await api(exams).post('/imports/grades', { fileName: 'g', source: 'Sheets', rows: [row(1, 0)] })).errorRows).toBe(1);

    const [first] = expectOk(await api(exams).get(`/imports/prior-results?studentId=${students[0].id}`));
    const sent = await api(exams).post(`/imports/prior-results/${first.id}/withdrawal`, { reason: 'Belongs to another student' });
    expect((await decide(exams, sent)).status).toBe(403);
    expectOk(await decide(principal, sent));
    expect((await progress()).standing.creditsEarned).toBe(0);
    expect((await undo(exams, principal, path)).status).toBe(409); // a withdrawal is on record
  });

  test('an unused import is removed completely', async () => {
    const { path } = await load('grades', exams, principal, [row(3, 0)]);
    await expect(db('prior_results').where({ grade: 'B' }).del()).rejects.toThrow();
    expectOk(await undo(exams, principal, path));
    expect(expectOk(await api(exams).get(`/imports/prior-results?studentId=${students[2].id}`))).toHaveLength(0);
  });
});

test('old attendance becomes registers, can be undone, and never doubles a day', async () => {
  const row = (n, date, status) => ({ className: 'Old class', date, studentNumber: `OLD-${n}`, status, sourceReference: 'Book 1' });
  const rows = [row(1, '2026-01-12', 'Present'), row(2, '2026-01-12', 'absent'), row(1, '2026-01-13', 'late')];
  const { path, batch } = await load('attendance', registrar, principal, rows);
  expect(batch).toMatchObject({ importedRows: 3, totals: { registers: 2, students: 2, absent: 1 } });
  expect(await db('attendance_records').count({ n: '*' }).first()).toEqual({ n: 3 });
  const twice = expectOk(await api(registrar).post('/imports/attendance', { fileName: 'a', source: 'Book', rows: [rows[0], row(3, '2026-01-14', 'present'), row(1, '2026-01-15', 'here')] }));
  expect(twice).toMatchObject({ errorRows: 2, warningRows: 1 });
  expectOk(await undo(registrar, principal, path));
  expect(await db('attendance_records').count({ n: '*' }).first()).toEqual({ n: 0 });
});

test('old staff get closed or passwordless accounts without roles or messages', async () => {
  const row = (email, more = {}) => ({ firstName: 'Aminata', lastName: 'Example', email, portalRole: 'lecturer', campusCode: 'MAIN', employmentType: 'Full time', dateOfJoining: '2024-01-10', sourceReference: 'File 7', ...more });
  const problems = expectOk(await api(hr).post('/imports/staff', { fileName: 's', source: 'HR files', rows: [row(lecturer.email), row('a@example.test', { campusCode: 'XX', portalRole: 'boss' }), row('a@example.test')] }));
  expect(problems.errorRows).toBe(3);
  expect((await api(registrar).get(`/imports/staff/${problems.id}`)).status).toBe(403);
  const { path } = await load('staff', hr, principal, [row('a@example.test', { employeeId: 'E-1' }), row('b@example.test', { firstName: 'Left', leftOn: '2025-06-30' })]);
  const users = await db('users').whereIn('email', ['a@example.test', 'b@example.test']).orderBy('email');
  expect(users.map((u) => u.status)).toEqual(['active', 'suspended']);
  expect((await api().post('/auth/login', { email: 'a@example.test', password: '!' })).status).not.toBe(200);
  expect(await db('user_roles').whereIn('user_id', users.map((u) => u.id)).first()).toBeUndefined();
  expect(expectOk(await api(hr).get(`/hr/staff/${users[0].id}`))).toMatchObject({ employeeId: 'E-1', employmentType: 'full_time' });
  const notices = await db('notifications').whereIn('recipient', ['a@example.test', 'b@example.test']).first();
  expect(notices).toBeUndefined();
  expectOk(await undo(hr, principal, path));
  expect(await db('users').whereIn('email', ['a@example.test', 'b@example.test']).first()).toBeUndefined();

  const kept = await load('staff', hr, principal, [row('a@example.test')]);
  const { id } = await db('users').where({ email: 'a@example.test' }).first('id');
  expectOk(await api(registrar).post('/class/create-class', { name: 'New class', lecturerId: id }));
  expect((await undo(hr, principal, kept.path)).status).toBe(409);
});
