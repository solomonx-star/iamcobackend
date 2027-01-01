import { afterAll, beforeAll, describe, expect, test } from '@jest/globals';
import { sendFeeReminders } from '../../src/finance/adjustments.js';
import { api, at, db, expectOk, makeIntake, makeUser, on, PDF, resetDb } from './helpers.js';

let manager; let cashier; let principal; let owner; let registrar; let year; let term; let a; let b;
const students = {};

const addStudent = async (name, intake, enrolled = true) => {
  const user = await makeUser({ portalRole: 'student', lastName: name });
  const [s] = await db('students').insert({ person_id: user.personId, student_number: `S-${name}` }).returning('*');
  if (enrolled) {
    await db('enrolments').insert({ student_id: s.id, programme_id: intake.programme.id, intake_id: intake.intake.id, campus_id: intake.campus.id, curriculum_version_id: intake.curriculum.id, delivery_mode: 'in_person', started_on: on(-10) });
  }
  students[name] = { ...user, studentId: s.id };
  return students[name];
};
const approve = async (user, kind) => {
  const r = await db('approval_requests').where({ kind, status: 'pending' }).first();
  return api(user).post(`/approvals/${r.id}/decision`, { approve: true, note: 'Checked' });
};
const pay = (s, amount, extra = {}) => api(cashier).post('/payments', { studentId: s.studentId, amount, method: 'cash', ...extra });
const account = async (s) => expectOk(await api(s).get('/finance/my/account'));
const makeSchedule = async (body) => {
  const s = expectOk(await api(manager).post('/finance/schedules', { name: 'Fees', lines: [{ label: 'Tuition', feeType: 'tuition', amount: 1000 }, { label: 'Registration', feeType: 'registration', amount: 200.1 }], ...body }));
  expect((await api(manager).post(`/finance/schedules/${s.id}/submit`, { reason: 'New year' })).status).toBe(202);
  expectOk(await approve(principal, 'fee_schedule.approve'));
  return s;
};
const set = async (key, value) => expectOk(await api(owner).put(`/settings/${key}`, { value }));
const ledgerAgrees = async () => {
  const x = expectOk(await api(manager).get('/finance/reports/exceptions'));
  expect(x.studentAccountsAgainstLedger.difference).toBe(0);
  expect(x.receiptSequence.missing).toBe(0);
  const t = expectOk(await api(manager).get('/finance/reports/trial-balance'));
  expect(t.totals.debit).toBe(t.totals.credit);
};

beforeAll(async () => {
  await resetDb();
  [manager, cashier, principal, owner, registrar] = await Promise.all(['finance_manager', 'cashier', 'principal', 'super_admin', 'registrar'].map((role) => makeUser({ role })));
  [a, b] = [await makeIntake(), await makeIntake({ campus: 'GOD' })];
  [year] = await db('academic_years').insert({ name: '2027', starts_on: on(-100), ends_on: on(200) }).returning('*');
  [term] = await db('academic_terms').insert({ academic_year_id: year.id, name: 'One', starts_on: on(-10), ends_on: on(90), registration_opens_at: at(-20), registration_closes_at: at(20), add_drop_closes_at: at(30) }).returning('*');
  for (const n of ['Ada', 'Ben', 'Cee', 'Dan']) await addStudent(n, a);
  await addStudent('Eve', b);
});
afterAll(() => db.destroy());

