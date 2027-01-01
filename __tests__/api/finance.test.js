import { afterAll, beforeAll, describe, expect, test } from '@jest/globals';
import { api, db, expectOk, makeUser, on, resetDb } from './helpers.js';

let manager; let cashier; let principal; let hr; let lecturer; let student; let studentId; let classId;

beforeAll(async () => {
  await resetDb();
  [manager, cashier, principal, hr] = [await makeUser({ role: 'finance_manager' }), await makeUser({ role: 'cashier' }),
    await makeUser({ role: 'principal' }), await makeUser({ role: 'hr_officer' })];
  const registrar = await makeUser({ role: 'registrar' });
  lecturer = await makeUser({ portalRole: 'lecturer' });
  student = await makeUser({ portalRole: 'student' });
  studentId = (await db('students').insert({ person_id: student.personId, student_number: 'S-1' }).returning('id'))[0].id;
  classId = expectOk(await api(registrar).post('/class/create-class', { name: 'Diploma 1A', lecturerId: lecturer.id }))._id;
  expectOk(await api(registrar).post('/class/add-student', { classId, studentId }));
});
afterAll(() => db.destroy());

describe('fees', () => {
  const pay = (user, amount) => api(user).post(`/admin/fees/student/${studentId}/payment`, { amount, method: 'cash' });

  test('bill a class once, pay in parts, reverse with approval', async () => {
    expect((await api(cashier).post('/admin/fees/create', { fees: [{ title: 'Tuition', amount: 100 }] })).status).toBe(403);
    const items = expectOk(await api(manager).post('/admin/fees/create', { fees: [{ title: 'Tuition', amount: 100.1 }, { title: 'Library', amount: 20.2 }] }));
    const fees = items.map((f) => ({ fee: f._id, amount: f.amount }));
    const ask = await api(manager).post('/admin/fees/assign/class', { classId, fees });
    expect(ask.status).toBe(202);
    expect((await api(manager).post('/admin/fees/assign/class', { classId, fees })).status).toBe(409); // already waiting
    expect((await api(manager).post('/admin/fees/assign/class', { classId })).status).toBe(404); // nothing approved to bill
    expect((await api(manager).post(`/approvals/${ask.body.data.id}/decision`, { approve: true })).status).toBe(403);
    expect((await api(student).get('/student/my-fees')).body).toHaveLength(0);
    expectOk(await api(principal).post(`/approvals/${ask.body.data.id}/decision`, { approve: true }));
    expect((await api(manager).post('/admin/fees/assign/class', { classId, fees })).body).toMatchObject({ assigned: 0, skipped: 1 });
    expect((await api(manager).post('/admin/fees/assign', { studentId })).status).toBe(409);

    expect((await pay(student, 10)).status).toBe(403);
    expect((await pay(cashier, 120.31)).status).toBe(400);
    const first = expectOk(await pay(cashier, 50));
    expectOk(await pay(cashier, 70.3));
    const mine = async () => (await api(student).get('/student/my-fees')).body[0];
    expect(await mine()).toMatchObject({ totalAmount: 120.3, paidAmount: 120.3, balance: 0, status: 'paid' });
    expect((await pay(cashier, 1)).status).toBe(409);

    expect((await api(student).get(`/student/my-payments/${first._id}/receipt`)).body).toMatchObject({ payment: { amount: 50, receiptNumber: first.receiptNumber } });
    expect((await api(lecturer).get(`/student/my-payments/${first._id}/receipt`)).status).toBe(404);
    await expect(db('fee_payments').where({ id: first._id }).del()).rejects.toThrow();
    await expect(db('fee_payments').where({ id: first._id }).update({ amount: 5 })).rejects.toThrow();

    const r = expectOk(await api(cashier).post(`/admin/fees/payment/${first._id}/reversal`, { reason: 'Wrong student' }));
    expect((await api(cashier).post(`/approvals/${r.id}/decision`, { approve: true })).status).toBe(403);
    expectOk(await api(manager).post(`/approvals/${r.id}/decision`, { approve: true }));
    expect(await mine()).toMatchObject({ paidAmount: 70.3, balance: 50, status: 'partial' });
    expect((await api(student).get('/student/my-payments')).body).toHaveLength(3);
    expect((await api(cashier).post(`/admin/fees/payment/${first._id}/reversal`, { reason: 'Again' })).status).toBe(409);
  });

  test('payments taken at the same moment cannot exceed the balance', async () => {
    const results = await Promise.all([pay(cashier, 50), pay(cashier, 50)]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
  });

  test('a fee structure change does not reach invoices already issued', async () => {
    const f = expectOk(await api(manager).post('/fees-structure', { category: 'class', classId, particulars: [{ label: 'Exam', amount: 30 }] }));
    const bill = () => api(manager).post('/admin/fees/assign', { studentId, feeStructureId: f._id });
    expect(f.status).toBe('submitted');
    expect((await bill()).status).toBe(409);
    expect((await api(manager).post(`/approvals/${f.pendingApprovalId}/decision`, { approve: true })).status).toBe(403);
    expectOk(await api(principal).post(`/approvals/${f.pendingApprovalId}/decision`, { approve: true }));
    expectOk(await bill());
    const edited = expectOk(await api(manager).put(`/fees-structure/${f._id}`, { particulars: [{ label: 'Exam', amount: 40 }] }));
    expect(edited).toMatchObject({ totalAmount: 30, status: 'active', isAssigned: true }); // the approved amounts stand until the change is approved
    expectOk(await api(principal).post(`/approvals/${edited.pendingApprovalId}/decision`, { approve: true }));
    expect((await api(manager).get(`/fees-structure/${f._id}`)).body.data).toMatchObject({ totalAmount: 40, pendingApprovalId: null });
    const again = expectOk(await api(manager).put(`/fees-structure/${f._id}`, { particulars: [{ label: 'Exam', amount: 50 }] }));
    expect((await api(student).get('/student/my-fees')).body[1].totalAmount).toBe(30);
    expect((await api(student).get('/fees-structure')).status).toBe(403);
    expectOk(await api(manager).delete(`/fees-structure/${f._id}`));
    expect((await api(principal).post(`/approvals/${again.pendingApprovalId}/decision`, { approve: true })).status).toBe(409); // cancelled with the structure
    expect((await api(manager).get('/fees-structure')).body.meta.total).toBe(0);
  });

  test('students see active bank accounts only', async () => {
    const a = expectOk(await api(manager).post('/account/create-account', { bankName: 'Bank', bankAddress: 'Freetown', bankNo: '001' }));
    expect((await api(student).get('/account/active')).body.count).toBe(1);
    expectOk(await api(manager).patch(`/account/${a._id}/toggle-status`));
    expect((await api(student).get('/account/active')).body.count).toBe(0);
    expect((await api(student).get('/account/get-accounts')).status).toBe(403);
    expectOk(await api(manager).delete(`/account/${a._id}`));
  });
});

describe('payroll', () => {
  const slip = { role: 'lecturer', salaryMonth: '2027-01', date: on(0), salary: 1000, bonus: 50, deduction: 30 };

  test('one person prepares, another pays, and a paid salary is locked', async () => {
    const body = { ...slip, lecturerId: lecturer.id };
    expect((await api(lecturer).post('/salary/pay-salary', body)).status).toBe(403);
    expect((await api(hr).post('/salary/pay-salary', { ...body, deduction: 5000 })).status).toBeGreaterThanOrEqual(400);
    const s = expectOk(await api(hr).post('/salary/pay-salary', body));
    expect(s.totalAmount).toBe(1020);
    expect((await api(hr).post('/salary/pay-salary', body)).status).toBe(409);
    expect((await api(hr).patch(`/salary/${s._id}/mark-paid`)).status).toBe(403);
    expectOk(await api(manager).put(`/salary/${s._id}`, { bonus: 100 }));
    expect((await api(manager).patch(`/salary/${s._id}/mark-paid`)).status).toBe(403); // changed it, so cannot pay it
    expectOk(await api(principal).patch(`/salary/${s._id}/mark-paid`));
    expect((await api(hr).put(`/salary/${s._id}`, { bonus: 1 })).status).toBe(409);
    expect((await api(hr).delete(`/salary/${s._id}`)).status).toBe(409);
    expect((await api(hr).get('/salary/summary/2027-01')).body).toMatchObject({ totalAmount: 1070, paidCount: 1 });
  });

  test('staff open only their own salary', async () => {
    expect((await api(lecturer).get(`/salary/lecturer/${lecturer.id}`)).body.data).toHaveLength(1);
    expect((await api(student).get(`/salary/lecturer/${lecturer.id}`)).status).toBe(403);
    expect((await api(lecturer).get('/salary/salary-slips')).status).toBe(403);
  });

  test('a cancelled salary stays on record and frees the month', async () => {
    const body = { ...slip, lecturerId: lecturer.id, salaryMonth: '2027-02' };
    const s = expectOk(await api(hr).post('/salary/pay-salary', body));
    expectOk(await api(hr).delete(`/salary/${s._id}`));
    expect(expectOk(await api(hr).get(`/salary/${s._id}`)).status).toBe('cancelled');
    expectOk(await api(hr).post('/salary/pay-salary', body));
  });
});

test('staff attendance: HR marks, staff see their own', async () => {
  const body = { date: on(0), records: [{ lecturerId: lecturer.id, status: 'present' }] };
  expect((await api(lecturer).post('/attendance/employee/mark-employee-attendance', body)).status).toBe(403);
  expectOk(await api(hr).post('/attendance/employee/mark-employee-attendance', body));
  expect((await api(hr).post('/attendance/employee/mark-employee-attendance', body)).status).toBe(409);
  expect((await api(lecturer).get(`/attendance/employee/summary/${lecturer.id}`)).body).toMatchObject({ totalDays: 1, present: 1, percentage: 100 });
  expect((await api(student).get(`/attendance/employee/summary/${lecturer.id}`)).status).toBe(403);
  const l = expectOk(await api(hr).patch(`/admin/lecturers/${lecturer.id}`, { lecturerProfile: { department: 'Business' } }));
  expect(l.lecturerProfile.department).toBe('Business');
});