describe('fee schedules', () => {
  test('need approval by someone else, freeze, and bill only the students they fit, once', async () => {
    expect((await api(cashier).post('/finance/schedules', {})).status).toBe(403);
    const bad = { name: 'X', lines: [{ label: 'T', feeType: 'tuition', amount: 10 }], instalments: [{ percent: 50, dueInDays: 0 }] };
    expect((await api(manager).post('/finance/schedules', bad)).status).toBe(400);
    expect((await api(manager).post('/finance/schedules', { name: 'X', lines: [{ label: 'T', feeType: 'tuition', amount: 10.005 }] })).status).toBe(400);
    const s = expectOk(await api(manager).post('/finance/schedules', {
      name: 'Diploma', programmeId: a.programme.id, academicYearId: year.id, lines: [{ label: 'Tuition', feeType: 'tuition', amount: 1000 }, { label: 'Registration', feeType: 'registration', amount: 200.1 }],
      instalments: [{ label: 'Deposit', percent: 33.33, dueInDays: 0 }, { percent: 33.33, dueInDays: 30 }, { percent: 33.34, dueInDays: 60 }],
    }));
    expect((await api(manager).post(`/finance/schedules/${s.id}/bill`, { termId: term.id })).status).toBe(409);
    await api(manager).post(`/finance/schedules/${s.id}/submit`, { reason: 'New year' });
    expect((await approve(manager, 'fee_schedule.approve')).status).toBe(403);
    expectOk(await approve(principal, 'fee_schedule.approve'));
    expect((await api(manager).put(`/finance/schedules/${s.id}`, bad)).status).toBe(409);
    await expect(db('fee_structures').where({ id: s.id }).update({ total_amount: 1 })).rejects.toThrow();

    expect(expectOk(await api(manager).post(`/finance/schedules/${s.id}/bill`, { termId: term.id, preview: true }))).toMatchObject({ billed: 4, totalAmount: 4800.4 });
    expect(await db('student_invoices').first()).toBeUndefined();
    expect((await api(manager).post(`/finance/schedules/${s.id}/bill`, { termId: term.id, studentIds: [students.Eve.studentId] })).status).toBe(409);
    expect(expectOk(await api(manager).post(`/finance/schedules/${s.id}/bill`, { termId: term.id, studentIds: [students.Ada.studentId, students.Ben.studentId] }))).toMatchObject({ billed: 2 });
    const all = await Promise.all([1, 2].map(() => api(manager).post(`/finance/schedules/${s.id}/bill`, { termId: term.id })));
    expect(all.every((r) => r.status < 500)).toBe(true);
    expect(await db('student_invoices').where({ fee_structure_id: s.id }).count({ n: '*' }).first()).toEqual({ n: 4 });
    const mine = await account(students.Ada);
    expect(mine.instalments.map((i) => i.amount)).toEqual([399.99, 399.99, 400.12]);
    expect(mine).toMatchObject({ billed: 1200.1, outstanding: 1200.1 });
    await ledgerAgrees();
  });
});

describe('money on account', () => {
  test('pays the earliest instalment first, keeps an overpayment and uses it on the next invoice', async () => {
    const s = students.Ada;
    expect((await pay(s, 5000)).status).toBe(400);
    const { receipt } = expectOk(await pay(s, 400));
    expect((await account(s)).instalments[0]).toMatchObject({ outstanding: 399.98 });
    expectOk(await pay(s, 1000, { allowCredit: true }));
    expect(await account(s)).toMatchObject({ outstanding: 0, creditAvailable: 199.9 });
    expectOk(await api(manager).post('/finance/invoices', { studentId: s.studentId, lines: [{ label: 'Resit', feeType: 'exam', amount: 150 }] }));
    expect(await account(s)).toMatchObject({ outstanding: 0, creditAvailable: 49.9 });

    // The first receipt's money is in use, so reversing it puts the debt back.
    expectOk(await api(cashier).post(`/payments/receipts/${receipt.id}/reversal`, { reason: 'Wrong student' }));
    expect((await approve(cashier, 'payment.reversal')).status).toBe(403);
    expectOk(await approve(principal, 'payment.reversal'));
    expect(await account(s)).toMatchObject({ outstanding: 350.1, creditAvailable: 0 });
    const st = expectOk(await api(s).get('/finance/my/statement'));
    expect(st.closingBalance).toBe(350.1);
    expect(st.entries.map((e) => e.type)).toEqual(['invoice', 'payment', 'payment', 'invoice', 'reversal']);
    await ledgerAgrees();
  });

  test('students see only their own account; campus staff only their campus', async () => {
    const i = expectOk(await api(students.Ada).get('/finance/my/account')).instalments[0];
    expect((await api(students.Ben).get(`/finance/invoices/${i.invoiceId}`)).status).toBe(404);
    expect((await api(students.Ben).get(`/finance/students/${students.Ada.studentId}/account`)).status).toBe(404);
    expect((await api(students.Ben).get('/finance/invoices')).status).toBe(403);
    const local = await makeUser({ role: 'finance_manager', scope: { campus_id: b.campus.id } });
    expect((await api(local).get('/finance/invoices')).body.total).toBe(0);
    expect((await api(local).post('/payments', { studentId: students.Ada.studentId, amount: 1, method: 'cash' })).status).toBe(404);
    expect((await api(local).get(`/finance/students/${students.Eve.studentId}/account`)).status).toBe(200);
    expect((await api(local).get('/finance/reports/trial-balance')).status).toBe(403);
  });
});

describe('credits and payment plans', () => {
  test('a credit needs approval, cannot pass the invoice, and can be reversed', async () => {
    const s = students.Ben;
    const [i] = (await account(s)).instalments;
    const credit = (amount, kind = 'discount') => api(manager).post('/finance/credits', { invoiceId: i.invoiceId, kind, amount, reason: 'Sibling' });
    expect((await api(cashier).post('/finance/credits', {})).status).toBe(403);
    expect((await credit(1300)).status).toBe(409);
    expectOk(await credit(200));
    expect((await approve(manager, 'fee.credit')).status).toBe(403);
    expectOk(await approve(principal, 'fee.credit'));
    expect(await account(s)).toMatchObject({ credited: 200, outstanding: 1000.1, finalLiability: 1000.1 });
    expect((await credit(1000.2)).status).toBe(409);
    const { data: [c] } = (await api(manager).get(`/finance/credits?studentId=${s.studentId}`)).body;
    await expect(db('student_credits').where({ id: c.id }).update({ amount: 1 })).rejects.toThrow();
    expectOk(await api(manager).post(`/finance/credits/${c.id}/reversal`, { reason: 'Mistake' }));
    expectOk(await approve(principal, 'fee.credit_reversal'));
    expect(await account(s)).toMatchObject({ credited: 0, outstanding: 1200.1 });
    await ledgerAgrees();
  });

  test('an agreed plan replaces the due dates of what is left', async () => {
    const s = students.Ben;
    expectOk(await pay(s, 200.1));
    const [i] = (await account(s)).instalments;
    const plan = (amounts) => api(manager).post(`/finance/invoices/${i.invoiceId}/payment-plan`, { reason: 'Hardship', instalments: amounts.map((amount, n) => ({ amount, dueOn: on(10 * (n + 1)) })) });
    expect((await plan([500, 400])).status).toBe(400);
    expectOk(await plan([400, 600]));
    expectOk(await approve(principal, 'fee.payment_plan'));
    expect((await account(s)).instalments.map((x) => x.outstanding)).toEqual([400, 600]);
    expectOk(await pay(s, 450));
    expect((await account(s)).instalments.map((x) => x.outstanding)).toEqual([550]);
  });
});

describe('policies that start switched off', () => {
  test('penalties and holds refuse to run until the College sets a policy', async () => {
    const s = students.Cee;
    expect((await api(manager).post('/finance/penalties/run', {})).status).toBe(409);
    expect((await api(manager).post(`/finance/students/${s.studentId}/holds`, { services: ['transcript'], reason: 'Debt' })).status).toBe(409);
    expect((await api(owner).put('/settings/fees.late_penalty', { value: { type: 'percent', value: 500, graceDays: 1 } })).status).toBe(400);
    await set('fees.late_penalty', { type: 'percent', value: 10, graceDays: 5 });
    await set('fees.hold_policy', { services: ['transcript'] });

    const late = expectOk(await api(manager).post('/finance/invoices', { studentId: s.studentId, lines: [{ label: 'Late', feeType: 'other', amount: 50 }], dueOn: on(-10) }));
    expect(late.status).toBe('overdue');
    expect(expectOk(await api(manager).post('/finance/penalties/run', { preview: true }))).toMatchObject({ count: 1, totalAmount: 5 });
    expectOk(await api(manager).post('/finance/penalties/run', {}));
    expect(expectOk(await api(manager).post('/finance/penalties/run', {})).count).toBe(0);

    expect((await api(manager).post(`/finance/students/${s.studentId}/holds`, { services: ['classes'], reason: 'Debt' })).status).toBe(400);
    expectOk(await api(manager).post(`/finance/students/${s.studentId}/holds`, { services: ['transcript'], reason: 'Debt' }));
    expectOk(await approve(principal, 'student.financial_hold'));
    const { holds: [hold] } = await account(s);
    expectOk(await api(manager).post(`/finance/holds/${hold.id}/release`, { note: 'Paid' }));
    expect((await account(s)).holds).toEqual([]);
  });

  test('each reminder goes out once', async () => {
    expect(await sendFeeReminders()).toBeGreaterThan(0);
    expect(await sendFeeReminders()).toBe(0);
    expect(await db('notifications').where({ template: 'fee_overdue' }).first()).toBeTruthy();
  });
});

describe('scholarships', () => {
  let scheme;
  const body = {
    name: 'Merit', awardType: 'percentage', awardValue: 50, coveredFeeTypes: ['tuition'], eligibility: 'Good results', rubric: [{ key: 'need', label: 'Need', max: 10 }], documents: [{ key: 'letter', label: 'Letter', required: true }],
    panelSize: 2, opensAt: at(-1), closesAt: at(5), fundingLimit: 600,
  };
  const applyFor = async (s) => {
    const x = expectOk(await api(s).put(`/finance/scholarships/${scheme.id}/my-application`, { statement: 'Please', circumstances: 'Private' }));
    expect((await api(s).post(`/finance/scholarship-applications/${x.id}/submit`)).status).toBe(400);
    expectOk(await api(s).post(`/finance/scholarship-applications/${x.id}/documents`).field('type', 'letter').attach('file', PDF, 'l.pdf'));
    expectOk(await api(s).post(`/finance/scholarship-applications/${x.id}/submit`));
    return x.id;
  };

  test('application, panel, approval, then a credit on covered fees only', async () => {
    scheme = expectOk(await api(manager).post('/finance/scholarships', body));
    expect(expectOk(await api(students.Dan).get('/finance/scholarships/open'))).toEqual([]);
    expectOk(await api(manager).post(`/finance/scholarships/${scheme.id}/status`, { status: 'open' }));
    const [open] = expectOk(await api(students.Dan).get('/finance/scholarships/open'));
    expect(open.notice).toMatch(/available funding/);
    expect(open.fundingLimit).toBeUndefined();

    const id = await applyFor(students.Dan);
    expect((await api(cashier).get(`/finance/scholarship-applications/${id}`)).status).toBe(404);
    expect(expectOk(await api(principal).get(`/finance/scholarship-applications/${id}`)).circumstances).toBe('Private');
    expect((await api(principal).put(`/finance/scholarship-applications/${id}/score`, { scores: [{ key: 'need', score: 11 }] })).status).toBe(400);
    expectOk(await api(principal).put(`/finance/scholarship-applications/${id}/score`, { scores: [{ key: 'need', score: 8 }] }));
    expectOk(await api(principal).post(`/finance/scholarship-applications/${id}/shortlist`, { eligible: true }));
    expect((await api(manager).post(`/finance/scholarship-applications/${id}/award`, { reason: 'Top score' })).status).toBe(409); // one reviewer so far
    expectOk(await api(registrar).put(`/finance/scholarship-applications/${id}/score`, { scores: [{ key: 'need', score: 9 }] }));
    expectOk(await api(manager).post(`/finance/scholarship-applications/${id}/award`, { reason: 'Top score', academicYearId: year.id }));
    expect((await approve(manager, 'scholarship.award')).status).toBe(403);
    expectOk(await approve(principal, 'scholarship.award'));
    expect(await account(students.Dan)).toMatchObject({ billed: 1200.1, credited: 500, outstanding: 700.1 });
    const [award] = expectOk(await api(students.Dan).get('/finance/my/awards'));
    expect(award).toMatchObject({ applied: 500 });
    expect((await api(students.Dan).get(`/finance/awards/${award.id}/letter.pdf`)).headers['content-type']).toBe('application/pdf');
    expect((await api(students.Ben).get(`/finance/awards/${award.id}/letter`)).status).toBe(404);
  });

  test('a discount cannot be added on top, and the funding limit holds', async () => {
    const [i] = (await account(students.Dan)).instalments;
    expect((await api(manager).post('/finance/credits', { invoiceId: i.invoiceId, kind: 'discount', amount: 10, reason: 'Extra' })).status).toBe(409);
    const id = await applyFor(students.Cee);
    for (const u of [principal, registrar]) expectOk(await api(u).put(`/finance/scholarship-applications/${id}/score`, { scores: [{ key: 'need', score: 5 }] }));
    expectOk(await api(principal).post(`/finance/scholarship-applications/${id}/shortlist`, { eligible: true }));
    expectOk(await api(manager).post(`/finance/scholarship-applications/${id}/award`, { reason: 'Second' }));
    expectOk(await approve(principal, 'scholarship.award'));
    expect((await account(students.Cee)).credited).toBe(100); // 500 asked, 100 of funding left
    await ledgerAgrees();
  });

  test('a sponsor owes what was awarded until their payment is verified by a second person', async () => {
    const sponsor = expectOk(await api(manager).post('/finance/sponsors', { name: 'Trust' }));
    const s2 = expectOk(await api(manager).post('/finance/scholarships', { ...body, name: 'Trust award', sponsorId: sponsor.id, awardType: 'fixed', awardValue: 300, panelSize: 1, maxAwards: 1, documents: [], coveredFeeTypes: [] }));
    expectOk(await api(manager).post(`/finance/scholarships/${s2.id}/status`, { status: 'open' }));
    const x = expectOk(await api(students.Ada).put(`/finance/scholarships/${s2.id}/my-application`, { statement: 'Please' }));
    expectOk(await api(students.Ada).post(`/finance/scholarship-applications/${x.id}/submit`));
    expectOk(await api(principal).put(`/finance/scholarship-applications/${x.id}/score`, { scores: [{ key: 'need', score: 5 }] }));
    expectOk(await api(principal).post(`/finance/scholarship-applications/${x.id}/shortlist`, { eligible: true }));
    expectOk(await api(manager).post(`/finance/scholarship-applications/${x.id}/award`, { reason: 'Sponsored' }));
    expectOk(await approve(principal, 'scholarship.award'));
    const find = async () => expectOk(await api(manager).get('/finance/sponsors')).find((q) => q.id === sponsor.id);
    expect(await find()).toMatchObject({ applied: 300, received: 0, owed: 300 });
    const p = expectOk(await api(cashier).post(`/finance/sponsors/${sponsor.id}/payments`, { amount: 300, method: 'bank_transfer', reference: 'TR-1', receivedOn: on(0) }));
    expectOk(await api(manager).post(`/finance/sponsor-payments/${p.id}/verification`, { approve: true }));
    expect(await find()).toMatchObject({ owed: 0 });
    await ledgerAgrees();

    // The only place in the scheme is renewed for another year, then ended.
    const [award] = expectOk(await api(students.Ada).get('/finance/my/awards'));
    const [next] = await db('academic_years').insert({ name: '2028', starts_on: on(201), ends_on: on(500) }).returning('*');
    const renew = (conditionsMet) => api(manager).post(`/finance/awards/${award.id}/renewal`, { academicYearId: next.id, conditionsMet, reason: 'Kept the grade' });
    expect((await renew(false)).status).toBe(400);
    const again = expectOk(await renew(true));
    expectOk(await approve(principal, 'scholarship.award'));
    expectOk(await api(manager).post(`/finance/awards/${again.id}/end`, { reason: 'Left the College' }));
    expect(expectOk(await api(students.Ada).get('/finance/my/awards')).map((w) => w.status).sort()).toEqual(['active', 'ended']);
    expect((await api(manager).get('/finance/scholarship-applications?status=awarded')).body.total).toBe(3);
  });
});

test('fee types and student categories steer the billing', async () => {
  const income = await db('ledger_accounts').where({ type: 'income' }).first('id');
  expect((await api(manager).put('/finance/fee-types/field_trip')).status).toBe(400);
  expectOk(await api(manager).put('/finance/fee-types/field_trip', { name: 'Field trip', incomeAccountId: income.id }));
  await set('fees.student_categories', ['standard', 'international']);
  const s = await makeSchedule({ name: 'Overseas', studentCategory: 'international', lines: [{ label: 'Trip', feeType: 'field_trip', amount: 20 }] });
  const preview = async () => expectOk(await api(manager).post(`/finance/schedules/${s.id}/bill`, { termId: term.id, preview: true })).billed;
  expect(await preview()).toBe(0);
  expectOk(await api(manager).put(`/finance/students/${students.Dan.studentId}/category`, { category: 'international' }));
  expect(await preview()).toBe(1);
  expectOk(await api(manager).post(`/finance/schedules/${s.id}/retire`));
});

test('invoices and statements come as PDF', async () => {
  const [i] = (await account(students.Ada)).instalments;
  for (const path of [`/finance/invoices/${i.invoiceId}/pdf`, '/finance/my/statement.pdf']) {
    const res = await api(students.Ada).get(path).buffer(true).parse((r, cb) => { const c = []; r.on('data', (d) => c.push(d)); r.on('end', () => cb(null, Buffer.concat(c))); });
    expect(res.status).toBe(200);
    expect(res.body.subarray(0, 5).toString()).toBe('%PDF-');
  }
});

test('a course schedule bills only students registered on the course', async () => {
  const [o] = await db('course_offerings').insert({ course_id: a.courses[0].id, term_id: term.id, campus_id: a.campus.id }).returning('*');
  const e = await db('enrolments').where({ student_id: students.Ben.studentId }).first();
  await db('course_registrations').insert({ enrolment_id: e.id, offering_id: o.id, course_id: o.course_id, term_id: term.id, credits: 3, registered_by: registrar.id });
  const s = await makeSchedule({ name: 'Lab', courseId: o.course_id, lines: [{ label: 'Lab', feeType: 'materials', amount: 75 }] });
  expect(expectOk(await api(manager).post(`/finance/schedules/${s.id}/bill`, { termId: term.id }))).toMatchObject({ billed: 1 });
  const c = expectOk(await api(manager).get('/finance/reports/collections?groupBy=course'));
  expect(c.rows.find((r) => r.group === 'First')).toMatchObject({ billed: 75 });
  for (const g of ['programme', 'campus', 'intake', 'term', 'academicYear', 'scholarship', 'channel', 'month']) expectOk(await api(manager).get(`/finance/reports/collections?groupBy=${g}`));
});
